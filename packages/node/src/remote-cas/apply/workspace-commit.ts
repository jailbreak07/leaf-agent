import type fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  assertSafeGitRelPath,
  buildNeutralizedGitDriverConfigArgs,
  execGitAsync,
  isValidGitCommitSha,
  readGitCheckoutEol,
  writeAllToHandleAsync,
} from '../../git-sync.ts';
import {
  entryIdentity,
  identityAsync,
  type SafeWorkspacePathOptions,
  sameEntry,
  sameFileVersion,
  type WorkspaceBinding,
  type WorkspaceStore,
} from '../package.ts';
import {
  cleanupHostUndoBlobs,
  cleanWorktreeHead,
  type FsRollbackOp,
  resolveHostUndoDir,
  rollbackFsOps,
  rollbackWorktree,
  spillUndoBlobAsync,
  unlinkHostUndoBlobAsync,
} from '../undo.ts';
import {
  checkedTargetAsync,
  createWorkspaceStage,
  ensureDirTrackedAsync,
  type StagedApplyPlan,
} from './staging.ts';

export interface PreparedWorkspaceChange {
  readonly name: string;
  readonly data: Buffer | null;
  readonly sha256?: string;
  readonly stat?: fs.Stats;
  readonly executable?: boolean;
  readonly originalData?: Buffer;
  readonly originalSha256?: string;
  readonly originalSize?: number;
  readonly originalMode?: number;
}

export async function verifyGitSyncHostHead(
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

export async function stageWorktreeCommit(
  cwd: string,
  { branch, head }: NonNullable<WorkspaceBinding['worktree']>,
  changes: readonly PreparedWorkspaceChange[],
  turnId: string,
): Promise<StagedApplyPlan<void>> {
  const checkoutEol = await readGitCheckoutEol({ cwd });
  // Allow Git's built-in conversions without running external drivers on CAS data.
  const keys = await execGitAsync(['config', '--includes', '--name-only', '--null', '--list'], { cwd });
  const filterKeys = keys.split('\0').filter((key) => key.startsWith('filter.'));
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

export function createWorkspaceFilesCommitPlan(input: {
  readonly store: WorkspaceStore;
  readonly binding: WorkspaceBinding;
  readonly changes: readonly PreparedWorkspaceChange[];
  readonly removeDirs: readonly string[];
  readonly applyPathOpts: SafeWorkspacePathOptions | undefined;
  readonly maxExistingBytes: number;
}): StagedApplyPlan<void> {
  const { store, binding, changes, removeDirs, applyPathOpts, maxExistingBytes } = input;
  const { root } = binding;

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
          const { stage, result: fh } = await createWorkspaceStage(target, false, (file) => fsp.open(file, 'wx', 0o600),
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
