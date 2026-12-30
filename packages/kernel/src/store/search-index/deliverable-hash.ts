import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { MAX_DELIVERABLE_VERSION_HASH_BYTES, DELIVERABLE_VERSION_HASH_HEAD_TAIL_PREFIX, DELIVERABLE_VERSION_HASH_TAIL_BYTES, VERSION_HASH_CHUNK_BYTES, PRE_IO_MAX_CONCURRENCY } from './constants.ts';
import { isHashableDeliverablePath, readBoundedUtf8File, readBoundedUtf8FileAsync, getSafeReadOpenFlags, isOpenedFdSensitiveOrVirtualLinux, runWithBoundedConcurrency, type PreExtractDeliverableOptions } from './deliverable-io.ts';
import { collectDeliverableWorkspaceRoots } from '../../../../store/src/index.ts';
import { isRelativeDeliverablePath, resolveAuthorizedAbsoluteDeliverablePath, resolveRelativeDeliverablePath } from '../../../../platform/src/index.ts';
export interface OversizedDeliverableHashMigration {
  readonly current: string;
  readonly legacyHeadOnly: string;
}

interface BoundedDeliverableHashResult {
  readonly current: string;
  readonly legacyHeadOnly: string | null;
}

function hashBoundedLocalFileSha256Detailed(
  realPath: string,
  expected: { dev: number; ino: number },
): BoundedDeliverableHashResult | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(realPath, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    if (st.dev !== expected.dev || st.ino !== expected.ino) return null;
    const hasher = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(Math.min(VERSION_HASH_CHUNK_BYTES, Math.max(1, st.size)));
    const readRange = (startOffset: number, byteCount: number): void => {
      let offset = startOffset;
      let remaining = byteCount;
      while (remaining > 0) {
        const toRead = Math.min(buf.length, remaining);
        const bytesRead = fs.readSync(fd!, buf, 0, toRead, offset);
        if (bytesRead <= 0) break;
        hasher.update(buf.subarray(0, bytesRead));
        offset += bytesRead;
        remaining -= bytesRead;
      }
    };
    const headBytes = Math.min(st.size, MAX_DELIVERABLE_VERSION_HASH_BYTES);
    readRange(0, headBytes);
    if (st.size > MAX_DELIVERABLE_VERSION_HASH_BYTES) {
      const headOnlyDigest = hasher.copy().digest('hex');
      const tailStart = Math.max(headBytes, st.size - DELIVERABLE_VERSION_HASH_TAIL_BYTES);
      const tailBytes = st.size - tailStart;
      if (tailBytes > 0) {
        hasher.update(`\0tail:${tailStart}:${st.size}\0`);
        readRange(tailStart, tailBytes);
      }
      const headTailDigest = hasher.digest('hex');
      return {
        current: `${DELIVERABLE_VERSION_HASH_HEAD_TAIL_PREFIX}${headTailDigest}`,
        legacyHeadOnly: `${headOnlyDigest}:${st.size}`,
      };
    }
    return {
      current: hasher.digest('hex'),
      legacyHeadOnly: null,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export interface PreHashDeliverableOptions extends PreExtractDeliverableOptions {
  /** When set, skips reading/hashing files whose byte size on disk is `<= minSizeExclusiveBytes`. */
  readonly minSizeExclusiveBytes?: number;
}

function preHashDeliverableFileDetailedFromDisk(
  filePath: string,
  opts?: PreHashDeliverableOptions,
): BoundedDeliverableHashResult | null {
  if (!isHashableDeliverablePath(filePath)) return null;
  try {
    const roots =
      opts?.workspaceRoots !== undefined
        ? opts.workspaceRoots
        : collectDeliverableWorkspaceRoots(opts?.db, { env: opts?.env });
    let realPath: string;
    if (isRelativeDeliverablePath(filePath)) {
      const resolved = resolveRelativeDeliverablePath(filePath, { roots });
      if (!resolved) return null;
      realPath = resolved.realPath;
    } else {
      const resolvedAbs = resolveAuthorizedAbsoluteDeliverablePath(filePath, roots);
      if (!resolvedAbs) return null;
      realPath = resolvedAbs;
    }
    const st = fs.lstatSync(realPath);
    if (!st.isFile()) return null;
    if (opts?.minSizeExclusiveBytes !== undefined && st.size <= opts.minSizeExclusiveBytes) {
      return null;
    }
    return hashBoundedLocalFileSha256Detailed(realPath, { dev: st.dev, ino: st.ino });
  } catch {
    return null;
  }
}

/**
 * Computes a bounded raw-file SHA-256 content hash for ANY authorized local deliverable
 * (HTML, Markdown, PDF, images, binary, etc.) strictly OUTSIDE SQLite `BEGIN IMMEDIATE`.
 */
export function preHashDeliverableFileFromDisk(
  filePath: string,
  opts?: PreHashDeliverableOptions,
): string | null {
  return preHashDeliverableFileDetailedFromDisk(filePath, opts)?.current ?? null;
}

/**
 * Computes both the current `ht1:<sha256>` head+tail digest and legacy head-only digests for
 * authorized local files strictly larger than `32 MiB`, enabling lossless one-time migration
 * without swallowing genuine pre-restart edits.
 */
export function preHashOversizedDeliverableMigrationForPaths(
  filePaths: Iterable<string>,
  opts?: PreExtractDeliverableOptions,
): Map<string, OversizedDeliverableHashMigration | null> {
  const out = new Map<string, OversizedDeliverableHashMigration | null>();
  let cachedRoots: readonly string[] | undefined = opts?.workspaceRoots;
  for (const fp of filePaths) {
    if (!fp || out.has(fp)) continue;
    if (!isHashableDeliverablePath(fp)) {
      out.set(fp, null);
      continue;
    }
    if (cachedRoots === undefined) {
      cachedRoots = collectDeliverableWorkspaceRoots(opts?.db, { env: opts?.env });
    }
    const res = preHashDeliverableFileDetailedFromDisk(fp, {
      workspaceRoots: cachedRoots,
      env: opts?.env,
      minSizeExclusiveBytes: MAX_DELIVERABLE_VERSION_HASH_BYTES,
    });
    out.set(
      fp,
      res && res.legacyHeadOnly !== null
        ? {
            current: res.current,
            legacyHeadOnly: res.legacyHeadOnly,
          }
        : null,
    );
  }
  return out;
}

/**
 * Deduplicates `filePaths` and computes raw-file SHA-256 hashes for all authorized local
 * deliverable formats strictly OUTSIDE SQLite `BEGIN IMMEDIATE`.
 */
export function preHashDeliverableFilesForPaths(
  filePaths: Iterable<string>,
  opts?: PreHashDeliverableOptions,
): Map<string, string | null> {
  const out = new Map<string, string | null>();
  let cachedRoots: readonly string[] | undefined = opts?.workspaceRoots;
  for (const fp of filePaths) {
    if (!fp || out.has(fp)) continue;
    if (!isHashableDeliverablePath(fp)) {
      out.set(fp, null);
      continue;
    }
    if (cachedRoots === undefined) {
      cachedRoots = collectDeliverableWorkspaceRoots(opts?.db, { env: opts?.env });
    }
    out.set(
      fp,
      preHashDeliverableFileFromDisk(
        fp,
        cachedRoots !== undefined
          ? {
              workspaceRoots: cachedRoots,
              env: opts?.env,
              ...(opts?.minSizeExclusiveBytes !== undefined
                ? { minSizeExclusiveBytes: opts.minSizeExclusiveBytes }
                : {}),
            }
          : opts,
      ),
    );
  }
  return out;
}

async function hashBoundedLocalFileSha256DetailedAsync(
  realPath: string,
  expected: { dev: number; ino: number; size: number; mtimeMs: number },
): Promise<BoundedDeliverableHashResult | null> {
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(realPath, getSafeReadOpenFlags());
    const st = await fh.stat();
    if (!st.isFile()) return null;
    if (
      st.dev !== expected.dev ||
      st.ino !== expected.ino ||
      st.size !== expected.size ||
      st.mtimeMs !== expected.mtimeMs
    ) {
      return null;
    }
    if (await isOpenedFdSensitiveOrVirtualLinux(fh.fd)) {
      return null;
    }
    const hasher = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(Math.min(VERSION_HASH_CHUNK_BYTES, Math.max(1, st.size)));
    const readRange = async (startOffset: number, byteCount: number): Promise<boolean> => {
      let offset = startOffset;
      let remaining = byteCount;
      while (remaining > 0) {
        const toRead = Math.min(buf.length, remaining);
        const { bytesRead } = await fh!.read(buf, 0, toRead, offset);
        if (bytesRead <= 0) return false;
        hasher.update(buf.subarray(0, bytesRead));
        offset += bytesRead;
        remaining -= bytesRead;
      }
      return true;
    };
    const headBytes = Math.min(st.size, MAX_DELIVERABLE_VERSION_HASH_BYTES);
    if (headBytes > 0 && !(await readRange(0, headBytes))) {
      return null;
    }
    let result: BoundedDeliverableHashResult;
    if (st.size > MAX_DELIVERABLE_VERSION_HASH_BYTES) {
      const headOnlyDigest = hasher.copy().digest('hex');
      const tailStart = Math.max(headBytes, st.size - DELIVERABLE_VERSION_HASH_TAIL_BYTES);
      const tailBytes = st.size - tailStart;
      if (tailBytes > 0) {
        hasher.update(`\0tail:${tailStart}:${st.size}\0`);
        if (!(await readRange(tailStart, tailBytes))) {
          return null;
        }
      }
      const headTailDigest = hasher.digest('hex');
      result = {
        current: `${DELIVERABLE_VERSION_HASH_HEAD_TAIL_PREFIX}${headTailDigest}`,
        legacyHeadOnly: `${headOnlyDigest}:${st.size}`,
      };
    } else {
      result = {
        current: hasher.digest('hex'),
        legacyHeadOnly: null,
      };
    }
    // TOCTOU safety: verify file identity, size, and mtime did not mutate mid-read.
    const stAfter = await fh.stat();
    if (
      !stAfter.isFile() ||
      stAfter.dev !== st.dev ||
      stAfter.ino !== st.ino ||
      stAfter.size !== st.size ||
      stAfter.mtimeMs !== st.mtimeMs
    ) {
      return null;
    }
    return result;
  } catch {
    return null;
  } finally {
    if (fh !== null) {
      try {
        await fh.close();
      } catch {
        // ignore close error
      }
    }
  }
}

async function preHashDeliverableFileDetailedFromDiskAsync(
  filePath: string,
  opts?: PreHashDeliverableOptions,
): Promise<BoundedDeliverableHashResult | null> {
  if (!isHashableDeliverablePath(filePath)) return null;
  try {
    const roots =
      opts?.workspaceRoots !== undefined
        ? opts.workspaceRoots
        : collectDeliverableWorkspaceRoots(opts?.db, { env: opts?.env });
    let realPath: string;
    if (isRelativeDeliverablePath(filePath)) {
      const resolved = resolveRelativeDeliverablePath(filePath, { roots });
      if (!resolved) return null;
      realPath = resolved.realPath;
    } else {
      const resolvedAbs = resolveAuthorizedAbsoluteDeliverablePath(filePath, roots);
      if (!resolvedAbs) return null;
      realPath = resolvedAbs;
    }
    // Retry at most once if a concurrent writer changed size/mtime between lstat and post-read fstat.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const st = await fs.promises.lstat(realPath);
      if (!st.isFile()) return null;
      if (opts?.minSizeExclusiveBytes !== undefined && st.size <= opts.minSizeExclusiveBytes) {
        return null;
      }
      const hashed = await hashBoundedLocalFileSha256DetailedAsync(realPath, {
        dev: st.dev,
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
      });
      if (hashed !== null) return hashed;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Async companion to `preHashDeliverableFileFromDisk`: computes a bounded raw-file SHA-256
 * digest via chunked async I/O (`O_NOFOLLOW`, regular-file verification, `dev`/`ino`/`size`/`mtimeMs`
 * TOCTOU verification, 32 MiB head + 1 MiB tail cap) strictly OUTSIDE SQLite `BEGIN IMMEDIATE`.
 */
export async function preHashDeliverableFileFromDiskAsync(
  filePath: string,
  opts?: PreHashDeliverableOptions,
): Promise<string | null> {
  return (await preHashDeliverableFileDetailedFromDiskAsync(filePath, opts))?.current ?? null;
}

/**
 * Async companion to `preHashDeliverableFilesForPaths`: deduplicates `filePaths`, resolves
 * workspace roots synchronously once, and hashes authorized local deliverables with bounded
 * concurrency strictly OUTSIDE SQLite `BEGIN IMMEDIATE`.
 */
export async function preHashDeliverableFilesForPathsAsync(
  filePaths: Iterable<string>,
  opts?: PreHashDeliverableOptions,
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const hashable: string[] = [];
  for (const fp of filePaths) {
    if (!fp || out.has(fp)) continue;
    if (!isHashableDeliverablePath(fp)) {
      out.set(fp, null);
      continue;
    }
    out.set(fp, null);
    hashable.push(fp);
  }
  if (hashable.length === 0) return out;
  const cachedRoots =
    opts?.workspaceRoots !== undefined
      ? opts.workspaceRoots
      : collectDeliverableWorkspaceRoots(opts?.db, { env: opts?.env });
  const resolvedOpts: PreHashDeliverableOptions = {
    workspaceRoots: cachedRoots,
    env: opts?.env,
    ...(opts?.minSizeExclusiveBytes !== undefined
      ? { minSizeExclusiveBytes: opts.minSizeExclusiveBytes }
      : {}),
  };
  await runWithBoundedConcurrency(hashable, PRE_IO_MAX_CONCURRENCY, async (fp) => {
    out.set(fp, await preHashDeliverableFileFromDiskAsync(fp, resolvedOpts));
  });
  return out;
}

// Called after publication (also on journal replay). Never resolve arbitrary
// historical paths from the imported index. Preserve excerpts for absent files.
