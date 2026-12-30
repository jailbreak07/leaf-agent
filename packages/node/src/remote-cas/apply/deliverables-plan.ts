import { createHash } from 'node:crypto';
import type fs from 'node:fs';
import type fsp from 'node:fs/promises';
import path from 'node:path';
import {
  ISSUE_DELIVERABLES_ID_RE,
  parseIssueDeliverablesDirPath,
} from '../../../../platform/src/index.ts';
import type { LocalCasBlobStore } from '../../blob-store.ts';
import { isValidSha256Hex, writeAllToHandleAsync } from '../../git-sync.ts';
import {
  DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES,
  DELIVERABLE_MAX_CHUNKS,
  DELIVERABLE_MAX_FILE_BYTES,
  DELIVERABLE_MAX_TOTAL_BYTES,
} from '../../protocol.ts';
import {
  allowed,
  type DeliverablesBinding,
  identityAsync,
  MAX_FILES,
  type RemoteCasTurnReceipt,
  resolveDeliverablesDirectory,
  type WorkspaceFile,
  type WorkspaceStore,
} from '../package.ts';
import {
  type BatchCaseEntry,
  findBatchCaseCollision,
  findHostCaseCollisionAsync,
  isFilesystemCaseInsensitiveAsync,
} from '../path-case.ts';
import { INLINE_UNDO_BATCH_BYTES, INLINE_UNDO_FILE_BYTES } from '../undo.ts';
import {
  checkedTargetAsync,
  getCasBlobBytesAsync,
  type PrepareApplyOptions,
  readOrHashExistingFileAsync,
  readVerifiedTurnOutputAsync,
} from './staging.ts';

export interface PreparedDeliverableChange {
  readonly relPath: string;
  readonly sha256: string | null;
  readonly sizeBytes: number;
  readonly expectedBase?: string;
  readonly data?: Buffer;
  readonly chunks?: readonly string[];
  existingStat?: fs.Stats;
  existingData?: Buffer;
  alreadyApplied?: boolean;
}

export interface PreparedDeliverablesBatch {
  readonly root: string;
  readonly deliverablesDir: string;
  readonly parsedBaseDir: string;
  readonly validated: readonly PreparedDeliverableChange[];
  readonly writesHost: boolean;
}

export async function streamVerifiedDeliverableChunksAsync(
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

export async function planDeliverablesApplyAsync(
  store: WorkspaceStore,
  binding: DeliverablesBinding,
  receipt: RemoteCasTurnReceipt,
  options?: PrepareApplyOptions,
): Promise<PreparedDeliverablesBatch | null> {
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
  if (!deliverables.length && !deletedDeliverables.length) return null;

  // Trust only the immutable dispatch manifest, including on recovery.
  // A legacy manifest without a snapshot can create new files but cannot
  // authorize replacing an existing report.
  const input = JSON.parse((await getAsync(binding.manifest)).toString('utf8'));
  const reports = input.deliverables;
  if (reports && reports.issueId !== binding.issueId) throw new Error('remote_cas_invalid_deliverables');
  const isTruncatedReports = reports?.truncated === true;
  const bases = new Map<string, string>((reports?.files ?? []).map((f: WorkspaceFile) => [f.path, f.sha256]));
  const validated: PreparedDeliverableChange[] = [];
  const seenPaths = new Set<string>();
  const parentDirs = new Set<string>();
  const batchCaseEntries: BatchCaseEntry[] = [];
  let remaining = DELIVERABLE_MAX_TOTAL_BYTES;

  const registerPath = (name: unknown): string => {
    if (
      typeof name !== 'string' || !allowed(store, binding.hostDir, name) ||
      name.split('/').some((seg) => seg === '.' || seg === '..')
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

  const writesHost = validated.some((change) => !change.alreadyApplied);
  return { root, deliverablesDir, parsedBaseDir: parsed.baseDir, validated, writesHost };
}
