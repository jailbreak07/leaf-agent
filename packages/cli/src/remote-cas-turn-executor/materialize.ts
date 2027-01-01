import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import {
  DELIVERABLE_CHUNK_BYTES,
  DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES,
  DELIVERABLE_MAX_FILE_BYTES,
  DELIVERABLE_MAX_TOTAL_BYTES,
  LocalCasBlobStore,
  assertNotSymlinkChainSync,
  assertSafeTarArchiveSync,
  buildTarCommand,
  computeSha256,
  fetchMissingCasBlobsAsync,
  hydrateGitSyncWorkspace,
  isValidSha256Hex,
  normalizeExtractedTreePermissionsSync,
  pruneUnlistedWorkspaceFiles,
  type GitSyncManifest,
  type TurnAssignFrame,
  type TurnExecutionOutcome,
  type WorkspaceTruncation,
} from '../../../node/src/index.ts';
import type { TurnTransportPrepareResult } from '../node-transport-adapters.ts';
import {
  ensureNonSymlinkDir,
  type AcquiredRemoteWorkspace,
} from '../remote-cas-workspace-manager.ts';
import {
  assertSafeRelativeWorkspacePath,
  formatWorkspaceTruncationNotice,
  tryParseManifestObject,
} from './manifest.ts';
import {
  MAX_INLINE_TEXT_PROMPT_BYTES,
  MAX_MANIFEST_FILES,
  MAX_REMOTE_WORKSPACE_TAR_ENTRIES,
  MAX_TOTAL_MATERIALIZED_BYTES,
  type ManifestFile,
  type ParsedRemoteTurnManifest,
  type ReportBaseEntry,
} from './types.ts';

function extractTarArchiveAsync(
  archivePath: string,
  destDir: string,
  isGzip: boolean,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('turn_cancelled_during_extract'));
      return;
    }
    const { args, cwd } = buildTarCommand(isGzip ? 'extract-gzip' : 'extract', archivePath, destDir);
    execFile('tar', args, { cwd, signal, timeout: 60_000, windowsHide: true }, (err) => {
      try {
        normalizeExtractedTreePermissionsSync(destDir);
      } catch {
        // Best-effort post-extract permission normalization; never mask tar failures.
      }
      if (err) {
        reject(new Error(`remote_cas_archive_extract_failed: ${err.message}`));
        return;
      }
      resolve();
    });
  });
}

export type HydrateInputsResult =
  | {
      ok: true;
      orderedShas: string[];
      blobBuffers: Map<string, Buffer>;
      manifest: ParsedRemoteTurnManifest | null;
      totalMaterializedBytes: number;
    }
  | { ok: false; outcome: TurnExecutionOutcome };

export async function hydrateInputBlobsAndManifest(input: {
  turn: TurnAssignFrame;
  prepared: TurnTransportPrepareResult;
  inputsDir: string;
  blobStore: LocalCasBlobStore;
  signal: AbortSignal;
  errorOutcome: (error: string, exitAttribution: string) => TurnExecutionOutcome;
  inputTooLarge: (bytes: number) => TurnExecutionOutcome;
}): Promise<HydrateInputsResult> {
  const { turn, prepared, inputsDir, blobStore, signal, errorOutcome, inputTooLarge } = input;
  let totalMaterializedBytes = 0;
  const blobBuffers = new Map<string, Buffer>();
  const orderedShas: string[] = [];
  if (isValidSha256Hex(turn.inputManifestSha256)) {
    orderedShas.push(turn.inputManifestSha256);
  }
  for (const sha of turn.blobRefs ?? []) {
    if (isValidSha256Hex(sha) && !orderedShas.includes(sha)) orderedShas.push(sha);
  }
  for (const sha of prepared.hydratedBlobPaths?.keys() ?? []) {
    if (isValidSha256Hex(sha) && !orderedShas.includes(sha)) orderedShas.push(sha);
  }

  if (orderedShas.length > 0) {
    if (signal.aborted) {
      throw new Error('turn_cancelled_during_materialize');
    }
    const fetchedBlobs = await blobStore.getMany(orderedShas, { signal });
    for (const sha of orderedShas) {
      if (signal.aborted) {
        throw new Error('turn_cancelled_during_materialize');
      }
      const fetched = fetchedBlobs.get(sha);
      if (!fetched) {
        return { ok: false, outcome: errorOutcome(`remote_cas_blob_missing:${sha}`, 'blob_missing') };
      }
      totalMaterializedBytes += fetched.data.byteLength;
      if (totalMaterializedBytes > MAX_TOTAL_MATERIALIZED_BYTES) {
        return { ok: false, outcome: inputTooLarge(totalMaterializedBytes) };
      }
      blobBuffers.set(sha, fetched.data);
      fs.writeFileSync(path.join(inputsDir, sha), fetched.data, { mode: 0o600 });
    }
  }

  // Parse manifest ONLY from explicit `turn.inputManifestSha256` (never blind-scan ordinary `blobRefs`).
  let manifest: ParsedRemoteTurnManifest | null = null;
  if (turn.inputManifestSha256 !== undefined) {
    if (!isValidSha256Hex(turn.inputManifestSha256)) {
      return { ok: false, outcome: errorOutcome('remote_cas_invalid_manifest_sha256', 'invalid_manifest_sha256') };
    }
    const manifestBuf = blobBuffers.get(turn.inputManifestSha256);
    if (!manifestBuf) {
      return {
        ok: false,
        outcome: errorOutcome(`remote_cas_blob_missing:${turn.inputManifestSha256}`, 'manifest_blob_missing'),
      };
    }
    manifest = tryParseManifestObject(manifestBuf);
    if (!manifest) {
      return {
        ok: false,
        outcome: errorOutcome(`remote_cas_invalid_manifest:${turn.inputManifestSha256}`, 'invalid_manifest'),
      };
    }
  }

  return { ok: true, orderedShas, blobBuffers, manifest, totalMaterializedBytes };
}

export type MaterializeDeliverablesResult =
  | {
      ok: true;
      deliverablesDir: string | undefined;
      reportBases: Map<string, ReportBaseEntry>;
    }
  | { ok: false; outcome: TurnExecutionOutcome };

export async function materializeDeliverables(input: {
  turnDir: string;
  manifest: ParsedRemoteTurnManifest | null;
  blobStore: LocalCasBlobStore;
  signal: AbortSignal;
  inputTooLarge: (bytes: number) => TurnExecutionOutcome;
}): Promise<MaterializeDeliverablesResult> {
  const { turnDir, manifest, blobStore, signal, inputTooLarge } = input;
  const deliverablesDir = manifest?.deliverables
    ? path.join(turnDir, 'deliverables', manifest.deliverables.issueId)
    : undefined;
  const reportBases = new Map<string, ReportBaseEntry>();
  if (deliverablesDir && manifest?.deliverables) {
    fs.mkdirSync(deliverablesDir, { recursive: true, mode: 0o700 });
    // Reports have their own bounded input/output budget, independent of
    // the project snapshot. Never reuse a previous turn's staging area.
    let bytes = 0;
    for (const { path: name, sha256, chunks } of manifest.deliverables.files) {
      signal.throwIfAborted();
      const target = assertSafeRelativeWorkspacePath(name, deliverablesDir);
      assertNotSymlinkChainSync(target, deliverablesDir);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      const fh = await fs.promises.open(target, 'wx', 0o600);
      const hash = chunks ? createHash('sha256') : undefined;
      let sizeBytes = 0;
      try {
        for (const sha of chunks ?? [sha256]) {
          signal.throwIfAborted();
          const blob = await blobStore.get(sha, { signal });
          if (!blob) throw new Error('remote_cas_blob_missing:' + sha);
          const len = blob.data.length;
          sizeBytes += len;
          bytes += len;
          if ((chunks ? !len || len > DELIVERABLE_CHUNK_BYTES : len > DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES) ||
              sizeBytes > DELIVERABLE_MAX_FILE_BYTES || bytes > DELIVERABLE_MAX_TOTAL_BYTES) {
            return { ok: false, outcome: inputTooLarge(bytes) };
          }
          hash?.update(blob.data);
          await fh.writeFile(blob.data);
        }
      } finally {
        await fh.close();
      }
      if (hash && hash.digest('hex') !== sha256) throw new Error('remote_cas_invalid_deliverables:hash_mismatch');
      reportBases.set(name, { sha256, sizeBytes });
    }
  }
  return { ok: true, deliverablesDir, reportBases };
}

export type MaterializeWorkspaceResult =
  | { ok: true; executionCwd: string; totalMaterializedBytes: number }
  | { ok: false; outcome: TurnExecutionOutcome };

export async function materializeWorkspace(input: {
  dataDir: string;
  turnDir: string;
  acquiredWorkspace: AcquiredRemoteWorkspace;
  manifest: ParsedRemoteTurnManifest | null;
  activeGitSync: GitSyncManifest | undefined;
  effectiveWorkspaceTruncation: WorkspaceTruncation | undefined;
  blobBuffers: Map<string, Buffer>;
  blobStore: LocalCasBlobStore;
  totalMaterializedBytes: number;
  signal: AbortSignal;
  errorOutcome: (error: string, exitAttribution: string) => TurnExecutionOutcome;
  inputTooLarge: (bytes: number) => TurnExecutionOutcome;
  abortOutcome: () => TurnExecutionOutcome;
}): Promise<MaterializeWorkspaceResult> {
  const {
    dataDir,
    turnDir,
    acquiredWorkspace,
    manifest,
    activeGitSync,
    effectiveWorkspaceTruncation,
    blobBuffers,
    blobStore,
    signal,
    errorOutcome,
    inputTooLarge,
    abortOutcome,
  } = input;
  let { totalMaterializedBytes } = input;
  const workspaceDir = acquiredWorkspace.workspaceDir;
  const executionCwd = activeGitSync?.workspaceSubdir
    ? assertSafeRelativeWorkspacePath(activeGitSync.workspaceSubdir, workspaceDir)
    : workspaceDir;
  const hasExplicitFileSnapshot = !activeGitSync && Array.isArray(manifest?.files);

  if (activeGitSync) {
    await hydrateGitSyncWorkspace({
      workspaceDir,
      turnDir,
      gitSync: activeGitSync,
      blobBuffers,
      blobStore,
      signal,
      poolRootDir: path.join(dataDir, 'git-pools'),
      ...(activeGitSync.repoKey ? { repoKey: activeGitSync.repoKey } : {}),
    });
    return { ok: true, executionCwd, totalMaterializedBytes };
  }

  // 2a. Materialize optional workspace archive (validated fail-closed against tar-slip / symlink / gzip bombs & 32 MiB budget).
  if (manifest?.workspaceArchiveSha256) {
    const archiveSha = manifest.workspaceArchiveSha256;
    const alreadyAccounted = blobBuffers.has(archiveSha);
    const archiveBuf = blobBuffers.get(archiveSha) ?? (await blobStore.get(archiveSha, { signal }))?.data;
    if (!archiveBuf) {
      return { ok: false, outcome: errorOutcome(`remote_cas_blob_missing:${archiveSha}`, 'workspace_archive_missing') };
    }
    const remainingBudget = MAX_TOTAL_MATERIALIZED_BYTES - totalMaterializedBytes;
    if (remainingBudget <= 0 || (!alreadyAccounted && archiveBuf.byteLength > remainingBudget)) {
      return {
        ok: false,
        outcome: inputTooLarge(totalMaterializedBytes + (alreadyAccounted ? 0 : archiveBuf.byteLength)),
      };
    }
    const isGzip = archiveBuf.byteLength >= 2 && archiveBuf[0] === 0x1f && archiveBuf[1] === 0x8b;
    const archivePath = path.join(turnDir, isGzip ? 'workspace.tar.gz' : 'workspace.tar');
    await fs.promises.writeFile(archivePath, archiveBuf, { mode: 0o600 });
    if (!acquiredWorkspace.created) {
      normalizeExtractedTreePermissionsSync(workspaceDir);
    }
    const validated = await assertSafeTarArchiveSync.async(archivePath, workspaceDir, {
      maxUncompressedBytes: remainingBudget,
      maxEntries: MAX_REMOTE_WORKSPACE_TAR_ENTRIES,
      signal,
    });
    await extractTarArchiveAsync(archivePath, workspaceDir, validated.isGzip, signal);
    try { await fs.promises.rm(archivePath, { force: true }); } catch { /* ignore */ }
    totalMaterializedBytes += alreadyAccounted
      ? validated.uncompressedBytes
      : Math.max(archiveBuf.byteLength, validated.uncompressedBytes);
    if (totalMaterializedBytes > MAX_TOTAL_MATERIALIZED_BYTES) {
      return { ok: false, outcome: inputTooLarge(totalMaterializedBytes) };
    }
  }

  // 2b. Materialize optional manifest files safely inside persistent `workspaceDir`.
  if (hasExplicitFileSnapshot && manifest?.files) {
    if (manifest.files.length > MAX_MANIFEST_FILES) {
      return {
        ok: false,
        outcome: errorOutcome(`remote_cas_too_many_files:${manifest.files.length}`, 'too_many_files'),
      };
    }
    const validatedManifestFiles: Array<{ file: ManifestFile; targetAbs: string }> = [];
    for (const f of manifest.files) {
      if (signal.aborted) break;
      const targetAbs = assertSafeRelativeWorkspacePath(f.path, workspaceDir);
      assertNotSymlinkChainSync(targetAbs, workspaceDir);
      validatedManifestFiles.push({ file: f, targetAbs });
    }
    const fetchedFileBlobs = await fetchMissingCasBlobsAsync(
      validatedManifestFiles.flatMap(({ file }) => (file.sha256 ? [file.sha256] : [])),
      blobBuffers,
      blobStore,
      signal,
    );
    const inputs: Array<{ targetAbs: string; fileBuf: Buffer; executable?: boolean }> = [];
    for (const { file: f, targetAbs } of validatedManifestFiles) {
      if (signal.aborted) break;
      let fileBuf: Buffer;
      if (f.sha256) {
        const resolved = blobBuffers.get(f.sha256) ?? fetchedFileBlobs?.get(f.sha256)?.data;
        if (!resolved) {
          return {
            ok: false,
            outcome: errorOutcome(`remote_cas_blob_missing:${f.sha256}`, 'manifest_file_blob_missing'),
          };
        }
        fileBuf = resolved;
      } else {
        fileBuf = Buffer.from(f.content ?? '', 'utf8');
      }
      totalMaterializedBytes += fileBuf.byteLength;
      if (totalMaterializedBytes > MAX_TOTAL_MATERIALIZED_BYTES) {
        return { ok: false, outcome: inputTooLarge(totalMaterializedBytes) };
      }
      inputs.push({ targetAbs, fileBuf, executable: f.executable });
    }
    if (signal.aborted) return { ok: false, outcome: abortOutcome() };
    // A truncated snapshot is a partial view of the persistent workspace.
    // Keep unlisted files so a later complete snapshot can reconcile them
    // and remote turns can continue editing omitted files safely.
    if (!acquiredWorkspace.created && !manifest.workspaceArchiveSha256 && !effectiveWorkspaceTruncation?.truncated) {
      pruneUnlistedWorkspaceFiles(workspaceDir, new Set(inputs.map((entry) => entry.targetAbs)));
    }
    for (const { targetAbs, fileBuf, executable } of inputs) {
      fs.mkdirSync(path.dirname(targetAbs), { recursive: true, mode: 0o700 });
      assertNotSymlinkChainSync(targetAbs, workspaceDir);
      let needsWrite = true;
      try {
        const st = fs.lstatSync(targetAbs);
        if (st.isFile() && st.size === fileBuf.byteLength) {
          const existingBuf = fs.readFileSync(targetAbs);
          if (computeSha256(existingBuf) === computeSha256(fileBuf)) {
            needsWrite = false;
          }
        }
      } catch { /* file does not exist yet */ }
      if (needsWrite) {
        fs.writeFileSync(targetAbs, fileBuf, { mode: 0o600 });
      }
      // Creation mode alone cannot override an existing archive entry or umask.
      if (process.platform !== 'win32' && executable !== undefined) {
        fs.chmodSync(targetAbs, executable ? 0o755 : 0o600);
      }
    }
  }

  return { ok: true, executionCwd, totalMaterializedBytes };
}

export type BuildPromptResult =
  | { ok: true; body: string; prompt: string; totalMaterializedBytes: number }
  | { ok: false; outcome: TurnExecutionOutcome };

export async function buildPromptAndAttachments(input: {
  turn: TurnAssignFrame;
  manifest: ParsedRemoteTurnManifest | null;
  orderedShas: readonly string[];
  blobBuffers: Map<string, Buffer>;
  blobStore: LocalCasBlobStore;
  acquiredWorkspace: AcquiredRemoteWorkspace;
  activeGitSync: GitSyncManifest | undefined;
  effectiveWorkspaceTruncation: WorkspaceTruncation | undefined;
  deliverablesDir: string | undefined;
  totalMaterializedBytes: number;
  signal: AbortSignal;
  errorOutcome: (error: string, exitAttribution: string) => TurnExecutionOutcome;
  inputTooLarge: (bytes: number) => TurnExecutionOutcome;
  abortOutcome: () => TurnExecutionOutcome;
}): Promise<BuildPromptResult> {
  const {
    turn,
    manifest,
    orderedShas,
    blobBuffers,
    blobStore,
    acquiredWorkspace,
    activeGitSync,
    effectiveWorkspaceTruncation,
    deliverablesDir,
    signal,
    errorOutcome,
    inputTooLarge,
    abortOutcome,
  } = input;
  let { totalMaterializedBytes } = input;

  // actionScope is audit metadata. Only actual task inputs may become the prompt.
  let promptBody = manifest?.prompt ?? '';
  if (!promptBody && orderedShas.length > 0) {
    const parts: string[] = [];
    let accBytes = 0;
    for (const sha of orderedShas) {
      const buf = blobBuffers.get(sha);
      if (sha === turn.inputManifestSha256 || !buf || buf.includes(0) || !isUtf8(buf)) continue;
      const remaining = MAX_INLINE_TEXT_PROMPT_BYTES - accBytes;
      if (remaining <= 0) break;
      const slice = buf.byteLength > remaining ? buf.subarray(0, remaining) : buf;
      parts.push(slice.toString('utf8'));
      accBytes += slice.byteLength;
    }
    promptBody = parts.join('\n\n').trim();
  }
  if (!promptBody) {
    return { ok: false, outcome: errorOutcome('remote_cas_missing_prompt', 'missing_prompt') };
  }

  // Persist turn attachments under the actor/session workspace root (outside `workspaceDir` so
  // artifact/git scans never touch them, and cleaned up automatically with workspace TTL / kill).
  const attachments = manifest?.attachments ?? [];
  const attachmentLines: string[] = [];
  if (attachments.length > 0) {
    ensureNonSymlinkDir(acquiredWorkspace.attachmentsDir, `workspace attachments ${acquiredWorkspace.workspaceKey}`);
  }
  const fetchedAttachments = await fetchMissingCasBlobsAsync(
    attachments.map((a) => a.sha256),
    blobBuffers,
    blobStore,
    signal,
  );
  for (const a of attachments) {
    if (signal.aborted) return { ok: false, outcome: abortOutcome() };
    const data = blobBuffers.get(a.sha256) ?? fetchedAttachments?.get(a.sha256)?.data;
    if (!data) throw new Error('remote_cas_attachment_missing');
    totalMaterializedBytes += data.length;
    if (totalMaterializedBytes > MAX_TOTAL_MATERIALIZED_BYTES) {
      return { ok: false, outcome: inputTooLarge(totalMaterializedBytes) };
    }
    const rawBase = path.win32.basename(a.name).replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120);
    const safeName = !rawBase || rawBase === '.' || rawBase === '..' ? 'attachment' : rawBase;
    const fileName = `${a.sha256.slice(0, 16)}-${safeName}`;
    const target = path.join(acquiredWorkspace.attachmentsDir, fileName);
    assertNotSymlinkChainSync(target, acquiredWorkspace.attachmentsDir);
    let needsWrite = true;
    try {
      const st = fs.lstatSync(target);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`remote_cas_symlink_denied: refusing non-file attachment target "${fileName}"`);
      }
      if (st.size === data.byteLength && computeSha256(fs.readFileSync(target)) === a.sha256) {
        needsWrite = false;
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (needsWrite) {
      fs.writeFileSync(target, data, { mode: 0o600 });
    }
    attachmentLines.push(`[${a.kind}: ${JSON.stringify(a.name)}] (${target})`);
  }
  const body = attachmentLines.length ? promptBody + '\n\n' + attachmentLines.join('\n') : promptBody;
  const truncationNotice =
    !activeGitSync && effectiveWorkspaceTruncation?.truncated
      ? formatWorkspaceTruncationNotice(effectiveWorkspaceTruncation)
      : undefined;
  const deliverablesNote = deliverablesDir && manifest?.deliverables
    ? `[Deliverables dir: ${deliverablesDir} — if a standalone deliverable file is requested, write it here (outside the code workspace) and cite deliverables/${manifest.deliverables.issueId}/<filename>]`
    : undefined;
  const prompt = [
    manifest?.systemPrompt?.trim(),
    truncationNotice,
    body,
    deliverablesNote,
    manifest?.deliverables?.truncated ? 'The deliverables snapshot is incomplete. Other files may exist on the host.' : undefined,
  ]
    .filter((part): part is string => Boolean(part))
    .join('\n\n');

  return { ok: true, body, prompt, totalMaterializedBytes };
}
