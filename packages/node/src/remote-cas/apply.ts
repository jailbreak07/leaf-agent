import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  assertWithinWriteScope,
  ensureIssueDeliverablesDirSync,
  hashFileSafelyAsync,
  ISSUE_DELIVERABLES_ID_RE,
  normalizeDeliverablesFilePath,
  parseIssueDeliverablesDirPath,
  readFileSafelyAsync,
  UploadSecurityError,
} from '../../../platform/src/index.ts';
import { computeSha256Async, type LocalCasBlobStore } from '../blob-store.ts';
import {
  assertSafeGitRelPath,
  buildNeutralizedGitDriverConfigArgs,
  execGitAsync,
  GIT_SYNC_MAX_BUNDLE_BYTES,
  isValidGitCommitSha,
  isValidSha256Hex,
  readGitCheckoutEol,
  writeAllToHandleAsync,
} from '../git-sync.ts';
import {
  DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES,
  DELIVERABLE_MAX_CHUNKS,
  DELIVERABLE_MAX_FILE_BYTES,
  DELIVERABLE_MAX_TOTAL_BYTES,
  REMOTE_CAS_MAX_WORKSPACE_ARTIFACTS,
} from '../protocol.ts';
import {
  allowed,
  type DeliverablesBinding,
  entryIdentity,
  identityAsync,
  lstatOrNull,
  MAX_FILES,
  MAX_OUTPUT,
  type RemoteCasTurnReceipt,
  resolveDeliverablesDirectory,
  type SafeWorkspacePathOptions,
  sameEntry,
  sameFileVersion,
  stillPublished,
  type WorkspaceBinding,
  type WorkspaceFile,
  type WorkspaceStore,
} from './package.ts';
import {
  type BatchCaseEntry,
  findBatchCaseCollision,
  findHostCaseCollisionAsync,
  isFilesystemCaseInsensitiveAsync,
  normalizeCasePathKey,
} from './path-case.ts';
import {
  cleanupDeliverablesBackups,
  cleanupHostUndoBlobs,
  cleanWorktreeHead,
  type FsRollbackOp,
  type HostUndo,
  INLINE_UNDO_BATCH_BYTES,
  INLINE_UNDO_FILE_BYTES,
  resolveHostUndoDir,
  rollbackFsOps,
  rollbackWorktree,
  spillUndoBlobAsync,
  unlinkHostUndoBlobAsync,
  type WorkspaceStage,
} from './undo.ts';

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

export interface PrepareApplyOptions {
  /**
   * Override filesystem case-sensitivity detection (useful for deterministic cross-platform
   * testing on case-sensitive Linux hosts). When omitted, probes the target directory
   * filesystem without mutating disk.
   */
  readonly caseInsensitive?: boolean;
}

function unchangedPlan<TResult>(result: TResult): StagedApplyPlan<TResult> {
  return { writesHost: false, commit: async () => ({ result, rollback: async () => {} }) };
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
    if (stat.isSymbolicLink()) throw new Error('remote_cas_unsafe_path');
    const real = await fsp.realpath(current);
    if (real !== current) {
      // On case-insensitive filesystems, a same-directory case-only rename (`delete a` + `add A`)
      // resolves `lstat(A)` to `a` (or `lstat(a)` to `A` on idempotent replay). Permit this strictly
      // for a regular, non-hardlinked final target in the exact same physical parent directory whose
      // realpath is in `replacing`; all other realpath mismatches fail closed.
      if (
        current === target &&
        stat.isFile() &&
        stat.nlink === 1 &&
        path.dirname(real) === path.dirname(current) &&
        replacing?.has(real) &&
        normalizeCasePathKey(path.basename(real)) === normalizeCasePathKey(path.basename(current))
      ) {
        return { target };
      }
      throw new Error('remote_cas_unsafe_path');
    }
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
  options?: PrepareApplyOptions,
): Promise<void> {
  const plan = await prepareWorkspaceApply(store, binding, receipt, options);
  const applied = await plan.commit();
  await cleanupHostUndoBlobs(applied.undo, store);
}

/**
 * Validates and atomically writes `output.deliverables` from a remote-cas turn receipt into the
 * host's authoritative `<coordinatorWorkDir>/deliverables/<issueId>` directory.
 * Completely independent of workspace `writeScope` / worktree commits so read-only tasks can emit
 * deliverables and writable tasks never pollute repository branches.
 */
export async function prepareDeliverablesApply(
  store: WorkspaceStore,
  binding: DeliverablesBinding,
  receipt: RemoteCasTurnReceipt,
  options?: PrepareApplyOptions,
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
  const batchCaseEntries: BatchCaseEntry[] = [];
  let remaining = DELIVERABLE_MAX_TOTAL_BYTES;

  const registerPath = (name: unknown): string => {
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
    return name;
  };
  // Pre-validate path safety, exact duplicates, parent/child overlap, and cross-platform
  // case-folded collisions unconditionally before streaming blobs or inspecting host disk.
  for (const entry of deliverables) {
    const relPath = registerPath(entry?.path);
    const isAddition = bases.get(relPath) === undefined && entry?.baseSha256 === undefined;
    batchCaseEntries.push({ relPath, action: 'write', isAddition });
  }
  for (const entry of deletedDeliverables) {
    const relPath = registerPath(entry?.path);
    batchCaseEntries.push({ relPath, action: 'delete' });
  }
  for (const rel of seenPaths) {
    if (parentDirs.has(rel)) {
      throw new Error('remote_cas_invalid_deliverables');
    }
  }
  const batchCollision = findBatchCaseCollision(batchCaseEntries, { allowExactFileDirReplacement: false });
  if (batchCollision) {
    throw new Error(
      `remote_cas_invalid_deliverables:case_collision:${batchCollision.pathB} (conflicts with ${batchCollision.pathA})`,
    );
  }
  for (const entry of deliverables) {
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
    if (!isValidSha256Hex(entry.baseSha256) || entry.baseSha256 !== bases.get(entry.path)) {
      throw new Error('remote_cas_invalid_deliverables');
    }
    validated.push({ relPath: entry.path, sha256: null, sizeBytes: 0, expectedBase: entry.baseSha256 });
  }
  // Apply deletions before writes so an explicit same-directory case-only rename
  // (`deletedDeliverables: ['report.html']` + `deliverables: ['Report.html']`) vacates
  // the old name before publishing the new one on case-insensitive hosts.
  validated.sort((a, b) => Number(b.sha256 === null) - Number(a.sha256 === null));

  // Pre-validate existing host directory/target paths without mutating host disk.
  const { root, exists: issueDirExists } = await resolveDeliverablesDirectory(parsed.issueDir);
  const deliverablesDir = path.dirname(root);
  if (issueDirExists) await identityAsync(root);
  const caseInsensitive = options?.caseInsensitive ?? await isFilesystemCaseInsensitiveAsync(root);
  if (issueDirExists && caseInsensitive) {
    const hostCollision = await findHostCaseCollisionAsync(root, batchCaseEntries);
    if (hostCollision) {
      throw new Error(
        `remote_cas_workspace_conflict:case_collision:deliverables/${binding.issueId}/${hostCollision.relPath} (conflicts with existing ${hostCollision.existingRelPath})`,
      );
    }
  }
  const writeTargets = new Set<string>();
  const deleteTargets = new Set<string>();
  for (const change of validated) {
    const absTarget = path.join(root, change.relPath);
    if (change.sha256 === null) deleteTargets.add(absTarget);
    else writeTargets.add(absTarget);
  }
  let inlineUndoBytes = 0;
  for (const change of validated) {
    const { relPath, sha256 } = change;
    const { target, stat } = await checkedTargetAsync(
      store,
      root,
      relPath,
      sha256 === null ? writeTargets : deleteTargets,
    );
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
 * host's authoritative `<coordinatorWorkDir>/deliverables/<issueId>` directory.
 * Completely independent of workspace `writeScope` / worktree commits so read-only tasks can emit
 * deliverables and writable tasks never pollute repository branches.
 */
export async function applyDeliverables(
  store: WorkspaceStore,
  binding: DeliverablesBinding,
  receipt: RemoteCasTurnReceipt,
  options?: PrepareApplyOptions,
): Promise<string[]> {
  const plan = await prepareDeliverablesApply(store, binding, receipt, options);
  const applied = await plan.commit();
  await cleanupDeliverablesBackups(applied.undo, binding);
  return applied.result;
}
