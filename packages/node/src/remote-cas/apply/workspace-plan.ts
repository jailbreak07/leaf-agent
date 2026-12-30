import fsp from 'node:fs/promises';
import path from 'node:path';
import { assertWithinWriteScope } from '../../../../platform/src/index.ts';
import { GIT_SYNC_MAX_BUNDLE_BYTES, isValidSha256Hex } from '../../git-sync.ts';
import { REMOTE_CAS_MAX_WORKSPACE_ARTIFACTS } from '../../protocol.ts';
import {
  allowed,
  identityAsync,
  MAX_OUTPUT,
  type RemoteCasTurnReceipt,
  type SafeWorkspacePathOptions,
  type WorkspaceBinding,
  type WorkspaceFile,
  type WorkspaceStore,
} from '../package.ts';
import {
  type BatchCaseEntry,
  findBatchCaseCollision,
  findHostCaseCollisionAsync,
  isFilesystemCaseInsensitiveAsync,
} from '../path-case.ts';
import {
  cleanupHostUndoBlobs,
  INLINE_UNDO_BATCH_BYTES,
  INLINE_UNDO_FILE_BYTES,
} from '../undo.ts';
import {
  checkedTargetAsync,
  getCasBlobBytesAsync,
  type PrepareApplyOptions,
  readOrHashExistingFileAsync,
  readVerifiedTurnOutputAsync,
  type StagedApplyPlan,
  unchangedPlan,
} from './staging.ts';
import {
  createWorkspaceFilesCommitPlan,
  type PreparedWorkspaceChange,
  stageWorktreeCommit,
  verifyGitSyncHostHead,
} from './workspace-commit.ts';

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
  options?: PrepareApplyOptions,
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
  const changes: PreparedWorkspaceChange[] = [];
  const deletions = new Set<string>();
  const writes = new Set<string>();
  const deleteParents = new Set<string>();
  const addParents = new Set<string>();
  const batchCaseEntries: BatchCaseEntry[] = [];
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
      batchCaseEntries.push({ relPath: a.path, action: 'delete' });
      for (let dir = path.dirname(target); dir !== root && !deleteParents.has(dir); dir = path.dirname(dir)) {
        deleteParents.add(dir);
      }
    } else {
      writes.add(target);
      const original = isGitSync ? undefined : bases.get(a.path);
      const allowDynamicBase = isGitSync || (isTruncated && !original);
      const base = allowDynamicBase
        ? (isValidSha256Hex(a.baseSha256) ? a.baseSha256 : undefined)
        : original?.sha256;
      batchCaseEntries.push({
        relPath: a.path,
        action: 'write',
        isAddition: a.action === 'added' && base === undefined,
      });
    }
  }
  for (const target of writes) {
    for (let dir = path.dirname(target); dir !== root; dir = path.dirname(dir)) {
      if (writes.has(dir)) throw new Error('remote_cas_invalid_artifact');
      if (deletions.has(dir)) addParents.add(dir);
    }
  }
  const caseInsensitive = options?.caseInsensitive ?? await isFilesystemCaseInsensitiveAsync(root);
  if (caseInsensitive && batchCaseEntries.length > 0) {
    const batchCollision = findBatchCaseCollision(batchCaseEntries, { allowExactFileDirReplacement: true });
    if (batchCollision) {
      throw new Error(
        `remote_cas_workspace_conflict:case_collision:${batchCollision.pathB} (conflicts with ${batchCollision.pathA})`,
      );
    }
    const hostCollision = await findHostCaseCollisionAsync(root, batchCaseEntries);
    if (hostCollision) {
      throw new Error(
        `remote_cas_workspace_conflict:case_collision:${hostCollision.relPath} (conflicts with existing ${hostCollision.existingRelPath})`,
      );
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

  return createWorkspaceFilesCommitPlan({
    store,
    binding,
    changes,
    removeDirs,
    applyPathOpts,
    maxExistingBytes,
  });
}

export async function applyWorkspaceAsync(
  store: WorkspaceStore,
  binding: WorkspaceBinding,
  receipt: RemoteCasTurnReceipt,
  options?: PrepareApplyOptions,
): Promise<void> {
  const plan = await prepareWorkspaceApply(store, binding, receipt, options);
  const applied = await plan.commit();
  await cleanupHostUndoBlobs(applied.undo, store);
}
