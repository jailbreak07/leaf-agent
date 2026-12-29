/**
 * Single-writer SQLite batch & async background 384d Int8 embedding indexer over `context_embeddings`
 * (B3+).
 *
 * - Incremental by `(doc_id, model, dims, content_hash)` — skips unchanged documents in O(1).
 * - Runs read-only WAL document scanning and embedding HTTP calls strictly OUTSIDE SQLite write
 *   locks (`BEGIN IMMEDIATE` / `GroupCommitQueue`), committing tiny micro-batches asynchronously
 *   (discipline: zero startup blocking, zero write-lock starvation, clean `AbortSignal` drain).
 * - Supports both local OpenAI-compatible (`/embeddings`, keyless on loopback) and Gemini-compatible
 *   (`:batchEmbedContents`) endpoints, plus custom injected batch embedders; strictly opt-in and
 *   zero-cost when absent.
 */

import { performance } from 'node:perf_hooks';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_EMBEDDING_DIMS,
  DEFAULT_EMBEDDING_MODEL,
  computeEmbeddingContentHash,
  extractCodeFileIndexSummary,
  isOwnerInboxMessage,
  quantizeFloat32ToInt8Blob,
} from '../../../platform/src/index.ts';
import {
  isLoopbackEmbeddingBaseUrl,
  openReadOnlyDb,
  type DenseEmbeddingProvider,
} from '../../../store/src/index.ts';
import {
  extractInboxIndexText,
  extractMessageMetaIndexText,
} from './search-index-writer.ts';

const DEFAULT_BATCH_SIZE = 32;
const DEFAULT_BACKGROUND_BATCH_SIZE = 16;
const DEFAULT_BACKGROUND_INTERVAL_MS = 60_000;
const DEFAULT_BACKGROUND_INITIAL_DELAY_MS = 5_000;
const DEFAULT_BACKGROUND_MAX_DOCS_PER_RUN = 128;
const DEFAULT_INDEXER_BATCH_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_DOC_CHARS = 4_096;
const MAX_CACHED_PENDING_BYTES = 16 * 1024 * 1024;

const WORKSPACE_EMBEDDING_PREFIXES = [
  'issue:',
  'note:',
  'inbox:',
  'deliverable:',
  'memory:',
] as const;

export interface ContextEmbeddingDocInput {
  readonly docId: string;
  readonly text: string;
}

export type BatchEmbedderFn = (
  texts: readonly string[],
  opts: {
    readonly model: string;
    readonly dims: number;
    readonly signal?: AbortSignal;
  },
) => Promise<readonly ArrayLike<number>[]>;

export interface ContextEmbeddingBatchIndexOptions {
  readonly provider?: DenseEmbeddingProvider;
  readonly model?: string;
  readonly dims?: number;
  readonly batchSize?: number;
  /** Optional cap on pending documents embedded in a single pass (remaining docs are picked up on the next run). */
  readonly maxDocsPerRun?: number;
  /** Optional custom batch embedder (required unless provider + apiBaseUrl/credentials are configured). */
  readonly embedBatch?: BatchEmbedderFn;
  readonly apiKey?: string;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  /** Additional explicit documents (e.g. code files indexed with full-file exported symbols). */
  readonly extraDocs?: readonly ContextEmbeddingDocInput[];
  /** When true, skips scanning SQLite base tables and only indexes `extraDocs`. */
  readonly extraDocsOnly?: boolean;
  /** When true, removes orphaned `context_embeddings` rows for `(model, dims)` strictly within the prefixes scanned during this pass. */
  readonly pruneOrphans?: boolean;
  /** Optional explicit `doc_id` prefixes (e.g. `['code_file:']`) eligible for `pruneOrphans`. */
  readonly prunePrefixes?: readonly string[];
  /** Optional per-batch timeout in ms for `embedBatch` (default: 15,000ms in background indexer; `0` disables). */
  readonly batchTimeoutMs?: number;
  /** Optional max character count per document text sent to the embedder (default: 4096). */
  readonly maxDocChars?: number;
  /** Optional read-only DB scope provider so workspace scanning runs on a separate WAL RO handle and closes BEFORE network I/O. */
  readonly withReadDb?: <T>(fn: (readDb: DatabaseSync) => T) => T;
  /** Optional serialized write-batch executor (e.g. `GroupCommitQueue.enqueue`) to commit micro-batches without direct `BEGIN IMMEDIATE`. */
  readonly writeBatch?: (fn: (writeDb: DatabaseSync) => void) => Promise<void> | void;
  /** Optional abort signal for clean cancellation between batches and during HTTP embedding calls. */
  readonly signal?: AbortSignal;
  /** When true, yields to the event loop between micro-batches so live RPCs and timers are never starved. */
  readonly yieldBetweenBatches?: boolean;
  /** Optional incremental watermark from the prior completed run for O(1) zero-change skip and delta-only scanning. */
  readonly previousWatermark?: WorkspaceEmbeddingWatermark | null;
  /** Optional callback receiving the updated watermark after a completed pass (or `null` if invalidated). */
  readonly onWatermarkUpdate?: (watermark: WorkspaceEmbeddingWatermark | null) => void;
  /** Optional env override (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv;
}

export interface TableCountRowidTsFingerprint {
  readonly count: number;
  readonly maxRowid: number;
  readonly maxTs: number;
}

export interface DeliverablesTableFingerprint {
  readonly count: number;
  readonly maxRowid: number;
  readonly maxAt: number;
  readonly maxContentMtime: number;
}

export interface InboxTableFingerprint {
  readonly count: number;
  readonly maxSeq: number;
}

export interface EmbeddingsTableFingerprint {
  readonly count: number;
  readonly inboxCount: number;
  readonly maxUpdatedAt: number;
}

export interface PendingEmbeddingDoc {
  readonly docId: string;
  readonly text: string;
  readonly contentHash: string;
}

interface WorkspaceCorpusSnapshot {
  readonly issues: TableCountRowidTsFingerprint;
  readonly notes: TableCountRowidTsFingerprint;
  readonly inbox: InboxTableFingerprint;
  readonly deliverables: DeliverablesTableFingerprint;
  readonly syncIssueSeq: number;
  readonly syncMessageSeq: number;
  readonly embeddings: EmbeddingsTableFingerprint;
}

export interface WorkspaceEmbeddingWatermark extends WorkspaceCorpusSnapshot {
  readonly model: string;
  readonly dims: number;
  readonly maxDocChars: number;
  readonly extraDocsSignature: string;
  readonly corpusDocCount: number;
  readonly pendingDocs?: readonly PendingEmbeddingDoc[];
  readonly pendingTruncated?: boolean;
}

export interface ContextEmbeddingBatchIndexResult {
  readonly model: string;
  readonly dims: number;
  readonly scanned: number;
  readonly hashedDocs: number;
  readonly scanMode: 'full' | 'incremental' | 'noop';
  readonly indexed: number;
  readonly skippedUnchanged: number;
  readonly remainingPending: number;
  readonly pruned: number;
  readonly batches: number;
  readonly aborted: boolean;
}

export interface ContextEmbeddingBackgroundIndexerOptions {
  readonly enabled?: boolean;
  readonly provider?: DenseEmbeddingProvider;
  readonly model?: string;
  readonly dims?: number;
  readonly apiKey?: string;
  readonly apiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly embedBatch?: BatchEmbedderFn;
  readonly intervalMs?: number;
  readonly initialDelayMs?: number;
  readonly batchSize?: number;
  readonly maxDocsPerRun?: number;
  readonly batchTimeoutMs?: number;
  readonly pruneOrphans?: boolean;
  readonly prunePrefixes?: readonly string[];
  readonly maxDocChars?: number;
  readonly extraDocs?: readonly ContextEmbeddingDocInput[];
  readonly extraDocsOnly?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

export interface ContextEmbeddingIndexerMetrics {
  readonly enabled: boolean;
  readonly inFlight: boolean;
  readonly runs: number;
  readonly fullScans: number;
  readonly incrementalRuns: number;
  readonly noopSkips: number;
  readonly errors: number;
  readonly indexed: number;
  readonly skippedUnchanged: number;
  readonly pruned: number;
  readonly lastRunAt: number | null;
  readonly lastElapsedMs: number | null;
  readonly lastError: string | null;
}

export function upsertContextEmbeddingInTx(
  db: DatabaseSync,
  entry: {
    readonly docId: string;
    readonly model?: string;
    readonly dims?: number;
    readonly contentHash: string;
    readonly vector: ArrayLike<number> | Uint8Array;
    readonly updatedAt?: number;
  },
): void {
  const model = entry.model ?? DEFAULT_EMBEDDING_MODEL;
  const dims = entry.dims ?? DEFAULT_EMBEDDING_DIMS;
  const blob =
    entry.vector instanceof Uint8Array
      ? entry.vector
      : quantizeFloat32ToInt8Blob(entry.vector);
  const updatedAt = entry.updatedAt ?? Date.now();
  db.prepare(
    `INSERT INTO context_embeddings (doc_id, model, dims, content_hash, vec_int8_blob, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(doc_id) DO UPDATE SET
       model = excluded.model,
       dims = excluded.dims,
       content_hash = excluded.content_hash,
       vec_int8_blob = excluded.vec_int8_blob,
       updated_at = excluded.updated_at`,
  ).run(entry.docId, model, dims, entry.contentHash, blob, updatedAt);
}

export function deleteContextEmbeddingInTx(db: DatabaseSync, docId: string): number {
  const res = db.prepare(`DELETE FROM context_embeddings WHERE doc_id = ?`).run(docId);
  return Number(res.changes ?? 0);
}

/**
 * Builds a `ContextEmbeddingDocInput` for a source code file using full-file exported symbol
 * extraction so leading >3.2KB import blocks never starve code embeddings.
 */
export function buildCodeFileEmbeddingDoc(
  filePath: string,
  sourceText: string,
): ContextEmbeddingDocInput {
  const summary = extractCodeFileIndexSummary(filePath, sourceText);
  return {
    docId: `code_file:${summary.filePath}`,
    text: summary.summaryText,
  };
}

function validateHttpIndexerBaseUrl(rawBaseUrl: string, label: string): string {
  const baseUrl = rawBaseUrl.trim().replace(/\/+$/, '');
  if (!baseUrl) {
    throw new Error(`${label} requires a non-empty http(s) apiBaseUrl`);
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`${label} received invalid apiBaseUrl`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} requires an http: or https: apiBaseUrl (got ${parsed.protocol})`);
  }
  return baseUrl;
}

function assertNoRedirectResponse(res: Response, label: string): void {
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    throw new Error(`${label} rejected HTTP redirect (${res.status || res.type})`);
  }
}

/**
 * Calls an operator-configured OpenAI-compatible `/embeddings` endpoint (e.g. local Ollama,
 * llama.cpp server, HuggingFace TEI, or vLLM) for offline/background batch indexing.
 * Enforces `http:`/`https:` scheme, trimmed API key fail-closed on non-loopback hosts,
 * `redirect: 'manual'`, and strict `0..N-1` index bijection validation.
 */
export async function fetchOpenAiBatchEmbeddings(
  texts: readonly string[],
  opts: {
    readonly apiKey?: string | null;
    readonly model: string;
    readonly dims: number;
    readonly apiBaseUrl: string;
    readonly signal?: AbortSignal;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<Float32Array[]> {
  if (texts.length === 0) return [];
  const baseUrl = validateHttpIndexerBaseUrl(opts.apiBaseUrl, 'fetchOpenAiBatchEmbeddings');
  const apiKey = (opts.apiKey ?? '').trim();
  if (!apiKey && !isLoopbackEmbeddingBaseUrl(baseUrl)) {
    throw new Error('fetchOpenAiBatchEmbeddings requires apiKey for non-loopback apiBaseUrl');
  }
  const url = baseUrl.endsWith('/embeddings') ? baseUrl : `${baseUrl}/embeddings`;
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('fetch is unavailable for OpenAI-compatible embeddings');
  }

  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const res = await fetchFn(url, {
    method: 'POST',
    headers,
    redirect: 'manual',
    body: JSON.stringify({
      model: opts.model,
      input: texts,
      dimensions: opts.dims,
    }),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  assertNoRedirectResponse(res, 'OpenAI-compatible embeddings');
  if (!res.ok) {
    throw new Error(`OpenAI-compatible embeddings HTTP ${res.status}`);
  }
  const body = (await res.json()) as {
    data?: Array<{ index?: unknown; embedding?: unknown }>;
  };
  if (!Array.isArray(body?.data) || body.data.length !== texts.length) {
    throw new Error(`OpenAI-compatible embeddings returned unexpected embedding count`);
  }

  const allOmitIndex = body.data.every((item) => item?.index === undefined);
  let ordered: Array<{ index: number; embedding: unknown }>;
  if (allOmitIndex) {
    ordered = body.data.map((item, idx) => ({ index: idx, embedding: item?.embedding }));
  } else {
    ordered = new Array<{ index: number; embedding: unknown }>(texts.length);
    const seenIndices = new Set<number>();
    for (const item of body.data) {
      const idx = item?.index;
      if (
        typeof idx !== 'number' ||
        !Number.isInteger(idx) ||
        idx < 0 ||
        idx >= texts.length ||
        seenIndices.has(idx)
      ) {
        throw new Error(
          `OpenAI-compatible embeddings returned invalid or duplicate batch index (${String(idx)})`,
        );
      }
      seenIndices.add(idx);
      ordered[idx] = { index: idx, embedding: item?.embedding };
    }
    for (let idx = 0; idx < texts.length; idx += 1) {
      if (!ordered[idx] || ordered[idx]!.index !== idx) {
        throw new Error(`OpenAI-compatible embeddings missing batch index ${idx}`);
      }
    }
  }

  return ordered.map((item, idx) => {
    const vals = item.embedding;
    if (!Array.isArray(vals) || vals.length !== opts.dims) {
      throw new Error(`Invalid embedding dimensions at batch index ${idx} (expected ${opts.dims})`);
    }
    const out = new Float32Array(opts.dims);
    for (let j = 0; j < opts.dims; j += 1) {
      const v = Number(vals[j]);
      if (!Number.isFinite(v)) {
        throw new Error(`Non-finite embedding value at batch index ${idx}, dim ${j}`);
      }
      out[j] = v;
    }
    return out;
  });
}

/**
 * Calls an operator-configured Gemini-compatible `batchEmbedContents` endpoint
 * (e.g. `gemini-embedding-001`, 384d MRL) for offline/background indexing.
 * Enforces `http:`/`https:` scheme, non-empty `apiKey`, and `redirect: 'manual'`.
 */
export async function fetchGeminiBatchEmbeddings(
  texts: readonly string[],
  opts: {
    readonly apiKey: string;
    readonly model: string;
    readonly dims: number;
    readonly apiBaseUrl: string;
    readonly signal?: AbortSignal;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<Float32Array[]> {
  if (texts.length === 0) return [];
  const baseUrl = validateHttpIndexerBaseUrl(opts.apiBaseUrl, 'fetchGeminiBatchEmbeddings');
  const apiKey = (opts.apiKey ?? '').trim();
  if (!apiKey) {
    throw new Error('fetchGeminiBatchEmbeddings requires a non-empty apiKey');
  }
  const modelPath = opts.model.startsWith('models/') ? opts.model : `models/${opts.model}`;
  const url = `${baseUrl}/${modelPath}:batchEmbedContents`;
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('fetch is unavailable for Gemini batchEmbedContents');
  }

  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    redirect: 'manual',
    body: JSON.stringify({
      requests: texts.map((text) => ({
        model: modelPath,
        taskType: 'RETRIEVAL_DOCUMENT',
        outputDimensionality: opts.dims,
        content: { parts: [{ text }] },
      })),
    }),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  assertNoRedirectResponse(res, 'Gemini batchEmbedContents');
  if (!res.ok) {
    throw new Error(`Gemini batchEmbedContents HTTP ${res.status}`);
  }
  const body = (await res.json()) as {
    embeddings?: Array<{ values?: unknown }>;
  };
  if (!Array.isArray(body?.embeddings) || body.embeddings.length !== texts.length) {
    throw new Error(`Gemini batchEmbedContents returned unexpected embedding count`);
  }
  return body.embeddings.map((item, idx) => {
    const vals = item?.values;
    if (!Array.isArray(vals) || vals.length !== opts.dims) {
      throw new Error(`Invalid embedding dimensions at batch index ${idx} (expected ${opts.dims})`);
    }
    const out = new Float32Array(opts.dims);
    for (let j = 0; j < opts.dims; j += 1) {
      const v = Number(vals[j]);
      if (!Number.isFinite(v)) {
        throw new Error(`Non-finite embedding value at batch index ${idx}, dim ${j}`);
      }
      out[j] = v;
    }
    return out;
  });
}

function computeExtraDocsSignature(
  extraDocs: readonly ContextEmbeddingDocInput[] | undefined,
  maxDocChars: number,
): string {
  if (!extraDocs || extraDocs.length === 0) return '';
  const parts: string[] = [];
  for (const d of extraDocs) {
    if (!d.docId || !d.text.trim()) continue;
    parts.push(`${d.docId}\0${d.text.slice(0, maxDocChars)}`);
  }
  return parts.length === 0 ? '' : computeEmbeddingContentHash(parts.join('\u001e'));
}

function readEmbeddingsFingerprint(
  db: DatabaseSync,
  model: string,
  dims: number,
): EmbeddingsTableFingerprint {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), 0) AS max_updated_at
       FROM context_embeddings
       WHERE model = ? AND dims = ?`,
    )
    .get(model, dims) as { cnt: number; max_updated_at: number } | undefined;
  const inboxRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM context_embeddings
       WHERE doc_id >= 'inbox:' AND doc_id < 'inbox;' AND model = ? AND dims = ?`,
    )
    .get(model, dims) as { cnt: number } | undefined;
  return {
    count: Number(row?.cnt ?? 0),
    inboxCount: Number(inboxRow?.cnt ?? 0),
    maxUpdatedAt: Number(row?.max_updated_at ?? 0),
  };
}

function readWorkspaceCorpusSnapshot(
  db: DatabaseSync,
  model: string,
  dims: number,
): WorkspaceCorpusSnapshot {
  const issuesRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(MAX(rowid), 0) AS max_rowid, COALESCE(MAX(updated_at), 0) AS max_ts
       FROM issues`,
    )
    .get() as { cnt: number; max_rowid: number; max_ts: number } | undefined;
  const notesRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(MAX(rowid), 0) AS max_rowid, COALESCE(MAX(created_at), 0) AS max_ts
       FROM messages_meta
       WHERE kind = 'note'`,
    )
    .get() as { cnt: number; max_rowid: number; max_ts: number } | undefined;
  const inboxRow = db
    .prepare(`SELECT COUNT(*) AS cnt, COALESCE(MAX(seq), 0) AS max_seq FROM inbox`)
    .get() as { cnt: number; max_seq: number } | undefined;
  // Separate covering-index / B-tree-endpoint queries so idle ticks never full-scan `deliverables` heap pages.
  const delivCntRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM deliverables`)
    .get() as { cnt: number } | undefined;
  const delivMaxRowidRow = db
    .prepare(`SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM deliverables`)
    .get() as { max_rowid: number } | undefined;
  const delivMaxAtRow = db
    .prepare(`SELECT COALESCE(MAX(at), 0) AS max_at FROM deliverables`)
    .get() as { max_at: number } | undefined;
  const delivMaxMtimeRow = db
    .prepare(
      `SELECT COALESCE(MAX(content_mtime), 0) AS max_mtime
       FROM deliverables
       WHERE content_mtime IS NOT NULL`,
    )
    .get() as { max_mtime: number } | undefined;

  const stmtSyncMax = db.prepare(
    `SELECT COALESCE(MAX(seq), 0) AS max_seq FROM sync_actions WHERE entity_type = ?`,
  );
  const syncIssueSeq = Number(
    (stmtSyncMax.get('issue') as { max_seq: number } | undefined)?.max_seq ?? 0,
  );
  const syncMessageSeq = Number(
    (stmtSyncMax.get('message') as { max_seq: number } | undefined)?.max_seq ?? 0,
  );

  return {
    issues: {
      count: Number(issuesRow?.cnt ?? 0),
      maxRowid: Number(issuesRow?.max_rowid ?? 0),
      maxTs: Number(issuesRow?.max_ts ?? 0),
    },
    notes: {
      count: Number(notesRow?.cnt ?? 0),
      maxRowid: Number(notesRow?.max_rowid ?? 0),
      maxTs: Number(notesRow?.max_ts ?? 0),
    },
    inbox: {
      count: Number(inboxRow?.cnt ?? 0),
      maxSeq: Number(inboxRow?.max_seq ?? 0),
    },
    deliverables: {
      count: Number(delivCntRow?.cnt ?? 0),
      maxRowid: Number(delivMaxRowidRow?.max_rowid ?? 0),
      maxAt: Number(delivMaxAtRow?.max_at ?? 0),
      maxContentMtime: Number(delivMaxMtimeRow?.max_mtime ?? 0),
    },
    syncIssueSeq,
    syncMessageSeq,
    embeddings: readEmbeddingsFingerprint(db, model, dims),
  };
}

function sameCountRowidTs(
  a: TableCountRowidTsFingerprint,
  b: TableCountRowidTsFingerprint,
): boolean {
  return a.count === b.count && a.maxRowid === b.maxRowid && a.maxTs === b.maxTs;
}

function sameDeliverablesFp(
  a: DeliverablesTableFingerprint,
  b: DeliverablesTableFingerprint,
): boolean {
  return (
    a.count === b.count &&
    a.maxRowid === b.maxRowid &&
    a.maxAt === b.maxAt &&
    a.maxContentMtime === b.maxContentMtime
  );
}

function selectChangedSyncEntityIds(
  db: DatabaseSync,
  entityType: string,
  prevSeq: number,
  currSeq: number,
): string[] {
  if (currSeq <= prevSeq) return [];
  const rows = db
    .prepare(
      `SELECT DISTINCT entity_id
       FROM sync_actions
       WHERE entity_type = ? AND seq > ? AND seq <= ?`,
    )
    .all(entityType, prevSeq, currSeq) as Array<{ entity_id: string }>;
  return rows.map((r) => r.entity_id).filter(Boolean);
}

function collectIncrementalWorkspaceEmbeddingDocs(
  db: DatabaseSync,
  maxDocChars: number,
  prev: WorkspaceEmbeddingWatermark,
  curr: WorkspaceCorpusSnapshot,
  changed: {
    readonly issues: boolean;
    readonly notes: boolean;
    readonly inbox: boolean;
    readonly deliverables: boolean;
  },
): ContextEmbeddingDocInput[] {
  const docs: ContextEmbeddingDocInput[] = [];
  const seenDocIds = new Set<string>();
  const pushDoc = (docId: string, text: string) => {
    if (!text || seenDocIds.has(docId)) return;
    seenDocIds.add(docId);
    docs.push({ docId, text });
  };

  // 1. Issues delta
  if (changed.issues) {
    const appendIssue = (r: { id: string; title: string; body: string }) => {
      const text = `${r.id} ${r.title ?? ''}\n${r.body ?? ''}`.trim().slice(0, maxDocChars);
      pushDoc(`issue:${r.id}`, text);
    };
    for (const raw of db
      .prepare(
        `SELECT id, title, body
         FROM issues
         WHERE rowid > ? OR updated_at > ?
         ORDER BY rowid ASC`,
      )
      .iterate(prev.issues.maxRowid, prev.issues.maxTs)) {
      appendIssue(raw as { id: string; title: string; body: string });
    }
    const syncIssueIds = selectChangedSyncEntityIds(db, 'issue', prev.syncIssueSeq, curr.syncIssueSeq);
    const missingIssueIds = syncIssueIds.filter((id) => !seenDocIds.has(`issue:${id}`));
    const CHUNK = 200;
    for (let i = 0; i < missingIssueIds.length; i += CHUNK) {
      const chunk = missingIssueIds.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      for (const raw of db
        .prepare(`SELECT id, title, body FROM issues WHERE id IN (${placeholders})`)
        .iterate(...chunk)) {
        appendIssue(raw as { id: string; title: string; body: string });
      }
    }
  }

  // 2. Notes delta (`messages_meta` where kind = 'note')
  if (changed.notes) {
    const appendNote = (r: { id: string; role: string; kind: string; summary: string; meta: string }) => {
      const { indexable, text } = extractMessageMetaIndexText(r.role, r.kind, r.summary, r.meta);
      if (indexable && text) {
        pushDoc(`note:${r.id}`, `${r.id} ${text}`.slice(0, maxDocChars));
      }
    };
    for (const raw of db
      .prepare(
        `SELECT id, role, kind, summary, meta
         FROM messages_meta
         WHERE kind = 'note' AND (rowid > ? OR created_at > ?)
         ORDER BY rowid ASC`,
      )
      .iterate(prev.notes.maxRowid, prev.notes.maxTs)) {
      appendNote(raw as { id: string; role: string; kind: string; summary: string; meta: string });
    }
    const syncMsgIds = selectChangedSyncEntityIds(db, 'message', prev.syncMessageSeq, curr.syncMessageSeq);
    const missingMsgIds = syncMsgIds.filter((id) => !seenDocIds.has(`note:${id}`));
    const CHUNK = 200;
    for (let i = 0; i < missingMsgIds.length; i += CHUNK) {
      const chunk = missingMsgIds.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(', ');
      for (const raw of db
        .prepare(
          `SELECT id, role, kind, summary, meta
           FROM messages_meta
           WHERE kind = 'note' AND id IN (${placeholders})`,
        )
        .iterate(...chunk)) {
        appendNote(raw as { id: string; role: string; kind: string; summary: string; meta: string });
      }
    }
  }

  // 3. Inbox delta (strictly append-only by PK `seq > prev.inbox.maxSeq`)
  if (changed.inbox && curr.inbox.maxSeq > prev.inbox.maxSeq) {
    for (const raw of db
      .prepare(
        `SELECT seq, sender_id, ref_id, kind, payload
         FROM inbox
         WHERE seq > ?
           AND kind NOT IN ('idle_sweep', 'issue.read')
           AND (NOT json_valid(payload) OR COALESCE(json_extract(payload, '$.cc'), 0) != 1)
         ORDER BY seq ASC`,
      )
      .iterate(prev.inbox.maxSeq)) {
      const r = raw as {
        seq: number;
        sender_id: string;
        ref_id: string | null;
        kind: string;
        payload: string;
      };
      const { indexable, text } = extractInboxIndexText(r.kind, r.payload);
      if (indexable && text) {
        const prefix = [
          r.ref_id ?? '',
          isOwnerInboxMessage({ senderId: r.sender_id, kind: r.kind }) ? 'owner' : '',
        ]
          .filter(Boolean)
          .join(' ');
        pushDoc(`inbox:${r.seq}`, `${prefix ? `${prefix} ` : ''}${text}`.slice(0, maxDocChars));
      }
    }
  }

  // 4. Deliverables delta (canonical earliest row per changed `file_path`)
  if (changed.deliverables) {
    const seenDeliv = new Set<string>();
    for (const raw of db
      .prepare(
        `SELECT file_path, file_name, source_id, title, content_excerpt
         FROM deliverables
         WHERE file_path IN (
           SELECT DISTINCT file_path
           FROM deliverables
           WHERE rowid > ? OR at > ? OR content_mtime > ?
         )
         ORDER BY rowid ASC`,
      )
      .iterate(prev.deliverables.maxRowid, prev.deliverables.maxAt, prev.deliverables.maxContentMtime)) {
      const r = raw as {
        file_path: string;
        file_name: string;
        source_id: string;
        title: string;
        content_excerpt: string | null;
      };
      if (!r.file_path || seenDeliv.has(r.file_path)) continue;
      seenDeliv.add(r.file_path);
      const text = [r.source_id, r.title, r.file_name, r.content_excerpt ?? '']
        .filter(Boolean)
        .join('\n')
        .trim()
        .slice(0, maxDocChars);
      pushDoc(`deliverable:${r.file_path}`, text);
    }
  }

  return docs;
}

function filterLivePendingInboxDocs(
  db: DatabaseSync,
  pending: readonly PendingEmbeddingDoc[],
): PendingEmbeddingDoc[] {
  const inboxSeqs: number[] = [];
  for (const item of pending) {
    if (item.docId.startsWith('inbox:')) {
      const seq = Number(item.docId.slice(6));
      if (Number.isInteger(seq) && seq > 0) inboxSeqs.push(seq);
    }
  }
  if (inboxSeqs.length === 0) return [...pending];
  const liveSeqs = new Set<number>();
  const CHUNK = 200;
  for (let i = 0; i < inboxSeqs.length; i += CHUNK) {
    const chunk = inboxSeqs.slice(i, i + CHUNK);
    const placeholders = chunk.map(() => '?').join(', ');
    for (const raw of db
      .prepare(`SELECT seq FROM inbox WHERE seq IN (${placeholders})`)
      .iterate(...chunk)) {
      liveSeqs.add(Number((raw as { seq: number }).seq));
    }
  }
  return pending.filter((item) => {
    if (!item.docId.startsWith('inbox:')) return true;
    const seq = Number(item.docId.slice(6));
    return liveSeqs.has(seq);
  });
}

function slicePendingDocsForCache(
  remaining: readonly PendingEmbeddingDoc[],
  alreadyTruncated: boolean,
): { pendingDocs: PendingEmbeddingDoc[]; pendingTruncated: boolean } {
  const out: PendingEmbeddingDoc[] = [];
  let bytes = 0;
  let truncated = alreadyTruncated;
  for (const item of remaining) {
    const itemBytes = item.docId.length + item.text.length + item.contentHash.length + 64;
    if (out.length > 0 && bytes + itemBytes > MAX_CACHED_PENDING_BYTES) {
      truncated = true;
      break;
    }
    out.push(item);
    bytes += itemBytes;
  }
  return { pendingDocs: out, pendingTruncated: truncated };
}

function loadExistingHashesForDocIds(
  db: DatabaseSync,
  model: string,
  dims: number,
  docIds: readonly string[],
): Map<string, string> {
  const existingHashes = new Map<string, string>();
  const CHUNK = 200;
  for (let i = 0; i < docIds.length; i += CHUNK) {
    const chunk = docIds.slice(i, i + CHUNK);
    const placeholders = chunk.map(() => '?').join(', ');
    for (const raw of db
      .prepare(
        `SELECT doc_id, content_hash
         FROM context_embeddings
         WHERE model = ? AND dims = ? AND doc_id IN (${placeholders})`,
      )
      .iterate(model, dims, ...chunk)) {
      const r = raw as { doc_id: string; content_hash: string };
      existingHashes.set(r.doc_id, r.content_hash);
    }
  }
  return existingHashes;
}

function collectWorkspaceEmbeddingDocs(
  db: DatabaseSync,
  maxDocChars: number,
): ContextEmbeddingDocInput[] {
  const docs: ContextEmbeddingDocInput[] = [];

  // 1. Issues
  for (const raw of db.prepare(`SELECT id, title, body FROM issues ORDER BY rowid ASC`).iterate()) {
    const r = raw as { id: string; title: string; body: string };
    const text = `${r.id} ${r.title ?? ''}\n${r.body ?? ''}`.trim().slice(0, maxDocChars);
    if (text) docs.push({ docId: `issue:${r.id}`, text });
  }

  // 2. Notes (`messages_meta` where kind = 'note')
  for (const raw of db
    .prepare(`SELECT id, role, kind, summary, meta FROM messages_meta WHERE kind = 'note' ORDER BY rowid ASC`)
    .iterate()) {
    const r = raw as { id: string; role: string; kind: string; summary: string; meta: string };
    const { indexable, text } = extractMessageMetaIndexText(r.role, r.kind, r.summary, r.meta);
    if (indexable && text) {
      docs.push({ docId: `note:${r.id}`, text: `${r.id} ${text}`.slice(0, maxDocChars) });
    }
  }

  // 3. Owner & non-excluded inbox messages (excluding CC mirror rows matching INBOX_BASE_WHERE)
  for (const raw of db
    .prepare(
      `SELECT seq, sender_id, ref_id, kind, payload
       FROM inbox
       WHERE kind NOT IN ('idle_sweep', 'issue.read')
         AND (NOT json_valid(payload) OR COALESCE(json_extract(payload, '$.cc'), 0) != 1)
       ORDER BY seq ASC`,
    )
    .iterate()) {
    const r = raw as {
      seq: number;
      sender_id: string;
      ref_id: string | null;
      kind: string;
      payload: string;
    };
    const { indexable, text } = extractInboxIndexText(r.kind, r.payload);
    if (indexable && text) {
      const prefix = [
        r.ref_id ?? '',
        isOwnerInboxMessage({ senderId: r.sender_id, kind: r.kind }) ? 'owner' : '',
      ]
        .filter(Boolean)
        .join(' ');
      docs.push({
        docId: `inbox:${r.seq}`,
        text: `${prefix ? `${prefix} ` : ''}${text}`.slice(0, maxDocChars),
      });
    }
  }

  // 4. Deliverables (deduplicated by canonical file_path)
  const seenDeliv = new Set<string>();
  for (const raw of db
    .prepare(
      `SELECT file_path, file_name, source_id, title, content_excerpt
       FROM deliverables
       ORDER BY rowid ASC`,
    )
    .iterate()) {
    const r = raw as {
      file_path: string;
      file_name: string;
      source_id: string;
      title: string;
      content_excerpt: string | null;
    };
    if (!r.file_path || seenDeliv.has(r.file_path)) continue;
    seenDeliv.add(r.file_path);
    const text = [r.source_id, r.title, r.file_name, r.content_excerpt ?? '']
      .filter(Boolean)
      .join('\n')
      .trim()
      .slice(0, maxDocChars);
    if (text) docs.push({ docId: `deliverable:${r.file_path}`, text });
  }

  return docs;
}

function resolveIndexerBatchEmbedder(
  opts: {
    readonly provider?: DenseEmbeddingProvider;
    readonly embedBatch?: BatchEmbedderFn;
    readonly apiKey?: string;
    readonly apiBaseUrl?: string;
    readonly fetchImpl?: typeof fetch;
    readonly env?: NodeJS.ProcessEnv;
  },
): BatchEmbedderFn | null {
  if (opts.embedBatch) return opts.embedBatch;
  const env = opts.env ?? process.env;
  const rawProvider = (opts.provider ?? env.LEAF_EMBEDDING_PROVIDER ?? 'gemini').trim().toLowerCase();
  const provider: DenseEmbeddingProvider = rawProvider === 'openai' ? 'openai' : 'gemini';
  const resolvedApiBase = (opts.apiBaseUrl ?? env.LEAF_EMBEDDING_API_BASE ?? '').trim();
  const resolvedApiKey = (opts.apiKey ?? env.LEAF_EMBEDDING_API_KEY ?? '').trim();
  if (!resolvedApiBase) return null;

  if (provider === 'openai') {
    if (!resolvedApiKey && !isLoopbackEmbeddingBaseUrl(resolvedApiBase)) {
      return null;
    }
    return (texts, eOpts) =>
      fetchOpenAiBatchEmbeddings(texts, {
        apiKey: resolvedApiKey || null,
        model: eOpts.model,
        dims: eOpts.dims,
        apiBaseUrl: resolvedApiBase,
        signal: eOpts.signal,
        fetchImpl: opts.fetchImpl,
      });
  }

  if (!resolvedApiKey) return null;
  return (texts, eOpts) =>
    fetchGeminiBatchEmbeddings(texts, {
      apiKey: resolvedApiKey,
      model: eOpts.model,
      dims: eOpts.dims,
      apiBaseUrl: resolvedApiBase,
      signal: eOpts.signal,
      fetchImpl: opts.fetchImpl,
    });
}

function yieldEventLoopTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function extractDocPrefix(docId: string): string | null {
  const idx = docId.indexOf(':');
  return idx > 0 ? docId.slice(0, idx + 1) : null;
}

function resolvePrunablePrefixes(opts: ContextEmbeddingBatchIndexOptions): Set<string> {
  const prefixes = new Set<string>();
  if (opts.prunePrefixes !== undefined) {
    for (const raw of opts.prunePrefixes) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      prefixes.add(trimmed.endsWith(':') ? trimmed : `${trimmed}:`);
    }
    return prefixes;
  }
  if (!opts.extraDocsOnly) {
    for (const p of WORKSPACE_EMBEDDING_PREFIXES) {
      prefixes.add(p);
    }
  }
  if (opts.extraDocs) {
    for (const d of opts.extraDocs) {
      if (!d.docId || !d.text.trim()) continue;
      const prefix = extractDocPrefix(d.docId);
      if (prefix) prefixes.add(prefix);
    }
  }
  return prefixes;
}

async function runEmbedBatchWithTimeout(
  embedBatch: BatchEmbedderFn,
  texts: readonly string[],
  opts: {
    readonly model: string;
    readonly dims: number;
    readonly parentSignal?: AbortSignal;
    readonly timeoutMs: number;
  },
): Promise<readonly ArrayLike<number>[]> {
  const batchAbort = new AbortController();
  const onParentAbort = () => {
    try {
      batchAbort.abort();
    } catch {
      // ignore abort errors
    }
  };
  if (opts.parentSignal) {
    if (opts.parentSignal.aborted) {
      onParentAbort();
    } else {
      opts.parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const callPromise = Promise.resolve().then(() =>
    embedBatch(texts, {
      model: opts.model,
      dims: opts.dims,
      signal: batchAbort.signal,
    }),
  );

  try {
    if (opts.timeoutMs <= 0) {
      return await callPromise;
    }
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          batchAbort.abort();
        } catch {
          // ignore abort errors
        }
        reject(new Error(`Embedding batch timed out after ${opts.timeoutMs}ms`));
      }, opts.timeoutMs);
      timer.unref?.();
    });
    // Prevent late unhandled rejections if timeout settles first
    void callPromise.catch(() => undefined);
    return await Promise.race([callPromise, timeoutPromise]);
  } catch (err) {
    if (timedOut && !opts.parentSignal?.aborted) {
      throw new Error(`Embedding batch timed out after ${opts.timeoutMs}ms`);
    }
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    opts.parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

/**
 * Incrementally indexes workspace documents into `context_embeddings` as 384d Int8 blobs.
 * Read scanning can run on a separate WAL RO connection (`withReadDb`) that closes before
 * network embedding calls, and micro-batch commits serialize through `writeBatch` (e.g.
 * `GroupCommitQueue.enqueue`) strictly OUTSIDE SQLite write locks during network I/O.
 */
export async function indexContextEmbeddingsBatch(
  db: DatabaseSync,
  opts: ContextEmbeddingBatchIndexOptions = {},
): Promise<ContextEmbeddingBatchIndexResult> {
  const env = opts.env ?? process.env;
  const model = (opts.model ?? env.LEAF_EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODEL).trim() || DEFAULT_EMBEDDING_MODEL;
  const envDims = Number.parseInt(env.LEAF_EMBEDDING_DIMS ?? '', 10);
  const dims =
    typeof opts.dims === 'number' && Number.isInteger(opts.dims) && opts.dims > 0
      ? opts.dims
      : Number.isInteger(envDims) && envDims > 0
        ? envDims
        : DEFAULT_EMBEDDING_DIMS;
  const batchSize = Math.max(1, Math.min(opts.batchSize ?? DEFAULT_BATCH_SIZE, 128));
  const maxDocChars = Math.max(256, opts.maxDocChars ?? DEFAULT_MAX_DOC_CHARS);
  const maxDocsPerRun =
    typeof opts.maxDocsPerRun === 'number' && Number.isInteger(opts.maxDocsPerRun) && opts.maxDocsPerRun > 0
      ? opts.maxDocsPerRun
      : Number.POSITIVE_INFINITY;

  const embedBatch = resolveIndexerBatchEmbedder({
    provider: opts.provider,
    embedBatch: opts.embedBatch,
    apiKey: opts.apiKey,
    apiBaseUrl: opts.apiBaseUrl,
    fetchImpl: opts.fetchImpl,
    env,
  });

  if (!embedBatch) {
    throw new Error(
      'indexContextEmbeddingsBatch requires embedBatch, or configured apiBaseUrl with credentials (or loopback OpenAI-compatible runtime)',
    );
  }

  const extraDocsSignature = computeExtraDocsSignature(opts.extraDocs, maxDocChars);
  const prevWatermark = !opts.extraDocsOnly ? (opts.previousWatermark ?? null) : null;

  // Scan phase runs inside `withReadDb` so a separate WAL RO handle can be closed BEFORE network I/O.
  const scanWork = () => {
    const runScan = (readDb: DatabaseSync) => {
      const snapshot = !opts.extraDocsOnly
        ? readWorkspaceCorpusSnapshot(readDb, model, dims)
        : null;

      const prevInboxEmbCount = prevWatermark?.embeddings.inboxCount ?? 0;
      const currInboxEmbCount = snapshot?.embeddings.inboxCount ?? 0;
      const prevNonInboxEmbCount = prevWatermark
        ? prevWatermark.embeddings.count - prevInboxEmbCount
        : 0;
      const currNonInboxEmbCount = snapshot
        ? snapshot.embeddings.count - currInboxEmbCount
        : 0;
      const inboxEmbeddingDropped = prevInboxEmbCount - currInboxEmbCount;
      const maxInboxRowsInserted =
        snapshot && prevWatermark
          ? Math.max(0, snapshot.inbox.maxSeq - prevWatermark.inbox.maxSeq)
          : 0;
      const maxPossibleInboxDeletions =
        snapshot && prevWatermark
          ? Math.max(0, prevWatermark.inbox.count + maxInboxRowsInserted - snapshot.inbox.count)
          : 0;
      const embeddingsConsistent =
        snapshot !== null &&
        prevWatermark !== null &&
        currNonInboxEmbCount === prevNonInboxEmbCount &&
        inboxEmbeddingDropped >= 0 &&
        inboxEmbeddingDropped <= maxPossibleInboxDeletions &&
        (inboxEmbeddingDropped === 0
          ? snapshot.embeddings.maxUpdatedAt === prevWatermark.embeddings.maxUpdatedAt
          : snapshot.embeddings.maxUpdatedAt <= prevWatermark.embeddings.maxUpdatedAt);

      const canUseIncremental =
        snapshot !== null &&
        prevWatermark !== null &&
        prevWatermark.model === model &&
        prevWatermark.dims === dims &&
        prevWatermark.maxDocChars === maxDocChars &&
        prevWatermark.extraDocsSignature === extraDocsSignature &&
        embeddingsConsistent &&
        snapshot.issues.count >= prevWatermark.issues.count &&
        snapshot.notes.count >= prevWatermark.notes.count &&
        snapshot.deliverables.count >= prevWatermark.deliverables.count;

      if (canUseIncremental) {
        const changed = {
          issues:
            !sameCountRowidTs(snapshot.issues, prevWatermark.issues) ||
            snapshot.syncIssueSeq !== prevWatermark.syncIssueSeq,
          notes:
            !sameCountRowidTs(snapshot.notes, prevWatermark.notes) ||
            snapshot.syncMessageSeq !== prevWatermark.syncMessageSeq,
          inbox: snapshot.inbox.maxSeq > prevWatermark.inbox.maxSeq,
          deliverables: !sameDeliverablesFp(snapshot.deliverables, prevWatermark.deliverables),
        };
        const rawCarried = prevWatermark.pendingDocs ?? [];
        const hasCarriedPending = rawCarried.length > 0;
        const hasAnyTableChange =
          changed.issues ||
          changed.notes ||
          changed.inbox ||
          changed.deliverables;

        if (!hasCarriedPending && !prevWatermark.pendingTruncated && !hasAnyTableChange) {
          const adjustedCorpusDocCount = Math.max(
            0,
            prevWatermark.corpusDocCount - inboxEmbeddingDropped,
          );
          const refreshNoopWatermark =
            snapshot.inbox.count !== prevWatermark.inbox.count || inboxEmbeddingDropped > 0;
          return {
            scanMode: 'noop' as const,
            snapshot,
            docMap: new Map<string, PendingEmbeddingDoc>(),
            existingHashes: new Map<string, string>(),
            carriedPending: [] as PendingEmbeddingDoc[],
            carriedTruncated: false,
            baseCorpusDocCount: adjustedCorpusDocCount,
            refreshNoopWatermark,
          };
        }

        if (hasCarriedPending || !prevWatermark.pendingTruncated) {
          const deltaDocs = hasAnyTableChange
            ? collectIncrementalWorkspaceEmbeddingDocs(
                readDb,
                maxDocChars,
                prevWatermark,
                snapshot,
                changed,
              )
            : [];
          const docMap = new Map<string, PendingEmbeddingDoc>();
          for (const d of deltaDocs) {
            docMap.set(d.docId, {
              docId: d.docId,
              text: d.text,
              contentHash: computeEmbeddingContentHash(d.text),
            });
          }
          const existingHashes =
            docMap.size > 0
              ? loadExistingHashesForDocIds(readDb, model, dims, [...docMap.keys()])
              : new Map<string, string>();
          const liveCarried =
            hasCarriedPending && snapshot.inbox.count < prevWatermark.inbox.count
              ? filterLivePendingInboxDocs(readDb, rawCarried)
              : [...rawCarried];
          const droppedCarriedInbox = rawCarried.length - liveCarried.length;
          const adjustedCorpusDocCount = Math.max(
            0,
            prevWatermark.corpusDocCount - inboxEmbeddingDropped - droppedCarriedInbox,
          );
          return {
            scanMode: 'incremental' as const,
            snapshot,
            docMap,
            existingHashes,
            carriedPending: liveCarried,
            carriedTruncated: Boolean(prevWatermark.pendingTruncated),
            baseCorpusDocCount: adjustedCorpusDocCount,
            refreshNoopWatermark: false,
          };
        }
      }

      const allDocs: ContextEmbeddingDocInput[] = [];
      if (!opts.extraDocsOnly) {
        allDocs.push(...collectWorkspaceEmbeddingDocs(readDb, maxDocChars));
      }
      if (opts.extraDocs) {
        for (const d of opts.extraDocs) {
          if (d.docId && d.text.trim()) {
            allDocs.push({ docId: d.docId, text: d.text.slice(0, maxDocChars) });
          }
        }
      }

      const docMap = new Map<string, PendingEmbeddingDoc>();
      for (const d of allDocs) {
        docMap.set(d.docId, {
          docId: d.docId,
          text: d.text,
          contentHash: computeEmbeddingContentHash(d.text),
        });
      }

      const existingHashes = new Map<string, string>();
      for (const raw of readDb
        .prepare(`SELECT doc_id, content_hash FROM context_embeddings WHERE model = ? AND dims = ?`)
        .iterate(model, dims)) {
        const r = raw as { doc_id: string; content_hash: string };
        existingHashes.set(r.doc_id, r.content_hash);
      }

      return {
        scanMode: 'full' as const,
        snapshot,
        docMap,
        existingHashes,
        carriedPending: [] as PendingEmbeddingDoc[],
        carriedTruncated: false,
        baseCorpusDocCount: docMap.size,
        refreshNoopWatermark: false,
      };
    };
    return opts.withReadDb ? opts.withReadDb(runScan) : runScan(db);
  };

  const {
    scanMode,
    snapshot,
    docMap,
    existingHashes,
    carriedPending,
    carriedTruncated,
    baseCorpusDocCount,
    refreshNoopWatermark,
  } = scanWork();

  if (scanMode === 'noop') {
    if (refreshNoopWatermark && opts.onWatermarkUpdate && prevWatermark && snapshot) {
      opts.onWatermarkUpdate({
        ...prevWatermark,
        inbox: snapshot.inbox,
        embeddings: snapshot.embeddings,
        corpusDocCount: baseCorpusDocCount,
      });
    }
    return {
      model,
      dims,
      scanned: 0,
      hashedDocs: 0,
      scanMode: 'noop',
      indexed: 0,
      skippedUnchanged: baseCorpusDocCount,
      remainingPending: 0,
      pruned: 0,
      batches: 0,
      aborted: false,
    };
  }

  const allPending: PendingEmbeddingDoc[] = [];
  const carriedIdSet = new Set<string>();
  for (const item of carriedPending) {
    carriedIdSet.add(item.docId);
    if (!docMap.has(item.docId)) {
      allPending.push(item);
    }
  }
  let skippedFromScan = 0;
  let newlyAddedCount = 0;
  for (const entry of docMap.values()) {
    const existingHash = existingHashes.get(entry.docId);
    if (existingHash === entry.contentHash) {
      skippedFromScan += 1;
    } else {
      allPending.push(entry);
      if (existingHash === undefined && !carriedIdSet.has(entry.docId)) {
        newlyAddedCount += 1;
      }
    }
  }
  const skippedUnchanged =
    scanMode === 'incremental'
      ? Math.max(0, baseCorpusDocCount + newlyAddedCount - allPending.length)
      : skippedFromScan;

  const workSlice = allPending.length > maxDocsPerRun ? allPending.slice(0, maxDocsPerRun) : allPending;
  const commitWrite = async (fn: (writeDb: DatabaseSync) => void): Promise<void> => {
    if (opts.writeBatch) {
      await opts.writeBatch(fn);
      return;
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      fn(db);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  };

  let indexed = 0;
  let batches = 0;
  let aborted = false;
  let postWriteEmbeddings: EmbeddingsTableFingerprint | null = null;
  const batchTimeoutMs =
    typeof opts.batchTimeoutMs === 'number' && Number.isFinite(opts.batchTimeoutMs) && opts.batchTimeoutMs >= 0
      ? Math.trunc(opts.batchTimeoutMs)
      : 0;

  for (let i = 0; i < workSlice.length; i += batchSize) {
    if (opts.signal?.aborted) {
      aborted = true;
      break;
    }
    const chunk = workSlice.slice(i, i + batchSize);
    let vectors: readonly ArrayLike<number>[];
    try {
      vectors = await runEmbedBatchWithTimeout(
        embedBatch,
        chunk.map((c) => c.text),
        {
          model,
          dims,
          parentSignal: opts.signal,
          timeoutMs: batchTimeoutMs,
        },
      );
    } catch (err) {
      if (opts.signal?.aborted) {
        aborted = true;
        break;
      }
      if (indexed > 0) opts.onWatermarkUpdate?.(null);
      throw err;
    }
    if (opts.signal?.aborted) {
      aborted = true;
      break;
    }
    if (vectors.length !== chunk.length) {
      if (indexed > 0) opts.onWatermarkUpdate?.(null);
      throw new Error(
        `embedBatch returned ${vectors.length} vectors for ${chunk.length} documents`,
      );
    }
    const blobs = vectors.map((vec) => {
      if (vec.length !== dims) {
        if (indexed > 0) opts.onWatermarkUpdate?.(null);
        throw new Error(`Expected ${dims}d embedding vector, got ${vec.length}d`);
      }
      return quantizeFloat32ToInt8Blob(vec);
    });
    const now = Date.now();
    await commitWrite((writeDb) => {
      const stmtUpsert = writeDb.prepare(
        `INSERT INTO context_embeddings (doc_id, model, dims, content_hash, vec_int8_blob, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(doc_id) DO UPDATE SET
           model = excluded.model,
           dims = excluded.dims,
           content_hash = excluded.content_hash,
           vec_int8_blob = excluded.vec_int8_blob,
           updated_at = excluded.updated_at`,
      );
      for (let j = 0; j < chunk.length; j += 1) {
        const item = chunk[j]!;
        stmtUpsert.run(item.docId, model, dims, item.contentHash, blobs[j]!, now);
      }
      postWriteEmbeddings = readEmbeddingsFingerprint(writeDb, model, dims);
    });
    indexed += chunk.length;
    batches += 1;
    if (opts.yieldBetweenBatches && i + batchSize < workSlice.length) {
      await yieldEventLoopTurn();
    }
  }

  let pruned = 0;
  if (opts.pruneOrphans && scanMode === 'full' && !aborted && !opts.signal?.aborted) {
    const prunablePrefixes = resolvePrunablePrefixes(opts);
    const orphanIds: string[] = [];
    if (prunablePrefixes.size > 0) {
      for (const existingDocId of existingHashes.keys()) {
        if (docMap.has(existingDocId)) continue;
        const prefix = extractDocPrefix(existingDocId);
        if (prefix && prunablePrefixes.has(prefix)) {
          orphanIds.push(existingDocId);
        }
      }
    }
    if (orphanIds.length > 0) {
      await commitWrite((writeDb) => {
        const stmtDel = writeDb.prepare(`DELETE FROM context_embeddings WHERE doc_id = ?`);
        for (const id of orphanIds) {
          const res = stmtDel.run(id);
          pruned += Number(res.changes ?? 0);
        }
        postWriteEmbeddings = readEmbeddingsFingerprint(writeDb, model, dims);
      });
    }
  }

  const remainingDocs = allPending.slice(indexed);
  const remainingPending = remainingDocs.length;
  if (opts.onWatermarkUpdate && !opts.extraDocsOnly && snapshot !== null) {
    const nextCorpusDocCount =
      scanMode === 'incremental' ? baseCorpusDocCount + newlyAddedCount : docMap.size;
    if (!aborted && remainingPending === 0) {
      if (carriedTruncated) {
        opts.onWatermarkUpdate(null);
      } else {
        opts.onWatermarkUpdate({
          model,
          dims,
          maxDocChars,
          extraDocsSignature,
          issues: snapshot.issues,
          notes: snapshot.notes,
          inbox: snapshot.inbox,
          deliverables: snapshot.deliverables,
          syncIssueSeq: snapshot.syncIssueSeq,
          syncMessageSeq: snapshot.syncMessageSeq,
          embeddings: postWriteEmbeddings ?? snapshot.embeddings,
          corpusDocCount: nextCorpusDocCount,
        });
      }
    } else if (remainingPending > 0) {
      const { pendingDocs, pendingTruncated } = slicePendingDocsForCache(
        remainingDocs,
        carriedTruncated,
      );
      opts.onWatermarkUpdate({
        model,
        dims,
        maxDocChars,
        extraDocsSignature,
        issues: snapshot.issues,
        notes: snapshot.notes,
        inbox: snapshot.inbox,
        deliverables: snapshot.deliverables,
        syncIssueSeq: snapshot.syncIssueSeq,
        syncMessageSeq: snapshot.syncMessageSeq,
        embeddings: postWriteEmbeddings ?? snapshot.embeddings,
        corpusDocCount: nextCorpusDocCount,
        pendingDocs,
        ...(pendingTruncated ? { pendingTruncated: true } : {}),
      });
    } else if (indexed > 0) {
      opts.onWatermarkUpdate(null);
    }
  }

  return {
    model,
    dims,
    scanned: docMap.size,
    hashedDocs: docMap.size,
    scanMode,
    indexed,
    skippedUnchanged,
    remainingPending,
    pruned,
    batches,
    aborted,
  };
}

function isOnDiskSqlitePath(dbPath: string | null | undefined): dbPath is string {
  return Boolean(dbPath && dbPath !== ':memory:' && !dbPath.startsWith('file:'));
}

function parseBoolEnvFlag(raw: string | undefined): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

/**
 * Opt-in async background embedding indexer for `KernelServer` (B3+ discipline):
 * - Zero startup blocking (`start()` only schedules unref'd timer).
 * - Scans workspace docs on a short-lived WAL read-only connection closed BEFORE embedding HTTP calls.
 * - Commits quantized Int8 blobs in tiny micro-batches through `enqueueWrite` (`GroupCommitQueue`).
 * - Single-flight coalesced triggers + clean `AbortSignal` drain on `close()`.
 */
export class ContextEmbeddingBackgroundIndexer {
  private readonly dbPath: string;
  private readonly writerDb: DatabaseSync;
  private readonly enqueueWrite: (fn: (writeDb: DatabaseSync) => void) => Promise<void>;
  private readonly onError?: (err: unknown) => void;
  private readonly opts: ContextEmbeddingBackgroundIndexerOptions;
  private readonly enabled: boolean;
  private readonly intervalMs: number;
  private readonly initialDelayMs: number;
  private readonly batchSize: number;
  private readonly maxDocsPerRun: number;
  private readonly batchTimeoutMs: number;

  private initialTimer: NodeJS.Timeout | null = null;
  private periodicTimer: NodeJS.Timeout | null = null;
  private inFlightPromise: Promise<ContextEmbeddingBatchIndexResult | null> | null = null;
  private activeAbort: AbortController | null = null;
  private pendingRescan = false;
  private started = false;
  private closed = false;

  private runs = 0;
  private fullScans = 0;
  private incrementalRuns = 0;
  private noopSkips = 0;
  private errors = 0;
  private totalIndexed = 0;
  private lastSkippedUnchanged = 0;
  private totalPruned = 0;
  private lastRunAt: number | null = null;
  private lastElapsedMs: number | null = null;
  private lastError: string | null = null;
  private watermark: WorkspaceEmbeddingWatermark | null = null;

  constructor(deps: {
    readonly dbPath: string;
    readonly writerDb: DatabaseSync;
    readonly enqueueWrite: (fn: (writeDb: DatabaseSync) => void) => Promise<void>;
    readonly onError?: (err: unknown) => void;
    readonly options?: ContextEmbeddingBackgroundIndexerOptions;
  }) {
    this.dbPath = deps.dbPath;
    this.writerDb = deps.writerDb;
    this.enqueueWrite = deps.enqueueWrite;
    this.onError = deps.onError;
    const opts = deps.options ?? {};
    this.opts = opts;
    const env = opts.env ?? process.env;

    const hasEmbedder = Boolean(
      resolveIndexerBatchEmbedder({
        provider: opts.provider,
        embedBatch: opts.embedBatch,
        apiKey: opts.apiKey,
        apiBaseUrl: opts.apiBaseUrl,
        fetchImpl: opts.fetchImpl,
        env,
      }),
    );

    const explicitlyDisabled = opts.enabled === false;
    const explicitlyEnabled =
      opts.enabled === true ||
      Boolean(opts.embedBatch) ||
      parseBoolEnvFlag(env.LEAF_EMBEDDING_INDEXER_ENABLED);
    this.enabled = !explicitlyDisabled && explicitlyEnabled && hasEmbedder;

    const rawInterval = opts.intervalMs ?? DEFAULT_BACKGROUND_INTERVAL_MS;
    this.intervalMs = Number.isFinite(rawInterval) && rawInterval >= 0 ? Math.trunc(rawInterval) : DEFAULT_BACKGROUND_INTERVAL_MS;
    const rawInitial = opts.initialDelayMs ?? DEFAULT_BACKGROUND_INITIAL_DELAY_MS;
    this.initialDelayMs = Number.isFinite(rawInitial) && rawInitial >= 0 ? Math.trunc(rawInitial) : DEFAULT_BACKGROUND_INITIAL_DELAY_MS;
    this.batchSize = Math.max(1, Math.min(opts.batchSize ?? DEFAULT_BACKGROUND_BATCH_SIZE, 64));
    this.maxDocsPerRun = Math.max(1, opts.maxDocsPerRun ?? DEFAULT_BACKGROUND_MAX_DOCS_PER_RUN);
    const rawBatchTimeout = opts.batchTimeoutMs ?? DEFAULT_INDEXER_BATCH_TIMEOUT_MS;
    this.batchTimeoutMs =
      Number.isFinite(rawBatchTimeout) && rawBatchTimeout > 0
        ? Math.max(10, Math.trunc(rawBatchTimeout))
        : DEFAULT_INDEXER_BATCH_TIMEOUT_MS;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  start(): void {
    if (this.started || this.closed || !this.enabled) return;
    this.started = true;
    if (this.intervalMs <= 0) return;

    const schedulePeriodic = () => {
      if (this.closed || this.periodicTimer) return;
      const timer = setInterval(() => {
        void this.trigger();
      }, this.intervalMs);
      timer.unref();
      this.periodicTimer = timer;
    };

    if (this.initialDelayMs > 0) {
      const initTimer = setTimeout(() => {
        this.initialTimer = null;
        if (this.closed) return;
        void this.trigger();
        schedulePeriodic();
      }, this.initialDelayMs);
      initTimer.unref();
      this.initialTimer = initTimer;
    } else {
      schedulePeriodic();
    }
  }

  trigger(): Promise<ContextEmbeddingBatchIndexResult | null> {
    if (!this.enabled || this.closed) return Promise.resolve(null);
    if (this.inFlightPromise) {
      this.pendingRescan = true;
      return this.inFlightPromise;
    }
    const p = this.executeSingleFlight();
    this.inFlightPromise = p;
    return p;
  }

  private async executeSingleFlight(): Promise<ContextEmbeddingBatchIndexResult | null> {
    let lastResult: ContextEmbeddingBatchIndexResult | null = null;
    try {
      do {
        this.pendingRescan = false;
        if (this.closed) break;
        const t0 = performance.now();
        const abort = new AbortController();
        this.activeAbort = abort;
        try {
          const res = await indexContextEmbeddingsBatch(this.writerDb, {
            provider: this.opts.provider,
            model: this.opts.model,
            dims: this.opts.dims,
            apiKey: this.opts.apiKey,
            apiBaseUrl: this.opts.apiBaseUrl,
            fetchImpl: this.opts.fetchImpl,
            embedBatch: this.opts.embedBatch,
            extraDocs: this.opts.extraDocs,
            extraDocsOnly: this.opts.extraDocsOnly,
            pruneOrphans: this.opts.pruneOrphans,
            prunePrefixes: this.opts.prunePrefixes,
            maxDocChars: this.opts.maxDocChars,
            batchSize: this.batchSize,
            maxDocsPerRun: this.maxDocsPerRun,
            batchTimeoutMs: this.batchTimeoutMs,
            env: this.opts.env,
            signal: abort.signal,
            yieldBetweenBatches: true,
            previousWatermark: this.watermark,
            onWatermarkUpdate: (next) => {
              this.watermark = next;
            },
            withReadDb: (fn) => {
              if (!isOnDiskSqlitePath(this.dbPath)) return fn(this.writerDb);
              const roDb = openReadOnlyDb(this.dbPath);
              try {
                return fn(roDb);
              } finally {
                roDb.close();
              }
            },
            writeBatch: (fn) => this.enqueueWrite(fn),
          });
          this.runs += 1;
          if (res.scanMode === 'noop') this.noopSkips += 1;
          else if (res.scanMode === 'incremental') this.incrementalRuns += 1;
          else this.fullScans += 1;
          this.totalIndexed += res.indexed;
          this.lastSkippedUnchanged = res.skippedUnchanged;
          this.totalPruned += res.pruned;
          this.lastRunAt = Date.now();
          this.lastElapsedMs = Math.round((performance.now() - t0) * 100) / 100;
          this.lastError = null;
          lastResult = res;
        } catch (err) {
          if (!this.closed && !abort.signal.aborted) {
            this.errors += 1;
            this.lastRunAt = Date.now();
            this.lastElapsedMs = Math.round((performance.now() - t0) * 100) / 100;
            this.lastError = err instanceof Error ? err.message : String(err);
            this.onError?.(err);
          }
          break;
        } finally {
          if (this.activeAbort === abort) this.activeAbort = null;
        }
      } while (this.pendingRescan && !this.closed);
    } finally {
      this.inFlightPromise = null;
    }
    return lastResult;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.started = false;
    this.pendingRescan = false;
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
    if (this.activeAbort) {
      try {
        this.activeAbort.abort();
      } catch {
        // ignore abort error
      }
    }
    if (this.inFlightPromise) {
      await this.inFlightPromise.catch(() => null);
    }
  }

  getMetrics(): ContextEmbeddingIndexerMetrics {
    return {
      enabled: this.enabled,
      inFlight: this.inFlightPromise !== null,
      runs: this.runs,
      fullScans: this.fullScans,
      incrementalRuns: this.incrementalRuns,
      noopSkips: this.noopSkips,
      errors: this.errors,
      indexed: this.totalIndexed,
      skippedUnchanged: this.lastSkippedUnchanged,
      pruned: this.totalPruned,
      lastRunAt: this.lastRunAt,
      lastElapsedMs: this.lastElapsedMs,
      lastError: this.lastError,
    };
  }
}
