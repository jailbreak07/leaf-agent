import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry, rmWithRetry, withFsRetrySync } from '../../../../platform/src/index.ts';
import { extractFsErrnoCode } from '../credential-errors.ts';
import {
  SHARED_CODEX_PLUGINS_REL_PATH,
  ensureSharedCodexPlugins,
  linkStaticDirectoryIntoHome,
} from './shared-plugins.ts';

export const DEFAULT_SEED_SKIP_DIRS: ReadonlySet<string> = new Set([
  'cache',
  'caches',
  'logs',
  'log',
  'tmp',
  'temp',
  'sessions',
  'transcripts',
  'history',
  'conversations',
  'brain',
  'implicit',
  'annotations',
  'crashes',
  'presence',
  'bin',
  'builtin',
  'node_modules',
  '.git',
  '.leaf-active-leases',
]);

export const DEFAULT_SEED_REFRESH_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:auth|oauth|cred|credentials|token|tokens|account|accounts)[^/]*\.(?:json|toml|yaml|yml|pb|txt)$/i,
  /(?:^|\/)antigravity-oauth-token(?:-unified)?$/i,
  /(?:^|\/)\.credentials\.json$/i,
  /(?:^|\/)google_accounts\.json$/i,
  /(?:^|\/)oauth_creds\.json$/i,
];

/**
 * Control-plane managed config files (e.g. Codex `.codex/config.toml` / `config.toml`) that are
 * refreshed atomically alongside credentials whenever `refreshCredentials: true` is enabled,
 * preventing stale account/slot configs from persisting across re-login or seed updates.
 */
export const DEFAULT_SEED_REFRESH_CONFIG_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)config\.toml$/i,
];

export const DEFAULT_SEED_SKIP_FILE_PATTERNS: readonly RegExp[] = [
  /\.lock$/i,
  /\.pid$/i,
  /\.sock$/i,
  /-wal$/i,
  /-shm$/i,
  /^\.leaf-home-generation$/i,
  /^conversation_summaries\.db/i,
  /^jetbox_summaries_proto\.pb$/i,
  /^jetski_state\.pbtxt$/i,
  /^history\.jsonl$/i,
  /^last_conversations\.json$/i,
];

export type SeedHomeFailureKind =
  | 'seed_home_unreadable'
  | 'seed_dir_unreadable'
  | 'seed_credential_unreadable'
  | 'seed_target_unreadable'
  | 'seed_io_error';

export interface SeedHomeDiagnostic {
  readonly kind: SeedHomeFailureKind;
  readonly seedDir: string;
  readonly path: string;
  readonly relPath: string;
  readonly operation: 'stat' | 'readdir' | 'lstat' | 'readFile';
  readonly errnoCode: string;
  readonly isCredential?: boolean;
  readonly message: string;
}

export class SeedHomeError extends Error {
  /** Preserves POSIX errno code (e.g. `EACCES`, `EPERM`, `EIO`) for NodeJS.ErrnoException compatibility. */
  readonly code: string;
  readonly errnoCode: string;
  readonly kind: SeedHomeFailureKind;
  readonly seedDir: string;
  readonly failedPath: string;
  readonly relPath: string;
  readonly diagnostic: SeedHomeDiagnostic;

  constructor(diagnostic: SeedHomeDiagnostic, cause?: unknown) {
    super(
      `Failed to seed HOME (${diagnostic.kind}, ${diagnostic.errnoCode}) at "${diagnostic.path}" during ${diagnostic.operation}: ${diagnostic.message}`,
      cause !== undefined ? { cause } : undefined,
    );
    this.name = 'SeedHomeError';
    this.code = diagnostic.errnoCode;
    this.errnoCode = diagnostic.errnoCode;
    this.kind = diagnostic.kind;
    this.seedDir = diagnostic.seedDir;
    this.failedPath = diagnostic.path;
    this.relPath = diagnostic.relPath;
    this.diagnostic = diagnostic;
  }
}

export interface SeedHomeFsOps {
  readonly statSync?: typeof fs.statSync;
  readonly readdir?: typeof fsp.readdir;
  readonly lstat?: typeof fsp.lstat;
  readonly readFile?: typeof fsp.readFile;
}

const PERMISSION_OR_IO_ERRNOS: ReadonlySet<string> = new Set(['EACCES', 'EPERM', 'EIO']);

function isPermissionOrIoErrno(code: string): boolean {
  return PERMISSION_OR_IO_ERRNOS.has(code);
}

function createSeedHomeError(
  kind: SeedHomeFailureKind,
  seedDir: string,
  targetPath: string,
  relPath: string,
  operation: SeedHomeDiagnostic['operation'],
  errnoCode: string,
  err: unknown,
  isCredential?: boolean,
): SeedHomeError {
  return new SeedHomeError(
    {
      kind: errnoCode === 'EIO' ? 'seed_io_error' : kind,
      seedDir,
      path: targetPath,
      relPath,
      operation,
      errnoCode,
      ...(isCredential !== undefined ? { isCredential } : {}),
      message: err instanceof Error ? err.message : String(err),
    },
    err,
  );
}

async function sha256FileAsync(
  filePath: string,
  lstatFn: typeof fsp.lstat,
  readFileFn: typeof fsp.readFile,
): Promise<string | null> {
  try {
    const st = await lstatFn(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const buf = await readFileFn(filePath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return null;
  }
}

export async function copyFileAtomically(
  seedDir: string,
  src: string,
  dst: string,
  relPath: string,
  allowRefresh: boolean,
  isCredential: boolean,
  lstatFn: typeof fsp.lstat,
  readFileFn: typeof fsp.readFile,
): Promise<boolean> {
  let exists = false;
  try {
    const dstStat = await lstatFn(dst);
    if (dstStat.isSymbolicLink() || !dstStat.isFile()) return false;
    exists = true;
  } catch (err) {
    const code = extractFsErrnoCode(err);
    if (code !== 'ENOENT') {
      if (isPermissionOrIoErrno(code)) {
        throw createSeedHomeError('seed_target_unreadable', seedDir, dst, relPath, 'lstat', code, err, isCredential);
      }
      return false;
    }
  }

  if (exists && !allowRefresh) return false;

  let srcBuf: Buffer;
  let srcOp: 'lstat' | 'readFile' = 'lstat';
  try {
    const srcStat = await lstatFn(src);
    if (srcStat.isSymbolicLink() || !srcStat.isFile()) return false;
    srcOp = 'readFile';
    srcBuf = await readFileFn(src);
  } catch (err) {
    const code = extractFsErrnoCode(err);
    if (code === 'ENOENT') return false;
    if ((code === 'EACCES' || code === 'EPERM') && !isCredential) return false;
    if (isPermissionOrIoErrno(code)) {
      throw createSeedHomeError(
        isCredential ? 'seed_credential_unreadable' : 'seed_home_unreadable',
        seedDir,
        src,
        relPath,
        srcOp,
        code,
        err,
        isCredential,
      );
    }
    throw err;
  }

  if (exists) {
    const srcHash = crypto.createHash('sha256').update(srcBuf).digest('hex');
    const dstHash = await sha256FileAsync(dst, lstatFn, readFileFn);
    if (srcHash === dstHash) return false;
  }

  await fsp.mkdir(path.dirname(dst), { recursive: true, mode: 0o700 });
  const tmp = `${dst}.seed-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmp, srcBuf, { mode: 0o600, flag: 'wx' });
    try {
      await fsp.chmod(tmp, 0o600);
    } catch {
      // Best-effort permission hardening on platforms that ignore POSIX modes.
    }
    await renameWithRetry(tmp, dst);
    return true;
  } catch (err) {
    await rmWithRetry(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export interface DeferredSeedFile {
  readonly src: string;
  readonly dst: string;
  readonly relPosix: string;
  readonly allowRefresh: boolean;
}

export interface SeedDirectoryOptions {
  readonly maxDepth?: number;
  readonly skipDirs?: readonly string[];
  readonly skipFilePatterns?: readonly RegExp[];
  readonly refreshCredentials?: boolean;
  readonly refreshFilePatterns?: readonly RegExp[];
  readonly fsOps?: SeedHomeFsOps;
  /**
   * @internal When provided, credential files (and any paths in `deferRelPaths`) are recorded
   * here instead of being read/copied during the unlocked recursive walk so the caller can copy
   * them atomically inside `withSlotCredentialLock`.
   */
  readonly deferCredentialsInto?: DeferredSeedFile[];
  readonly deferRelPaths?: ReadonlySet<string>;
  /** Persistent root used to share immutable `.codex/plugins` trees across worker homes. */
  readonly sharedStaticRoot?: string;
}

/**
 * Recursively copies regular files from `seedDir` into `targetDir`.
 * Never overwrites existing non-credential files, never follows symlinks in `seedDir` or `targetDir`,
 * skips transient caches/logs/conversations and lock/WAL/socket files, and fails closed with
 * `SeedHomeError` on permission/IO errors (`EACCES`/`EPERM`/`EIO`) on the seed root, non-skipped
 * seed subdirectories, target paths, or credential files while remaining compatible with missing
 * optional seed directories (`ENOENT`/`ENOTDIR`).
 */
export async function seedHomeDirectory(
  seedDir: string,
  targetDir: string,
  opts: SeedDirectoryOptions = {},
): Promise<number> {
  const maxDepth = Math.max(0, opts.maxDepth ?? 6);
  const statSyncFn = opts.fsOps?.statSync ?? fs.statSync;
  const readdirFn = opts.fsOps?.readdir ?? fsp.readdir;
  const lstatFn = opts.fsOps?.lstat ?? fsp.lstat;
  const readFileFn = opts.fsOps?.readFile ?? fsp.readFile;

  const skipDirs = new Set(DEFAULT_SEED_SKIP_DIRS);
  if (opts.skipDirs) {
    for (const d of opts.skipDirs) skipDirs.add(d.toLowerCase());
  }
  const skipFiles = opts.skipFilePatterns
    ? [...DEFAULT_SEED_SKIP_FILE_PATTERNS, ...opts.skipFilePatterns]
    : DEFAULT_SEED_SKIP_FILE_PATTERNS;
  const credentialPatterns = opts.refreshFilePatterns ?? DEFAULT_SEED_REFRESH_CREDENTIAL_PATTERNS;
  const configPatterns = opts.refreshFilePatterns ? [] : DEFAULT_SEED_REFRESH_CONFIG_PATTERNS;
  const refreshPatterns = opts.refreshCredentials
    ? [...credentialPatterns, ...configPatterns]
    : [];

  const resolvedSeed = path.resolve(seedDir);
  let seedStat: fs.Stats;
  try {
    seedStat = withFsRetrySync(() => statSyncFn(resolvedSeed));
  } catch (err) {
    const code = extractFsErrnoCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return 0;
    }
    throw createSeedHomeError('seed_home_unreadable', resolvedSeed, resolvedSeed, '.', 'stat', code, err);
  }
  if (!seedStat.isDirectory()) return 0;

  let rootEntries: fs.Dirent[];
  try {
    rootEntries = await readdirFn(resolvedSeed, { withFileTypes: true });
  } catch (err) {
    const code = extractFsErrnoCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return 0;
    }
    throw createSeedHomeError('seed_home_unreadable', resolvedSeed, resolvedSeed, '.', 'readdir', code, err);
  }

  let copied = 0;

  const walk = async (
    srcDir: string,
    dstDir: string,
    relPrefix: string,
    depth: number,
    preloadedEntries?: fs.Dirent[],
  ): Promise<void> => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    if (preloadedEntries !== undefined) {
      entries = preloadedEntries;
    } else {
      try {
        entries = await readdirFn(srcDir, { withFileTypes: true });
      } catch (err) {
        const code = extractFsErrnoCode(err);
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          return;
        }
        throw createSeedHomeError(
          depth === 0 ? 'seed_home_unreadable' : 'seed_dir_unreadable',
          resolvedSeed,
          srcDir,
          relPrefix || '.',
          'readdir',
          code,
          err,
        );
      }
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const src = path.join(srcDir, entry.name);
      const dst = path.join(dstDir, entry.name);
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        if (opts.sharedStaticRoot && relPosix === SHARED_CODEX_PLUGINS_REL_PATH) {
          const sharedPlugins = await ensureSharedCodexPlugins(src, opts.sharedStaticRoot);
          await linkStaticDirectoryIntoHome(sharedPlugins, dst);
          continue;
        }
        if (skipDirs.has(entry.name.toLowerCase())) continue;
        try {
          const existingDst = await lstatFn(dst);
          if (existingDst.isSymbolicLink() || !existingDst.isDirectory()) continue;
        } catch (err) {
          const code = extractFsErrnoCode(err);
          if (code !== 'ENOENT') {
            if (isPermissionOrIoErrno(code)) {
              throw createSeedHomeError('seed_target_unreadable', resolvedSeed, dst, relPosix, 'lstat', code, err);
            }
            continue;
          }
          await fsp.mkdir(dst, { recursive: true, mode: 0o700 });
        }
        await walk(src, dst, relPosix, depth + 1);
      } else if (entry.isFile()) {
        if (skipFiles.some((re) => re.test(entry.name))) continue;
        const isCredential =
          credentialPatterns.some((re) => re.test(relPosix)) ||
          Boolean(opts.deferRelPaths?.has(relPosix));
        const allowRefresh = refreshPatterns.some((re) => re.test(relPosix));
        if (isCredential && opts.deferCredentialsInto) {
          opts.deferCredentialsInto.push({ src, dst, relPosix, allowRefresh });
          continue;
        }
        const didCopy = await copyFileAtomically(
          resolvedSeed,
          src,
          dst,
          relPosix,
          allowRefresh,
          isCredential,
          lstatFn,
          readFileFn,
        );
        if (didCopy) copied += 1;
      }
    }
  };

  await fsp.mkdir(targetDir, { recursive: true, mode: 0o700 });
  await walk(resolvedSeed, targetDir, '', 0, rootEntries);
  return copied;
}
