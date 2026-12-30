import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { computeSha256, computeSha256Async, type LocalCasBlobStore } from '../blob-store.ts';
import {
  assertSafeGitRelPath,
  execGitAsync,
  execGitBufferAsync,
  isValidGitCommitSha,
} from '../git-sync.ts';
import { sanitizeOutboundText } from '../guardrails/index.ts';
import { type GitSyncManifest, REMOTE_CAS_MAX_WORKSPACE_ARTIFACTS } from '../protocol.ts';
import {
  formatUntrackedOmissionWarning,
  type GitWorkspaceArtifact,
  type GitWorkspaceOmittedUntracked,
  SnapshotTooLargeError,
  syncArtifactBlobsToRemote,
} from './collect.ts';
import { assertSafeGitDirSync, assertSafeTargetInsideWorkspace } from './git-sync.ts';
import {
  classifyWorkspaceSymlink,
  type GitWorkspaceFileState,
  isExcludedBuildArtifactPath,
  MAX_OUTPUT,
  maybeYieldEventLoop,
  putBlobAsync,
  readVerifiedRegularFileAsync,
  type WorkspaceSymlinkInfo,
} from './package.ts';

export interface GitWorkspaceBeforeState {
  readonly canonicalRoot: string;
  readonly checkoutEol?: GitSyncManifest['checkoutEol'];
  readonly beforeHead: string;
  readonly dirtyStates: ReadonlyMap<string, GitWorkspaceFileState | null>;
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

type SafeWorkspaceReadResult =
  | { readonly kind: 'file'; readonly state: GitWorkspaceFileState; readonly data: Buffer }
  | { readonly kind: 'missing' }
  | { readonly kind: 'uncollectable'; readonly reason: string }
  | { readonly kind: 'too_large'; readonly scope: 'file' | 'changes'; readonly sizeBytes: number };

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
