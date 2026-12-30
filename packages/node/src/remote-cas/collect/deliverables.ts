import fs from 'node:fs';
import path from 'node:path';
import {
  computeSha256,
  type LocalCasBlobStore,
  sleepWithAbort,
} from '../../blob-store.ts';
import { formatRemoteCasUploadError, isRetryableCasPushError } from '../../cas-http-client.ts';
import { sanitizeOutboundText } from '../../guardrails/index.ts';
import {
  DELIVERABLE_CHUNK_BYTES,
  DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES,
  DELIVERABLE_MAX_CHUNKS,
  DELIVERABLE_MAX_FILE_BYTES,
  DELIVERABLE_MAX_TOTAL_BYTES,
} from '../../protocol.ts';
import { MAX_FILES } from '../package.ts';
import {
  classifySkippedDeliverablePath,
  type CollectDeliverablesOptions,
  type CollectedDeliverables,
  type DeliverableArtifact,
  type DeliverableBases,
  describeArtifact,
} from './contracts.ts';
import {
  readVerifiedRegularFileSync,
  streamVerifiedRegularFileSync,
  walkWorkspaceFiles,
} from './workspace-walk.ts';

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
