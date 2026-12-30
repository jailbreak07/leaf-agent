import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { computeSha256, computeSha256Async, sleepWithAbort, type LocalCasBlobStore } from './blob-store.ts';
import { formatRemoteCasUploadError, isRetryableCasPushError } from './cas-http-client.ts';
import { sanitizeOutboundText } from './guardrails/index.ts';
import { normalizeExtractedTreePermissionsSync } from './tar-command.ts';
import {
  GIT_SYNC_BUNDLE_CHUNK_BYTES,
  GIT_SYNC_LEGACY_SINGLE_BUNDLE_BYTES,
  GIT_SYNC_MAX_BUNDLE_BYTES,
  GIT_SYNC_MAX_BUNDLE_CHUNKS,
  GIT_SYNC_MAX_PATCH_BYTES,
  GIT_SYNC_MAX_UNTRACKED_BYTES,
  GIT_SYNC_MAX_UNTRACKED_FILES,
  assertNotSymlinkChainSync,
  assertSafeGitPatch,
  assertSafeGitRelPath,
  buildNeutralizedGitDriverConfigArgs,
  createShallowGitBundleAsync,
  execGitAsync,
  execGitBufferAsync,
  isValidGitCommitSha,
  isValidSha256Hex,
  readGitCheckoutEol,
  rollbackGitCheckout,
  writeAllToHandleAsync,
} from './git-sync.ts';
import {
  DELIVERABLE_CHUNK_BYTES,
  DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES,
  DELIVERABLE_MAX_CHUNKS,
  DELIVERABLE_MAX_FILE_BYTES,
  DELIVERABLE_MAX_TOTAL_BYTES,
  REMOTE_CAS_MAX_WORKSPACE_ARTIFACTS,
  WORKSPACE_GENERATED_DIRS,
  deliverableInputBlobRefs,
  ignoreWorkspaceEntry,
  type GitSyncManifest,
  type GitSyncUntrackedFile,
  type RemoteDeliverableArtifact,
  type WorkspaceTruncation,
} from './protocol.ts';
import {
  ISSUE_DELIVERABLES_ID_RE,
  UploadSecurityError,
  assertWithinWriteScope,
  ensureIssueDeliverablesDirSync,
  formatUnsafeRemoteWorkspaceRootMessage,
  hasPathTraversalSegment,
  hashFileSafelyAsync,
  hashOpenFileAsync,
  isForbiddenUploadRootPath,
  isPathWithinOrEqual,
  isSensitiveFilePath,
  matchUnsafeRemoteWorkspaceRoot,
  normalizeDeliverablesFilePath,
  openFileSafelyAsync,
  parseIssueDeliverablesDirPath,
  readFileSafelyAsync,
} from '../../platform/src/index.ts';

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
const MAX_FILES = MAX_DELIVERABLE_FILES;
const MAX_INPUT = 24 * 1024 * 1024;
const MAX_OUTPUT = 32 * 1024 * 1024;
const MAX_ENTRIES = 8192;
const INLINE_UNDO_FILE_BYTES = 64 * 1024;
const INLINE_UNDO_BATCH_BYTES = 512 * 1024;
const DELIVERABLE_BACKUP_NAME = /^\.leaf-deliv-backup-[0-9a-f-]{36}$/;
const WORKSPACE_TEMP_NAME = /^\.leaf-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HOST_UNDO_DIR_NAME = '.leaf-host-undo';
const HOST_UNDO_BLOB_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.undo$/;
const DEFAULT_HOST_UNDO_ORPHAN_MIN_AGE_MS = 10 * 60 * 1000;
const inFlightUndoBlobs = new Set<string>();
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

async function maybeYieldEventLoop(lastYieldMs: number): Promise<number> {
  const now = performance.now();
  if (now - lastYieldMs >= EVENT_LOOP_YIELD_BUDGET_MS) {
    await yieldEventLoop();
    return performance.now();
  }
  return lastYieldMs;
}

async function putBlobAsync(store: LocalCasBlobStore, data: Buffer): Promise<{ sha256: string }> {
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

function isExplicitOutputAncestor(relDir: string, explicitOutputPaths?: readonly string[]): boolean {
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

interface SafeWorkspacePathOptions {
  readonly allowGeneratedDirs?: boolean;
  readonly explicitOutputPaths?: readonly string[];
}

function isSafeWorkspaceRelPath(relPath: string, opts?: SafeWorkspacePathOptions): boolean {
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

function allowed(store: WorkspaceStore, root: string, name: string, opts?: SafeWorkspacePathOptions): boolean {
  if (!isSafeWorkspaceRelPath(name, opts)) return false;
  const target = path.join(root, name);
  return !store.excluded.some(p => target === p || target.startsWith(p + path.sep) || target.startsWith(p + '-')) &&
    !isSensitiveFilePath(target, { workFileRoots: [root] }).blocked;
}

const MAX_UNREADABLE_ENTRY_SAMPLES = 16;

export interface PackageWorkspaceUnreadableEntry {
  readonly path: string;
  readonly code: 'EACCES' | 'EPERM';
}

export interface PackageWorkspaceOptions {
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

function extractPermissionDeniedCode(err: unknown): 'EACCES' | 'EPERM' | null {
  const direct = (err as NodeJS.ErrnoException | null)?.code;
  if (direct === 'EACCES' || direct === 'EPERM') return direct;
  if (err instanceof UploadSecurityError && err.code === 'PATH_DENIED') {
    const causeCode = (err.cause as NodeJS.ErrnoException | null)?.code;
    if (causeCode === 'EACCES' || causeCode === 'EPERM') return causeCode;
  }
  return null;
}

function assertSafeRemoteWorkspaceRoot(dir: string): void {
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
async function resolveDeliverablesDirectory(dir: string) {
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

async function identityAsync(root: string): Promise<string> {
  assertSafeRemoteWorkspaceRoot(root);
  const st = await fsp.lstat(root, { bigint: true });
  if (!st.isDirectory() || (await fsp.realpath(root)) !== root || isForbiddenUploadRootPath(root)) {
    throw new Error('remote_cas_unsafe_root');
  }
  return st.dev + '/' + st.ino;
}

type WorkspaceFile = { path: string; sha256: string; executable?: boolean; chunks?: string[] };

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

export interface PackageGitWorkspaceResult {
  readonly binding: { root: string; identity: string };
  readonly gitCommonDir: string;
  readonly gitSync: GitSyncManifest & { branch?: string; head?: string; repoKey?: string };
  readonly skippedSymlinks?: WorkspaceSymlinkInfo[];
  readonly omittedUntracked?: GitWorkspaceOmittedUntracked[];
  readonly workspaceWarning?: string;
}

export interface PackageGitWorkspaceOptions {
  readonly lastSyncedCommit?: string;
  /**
   * Optional list of recent commits confirmed present in the target node's shared
   * bare-repo pool for this repository (ordered most-recent first). Allows cross-worker
   * incremental bundles even when a new `(actorId, issueId)` workspace starts fresh.
   */
  readonly syncedCommits?: readonly string[];
  readonly signal?: AbortSignal;
  /**
   * When true (default), non-incremental base bundles pack only the depth-1 snapshot at `HEAD`
   * instead of full Git history, avoiding the 32 MiB cap on large/long-lived repositories.
   * Set to `false` only when full commit history is explicitly required.
   */
  readonly shallow?: boolean;
  readonly maxBundleBytes?: number;
  /** Max size of a single unchunked `bundleSha256` blob before switching to `bundleChunks` (default 32 MiB). */
  readonly singleBundleMaxBytes?: number;
  /** Chunk size when splitting large bundles into `bundleChunks` CAS blobs (default 8 MiB, max 32 MiB). */
  readonly bundleChunkBytes?: number;
  readonly maxUntrackedFiles?: number;
  readonly maxUntrackedBytes?: number;
  /** Explicit relative output paths/prefixes allowed inside heavy build dirs (e.g. `target/release/app`). */
  readonly explicitOutputPaths?: readonly string[];
  /** Test hook invoked after bundle/diff packaging and before final HEAD drift verification. */
  readonly onBeforeHeadVerify?: (attempt: number, baseCommit: string) => Promise<void> | void;
  /** Test/telemetry hook invoked whenever a new git bundle is actually built (not served from cache). */
  readonly onBundleCreate?: (mode: 'shallow' | 'full' | 'incremental') => void;
}

const MAX_GIT_HEAD_DRIFT_RETRIES = 3;
const MAX_BASE_BUNDLE_CACHE_ENTRIES = 128;

interface BaseBundleCacheEntry {
  readonly bundleSha256?: string;
  readonly bundleChunks?: readonly string[];
  readonly sizeBytes: number;
}

type BaseBundleBuildResult =
  | { readonly drifted: true }
  | { readonly drifted: false; readonly entry: BaseBundleCacheEntry };

interface BaseBundleCacheState {
  readonly entries: Map<string, BaseBundleCacheEntry>;
  readonly inFlight: Map<string, Promise<BaseBundleBuildResult>>;
}

const baseBundleCacheByStore = new WeakMap<LocalCasBlobStore, BaseBundleCacheState>();

function getBaseBundleCacheState(cas: LocalCasBlobStore): BaseBundleCacheState {
  let state = baseBundleCacheByStore.get(cas);
  if (!state) {
    state = { entries: new Map(), inFlight: new Map() };
    baseBundleCacheByStore.set(cas, state);
  }
  return state;
}

function setBaseBundleCacheEntry(state: BaseBundleCacheState, key: string, entry: BaseBundleCacheEntry): void {
  state.entries.delete(key);
  state.entries.set(key, entry);
  while (state.entries.size > MAX_BASE_BUNDLE_CACHE_ENTRIES) {
    const oldestKey = state.entries.keys().next().value;
    if (oldestKey === undefined) break;
    state.entries.delete(oldestKey);
  }
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new Error('git_sync_aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('git_sync_aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export async function resolveGitCommonDir(root: string, signal?: AbortSignal): Promise<string> {
  try {
    const raw = (await execGitAsync(['rev-parse', '--git-common-dir'], { cwd: root, signal })).trim();
    if (raw) {
      const abs = path.isAbsolute(raw) ? raw : path.resolve(root, raw);
      return await fsp.realpath(abs);
    }
  } catch {
    // Fall back to canonical worktree root if common-dir lookup fails.
  }
  return root;
}

export function computeGitRepoKey(gitCommonDir: string): string {
  return createHash('sha256').update(gitCommonDir, 'utf8').digest('hex').slice(0, 32);
}

/**
 * Checks whether every boundary commit of `prevCommit..baseCommit` is `prevCommit` itself.
 * When a `--no-ff` merge pulls in a sibling branch forked from an ancestor earlier than
 * `prevCommit`, `git bundle create prevCommit..HEAD` emits that earlier ancestor as an
 * additional prerequisite (`-<ancestor>`), which a depth-1 shallow remote mirror lacks.
 */
async function hasOnlySingleBoundaryCommit(
  root: string,
  prevCommit: string,
  baseCommit: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const out = await execGitAsync(['rev-list', '--boundary', `${prevCommit}..${baseCommit}`], {
    cwd: root,
    signal,
  });
  for (const line of out.split(/\r?\n/)) {
    if (!line.startsWith('-')) continue;
    const sha = line.slice(1).trim().toLowerCase();
    if (!isValidGitCommitSha(sha) || sha !== prevCommit) {
      return false;
    }
  }
  return true;
}

const MAX_GIT_BUNDLE_HEADER_BYTES = 1024 * 1024;

/**
 * Parses prerequisite commit SHAs (`-<sha>`) from a Git v2/v3 bundle header.
 * Returns `null` if the header cannot be parsed cleanly so callers fail safe to a base bundle.
 */
async function readGitBundlePrerequisites(bundlePath: string): Promise<string[] | null> {
  const fh = await fsp.open(bundlePath, 'r');
  try {
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(64 * 1024);
    let totalBytes = 0;
    let combined = Buffer.alloc(0);
    let headerEnd = -1;
    while (totalBytes < MAX_GIT_BUNDLE_HEADER_BYTES) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, totalBytes);
      if (bytesRead === 0) break;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      totalBytes += bytesRead;
      combined = Buffer.concat(chunks);
      headerEnd = combined.indexOf('\n\n');
      if (headerEnd !== -1) break;
    }
    if (headerEnd === -1) return null;
    const headerText = combined.subarray(0, headerEnd).toString('utf8');
    const prerequisites: string[] = [];
    for (const rawLine of headerText.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (!line.startsWith('-')) continue;
      const sha = line.slice(1).split(/\s+/)[0]?.toLowerCase() ?? '';
      if (!isValidGitCommitSha(sha)) return null;
      prerequisites.push(sha);
    }
    return prerequisites;
  } finally {
    await fh.close();
  }
}

/**
 * Asynchronously packages a Git repository root using shallow/cached base `git bundle` or
 * incremental `git bundle` + uncommitted binary patch + `.gitignore`-respecting untracked files.
 * Returns `null` when `dir` is not a Git repository root or has no `HEAD` commit so callers
 * can fall back to `packageWorkspaceAsync`.
 */
export async function packageGitWorkspace(
  store: WorkspaceStore,
  dir: string,
  opts?: PackageGitWorkspaceOptions,
): Promise<PackageGitWorkspaceResult | null> {
  assertSafeRemoteWorkspaceRoot(dir);
  if (!path.isAbsolute(dir)) return null;
  let dirStat: fs.Stats;
  try {
    dirStat = await fsp.lstat(dir);
  } catch {
    return null;
  }
  if (!dirStat.isDirectory()) throw new Error('remote_cas_unsafe_root');
  const requestedRoot = await fsp.realpath(dir);

  // Bind Git synchronization to the repository root even when the requested
  // workspace is a monorepo subdirectory. The relative subdirectory is carried
  // separately so the remote driver starts in the same working directory.
  let topLevelRaw: string;
  try {
    topLevelRaw = (await execGitAsync(['rev-parse', '--show-toplevel'], { cwd: requestedRoot, signal: opts?.signal })).trim();
  } catch {
    return null;
  }
  if (!topLevelRaw) return null;
  let topLevelReal: string;
  try {
    topLevelReal = await fsp.realpath(topLevelRaw);
  } catch {
    return null;
  }
  const workspaceSubdir = path.relative(topLevelReal, requestedRoot).replaceAll(path.sep, '/');
  if (workspaceSubdir.split('/').some((part) => part === '..')) return null;
  const root = topLevelReal;
  const rootId = await identityAsync(root);

  const gitCommonDir = await resolveGitCommonDir(root, opts?.signal);
  const repoKey = computeGitRepoKey(gitCommonDir);
  const useShallowBase = opts?.shallow !== false;
  const maxBundleBytes = opts?.maxBundleBytes ?? GIT_SYNC_MAX_BUNDLE_BYTES;
  const singleBundleMaxBytes = Math.min(
    GIT_SYNC_LEGACY_SINGLE_BUNDLE_BYTES,
    Math.max(1, Math.trunc(opts?.singleBundleMaxBytes ?? GIT_SYNC_LEGACY_SINGLE_BUNDLE_BYTES)),
  );
  const bundleChunkBytes = Math.min(
    GIT_SYNC_LEGACY_SINGLE_BUNDLE_BYTES,
    Math.max(1, Math.trunc(opts?.bundleChunkBytes ?? GIT_SYNC_BUNDLE_CHUNK_BYTES)),
  );
  const maxUntrackedFiles = opts?.maxUntrackedFiles ?? GIT_SYNC_MAX_UNTRACKED_FILES;
  const maxUntrackedBytes = opts?.maxUntrackedBytes ?? GIT_SYNC_MAX_UNTRACKED_BYTES;
  const candidatePrevCommits: string[] = [];
  const seenPrevCommits = new Set<string>();
  const addPrevCandidate = (sha: string | undefined): void => {
    if (!isValidGitCommitSha(sha)) return;
    const normalized = sha.toLowerCase();
    if (seenPrevCommits.has(normalized)) return;
    seenPrevCommits.add(normalized);
    candidatePrevCommits.push(normalized);
  };
  addPrevCandidate(opts?.lastSyncedCommit);
  if (opts?.syncedCommits) {
    for (const sha of opts.syncedCommits) {
      addPrevCandidate(sha);
      if (candidatePrevCommits.length >= 16) break;
    }
  }
  const cacheState = getBaseBundleCacheState(store.cas);

  for (let attempt = 1; attempt <= MAX_GIT_HEAD_DRIFT_RETRIES; attempt += 1) {
    let baseCommit: string;
    try {
      baseCommit = (await execGitAsync(['rev-parse', '--verify', 'HEAD'], { cwd: root, signal: opts?.signal })).trim().toLowerCase();
    } catch {
      // Unborn branch (empty repo with no commits yet) -> fall back to file snapshot.
      return null;
    }
    if (!isValidGitCommitSha(baseCommit)) return null;

    let incremental = false;
    let parentCommit: string | undefined;
    let needsBundle = true;
    let bundleRange = 'HEAD';

    if (candidatePrevCommits.length > 0) {
      if (seenPrevCommits.has(baseCommit)) {
        incremental = true;
        parentCommit = baseCommit;
        needsBundle = false;
      } else {
        for (const cand of candidatePrevCommits) {
          try {
            await execGitAsync(['merge-base', '--is-ancestor', cand, baseCommit], { cwd: root, signal: opts?.signal });
            if (await hasOnlySingleBoundaryCommit(root, cand, baseCommit, opts?.signal)) {
              incremental = true;
              parentCommit = cand;
              bundleRange = `${cand}..HEAD`;
              break;
            }
          } catch (err) {
            if (opts?.signal?.aborted) throw err;
            // History diverged or candidate is not an ancestor; try next candidate.
          }
        }
      }
    }

    let isShallowBundle = !incremental && useShallowBase;
    let bundleSha256: string | undefined;
    let bundleChunks: readonly string[] | undefined;
    let bundleSizeBytes: number | undefined;
    let bundleDrifted = false;
    if (needsBundle) {
      const storeBundleInCas = async (bundlePath: string, precheckedSizeBytes?: number): Promise<BaseBundleCacheEntry> => {
        const sizeBytes = precheckedSizeBytes ?? (await fsp.stat(bundlePath)).size;
        if (sizeBytes > maxBundleBytes) {
          throw new Error(`remote_cas_git_sync_bundle_too_large:${sizeBytes}`);
        }
        if (sizeBytes <= singleBundleMaxBytes) {
          const bundleBuf = await fsp.readFile(bundlePath);
          if (bundleBuf.byteLength > maxBundleBytes) {
            throw new Error(`remote_cas_git_sync_bundle_too_large:${bundleBuf.byteLength}`);
          }
          if (bundleBuf.byteLength <= singleBundleMaxBytes) {
            const sha256 = (await store.cas.put(bundleBuf)).sha256;
            return { bundleSha256: sha256, sizeBytes: bundleBuf.byteLength };
          }
        }
        const estimatedChunks = Math.ceil(sizeBytes / bundleChunkBytes);
        if (estimatedChunks > GIT_SYNC_MAX_BUNDLE_CHUNKS) {
          throw new Error(`remote_cas_git_sync_bundle_too_large:${sizeBytes}`);
        }
        const chunks: string[] = [];
        let totalBytes = 0;
        const fh = await fsp.open(bundlePath, 'r');
        try {
          const readBuf = Buffer.allocUnsafe(bundleChunkBytes);
          while (true) {
            let filled = 0;
            while (filled < bundleChunkBytes) {
              const { bytesRead } = await fh.read(readBuf, filled, bundleChunkBytes - filled, null);
              if (bytesRead === 0) break;
              filled += bytesRead;
            }
            if (filled === 0) break;
            totalBytes += filled;
            if (totalBytes > maxBundleBytes) {
              throw new Error(`remote_cas_git_sync_bundle_too_large:${totalBytes}`);
            }
            if (chunks.length >= GIT_SYNC_MAX_BUNDLE_CHUNKS) {
              throw new Error(`remote_cas_git_sync_bundle_too_large:${totalBytes}`);
            }
            // Copy slice before passing to async CAS put so next iteration's readBuf reuse cannot mutate it.
            const chunkCopy = Buffer.from(readBuf.subarray(0, filled));
            const sha256 = (await store.cas.put(chunkCopy)).sha256;
            chunks.push(sha256);
          }
        } finally {
          await fh.close().catch(() => {});
        }
        if (chunks.length === 0) {
          throw new Error('git_sync_cmd_failed: empty git bundle');
        }
        return { bundleChunks: chunks, sizeBytes: totalBytes };
      };

      const assignBundleEntry = (entry: BaseBundleCacheEntry): void => {
        bundleSha256 = entry.bundleSha256;
        bundleChunks = entry.bundleChunks;
        bundleSizeBytes = entry.sizeBytes;
      };

      if (incremental) {
        const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-git-sync-'));
        try {
          opts?.onBundleCreate?.('incremental');
          const bundlePath = path.join(tmpDir, 'sync.bundle');
          await execGitAsync(['bundle', 'create', bundlePath, bundleRange], { cwd: root, signal: opts?.signal });
          // Verify bundle HEAD matches pinned baseCommit before trusting/reading bytes.
          const headsOut = (await execGitAsync(['bundle', 'list-heads', bundlePath], { cwd: root, signal: opts?.signal })).trim();
          const bundleHead = headsOut.split(/\s+/)[0]?.toLowerCase();
          if (bundleHead !== baseCommit) {
            bundleDrifted = true;
          } else {
            // Defense-in-depth: ensure the packed bundle requires no prerequisite other than parentCommit
            // (a depth-1 shallow remote mirror only guarantees parentCommit, not earlier merge ancestors).
            const prerequisites = await readGitBundlePrerequisites(bundlePath);
            if (!prerequisites || !parentCommit || prerequisites.some((sha) => sha !== parentCommit)) {
              incremental = false;
              parentCommit = undefined;
              isShallowBundle = useShallowBase;
            } else {
              // Stat/stream before reading into memory to prevent OOM on oversized bundles.
              assignBundleEntry(await storeBundleInCas(bundlePath));
            }
          }
        } finally {
          await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      }

      if (!incremental && !bundleDrifted) {
        // Shared per-repo (gitCommonDir) base bundle cache: new workers/worktrees on the same
        // repository & commit reuse the cached CAS bundle without re-running git pack/bundle.
        const cacheKey = `${gitCommonDir}\0${baseCommit}\0${isShallowBundle ? 'shallow' : 'full'}\0${singleBundleMaxBytes}\0${bundleChunkBytes}`;
        const cached = cacheState.entries.get(cacheKey);
        const cachedShas = cached
          ? (cached.bundleSha256 ? [cached.bundleSha256] : [...(cached.bundleChunks ?? [])])
          : [];
        let cachedAllPresent = cached !== undefined && cachedShas.length > 0;
        if (cachedAllPresent) {
          for (const sha of cachedShas) {
            if (!(await store.cas.stat(sha))) {
              cachedAllPresent = false;
              break;
            }
          }
        }
        if (cached && cachedAllPresent) {
          setBaseBundleCacheEntry(cacheState, cacheKey, cached);
          if (cached.sizeBytes > maxBundleBytes) {
            throw new Error(`remote_cas_git_sync_bundle_too_large:${cached.sizeBytes}`);
          }
          // Refresh mtime on cache hit so Kernel CAS GC cannot unlink a reused bundle
          // that was originally packed near the 30-minute unreferenced grace boundary.
          for (const sha of cachedShas) {
            touchCasBlob(store.cas, sha);
          }
          assignBundleEntry(cached);
        } else {
          if (cached) cacheState.entries.delete(cacheKey);
          const inFlightKey = `${cacheKey}\0${maxBundleBytes}`;
          let buildPromise = cacheState.inFlight.get(inFlightKey);
          if (!buildPromise) {
            buildPromise = (async (): Promise<BaseBundleBuildResult> => {
              const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-git-sync-'));
              try {
                const bundlePath = path.join(tmpDir, 'sync.bundle');
                let precheckedSizeBytes: number | undefined;
                if (isShallowBundle) {
                  opts?.onBundleCreate?.('shallow');
                  precheckedSizeBytes = (await createShallowGitBundleAsync({
                    cwd: root,
                    baseCommit,
                    bundlePath,
                    maxBundleBytes,
                  })).sizeBytes;
                } else {
                  opts?.onBundleCreate?.('full');
                  await execGitAsync(['bundle', 'create', bundlePath, 'HEAD'], { cwd: root });
                  const headsOut = (await execGitAsync(['bundle', 'list-heads', bundlePath], { cwd: root })).trim();
                  const bundleHead = headsOut.split(/\s+/)[0]?.toLowerCase();
                  if (bundleHead !== baseCommit) {
                    return { drifted: true };
                  }
                }
                const entry = await storeBundleInCas(bundlePath, precheckedSizeBytes);
                setBaseBundleCacheEntry(cacheState, cacheKey, entry);
                return { drifted: false, entry };
              } finally {
                await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
              }
            })();
            cacheState.inFlight.set(inFlightKey, buildPromise);
            void buildPromise.finally(() => {
              if (cacheState.inFlight.get(inFlightKey) === buildPromise) {
                cacheState.inFlight.delete(inFlightKey);
              }
            }).catch(() => {});
          }
          const result = await raceWithSignal(buildPromise, opts?.signal);
          if (result.drifted) {
            bundleDrifted = true;
          } else {
            assignBundleEntry(result.entry);
          }
        }
      }
    }
    if (bundleDrifted) {
      continue;
    }

    // Pin diff strictly to `baseCommit` (never floating `HEAD`).
    let patchSha256: string | undefined;
    const checkoutEol = await readGitCheckoutEol({ cwd: root, signal: opts?.signal });
    const patchBuf = await execGitBufferAsync(['diff', '--no-ext-diff', '--no-textconv', '--binary', baseCommit], {
      cwd: root, signal: opts?.signal, checkoutEol,
    });
    if (patchBuf.byteLength > 0) {
      if (patchBuf.byteLength > GIT_SYNC_MAX_PATCH_BYTES) {
        throw new Error(`remote_cas_git_sync_patch_too_large:${patchBuf.byteLength}`);
      }
      assertSafeGitPatch(patchBuf, root, { allowRelativeSymlinks: true });
      patchSha256 = (await store.cas.put(patchBuf)).sha256;
    }

    const untrackedRaw = await execGitBufferAsync(['ls-files', '--others', '--exclude-standard', '-z'], {
      cwd: root,
      signal: opts?.signal,
    });
    const untrackedFiles: GitSyncUntrackedFile[] = [];
    const omittedUntracked: GitWorkspaceOmittedUntracked[] = [];
    const skippedSymlinks: WorkspaceSymlinkInfo[] = [];
    if (untrackedRaw.byteLength > 0) {
      const relPaths = untrackedRaw.toString('utf8').split('\0').filter(Boolean).sort();
      let untrackedBytes = 0;
      for (const relPath of relPaths) {
        try {
          assertSafeGitRelPath(relPath);
        } catch {
          continue;
        }
        if (!allowed(store, root, relPath, { explicitOutputPaths: opts?.explicitOutputPaths })) continue;
        if (isExcludedBuildArtifactPath(relPath, opts?.explicitOutputPaths)) continue;
        const target = path.join(root, relPath);
        let stat: fs.Stats;
        try {
          stat = await fsp.lstat(target);
        } catch {
          continue;
        }
        if (stat.isSymbolicLink()) {
          const info = classifyWorkspaceSymlink(target, relPath, root);
          skippedSymlinks.push(info);
          continue;
        }
        if (!stat.isFile()) continue;
        if (stat.nlink !== 1) {
          omittedUntracked.push({ path: sanitizeOutboundText(relPath), sizeBytes: stat.size, reason: 'hardlink' });
          continue;
        }
        if (untrackedFiles.length >= maxUntrackedFiles) {
          throw new Error(`remote_cas_git_sync_too_many_untracked_files:${untrackedFiles.length + 1}`);
        }
        if (stat.size > maxUntrackedBytes - untrackedBytes) {
          throw new Error(`remote_cas_git_sync_untracked_too_large:${untrackedBytes + stat.size}`);
        }
        let buffer: Buffer;
        try {
          buffer = (await readFileSafelyAsync(target, {
            allowRoots: [root],
            maxBytes: maxUntrackedBytes - untrackedBytes,
          })).buffer;
        } catch (err) {
          if (extractPermissionDeniedCode(err)) continue;
          throw err;
        }
        untrackedFiles.push({
          path: relPath,
          sha256: (await store.cas.put(buffer)).sha256,
          ...(process.platform !== 'win32' ? { executable: (stat.mode & 0o111) !== 0 } : {}),
        });
        untrackedBytes += buffer.byteLength;
      }
    }

    if (opts?.onBeforeHeadVerify) {
      await opts.onBeforeHeadVerify(attempt, baseCommit);
    }

    // Re-verify HEAD did not drift during packaging; retry if a concurrent commit landed.
    const afterHead = (await execGitAsync(['rev-parse', '--verify', 'HEAD'], { cwd: root, signal: opts?.signal })).trim().toLowerCase();
    if (afterHead !== baseCommit) {
      continue;
    }

    let branch: string | undefined;
    try {
      const symbolic = (await execGitAsync(['symbolic-ref', '--short', 'HEAD'], { cwd: root, signal: opts?.signal })).trim();
      if (symbolic) branch = symbolic;
    } catch {
      // Detached HEAD has no symbolic branch. The commit pin remains authoritative.
    }
    const gitSync: GitSyncManifest & { branch?: string; head?: string; repoKey?: string } = {
      mode: 'bundle',
      baseCommit,
      head: baseCommit,
      repoKey,
      ...(branch ? { branch } : {}),
      ...(checkoutEol ? { checkoutEol } : {}),
      ...(isShallowBundle ? { shallow: true } : {}),
      ...(incremental ? { incremental: true } : {}),
      ...(parentCommit ? { parentCommit } : {}),
      ...(bundleSha256 ? { bundleSha256 } : {}),
      ...(bundleChunks?.length
        ? { bundleChunks: [...bundleChunks], ...(bundleSizeBytes ? { bundleBytes: bundleSizeBytes } : {}) }
        : {}),
      ...(patchSha256 ? { patchSha256 } : {}),
      ...(workspaceSubdir ? { workspaceSubdir } : {}),
      ...(untrackedFiles.length > 0 ? { untrackedFiles } : {}),
    };
    const warning = omittedUntracked.length > 0 || skippedSymlinks.length > 0
      ? formatUntrackedOmissionWarning(omittedUntracked, false) ??
        `remote_cas_workspace_partial: skipped ${skippedSymlinks.length} symbolic link(s)`
      : undefined;
    return {
      binding: { root, identity: rootId },
      gitCommonDir,
      gitSync,
      ...(skippedSymlinks.length > 0 ? { skippedSymlinks } : {}),
      ...(omittedUntracked.length > 0 ? { omittedUntracked } : {}),
      ...(warning ? { workspaceWarning: warning } : {}),
    };
  }

  throw new Error('remote_cas_git_sync_head_drifted');
}

export interface StagedApplyCommitResult<TResult = void> {
  readonly result: TResult;
  readonly rollback: () => Promise<void>;
  readonly undo?: HostUndo;
}

export interface StagedApplyPlan<TResult = void> {
  /** Includes directory creation and permission changes during commit. */
  readonly writesHost: boolean;
  readonly commit: (assertOwner?: () => void, checkpoint?: (undo: HostUndo) => void) => Promise<StagedApplyCommitResult<TResult>>;
}

function unchangedPlan<TResult>(result: TResult): StagedApplyPlan<TResult> {
  return { writesHost: false, commit: async () => ({ result, rollback: async () => {} }) };
}

export type RestoreLink = { target: string; temp: string; staged: fs.Stats };

type EntryIdentity = Pick<fs.Stats, 'dev' | 'ino' | 'birthtimeMs'>;

// Only the tail of a publishing journal can be in this state. Until we
// checkpoint an open handle, the exclusive create can only leave an empty
// file or directory at the exact random sibling named here.
type WorkspaceStage = {
  kind: 'stage';
  target: string;
  temp: string;
  directory: boolean;
  opened?: EntryIdentity & { size: number; sha256: string };
};

type RestoreBackup = {
  kind: 'restore_backup';
  target: string;
  backup: string;
  temp?: string;
  original: fs.Stats;
  baseSha256: string;
  // Deletions park the original without publishing a replacement.
  published?: fs.Stats;
  staged?: boolean;
  sha256?: string;
};

type RestoreBlob = {
  readonly kind: 'restore_blob';
  readonly target: string;
  readonly blobId: string;
  readonly baseSha256: string;
  readonly sizeBytes: number;
  readonly mode: number;
  readonly published?: fs.Stats;
  readonly temp?: string;
  readonly staged?: boolean;
  readonly sha256?: string;
  restoreLink?: RestoreLink;
};

type FsRollbackOp<Data = Buffer> =
  | WorkspaceStage
  | RestoreBackup
  | RestoreBlob
  | { readonly kind: 'restore_file'; readonly target: string; readonly data: Data; readonly mode: number; readonly published?: fs.Stats; readonly temp?: string; readonly staged?: boolean; readonly sha256?: string; restoreLink?: RestoreLink }
  | { readonly kind: 'remove_file'; readonly target: string; readonly published: fs.Stats; readonly staged?: boolean; readonly sha256?: string; readonly temp?: string }
  | { readonly kind: 'restore_dir'; readonly dir: string }
  | { readonly kind: 'remove_dir'; readonly dir: string; readonly created?: EntryIdentity; readonly temp?: string };

export type HostUndo<Data = Buffer> =
  | { kind: 'git'; commit: string; head: string; branch: string }
  | { kind: 'files'; ops: FsRollbackOp<Data>[] };

export function resolveHostUndoDir(store: WorkspaceStore): string {
  return path.join(path.resolve(store.cas.rootDir), HOST_UNDO_DIR_NAME);
}

export function collectHostUndoBlobIds(undo: HostUndo<unknown> | undefined, out = new Set<string>()): Set<string> {
  if (undo?.kind !== 'files') return out;
  for (const op of undo.ops) {
    if (op.kind === 'restore_blob' && typeof op.blobId === 'string' && HOST_UNDO_BLOB_NAME.test(op.blobId)) {
      out.add(op.blobId);
    }
  }
  return out;
}

async function ensureHostUndoDirAsync(undoDir: string): Promise<string> {
  await fsp.mkdir(undoDir, { recursive: true, mode: 0o700 });
  const st = await fsp.lstat(undoDir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('remote_cas_unsafe_path');
  const realDir = await fsp.realpath(undoDir);
  const realParent = await fsp.realpath(path.dirname(undoDir));
  if (realDir !== path.join(realParent, path.basename(undoDir))) throw new Error('remote_cas_unsafe_path');
  return realDir;
}

async function resolveExistingUndoDirRealAsync(undoDir: string): Promise<string | null> {
  const dirSt = await lstatOrNull(undoDir);
  if (!dirSt) return null;
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) throw new Error('remote_cas_unsafe_path');
  return fsp.realpath(undoDir);
}

async function resolveHostUndoBlobPathAsync(undoDir: string, blobId: string): Promise<string> {
  if (!HOST_UNDO_BLOB_NAME.test(blobId)) throw new Error('remote_cas_unsafe_path');
  const realDir = await resolveExistingUndoDirRealAsync(undoDir);
  if (!realDir) throw new Error('remote_cas_unsafe_path');
  return path.join(realDir, blobId);
}

async function unlinkHostUndoBlobAsync(undoDir: string, blobId: string): Promise<void> {
  if (!HOST_UNDO_BLOB_NAME.test(blobId)) throw new Error('remote_cas_unsafe_path');
  const realDir = await resolveExistingUndoDirRealAsync(undoDir);
  if (!realDir) return;
  const blobPath = path.join(realDir, blobId);
  const st = await lstatOrNull(blobPath);
  if (!st) return;
  if (st.isSymbolicLink() || !st.isFile()) throw new Error('remote_cas_unsafe_path');
  await fsp.unlink(blobPath).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
  });
}

async function copyAndHashHandleAsync(
  srcFh: fsp.FileHandle,
  dstFh: fsp.FileHandle,
  expectedSize: number,
  maxBytes: number,
  expectedSha256: string,
  makeConflict: () => Error,
): Promise<void> {
  const hash = createHash('sha256');
  const chunkSize = Math.min(Math.max(expectedSize, 4096), 256 * 1024);
  const buf = Buffer.allocUnsafe(chunkSize);
  let copiedBytes = 0;
  while (true) {
    const toRead = Math.min(chunkSize, maxBytes - copiedBytes + 1);
    const { bytesRead } = await srcFh.read(buf, 0, toRead, null);
    if (bytesRead === 0) break;
    copiedBytes += bytesRead;
    if (copiedBytes > expectedSize || copiedBytes > maxBytes) throw makeConflict();
    const slice = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
    hash.update(slice);
    await writeAllToHandleAsync(dstFh, slice);
  }
  if (copiedBytes !== expectedSize || hash.digest('hex') !== expectedSha256) throw makeConflict();
}

async function spillUndoBlobAsync(
  store: WorkspaceStore,
  root: string,
  target: string,
  expectedStat: fs.Stats,
  expectedSha256: string,
  expectedSize: number,
  maxBytes: number,
): Promise<string> {
  const undoDir = await ensureHostUndoDirAsync(resolveHostUndoDir(store));
  const blobId = `${randomUUID()}.undo`;
  const blobPath = path.join(undoDir, blobId);
  const conflict = () => new Error('remote_cas_workspace_conflict:' + target);
  inFlightUndoBlobs.add(blobPath);
  const openWriteFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  try {
    const { fh: srcFh, st } = await openFileSafelyAsync(target, { allowRoots: [root], maxBytes });
    let dstFh: fsp.FileHandle | null = null;
    try {
      if (!sameFileVersion(st, expectedStat) || st.size !== expectedSize) throw conflict();
      dstFh = await fsp.open(blobPath, openWriteFlags, 0o600);
      await copyAndHashHandleAsync(srcFh, dstFh, expectedSize, maxBytes, expectedSha256, conflict);
      if (!await stillPublished(target, expectedStat)) throw conflict();
    } finally {
      await srcFh.close().catch(() => {});
      if (dstFh) await dstFh.close().catch(() => {});
    }
    return blobId;
  } catch (err) {
    await fsp.rm(blobPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    inFlightUndoBlobs.delete(blobPath);
  }
}

async function streamUndoBlobToHandleAsync(
  undoDir: string,
  op: RestoreBlob,
  dstFh: fsp.FileHandle,
  conflict: () => Error,
): Promise<void> {
  if (!isValidSha256Hex(op.baseSha256) || !Number.isSafeInteger(op.sizeBytes) || op.sizeBytes < 0 ||
      op.sizeBytes > GIT_SYNC_MAX_BUNDLE_BYTES) {
    throw conflict();
  }
  let blobPath: string;
  try {
    blobPath = await resolveHostUndoBlobPathAsync(undoDir, op.blobId);
  } catch {
    throw conflict();
  }
  const openReadFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let srcFh: fsp.FileHandle;
  try {
    srcFh = await fsp.open(blobPath, openReadFlags);
  } catch {
    throw conflict();
  }
  try {
    const st = await srcFh.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size !== op.sizeBytes) throw conflict();
    await copyAndHashHandleAsync(srcFh, dstFh, op.sizeBytes, op.sizeBytes, op.baseSha256, conflict);
  } finally {
    await srcFh.close().catch(() => {});
  }
}

/** Resume the first publication's compensation after an ambiguous delivery.
 * Rebind to the verified receipt. Never trust a journal as a source of roots. */
export async function rollbackHostUndo(
  undo: HostUndo, binding: WorkspaceBinding | DeliverablesBinding, assertOwner: () => void,
  checkpoint?: (intent: RestoreLink) => void,
  store?: WorkspaceStore,
): Promise<void> {
  if (undo.kind === 'git') {
    const { commit, head, branch } = undo;
    if (!('root' in binding) || binding.worktree?.branch !== branch || binding.worktree.head !== head ||
        !isValidGitCommitSha(commit)) throw new Error('remote_cas_workspace_rebound');
    return rollbackWorktree(binding.root, branch, head, commit, assertOwner);
  }
  const root = 'root' in binding ? binding.root : (await resolveDeliverablesDirectory(binding.hostDir)).root;
  if ('root' in binding && await identityAsync(root) !== binding.identity) throw new Error('remote_cas_root_changed');
  for (const op of undo.ops) {
    const file = 'target' in op ? op.target : op.dir;
    if (op.kind === 'remove_dir' && !op.temp && 'hostDir' in binding &&
        (file === root || file === path.dirname(root))) continue;
    if (!path.resolve(file).startsWith(root + path.sep)) throw new Error('remote_cas_unsafe_path');
  }
  await rollbackFsOps(undo.ops, assertOwner, checkpoint, store);
}

// Backups survive a lost commit reply. Only a confirmed boundary may discard them.
export async function cleanupDeliverablesBackups(undo: HostUndo | undefined, binding: DeliverablesBinding): Promise<void> {
  if (undo?.kind !== 'files') return;
  const { root } = await resolveDeliverablesDirectory(binding.hostDir);
  const dirs = new Set<string>();
  for (const op of undo.ops) {
    if (op.kind !== 'restore_backup') continue;
    if (!path.resolve(op.target).startsWith(root + path.sep) ||
        await fsp.realpath(path.dirname(op.target)) !== path.dirname(op.target)) throw new Error('remote_cas_unsafe_path');
    if (await checkedBackup(op)) {
      await fsp.unlink(op.backup);
      if (!op.published) {
        for (let dir = path.dirname(op.target); dir.startsWith(root + path.sep); dir = path.dirname(dir)) {
          dirs.add(dir);
        }
      }
    }
  }
  // Only prune empty ancestors after the rollback window closes.
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    try {
      if (await fsp.realpath(dir) === dir) await fsp.rmdir(dir);
    } catch (err) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
    }
  }
}

// Offloaded workspace preimages survive lost commit replies and failed rollbacks.
// Only confirmed boundaries or completed rollbacks may discard them.
export async function cleanupHostUndoBlobs(undo: HostUndo | undefined, store: WorkspaceStore): Promise<void> {
  if (undo?.kind !== 'files') return;
  const undoDir = resolveHostUndoDir(store);
  for (const op of undo.ops) {
    if (op.kind !== 'restore_blob') continue;
    await unlinkHostUndoBlobAsync(undoDir, op.blobId);
  }
}

export async function sweepOrphanHostUndoBlobs(
  store: WorkspaceStore,
  referencedBlobIds: ReadonlySet<string>,
  opts?: { minAgeMs?: number; nowMs?: number },
): Promise<number> {
  const undoDir = resolveHostUndoDir(store);
  const dirSt = await lstatOrNull(undoDir);
  if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) return 0;
  const realDir = await fsp.realpath(undoDir);
  const minAgeMs = Math.max(0, Math.floor(opts?.minAgeMs ?? DEFAULT_HOST_UNDO_ORPHAN_MIN_AGE_MS));
  const nowMs = opts?.nowMs ?? Date.now();
  let swept = 0;
  const entries = await fsp.readdir(realDir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
  for (const entry of entries) {
    if (!HOST_UNDO_BLOB_NAME.test(entry.name) || referencedBlobIds.has(entry.name)) continue;
    const fullPath = path.join(realDir, entry.name);
    if (inFlightUndoBlobs.has(fullPath)) continue;
    const st = await lstatOrNull(fullPath);
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    if (nowMs - st.mtimeMs < minAgeMs) continue;
    try {
      await fsp.unlink(fullPath);
      swept += 1;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
  }
  return swept;
}

async function lstatOrNull(target: string): Promise<fs.Stats | null> {
  return fsp.lstat(target).catch(err => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
}

async function checkedBackup(op: RestoreBackup): Promise<fs.Stats | null> {
  if (path.dirname(op.backup) !== path.dirname(op.target) || op.backup === op.target ||
      !DELIVERABLE_BACKUP_NAME.test(path.basename(op.backup))) throw new Error('remote_cas_unsafe_path');
  const st = await lstatOrNull(op.backup);
  if (st && !sameFileVersion(st, op.original)) throw new Error('remote_cas_rollback_conflict:' + op.backup);
  return st;
}

async function rollbackWorktree(
  cwd: string, branch: string, head: string, commit: string, assertOwner: () => void,
): Promise<void> {
  assertOwner();
  const current = await cleanWorktreeHead(cwd, branch);
  if (current === head) return; // already compensated or never published
  if (current !== commit) throw new Error('remote_cas_workspace_conflict:HEAD');
  assertOwner();
  await rollbackGitCheckout(cwd, branch, commit, head, assertOwner);
}

// A path alone is not proof that its current contents belong to this writeback.
// Compare the published file even if the actor still holds its execution lease.
function sameFileVersion(current: fs.Stats, expected: fs.Stats): boolean {
  return current.isFile() && current.nlink === 1 &&
    current.dev === expected.dev && current.ino === expected.ino &&
    current.size === expected.size && current.mtimeMs === expected.mtimeMs;
}

async function stillPublished(target: string, published: fs.Stats): Promise<boolean> {
  const current = await fsp.lstat(target).catch(() => null);
  return !!current && sameFileVersion(current, published) &&
    current.ctimeMs === published.ctimeMs && (await fsp.realpath(target)) === target;
}

function entryIdentity({ dev, ino, birthtimeMs }: fs.Stats): EntryIdentity {
  return { dev, ino, birthtimeMs };
}

function sameEntry(actual: fs.Stats, expected: EntryIdentity): boolean {
  return actual.dev === expected.dev && actual.ino === expected.ino && actual.birthtimeMs === expected.birthtimeMs;
}

// A process may have died in write(), before lstat or publication. Only a
// prefix of the intended CAS blob can be ours, even at the recorded inode.
async function matchesWorkspaceTemp(
  temp: string, st: fs.Stats, opened: WorkspaceStage['opened'], store?: WorkspaceStore,
): Promise<boolean> {
  if (!st.isFile() || st.nlink !== 1) return false;
  if (!opened) return st.size === 0 && (process.platform === 'win32' || !(st.mode & 0o177));
  if (!sameEntry(st, opened) || st.size > opened.size || !isValidSha256Hex(opened.sha256)) return false;
  if (!st.size) return true;
  let expected = opened.sha256;
  if (st.size < opened.size) {
    const blob = await store?.cas.get(opened.sha256);
    if (!blob || blob.data.length !== opened.size) return false;
    expected = await computeSha256Async(blob.data.subarray(0, st.size));
  }
  const fh = await fsp.open(temp, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    return sameFileVersion(await fh.stat(), st) &&
      (await hashOpenFileAsync(fh, st.size, MAX_OUTPUT, temp)).sha256 === expected;
  } finally { await fh.close(); }
}

// The WAL can contain an intent whose syscall never ran, or a completed
// operation whose acknowledgement was lost. Accept either original state or
// the exact published version. Anything else requires retaining the journal.
async function rollbackFsOps(
  ops: readonly FsRollbackOp[], assertOwner: () => void, checkpoint?: (intent: RestoreLink) => void,
  store?: WorkspaceStore,
): Promise<void> {
  const undoDir = store ? resolveHostUndoDir(store) : undefined;
  const restoredDirs = new Set(ops.filter(o => o.kind === 'restore_dir').map(o => o.dir));
  const deletedFiles = new Set(ops.flatMap(o =>
    (o.kind === 'restore_file' || o.kind === 'restore_blob') && !o.published ? [o.target] : []));
  for (const op of [...ops].reverse()) {
    const target = 'target' in op ? op.target : op.dir;
    const dir = path.dirname(target);
    const conflict = () => new Error('remote_cas_rollback_conflict:' + target);
    let current: fs.Stats | null;
    try {
      current = await lstatOrNull(target);
    } catch (err) {
      // On a second replay of file -> directory, the original file may
      // already block the children. Its restore op still verifies the bytes.
      if ((err as NodeJS.ErrnoException).code === 'ENOTDIR' &&
          (op.kind === 'stage' || op.kind === 'remove_file' || op.kind === 'remove_dir') &&
          [...deletedFiles].some(file => target.startsWith(file + path.sep))) continue;
      throw err;
    }
    if (op.kind === 'stage' || (op.kind === 'remove_dir' && op.temp)) {
      const temp = op.temp!;
      if (path.dirname(temp) !== dir || temp === target || !WORKSPACE_TEMP_NAME.test(path.basename(temp))) throw conflict();
      const st = await lstatOrNull(temp);
      if (st) {
        if (await fsp.realpath(dir) !== dir) throw conflict();
        if (op.kind === 'remove_dir' || op.directory) {
          if (!st.isDirectory() || (op.kind === 'remove_dir' && (!op.created || !sameEntry(st, op.created))) ||
              (op.kind === 'stage' && process.platform !== 'win32' && (st.mode & 0o077))) throw conflict();
          assertOwner();
          await fsp.rmdir(temp);
        } else {
          if (!await matchesWorkspaceTemp(temp, st, op.opened, store) || !await stillPublished(temp, st)) throw conflict();
          assertOwner();
          await fsp.unlink(temp);
        }
      }
      if (op.kind === 'stage') continue;
    }
    // link(temp, target) and unlink(temp) are separate syscalls. After a
    // crash, only the journaled sibling of the exact staged inode is ours.
    const isRestorePreimage = op.kind === 'restore_file' || op.kind === 'restore_blob';
    const restore = isRestorePreimage && !op.published ? op.restoreLink : undefined;
    const link = 'published' in op && op.published && op.staged && op.temp
      ? { temp: op.temp, staged: op.published } : restore;
    if (link) {
      const name = path.basename(link.temp);
      const valid = restore ? /^\.leaf-rb-[0-9a-f-]{36}$/ : /^\.leaf-(?:deliv-)?[0-9a-f-]{36}$/;
      if (path.dirname(link.temp) !== dir || link.temp === target || !valid.test(name)) throw conflict();
      const temp = await lstatOrNull(link.temp);
      if (temp) {
        // The target may have been independently replaced since link().
        // Prove ownership of the temp separately, even for a singleton.
        const linked = current?.isFile() && current.dev === temp.dev && current.ino === temp.ino;
        if (await fsp.realpath(dir) !== dir || !temp.isFile() ||
            temp.dev !== link.staged.dev || temp.ino !== link.staged.ino ||
            temp.size !== link.staged.size || temp.mtimeMs !== link.staged.mtimeMs ||
            temp.nlink !== (linked ? 2 : 1)) throw conflict();
        if (!restore && !linked && WORKSPACE_TEMP_NAME.test(name)) {
          // Before rename/link this is the only name for the staged data.
          if (!('sha256' in op) || !op.sha256 ||
              !await matchesWorkspaceTemp(link.temp, temp, { ...entryIdentity(link.staged), size: link.staged.size, sha256: op.sha256 }) ||
              !await stillPublished(link.temp, temp)) throw conflict();
        } else if (restore && (op.kind === 'restore_file' || op.kind === 'restore_blob')) {
          const expectedSize = op.kind === 'restore_file' ? op.data.length : op.sizeBytes;
          if (temp.size !== expectedSize || (process.platform !== 'win32' && (temp.mode & 0o777) !== op.mode)) throw conflict();
          const fh = await fsp.open(link.temp, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
          try {
            const st = await fh.stat();
            const contentMatch = op.kind === 'restore_file'
              ? (await fh.readFile()).equals(op.data)
              : (await hashOpenFileAsync(fh, temp.size, op.sizeBytes, link.temp)).sha256 === op.baseSha256;
            if (st.ino !== temp.ino || st.dev !== temp.dev || st.ctimeMs !== temp.ctimeMs || !contentMatch) throw conflict();
          } finally { await fh.close(); }
        }
        assertOwner();
        await fsp.unlink(link.temp);
        if (current) current = await fsp.lstat(target);
      }
    }
    if (!current && (op.kind === 'remove_file' || op.kind === 'remove_dir')) continue;
    if (await fsp.realpath(dir) !== dir) throw conflict();
    assertOwner();
    if (op.kind === 'restore_dir') {
      if (!current) await fsp.mkdir(target, { mode: 0o700 });
      else if (!current.isDirectory()) throw conflict();
      continue;
    }
    if (op.kind === 'remove_dir') {
      if (current?.isFile() && deletedFiles.has(target)) continue;
      if (!current?.isDirectory() || (op.created && !sameEntry(current, op.created))) throw conflict();
      await fsp.rmdir(target);
      continue;
    }
    const matches = async () => {
      if (!op.published) return false;
      // The staging inode's ctime changes on link/rename. Require the
      // original payload as well as identity, then restat after hashing.
      const st = await fsp.lstat(target);
      if (!sameFileVersion(st, op.published) || await fsp.realpath(target) !== target ||
          (!op.staged && st.ctimeMs !== op.published.ctimeMs)) return false;
      if (!op.sha256) return !op.staged; // legacy completed snapshot
      const { sha256 } = await hashFileSafelyAsync(target, { allowRoots: [dir], maxBytes: DELIVERABLE_MAX_FILE_BYTES });
      return sha256 === op.sha256 && await stillPublished(target, st);
    };
    if (op.kind === 'restore_backup') {
      const backup = await checkedBackup(op);
      // The journal precedes both renames. The original may still be at
      // target, parked beside it, or already restored by a previous replay.
      const source = backup ? op.backup : target;
      const original = backup ?? current;
      if (!original || !sameFileVersion(original, op.original)) throw conflict();
      // The private dotfile is intentionally excluded from the upload path.
      const fh = await fsp.open(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      try {
        if (!sameFileVersion(await fh.stat(), original) ||
            (await hashOpenFileAsync(fh, original.size, DELIVERABLE_MAX_FILE_BYTES, source)).sha256 !== op.baseSha256) throw conflict();
      } finally {
        await fh.close();
      }
      if (!await stillPublished(source, original)) throw conflict();
      if (!backup) continue;
      if (current) {
        if (!await matches() || !await stillPublished(op.backup, backup)) throw conflict();
      } else if ((op.published && !op.staged) || await lstatOrNull(target)) throw conflict();
      assertOwner();
      await fsp.rename(op.backup, target);
      continue;
    }
    if (op.kind === 'remove_file') {
      if (current?.isDirectory() && restoredDirs.has(target)) continue;
      if (!await matches()) throw conflict();
      assertOwner();
      await fsp.unlink(target);
      continue;
    }
    if (current && !await matches()) {
      if (op.kind === 'restore_file') {
        if (current.isFile() && current.nlink === 1 && current.size === op.data.length &&
            (process.platform === 'win32' || (current.mode & 0o777) === op.mode) &&
            (await readFileSafelyAsync(target, { allowRoots: [dir], maxBytes: MAX_OUTPUT })).buffer.equals(op.data)) continue;
      } else {
        if (current.isFile() && current.nlink === 1 && current.size === op.sizeBytes &&
            (process.platform === 'win32' || (current.mode & 0o777) === op.mode) &&
            (await hashFileSafelyAsync(target, { allowRoots: [dir], maxBytes: op.sizeBytes })).sha256 === op.baseSha256 &&
            await stillPublished(target, current)) continue;
      }
      throw conflict();
    }
    if (!current && op.published) throw conflict();
    if (op.kind === 'restore_blob' && !undoDir) throw new Error('remote_cas_rollback_store_missing');
    const temp = path.join(dir, '.leaf-rb-' + randomUUID());
    const fh = await fsp.open(temp, 'wx', 0o600);
    try {
      try {
        if (op.kind === 'restore_file') {
          await writeAllToHandleAsync(fh, op.data);
        } else {
          await streamUndoBlobToHandleAsync(undoDir!, op, fh, conflict);
        }
        if (process.platform !== 'win32') await fh.chmod(op.mode);
      } finally {
        await fh.close();
      }
      if (op.published) {
        if (!await matches()) throw conflict();
        assertOwner();
        await fsp.rename(temp, target);
      } else {
        op.restoreLink = { temp, target, staged: await fsp.lstat(temp) };
        checkpoint?.(op.restoreLink);
        assertOwner();
        await fsp.link(temp, target);
      }
    } finally {
      await fsp.rm(temp, { force: true });
    }
  }
}

async function createWorkspaceStage<T>(
  target: string, directory: boolean, create: (temp: string) => Promise<T>,
  rollbackOps: FsRollbackOp[], assertOwner: () => void, checkpoint?: (undo: HostUndo) => void,
): Promise<{ stage: WorkspaceStage; result: T }> {
  const temp = path.join(path.dirname(target), '.leaf-' + randomUUID());
  if (await lstatOrNull(temp)) throw new Error('remote_cas_workspace_conflict:' + temp);
  const stage: WorkspaceStage = { kind: 'stage', target, temp, directory };
  assertOwner();
  rollbackOps.push(stage);
  checkpoint?.({ kind: 'files', ops: rollbackOps });
  try {
    return { stage, result: await create(temp) };
  } catch (err) {
    // An exclusive create which lost a race owns nothing.
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') rollbackOps.pop();
    throw err;
  }
}

async function ensureDirTrackedAsync(
  targetDir: string,
  rootDir: string,
  rollbackOps: FsRollbackOp[],
  mode: number,
  assertOwner: () => void,
  checkpoint?: (undo: HostUndo) => void,
): Promise<void> {
  const rel = path.relative(rootDir, targetDir);
  if (!rel || rel === '.') return;
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = rootDir;
  for (const part of parts) {
    cur = path.join(cur, part);
    const st = await lstatOrNull(cur);
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error('remote_cas_unsafe_path');
      }
    } else {
      // Never claim an unversioned public path: after a crash it might be
      // somebody else's empty directory. Journal a private sibling first,
      // then record its identity before making it visible at the final name.
      let temp: string | undefined;
      if (checkpoint) {
        const { stage } = await createWorkspaceStage(cur, true, dir => fsp.mkdir(dir, { mode }),
          rollbackOps, assertOwner, checkpoint);
        temp = stage.temp;
      } else {
        assertOwner();
        await fsp.mkdir(cur, { mode });
      }
      const created = await fsp.lstat(temp ?? cur);
      if (created.isSymbolicLink() || !created.isDirectory()) {
        throw new Error('remote_cas_unsafe_path');
      }
      if (temp) rollbackOps.pop();
      rollbackOps.push({ kind: 'remove_dir', dir: cur, created: entryIdentity(created), temp });
      checkpoint?.({ kind: 'files', ops: rollbackOps });
      if (temp) {
        if (await lstatOrNull(cur)) throw new Error('remote_cas_workspace_conflict:' + cur);
        assertOwner();
        await fsp.rename(temp, cur);
        if (!sameEntry(await fsp.lstat(cur), created)) throw new Error('remote_cas_workspace_conflict:' + cur);
      }
    }
  }
}

async function checkedTargetAsync(
  store: WorkspaceStore,
  root: string,
  name: string,
  replacing?: Set<string>,
  pathOpts?: SafeWorkspacePathOptions,
) {
  if (typeof name !== 'string' || !allowed(store, root, name, pathOpts)) throw new Error('remote_cas_invalid_path');
  const target = path.join(root, name);
  let current = root;
  for (const part of name.split('/')) {
    current = path.join(current, part);
    let stat: fs.Stats | undefined;
    try {
      stat = await fsp.lstat(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') break;
      throw err;
    }
    if (stat.isSymbolicLink() || (await fsp.realpath(current)) !== current) throw new Error('remote_cas_unsafe_path');
    if (current === target) return { target, stat };
    if (!stat.isDirectory()) {
      if (stat.isFile() && replacing?.has(current)) return { target, blockedBy: current };
      throw new Error('remote_cas_workspace_conflict:' + name);
    }
  }
  return { target };
}

async function stageWorktreeCommit(
  cwd: string,
  { branch, head }: NonNullable<WorkspaceBinding['worktree']>,
  changes: { name: string; data: Buffer | null; stat?: fs.Stats; executable?: boolean }[],
  turnId: string,
): Promise<StagedApplyPlan<void>> {
  const checkoutEol = await readGitCheckoutEol({ cwd });
  // Allow Git's built-in conversions without running external drivers on CAS data.
  const keys = await execGitAsync(['config', '--includes', '--name-only', '--null', '--list'], { cwd });
  const filterKeys = keys.split('\0').filter(key => key.startsWith('filter.'));
  const drivers = buildNeutralizedGitDriverConfigArgs(filterKeys.join('\0'), 64);
  if (!drivers.ok) throw new Error('remote_cas_unsafe_git_driver');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-return-'));
  let commit: string;
  try {
    const indexFile = path.join(dir, 'index');
    const files = path.join(dir, 'files');
    await fsp.mkdir(files);
    await execGitAsync(['read-tree', head], { cwd, indexFile });
    // Artifacts contain checkout bytes. Stage them under their real relative
    // names so Git cleans them once, using returned .gitattributes where
    // present and falling back to the private index for unchanged rules.
    const deleted: string[] = [];
    const regular: string[] = [];
    const runnable: string[] = [];
    for (const { name, data, executable, stat } of changes) {
      assertSafeGitRelPath(name);
      if (!data) {
        deleted.push(name);
        continue;
      }
      const file = path.join(files, name);
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, data, { mode: 0o600, flag: 'wx' });
      const isExecutable = executable ?? Boolean((stat?.mode ?? 0) & 0o111);
      (isExecutable ? runnable : regular).push(name);
    }
    const update = async (names: string[], ...flags: string[]) => {
      if (names.length) await execGitAsync([
        ...drivers.configArgs, '--work-tree=' + files, 'update-index', ...flags, '-z', '--stdin',
      ], { cwd, checkoutEol, indexFile, input: names.join('\0') + '\0' });
    };
    await update(deleted, '--force-remove');
    await update(regular, '--add', '--chmod=-x');
    await update(runnable, '--add', '--chmod=+x');
    const tree = (await execGitAsync(['write-tree'], { cwd, indexFile })).trim();
    commit = (await execGitAsync(['-c', 'user.name=Leaf', '-c', 'user.email=leaf@localhost',
      'commit-tree', tree, '-p', head, '-m', `Apply remote turn ${turnId}`], { cwd })).trim();
    if (await cleanWorktreeHead(cwd, branch) !== head) throw new Error('remote_cas_workspace_conflict:HEAD');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  return {
    writesHost: true,
    commit: async (assertOwner = () => {}, checkpoint) => {
      if (await cleanWorktreeHead(cwd, branch) !== head) throw new Error('remote_cas_workspace_conflict:HEAD');
      assertOwner();
      checkpoint?.({ kind: 'git', commit, head, branch });
      await execGitAsync([...drivers.configArgs, 'merge', '--ff-only', '--no-overwrite-ignore', '--no-autostash', commit],
        { cwd, checkoutEol });
      let rolledBack = false;
      return {
        result: undefined,
        undo: { kind: 'git', commit, head, branch },
        rollback: async () => {
          if (rolledBack) return;
          rolledBack = true;
          await rollbackWorktree(cwd, branch, head, commit, assertOwner);
        },
      };
    },
  };
}

async function getCasBlobBytesAsync(cas: LocalCasBlobStore, sha: string | undefined): Promise<Buffer> {
  const blob = isValidSha256Hex(sha) ? await cas.get(sha) : null;
  if (!blob) throw new Error('remote_cas_missing_blob');
  return blob.data;
}

async function readVerifiedTurnOutputAsync(
  cas: LocalCasBlobStore,
  receipt: RemoteCasTurnReceipt,
  expectedManifest: string,
): Promise<Record<string, unknown>> {
  const output = JSON.parse((await getCasBlobBytesAsync(cas, receipt.outputSha256)).toString('utf8'));
  if (
    !output ||
    typeof output !== 'object' ||
    Array.isArray(output) ||
    output.schemaVersion !== 1 ||
    output.turnId !== receipt.turnId ||
    output.actorId !== receipt.actorId ||
    output.nodeId !== receipt.nodeId ||
    output.inputBlobRefs?.[0] !== expectedManifest
  ) {
    throw new Error('remote_cas_invalid_output');
  }
  return output as Record<string, unknown>;
}

async function readOrHashExistingFileAsync(
  target: string,
  root: string,
  stat: fs.Stats,
  opts: { allowInline: boolean; maxHashBytes: number; onTooLarge: () => Error },
): Promise<{ sha256: string; sizeBytes: number; data?: Buffer }> {
  try {
    if (opts.allowInline) {
      const data = (await readFileSafelyAsync(target, { allowRoots: [root], maxBytes: INLINE_UNDO_FILE_BYTES })).buffer;
      return { sha256: await computeSha256Async(data), sizeBytes: data.length, data };
    }
    const hashed = await hashFileSafelyAsync(target, { allowRoots: [root], maxBytes: opts.maxHashBytes });
    return { sha256: hashed.sha256, sizeBytes: hashed.sizeBytes };
  } catch (err) {
    if (err instanceof UploadSecurityError && err.code === 'FILE_TOO_LARGE') throw opts.onTooLarge();
    throw err;
  }
}

async function streamVerifiedDeliverableChunksAsync(
  cas: LocalCasBlobStore,
  chunks: readonly string[],
  relPath: string,
  expectedSize: number,
  expectedSha256: string,
  maxBytes: number,
  phase: 'total' | 'write',
  dstFh?: fsp.FileHandle,
): Promise<number> {
  const hash = createHash('sha256');
  let actualBytes = 0;
  for (const chunkSha of chunks) {
    const chunkBuf = await getCasBlobBytesAsync(cas, chunkSha);
    if (chunkBuf.byteLength === 0 || chunkBuf.byteLength > DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES) {
      throw new Error(
        `remote_cas_invalid_size:size_exceeded:${relPath} (chunk ${chunkBuf.byteLength} bytes outside 1..${DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES})`,
      );
    }
    actualBytes += chunkBuf.byteLength;
    if (actualBytes > expectedSize || actualBytes > maxBytes) {
      const limit = Math.min(expectedSize, maxBytes);
      throw new Error(
        `remote_cas_invalid_size:size_exceeded:${relPath} (chunked ${phase} ${actualBytes} exceeds limit ${limit} bytes)`,
      );
    }
    hash.update(chunkBuf);
    if (dstFh) await writeAllToHandleAsync(dstFh, chunkBuf);
  }
  if (actualBytes !== expectedSize) {
    throw new Error(
      `remote_cas_invalid_size:size_mismatch:${relPath} (chunked ${phase} ${actualBytes} !== ${expectedSize} bytes)`,
    );
  }
  if (hash.digest('hex') !== expectedSha256) {
    throw new Error('remote_cas_invalid_deliverables:hash_mismatch');
  }
  return actualBytes;
}

/**
 * Fully async, non-blocking two-phase workspace writeback:
 * 1. `prepareWorkspaceApply` validates all CAS blobs, writeScope, host file digests, and (for worktrees)
 *    builds the git commit object in a private temp index without touching any host file or git ref.
 * 2. `plan.commit()` applies the validated changes asynchronously and returns a `rollback()` compensator
 *    that compensates a rejected write only while the same owner and published files remain.
 */
export async function prepareWorkspaceApply(
  store: WorkspaceStore,
  binding: WorkspaceBinding,
  receipt: RemoteCasTurnReceipt,
): Promise<StagedApplyPlan<void>> {
  const { root, manifest } = binding;
  if ((await identityAsync(root)) !== binding.identity) throw new Error('remote_cas_root_changed');
  const getAsync = (sha: string | undefined) => getCasBlobBytesAsync(store.cas, sha);
  const input = JSON.parse((await getAsync(manifest)).toString());
  const isGitSync = Boolean(binding.gitSync);
  if (binding.gitSync) await verifyGitSyncHostHead(root, binding.gitSync);
  const isTruncated = !isGitSync && (
    input.workspaceTruncation?.truncated === true ||
    binding.workspaceTruncation?.truncated === true
  );
  const bases = new Map<string, WorkspaceFile>((input.files ?? []).map((f: WorkspaceFile) => [f.path, f]));
  const output = await readVerifiedTurnOutputAsync(store.cas, receipt, manifest);
  if (!Array.isArray(output.artifacts) || output.artifacts.length > REMOTE_CAS_MAX_WORKSPACE_ARTIFACTS) {
    throw new Error('remote_cas_invalid_output');
  }
  const changes: {
    name: string;
    data: Buffer | null;
    sha256?: string;
    stat?: fs.Stats;
    executable?: boolean;
    originalData?: Buffer;
    originalSha256?: string;
    originalSize?: number;
    originalMode?: number;
  }[] = [];
  const deletions = new Set<string>();
  const writes = new Set<string>();
  const deleteParents = new Set<string>();
  const addParents = new Set<string>();
  const applyPathOpts: SafeWorkspacePathOptions | undefined = isGitSync ? { allowGeneratedDirs: true } : undefined;
  for (const a of output.artifacts) {
    if (typeof a?.path !== 'string' || !allowed(store, root, a.path, applyPathOpts)) throw new Error('remote_cas_invalid_path');
    const target = path.join(root, a.path);
    if (deletions.has(target) || writes.has(target)) throw new Error('remote_cas_invalid_artifact');
    if (a.action === 'deleted') {
      const allowDynamicDeleteBase = isGitSync || (isTruncated && !bases.has(a.path));
      if (allowDynamicDeleteBase ? !isValidSha256Hex(a.baseSha256) : !bases.has(a.path)) {
        throw new Error('remote_cas_invalid_artifact');
      }
      deletions.add(target);
      for (let dir = path.dirname(target); dir !== root && !deleteParents.has(dir); dir = path.dirname(dir)) {
        deleteParents.add(dir);
      }
    } else writes.add(target);
  }
  for (const target of writes) {
    for (let dir = path.dirname(target); dir !== root; dir = path.dirname(dir)) {
      if (writes.has(dir)) throw new Error('remote_cas_invalid_artifact');
      if (deletions.has(dir)) addParents.add(dir);
    }
  }
  const removeDirs: string[] = [];
  async function checkDirectoryAsync(dir: string): Promise<void> {
    const children: string[] = [];
    const handle = await fsp.opendir(dir);
    try {
      for await (const entry of handle) {
        const child = path.join(dir, entry.name);
        if (entry.isDirectory() && deleteParents.has(child)) children.push(child);
        else if (!entry.isFile() || !deletions.has(child)) throw new Error('remote_cas_workspace_conflict:' + child);
      }
    } finally {
      await handle.close().catch(() => {});
    }
    for (const child of children) {
      await checkDirectoryAsync(child);
    }
    removeDirs.push(dir);
  }
  output.artifacts.sort((a: { action: string }, b: { action: string }) =>
    Number(b.action === 'deleted') - Number(a.action === 'deleted'));
  let remaining = MAX_OUTPUT;
  let inlineUndoBytes = 0;
  const maxExistingBytes = isGitSync ? GIT_SYNC_MAX_BUNDLE_BYTES : MAX_OUTPUT;
  for (const a of output.artifacts) {
    const original = isGitSync ? undefined : bases.get(a.path);
    const allowDynamicBase = isGitSync || (isTruncated && !original);
    const base = allowDynamicBase
      ? (isValidSha256Hex(a.baseSha256) ? a.baseSha256 : undefined)
      : original?.sha256;
    if (a.executable !== undefined && typeof a.executable !== 'boolean') throw new Error('remote_cas_invalid_artifact');
    if (a.baseExecutable !== undefined && typeof a.baseExecutable !== 'boolean') throw new Error('remote_cas_invalid_artifact');
    if (allowDynamicBase && !base && a.baseExecutable !== undefined) throw new Error('remote_cas_invalid_artifact');
    const executable = process.platform === 'win32' ? undefined : a.executable;
    const baseExecutable = allowDynamicBase ? a.baseExecutable : original?.executable;
    const deleting = a.action === 'deleted';
    const { target, stat, blockedBy } = await checkedTargetAsync(
      store,
      root,
      a.path,
      deleting ? writes : deletions,
      applyPathOpts,
    );
    if (binding.writeScope) assertWithinWriteScope(root, target, binding.writeScope, blockedBy);
    if ((base ? (!deleting && a.action !== 'modified') : a.action !== 'added') ||
        a.baseSha256 !== base || (deleting && a.sha256 !== null)) throw new Error('remote_cas_invalid_artifact');
    const data = deleting ? null : await getAsync(a.sha256);
    const actualLen = data?.length ?? 0;
    if (a.sizeBytes !== actualLen) {
      throw new Error(`remote_cas_invalid_size:size_mismatch:${a.path} (expected ${a.sizeBytes} bytes, blob has ${actualLen} bytes)`);
    }
    if ((remaining -= a.sizeBytes) < 0) {
      throw new Error(`remote_cas_invalid_size:size_exceeded:${a.path} (${a.sizeBytes} bytes exceeds ${MAX_OUTPUT} byte output limit)`);
    }
    if (stat?.isDirectory()) {
      if (deleting && addParents.has(target)) continue;
      if (base || !deleteParents.has(target)) throw new Error('remote_cas_workspace_conflict:' + a.path);
      await checkDirectoryAsync(target);
      changes.push({ name: a.path, data, sha256: a.sha256 ?? undefined, executable });
      continue;
    }
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('remote_cas_unsafe_path');
    if (stat && stat.size > maxExistingBytes) throw new Error('remote_cas_workspace_conflict:' + a.path);
    let originalData: Buffer | undefined;
    let originalSize: number | undefined;
    let current: string | null = null;
    if (stat) {
      const existing = await readOrHashExistingFileAsync(target, root, stat, {
        allowInline: !binding.worktree &&
          stat.size <= INLINE_UNDO_FILE_BYTES &&
          inlineUndoBytes + stat.size <= INLINE_UNDO_BATCH_BYTES,
        maxHashBytes: maxExistingBytes,
        onTooLarge: () => new Error('remote_cas_workspace_conflict:' + a.path),
      });
      current = existing.sha256;
      originalSize = existing.sizeBytes;
      originalData = existing.data;
    }
    const currentExec = stat && (stat.mode & 0o111) !== 0;
    if (current === a.sha256 && (deleting || executable === undefined || currentExec === executable)) continue;
    if (current !== (base ?? null) ||
        (process.platform !== 'win32' && baseExecutable !== undefined && currentExec !== baseExecutable)) {
      throw new Error('remote_cas_workspace_conflict:' + a.path);
    }
    if (originalData !== undefined) inlineUndoBytes += originalData.length;
    changes.push({
      name: a.path,
      data,
      sha256: a.sha256 ?? undefined,
      stat,
      executable,
      ...(originalData !== undefined
        ? { originalData, originalMode: stat!.mode & 0o777 }
        : stat && current
          ? { originalSha256: current, originalSize: originalSize ?? stat.size, originalMode: stat.mode & 0o777 }
          : {}),
    });
  }

  if (changes.length === 0 && removeDirs.length === 0) return unchangedPlan(undefined);
  if (binding.worktree) return stageWorktreeCommit(root, binding.worktree, changes, receipt.turnId);

  return {
    writesHost: true,
    commit: async (assertOwner = () => {}, checkpoint) => {
      if (binding.gitSync) await verifyGitSyncHostHead(root, binding.gitSync);
      const rollbackOps: FsRollbackOp[] = [];
      let rolledBack = false;
      const runRollback = async () => {
        if (rolledBack) return;
        rolledBack = true;
        await rollbackFsOps(rollbackOps, assertOwner, undefined, store);
        await cleanupHostUndoBlobs({ kind: 'files', ops: rollbackOps }, store);
      };
      const verifyAsync = async (name: string, stat?: fs.Stats): Promise<string> => {
        if ((await identityAsync(root)) !== binding.identity) throw new Error('remote_cas_root_changed');
        const { target, stat: latest } = await checkedTargetAsync(store, root, name, undefined, applyPathOpts);
        if (latest?.ino !== stat?.ino || latest?.ctimeMs !== stat?.ctimeMs) {
          throw new Error('remote_cas_workspace_conflict:' + name);
        }
        return target;
      };
      try {
        for (const { name, data, stat, originalData, originalSha256, originalSize, originalMode } of changes) {
          if (!data) {
            const target = await verifyAsync(name, stat);
            if (originalData !== undefined) {
              assertOwner();
              rollbackOps.push({ kind: 'restore_file', target, data: originalData, mode: originalMode ?? 0o600 });
              checkpoint?.({ kind: 'files', ops: rollbackOps });
            } else if (originalSha256 !== undefined && stat) {
              const sizeBytes = originalSize ?? stat.size;
              const blobId = await spillUndoBlobAsync(store, root, target, stat, originalSha256, sizeBytes, maxExistingBytes);
              let pushed = false;
              try {
                assertOwner();
                rollbackOps.push({
                  kind: 'restore_blob',
                  target,
                  blobId,
                  baseSha256: originalSha256,
                  sizeBytes,
                  mode: originalMode ?? 0o600,
                });
                pushed = true;
                checkpoint?.({ kind: 'files', ops: rollbackOps });
              } catch (err) {
                if (!pushed) await unlinkHostUndoBlobAsync(resolveHostUndoDir(store), blobId).catch(() => {});
                throw err;
              }
            } else {
              assertOwner();
            }
            await fsp.unlink(target);
          }
        }
        for (const dir of removeDirs) {
          if ((await identityAsync(root)) !== binding.identity) throw new Error('remote_cas_root_changed');
          await checkedTargetAsync(store, root, path.relative(root, dir).split(path.sep).join('/'), undefined, applyPathOpts);
          assertOwner();
          rollbackOps.push({ kind: 'restore_dir', dir });
          checkpoint?.({ kind: 'files', ops: rollbackOps });
          await fsp.rmdir(dir);
        }
        for (const { name, data, sha256, stat, executable, originalData, originalSha256, originalSize, originalMode } of changes) {
          if (!data) continue;
          const target = await verifyAsync(name, stat);
          const dir = path.dirname(target);
          await ensureDirTrackedAsync(dir, root, rollbackOps, 0o700, assertOwner, checkpoint);
          const { stage, result: fh } = await createWorkspaceStage(target, false, file => fsp.open(file, 'wx', 0o600),
            rollbackOps, assertOwner, checkpoint);
          const { temp } = stage;
          let spilledBlobId: string | undefined;
          let spilledPushed = false;
          try {
            try {
              stage.opened = { ...entryIdentity(await fh.stat()), size: data.length, sha256: sha256! };
              checkpoint?.({ kind: 'files', ops: rollbackOps });
              await writeAllToHandleAsync(fh, data);
              if (process.platform !== 'win32') {
                let mode = stat ? stat.mode & 0o777 : 0o600;
                if (executable === false) mode &= ~0o111;
                if (executable === true && !(mode & 0o111)) mode |= (mode & 0o444) >> 2 | 0o100;
                await fh.chmod(mode);
              }
            } finally {
              await fh.close().catch(() => {});
            }
            const staged = await fsp.lstat(temp);
            if (!sameEntry(staged, stage.opened) || !staged.isFile() || staged.nlink !== 1 ||
                staged.size !== data.length) throw new Error('remote_cas_workspace_conflict:' + name);
            await verifyAsync(name, stat);
            if (originalData === undefined && originalSha256 !== undefined && stat) {
              const sizeBytes = originalSize ?? stat.size;
              spilledBlobId = await spillUndoBlobAsync(store, root, target, stat, originalSha256, sizeBytes, maxExistingBytes);
            }
            const makeUndoOp = (published: fs.Stats, staging: boolean): FsRollbackOp => {
              const meta = { target, published, sha256, ...(staging ? { staged: true, temp } : {}) };
              if (originalData !== undefined) {
                return { kind: 'restore_file', ...meta, data: originalData, mode: originalMode ?? 0o600 };
              }
              if (spilledBlobId && originalSha256 !== undefined && stat) {
                return {
                  kind: 'restore_blob', ...meta, blobId: spilledBlobId, baseSha256: originalSha256,
                  sizeBytes: originalSize ?? stat.size, mode: originalMode ?? 0o600,
                };
              }
              return { kind: 'remove_file', ...meta };
            };
            assertOwner();
            rollbackOps.pop();
            const stagedOp = makeUndoOp(staged, true);
            if (stagedOp.kind === 'restore_blob') spilledPushed = true;
            rollbackOps.push(stagedOp);
            checkpoint?.({ kind: 'files', ops: rollbackOps });
            if (stat) {
              await fsp.rename(temp, target);
            } else {
              await fsp.link(temp, target);
              await fsp.unlink(temp);
            }
            const published = await fsp.lstat(target);
            if (!sameFileVersion(published, staged)) throw new Error('remote_cas_workspace_conflict:' + name);
            rollbackOps.pop();
            rollbackOps.push(makeUndoOp(published, false));
          } finally {
            if (spilledBlobId && !spilledPushed) {
              await unlinkHostUndoBlobAsync(resolveHostUndoDir(store), spilledBlobId).catch(() => {});
            }
          }
        }
      } catch (err) {
        if (!checkpoint) await runRollback();
        throw err;
      }
      return { result: undefined, rollback: runRollback, undo: { kind: 'files', ops: rollbackOps } };
    },
  };
}

async function verifyGitSyncHostHead(
  root: string,
  gitSync: NonNullable<WorkspaceBinding['gitSync']>,
): Promise<void> {
  const head = (await execGitAsync(['rev-parse', '--verify', 'HEAD'], { cwd: root })).trim().toLowerCase();
  const expected = (gitSync.head ?? gitSync.baseCommit).toLowerCase();
  if (!isValidGitCommitSha(head) || head !== gitSync.baseCommit.toLowerCase() || head !== expected) {
    throw new Error('remote_cas_workspace_conflict:HEAD');
  }
  if (gitSync.branch) {
    let symbolic = '';
    try { symbolic = (await execGitAsync(['symbolic-ref', '--short', 'HEAD'], { cwd: root })).trim(); } catch { /* detached */ }
    if (symbolic !== gitSync.branch) throw new Error('remote_cas_workspace_conflict:branch');
  }
}

export async function applyWorkspaceAsync(
  store: WorkspaceStore,
  binding: WorkspaceBinding,
  receipt: RemoteCasTurnReceipt,
): Promise<void> {
  const plan = await prepareWorkspaceApply(store, binding, receipt);
  const applied = await plan.commit();
  await cleanupHostUndoBlobs(applied.undo, store);
}

export async function cleanWorktreeHead(cwd: string, branch: string): Promise<string> {
  if (!(await fsp.lstat(path.join(cwd, '.git'))).isFile()) throw new Error('remote_cas_workspace_conflict:worktree');
  const checkoutEol = await readGitCheckoutEol({ cwd });
  const git = (...args: string[]) => execGitAsync(args, { cwd, checkoutEol });
  if ((await git('symbolic-ref', 'HEAD')).trim() !== 'refs/heads/' + branch ||
      (await git('status', '--porcelain', '--untracked-files=all'))) {
    throw new Error('remote_cas_workspace_conflict:worktree');
  }
  const head = (await git('rev-parse', '--verify', 'HEAD')).trim();
  if (!isValidGitCommitSha(head)) throw new Error('remote_cas_workspace_rebound');
  return head;
}

/**
 * Validates and atomically writes `output.deliverables` from a remote-cas turn receipt into the
 * host's authoritative `<coordinatorWorkDir>/deliverables/<Ixxxx>` directory.
 * Completely independent of workspace `writeScope` / worktree commits so read-only tasks can emit
 * deliverables and writable tasks never pollute repository branches.
 */
export async function prepareDeliverablesApply(
  store: WorkspaceStore,
  binding: DeliverablesBinding,
  receipt: RemoteCasTurnReceipt,
): Promise<StagedApplyPlan<string[]>> {
  if (!ISSUE_DELIVERABLES_ID_RE.test(binding.issueId)) {
    throw new Error('remote_cas_deliverables_dir_unsafe');
  }
  const parsed = parseIssueDeliverablesDirPath(binding.hostDir);
  if (!parsed || parsed.issueId !== binding.issueId) {
    throw new Error('remote_cas_deliverables_dir_unsafe');
  }
  const getAsync = (sha: string | undefined) => getCasBlobBytesAsync(store.cas, sha);
  const output = await readVerifiedTurnOutputAsync(store.cas, receipt, binding.manifest);
  const { deliverables = [] } = output;
  const rawDeletedDeliverables = output.deletedDeliverables === undefined
    ? []
    : output.deletedDeliverables;
  const omittedDeliverables = output.omittedDeliverables;
  if (omittedDeliverables !== undefined &&
      (!Array.isArray(omittedDeliverables) || omittedDeliverables.length > MAX_FILES)) {
    throw new Error('remote_cas_invalid_deliverables');
  }
  if (!Array.isArray(rawDeletedDeliverables) || rawDeletedDeliverables.length > MAX_FILES) {
    throw new Error('remote_cas_invalid_deliverables');
  }
  // A truncated report batch cannot safely authorize deletions. In particular,
  // a rename arrives as `deletedDeliverables` for the old path plus an omitted
  // new path. Keep the old file until a complete turn can publish its
  // replacement. This is the defensive counterpart to the CLI manifest guard.
  const deletedDeliverables = omittedDeliverables?.length
    ? []
    : rawDeletedDeliverables;
  if (!Array.isArray(deliverables) || deliverables.length > MAX_FILES ||
      !Array.isArray(deletedDeliverables) || deletedDeliverables.length > MAX_FILES) {
    throw new Error('remote_cas_invalid_deliverables');
  }
  if (!deliverables.length && !deletedDeliverables.length) return unchangedPlan([]);

  // Trust only the immutable dispatch manifest, including on recovery.
  // A legacy manifest without a snapshot can create new files but cannot
  // authorize replacing an existing report.
  const input = JSON.parse((await getAsync(binding.manifest)).toString('utf8'));
  const reports = input.deliverables;
  if (reports && reports.issueId !== binding.issueId) throw new Error('remote_cas_invalid_deliverables');
  const isTruncatedReports = reports?.truncated === true;
  const bases = new Map<string, string>((reports?.files ?? []).map((f: WorkspaceFile) => [f.path, f.sha256]));
  const validated: {
    relPath: string;
    sha256: string | null;
    sizeBytes: number;
    expectedBase?: string;
    data?: Buffer;
    chunks?: readonly string[];
    existingStat?: fs.Stats;
    existingData?: Buffer;
    alreadyApplied?: boolean;
  }[] = [];
  const seenPaths = new Set<string>();
  const parentDirs = new Set<string>();
  let remaining = DELIVERABLE_MAX_TOTAL_BYTES;

  const registerPath = (name: unknown) => {
    if (
      typeof name !== 'string' || !allowed(store, binding.hostDir, name) ||
      name.split('/').some(seg => seg === '.' || seg === '..')
    ) {
      throw new Error('remote_cas_invalid_path');
    }
    if (seenPaths.has(name)) throw new Error('remote_cas_invalid_deliverables');
    seenPaths.add(name);
    const parts = name.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      parentDirs.add(parts.slice(0, i).join('/'));
    }
  };
  for (const entry of deliverables) {
    registerPath(entry?.path);
    if (
      !isValidSha256Hex(entry.sha256) ||
      typeof entry.sizeBytes !== 'number' ||
      !Number.isSafeInteger(entry.sizeBytes) ||
      entry.sizeBytes < 0
    ) {
      throw new Error('remote_cas_invalid_deliverables');
    }
    if (entry.sizeBytes > DELIVERABLE_MAX_FILE_BYTES) {
      throw new Error(
        `remote_cas_invalid_size:size_exceeded:${entry.path} (${entry.sizeBytes} > ${DELIVERABLE_MAX_FILE_BYTES} bytes)`,
      );
    }
    // Older nodes ignore the report inputs and start with an empty directory.
    // Require acknowledgement of the exact base for each replacement.
    const listedBase = bases.get(entry.path);
    let expectedBase = listedBase;
    if (listedBase !== undefined) {
      if (entry.baseSha256 !== listedBase) throw new Error('remote_cas_invalid_deliverables');
    } else if (entry.baseSha256 !== undefined) {
      if (!isTruncatedReports || !isValidSha256Hex(entry.baseSha256)) {
        throw new Error('remote_cas_invalid_deliverables');
      }
      expectedBase = entry.baseSha256;
    }
    if (entry.chunks !== undefined) {
      if (
        !Array.isArray(entry.chunks) ||
        entry.chunks.length === 0 ||
        entry.chunks.length > DELIVERABLE_MAX_CHUNKS
      ) {
        throw new Error('remote_cas_invalid_deliverables');
      }
      const chunks: string[] = [];
      for (const chunkSha of entry.chunks) {
        if (!isValidSha256Hex(chunkSha)) {
          throw new Error('remote_cas_invalid_deliverables');
        }
        chunks.push(chunkSha);
      }
      if (entry.sizeBytes > remaining) {
        throw new Error(
          `remote_cas_invalid_size:size_exceeded:${entry.path} (${entry.sizeBytes} bytes exceeds ${DELIVERABLE_MAX_TOTAL_BYTES} byte deliverable budget)`,
        );
      }
      const actualBytes = await streamVerifiedDeliverableChunksAsync(
        store.cas, chunks, entry.path, entry.sizeBytes, entry.sha256, Math.min(DELIVERABLE_MAX_FILE_BYTES, remaining), 'total',
      );
      remaining -= actualBytes;
      validated.push({ relPath: entry.path, sha256: entry.sha256, sizeBytes: actualBytes, expectedBase, chunks });
    } else {
      if (entry.sizeBytes > DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES) {
        throw new Error(
          `remote_cas_invalid_size:size_exceeded:${entry.path} (${entry.sizeBytes} > ${DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES} bytes single-blob limit)`,
        );
      }
      const data = await getAsync(entry.sha256);
      if (data.length !== entry.sizeBytes) {
        throw new Error(
          `remote_cas_invalid_size:size_mismatch:${entry.path} (expected ${entry.sizeBytes} bytes, blob has ${data.length} bytes)`,
        );
      }
      if ((remaining -= data.length) < 0) {
        throw new Error(
          `remote_cas_invalid_size:size_exceeded:${entry.path} (${data.length} bytes exceeds ${DELIVERABLE_MAX_TOTAL_BYTES} byte deliverable budget)`,
        );
      }
      validated.push({ relPath: entry.path, sha256: entry.sha256, sizeBytes: data.length, expectedBase, data });
    }
  }
  // Absence from an output (especially a partial one) never implies
  // deletion. Even truncated dispatches must list the exact hydrated base.
  for (const entry of deletedDeliverables) {
    registerPath(entry?.path);
    if (!isValidSha256Hex(entry.baseSha256) || entry.baseSha256 !== bases.get(entry.path)) {
      throw new Error('remote_cas_invalid_deliverables');
    }
    validated.push({ relPath: entry.path, sha256: null, sizeBytes: 0, expectedBase: entry.baseSha256 });
  }
  for (const rel of seenPaths) {
    if (parentDirs.has(rel)) {
      throw new Error('remote_cas_invalid_deliverables');
    }
  }

  // Pre-validate existing host directory/target paths without mutating host disk.
  const { root, exists: issueDirExists } = await resolveDeliverablesDirectory(parsed.issueDir);
  const deliverablesDir = path.dirname(root);
  if (issueDirExists) await identityAsync(root);
  let inlineUndoBytes = 0;
  for (const change of validated) {
    const { relPath, sha256 } = change;
    const { target, stat } = await checkedTargetAsync(store, root, relPath);
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('remote_cas_unsafe_path');
    const conflict = 'remote_cas_workspace_conflict:deliverables/' + binding.issueId + '/' + relPath;
    if (stat && stat.size > DELIVERABLE_MAX_FILE_BYTES) throw new Error(conflict);
    let existingData: Buffer | undefined;
    let current: string | undefined;
    if (stat) {
      const existing = await readOrHashExistingFileAsync(target, root, stat, {
        allowInline: Boolean(sha256 && stat.size <= INLINE_UNDO_FILE_BYTES && inlineUndoBytes + stat.size <= INLINE_UNDO_BATCH_BYTES),
        maxHashBytes: DELIVERABLE_MAX_FILE_BYTES,
        onTooLarge: () => new Error(conflict),
      });
      current = existing.sha256;
      existingData = existing.data;
    }
    change.alreadyApplied = sha256 === null ? !stat : current === sha256;
    if (!change.alreadyApplied && current !== change.expectedBase) throw new Error(conflict);
    if (!change.alreadyApplied && existingData !== undefined) inlineUndoBytes += existingData.length;
    change.existingStat = stat;
    change.existingData = existingData;
  }

  const writesHost = validated.some(change => !change.alreadyApplied);
  return {
    writesHost,
    commit: async (assertOwner = () => {}, checkpoint) => {
      const rollbackOps: FsRollbackOp[] = [];
      let rolledBack = false;
      const runRollback = async () => {
        if (rolledBack) return;
        rolledBack = true;
        await rollbackFsOps(rollbackOps, assertOwner);
      };
      if (writesHost) {
        const existedDeliverablesDir = await fsp.lstat(deliverablesDir).then(() => true, () => false);
        const existedIssueDir = await fsp.lstat(root).then(() => true, () => false);
        const ensured = ensureIssueDeliverablesDirSync(binding.hostDir);
        if (!ensured || await fsp.realpath(ensured) !== root) throw new Error('remote_cas_deliverables_dir_unsafe');
        await identityAsync(root);
        if (!existedDeliverablesDir) rollbackOps.push({ kind: 'remove_dir', dir: deliverablesDir });
        if (!existedIssueDir) rollbackOps.push({ kind: 'remove_dir', dir: root });
      }

      const written: string[] = [];
      try {
        for (const { relPath, sha256, sizeBytes, expectedBase, data, chunks, existingStat, existingData, alreadyApplied } of validated) {
          const target = path.join(root, relPath);
          const cur = path.dirname(target);
          const conflict = () => new Error('remote_cas_workspace_conflict:deliverables/' + binding.issueId + '/' + relPath);
          if (sha256 === null) {
            if (alreadyApplied) continue;
            if (!existingStat || !expectedBase) throw conflict();
            const backup = path.join(cur, '.leaf-deliv-backup-' + randomUUID());
            rollbackOps.push({ kind: 'restore_backup', target, backup, original: existingStat, baseSha256: expectedBase });
            checkpoint?.({ kind: 'files', ops: rollbackOps });
            if (!await stillPublished(target, existingStat)) {
              rollbackOps.pop();
              throw conflict();
            }
            assertOwner();
            await fsp.rename(target, backup);
            if (!sameFileVersion(await fsp.lstat(backup), existingStat) || await lstatOrNull(target)) throw conflict();
            continue;
          }
          if (existingStat && !await stillPublished(target, existingStat)) throw conflict();
          if (alreadyApplied) {
            written.push(relPath);
            continue;
          }
          await ensureDirTrackedAsync(cur, root, rollbackOps, 0o770, assertOwner);
          const temp = path.join(cur, '.leaf-deliv-' + randomUUID());
          const fh = await fsp.open(temp, 'wx', 0o660);
          let staged: fs.Stats;
          const backup = existingStat && existingData === undefined
            ? path.join(cur, '.leaf-deliv-backup-' + randomUUID()) : undefined;
          const undoWrite = (published: fs.Stats, staging: boolean): FsRollbackOp => {
            const version = { target, published, sha256, ...(staging ? { staged: true } : {}) };
            if (!existingStat) return { kind: 'remove_file', ...version, ...(staging ? { temp } : {}) };
            if (backup) return {
              kind: 'restore_backup', ...version, backup, original: existingStat,
              baseSha256: expectedBase!, ...(staging ? { temp } : {}),
            };
            return { kind: 'restore_file', ...version, data: existingData!, mode: existingStat.mode & 0o777 };
          };
          try {
            try {
              if (chunks) {
                await streamVerifiedDeliverableChunksAsync(store.cas, chunks, relPath, sizeBytes, sha256, sizeBytes, 'write', fh);
              } else {
                await writeAllToHandleAsync(fh, data!);
              }
            } finally {
              await fh.close().catch(() => {});
            }
            staged = await fsp.lstat(temp);
            rollbackOps.push(undoWrite(staged, true));
            checkpoint?.({ kind: 'files', ops: rollbackOps });
            if (existingStat) {
              if (!await stillPublished(target, existingStat)) {
                // The rename never ran. Compensate only earlier writes.
                rollbackOps.pop();
                throw conflict();
              }
              if (backup) {
                assertOwner();
                await fsp.rename(target, backup);
                if (!sameFileVersion(await fsp.lstat(backup), existingStat) || await lstatOrNull(target)) throw conflict();
              }
              assertOwner();
              await fsp.rename(temp, target);
            } else {
              assertOwner();
              try {
                await fsp.link(temp, target);
              } catch (err) {
                if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
                  rollbackOps.pop();
                  throw conflict();
                }
                throw err;
              }
            }
          } finally {
            await fsp.rm(temp, { force: true }).catch(() => {});
          }
          try {
            await normalizeDeliverablesFilePath(target, parsed.baseDir);
          } catch { /* best-effort shared-group/ACL normalization */ }
          const published = await fsp.lstat(target);
          if (!sameFileVersion(published, staged)) throw conflict();
          rollbackOps.pop();
          rollbackOps.push(undoWrite(published, false));
          written.push(relPath);
        }
      } catch (err) {
        if (!checkpoint) await runRollback();
        throw err;
      }
      return { result: written, rollback: runRollback, undo: writesHost ? { kind: 'files', ops: rollbackOps } : undefined };
    },
  };
}

/**
 * Validates and atomically writes `output.deliverables` from a remote-cas turn receipt into the
 * host's authoritative `<coordinatorWorkDir>/deliverables/<Ixxxx>` directory.
 * Completely independent of workspace `writeScope` / worktree commits so read-only tasks can emit
 * deliverables and writable tasks never pollute repository branches.
 */
export async function applyDeliverables(
  store: WorkspaceStore,
  binding: DeliverablesBinding,
  receipt: RemoteCasTurnReceipt,
): Promise<string[]> {
  const plan = await prepareDeliverablesApply(store, binding, receipt);
  const applied = await plan.commit();
  await cleanupDeliverablesBackups(applied.undo, binding);
  return applied.result;
}

const MAX_MANIFEST_READ_BYTES = 2 * 1024 * 1024;

/**
 * Refreshes `atime`/`mtime` of an existing local CAS blob so Kernel's unreferenced-blob
 * GC (`DEFAULT_UNREFERENCED_BLOB_GRACE_MS = 30m`) never reclaims blobs still pinned by
 * active or pending-drain Remote-CAS turns. Symlink-safe (`O_NOFOLLOW`) and fail-soft.
 */
export function touchCasBlob(
  cas: LocalCasBlobStore,
  sha256: string | undefined,
  nowMs = Date.now(),
): boolean {
  if (!isValidSha256Hex(sha256)) return false;
  try {
    return cas.touch(sha256, nowMs);
  } catch {
    return false;
  }
}

function readBoundedCasJsonObjectSync(
  cas: LocalCasBlobStore,
  sha256: string,
  maxBytes: number,
): Record<string, unknown> | null {
  if (!isValidSha256Hex(sha256)) return null;
  try {
    const stat = cas.statSync(sha256);
    if (!stat || (stat.rawBytes !== null && stat.rawBytes > maxBytes)) return null;
    const blob = cas.getSync(sha256);
    if (!blob || blob.data.byteLength > maxBytes) return null;
    const parsed = JSON.parse(blob.data.toString('utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Extracts all CAS blob SHA-256 references from an immutable Remote-CAS input manifest
 * (workspace files, issue reports, gitSync bundle/patch/untracked files, attachments, and archive).
 */
export function extractInputManifestBlobRefs(
  cas: LocalCasBlobStore,
  manifestSha256: string,
): string[] {
  const manifest = readBoundedCasJsonObjectSync(cas, manifestSha256, MAX_MANIFEST_READ_BYTES);
  if (!manifest) return [];
  const refs = new Set<string>();
  const archive = manifest.workspaceArchiveSha256 ?? manifest.workspace_archive_sha256;
  if (isValidSha256Hex(archive)) refs.add(archive);
  if (Array.isArray(manifest.files) && manifest.files.length <= MAX_FILES) {
    for (const file of manifest.files) if (isValidSha256Hex(file?.sha256)) refs.add(file.sha256);
  }
  const reports = (manifest.deliverables as { files?: unknown })?.files;
  if (Array.isArray(reports) && reports.length <= MAX_FILES) {
    for (const file of reports) for (const sha of deliverableInputBlobRefs(file) ?? []) refs.add(sha);
  }
  if (Array.isArray(manifest.attachments) && manifest.attachments.length <= 32) {
    for (const att of manifest.attachments) {
      if (att && typeof att === 'object' && isValidSha256Hex((att as { sha256?: unknown }).sha256)) {
        refs.add((att as { sha256: string }).sha256);
      }
    }
  }
  const gitSync = manifest.gitSync;
  if (gitSync && typeof gitSync === 'object' && !Array.isArray(gitSync)) {
    const gs = gitSync as Record<string, unknown>;
    if (isValidSha256Hex(gs.bundleSha256)) refs.add(gs.bundleSha256);
    if (Array.isArray(gs.bundleChunks) && gs.bundleChunks.length <= GIT_SYNC_MAX_BUNDLE_CHUNKS) {
      for (const chunkSha of gs.bundleChunks) if (isValidSha256Hex(chunkSha)) refs.add(chunkSha);
    }
    if (isValidSha256Hex(gs.patchSha256)) refs.add(gs.patchSha256);
    if (Array.isArray(gs.untrackedFiles) && gs.untrackedFiles.length <= GIT_SYNC_MAX_UNTRACKED_FILES) {
      for (const file of gs.untrackedFiles) {
        if (file && typeof file === 'object' && isValidSha256Hex((file as { sha256?: unknown }).sha256)) {
          refs.add((file as { sha256: string }).sha256);
        }
      }
    }
  }
  return [...refs];
}

/**
 * Extracts all CAS blob SHA-256 references from an immutable Remote-CAS turn output
 * blob (`artifacts[].sha256` and `deliverables[].sha256`) needed during pending-drain retries.
 */
export function extractOutputBlobRefs(
  cas: LocalCasBlobStore,
  outputSha256: string,
): string[] {
  const output = readBoundedCasJsonObjectSync(cas, outputSha256, MAX_OUTPUT);
  if (!output) return [];
  const refs = new Set<string>();
  if (Array.isArray(output.artifacts) && output.artifacts.length <= REMOTE_CAS_MAX_WORKSPACE_ARTIFACTS) {
    for (const art of output.artifacts) {
      if (art && typeof art === 'object' && isValidSha256Hex((art as { sha256?: unknown }).sha256)) {
        refs.add((art as { sha256: string }).sha256);
      }
    }
  }
  if (Array.isArray(output.deliverables) && output.deliverables.length <= MAX_FILES) {
    for (const deliv of output.deliverables) {
      if (!deliv || typeof deliv !== 'object') continue;
      const d = deliv as { sha256?: unknown; chunks?: unknown };
      if (Array.isArray(d.chunks) && d.chunks.length > 0 && d.chunks.length <= DELIVERABLE_MAX_CHUNKS) {
        for (const chunkSha of d.chunks) if (isValidSha256Hex(chunkSha)) refs.add(chunkSha);
      } else if (isValidSha256Hex(d.sha256)) {
        refs.add(d.sha256);
      }
    }
  }
  return [...refs];
}

// ---------------------------------------------------------------------------
// Node-side Remote-CAS workspace/deliverable snapshot, symlink classification,
// and Git incremental hydration / change collection (canonical single source).
// ---------------------------------------------------------------------------

const MAX_SNAPSHOT_BYTES = 2 * MAX_OUTPUT;
const O_NOFOLLOW_SYNC = fs.constants.O_NOFOLLOW ?? 0;

export type DeliverableBases = ReadonlyMap<string, { sha256: string; sizeBytes: number }>;
export type DeliverableArtifact = RemoteDeliverableArtifact;

export interface CollectDeliverablesOptions {
  readonly singleBlobMaxBytes?: number;
  readonly chunkBytes?: number;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  /**
   * When true, isolate per-file read/safety/upload failures and retry transient CAS PUT errors
   * instead of aborting the turn or dropping sibling valid deliverables.
   */
  readonly resilient?: boolean;
}

const DELIVERABLE_SCRATCH_BASENAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);
const DELIVERABLE_SCRATCH_EXTENSIONS = new Set([
  '.py', '.pyc', '.pyo', '.pyd',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat', '.cmd',
  '.rb', '.pl', '.php',
  '.log', '.tmp', '.temp', '.swp', '.swo', '.bak', '.orig',
  '.part', '.partial', '.crdownload', '.pid', '.lck', '.lock',
  '.o', '.obj', '.rlib', '.rmeta', '.class',
]);
const DELIVERABLE_ROTATED_LOG_RE = /\.log\.\d+(?:\.gz)?$/i;

export type SkippedDeliverableReason = 'disallowed_path' | 'scratch_file';

export function classifySkippedDeliverablePath(
  relPath: string,
  targetAbs: string,
  canonicalRoot: string,
  hasBase = false,
): SkippedDeliverableReason | null {
  if (!isSafeWorkspaceRelPath(relPath) || isSensitiveFilePath(targetAbs, { workFileRoots: [canonicalRoot] }).blocked) {
    return 'disallowed_path';
  }
  if (hasBase) return null;
  const baseName = path.posix.basename(relPath);
  const lowerBase = baseName.toLowerCase();
  if (
    DELIVERABLE_SCRATCH_BASENAMES.has(lowerBase) ||
    baseName.startsWith('.#') ||
    (baseName.startsWith('#') && baseName.endsWith('#')) ||
    baseName.endsWith('~') ||
    DELIVERABLE_ROTATED_LOG_RE.test(lowerBase)
  ) {
    return 'scratch_file';
  }
  const ext = path.posix.extname(lowerBase);
  return ext && DELIVERABLE_SCRATCH_EXTENSIONS.has(ext) ? 'scratch_file' : null;
}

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

export type Snapshot = {
  canonicalRoot: string;
  files: Map<string, GitWorkspaceFileState>;
  skipped: Set<string>;
  symlinks: Map<string, WorkspaceSymlinkInfo>;
};

export interface GitWorkspaceBeforeState {
  readonly canonicalRoot: string;
  readonly checkoutEol?: GitSyncManifest['checkoutEol'];
  readonly beforeHead: string;
  readonly dirtyStates: ReadonlyMap<string, GitWorkspaceFileState | null>;
}

export interface GitWorkspaceArtifact {
  readonly path: string;
  readonly action: 'added' | 'modified' | 'deleted';
  readonly sha256: string | null;
  readonly sizeBytes: number;
  readonly baseSha256?: string;
  readonly baseExecutable?: boolean;
  readonly executable?: boolean;
}

function describeArtifact(name: string, bytes: number): string {
  return `${JSON.stringify(sanitizeOutboundText(name))} (${bytes} bytes, ${(bytes / 1024 / 1024).toFixed(2)} MiB)`;
}

export class SnapshotTooLargeError extends Error {
  constructor(
    scope: 'file' | 'snapshot' | 'changes' | 'artifacts',
    name: string,
    size: number,
    limit: number,
    used = 0,
    prior: readonly { path: string; sizeBytes: number }[] = [],
  ) {
    let largest: (typeof prior)[number] | undefined;
    for (const entry of prior) {
      if (entry.sizeBytes > (largest?.sizeBytes ?? 0)) largest = entry;
    }
    super(scope === 'artifacts'
      ? `remote_cas_snapshot_too_large: ${scope} ${size} > ${limit} files at ${JSON.stringify(sanitizeOutboundText(name))}`
      : `remote_cas_snapshot_too_large: ${scope} ${used + size} > ${limit} bytes at ${describeArtifact(name, size)}`
      + (largest ? `, largest prior change ${describeArtifact(largest.path, largest.sizeBytes)}` : ''));
  }
}

export interface GitWorkspaceOmittedUntracked {
  readonly path: string;
  readonly sizeBytes: number;
  readonly reason: string;
}

export interface CollectGitWorkspaceChangesOptions {
  readonly explicitOutputPaths?: readonly string[];
  readonly onSymlink?: (info: WorkspaceSymlinkInfo) => void;
}

export interface CollectGitWorkspaceChangesResult {
  readonly artifacts: GitWorkspaceArtifact[];
  readonly headCommit: string;
  readonly skippedSymlinks?: WorkspaceSymlinkInfo[];
  readonly omittedUntracked?: GitWorkspaceOmittedUntracked[];
  readonly warning?: string;
}

function formatUntrackedOmissionWarning(
  omitted: readonly GitWorkspaceOmittedUntracked[],
  committedPreserved: boolean,
): string {
  const examples = omitted
    .slice(0, 3)
    .map((entry) => entry.sizeBytes > 0 ? describeArtifact(entry.path, entry.sizeBytes) : `${JSON.stringify(sanitizeOutboundText(entry.path))} (${entry.reason})`);
  const suffix = omitted.length > 3 ? ` (+${omitted.length - 3} more)` : '';
  const tail = committedPreserved ? '; committed Git changes preserved' : '';
  return `remote_cas_untracked_truncated: omitted ${omitted.length} untracked artifact(s): ${examples.join(', ')}${suffix}${tail}`;
}

export interface UploadWorkspaceChangesOptions {
  readonly onSymlink?: (info: WorkspaceSymlinkInfo) => void;
  readonly rejectUnsafeSymlinks?: boolean;
  readonly explicitOutputPaths?: readonly string[];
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

function openVerifiedRegularFileSync(target: string, stat: fs.Stats, label = target): { fd: number; mode: number } {
  const fd = fs.openSync(target, fs.constants.O_RDONLY | O_NOFOLLOW_SYNC | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd);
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
    return { fd, mode: opened.mode };
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

function readVerifiedRegularFileSync(target: string, stat: fs.Stats, label = target): { data: Buffer; mode: number } {
  const { fd, mode } = openVerifiedRegularFileSync(target, stat, label);
  try {
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const count = fs.readSync(fd, data, offset, data.length - offset, null);
      if (!count) {
        throw new Error(`remote_cas_artifact_changed:file_changed:${sanitizeOutboundText(label)} (truncated at ${offset}/${data.length} bytes)`);
      }
      offset += count;
    }
    const finalSize = fs.fstatSync(fd).size;
    if (finalSize !== data.length) {
      throw new Error(`remote_cas_artifact_changed:file_changed:${sanitizeOutboundText(label)} (size changed ${data.length} -> ${finalSize})`);
    }
    return { data, mode };
  } finally {
    fs.closeSync(fd);
  }
}

function streamVerifiedRegularFileSync(
  target: string,
  stat: fs.Stats,
  chunkBytes: number,
  label: string,
  onFullChunk?: (chunk: Buffer) => void,
): { sha256: string; sizeBytes: number } {
  const { fd } = openVerifiedRegularFileSync(target, stat, label);
  try {
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(Math.min(Math.max(stat.size, 1), chunkBytes));
    let totalRead = 0;
    while (totalRead < stat.size) {
      const toRead = Math.min(buf.length, stat.size - totalRead);
      let filled = 0;
      while (filled < toRead) {
        const count = fs.readSync(fd, buf, filled, toRead - filled, null);
        if (!count) {
          throw new Error(`remote_cas_artifact_changed:file_changed:${sanitizeOutboundText(label)} (truncated at ${totalRead + filled}/${stat.size} bytes)`);
        }
        filled += count;
        if (!onFullChunk) break;
      }
      const slice = filled === buf.length ? buf : buf.subarray(0, filled);
      hash.update(slice);
      onFullChunk?.(slice);
      totalRead += filled;
    }
    const finalSize = fs.fstatSync(fd).size;
    if (finalSize !== totalRead) {
      throw new Error(`remote_cas_artifact_changed:file_changed:${sanitizeOutboundText(label)} (size changed ${totalRead} -> ${finalSize})`);
    }
    return { sha256: hash.digest('hex'), sizeBytes: totalRead };
  } finally {
    fs.closeSync(fd);
  }
}

function walkWorkspaceFiles(
  root: string,
  canonicalRoot: string,
  visitFile: (name: string, target: string, stat: fs.Stats) => void,
  opts?: {
    readonly rejectUnsafeSymlinks?: boolean;
    readonly explicitOutputPaths?: readonly string[];
    readonly onUnsafeEntry?: (name: string, reason: string) => void;
  },
) {
  const skipped = new Set<string>();
  const symlinks = new Map<string, WorkspaceSymlinkInfo>();
  let entries = MAX_ENTRIES;
  const pending = [''];
  const handleSymlink = (name: string, target: string) => {
    const info = classifyWorkspaceSymlink(target, name, canonicalRoot);
    symlinks.set(name, info);
    if (!info.safe && opts?.rejectUnsafeSymlinks) {
      throw new Error(`remote_cas_unsafe_artifact:${name}:${info.kind} (${info.reason})`);
    }
    skipped.add(name);
  };
  const failOrSkipUnsafe = (name: string, reason: string, errToThrow: unknown): void => {
    if (opts?.onUnsafeEntry) {
      opts.onUnsafeEntry(name, reason);
      skipped.add(name);
      return;
    }
    throw errToThrow;
  };
  while (pending.length) {
    const relative = pending.pop()!;
    const dir = path.join(root, relative);
    const isTopLevel = relative === '';
    let dirStat: fs.Stats;
    let dirReal: string;
    try {
      dirStat = fs.lstatSync(dir);
      dirReal = fs.realpathSync.native(dir);
    } catch (err) {
      const permCode = extractPermissionDeniedCode(err);
      if (!isTopLevel && permCode) {
        opts?.onUnsafeEntry?.(relative, `unreadable_dir:${permCode}`);
        skipped.add(relative);
        continue;
      }
      throw err;
    }
    if (!dirStat.isDirectory() || dirReal !== path.join(canonicalRoot, relative)) {
      throw new Error('remote_cas_unsafe_directory');
    }
    let handle: fs.Dir;
    try {
      handle = fs.opendirSync(dir);
    } catch (err) {
      const permCode = extractPermissionDeniedCode(err);
      if (!isTopLevel && permCode) {
        opts?.onUnsafeEntry?.(relative, `unreadable_dir:${permCode}`);
        skipped.add(relative);
        continue;
      }
      throw err;
    }
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        if (--entries < 0) throw new Error('remote_cas_snapshot_too_many_entries');
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        const isDir = entry.isDirectory();
        if (ignoreWorkspaceEntry(entry.name, isDir)) {
          const explicitlyAllowed = entry.name.toLowerCase() !== '.git' && (
            isDir
              ? isExplicitOutputAncestor(name, opts?.explicitOutputPaths)
              : isExplicitOutputPath(name, opts?.explicitOutputPaths)
          );
          if (!explicitlyAllowed) {
            skipped.add(name);
            continue;
          }
        }
        if (!isDir && isExcludedBuildArtifactPath(name, opts?.explicitOutputPaths)) {
          skipped.add(name);
          continue;
        }
        const target = path.join(root, name);
        if (entry.isSymbolicLink()) {
          handleSymlink(name, target);
          continue;
        }
        if (name.includes('\\') || name.includes('\uFFFD') || /^[A-Za-z]:/.test(name) || Buffer.byteLength(name) > 1024) {
          failOrSkipUnsafe(name, 'invalid_artifact_path', new Error('remote_cas_invalid_artifact_path'));
          continue;
        }
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(target);
        } catch (err) {
          const permCode = extractPermissionDeniedCode(err);
          if (permCode) {
            opts?.onUnsafeEntry?.(name, `stat_failed:${permCode}`);
            skipped.add(name);
            continue;
          }
          failOrSkipUnsafe(name, `stat_failed:${(err as NodeJS.ErrnoException).code ?? 'error'}`, err);
          continue;
        }
        if (stat.isSymbolicLink()) {
          handleSymlink(name, target);
          continue;
        }
        if (stat.isDirectory()) {
          pending.push(name);
          continue;
        }
        if (!stat.isFile()) {
          failOrSkipUnsafe(
            name,
            'non_regular_file',
            new Error(`remote_cas_unsafe_artifact:${name}:non_regular_file (special files such as FIFOs or sockets cannot be synced; remove or move outside the workspace)`),
          );
          continue;
        }
        if (stat.nlink !== 1) {
          failOrSkipUnsafe(
            name,
            `hardlink(nlink=${stat.nlink})`,
            new Error(`remote_cas_unsafe_artifact:${name}:hardlink (nlink=${stat.nlink}; replace hardlink with an independent regular file or move to an ignored build directory)`),
          );
          continue;
        }
        let realTarget: string;
        try {
          realTarget = fs.realpathSync.native(target);
        } catch (err) {
          failOrSkipUnsafe(name, `realpath_failed:${(err as NodeJS.ErrnoException).code ?? 'error'}`, err);
          continue;
        }
        if (realTarget !== path.join(canonicalRoot, name)) {
          failOrSkipUnsafe(
            name,
            'realpath_escape',
            new Error(`remote_cas_unsafe_artifact:${name}:realpath_escape (resolved path escapes workspace root)`),
          );
          continue;
        }
        visitFile(name, target, stat);
      }
    } finally {
      handle.closeSync();
    }
  }
  return { skipped, symlinks };
}

export function pruneUnlistedWorkspaceFiles(root: string, targets: ReadonlySet<string>): void {
  const canonicalRoot = fs.realpathSync.native(root);
  walkWorkspaceFiles(root, canonicalRoot, (_name, target) => {
    if (targets.has(target)) return;
    try {
      fs.unlinkSync(target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' && (code === 'EACCES' || code === 'EPERM')) {
        const parent = path.dirname(target);
        if (isPathWithinOrEqual(parent, canonicalRoot)) {
          try {
            const pst = fs.lstatSync(parent);
            if (!pst.isSymbolicLink() && pst.isDirectory() && (pst.mode & 0o700) !== 0o700) {
              fs.chmodSync(parent, (pst.mode & 0o777) | 0o700);
            }
          } catch { /* retry unlink to surface underlying error */ }
        }
        fs.unlinkSync(target);
        return;
      }
      throw err;
    }
  });
}

export function snapshotWorkspace(
  root: string,
  canonicalRoot = fs.realpathSync.native(root),
  visit?: (name: string, state: GitWorkspaceFileState, data: Buffer) => void,
  opts?: { readonly rejectUnsafeSymlinks?: boolean; readonly explicitOutputPaths?: readonly string[] },
): Snapshot {
  const files = new Map<string, GitWorkspaceFileState>();
  let remaining = MAX_SNAPSHOT_BYTES;
  const unreadableSkipped: string[] = [];
  const { skipped, symlinks } = walkWorkspaceFiles(root, canonicalRoot, (name, target, stat) => {
    if (stat.size > MAX_OUTPUT) throw new SnapshotTooLargeError('file', name, stat.size, MAX_OUTPUT);
    if (stat.size > remaining) {
      throw new SnapshotTooLargeError('snapshot', name, stat.size, MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_BYTES - remaining);
    }
    let data: Buffer;
    let mode: number;
    try {
      ({ data, mode } = readVerifiedRegularFileSync(target, stat, name));
    } catch (err) {
      if (extractPermissionDeniedCode(err)) {
        unreadableSkipped.push(name);
        return;
      }
      throw err;
    }
    remaining -= data.length;
    const state: GitWorkspaceFileState = {
      sha256: computeSha256(data),
      ...(process.platform !== 'win32' ? { executable: (mode & 0o111) !== 0 } : {}),
    };
    files.set(name, state);
    visit?.(name, state, data);
  }, opts);
  for (const name of unreadableSkipped) skipped.add(name);
  return { canonicalRoot, files, skipped, symlinks };
}

async function syncArtifactBlobsToRemote(
  store: LocalCasBlobStore,
  uploads: ReadonlySet<string>,
  artifacts: readonly { path: string; sha256: string | null }[],
  signal: AbortSignal,
  deferUpload: boolean,
): Promise<void> {
  if (deferUpload || uploads.size === 0) return;
  signal.throwIfAborted();
  try {
    if (!(await store.syncManyToRemote(uploads, { signal }))) throw new Error('remote_sync_unavailable');
  } catch (cause) {
    const failedSha = (cause as { sha256?: string } | null)?.sha256 ?? uploads.values().next().value!;
    const failedPath = artifacts.find((entry) => entry.sha256 === failedSha)?.path;
    throw new Error(formatRemoteCasUploadError('artifact', failedSha, cause, failedPath), { cause });
  }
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

async function readVerifiedRegularFileAsync(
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

async function walkWorkspaceFilesAsync(
  root: string,
  canonicalRoot: string,
  visitFile: (name: string, target: string, stat: fs.Stats) => Promise<void> | void,
  opts?: {
    readonly rejectUnsafeSymlinks?: boolean;
    readonly explicitOutputPaths?: readonly string[];
    readonly onUnsafeEntry?: (name: string, reason: string) => void;
    readonly signal?: AbortSignal;
  },
): Promise<{ skipped: Set<string>; symlinks: Map<string, WorkspaceSymlinkInfo> }> {
  const skipped = new Set<string>();
  const symlinks = new Map<string, WorkspaceSymlinkInfo>();
  let entries = MAX_ENTRIES;
  let lastYieldMs = performance.now();
  const pending = [''];
  const handleSymlink = (name: string, target: string) => {
    const info = classifyWorkspaceSymlink(target, name, canonicalRoot);
    symlinks.set(name, info);
    if (!info.safe && opts?.rejectUnsafeSymlinks) {
      throw new Error(`remote_cas_unsafe_artifact:${name}:${info.kind} (${info.reason})`);
    }
    skipped.add(name);
  };
  const failOrSkipUnsafe = (name: string, reason: string, errToThrow: unknown): void => {
    if (opts?.onUnsafeEntry) {
      opts.onUnsafeEntry(name, reason);
      skipped.add(name);
      return;
    }
    throw errToThrow;
  };
  while (pending.length) {
    opts?.signal?.throwIfAborted();
    const relative = pending.pop()!;
    const dir = path.join(root, relative);
    const isTopLevel = relative === '';
    let dirStat: fs.Stats;
    let dirReal: string;
    try {
      dirStat = await fsp.lstat(dir);
      dirReal = await fsp.realpath(dir);
    } catch (err) {
      const permCode = extractPermissionDeniedCode(err);
      if (!isTopLevel && permCode) {
        opts?.onUnsafeEntry?.(relative, `unreadable_dir:${permCode}`);
        skipped.add(relative);
        continue;
      }
      throw err;
    }
    if (!dirStat.isDirectory() || dirReal !== path.join(canonicalRoot, relative)) {
      throw new Error('remote_cas_unsafe_directory');
    }
    let handle: fs.Dir;
    try {
      handle = await fsp.opendir(dir);
    } catch (err) {
      const permCode = extractPermissionDeniedCode(err);
      if (!isTopLevel && permCode) {
        opts?.onUnsafeEntry?.(relative, `unreadable_dir:${permCode}`);
        skipped.add(relative);
        continue;
      }
      throw err;
    }
    try {
      for await (const entry of handle) {
        opts?.signal?.throwIfAborted();
        if (--entries < 0) throw new Error('remote_cas_snapshot_too_many_entries');
        lastYieldMs = await maybeYieldEventLoop(lastYieldMs);
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        const isDir = entry.isDirectory();
        if (ignoreWorkspaceEntry(entry.name, isDir)) {
          const explicitlyAllowed = entry.name.toLowerCase() !== '.git' && (
            isDir
              ? isExplicitOutputAncestor(name, opts?.explicitOutputPaths)
              : isExplicitOutputPath(name, opts?.explicitOutputPaths)
          );
          if (!explicitlyAllowed) {
            skipped.add(name);
            continue;
          }
        }
        if (!isDir && isExcludedBuildArtifactPath(name, opts?.explicitOutputPaths)) {
          skipped.add(name);
          continue;
        }
        const target = path.join(root, name);
        if (entry.isSymbolicLink()) {
          handleSymlink(name, target);
          continue;
        }
        if (name.includes('\\') || name.includes('\uFFFD') || /^[A-Za-z]:/.test(name) || Buffer.byteLength(name) > 1024) {
          failOrSkipUnsafe(name, 'invalid_artifact_path', new Error('remote_cas_invalid_artifact_path'));
          continue;
        }
        let stat: fs.Stats;
        try {
          stat = await fsp.lstat(target);
        } catch (err) {
          const permCode = extractPermissionDeniedCode(err);
          if (permCode) {
            opts?.onUnsafeEntry?.(name, `stat_failed:${permCode}`);
            skipped.add(name);
            continue;
          }
          failOrSkipUnsafe(name, `stat_failed:${(err as NodeJS.ErrnoException).code ?? 'error'}`, err);
          continue;
        }
        if (stat.isSymbolicLink()) {
          handleSymlink(name, target);
          continue;
        }
        if (stat.isDirectory()) {
          pending.push(name);
          continue;
        }
        if (!stat.isFile()) {
          failOrSkipUnsafe(
            name,
            'non_regular_file',
            new Error(`remote_cas_unsafe_artifact:${name}:non_regular_file (special files such as FIFOs or sockets cannot be synced; remove or move outside the workspace)`),
          );
          continue;
        }
        if (stat.nlink !== 1) {
          failOrSkipUnsafe(
            name,
            `hardlink(nlink=${stat.nlink})`,
            new Error(`remote_cas_unsafe_artifact:${name}:hardlink (nlink=${stat.nlink}; replace hardlink with an independent regular file or move to an ignored build directory)`),
          );
          continue;
        }
        let realTarget: string;
        try {
          realTarget = await fsp.realpath(target);
        } catch (err) {
          failOrSkipUnsafe(name, `realpath_failed:${(err as NodeJS.ErrnoException).code ?? 'error'}`, err);
          continue;
        }
        if (realTarget !== path.join(canonicalRoot, name)) {
          failOrSkipUnsafe(
            name,
            'realpath_escape',
            new Error(`remote_cas_unsafe_artifact:${name}:realpath_escape (resolved path escapes workspace root)`),
          );
          continue;
        }
        await visitFile(name, target, stat);
        lastYieldMs = await maybeYieldEventLoop(lastYieldMs);
      }
    } finally {
      await handle.close().catch(() => {});
    }
  }
  return { skipped, symlinks };
}

async function snapshotWorkspaceAsync(
  root: string,
  canonicalRoot: string,
  visit?: (name: string, state: GitWorkspaceFileState, data: Buffer) => Promise<void> | void,
  opts?: {
    readonly rejectUnsafeSymlinks?: boolean;
    readonly explicitOutputPaths?: readonly string[];
    readonly signal?: AbortSignal;
  },
): Promise<Snapshot> {
  const files = new Map<string, GitWorkspaceFileState>();
  let remaining = MAX_SNAPSHOT_BYTES;
  const unreadableSkipped: string[] = [];
  const { skipped, symlinks } = await walkWorkspaceFilesAsync(root, canonicalRoot, async (name, target, stat) => {
    if (stat.size > MAX_OUTPUT) throw new SnapshotTooLargeError('file', name, stat.size, MAX_OUTPUT);
    if (stat.size > remaining) {
      throw new SnapshotTooLargeError('snapshot', name, stat.size, MAX_SNAPSHOT_BYTES, MAX_SNAPSHOT_BYTES - remaining);
    }
    let data: Buffer;
    let mode: number;
    try {
      ({ data, mode } = await readVerifiedRegularFileAsync(target, stat, name, opts?.signal));
    } catch (err) {
      if (extractPermissionDeniedCode(err)) {
        unreadableSkipped.push(name);
        return;
      }
      throw err;
    }
    remaining -= data.length;
    const state: GitWorkspaceFileState = {
      sha256: await computeSha256Async(data),
      ...(process.platform !== 'win32' ? { executable: (mode & 0o111) !== 0 } : {}),
    };
    files.set(name, state);
    if (visit) await visit(name, state, data);
  }, opts);
  for (const name of unreadableSkipped) skipped.add(name);
  return { canonicalRoot, files, skipped, symlinks };
}

export async function uploadWorkspaceChanges(
  root: string,
  before: Snapshot,
  store: LocalCasBlobStore,
  signal: AbortSignal,
  deferUpload = false,
  opts?: UploadWorkspaceChangesOptions,
): Promise<GitWorkspaceArtifact[]> {
  const artifacts: GitWorkspaceArtifact[] = [];
  const uploads = new Set<string>();
  let remaining = MAX_OUTPUT;
  const after = await snapshotWorkspaceAsync(root, before.canonicalRoot, async (name, state, data) => {
    signal.throwIfAborted();
    const { sha256 } = state;
    const base = before.files.get(name);
    if (base?.sha256 === sha256 && base.executable === state.executable) return;
    if (data.length > remaining) {
      throw new SnapshotTooLargeError('changes', name, data.length, MAX_OUTPUT, MAX_OUTPUT - remaining, artifacts);
    }
    remaining -= data.length;
    if (!uploads.has(sha256)) {
      await putBlobAsync(store, data);
      uploads.add(sha256);
    }
    artifacts.push({
      path: name, ...state, sizeBytes: data.length,
      ...(base ? { action: 'modified', baseSha256: base.sha256 } : { action: 'added' }),
    });
  }, {
    signal,
    ...(opts?.rejectUnsafeSymlinks ? { rejectUnsafeSymlinks: true } : {}),
    ...(opts?.explicitOutputPaths ? { explicitOutputPaths: opts.explicitOutputPaths } : {}),
  });
  if (opts?.onSymlink) {
    for (const info of after.symlinks.values()) opts.onSymlink(info);
  }
  for (const [name, { sha256: baseSha256 }] of before.files) {
    if (after.files.has(name)) continue;
    let prefix = name;
    while (!after.skipped.has(prefix) && prefix.includes('/')) prefix = path.posix.dirname(prefix);
    if (!after.skipped.has(prefix)) artifacts.push({ path: name, action: 'deleted', baseSha256, sha256: null, sizeBytes: 0 });
  }
  await syncArtifactBlobsToRemote(store, uploads, artifacts, signal, deferUpload);
  signal.throwIfAborted();
  return artifacts.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

export function deliverablesUnchanged(dir: string, bases: DeliverableBases): boolean {
  try {
    if (!bases.size) return fs.readdirSync(dir).length === 0;
    let matched = 0;
    const { skipped } = walkWorkspaceFiles(dir, fs.realpathSync.native(dir), (name, target, stat) => {
      const base = bases.get(name);
      if (base && base.sizeBytes === stat.size &&
          streamVerifiedRegularFileSync(target, stat, DELIVERABLE_CHUNK_BYTES, name).sha256 === base.sha256) matched++;
      else throw new Error(`remote_cas_artifact_changed:file_changed:${sanitizeOutboundText(name)}`);
    });
    return !skipped.size && matched === bases.size;
  } catch {
    return false;
  }
}

export interface CollectedDeliverables {
  deliverables: DeliverableArtifact[];
  deletedDeliverables?: { path: string; baseSha256: string }[];
  overflow?: { message: string; omitted: { path: string; sizeBytes: number }[] };
  warning?: string;
}

function missingDeliverable(dir: string, name: string): boolean {
  let target = dir;
  for (const part of name.split('/')) {
    target = path.join(target, part);
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return true;
    if (!stat.isDirectory()) return false;
  }
  return false;
}

export async function collectDeliverables(
  dir: string,
  store: LocalCasBlobStore,
  signal: AbortSignal,
  deferUpload = false,
  bases: DeliverableBases = new Map(),
  opts?: CollectDeliverablesOptions,
): Promise<CollectedDeliverables> {
  const maxFileBytes = Math.max(1, Math.trunc(opts?.maxFileBytes ?? DELIVERABLE_MAX_FILE_BYTES));
  const maxTotalBytes = Math.max(1, Math.trunc(opts?.maxTotalBytes ?? DELIVERABLE_MAX_TOTAL_BYTES));
  const singleBlobMaxBytes = Math.min(
    DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES,
    Math.max(1, Math.trunc(opts?.singleBlobMaxBytes ?? DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES)),
  );
  const chunkBytes = Math.min(
    DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES,
    Math.max(1, Math.trunc(opts?.chunkBytes ?? DELIVERABLE_CHUNK_BYTES)),
  );
  const files: { name: string; target: string; stat: fs.Stats }[] = [];
  const omitted: { path: string; sizeBytes: number }[] = [];
  const skipReasons: string[] = [];
  const missing = new Map(bases);
  const rootExists = !!fs.lstatSync(dir, { throwIfNoEntry: false });
  if (rootExists) {
    const canonicalDir = fs.realpathSync.native(dir);
    walkWorkspaceFiles(
      dir,
      canonicalDir,
      (name, target, stat) => {
        missing.delete(name);
        const skipKind = classifySkippedDeliverablePath(name, target, canonicalDir, bases.has(name));
        if (skipKind) {
          omitted.push({ path: sanitizeOutboundText(name), sizeBytes: stat.size });
          skipReasons.push(`${skipKind}:${sanitizeOutboundText(name, 120)}`);
          return;
        }
        files.push({ name, target, stat });
      },
      opts?.resilient
        ? {
            onUnsafeEntry: (name, reason) => {
              missing.delete(name);
              omitted.push({ path: sanitizeOutboundText(name), sizeBytes: 0 });
              skipReasons.push(`${reason}:${sanitizeOutboundText(name, 120)}`);
            },
          }
        : undefined,
    );
  }
  const deletedDeliverables = Array.from(missing, ([relPath, base]) => ({ path: relPath, baseSha256: base.sha256 }))
    .filter(entry => !rootExists || missingDeliverable(dir, entry.path));
  files.sort((a, b) => a.stat.size - b.stat.size || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const deliverables: DeliverableArtifact[] = [];
  const uploads = new Set<string>();
  let remaining = maxTotalBytes;
  let total = 0;
  let sizeOrCountOverflow = false;
  for (const { name, target, stat } of files) {
    signal.throwIfAborted();
    const base = bases.get(name);
    const needsChunking = stat.size > singleBlobMaxBytes;
    let data: Buffer | undefined;
    let sha256: string | undefined;
    try {
      if (base && stat.size === base.sizeBytes) {
        if (needsChunking) {
          if (streamVerifiedRegularFileSync(target, stat, chunkBytes, name).sha256 === base.sha256) continue;
        } else {
          data = readVerifiedRegularFileSync(target, stat, name).data;
          sha256 = computeSha256(data);
          if (base.sha256 === sha256) continue;
        }
      }
      total += stat.size;
      const estimatedChunks = needsChunking ? Math.ceil(stat.size / chunkBytes) : 0;
      if (deliverables.length >= MAX_FILES || stat.size > maxFileBytes ||
          stat.size > remaining || (needsChunking && estimatedChunks > DELIVERABLE_MAX_CHUNKS)) {
        sizeOrCountOverflow = true;
        omitted.push({ path: sanitizeOutboundText(name), sizeBytes: stat.size });
        continue;
      }
      if (needsChunking) {
        const chunks: string[] = [];
        const staged = streamVerifiedRegularFileSync(target, stat, chunkBytes, name, (chunk) => {
          const chunkSha = store.putSync(chunk).sha256;
          chunks.push(chunkSha);
          uploads.add(chunkSha);
        });
        remaining -= staged.sizeBytes;
        deliverables.push({
          path: name, sha256: staged.sha256, sizeBytes: staged.sizeBytes, chunks,
          ...(base ? { baseSha256: base.sha256 } : {}),
        });
      } else {
        if (!data || !sha256) {
          data = readVerifiedRegularFileSync(target, stat, name).data;
          sha256 = computeSha256(data);
        }
        remaining -= data.length;
        if (!uploads.has(sha256)) {
          store.putSync(data);
          uploads.add(sha256);
        }
        deliverables.push({ path: name, sha256, sizeBytes: data.length, ...(base ? { baseSha256: base.sha256 } : {}) });
      }
    } catch (readErr) {
      if (!opts?.resilient || signal.aborted) throw readErr;
      omitted.push({ path: sanitizeOutboundText(name), sizeBytes: stat.size });
      skipReasons.push(sanitizeOutboundText(readErr instanceof Error ? readErr.message : String(readErr), 180));
    }
  }
  const uploadWarnings: string[] = [];
  if (!deferUpload && uploads.size > 0) {
    signal.throwIfAborted();
    const uploaded = new Set<string>();
    const uploadOmissions: { path: string; sizeBytes: number }[] = [];
    const omittedRawPaths = new Set<string>();
    const maxAttempts = opts?.resilient ? 3 : 1;
    for (const deliverable of deliverables) {
      const digests = deliverable.chunks?.length ? deliverable.chunks : [deliverable.sha256];
      const pending = digests.filter((sha) => !uploaded.has(sha));
      if (!pending.length) continue;
      let lastErr: unknown;
      let synced = false;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        signal.throwIfAborted();
        try {
          if (!await store.syncManyToRemote(pending, { signal })) throw new Error('remote_sync_unavailable');
          for (const sha of pending) uploaded.add(sha);
          synced = true;
          break;
        } catch (cause) {
          if (signal.aborted) throw cause;
          lastErr = cause;
          if (attempt + 1 < maxAttempts && isRetryableCasPushError(cause, signal)) {
            const retryAfter = (cause as { retryAfterMs?: unknown } | null)?.retryAfterMs;
            const backoffMs = typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0
              ? Math.min(2_000, Math.trunc(retryAfter))
              : 250 * 2 ** attempt;
            await sleepWithAbort(backoffMs, signal);
            continue;
          }
          break;
        }
      }
      if (!synced) {
        const status = (lastErr as { status?: unknown } | null)?.status;
        const code = (lastErr as { code?: unknown } | null)?.code;
        const failedSha = (lastErr as { sha256?: string } | null)?.sha256 ?? pending[0]!;
        const formattedErr = formatRemoteCasUploadError('deliverable', failedSha, lastErr, deliverable.path);
        const perFileRejection = status === 400 || status === 413 || status === 415 || status === 422 || code === 'ERR_BUFFER_TOO_LARGE';
        if (!opts?.resilient && !perFileRejection) throw new Error(formattedErr, { cause: lastErr });
        uploadOmissions.push({ path: sanitizeOutboundText(deliverable.path), sizeBytes: deliverable.sizeBytes });
        omittedRawPaths.add(deliverable.path);
        uploadWarnings.push(formattedErr);
      }
    }
    if (omittedRawPaths.size > 0) {
      for (let i = deliverables.length - 1; i >= 0; i -= 1) {
        if (omittedRawPaths.has(deliverables[i]!.path)) deliverables.splice(i, 1);
      }
      omitted.push(...uploadOmissions);
    }
  }
  signal.throwIfAborted();
  deliverables.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const safeDeletedDeliverables = omitted.length ? [] : deletedDeliverables;
  const result: CollectedDeliverables = {
    deliverables,
    ...(safeDeletedDeliverables.length ? { deletedDeliverables: safeDeletedDeliverables } : {}),
  };
  if (!omitted.length) return result;

  const examples = omitted.slice(-3).reverse().map(file => describeArtifact(file.path, file.sizeBytes));
  const detailSuffixParts: string[] = [];
  if (uploadWarnings.length > 0) detailSuffixParts.push(uploadWarnings.slice(0, 2).join('; '));
  if (skipReasons.length > 0) detailSuffixParts.push(`skipped(${skipReasons.slice(0, 3).join(', ')})`);
  const detailSuffix = detailSuffixParts.length > 0 ? `: ${detailSuffixParts.join('; ')}` : '';
  const reason = uploadWarnings.length > 0
    ? 'deliverable upload failed'
    : !sizeOrCountOverflow && skipReasons.length > 0
      ? 'skipped disallowed/scratch deliverables'
      : deliverables.length >= MAX_FILES
        ? `deliverables ${deliverables.length + omitted.length} > ${MAX_FILES} files`
        : total > maxTotalBytes
          ? `deliverables ${total} > ${maxTotalBytes} bytes`
          : `deliverables file exceeds ${maxFileBytes} bytes`;
  return { ...result, overflow: { message: `${reason}, omitted ${omitted.length}: ${examples.join(', ')}${detailSuffix}`, omitted } };
}

export async function fetchMissingCasBlobsAsync(
  shas: Iterable<string>,
  blobBuffers: ReadonlyMap<string, Buffer>,
  blobStore: LocalCasBlobStore,
  signal: AbortSignal,
): Promise<Map<string, { data: Buffer } | null> | undefined> {
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const sha of shas) {
    if (!blobBuffers.has(sha) && !seen.has(sha)) {
      seen.add(sha);
      missing.push(sha);
    }
  }
  return missing.length > 0 && !signal.aborted
    ? await blobStore.getMany(missing, { signal })
    : undefined;
}

type SafeWorkspaceReadResult =
  | { readonly kind: 'file'; readonly state: GitWorkspaceFileState; readonly data: Buffer }
  | { readonly kind: 'missing' }
  | { readonly kind: 'uncollectable'; readonly reason: string }
  | { readonly kind: 'too_large'; readonly scope: 'file' | 'changes'; readonly sizeBytes: number };

function assertSafeTargetInsideWorkspace(relPath: string, canonicalRoot: string): string {
  const safeRel = assertSafeGitRelPath(relPath);
  const resolved = path.resolve(canonicalRoot, safeRel);
  if (!isPathWithinOrEqual(resolved, canonicalRoot) || resolved === canonicalRoot) {
    throw new Error(`remote_cas_git_sync_unsafe_path: escapes workspace "${relPath}"`);
  }
  return resolved;
}

function clearNonSymlinkObstaclesSync(targetAbs: string, canonicalRoot: string, removeExistingFile = false): void {
  assertNotSymlinkChainSync(targetAbs, canonicalRoot);
  const parts = path.relative(canonicalRoot, targetAbs).split(path.sep).filter(Boolean);
  let cursor = canonicalRoot;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cursor = path.join(cursor, parts[i]!);
    try {
      if (!fs.lstatSync(cursor).isDirectory()) {
        fs.unlinkSync(cursor);
        return;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
  }
  try {
    const st = fs.lstatSync(targetAbs);
    if (st.isDirectory()) {
      try {
        fs.rmSync(targetAbs, { recursive: true, force: true });
      } catch (rmErr) {
        const code = (rmErr as NodeJS.ErrnoException).code;
        if (code === 'EACCES' || code === 'EPERM') {
          normalizeExtractedTreePermissionsSync(targetAbs);
          fs.rmSync(targetAbs, { recursive: true, force: true });
        } else {
          throw rmErr;
        }
      }
    } else if (removeExistingFile) {
      fs.unlinkSync(targetAbs);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

function parseCachedPatchDiffZ(buf: Buffer): { deletedPaths: string[]; checkoutPaths: string[] } {
  const deletedPaths: string[] = [];
  const checkoutPaths: string[] = [];
  if (!buf.byteLength) return { deletedPaths, checkoutPaths };
  const tokens = buf.toString('utf8').split('\0');
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i];
    const relPath = tokens[i + 1];
    if (!status || !relPath) continue;
    (status[0] === 'D' ? deletedPaths : checkoutPaths).push(relPath);
  }
  return { deletedPaths, checkoutPaths };
}

function assertSafeGitDirSync(workspaceDir: string): string {
  const canonicalRoot = fs.realpathSync.native(workspaceDir);
  const rootSt = fs.lstatSync(workspaceDir);
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw new Error('remote_cas_workdir_error: workspaceDir must be a non-symlink directory');
  }
  try {
    if (fs.lstatSync(path.join(canonicalRoot, '.git')).isSymbolicLink()) {
      throw new Error('remote_cas_symlink_denied: refusing symlink .git');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return canonicalRoot;
}

async function assertNotSymlinkChainAsync(
  targetAbs: string,
  canonicalRoot: string,
  replacements?: ReadonlySet<string>,
): Promise<'blocked' | undefined> {
  const resolvedRoot = path.resolve(canonicalRoot);
  const parts = path.relative(resolvedRoot, targetAbs).split(path.sep).filter(Boolean);
  let cursor = resolvedRoot;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    try {
      const st = await fsp.lstat(cursor);
      // A validated file written earlier in path order replaces this entire subtree.
      if (cursor !== targetAbs && st.isFile() && st.nlink === 1 && replacements?.has(cursor)) return 'blocked';
      if (st.isSymbolicLink()) {
        throw new Error(`remote_cas_symlink_denied: refusing symlink at "${part}"`);
      }
      if (cursor !== targetAbs && !st.isDirectory()) return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
  }
}

async function readWorkspaceFileSafelyAsync(
  canonicalRoot: string,
  relPath: string,
  maxFileBytes: number,
  maxRemainingBytes = maxFileBytes,
  replacements?: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<SafeWorkspaceReadResult> {
  const targetAbs = assertSafeTargetInsideWorkspace(relPath, canonicalRoot);
  try {
    if ((await assertNotSymlinkChainAsync(targetAbs, canonicalRoot, replacements)) === 'blocked') {
      return { kind: 'missing' };
    }
  } catch {
    return { kind: 'uncollectable', reason: 'symlink_in_path' };
  }
  let st: fs.Stats;
  try {
    st = await fsp.lstat(targetAbs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'uncollectable', reason: `stat_failed:${(err as NodeJS.ErrnoException).code ?? 'error'}` };
  }
  if (st.isSymbolicLink()) return { kind: 'uncollectable', reason: 'symlink' };
  if (st.isDirectory()) return { kind: 'uncollectable', reason: 'directory' };
  if (!st.isFile()) return { kind: 'uncollectable', reason: 'non_regular_file' };
  if (st.nlink !== 1) return { kind: 'uncollectable', reason: 'hardlink' };
  try {
    if ((await fsp.realpath(targetAbs)) !== targetAbs) return { kind: 'uncollectable', reason: 'realpath_mismatch' };
  } catch (err) {
    return { kind: 'uncollectable', reason: `realpath_failed:${(err as NodeJS.ErrnoException).code ?? 'error'}` };
  }
  if (st.size > maxFileBytes) return { kind: 'too_large', scope: 'file', sizeBytes: st.size };
  if (st.size > maxRemainingBytes) return { kind: 'too_large', scope: 'changes', sizeBytes: st.size };
  const { data, mode } = await readVerifiedRegularFileAsync(targetAbs, st, relPath, signal);
  if (data.byteLength > maxFileBytes) return { kind: 'too_large', scope: 'file', sizeBytes: data.byteLength };
  if (data.byteLength > maxRemainingBytes) return { kind: 'too_large', scope: 'changes', sizeBytes: data.byteLength };
  const state: GitWorkspaceFileState = {
    sha256: await computeSha256Async(data),
    ...(process.platform !== 'win32' ? { executable: (mode & 0o111) !== 0 } : {}),
  };
  return { kind: 'file', state, data };
}

async function resolveBlobBufferAsync(
  sha256: string,
  blobBuffers: ReadonlyMap<string, Buffer>,
  blobStore: LocalCasBlobStore,
  signal?: AbortSignal,
): Promise<Buffer> {
  const cached = blobBuffers.get(sha256);
  if (cached) return cached;
  const fetched = blobStore.getSync(sha256) ?? (await blobStore.get(sha256, signal ? { signal } : undefined));
  if (!fetched) throw new Error(`remote_cas_blob_missing:${sha256}`);
  return fetched.data;
}

async function hasCommitObject(workspaceDir: string, commitSha: string, signal?: AbortSignal): Promise<boolean> {
  if (!isValidGitCommitSha(commitSha)) return false;
  try {
    await execGitAsync(['cat-file', '-e', `${commitSha}^{commit}`], { cwd: workspaceDir, signal });
    return true;
  } catch {
    return false;
  }
}

async function isGitRepoHealthy(canonicalRoot: string, signal: AbortSignal, checkoutEol: GitSyncManifest['checkoutEol']): Promise<boolean> {
  try {
    if (!(await fsp.lstat(path.join(canonicalRoot, '.git', 'HEAD'))).isFile()) return false;
    if ((await execGitAsync(['rev-parse', '--is-inside-work-tree'], { cwd: canonicalRoot, signal })).trim() !== 'true') return false;
    await execGitBufferAsync(['status', '--porcelain=v1', '-z'], { cwd: canonicalRoot, signal, checkoutEol });
    return true;
  } catch {
    return false;
  }
}

async function resetCorruptGitDirAndInit(canonicalRoot: string, signal?: AbortSignal): Promise<void> {
  await fsp.rm(path.join(canonicalRoot, '.git'), { recursive: true, force: true });
  await execGitAsync(['init'], { cwd: canonicalRoot, signal });
}

const GIT_POOL_REPO_KEY_RE = /^[0-9a-f]{16,64}$/;
const gitPoolLocks = new Map<string, Promise<void>>();

async function withGitPoolLock<T>(
  poolLockKey: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = gitPoolLocks.get(poolLockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  gitPoolLocks.set(poolLockKey, tail);
  try {
    await raceWithSignal(prev, signal);
    signal?.throwIfAborted();
    return await fn();
  } finally {
    release();
    if (gitPoolLocks.get(poolLockKey) === tail) {
      gitPoolLocks.delete(poolLockKey);
    }
  }
}

async function readShallowBoundaryFile(shallowPath: string): Promise<string[]> {
  const commits = new Set<string>();
  try {
    for (const line of (await fsp.readFile(shallowPath, 'utf8')).split(/\r?\n/)) {
      const trimmed = line.trim().toLowerCase();
      if (isValidGitCommitSha(trimmed)) commits.add(trimmed);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return [...commits].sort();
}

async function mergeShallowBoundaries(shallowPath: string, commits: readonly string[]): Promise<void> {
  if (commits.length === 0) return;
  const existing = new Set<string>(await readShallowBoundaryFile(shallowPath));
  let changed = false;
  for (const commitSha of commits) {
    const normalized = commitSha.trim().toLowerCase();
    if (isValidGitCommitSha(normalized) && !existing.has(normalized)) {
      existing.add(normalized);
      changed = true;
    }
  }
  if (changed) {
    await fsp.writeFile(shallowPath, `${[...existing].sort().join('\n')}\n`, { mode: 0o600 });
  }
}

async function ensureShallowBoundary(canonicalRoot: string, commitSha: string): Promise<void> {
  await mergeShallowBoundaries(path.join(canonicalRoot, '.git', 'shallow'), [commitSha]);
}

async function isBareGitPoolHealthy(poolDir: string, signal?: AbortSignal): Promise<boolean> {
  try {
    if (!(await fsp.lstat(path.join(poolDir, 'HEAD'))).isFile()) return false;
    if (!(await fsp.lstat(path.join(poolDir, 'objects'))).isDirectory()) return false;
    const isBare = (await execGitAsync(['rev-parse', '--is-bare-repository'], { cwd: poolDir, signal })).trim();
    return isBare === 'true';
  } catch {
    return false;
  }
}

async function resetBareGitPoolAndInit(poolDir: string, signal?: AbortSignal): Promise<void> {
  await fsp.rm(poolDir, { recursive: true, force: true });
  await fsp.mkdir(poolDir, { recursive: true, mode: 0o700 });
  await execGitAsync(['init', '--bare'], { cwd: poolDir, signal });
}

async function attachGitAlternates(canonicalRoot: string, poolObjectsDir: string): Promise<void> {
  const infoDir = path.join(canonicalRoot, '.git', 'objects', 'info');
  await fsp.mkdir(infoDir, { recursive: true, mode: 0o700 });
  const alternatesPath = path.join(infoDir, 'alternates');
  const normalizedTarget = process.platform === 'win32'
    ? poolObjectsDir.replaceAll('\\', '/')
    : poolObjectsDir;
  const lines = new Set<string>();
  try {
    for (const rawLine of (await fsp.readFile(alternatesPath, 'utf8')).split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (trimmed) lines.add(trimmed);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (!lines.has(normalizedTarget)) {
    lines.add(normalizedTarget);
    await fsp.writeFile(alternatesPath, `${[...lines].join('\n')}\n`, { mode: 0o600 });
  }
}

export async function hydrateGitSyncWorkspace(input: {
  readonly workspaceDir: string;
  readonly turnDir: string;
  readonly gitSync: GitSyncManifest;
  readonly blobBuffers: ReadonlyMap<string, Buffer>;
  readonly blobStore: LocalCasBlobStore;
  readonly signal: AbortSignal;
  readonly maxBundleBytes?: number;
  /** Optional node-level directory storing shared bare-repo object pools (`<poolRootDir>/<repoKey>.git`). */
  readonly poolRootDir?: string;
  /** Optional opaque repository key (overrides `gitSync.repoKey`). */
  readonly repoKey?: string;
}): Promise<void> {
  const { workspaceDir, turnDir, gitSync, blobBuffers, blobStore, signal } = input;
  const maxBundleBytes = input.maxBundleBytes ?? GIT_SYNC_MAX_BUNDLE_BYTES;
  const canonicalRoot = assertSafeGitDirSync(workspaceDir);
  const rawRepoKey = (input.repoKey ?? gitSync.repoKey ?? '').trim().toLowerCase();
  const effectiveRepoKey = GIT_POOL_REPO_KEY_RE.test(rawRepoKey) ? rawRepoKey : undefined;
  const rawPoolRootDir = input.poolRootDir?.trim();

  let poolDir: string | undefined;
  if (rawPoolRootDir && effectiveRepoKey) {
    await fsp.mkdir(rawPoolRootDir, { recursive: true, mode: 0o700 });
    const canonicalPoolRoot = await fsp.realpath(rawPoolRootDir);
    const candidatePoolDir = path.join(canonicalPoolRoot, `${effectiveRepoKey}.git`);
    if (!candidatePoolDir.includes('\n') && !candidatePoolDir.includes('\r')) {
      poolDir = candidatePoolDir;
    }
  }

  let hasGitDir = fs.existsSync(path.join(canonicalRoot, '.git'));
  let healthy = hasGitDir ? await isGitRepoHealthy(canonicalRoot, signal, gitSync.checkoutEol) : false;

  const opts = { cwd: canonicalRoot, signal, checkoutEol: gitSync.checkoutEol };
  const hasBundle = Boolean(gitSync.bundleSha256 || gitSync.bundleChunks?.length);
  const bundlePath = path.join(turnDir, 'sync.bundle');
  let bundleMaterialized = false;

  const materializeBundleIfNeeded = async (): Promise<void> => {
    if (!hasBundle || bundleMaterialized) return;
    if (gitSync.bundleBytes !== undefined && gitSync.bundleBytes > maxBundleBytes) {
      throw new Error(`remote_cas_git_sync_bundle_too_large:${gitSync.bundleBytes}`);
    }
    if (gitSync.bundleSha256) {
      const bundleBuf = await resolveBlobBufferAsync(gitSync.bundleSha256, blobBuffers, blobStore, signal);
      if (bundleBuf.byteLength > maxBundleBytes) {
        throw new Error(`remote_cas_git_sync_bundle_too_large:${bundleBuf.byteLength}`);
      }
      await fsp.writeFile(bundlePath, bundleBuf, { mode: 0o600 });
      bundleMaterialized = true;
    } else if (gitSync.bundleChunks?.length) {
      if (gitSync.bundleChunks.length > GIT_SYNC_MAX_BUNDLE_CHUNKS) {
        throw new Error(`remote_cas_git_sync_bundle_too_large:${gitSync.bundleBytes ?? gitSync.bundleChunks.length}`);
      }
      const fh = await fsp.open(bundlePath, 'w', 0o600);
      let totalBytes = 0;
      try {
        for (const chunkSha of gitSync.bundleChunks) {
          signal.throwIfAborted();
          const chunkBuf = await resolveBlobBufferAsync(chunkSha, blobBuffers, blobStore, signal);
          totalBytes += chunkBuf.byteLength;
          if (totalBytes > maxBundleBytes) throw new Error(`remote_cas_git_sync_bundle_too_large:${totalBytes}`);
          await writeAllToHandleAsync(fh, chunkBuf, {
            shortWriteError: 'git_sync_cmd_failed: short write while materializing git bundle',
          });
        }
      } finally {
        await fh.close().catch(() => {});
      }
      if (gitSync.bundleBytes !== undefined && totalBytes !== gitSync.bundleBytes) {
        throw new Error(`remote_cas_git_sync_bundle_size_mismatch:${totalBytes}:${gitSync.bundleBytes}`);
      }
      bundleMaterialized = true;
    }
  };

  try {
    let hydratedViaPool = false;
    if (poolDir) {
      const activePoolDir = poolDir;
      const poolResult = await withGitPoolLock(activePoolDir, signal, async (): Promise<{
        readonly usedPool: boolean;
        readonly poolObjectsDir?: string;
        readonly shallowCommits: readonly string[];
      }> => {
        const requiredBase = gitSync.parentCommit ?? gitSync.baseCommit;
        const poolExists = fs.existsSync(activePoolDir);
        let poolHealthy = poolExists ? await isBareGitPoolHealthy(activePoolDir, signal) : false;

        if (gitSync.incremental) {
          if (!poolHealthy || !(await hasCommitObject(activePoolDir, requiredBase, signal))) {
            return { usedPool: false, shallowCommits: [] };
          }
          if (!(await hasCommitObject(activePoolDir, gitSync.baseCommit, signal))) {
            await materializeBundleIfNeeded();
            if (!bundleMaterialized) {
              throw new Error(`remote_cas_git_sync_base_missing:${gitSync.baseCommit}`);
            }
            try {
              await execGitAsync(
                ['fetch', '--no-tags', bundlePath, `+HEAD:refs/leaf/heads/${gitSync.baseCommit}`],
                { cwd: activePoolDir, signal },
              );
            } catch (err) {
              if (signal.aborted) throw err;
              throw new Error(`remote_cas_git_sync_base_missing:${requiredBase}`);
            }
          }
        } else {
          if (!poolExists || !poolHealthy) {
            await resetBareGitPoolAndInit(activePoolDir, signal);
            poolHealthy = true;
          }
          if (!(await hasCommitObject(activePoolDir, gitSync.baseCommit, signal))) {
            await materializeBundleIfNeeded();
            if (!bundleMaterialized) {
              throw new Error(`remote_cas_git_sync_base_missing:${gitSync.baseCommit}`);
            }
            const fetchIntoPool = async (): Promise<void> => {
              if (gitSync.shallow) {
                await mergeShallowBoundaries(path.join(activePoolDir, 'shallow'), [gitSync.baseCommit]);
              }
              await execGitAsync(
                ['fetch', '--no-tags', bundlePath, `+HEAD:refs/leaf/heads/${gitSync.baseCommit}`],
                { cwd: activePoolDir, signal },
              );
            };
            try {
              await fetchIntoPool();
            } catch (err) {
              if (signal.aborted) throw err;
              await resetBareGitPoolAndInit(activePoolDir, signal);
              await fetchIntoPool();
            }
          }
        }

        if (!(await hasCommitObject(activePoolDir, gitSync.baseCommit, signal))) {
          throw new Error(`remote_cas_git_sync_base_missing:${gitSync.baseCommit}`);
        }
        const canonicalPoolObjectsDir = await fsp.realpath(path.join(activePoolDir, 'objects'));
        const shallowCommits = await readShallowBoundaryFile(path.join(activePoolDir, 'shallow'));
        return { usedPool: true, poolObjectsDir: canonicalPoolObjectsDir, shallowCommits };
      });

      if (poolResult.usedPool && poolResult.poolObjectsDir) {
        const alignFromPool = async (): Promise<void> => {
          if (!hasGitDir) {
            await execGitAsync(['init'], { cwd: canonicalRoot, signal });
            hasGitDir = true;
            healthy = true;
          } else if (!healthy) {
            await resetCorruptGitDirAndInit(canonicalRoot, signal);
            hasGitDir = true;
            healthy = true;
          }
          await attachGitAlternates(canonicalRoot, poolResult.poolObjectsDir!);
          await mergeShallowBoundaries(path.join(canonicalRoot, '.git', 'shallow'), poolResult.shallowCommits);
          if (!(await hasCommitObject(canonicalRoot, gitSync.baseCommit, signal))) {
            throw new Error(`remote_cas_git_sync_base_missing:${gitSync.baseCommit}`);
          }
          await execGitAsync(['checkout', '-f', gitSync.baseCommit], opts);
          await execGitAsync(['reset', '--hard', gitSync.baseCommit], opts);
        };
        try {
          await alignFromPool();
        } catch (err) {
          if (signal.aborted) throw err;
          await resetCorruptGitDirAndInit(canonicalRoot, signal);
          hasGitDir = true;
          healthy = true;
          await alignFromPool();
        }
        hydratedViaPool = true;
      }
    }

    if (!hydratedViaPool) {
      if (gitSync.incremental) {
        const requiredBase = gitSync.parentCommit ?? gitSync.baseCommit;
        if (!healthy || !(await hasCommitObject(canonicalRoot, requiredBase, signal))) {
          throw new Error(`remote_cas_git_sync_base_missing:${requiredBase}`);
        }
      } else if (!hasGitDir) {
        await execGitAsync(['init'], { cwd: canonicalRoot, signal });
      } else if (!healthy) {
        await resetCorruptGitDirAndInit(canonicalRoot, signal);
      }

      await materializeBundleIfNeeded();

      const fetchAndAlign = async (): Promise<void> => {
        if (bundleMaterialized) {
          if (gitSync.shallow && !gitSync.incremental) await ensureShallowBoundary(canonicalRoot, gitSync.baseCommit);
          await execGitAsync(['fetch', '--no-tags', bundlePath, 'HEAD'], { cwd: canonicalRoot, signal });
        }
        if (!(await hasCommitObject(canonicalRoot, gitSync.baseCommit, signal))) {
          throw new Error(`remote_cas_git_sync_base_missing:${gitSync.baseCommit}`);
        }
        await execGitAsync(['checkout', '-f', gitSync.baseCommit], opts);
        await execGitAsync(['reset', '--hard', gitSync.baseCommit], opts);
      };

      try {
        await fetchAndAlign();
      } catch (err) {
        if (signal.aborted) throw err;
        if (gitSync.incremental) {
          throw new Error(`remote_cas_git_sync_base_missing:${gitSync.parentCommit ?? gitSync.baseCommit}`);
        }
        if (!bundleMaterialized) throw err;
        await resetCorruptGitDirAndInit(canonicalRoot, signal);
        await fetchAndAlign();
      }
    }
  } finally {
    if (hasBundle) await fsp.rm(bundlePath, { force: true }).catch(() => {});
  }

  let appliedPatch = false;
  if (gitSync.patchSha256) {
    const patchBuf = await resolveBlobBufferAsync(gitSync.patchSha256, blobBuffers, blobStore, signal);
    if (patchBuf.byteLength > GIT_SYNC_MAX_PATCH_BYTES) {
      throw new Error(`remote_cas_git_sync_patch_too_large:${patchBuf.byteLength}`);
    }
    assertSafeGitPatch(patchBuf, canonicalRoot, { allowRelativeSymlinks: true });
    if (patchBuf.byteLength > 0) {
      const patchPath = path.join(turnDir, 'sync.patch');
      await fsp.writeFile(patchPath, patchBuf, { mode: 0o600 });
      try {
        await execGitAsync(['apply', '--cached', '--binary', '--whitespace=nowarn', patchPath], opts);
        appliedPatch = true;
      } finally {
        await fsp.rm(patchPath, { force: true }).catch(() => {});
      }
      const diffBuf = await execGitBufferAsync(
        ['diff', '--cached', '--no-ext-diff', '--no-renames', '--name-status', '-z', gitSync.baseCommit],
        { cwd: canonicalRoot, signal },
      );
      const { deletedPaths, checkoutPaths } = parseCachedPatchDiffZ(diffBuf);
      for (const relPath of deletedPaths) {
        signal.throwIfAborted();
        const targetAbs = assertSafeTargetInsideWorkspace(relPath, canonicalRoot);
        assertNotSymlinkChainSync(targetAbs, canonicalRoot);
        try {
          if (!fs.lstatSync(targetAbs).isDirectory()) fs.unlinkSync(targetAbs);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
        for (let dir = path.dirname(targetAbs); dir !== canonicalRoot && isPathWithinOrEqual(dir, canonicalRoot); dir = path.dirname(dir)) {
          try { fs.rmdirSync(dir); } catch { break; }
        }
      }
      if (checkoutPaths.length > 0) {
        const gitAttributesPaths: string[] = [];
        const otherCheckoutPaths: string[] = [];
        for (const relPath of checkoutPaths) {
          signal.throwIfAborted();
          clearNonSymlinkObstaclesSync(assertSafeTargetInsideWorkspace(relPath, canonicalRoot), canonicalRoot);
          (relPath === '.gitattributes' || relPath.endsWith('/.gitattributes') ? gitAttributesPaths : otherCheckoutPaths).push(relPath);
        }
        for (const group of [gitAttributesPaths, otherCheckoutPaths]) {
          if (group.length > 0) {
            await execGitAsync(['checkout-index', '-f', '-z', '--stdin'], { ...opts, input: `${group.join('\0')}\0` });
          }
        }
      }
    }
  }

  const resolvedUntracked: Array<{ file: NonNullable<GitSyncManifest['untrackedFiles']>[number]; targetAbs: string; data: Buffer }> = [];
  if (gitSync.untrackedFiles?.length) {
    if (gitSync.untrackedFiles.length > GIT_SYNC_MAX_UNTRACKED_FILES) {
      throw new Error(`remote_cas_too_many_files:${gitSync.untrackedFiles.length}`);
    }
    const validatedUntracked: Array<{ file: NonNullable<GitSyncManifest['untrackedFiles']>[number]; targetAbs: string }> = [];
    for (const file of gitSync.untrackedFiles) {
      signal.throwIfAborted();
      const targetAbs = assertSafeTargetInsideWorkspace(file.path, canonicalRoot);
      assertNotSymlinkChainSync(targetAbs, canonicalRoot);
      validatedUntracked.push({ file, targetAbs });
    }
    const fetchedUntracked = await fetchMissingCasBlobsAsync(
      validatedUntracked.map(({ file }) => file.sha256), blobBuffers, blobStore, signal,
    );
    let totalUntrackedBytes = 0;
    for (const { file, targetAbs } of validatedUntracked) {
      signal.throwIfAborted();
      const data = blobBuffers.get(file.sha256) ?? fetchedUntracked?.get(file.sha256)?.data;
      if (!data) throw new Error(`remote_cas_blob_missing:${file.sha256}`);
      totalUntrackedBytes += data.byteLength;
      if (totalUntrackedBytes > GIT_SYNC_MAX_UNTRACKED_BYTES) {
        throw new Error(`remote_cas_input_too_large:${totalUntrackedBytes}`);
      }
      resolvedUntracked.push({ file, targetAbs, data });
    }
  }

  const writeUntrackedEntry = (entry: { file: NonNullable<GitSyncManifest['untrackedFiles']>[number]; targetAbs: string; data: Buffer }) => {
    clearNonSymlinkObstaclesSync(entry.targetAbs, canonicalRoot, true);
    fs.mkdirSync(path.dirname(entry.targetAbs), { recursive: true, mode: 0o700 });
    assertNotSymlinkChainSync(entry.targetAbs, canonicalRoot);
    fs.writeFileSync(entry.targetAbs, entry.data, { mode: 0o600 });
    if (process.platform !== 'win32' && entry.file.executable !== undefined) {
      fs.chmodSync(entry.targetAbs, entry.file.executable ? 0o755 : 0o600);
    }
  };

  const isGitIgnorePath = (relPath: string): boolean => relPath === '.gitignore' || relPath.endsWith('/.gitignore');
  const untrackedGitIgnorePaths: string[] = [];
  for (const entry of resolvedUntracked) {
    if (isGitIgnorePath(entry.file.path)) {
      writeUntrackedEntry(entry);
      untrackedGitIgnorePaths.push(entry.file.path);
    }
  }

  await execGitAsync(['clean', '-fd', ...untrackedGitIgnorePaths.flatMap((relPath) => ['-e', `/${relPath}`])], { cwd: canonicalRoot, signal });
  if (appliedPatch) await execGitAsync(['reset', '--quiet', gitSync.baseCommit], opts);
  for (const entry of resolvedUntracked) {
    if (!isGitIgnorePath(entry.file.path)) writeUntrackedEntry(entry);
  }
}

function assertSupportedGitModes(relPath: string, modes: string[], workspaceDir?: string): void {
  for (const mode of modes) {
    if (mode === '160000') {
      throw new Error(`remote_cas_unsafe_artifact:${relPath}:gitlink (Git mode ${mode} cannot be written back, entire workspace batch rejected)`);
    }
    if (mode === '120000' && workspaceDir) {
      const info = classifyWorkspaceSymlink(path.join(workspaceDir, relPath), relPath, workspaceDir);
      if (!info.safe) throw new Error(`remote_cas_unsafe_artifact:${relPath}:symlink (${info.reason})`);
    }
  }
}

async function dirtyGitPaths(
  phase: 'before' | 'after',
  cwd: string,
  signal: AbortSignal,
  checkoutEol?: GitSyncManifest['checkoutEol'],
  explicitOutputPaths?: readonly string[],
): Promise<{ tracked: Set<string>; untracked: Set<string> }> {
  const status = await execGitBufferAsync(
    ['status', '--porcelain=v2', '-z', '-uall', '--no-renames', '--ignore-submodules=none'],
    { cwd, signal, checkoutEol },
  );
  const tracked = new Set<string>();
  const untracked = new Set<string>();
  for (const record of status.toString('utf8').split('\0')) {
    if (!record) continue;
    if (record.startsWith('? ')) {
      const relPath = record.slice(2);
      if (!isExcludedBuildArtifactPath(relPath, explicitOutputPaths)) untracked.add(relPath);
      continue;
    }
    const fields = record.split(' ');
    const unmerged = fields[0] === 'u';
    const relPath = fields.slice(unmerged ? 10 : 8).join(' ');
    if ((!unmerged && fields[0] !== '1') || !relPath) throw new Error('remote_cas_git_sync_invalid_status');
    if (phase === 'after') assertSupportedGitModes(relPath, fields.slice(3, unmerged ? 7 : 6), cwd);
    tracked.add(relPath);
  }
  return { tracked, untracked };
}

async function readVerifiedHeadCommitAsync(cwd: string, signal: AbortSignal): Promise<string> {
  const head = (await execGitAsync(['rev-parse', '--verify', 'HEAD'], { cwd, signal })).trim().toLowerCase();
  if (!isValidGitCommitSha(head)) throw new Error('remote_cas_git_sync_invalid_head');
  return head;
}

export async function captureGitWorkspaceBefore(
  workspaceDir: string,
  signal: AbortSignal,
  checkoutEol?: GitSyncManifest['checkoutEol'],
  explicitOutputPaths?: readonly string[],
): Promise<GitWorkspaceBeforeState> {
  const canonicalRoot = assertSafeGitDirSync(workspaceDir);
  const beforeHead = await readVerifiedHeadCommitAsync(canonicalRoot, signal);
  const { tracked, untracked } = await dirtyGitPaths('before', canonicalRoot, signal, checkoutEol, explicitOutputPaths);
  const dirtyStates = new Map<string, GitWorkspaceFileState | null>();
  let lastYieldMs = performance.now();
  for (const relPath of tracked) {
    signal.throwIfAborted();
    try { assertSafeGitRelPath(relPath); } catch { continue; }
    const readRes = await readWorkspaceFileSafelyAsync(canonicalRoot, relPath, MAX_OUTPUT, MAX_OUTPUT, undefined, signal);
    if (readRes.kind === 'file') dirtyStates.set(relPath, readRes.state);
    else if (readRes.kind === 'missing') dirtyStates.set(relPath, null);
    else if (readRes.kind === 'too_large') throw new SnapshotTooLargeError('file', relPath, readRes.sizeBytes, MAX_OUTPUT);
    else if (readRes.kind === 'uncollectable' && readRes.reason === 'symlink') {
      const info = classifyWorkspaceSymlink(path.join(canonicalRoot, relPath), relPath, canonicalRoot);
      if (!info.safe) throw new Error(`remote_cas_unsafe_artifact:${relPath}:symlink (${info.reason})`);
    } else if (readRes.reason !== 'directory') throw new Error(`remote_cas_unsafe_artifact:${relPath}:${readRes.reason}`);
    lastYieldMs = await maybeYieldEventLoop(lastYieldMs);
  }
  for (const relPath of untracked) {
    if (tracked.has(relPath)) continue;
    signal.throwIfAborted();
    try { assertSafeGitRelPath(relPath); } catch { continue; }
    const readRes = await readWorkspaceFileSafelyAsync(canonicalRoot, relPath, MAX_OUTPUT, MAX_OUTPUT, undefined, signal);
    if (readRes.kind === 'file') dirtyStates.set(relPath, readRes.state);
    else if (readRes.kind === 'missing') dirtyStates.set(relPath, null);
    else if (readRes.kind === 'uncollectable' && readRes.reason === 'symlink') {
      const info = classifyWorkspaceSymlink(path.join(canonicalRoot, relPath), relPath, canonicalRoot);
      if (!info.safe) throw new Error(`remote_cas_unsafe_artifact:${relPath}:symlink (${info.reason})`);
    }
    // Pre-existing untracked symlinks or oversized generated files must not block starting a new turn.
    lastYieldMs = await maybeYieldEventLoop(lastYieldMs);
  }
  return { canonicalRoot, beforeHead, dirtyStates, checkoutEol };
}

export async function gitWorkspaceMatchesBefore(
  workspaceDir: string,
  before: GitWorkspaceBeforeState,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const current = await captureGitWorkspaceBefore(workspaceDir, signal, before.checkoutEol);
    if (current.beforeHead !== before.beforeHead || current.dirtyStates.size !== before.dirtyStates.size) return false;
    for (const [k, v] of before.dirtyStates) {
      const cv = current.dirtyStates.get(k);
      if (v === null && cv === null) continue;
      if (!v || !cv || v.sha256 !== cv.sha256 || v.executable !== cv.executable) return false;
    }
    return true;
  } catch {
    return false;
  }
}

type BaseBlob = { path: string; sha: string; mode: string };

async function readFilteredBases(
  blobs: BaseBlob[],
  states: Map<string, GitWorkspaceFileState>,
  opts: { cwd: string; signal: AbortSignal; checkoutEol?: GitSyncManifest['checkoutEol'] },
): Promise<void> {
  if (!blobs.length) return;
  const marker = randomUUID();
  const input = blobs.map(b => `${b.sha} ${/^[ \t]/.test(b.path) ? './' : ''}${b.path}\n`).join('');
  let output: Buffer;
  try {
    output = await execGitBufferAsync(['cat-file', '--filters', `--batch=${marker}%(objectname) %(objecttype)`], {
      ...opts, input, maxBuffer: MAX_OUTPUT + 1024 * 1024,
    });
  } catch (err) {
    if (blobs.length === 1 || (err as NodeJS.ErrnoException).code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw err;
    const mid = Math.floor(blobs.length / 2);
    await readFilteredBases(blobs.slice(0, mid), states, opts);
    await readFilteredBases(blobs.slice(mid), states, opts);
    return;
  }
  let offset = 0;
  for (const blob of blobs) {
    const header = Buffer.from(`${marker}${blob.sha} blob\n`);
    const start = offset + header.length;
    const next = output.indexOf(marker, start);
    const end = next < 0 ? output.length : next;
    if (!output.subarray(offset, start).equals(header) || end <= start || output[end - 1] !== 10) {
      throw new Error('remote_cas_git_sync_invalid_batch');
    }
    states.set(blob.path, { sha256: computeSha256(output.subarray(start, end - 1)), executable: blob.mode === '100755' });
    offset = end;
  }
  if (offset !== output.length) throw new Error('remote_cas_git_sync_invalid_batch');
}

async function* workspaceBaselines(
  cwd: string,
  before: GitWorkspaceBeforeState,
  paths: Set<string>,
  signal: AbortSignal,
): AsyncGenerator<[string, GitWorkspaceFileState | null]> {
  const opts = { cwd, signal, checkoutEol: before.checkoutEol };
  const sorted = [...paths].sort();
  const maxArgs = process.platform === 'win32' ? 24 * 1024 : 128 * 1024;
  for (let i = 0; i < sorted.length;) {
    const batch: string[] = [];
    for (let bytes = 0; i < sorted.length && bytes < maxArgs && batch.length < 2048; i++) {
      const name = sorted[i]!;
      try { assertSafeGitRelPath(name); } catch { continue; }
      batch.push(name);
      bytes += Buffer.byteLength(name) + 3;
    }
    const lookup = new Set(batch.filter(name => !before.dirtyStates.has(name)));
    const states = new Map<string, GitWorkspaceFileState>();
    if (lookup.size) {
      const tree = await execGitAsync(['--literal-pathspecs', 'ls-tree', '-lz', before.beforeHead, '--', ...lookup], opts);
      let blobs: BaseBlob[] = [];
      let bytes = 0;
      for (const record of tree.split('\0')) {
        if (!record) continue;
        const tab = record.indexOf('\t');
        const name = record.slice(tab + 1);
        const [mode, type, sha, rawSize] = record.slice(0, tab).split(/ +/);
        if (tab < 0 || !lookup.has(name) || !mode || !isValidGitCommitSha(sha)) {
          throw new Error('remote_cas_git_sync_invalid_tree');
        }
        assertSupportedGitModes(name, [mode], cwd);
        if (type === 'tree') continue;
        const size = Number(rawSize);
        if (type !== 'blob' || !Number.isSafeInteger(size)) throw new Error('remote_cas_git_sync_invalid_tree');
        if (bytes + size > MAX_OUTPUT / 2) {
          await readFilteredBases(blobs, states, opts);
          blobs = [];
          bytes = 0;
        }
        blobs.push({ path: name, sha, mode });
        bytes += size;
      }
      await readFilteredBases(blobs, states, opts);
    }
    for (const name of batch) yield [name, before.dirtyStates.get(name) ?? states.get(name) ?? null];
  }
}

export async function collectGitWorkspaceChanges(
  workspaceDir: string,
  before: GitWorkspaceBeforeState,
  store: LocalCasBlobStore,
  signal: AbortSignal,
  deferUpload = false,
  opts?: CollectGitWorkspaceChangesOptions,
): Promise<CollectGitWorkspaceChangesResult> {
  const canonicalRoot = assertSafeGitDirSync(workspaceDir);
  const afterHead = await readVerifiedHeadCommitAsync(canonicalRoot, signal);
  const hasCommittedWork = afterHead !== before.beforeHead;
  const dirty = await dirtyGitPaths('after', canonicalRoot, signal, before.checkoutEol, opts?.explicitOutputPaths);

  const primaryPaths = new Set<string>(dirty.tracked);
  for (const relPath of before.dirtyStates.keys()) primaryPaths.add(relPath);

  if (hasCommittedWork) {
    const diff = await execGitBufferAsync(
      ['diff', '--no-ext-diff', '--raw', '-z', '--no-renames', '--ignore-submodules=none', before.beforeHead, afterHead],
      { cwd: canonicalRoot, signal },
    );
    const fields = diff.toString('utf8').split('\0');
    for (let i = 0; i < fields.length - 1; i += 2) {
      const header = fields[i]!;
      const relPath = fields[i + 1];
      if (!header.startsWith(':') || !relPath) throw new Error('remote_cas_git_sync_invalid_diff');
      assertSupportedGitModes(relPath, header.slice(1).split(' ', 2), canonicalRoot);
      primaryPaths.add(relPath);
    }
  }

  const primaryAncestors = new Set<string>();
  for (const relPath of primaryPaths) {
    let dir = path.posix.dirname(relPath);
    while (dir && dir !== '.') {
      primaryAncestors.add(dir);
      dir = path.posix.dirname(dir);
    }
  }
  const untrackedOnlyPaths = new Set<string>();
  for (const relPath of dirty.untracked) {
    if (primaryAncestors.has(relPath)) primaryPaths.add(relPath);
    else if (!primaryPaths.has(relPath)) untrackedOnlyPaths.add(relPath);
  }

  const artifacts: GitWorkspaceArtifact[] = [];
  const uploads = new Set<string>();
  const replacements = new Set<string>();
  const replacedByDirectory = new Set<string>();
  const skippedSymlinks: WorkspaceSymlinkInfo[] = [];
  const omittedUntracked: GitWorkspaceOmittedUntracked[] = [];
  let remaining = MAX_OUTPUT;
  let lastYieldMs = performance.now();

  const recordUntrackedSymlink = (relPath: string, reason: 'symlink' | 'symlink_in_path'): void => {
    const info: WorkspaceSymlinkInfo =
      reason === 'symlink'
        ? classifyWorkspaceSymlink(path.join(canonicalRoot, relPath), relPath, canonicalRoot)
        : {
            path: relPath,
            safe: false,
            kind: 'unsafe_escaping',
            reason: 'symlink ancestor in untracked path (skipped by regular-file CAS sync)',
          };
    skippedSymlinks.push(info);
    opts?.onSymlink?.(info);
  };

  // Phase 1: committed, tracked, and pre-existing dirty paths (strict fail-closed, priority budget).
  for await (const [relPath, beforeState] of workspaceBaselines(canonicalRoot, before, primaryPaths, signal)) {
    signal.throwIfAborted();
    let afterRead = await readWorkspaceFileSafelyAsync(canonicalRoot, relPath, MAX_OUTPUT, remaining, replacements, signal);
    if (afterRead.kind === 'uncollectable' && afterRead.reason === 'directory') {
      if (!beforeState) continue;
      replacedByDirectory.add(path.join(canonicalRoot, relPath));
      afterRead = { kind: 'missing' };
    }
    if (afterRead.kind === 'uncollectable') {
      if (afterRead.reason === 'symlink') {
        const info = classifyWorkspaceSymlink(path.join(canonicalRoot, relPath), relPath, canonicalRoot);
        if (info.safe) {
          skippedSymlinks.push(info);
          opts?.onSymlink?.(info);
          continue;
        }
        throw new Error(`remote_cas_unsafe_artifact:${relPath}:symlink (${info.reason})`);
      }
      throw new Error(`remote_cas_unsafe_artifact:${relPath}:${afterRead.reason}`);
    }
    if (afterRead.kind === 'too_large') {
      if (afterRead.scope === 'file') {
        throw new SnapshotTooLargeError('file', relPath, afterRead.sizeBytes, MAX_OUTPUT);
      }
      throw new SnapshotTooLargeError('changes', relPath, afterRead.sizeBytes, MAX_OUTPUT, MAX_OUTPUT - remaining, artifacts);
    }
    const afterState = afterRead.kind === 'file' ? afterRead.state : null;
    if (beforeState === null && afterState === null) continue;
    if (beforeState !== null && afterState !== null &&
        beforeState.sha256 === afterState.sha256 && beforeState.executable === afterState.executable) continue;

    if (artifacts.length >= REMOTE_CAS_MAX_WORKSPACE_ARTIFACTS) {
      throw new SnapshotTooLargeError('artifacts', relPath, artifacts.length + 1, REMOTE_CAS_MAX_WORKSPACE_ARTIFACTS);
    }
    if (afterRead.kind === 'missing' && beforeState !== null) {
      artifacts.push({
        path: relPath, action: 'deleted', baseSha256: beforeState.sha256,
        ...(beforeState.executable !== undefined ? { baseExecutable: beforeState.executable } : {}),
        sha256: null, sizeBytes: 0,
      });
      lastYieldMs = await maybeYieldEventLoop(lastYieldMs);
      continue;
    }

    if (afterRead.kind === 'file' && afterState !== null) {
      const target = path.join(canonicalRoot, relPath);
      replacements.add(target);
      for (let dir = path.dirname(target); dir !== canonicalRoot; dir = path.dirname(dir)) {
        replacedByDirectory.delete(dir);
      }
      if (afterRead.data.byteLength > remaining) {
        throw new SnapshotTooLargeError('changes', relPath, afterRead.data.byteLength, MAX_OUTPUT, MAX_OUTPUT - remaining, artifacts);
      }
      remaining -= afterRead.data.byteLength;
      if (!uploads.has(afterState.sha256)) {
        await putBlobAsync(store, afterRead.data);
        uploads.add(afterState.sha256);
      }
      artifacts.push({
        path: relPath,
        action: beforeState ? 'modified' : 'added',
        sha256: afterState.sha256,
        sizeBytes: afterRead.data.byteLength,
        ...(beforeState ? { baseSha256: beforeState.sha256 } : {}),
        ...(beforeState?.executable !== undefined ? { baseExecutable: beforeState.executable } : {}),
        ...(afterState.executable !== undefined ? { executable: afterState.executable } : {}),
      });
    }
    lastYieldMs = await maybeYieldEventLoop(lastYieldMs);
  }

  // Phase 2: newly untracked paths. Untracked symlinks/unsafe byproducts never crash a completed turn,
  // and when committed Git work exists, oversized untracked artifacts are omitted with a warning
  // instead of throwing SnapshotTooLargeError and discarding the committed Git changes.
  const sortedUntracked = [...untrackedOnlyPaths].sort();
  for (const relPath of sortedUntracked) {
    signal.throwIfAborted();
    try { assertSafeGitRelPath(relPath); } catch { continue; }
    const afterRead = await readWorkspaceFileSafelyAsync(canonicalRoot, relPath, MAX_OUTPUT, remaining, replacements, signal);
    if (afterRead.kind === 'missing') continue;
    if (afterRead.kind === 'uncollectable') {
      if (afterRead.reason === 'directory') continue;
      if (afterRead.reason === 'symlink' || afterRead.reason === 'symlink_in_path') {
        recordUntrackedSymlink(relPath, afterRead.reason);
        lastYieldMs = await maybeYieldEventLoop(lastYieldMs);
        continue;
      }
      omittedUntracked.push({ path: sanitizeOutboundText(relPath), sizeBytes: 0, reason: afterRead.reason });
      lastYieldMs = await maybeYieldEventLoop(lastYieldMs);
      continue;
    }
    if (afterRead.kind === 'too_large') {
      if (hasCommittedWork) {
        omittedUntracked.push({
          path: sanitizeOutboundText(relPath),
          sizeBytes: afterRead.sizeBytes,
          reason: 'snapshot_too_large',
        });
        lastYieldMs = await maybeYieldEventLoop(lastYieldMs);
        continue;
      }
      if (afterRead.scope === 'file') {
        throw new SnapshotTooLargeError('file', relPath, afterRead.sizeBytes, MAX_OUTPUT);
      }
      throw new SnapshotTooLargeError('changes', relPath, afterRead.sizeBytes, MAX_OUTPUT, MAX_OUTPUT - remaining, artifacts);
    }
    if (artifacts.length >= REMOTE_CAS_MAX_WORKSPACE_ARTIFACTS) {
      if (hasCommittedWork) {
        omittedUntracked.push({
          path: sanitizeOutboundText(relPath),
          sizeBytes: afterRead.data.byteLength,
          reason: 'artifact_limit',
        });
        lastYieldMs = await maybeYieldEventLoop(lastYieldMs);
        continue;
      }
      throw new SnapshotTooLargeError('artifacts', relPath, artifacts.length + 1, REMOTE_CAS_MAX_WORKSPACE_ARTIFACTS);
    }
    const target = path.join(canonicalRoot, relPath);
    replacements.add(target);
    for (let dir = path.dirname(target); dir !== canonicalRoot; dir = path.dirname(dir)) {
      replacedByDirectory.delete(dir);
    }
    remaining -= afterRead.data.byteLength;
    if (!uploads.has(afterRead.state.sha256)) {
      await putBlobAsync(store, afterRead.data);
      uploads.add(afterRead.state.sha256);
    }
    artifacts.push({
      path: relPath,
      action: 'added',
      sha256: afterRead.state.sha256,
      sizeBytes: afterRead.data.byteLength,
      ...(afterRead.state.executable !== undefined ? { executable: afterRead.state.executable } : {}),
    });
    lastYieldMs = await maybeYieldEventLoop(lastYieldMs);
  }

  for (const dir of replacedByDirectory) {
    throw new Error(`remote_cas_unsafe_artifact:${path.relative(canonicalRoot, dir)}:directory`);
  }
  await syncArtifactBlobsToRemote(store, uploads, artifacts, signal, deferUpload);
  signal.throwIfAborted();
  const warning = omittedUntracked.length > 0
    ? formatUntrackedOmissionWarning(omittedUntracked, hasCommittedWork)
    : undefined;
  return {
    artifacts: artifacts.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    headCommit: afterHead,
    ...(skippedSymlinks.length > 0 ? { skippedSymlinks } : {}),
    ...(omittedUntracked.length > 0 ? { omittedUntracked } : {}),
    ...(warning ? { warning } : {}),
  };
}
