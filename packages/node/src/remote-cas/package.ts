import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  formatUnsafeRemoteWorkspaceRootMessage,
  hasPathTraversalSegment,
  isForbiddenUploadRootPath,
  isPathWithinOrEqual,
  isSensitiveFilePath,
  matchUnsafeRemoteWorkspaceRoot,
  openFileSafelyAsync,
  readFileSafelyAsync,
  resolveProjectedRealpath,
  UploadSecurityError,
} from '../../../platform/src/index.ts';
import type { LocalCasBlobStore } from '../blob-store.ts';
import { sanitizeOutboundText } from '../guardrails/index.ts';
import {
  DELIVERABLE_CHUNK_BYTES,
  DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES,
  DELIVERABLE_MAX_FILE_BYTES,
  DELIVERABLE_MAX_TOTAL_BYTES,
  ignoreWorkspaceEntry,
  WORKSPACE_GENERATED_DIRS,
  type WorkspaceTruncation,
} from '../protocol.ts';

export interface RemoteCasTurnReceipt {
  readonly turnId: string;
  readonly actorId?: string;
  readonly nodeId?: string;
  readonly outputSha256?: string;
}

// Workspace snapshots are bounded by the entry and byte budgets. Keep the
// workspace cap aligned with MAX_ENTRIES so ordinary monorepos do not silently
// lose files. Deliverables retain their smaller cap to keep report fan-out
// bounded independently of source workspaces.
const MAX_WORKSPACE_FILES = 8192;
const MAX_DELIVERABLE_FILES = 256;
export const MAX_FILES = MAX_DELIVERABLE_FILES;
const MAX_INPUT = 24 * 1024 * 1024;
export const MAX_OUTPUT = 32 * 1024 * 1024;
export const MAX_ENTRIES = 8192;
export type WorkspaceBinding = {
  worktree?: { branch: string; head: string };
  root: string;
  identity: string;
  manifest: string;
  workspaceTruncation?: WorkspaceTruncation;
  writeScope?: readonly string[];
  gitSync?: { baseCommit: string; branch?: string; head?: string; shallow?: boolean; incremental?: boolean; parentCommit?: string; workspaceSubdir?: string };
};
export type DeliverablesBinding = {
  readonly issueId: string;
  readonly hostDir: string;
  readonly manifest: string;
};
export type WorkspaceStore = { cas: LocalCasBlobStore; excluded: string[]; uploadsDir?: string; attachmentsDir?: string };

const HEAVY_BUILD_ARTIFACT_DIRS: ReadonlySet<string> = new Set([
  ...WORKSPACE_GENERATED_DIRS,
  '.git',
  '.hg',
  '.svn',
  'node_modules',
]);

const EVENT_LOOP_YIELD_BUDGET_MS = 4;

function yieldEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

export async function maybeYieldEventLoop(lastYieldMs: number): Promise<number> {
  const now = performance.now();
  if (now - lastYieldMs >= EVENT_LOOP_YIELD_BUDGET_MS) {
    await yieldEventLoop();
    return performance.now();
  }
  return lastYieldMs;
}

export async function putBlobAsync(store: LocalCasBlobStore, data: Buffer): Promise<{ sha256: string }> {
  return typeof store.put === 'function' ? await store.put(data) : store.putSync(data);
}

function normalizeExplicitOutputPrefixes(explicitOutputPaths?: readonly string[]): string[] {
  if (!explicitOutputPaths?.length) return [];
  const prefixes: string[] = [];
  for (const rawPattern of explicitOutputPaths) {
    const pattern = rawPattern.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
    // Ignore broad catch-all patterns so automatic build-dir exclusion stays active unless a build path is explicitly named.
    if (!pattern || pattern === '.' || pattern === '*' || pattern === '**') continue;
    const prefix = pattern.replace(/\/\*\*$/, '').replace(/\/\*$/, '');
    if (!prefix || prefix === '.' || prefix === '*' || prefix === '**') continue;
    prefixes.push(prefix);
  }
  return prefixes;
}

export function isExplicitOutputPath(relPath: string, explicitOutputPaths?: readonly string[]): boolean {
  const prefixes = normalizeExplicitOutputPrefixes(explicitOutputPaths);
  if (!prefixes.length) return false;
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return prefixes.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
}

export function isExplicitOutputAncestor(relDir: string, explicitOutputPaths?: readonly string[]): boolean {
  const prefixes = normalizeExplicitOutputPrefixes(explicitOutputPaths);
  if (!prefixes.length) return false;
  const normalized = relDir.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  return prefixes.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`) || prefix.startsWith(`${normalized}/`),
  );
}

/**
 * Returns true when `relPath` sits inside a generated/venv/build artifact directory
 * aligned with `ignoreWorkspaceEntry` (`WORKSPACE_GENERATED_DIRS`, `.git`, `.hg`, `.svn`, `node_modules`)
 * unless explicitly requested via `explicitOutputPaths` (`.git/` is always excluded).
 */
export function isExcludedBuildArtifactPath(
  relPath: string,
  explicitOutputPaths?: readonly string[],
): boolean {
  if (!relPath) return false;
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = normalized.split('/').filter(Boolean);
  if (!segments.length) return false;
  if (segments.some((s) => s.toLowerCase() === '.git')) return true;
  const hasExcludedBuildDir =
    segments.some((s) => /^(?:\.hg|\.svn|node_modules)$/i.test(s)) ||
    segments.slice(0, -1).some((s) => HEAVY_BUILD_ARTIFACT_DIRS.has(s.toLowerCase()));
  return hasExcludedBuildDir && !isExplicitOutputPath(normalized, explicitOutputPaths);
}

export interface SafeWorkspacePathOptions {
  readonly allowGeneratedDirs?: boolean;
  readonly explicitOutputPaths?: readonly string[];
}

export function isSafeWorkspaceRelPath(relPath: string, opts?: SafeWorkspacePathOptions): boolean {
  if (
    !relPath ||
    relPath.startsWith('~') ||
    /[\\:\0\uFFFD]/.test(relPath) ||
    Buffer.byteLength(relPath) > 1024
  ) {
    return false;
  }
  const segments = relPath.split('/');
  const explicitAllowed = Boolean(opts?.explicitOutputPaths?.length && isExplicitOutputPath(relPath, opts.explicitOutputPaths));
  const allowGenerated = opts?.allowGeneratedDirs === true || explicitAllowed;
  return !segments.some((seg, i) => {
    if (!seg || seg !== seg.trim() || seg.endsWith('.')) return true;
    if (/^(?:\.git|\.hg|\.svn)$/i.test(seg)) return true;
    const isDir = i < segments.length - 1;
    if (allowGenerated) {
      return !explicitAllowed && /^node_modules$/i.test(seg);
    }
    return ignoreWorkspaceEntry(seg, isDir);
  });
}

const expandedExcludedCache = new WeakMap<readonly string[], { key: string; prefixes: readonly string[] }>();

function expandExcludedPrefixes(excluded: readonly string[]): readonly string[] {
  if (excluded.length === 0) return excluded;
  const key = excluded.join('\0');
  const cached = expandedExcludedCache.get(excluded);
  if (cached && cached.key === key) return cached.prefixes;
  const seen = new Set<string>();
  const prefixes: string[] = [];
  for (const raw of excluded) {
    if (!seen.has(raw)) {
      seen.add(raw);
      prefixes.push(raw);
    }
    const projected = resolveProjectedRealpath(path.resolve(raw));
    if (projected.ok && !seen.has(projected.projected)) {
      seen.add(projected.projected);
      prefixes.push(projected.projected);
    }
  }
  expandedExcludedCache.set(excluded, { key, prefixes });
  return prefixes;
}

export function allowed(store: WorkspaceStore, root: string, name: string, opts?: SafeWorkspacePathOptions): boolean {
  if (!isSafeWorkspaceRelPath(name, opts)) return false;
  const target = path.join(root, name);
  const excluded = expandExcludedPrefixes(store.excluded);
  return !excluded.some(p => target === p || target.startsWith(p + path.sep) || target.startsWith(p + '-')) &&
    !isSensitiveFilePath(target, { workFileRoots: [root] }).blocked;
}

const MAX_UNREADABLE_ENTRY_SAMPLES = 16;

export interface PackageWorkspaceUnreadableEntry {
  readonly path: string;
  readonly code: 'EACCES' | 'EPERM';
}

export interface PackageWorkspaceOptions {
  readonly signal?: AbortSignal;
  readonly onUnreadableEntry?: (entry: PackageWorkspaceUnreadableEntry) => void;
}

function formatWorkspaceSnapshotWarning(
  skippedHardlinks: number,
  skippedSymlinks: readonly WorkspaceSymlinkInfo[],
): string | undefined {
  const parts: string[] = [];
  if (skippedHardlinks > 0) parts.push(`${skippedHardlinks} hard-linked regular file(s)`);
  if (skippedSymlinks.length > 0) parts.push(`${skippedSymlinks.length} symbolic link(s)`);
  return parts.length > 0
    ? `remote_cas_workspace_partial: skipped ${parts.join(' and ')} while creating the regular-file snapshot`
    : undefined;
}

export function extractPermissionDeniedCode(err: unknown): 'EACCES' | 'EPERM' | null {
  const direct = (err as NodeJS.ErrnoException | null)?.code;
  if (direct === 'EACCES' || direct === 'EPERM') return direct;
  if (err instanceof UploadSecurityError && err.code === 'PATH_DENIED') {
    const causeCode = (err.cause as NodeJS.ErrnoException | null)?.code;
    if (causeCode === 'EACCES' || causeCode === 'EPERM') return causeCode;
  }
  return null;
}

export function assertSafeRemoteWorkspaceRoot(dir: string): void {
  const unsafe = matchUnsafeRemoteWorkspaceRoot(dir);
  if (unsafe) {
    throw new Error(`remote_cas_unsafe_root: ${formatUnsafeRemoteWorkspaceRootMessage(dir, unsafe)}`);
  }
  if (dir.trim() && isForbiddenUploadRootPath(dir)) {
    throw new Error(
      `remote_cas_unsafe_root: Refusing to use forbidden system or internal state directory ${JSON.stringify(dir)} as a workspace root. Create and pass a dedicated subdirectory instead.`,
    );
  }
}

// The coordinator can supply an 8.3 path on Windows. Check each component
// before expanding it, including ancestors of reports not yet published.
export async function resolveDeliverablesDirectory(dir: string) {
  if (!path.isAbsolute(dir) || hasPathTraversalSegment(dir)) throw new Error('remote_cas_deliverables_dir_unsafe');
  const absolute = path.resolve(dir);
  const volume = path.parse(absolute).root;
  const parts = absolute.slice(volume.length).split(path.sep).filter(Boolean);
  let parent = await fsp.realpath(volume);
  for (const [index, part] of parts.entries()) {
    const candidate = path.join(parent, part);
    const st = await lstatOrNull(candidate);
    if (!st) return { root: path.join(parent, ...parts.slice(index)), exists: false };
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('remote_cas_deliverables_dir_unsafe');
    const real = await fsp.realpath(candidate);
    if (real !== candidate && (process.platform !== 'win32' || path.dirname(real) !== parent ||
        !sameEntry(await fsp.lstat(real), st))) {
      throw new Error('remote_cas_deliverables_dir_unsafe');
    }
    parent = real;
  }
  return { root: parent, exists: true };
}

export async function identityAsync(root: string): Promise<string> {
  assertSafeRemoteWorkspaceRoot(root);
  const st = await fsp.lstat(root, { bigint: true });
  if (!st.isDirectory() || (await fsp.realpath(root)) !== root || isForbiddenUploadRootPath(root)) {
    throw new Error('remote_cas_unsafe_root');
  }
  return st.dev + '/' + st.ino;
}

export type WorkspaceFile = { path: string; sha256: string; executable?: boolean; chunks?: string[] };

/**
 * Packages a host workspace or deliverables directory asynchronously into CAS blobs.
 * Uses `fs.promises` and async `store.cas.put` (libuv threadpool zstd + chunked SHA-256)
 * so packaging up to 24 MiB / 8,192 entries never stalls the Gateway event loop.
 * Issue reports use a separate budget and stream large files into ordered CAS blobs.
 */
export async function packageWorkspaceAsync(
  store: WorkspaceStore,
  dir: string,
  warn?: (files: number, bytes: number) => void,
  kind: 'workspace' | 'deliverables' = 'workspace',
  opts?: PackageWorkspaceOptions,
) {
  const limit = kind === 'deliverables' ? DELIVERABLE_MAX_TOTAL_BYTES : MAX_INPUT;
  const maxFiles = kind === 'deliverables' ? MAX_DELIVERABLE_FILES : MAX_WORKSPACE_FILES;
  if (kind === 'workspace') assertSafeRemoteWorkspaceRoot(dir);
  if (!path.isAbsolute(dir)) return;
  let root: string;
  if (kind === 'deliverables') {
    const resolved = await resolveDeliverablesDirectory(dir);
    if (!resolved.exists) return;
    root = resolved.root;
  } else {
    const dirStat = await lstatOrNull(dir);
    if (!dirStat) return;
    if (!dirStat.isDirectory()) throw new Error('remote_cas_unsafe_root');
    root = await fsp.realpath(dir);
  }
  const binding = { root, identity: await identityAsync(root) };
  const files: WorkspaceFile[] = [];
  const candidates: { name: string; rank: number }[] = [];
  let entries = 0, bytes = 0, omittedFiles = 0;
  let reason: string | undefined;
  let skippedUnreadableCount = 0;
  let skippedHardlinks = 0;
  const skippedSymlinks: WorkspaceSymlinkInfo[] = [];
  const skippedUnreadableSamples: PackageWorkspaceUnreadableEntry[] = [];
  const recordUnreadable = (relPath: string, code: 'EACCES' | 'EPERM'): void => {
    skippedUnreadableCount += 1;
    omittedFiles += 1;
    reason ??= 'permission_denied';
    const sample: PackageWorkspaceUnreadableEntry = { path: relPath, code };
    if (skippedUnreadableSamples.length < MAX_UNREADABLE_ENTRY_SAMPLES) {
      skippedUnreadableSamples.push(sample);
    }
    opts?.onUnreadableEntry?.(sample);
  };
  const dirs = [''];
  scan: for (const relative of dirs) {
    opts?.signal?.throwIfAborted();
    const folder = path.join(root, relative);
    const isTopLevel = relative === '';
    let realFolder: string;
    try {
      realFolder = await fsp.realpath(folder);
    } catch (err) {
      const permCode = extractPermissionDeniedCode(err);
      if (!isTopLevel && permCode) {
        recordUnreadable(relative, permCode);
        continue;
      }
      throw err;
    }
    if (realFolder !== folder) throw new Error('remote_cas_unsafe_directory');
    let handle: fs.Dir;
    try {
      handle = await fsp.opendir(folder);
    } catch (err) {
      const permCode = extractPermissionDeniedCode(err);
      if (!isTopLevel && permCode) {
        recordUnreadable(relative, permCode);
        continue;
      }
      throw err;
    }
    const names: string[] = [];
    const children: string[] = [];
    try {
      for await (const entry of handle) {
        opts?.signal?.throwIfAborted();
        if (++entries > MAX_ENTRIES) { reason = 'entry_limit'; break; }
        if (ignoreWorkspaceEntry(entry.name, entry.isDirectory())) continue;
        const name = relative ? relative + '/' + entry.name : entry.name;
        if (!allowed(store, root, name)) continue;
        if (entry.isDirectory()) children.push(name);
        else if (entry.isSymbolicLink()) {
          skippedSymlinks.push(classifyWorkspaceSymlink(path.join(root, name), name, root));
          omittedFiles += 1;
          reason ??= 'unsafe_entries';
        } else if (entry.isFile()) names.push(name);
      }
    } catch (err) {
      const permCode = extractPermissionDeniedCode(err);
      if (!isTopLevel && permCode) {
        recordUnreadable(relative, permCode);
        continue;
      }
      throw err;
    } finally {
      await handle.close().catch(() => {});
    }
    dirs.push(...children.sort());
    names.sort().forEach((name, rank) => candidates.push({ name, rank }));
    if (reason === 'entry_limit') break scan;
  }
  candidates.sort((a, b) => a.rank - b.rank);
  for (const { name } of candidates) {
    opts?.signal?.throwIfAborted();
    const target = path.join(root, name);
    let stat: fs.Stats;
    try {
      stat = await fsp.lstat(target);
    } catch (err) {
      const permCode = extractPermissionDeniedCode(err);
      if (permCode) {
        recordUnreadable(name, permCode);
        continue;
      }
      throw err;
    }
    if (!stat.isFile()) continue;
    if (stat.nlink !== 1) {
      skippedHardlinks += 1;
      omittedFiles += 1;
      reason ??= 'unsafe_entries';
      continue;
    }
    const maxBytes = Math.min(limit - bytes, DELIVERABLE_MAX_FILE_BYTES);
    if (files.length >= maxFiles || stat.size > maxBytes) {
      reason ??= files.length >= maxFiles ? 'file_limit' : 'byte_limit';
      omittedFiles++;
      continue;
    }
    if (kind === 'deliverables' && stat.size > DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES) {
      let opened: Awaited<ReturnType<typeof openFileSafelyAsync>>;
      try {
        opened = await openFileSafelyAsync(target, { allowRoots: [root], maxBytes });
      } catch (err) {
        const permCode = extractPermissionDeniedCode(err);
        if (permCode) {
          recordUnreadable(name, permCode);
          continue;
        }
        throw err;
      }
      const { fh, st, realPath } = opened;
      try {
        if (realPath !== target || !sameFileVersion(st, stat)) throw new Error('remote_cas_unsafe_path');
        const hash = createHash('sha256');
        const chunks: string[] = [];
        for (let offset = 0; offset < st.size; offset += DELIVERABLE_CHUNK_BYTES) {
          opts?.signal?.throwIfAborted();
          const buf = Buffer.allocUnsafe(Math.min(DELIVERABLE_CHUNK_BYTES, st.size - offset));
          let filled = 0;
          while (filled < buf.length) {
            const { bytesRead } = await fh.read(buf, filled, buf.length - filled, null);
            if (!bytesRead) {
              throw new Error(
                `remote_cas_artifact_changed:file_changed:${name} (short read at ${offset + filled}/${st.size} bytes)`,
              );
            }
            filled += bytesRead;
          }
          hash.update(buf);
          chunks.push((await store.cas.put(buf)).sha256);
        }
        if (!await stillPublished(target, st)) {
          throw new Error(`remote_cas_artifact_changed:file_changed:${name} (file modified during read)`);
        }
        files.push({ path: name, sha256: hash.digest('hex'), chunks });
        bytes += st.size;
      } finally {
        await fh.close();
      }
      continue;
    }
    let readRes: Awaited<ReturnType<typeof readFileSafelyAsync>>;
    try {
      readRes = await readFileSafelyAsync(target, {
        allowRoots: [root], maxBytes: Math.min(maxBytes, DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES),
      });
    } catch (err) {
      const permCode = extractPermissionDeniedCode(err);
      if (permCode) {
        recordUnreadable(name, permCode);
        continue;
      }
      throw err;
    }
    const { buffer, realPath } = readRes;
    if (kind === 'deliverables' && realPath !== target) throw new Error('remote_cas_unsafe_path');
    const putRes = await store.cas.put(buffer);
    files.push({
      path: name,
      sha256: putRes.sha256,
      ...(kind === 'workspace' && process.platform !== 'win32' ? { executable: (stat.mode & 0o111) !== 0 } : {}),
    });
    bytes += buffer.length;
  }
  if (reason) warn?.(files.length, bytes);
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const workspaceTruncation: WorkspaceTruncation = {
    truncated: !!reason, omittedFiles, ...(reason ? { reason } : {}), includedFiles: files.length, includedBytes: bytes,
  };
  const workspaceWarning = formatWorkspaceSnapshotWarning(skippedHardlinks, skippedSymlinks);
  return {
    binding,
    files,
    workspaceTruncation,
    skippedUnreadable: {
      count: skippedUnreadableCount,
      entries: skippedUnreadableSamples,
    },
    ...(skippedSymlinks.length > 0 ? { skippedSymlinks } : {}),
    ...(workspaceWarning ? { workspaceWarning } : {}),
  };
}

export type EntryIdentity = Pick<fs.Stats, 'dev' | 'ino' | 'birthtimeMs'>;

export async function lstatOrNull(target: string): Promise<fs.Stats | null> {
  return fsp.lstat(target).catch(err => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
}

// A path alone is not proof that its current contents belong to this writeback.
// Compare the published file even if the actor still holds its execution lease.
export function sameFileVersion(current: fs.Stats, expected: fs.Stats): boolean {
  return current.isFile() && current.nlink === 1 &&
    current.dev === expected.dev && current.ino === expected.ino &&
    current.size === expected.size && current.mtimeMs === expected.mtimeMs;
}

export async function stillPublished(target: string, published: fs.Stats): Promise<boolean> {
  const current = await fsp.lstat(target).catch(() => null);
  return !!current && sameFileVersion(current, published) &&
    current.ctimeMs === published.ctimeMs && (await fsp.realpath(target)) === target;
}

export function entryIdentity({ dev, ino, birthtimeMs }: fs.Stats): EntryIdentity {
  return { dev, ino, birthtimeMs };
}

export function sameEntry(actual: fs.Stats, expected: EntryIdentity): boolean {
  return actual.dev === expected.dev && actual.ino === expected.ino && actual.birthtimeMs === expected.birthtimeMs;
}

export const O_NOFOLLOW_SYNC = fs.constants.O_NOFOLLOW ?? 0;

export type WorkspaceSymlinkKind =
  | 'in_workspace_relative'
  | 'unsafe_escaping'
  | 'unsafe_absolute'
  | 'unsafe_backslash'
  | 'unsafe_loop'
  | 'unsafe_unreadable';

export interface WorkspaceSymlinkInfo {
  readonly path: string;
  readonly target?: string;
  readonly safe: boolean;
  readonly kind: WorkspaceSymlinkKind;
  readonly reason: string;
}

export interface GitWorkspaceFileState {
  readonly sha256: string;
  readonly executable?: boolean;
}

export function classifyWorkspaceSymlink(targetAbs: string, relPath: string, canonicalRoot: string): WorkspaceSymlinkInfo {
  const result = (
    kind: WorkspaceSymlinkKind,
    reason: string,
    target?: string,
    safe = false,
  ): WorkspaceSymlinkInfo => ({ path: relPath, ...(target !== undefined ? { target } : {}), safe, kind, reason });

  let rawTarget: string;
  try {
    rawTarget = fs.readlinkSync(targetAbs);
  } catch (err) {
    return result('unsafe_unreadable', `unable to read symlink target (${(err as NodeJS.ErrnoException).code ?? 'unknown'})`);
  }
  if (rawTarget.includes('\\')) {
    return result('unsafe_backslash', 'symlink target contains backslashes; use POSIX relative paths within the workspace', rawTarget);
  }
  if (path.isAbsolute(rawTarget) || rawTarget.startsWith('/') || rawTarget.startsWith('~') || /^[A-Za-z]:/.test(rawTarget)) {
    return result('unsafe_absolute', 'absolute symlink target is not portable across hosts; use a workspace-relative symlink', rawTarget);
  }
  const lexicalTarget = path.resolve(path.dirname(path.join(canonicalRoot, relPath)), rawTarget);
  if (!isPathWithinOrEqual(lexicalTarget, canonicalRoot)) {
    return result('unsafe_escaping', 'relative symlink target escapes workspace root', rawTarget);
  }
  try {
    if (!isPathWithinOrEqual(fs.realpathSync.native(targetAbs), canonicalRoot)) {
      return result('unsafe_escaping', 'resolved symlink target escapes workspace root', rawTarget);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') {
      return result('unsafe_loop', 'symlink loop detected; remove circular symlink', rawTarget);
    }
    if (code !== 'ENOENT') {
      return result('unsafe_unreadable', `unable to resolve symlink target (${code ?? 'unknown'})`, rawTarget);
    }
    let probe = path.dirname(lexicalTarget);
    while (isPathWithinOrEqual(probe, canonicalRoot)) {
      try {
        if (!isPathWithinOrEqual(fs.realpathSync.native(probe), canonicalRoot)) {
          return result('unsafe_escaping', 'dangling symlink traverses outside workspace root', rawTarget);
        }
        break;
      } catch (ancErr) {
        if ((ancErr as NodeJS.ErrnoException).code === 'ENOENT') {
          const parent = path.dirname(probe);
          if (parent === probe) break;
          probe = parent;
          continue;
        }
        return result('unsafe_unreadable', `unable to verify symlink ancestor (${(ancErr as NodeJS.ErrnoException).code ?? 'unknown'})`, rawTarget);
      }
    }
  }
  return result('in_workspace_relative', 'in-workspace relative symlink (skipped by regular-file CAS sync)', rawTarget, true);
}

async function openVerifiedRegularFileAsync(
  target: string,
  stat: fs.Stats,
  label = target,
): Promise<{ fh: fsp.FileHandle; mode: number }> {
  const fh = await fsp.open(target, fs.constants.O_RDONLY | O_NOFOLLOW_SYNC | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = await fh.stat();
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1 || opened.size !== stat.size) {
      const detail = !opened.isFile()
        ? 'not_regular_file'
        : opened.size !== stat.size
          ? `size ${stat.size} -> ${opened.size}`
          : opened.ino !== stat.ino || opened.dev !== stat.dev
            ? 'inode_replaced'
            : `nlink=${opened.nlink}`;
      throw new Error(`remote_cas_artifact_changed:file_changed:${sanitizeOutboundText(label)} (${detail})`);
    }
    return { fh, mode: opened.mode };
  } catch (err) {
    await fh.close().catch(() => {});
    throw err;
  }
}

export async function readVerifiedRegularFileAsync(
  target: string,
  stat: fs.Stats,
  label = target,
  signal?: AbortSignal,
): Promise<{ data: Buffer; mode: number }> {
  const { fh, mode } = await openVerifiedRegularFileAsync(target, stat, label);
  try {
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    const chunkSize = 1024 * 1024;
    while (offset < data.length) {
      signal?.throwIfAborted();
      const toRead = Math.min(chunkSize, data.length - offset);
      const { bytesRead } = await fh.read(data, offset, toRead, null);
      if (!bytesRead) {
        throw new Error(`remote_cas_artifact_changed:file_changed:${sanitizeOutboundText(label)} (truncated at ${offset}/${data.length} bytes)`);
      }
      offset += bytesRead;
    }
    const finalSize = (await fh.stat()).size;
    if (finalSize !== data.length) {
      throw new Error(`remote_cas_artifact_changed:file_changed:${sanitizeOutboundText(label)} (size changed ${data.length} -> ${finalSize})`);
    }
    return { data, mode };
  } finally {
    await fh.close().catch(() => {});
  }
}
