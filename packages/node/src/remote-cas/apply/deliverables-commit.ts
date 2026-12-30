import { randomUUID } from 'node:crypto';
import type fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  ensureIssueDeliverablesDirSync,
  normalizeDeliverablesFilePath,
} from '../../../../platform/src/index.ts';
import { writeAllToHandleAsync } from '../../git-sync.ts';
import {
  type DeliverablesBinding,
  identityAsync,
  lstatOrNull,
  type RemoteCasTurnReceipt,
  sameFileVersion,
  stillPublished,
  type WorkspaceStore,
} from '../package.ts';
import {
  cleanupDeliverablesBackups,
  type FsRollbackOp,
  rollbackFsOps,
} from '../undo.ts';
import {
  planDeliverablesApplyAsync,
  streamVerifiedDeliverableChunksAsync,
} from './deliverables-plan.ts';
import {
  ensureDirTrackedAsync,
  type PrepareApplyOptions,
  type StagedApplyPlan,
  unchangedPlan,
} from './staging.ts';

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
  const batch = await planDeliverablesApplyAsync(store, binding, receipt, options);
  if (!batch) return unchangedPlan([]);
  const { root, deliverablesDir, parsedBaseDir, validated, writesHost } = batch;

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
            await normalizeDeliverablesFilePath(target, parsedBaseDir);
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
