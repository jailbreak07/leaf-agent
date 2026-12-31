import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { estimateTokens } from '../../../platform/src/token-estimate.ts';
import {
  MAX_STEPS_DECOMPRESS_BYTES,
  formatOversizedTraceBlobPlaceholder,
  inspectOversizedTraceBlobAsync,
  isTraceBlobTooLargeError,
  isValidTraceSha256,
  readTraceBlobAsync,
} from '../cas-ro.ts';
import { TRACE_TEXT_REF, type TurnContextManifest } from '../turn-context.ts';
import { listTraceAnnotations, type TraceTurn, type TraceTurnHeader } from './turns.ts';

export class TraceUnavailableError extends Error {
  constructor() { super('Trace data missing or corrupt'); }
}

class TraceDetailsReclaimedError extends Error {
  constructor() { super('Trace details reclaimed by CAS quota'); }
}

type TraceManifestAnchor = { messageId: string; turnId: string; createdAt: number; manifest: TurnContextManifest };

async function buildOversizedTracePlaceholder(
  db: DatabaseSync,
  tracesDir: string,
  sha256: string,
): Promise<string> {
  let bytes: number | undefined;
  let diskBytes: number | undefined;
  try {
    const inspected = await inspectOversizedTraceBlobAsync(tracesDir, sha256);
    if (inspected) {
      diskBytes = inspected.diskBytes;
      bytes = inspected.uncompressedBytes;
    }
  } catch {
    // Fall back to trace_index metadata or cap-only placeholder if header inspection fails.
  }
  if (bytes === undefined || diskBytes === undefined) {
    try {
      const row = db
        .prepare('SELECT bytes, compressed_bytes FROM trace_index WHERE sha256 = ? LIMIT 1')
        .get(sha256) as { bytes?: unknown; compressed_bytes?: unknown } | undefined;
      if (bytes === undefined && typeof row?.bytes === 'number' && Number.isFinite(row.bytes) && row.bytes > 0) {
        bytes = row.bytes;
      }
      if (
        diskBytes === undefined &&
        typeof row?.compressed_bytes === 'number' &&
        Number.isFinite(row.compressed_bytes) &&
        row.compressed_bytes > 0
      ) {
        diskBytes = row.compressed_bytes;
      }
    } catch {
      // trace_index lookup is best-effort fallback metadata.
    }
  }
  return formatOversizedTraceBlobPlaceholder({
    sha256,
    ...(bytes !== undefined ? { bytes } : {}),
    ...(diskBytes !== undefined ? { diskBytes } : {}),
    maxBytes: MAX_STEPS_DECOMPRESS_BYTES,
  });
}

/** Resolve the session's original CLI request before attaching inherited data
 * to a resume request. Session metadata gives us a direct indexed lookup, so a
 * long-running session does not lose its root after an arbitrary row window. */
async function findCliSessionAnchor(
  db: DatabaseSync,
  tracesDir: string,
  header: TraceTurnHeader,
): Promise<TraceManifestAnchor | null> {
  const sessionRow = db.prepare(`SELECT
      json_extract(meta,'$.agySessionId') AS agySessionId,
      json_extract(meta,'$.externalSessionId') AS externalSessionId,
      json_extract(meta,'$.conversationId') AS conversationId
    FROM messages_meta WHERE id = ?`).get(header.messageId) as {
      agySessionId?: unknown; externalSessionId?: unknown; conversationId?: unknown;
    } | undefined;
  const sessionIds = [...new Set([
    sessionRow?.agySessionId, sessionRow?.externalSessionId, sessionRow?.conversationId,
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0))];
  const rows = sessionIds.length > 0
    ? db.prepare(`SELECT id, turn_id AS turnId, created_at AS createdAt,
        json_extract(meta,'$.contextManifestCasSha256') AS sha
      FROM messages_meta
      WHERE actor_id = ? AND role = 'assistant' AND created_at <= ? AND id <> ?
        AND instr(meta, '"contextManifestCasSha256"') > 0
        AND (
          json_extract(meta,'$.agySessionId') IN (${sessionIds.map(() => '?').join(',')}) OR
          json_extract(meta,'$.externalSessionId') IN (${sessionIds.map(() => '?').join(',')}) OR
          json_extract(meta,'$.conversationId') IN (${sessionIds.map(() => '?').join(',')})
        )
      ORDER BY created_at ASC, rowid ASC`).all(
        header.actorId, header.createdAt, header.messageId, ...sessionIds, ...sessionIds, ...sessionIds,
      ) as Array<{ id: string; turnId: string | null; createdAt: number; sha: string | null; }>
    : db.prepare(`SELECT id, turn_id AS turnId, created_at AS createdAt,
        json_extract(meta,'$.contextManifestCasSha256') AS sha
      FROM messages_meta
      WHERE actor_id = ? AND role = 'assistant' AND created_at <= ?
        AND id <> ? AND instr(meta, '"contextManifestCasSha256"') > 0
      ORDER BY created_at DESC, rowid DESC LIMIT 24`).all(header.actorId, header.createdAt, header.messageId) as Array<{
        id: string; turnId: string | null; createdAt: number; sha: string | null;
      }>;
  for (const row of rows) {
    if (!isValidTraceSha256(String(row.sha ?? ''))) continue;
    try {
      const refs = db.prepare('SELECT sha256 FROM trace_context_refs WHERE message_id=?').all(String(row.id));
      const allowed = new Set(refs.map((ref) => String(ref.sha256)));
      if (!allowed.has(String(row.sha))) continue;
      const read = async (sha: string): Promise<string> => {
        if (!isValidTraceSha256(sha) || !allowed.has(sha)) throw new TraceUnavailableError();
        const body = await readTraceBlobAsync(tracesDir, sha);
        if (!body || createHash('sha256').update(body).digest('hex') !== sha) throw new TraceUnavailableError();
        return body.toString('utf8');
      };
      const raw = await read(String(row.sha));
      const text = new Map<string, string>();
      for (const sha of allowed) {
        if (sha === row.sha) continue;
        try {
          text.set(sha, await read(sha));
        } catch (err) {
          if (isTraceBlobTooLargeError(err)) {
            text.set(sha, await buildOversizedTracePlaceholder(db, tracesDir, sha));
          }
          /* otherwise candidate may be reclaimed */
        }
      }
      const manifest = JSON.parse(raw, (_key, value) => {
        if (typeof value !== 'string' || !value.startsWith(TRACE_TEXT_REF)) return value;
        return value.slice(TRACE_TEXT_REF.length).split('.').map((id) => text.get(id) ?? '').join('');
      }) as TurnContextManifest;
      const request = manifest?.requests?.find((item) => item.mode === 'cli' && item.kind === 'main' &&
        (Boolean(item.systemPrompt) || Boolean(item.memories?.block)));
      if (request) return {
        messageId: String(row.id), turnId: String(row.turnId ?? row.id), createdAt: Number(row.createdAt), manifest,
      };
    } catch {
      // A single reclaimed or malformed historical row must not hide later
      // valid anchors or make the trace endpoint fail.
    }
  }
  return null;
}

function attachInheritedPrefix(
  manifest: TurnContextManifest,
  anchor: TraceManifestAnchor,
): TurnContextManifest {
  const anchorRequest = anchor.manifest.requests.find((item) => item.mode === 'cli' && item.kind === 'main' &&
    (Boolean(item.systemPrompt) || Boolean(item.memories?.block)));
  if (!anchorRequest) return manifest;
  return {
    ...manifest,
    requests: manifest.requests.map((request) => {
      if (request.mode !== 'cli' || request.kind !== 'resume') return request;
      const missingSystem = !request.systemPrompt;
      const missingMemory = !request.memories?.block && request.memories?.included.length === 0;
      if (!missingSystem && !missingMemory) return request;
      const anchorSystemPrompt = anchorRequest.systemPrompt ?? '';
      const anchorMemoryBlock = anchorRequest.memories?.block ?? '';
      // Match TurnTrace.measureContext on Anchor Turn 1: subtract `<memory>`
      // from `systemPrompt` so memory bytes are never counted twice.
      const inheritedSystemText = missingSystem
        ? (anchorMemoryBlock ? anchorSystemPrompt.replace(anchorMemoryBlock, '') : anchorSystemPrompt)
        : '';
      const inheritedMemoryText = missingMemory ? anchorMemoryBlock : '';
      return {
        ...request,
        ...(missingSystem && anchorRequest.systemPrompt ? { inheritedSystemPrompt: anchorRequest.systemPrompt } : {}),
        ...(missingMemory && anchorRequest.memories ? { inheritedMemories: anchorRequest.memories } : {}),
        inheritedSizes: {
          system: { chars: inheritedSystemText.length, estimatedTokens: estimateTokens(inheritedSystemText) },
          memory: { chars: inheritedMemoryText.length, estimatedTokens: estimateTokens(inheritedMemoryText) },
        },
        inheritedFrom: {
          messageId: anchor.messageId, turnId: anchor.turnId, createdAt: anchor.createdAt,
        },
      };
    }),
  };
}

/** Verify membership and content before decoding. References are one level
 * deep, so even a tool returning a literal marker cannot read a second blob. */
export async function readTraceTurn(db: DatabaseSync, tracesDir: string, header: TraceTurnHeader): Promise<TraceTurn> {
  const annotations = listTraceAnnotations(db, { messageId: header.messageId });
  const reclaimed = (): TraceTurn => ({
    ...header,
    detailsReclaimed: true,
    manifest: { version: 1, requests: [] },
    annotations,
  });
  if (header.detailsReclaimed) return reclaimed();
  const refs = db.prepare('SELECT sha256 FROM trace_context_refs WHERE message_id=?').all(header.messageId);
  // The timeline and detail reads can straddle a committed quota sweep.
  if (!refs.length && db.prepare(`SELECT 1 FROM messages_meta WHERE id = ? AND json_valid(meta)
      AND json_extract(meta, '$.detailsReclaimed') = 1
      AND json_extract(meta, '$.contextManifestCasSha256') = ?`).get(header.messageId, header.contextManifestCasSha256)) {
    return reclaimed();
  }
  const allowed = new Set(refs.map(r => r.sha256));
  async function load(sha: string, opts?: { allowOversizedPlaceholder?: boolean }): Promise<string> {
    if (!isValidTraceSha256(sha) || !allowed.has(sha)) throw new TraceUnavailableError();
    let body: Buffer | undefined;
    try {
      body = await readTraceBlobAsync(tracesDir, sha);
    } catch (err) {
      if (opts?.allowOversizedPlaceholder && isTraceBlobTooLargeError(err)) {
        return await buildOversizedTracePlaceholder(db, tracesDir, sha);
      }
      // A present but unreadable or malformed blob is corruption. Only an
      // absent file is a quota-reclamation signal.
      throw new TraceUnavailableError();
    }
    if (body === undefined) throw new TraceDetailsReclaimedError();
    if (createHash('sha256').update(body).digest('hex') !== sha) throw new TraceUnavailableError();
    return body.toString('utf8');
  }
  try {
    const raw = await load(header.contextManifestCasSha256);
    const text = new Map<string, string>();
    const ids = [...allowed].filter((id): id is string => typeof id === 'string' && id !== header.contextManifestCasSha256);
    for (let i = 0; i < ids.length; i += 8) {
      await Promise.all(ids.slice(i, i + 8).map(async id => text.set(id, await load(id, { allowOversizedPlaceholder: true }))));
    }
    let manifest: TurnContextManifest;
    try {
      manifest = JSON.parse(raw, (_key, v) => {
        if (typeof v !== 'string' || !v.startsWith(TRACE_TEXT_REF)) return v;
        return v.slice(TRACE_TEXT_REF.length).split('.').map(id => {
          if (!text.has(id)) throw new TraceUnavailableError();
          return text.get(id);
        }).join('');
      }) as TurnContextManifest;
    } catch (error) {
      if (error instanceof TraceUnavailableError) throw error;
      throw new TraceUnavailableError();
    }
    if (manifest?.version !== 1 || !Array.isArray(manifest.requests)) throw new TraceUnavailableError();
    const needsAnchor = manifest.requests.some((request) => request.mode === 'cli' && request.kind === 'resume' &&
      (!request.systemPrompt || (!request.memories?.block && request.memories?.included.length === 0)));
    if (needsAnchor) {
      const anchor = await findCliSessionAnchor(db, tracesDir, header);
      if (anchor) manifest = attachInheritedPrefix(manifest, anchor);
    }
    return { ...header, manifest, annotations };
  } catch (error) {
    if (!(error instanceof TraceDetailsReclaimedError)) throw error;
    // A retained assistant summary is still useful after the diagnostic CAS
    // detail has been reclaimed by the byte quota. Keep the timeline row and
    // expose an explicit marker instead of failing the whole trace view.
    return reclaimed();
  }
}
