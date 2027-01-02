import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { estimateTokens } from '../../../platform/src/token-estimate.ts';
import type { NativeTranscriptReader } from '../../../platform/src/index.ts';
import {
  MAX_STEPS_DECOMPRESS_BYTES,
  formatOversizedTraceBlobPlaceholder,
  inspectOversizedTraceBlobAsync,
  isTraceBlobTooLargeError,
  isValidTraceSha256,
  readTrace,
  readTraceBlobAsync,
  resolveMetaSteps,
} from '../cas-ro.ts';
import { TRACE_TEXT_REF, type ContextSizes, type TraceStep, type TurnContextManifest } from '../turn-context.ts';
import { safeParseJson } from '../json.ts';
import { listTraceAnnotations, traceDeliveries, type TraceTurn, type TraceTurnHeader } from './turns.ts';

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

function cliSessionRows(db: DatabaseSync, header: TraceTurnHeader) {
  const sessionRow = db.prepare(`SELECT
      json_extract(meta,'$.agySessionId') AS agySessionId,
      json_extract(meta,'$.externalSessionId') AS externalSessionId,
      json_extract(meta,'$.conversationId') AS conversationId,
      json_extract(meta,'$.usageOwnerSessionId') AS usageOwnerSessionId
    FROM messages_meta WHERE id = ?`).get(header.messageId) as {
      agySessionId?: unknown; externalSessionId?: unknown; conversationId?: unknown; usageOwnerSessionId?: unknown;
    } | undefined;
  const sessionIds = [...new Set([
    sessionRow?.agySessionId, sessionRow?.externalSessionId, sessionRow?.conversationId, sessionRow?.usageOwnerSessionId,
  ].filter((value): value is string => typeof value === 'string' && value.trim().length > 0))];
  const placeholders = sessionIds.map(() => '?').join(',');
  const rows = sessionIds.length > 0
    ? db.prepare(`SELECT id, turn_id AS turnId, created_at AS createdAt,
        json_extract(meta,'$.contextManifestCasSha256') AS sha, json_extract(meta,'$.contextSummary.issueIds') AS issues
      FROM messages_meta
      WHERE actor_id = ? AND role = 'assistant' AND (created_at, rowid) < (?, (SELECT rowid FROM messages_meta WHERE id = ?))
        AND json_valid(meta) AND instr(meta, '"contextManifestCasSha256"') > 0
        AND (
          json_extract(meta,'$.agySessionId') IN (${placeholders}) OR
          json_extract(meta,'$.externalSessionId') IN (${placeholders}) OR
          json_extract(meta,'$.conversationId') IN (${placeholders}) OR
          json_extract(meta,'$.usageOwnerSessionId') IN (${placeholders})
        )
      ORDER BY created_at ASC, rowid ASC`).all(
        header.actorId, header.createdAt, header.messageId, ...sessionIds, ...sessionIds, ...sessionIds, ...sessionIds,
      ) as Array<{ id: string; turnId: string | null; createdAt: number; sha: string | null; issues: string | null; }>
    : db.prepare(`SELECT id, turn_id AS turnId, created_at AS createdAt,
        json_extract(meta,'$.contextManifestCasSha256') AS sha, json_extract(meta,'$.contextSummary.issueIds') AS issues
      FROM messages_meta
      WHERE actor_id = ? AND role = 'assistant' AND (created_at, rowid) < (?, (SELECT rowid FROM messages_meta WHERE id = ?))
        AND json_valid(meta) AND instr(meta, '"contextManifestCasSha256"') > 0
      ORDER BY created_at DESC, rowid DESC LIMIT 24`).all(header.actorId, header.createdAt, header.messageId) as Array<{
        id: string; turnId: string | null; createdAt: number; sha: string | null; issues: string | null;
      }>;
  return { rows, matched: sessionIds.length > 0 };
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
async function readManifest(
  db: DatabaseSync, tracesDir: string, manifestSha: string, refs: Array<Record<string, unknown>>,
): Promise<TurnContextManifest> {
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
  const raw = await load(manifestSha);
  const text = new Map<string, string>();
  const ids = [...allowed].filter((id): id is string => typeof id === 'string' && id !== manifestSha);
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
  return manifest;
}

interface TraceReadOptions {
  /** Scope deliveries and navigation, independently of the model context. */
  issueId?: string;
  /** Only published artifacts restrict the native session to one issue. */
  published?: boolean;
  /** Bulk reads must not expand the same history once per turn. */
  history?: 'full' | 'none' | 'refs' | ReadonlySet<string>;
  /** Owner-only callback for read-only recovery of retained provider JSONL. */
  nativeReader?: (info: TraceNativeSessionInfo) => NativeTranscriptReader | undefined;
}

const HISTORICAL_EMPTY_SIZES: ContextSizes = {
  system: { chars: 0, estimatedTokens: 0 }, memory: { chars: 0, estimatedTokens: 0 },
  handoff: { chars: 0, estimatedTokens: 0 }, world: { chars: 0, estimatedTokens: 0 },
  embed: { chars: 0, estimatedTokens: 0 }, history: { chars: 0, estimatedTokens: 0 },
};

function historicalManifest(db: DatabaseSync, tracesDir: string, header: TraceTurnHeader): TurnContextManifest | null {
  const row = db.prepare(`SELECT m.meta, m.summary, m.trace_id, a.model FROM messages_meta m LEFT JOIN actors a ON a.id=m.actor_id
    WHERE m.id = ? AND m.role = 'assistant' AND m.kind NOT IN ('note','compact','usage_watermark')`).get(header.messageId) as {
      meta?: unknown; summary?: unknown; trace_id?: unknown; model?: unknown;
    } | undefined;
  if (!row) return null;
  const parsed = safeParseJson<Record<string, unknown>>(typeof row.meta === 'string' ? row.meta : null, {});
  const rawSteps = resolveMetaSteps(parsed, tracesDir);
  const steps: TraceStep[] = Array.isArray(rawSteps) ? rawSteps.flatMap((value) => {
    if (!value || typeof value !== 'object') return [];
    const item = value as Record<string, unknown>;
    const kind = item.kind === 'thinking' ? 'thinking' : 'tool';
    return [{
      kind,
      ...(typeof item.ts === 'number' ? { ts: item.ts } : {}),
      ...(typeof item.endTs === 'number' ? { endTs: item.endTs } : {}),
      ...(typeof item.text === 'string' ? { text: item.text } : {}),
      ...(typeof item.toolName === 'string' ? { toolName: item.toolName } : {}),
      ...(typeof item.callId === 'string' ? { callId: item.callId } : {}),
      ...(item.input !== undefined ? { input: item.input } : {}),
      ...(item.output !== undefined ? { output: item.output } : {}),
      ...(typeof item.status === 'string' ? { status: item.status } : {}),
      ...(typeof item.exitCode === 'number' ? { exitCode: item.exitCode } : {}),
    } satisfies TraceStep];
  }) : [];
  const user = db.prepare(`SELECT summary, meta, trace_id FROM messages_meta
    WHERE actor_id = ? AND turn_id = ? AND role = 'user' ORDER BY created_at ASC, rowid ASC LIMIT 1`).get(
    header.actorId, header.turnId,
  ) as { summary?: unknown; meta?: unknown; trace_id?: unknown } | undefined;
  let userRow = user;
  if (!userRow) {
    const previous = db.prepare(`SELECT created_at FROM messages_meta
      WHERE actor_id = ? AND role = 'assistant' AND created_at < ?
      ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(header.actorId, header.createdAt) as { created_at?: number } | undefined;
    userRow = db.prepare(`SELECT summary, meta, trace_id FROM messages_meta
      WHERE actor_id = ? AND role = 'user' AND created_at <= ?
        AND (? IS NULL OR created_at > ?)
      ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(
      header.actorId, header.createdAt, previous?.created_at ?? null, previous?.created_at ?? 0,
    ) as typeof userRow;
  }
  const readHistoricalTrace = (traceId: unknown): string | null => {
    if (typeof traceId !== 'string' || !traceId) return null;
    try {
      const traced = readTrace(db, tracesDir, traceId);
      return traced.hit ? traced.content : null;
    } catch {
      return null;
    }
  };
  const inboxFallback = !userRow ? db.prepare(`SELECT payload FROM inbox
    WHERE target_actor_id = ? AND created_at <= ? AND kind IN ('message','report','issue_say')
    ORDER BY created_at DESC, seq DESC LIMIT 1`).get(header.actorId, header.createdAt) as { payload?: unknown } | undefined : undefined;
  const inboxPayload = safeParseJson<Record<string, unknown>>(typeof inboxFallback?.payload === 'string' ? inboxFallback.payload : null, {});
  const userMeta = safeParseJson<Record<string, unknown>>(typeof userRow?.meta === 'string' ? userRow.meta : null, {});
  const prompt = [userMeta.content, userMeta.text, readHistoricalTrace(userRow?.trace_id), userRow?.summary,
    inboxPayload.text, inboxPayload.body, inboxPayload.message].find((v): v is string => typeof v === 'string' && v.length > 0) ?? '';
  const response = [parsed.content, parsed.text, readHistoricalTrace(row.trace_id), row.summary].find((v): v is string => typeof v === 'string' && v.length > 0) ?? '';
  const historyChars = prompt.length;
  const sizes = { ...HISTORICAL_EMPTY_SIZES, history: { chars: historyChars, estimatedTokens: estimateTokens(prompt) } };
  const provider = [parsed.delegateProvider, parsed.agySessionId, parsed.externalSessionId, parsed.conversationId]
    .some((v) => typeof v === 'string' && v.length > 0);
  const model = typeof parsed.model === 'string' ? parsed.model : (typeof row.model === 'string' ? row.model : 'historical');
  return {
    version: 1,
    requests: [{
      mode: provider ? 'cli' : 'api', kind: 'main', model, at: header.createdAt,
      systemPrompt: null, memories: { block: null, included: [], excluded: [] }, compactHandoff: null,
      worldSnapshot: null, embeds: [], historyAndTools: { messages: prompt ? [{ role: 'user', content: prompt }] : [] },
      steps, response, sizes,
    }],
  };
}

export interface TraceNativeSessionInfo {
  sessionId: string;
  provider: string;
  runtimeId?: string;
  workDir?: string;
  delegate: boolean;
}

/** Only the owner detail endpoint supplies a reader. Take the persisted
 * session identity from the message, never from the URL or a CLI tool. */
async function attachRetainedNative(
  db: DatabaseSync,
  header: TraceTurnHeader,
  manifest: TurnContextManifest,
  getReader: TraceReadOptions['nativeReader'],
): Promise<void> {
  if (!getReader) return;
  const request = manifest.requests.findLast(item => item.mode === 'cli' && item.kind !== 'steer');
  if (!request || request.harness) return;
  const prompt = request.historyAndTools.messages.findLast(item => item.role === 'user')?.content;
  if (typeof prompt !== 'string' || !prompt) return;
  try {
    const row = db.prepare(`SELECT
        coalesce(
          nullif(trim(json_extract(meta,'$.agySessionId')),''),
          nullif(trim(json_extract(meta,'$.externalSessionId')),''),
          nullif(trim(json_extract(meta,'$.conversationId')),''),
          nullif(trim(json_extract(meta,'$.usageOwnerSessionId')),'')
        ) AS sessionId,
        coalesce(json_extract(meta,'$.continuationKey'),json_extract(meta,'$.delegateProvider'),
          CASE WHEN json_type(meta,'$.agySessionId')='text' OR instr(coalesce(json_extract(meta,'$.runtimeMode'),''),'agy')>0 THEN 'agy' END,
          json_extract(meta,'$.engine'),json_extract(meta,'$.driverId')) AS provider,
        json_extract(meta,'$.runtimeId') AS runtimeId, json_extract(meta,'$.workDir') AS workDir,
        json_type(meta,'$.delegateProvider')='text' AS delegate
      FROM messages_meta WHERE id=? AND actor_id=? AND json_valid(meta)`).get(header.messageId, header.actorId);
    if (typeof row?.sessionId !== 'string' || !row.sessionId || typeof row.provider !== 'string') return;
    const reader = getReader({
      sessionId: row.sessionId, provider: row.provider, delegate: Boolean(row.delegate),
      ...(typeof row.runtimeId === 'string' && row.runtimeId.trim() ? { runtimeId: row.runtimeId.trim() } : {}),
      ...(typeof row.workDir === 'string' && row.workDir.trim() ? { workDir: row.workDir.trim() } : {}),
    });
    // request.at is the dispatch time. The tools and response were recorded
    // *after* it, up to the assistant message commit.
    const snapshot = await reader?.(row.sessionId, prompt, undefined, { cutoff: header.createdAt });
    if (snapshot) request.harness = snapshot;
  } catch {
    // A missing or unreadable retained profile cannot invalidate a CAS trace.
  }
}

async function attachCliSession(db: DatabaseSync, tracesDir: string, turn: TraceTurn, options: TraceReadOptions) {
  const { rows, matched } = cliSessionRows(db, turn);
  const history = matched ? options.history ?? 'full' : 'none';
  const prior: NonNullable<TraceTurn['sessionHistory']> = [];
  const ids: string[] = [];
  let anchor: TraceManifestAnchor | undefined;
  for (const row of rows) {
    // Without reliable session metadata only the legacy system fallback is
    // available. Never infer a conversation from proximity in the actor log.
    if (options.published && options.issueId) {
      const issues: unknown = row.issues?.startsWith?.('[') ? JSON.parse(row.issues) : [];
      if (!Array.isArray(issues) || issues.length !== 1 || issues[0] !== options.issueId) {
        turn.sessionIncomplete = true;
        continue;
      }
    }
    if (history === 'refs') {
      // Static private exports keep the session turns as page-level records.
      // Record the ordered references here without copying every prior
      // manifest into each visible turn. The offline viewer resolves these
      // IDs back to the exported turn map.
      ids.push(row.id);
    } else if (typeof history !== 'string') {
      if (history.has(row.id)) ids.push(row.id);
      else turn.sessionIncomplete = true;
    }
    if (history === 'refs' || (history !== 'full' && anchor)) continue;
    try {
      if (!row.sha) throw new TraceUnavailableError();
      const refs = db.prepare('SELECT sha256 FROM trace_context_refs WHERE message_id=?').all(row.id);
      const manifest = await readManifest(db, tracesDir, row.sha, refs);
      const requests = manifest.requests.filter(req => req.mode === 'cli');
      if (!anchor && requests.some(req => req.kind === 'main' && (req.systemPrompt || req.memories?.block))) {
        anchor = { messageId: row.id, turnId: row.turnId ?? row.id, createdAt: row.createdAt, manifest };
      }
      if (history === 'full' && requests.length) {
        prior.push({ messageId: row.id, requests: requests.map(req => ({
          at: req.at, historyAndTools: { messages: req.historyAndTools.messages }, steps: req.steps, response: req.response,
          ...(!options.published && req.harness ? { harness: req.harness } : {}),
        })) });
      }
    } catch {
      // A single reclaimed or corrupt row must not hide later exchanges.
      turn.sessionIncomplete = true;
    }
  }
  if (anchor) turn.manifest = attachInheritedPrefix(turn.manifest, anchor);
  if (prior.length) turn.sessionHistory = prior;
  if (ids.length) turn.sessionMessageIds = ids;
  if (!matched || !anchor) turn.sessionIncomplete = true;
}

export async function readTraceTurn(
  db: DatabaseSync, tracesDir: string, header: TraceTurnHeader, options: TraceReadOptions = {},
): Promise<TraceTurn> {
  const deliveries = traceDeliveries(db, header, options.issueId);
  const base: TraceTurnHeader & Pick<TraceTurn, 'deliveries' | 'previousMessageId'> = { ...header };
  if (deliveries) base.deliveries = deliveries;
  if (!options.history || options.history === 'full') {
    // A deep link may lie outside page one. Never compare it with the newest
    // visible row or an intervening worker, even at equal timestamps.
    const previous = db.prepare(`SELECT id FROM messages_meta m
      WHERE actor_id = ? AND role = 'assistant' AND COALESCE(turn_id,id) <> ?
        AND (created_at,rowid) < (?,(SELECT rowid FROM messages_meta WHERE id=?))
        AND instr(meta, '"contextManifestCasSha256"') > 0 AND json_valid(meta)
        AND json_type(meta, '$.contextManifestCasSha256') = 'text'
        AND (json_extract(meta, '$.detailsReclaimed') = 1 OR EXISTS (
          SELECT 1 FROM trace_context_refs r WHERE r.message_id=m.id
            AND r.sha256=json_extract(m.meta,'$.contextManifestCasSha256')))
        AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(meta,'$.contextSummary.issueIds') j WHERE j.value=?))
      ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(
      header.actorId, header.turnId, header.createdAt, header.messageId, options.issueId ?? null, options.issueId ?? null,
    );
    if (typeof previous?.id === 'string') base.previousMessageId = previous.id;
  }
  const annotations = listTraceAnnotations(db, { messageId: header.messageId });
  const reclaimed = (): TraceTurn => ({
    ...base,
    detailsReclaimed: true,
    manifest: { version: 1, requests: [] },
    annotations,
  });
  if (header.detailsReclaimed) return reclaimed();
  if (!header.contextManifestCasSha256) {
    const manifest = historicalManifest(db, tracesDir, header);
    if (!manifest) throw new TraceUnavailableError();
    if (!options.published) await attachRetainedNative(db, header, manifest, options.nativeReader);
    return { ...base, manifest, annotations };
  }
  const refs = db.prepare('SELECT sha256 FROM trace_context_refs WHERE message_id=?').all(header.messageId);
  // The timeline and detail reads can straddle a committed quota sweep.
  if (!refs.length && db.prepare(`SELECT 1 FROM messages_meta WHERE id = ? AND json_valid(meta)
      AND json_extract(meta, '$.detailsReclaimed') = 1
      AND json_extract(meta, '$.contextManifestCasSha256') = ?`).get(header.messageId, header.contextManifestCasSha256)) {
    return reclaimed();
  }
  try {
    const manifest = await readManifest(db, tracesDir, header.contextManifestCasSha256, refs);
    if (!options.published) await attachRetainedNative(db, header, manifest, options.nativeReader);
    // Provider records can repeat arbitrary earlier tools and sibling prompts
    // without any issue identifiers. Never export them in a published trace.
    if (options.published) for (const req of manifest.requests) delete req.harness;
    const turn: TraceTurn = { ...base, manifest, annotations };
    if (manifest.requests.some(req => req.mode === 'cli' && req.kind === 'resume')) {
      await attachCliSession(db, tracesDir, turn, options);
    }
    return turn;
  } catch (error) {
    if (!(error instanceof TraceDetailsReclaimedError)) throw error;
    // A retained assistant summary is still useful after the diagnostic CAS
    // detail has been reclaimed by the byte quota. Keep the timeline row and
    // expose an explicit marker instead of failing the whole trace view.
    return reclaimed();
  }
}
