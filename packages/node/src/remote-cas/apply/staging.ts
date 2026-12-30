import { randomUUID } from 'node:crypto';
import type fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  hashFileSafelyAsync,
  readFileSafelyAsync,
  UploadSecurityError,
} from '../../../../platform/src/index.ts';
import { computeSha256Async, type LocalCasBlobStore } from '../../blob-store.ts';
import { isValidSha256Hex } from '../../git-sync.ts';
import {
  allowed,
  entryIdentity,
  lstatOrNull,
  type RemoteCasTurnReceipt,
  type SafeWorkspacePathOptions,
  sameEntry,
  type WorkspaceStore,
} from '../package.ts';
import { normalizeCasePathKey } from '../path-case.ts';
import {
  type FsRollbackOp,
  type HostUndo,
  INLINE_UNDO_FILE_BYTES,
  type WorkspaceStage,
} from '../undo.ts';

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

export function unchangedPlan<TResult>(result: TResult): StagedApplyPlan<TResult> {
  return { writesHost: false, commit: async () => ({ result, rollback: async () => {} }) };
}

export async function createWorkspaceStage<T>(
  target: string,
  directory: boolean,
  create: (temp: string) => Promise<T>,
  rollbackOps: FsRollbackOp[],
  assertOwner: () => void,
  checkpoint?: (undo: HostUndo) => void,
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

export async function ensureDirTrackedAsync(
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
        const { stage } = await createWorkspaceStage(cur, true, (dir) => fsp.mkdir(dir, { mode }),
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

export async function checkedTargetAsync(
  store: WorkspaceStore,
  root: string,
  name: string,
  replacing?: Set<string>,
  pathOpts?: SafeWorkspacePathOptions,
): Promise<{ target: string; stat?: fs.Stats; blockedBy?: string }> {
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

export async function getCasBlobBytesAsync(cas: LocalCasBlobStore, sha: string | undefined): Promise<Buffer> {
  const blob = isValidSha256Hex(sha) ? await cas.get(sha) : null;
  if (!blob) throw new Error('remote_cas_missing_blob');
  return blob.data;
}

export async function readVerifiedTurnOutputAsync(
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

export async function readOrHashExistingFileAsync(
  target: string,
  root: string,
  _stat: fs.Stats,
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
