/**
 * Read-only 384d Int8 dense vector retrieval over SQLite `context_embeddings` with:
 * - Contiguous packed Int8 matrix cache invalidated deterministically by `(PRAGMA data_version, total_changes)`
 *   for sub-5ms zero-allocation scoring on realistic corpora (`<20ms` p95 end-to-end).
 * - Optional local OpenAI-compatible (`/embeddings`) or Gemini-compatible (`:embedContent`) query embedding
 *   with strict `<= 400ms` hard timeout fallback to zero-dependency local `A4` (BM25F + deterministic graph).
 *
 * Default-disabled / local-first: zero remote API calls unless explicitly opted in via
 * `opts.enabled === true` or `env.LEAF_SEARCH_DENSE_ENABLED === '1'`.
 */

import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  DEFAULT_EMBEDDING_DIMS,
  DEFAULT_EMBEDDING_MODEL,
  ONLINE_EMBEDDING_TIMEOUT_MS,
  cosineSimilarityPreparedInt8,
  cosineSimilarityPreparedPackedInt8,
  extractNormalizedInt8Into,
  prepareInt8Query,
  type PreparedInt8Query,
  type RrfCandidateList,
} from '../../platform/src/index.ts';
import {
  getCachedPreparedStatement,
  readDbVersionSnapshot,
  sqlPlaceholders,
  type DbVersionSnapshot,
} from './db.ts';
import {
  INBOX_BASE_WHERE,
  INBOX_COLS,
  MSG_BASE_WHERE,
  MSG_COLS,
  createDeferredSnippet,
  hydrateDeliverableSearchHits,
  hydrateIssueSearchHits,
  isSystemPinMemoryNoteRow,
  mapInboxSearchHit,
  mapMessageSearchHit,
  type DenseEmbeddingProvider,
  type DenseSearchOptions,
  type QueryEmbedderFn,
  type RawInboxSearchRow,
  type RawMessageSearchRow,
  type RoFindHit,
  type SearchSemanticCandidateHook,
} from './gateway-search-scopes.ts';
import {
  canActorReadSystemPinNoteMeta,
  resolveActorVisibilityScope,
  type ActorVisibilityScope,
} from './queries.ts';
import type { ReadOnlyStoreContext } from './watermarks.ts';

export type { DenseEmbeddingProvider, DenseSearchOptions, QueryEmbedderFn };

export const DENSE_INT8_LIST_WEIGHT = 1.05;
const DEFAULT_DENSE_MIN_SIMILARITY = 0.25;
const MAX_PACKED_MATRIX_CACHE_ENTRIES_PER_DB = 2;
const MAX_PACKED_MATRIX_BYTES = 32 * 1024 * 1024; // 32 MiB cap (~87k x 384d vectors)

const KIND_ISSUE = 0;
const KIND_NOTE = 1;
const KIND_MESSAGE = 2;
const KIND_INBOX = 3;
const KIND_DELIVERABLE = 4;
const KIND_MEMORY = 5;
const KIND_CODE_FILE = 6;

const KIND_NAMES: readonly ParsedEmbeddingDocId['kind'][] = [
  'issue',
  'note',
  'message',
  'inbox',
  'deliverable',
  'memory',
  'code_file',
];

function kindToCode(kind: ParsedEmbeddingDocId['kind']): number {
  switch (kind) {
    case 'issue': return KIND_ISSUE;
    case 'note': return KIND_NOTE;
    case 'message': return KIND_MESSAGE;
    case 'inbox': return KIND_INBOX;
    case 'deliverable': return KIND_DELIVERABLE;
    case 'memory': return KIND_MEMORY;
    case 'code_file': return KIND_CODE_FILE;
  }
}

export interface DenseSearchOutcome {
  readonly list: RrfCandidateList<RoFindHit> | null;
  readonly denseScores: ReadonlyMap<string, number>;
  readonly usedDense: boolean;
  readonly fallbackReason: string | null;
}

export interface ParsedEmbeddingDocId {
  readonly kind: 'issue' | 'note' | 'message' | 'inbox' | 'deliverable' | 'memory' | 'code_file';
  readonly id: string;
  readonly inboxSeq?: number;
}

export function parseEmbeddingDocId(docId: string): ParsedEmbeddingDocId | null {
  const colonIdx = docId.indexOf(':');
  if (colonIdx <= 0 || colonIdx === docId.length - 1) return null;
  const prefix = docId.slice(0, colonIdx);
  const rest = docId.slice(colonIdx + 1);
  if (!rest) return null;

  switch (prefix) {
    case 'issue':
      return { kind: 'issue', id: rest };
    case 'note':
      return { kind: 'note', id: rest };
    case 'message':
      return { kind: 'message', id: rest };
    case 'deliverable':
      return { kind: 'deliverable', id: rest };
    case 'memory':
      return { kind: 'memory', id: rest };
    case 'code_file':
      return { kind: 'code_file', id: rest };
    case 'inbox': {
      const seqStr = rest.startsWith('inbox:') ? rest.slice('inbox:'.length) : rest;
      const seq = Number.parseInt(seqStr, 10);
      if (!Number.isSafeInteger(seq) || seq <= 0) return null;
      return { kind: 'inbox', id: `inbox:${seq}`, inboxSeq: seq };
    }
    default:
      return null;
  }
}

export function isLoopbackEmbeddingBaseUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function isDenseSearchEnabled(
  denseOpts?: DenseSearchOptions | null,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (denseOpts?.enabled === false) return false;
  if (denseOpts?.enabled === true) return true;
  if (denseOpts?.queryVector || denseOpts?.embedQuery) return true;
  const flag = (env.LEAF_SEARCH_DENSE_ENABLED ?? '').trim().toLowerCase();
  return flag === '1' || flag === 'true' || flag === 'yes';
}

export function resolveDenseEmbeddingConfig(
  denseOpts?: DenseSearchOptions | null,
  env: NodeJS.ProcessEnv = process.env,
): {
  readonly provider: DenseEmbeddingProvider;
  readonly model: string;
  readonly dims: number;
  readonly timeoutMs: number;
  readonly minSimilarity: number;
  readonly apiKey: string | null;
  readonly apiBaseUrl: string | null;
} {
  const rawProvider = (denseOpts?.provider ?? env.LEAF_EMBEDDING_PROVIDER ?? 'gemini').trim().toLowerCase();
  const provider: DenseEmbeddingProvider = rawProvider === 'openai' ? 'openai' : 'gemini';
  const model = (denseOpts?.model ?? env.LEAF_EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODEL).trim() || DEFAULT_EMBEDDING_MODEL;
  const envDims = Number.parseInt(env.LEAF_EMBEDDING_DIMS ?? '', 10);
  const dims =
    typeof denseOpts?.dims === 'number' && Number.isInteger(denseOpts.dims) && denseOpts.dims > 0
      ? denseOpts.dims
      : Number.isInteger(envDims) && envDims > 0
        ? envDims
        : DEFAULT_EMBEDDING_DIMS;
  const rawTimeout =
    typeof denseOpts?.timeoutMs === 'number' &&
    Number.isFinite(denseOpts.timeoutMs) &&
    denseOpts.timeoutMs > 0
      ? denseOpts.timeoutMs
      : ONLINE_EMBEDDING_TIMEOUT_MS;
  const timeoutMs = Math.max(10, Math.min(Math.trunc(rawTimeout), ONLINE_EMBEDDING_TIMEOUT_MS));
  const minSimilarity =
    typeof denseOpts?.minSimilarity === 'number' && Number.isFinite(denseOpts.minSimilarity)
      ? denseOpts.minSimilarity
      : DEFAULT_DENSE_MIN_SIMILARITY;
  // Require dedicated `LEAF_EMBEDDING_API_KEY` (never silently reuse unrelated `GEMINI_API_KEY` / `GOOGLE_API_KEY` / `OPENAI_API_KEY`).
  const apiKey = (denseOpts?.apiKey ?? env.LEAF_EMBEDDING_API_KEY ?? '').trim() || null;
  const rawBase = (denseOpts?.apiBaseUrl ?? env.LEAF_EMBEDDING_API_BASE ?? '').trim().replace(/\/+$/, '');
  const apiBaseUrl = rawBase || null;
  return { provider, model, dims, timeoutMs, minSimilarity, apiKey, apiBaseUrl };
}

function validateEmbeddingValues(values: unknown, dims: number, label: string): Float32Array {
  if (!Array.isArray(values) || values.length !== dims) {
    throw new Error(`Invalid ${label} embedding vector dimensions (expected ${dims})`);
  }
  const out = new Float32Array(dims);
  for (let i = 0; i < dims; i += 1) {
    const v = Number(values[i]);
    if (!Number.isFinite(v)) {
      throw new Error(`Non-finite embedding value at index ${i}`);
    }
    out[i] = v;
  }
  return out;
}

function validateHttpEmbeddingBaseUrl(rawBaseUrl: string, label: string): string {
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

async function postEmbeddingJson<T>(
  url: string,
  headers: Record<string, string>,
  payload: unknown,
  signal: AbortSignal,
  label: string,
  fetchImpl?: typeof fetch,
): Promise<T | null> {
  const fetchFn = fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') return null;
  const res = await fetchFn(url, {
    method: 'POST',
    headers,
    redirect: 'manual',
    body: JSON.stringify(payload),
    signal,
  });
  assertNoRedirectResponse(res, label);
  if (!res.ok) {
    throw new Error(`${label} HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

/**
 * Calls an operator-configured OpenAI-compatible `/embeddings` endpoint (e.g. local Ollama,
 * llama.cpp server, HuggingFace TEI, or vLLM) using the caller's `AbortSignal`.
 * Enforces `http:`/`https:` scheme, trimmed API key fail-closed on non-loopback hosts, and
 * `redirect: 'manual'` (rejecting 3xx / `opaqueredirect`).
 */
export async function fetchOpenAiQueryEmbedding(
  query: string,
  opts: {
    readonly apiKey?: string | null;
    readonly model: string;
    readonly dims: number;
    readonly apiBaseUrl: string;
    readonly signal: AbortSignal;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<Float32Array | null> {
  const baseUrl = validateHttpEmbeddingBaseUrl(opts.apiBaseUrl, 'OpenAI-compatible embeddings');
  const apiKey = (opts.apiKey ?? '').trim();
  if (!apiKey && !isLoopbackEmbeddingBaseUrl(baseUrl)) {
    throw new Error('OpenAI-compatible embeddings require apiKey for non-loopback apiBaseUrl');
  }
  const url = baseUrl.endsWith('/embeddings') ? baseUrl : `${baseUrl}/embeddings`;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const body = await postEmbeddingJson<{ data?: Array<{ embedding?: unknown }> }>(
    url,
    headers,
    { model: opts.model, input: query, dimensions: opts.dims },
    opts.signal,
    'OpenAI-compatible embeddings',
    opts.fetchImpl,
  );
  if (!body) return null;
  return validateEmbeddingValues(body?.data?.[0]?.embedding, opts.dims, 'OpenAI-compatible');
}

/**
 * Calls an operator-configured Gemini-compatible `embedContent` endpoint (e.g. `gemini-embedding-001`
 * with `outputDimensionality: 384`) using the caller's `AbortSignal`. Requires an explicit
 * `http:`/`https:` `apiBaseUrl` and non-empty `apiKey`, and enforces `redirect: 'manual'`.
 */
export async function fetchGeminiQueryEmbedding(
  query: string,
  opts: {
    readonly apiKey: string;
    readonly model: string;
    readonly dims: number;
    readonly apiBaseUrl: string;
    readonly signal: AbortSignal;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<Float32Array | null> {
  const baseUrl = validateHttpEmbeddingBaseUrl(opts.apiBaseUrl, 'Gemini embedContent');
  const apiKey = (opts.apiKey ?? '').trim();
  if (!apiKey) {
    throw new Error('Gemini embedContent requires a non-empty apiKey');
  }
  const modelPath = opts.model.startsWith('models/') ? opts.model : `models/${opts.model}`;
  const url = `${baseUrl}/${modelPath}:embedContent`;
  const body = await postEmbeddingJson<{ embedding?: { values?: unknown } }>(
    url,
    { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
    {
      model: modelPath,
      taskType: 'RETRIEVAL_QUERY',
      outputDimensionality: opts.dims,
      content: { parts: [{ text: query }] },
    },
    opts.signal,
    'Gemini embedContent',
    opts.fetchImpl,
  );
  if (!body) return null;
  return validateEmbeddingValues(body?.embedding?.values, opts.dims, 'Gemini');
}

/**
 * Runs an async query embedder under a strict wall-clock hard timeout (`<= 400ms`),
 * aborting and silently returning `{ vector: null, fallbackReason }` on timeout or any error.
 */
export async function embedQueryWithHardFallback(
  query: string,
  embedder: QueryEmbedderFn,
  opts: {
    readonly model: string;
    readonly dims: number;
    readonly timeoutMs?: number;
  },
): Promise<{ readonly vector: ArrayLike<number> | null; readonly fallbackReason: string | null }> {
  const rawTimeout =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : ONLINE_EMBEDDING_TIMEOUT_MS;
  const timeoutMs = Math.max(10, Math.min(Math.trunc(rawTimeout), ONLINE_EMBEDDING_TIMEOUT_MS));
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let embedErrored = false;

  const timeoutPromise = new Promise<null>((resolve) => {
    // Keep the timer ref'd while pending and clear it cleanly in `finally` so handle-less
    // hanging embedders deterministically hit the 400ms fallback instead of exiting Node with code 13.
    timer = setTimeout(() => {
      timedOut = true;
      try {
        controller.abort();
      } catch {
        // ignore abort errors
      }
      resolve(null);
    }, timeoutMs);
  });

  try {
    const embedPromise = Promise.resolve()
      .then(() =>
        embedder(query, {
          model: opts.model,
          dims: opts.dims,
          signal: controller.signal,
        }),
      )
      .catch(() => {
        embedErrored = true;
        return null;
      });

    const vec = await Promise.race([embedPromise, timeoutPromise]);
    if (timedOut) {
      return { vector: null, fallbackReason: `dense_timeout_${timeoutMs}ms` };
    }
    if (embedErrored) {
      return { vector: null, fallbackReason: 'dense_embed_error' };
    }
    if (!vec || vec.length !== opts.dims) {
      return { vector: null, fallbackReason: 'dense_embed_unavailable' };
    }
    return { vector: vec, fallbackReason: null };
  } catch {
    return {
      vector: null,
      fallbackReason: timedOut ? `dense_timeout_${timeoutMs}ms` : 'dense_embed_error',
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface PackedEmbeddingMatrix {
  readonly dataVersion: number;
  readonly schemaVersion: number;
  readonly totalChanges: number;
  readonly dims: number;
  readonly count: number;
  readonly matrix: Int8Array;
  readonly invNorms: Float32Array;
  readonly kindCodes: Uint8Array;
  readonly ids: readonly string[];
  readonly inboxSeqs: Float64Array;
  readonly updatedAts: Float64Array;
}

const packedMatrixCache = new WeakMap<DatabaseSync, Map<string, PackedEmbeddingMatrix>>();

type ArrayCapableStmt = StatementSync & { setReturnArrays?: (enabled: boolean) => void };

function cacheVersionMatches(cached: PackedEmbeddingMatrix, ver: DbVersionSnapshot): boolean {
  return (
    cached.dataVersion === ver.dataVersion &&
    cached.schemaVersion === ver.schemaVersion &&
    cached.totalChanges === ver.totalChanges
  );
}

function storePackedMatrixLru(
  byKey: Map<string, PackedEmbeddingMatrix>,
  cacheKey: string,
  entry: PackedEmbeddingMatrix,
): void {
  if (byKey.has(cacheKey)) {
    byKey.delete(cacheKey);
  } else if (byKey.size >= MAX_PACKED_MATRIX_CACHE_ENTRIES_PER_DB) {
    const oldest = byKey.keys().next().value;
    if (oldest !== undefined) byKey.delete(oldest);
  }
  byKey.set(cacheKey, entry);
}

function getOrBuildPackedEmbeddingMatrix(
  db: DatabaseSync,
  model: string,
  dims: number,
): PackedEmbeddingMatrix | null {
  const ver = readDbVersionSnapshot(db);
  if (!ver) return null;

  let byKey = packedMatrixCache.get(db);
  if (!byKey) {
    byKey = new Map();
    packedMatrixCache.set(db, byKey);
  }
  const cacheKey = `${model}\0${dims}`;
  const cached = byKey.get(cacheKey);
  if (cached && cacheVersionMatches(cached, ver)) {
    // Refresh LRU recency on hit
    byKey.delete(cacheKey);
    byKey.set(cacheKey, cached);
    return cached;
  }

  const countStmt = getCachedPreparedStatement(
    db,
    `SELECT COUNT(*) AS cnt FROM context_embeddings WHERE model = ? AND dims = ?`,
  );
  if (!countStmt) return null;
  let totalRows: number;
  try {
    totalRows = Number((countStmt.get(model, dims) as { cnt?: number } | undefined)?.cnt ?? 0);
  } catch {
    byKey.delete(cacheKey);
    return null;
  }
  if (!Number.isFinite(totalRows) || totalRows < 0) return null;
  if (totalRows * (dims + 32) > MAX_PACKED_MATRIX_BYTES) {
    // Exceeds bounded memory cap; fall back to streaming scan.
    byKey.delete(cacheKey);
    return null;
  }

  if (totalRows === 0) {
    const empty: PackedEmbeddingMatrix = {
      dataVersion: ver.dataVersion,
      schemaVersion: ver.schemaVersion,
      totalChanges: ver.totalChanges,
      dims,
      count: 0,
      matrix: new Int8Array(0),
      invNorms: new Float32Array(0),
      kindCodes: new Uint8Array(0),
      ids: [],
      inboxSeqs: new Float64Array(0),
      updatedAts: new Float64Array(0),
    };
    const verAfter = readDbVersionSnapshot(db);
    if (verAfter && cacheVersionMatches(empty, verAfter)) {
      storePackedMatrixLru(byKey, cacheKey, empty);
    }
    return empty;
  }

  let scanStmt: ArrayCapableStmt;
  try {
    scanStmt = db.prepare(
      `SELECT doc_id, vec_int8_blob, updated_at FROM context_embeddings WHERE model = ? AND dims = ?`,
    ) as ArrayCapableStmt;
    if (typeof scanStmt.setReturnArrays === 'function') scanStmt.setReturnArrays(true);
  } catch {
    byKey.delete(cacheKey);
    return null;
  }

  const matrix = new Int8Array(totalRows * dims);
  const invNorms = new Float32Array(totalRows);
  const kindCodes = new Uint8Array(totalRows);
  const ids: string[] = new Array<string>(totalRows);
  const inboxSeqs = new Float64Array(totalRows);
  const updatedAts = new Float64Array(totalRows);

  let count = 0;
  try {
    for (const raw of scanStmt.iterate(model, dims)) {
      const isArr = Array.isArray(raw);
      const docId = isArr ? String(raw[0]) : String((raw as { doc_id: string }).doc_id);
      const rawBlob = isArr ? raw[1] : (raw as { vec_int8_blob: unknown }).vec_int8_blob;
      const rawUpdatedAt = isArr ? raw[2] : (raw as { updated_at?: number }).updated_at;
      if (!rawBlob || count >= totalRows) continue;
      const parsed = parseEmbeddingDocId(docId);
      if (!parsed) continue;
      const blob =
        rawBlob instanceof Uint8Array ? rawBlob : new Uint8Array(rawBlob as ArrayBufferLike);
      const invNorm = extractNormalizedInt8Into(blob, dims, matrix, count * dims);
      if (invNorm === 0) continue;
      invNorms[count] = invNorm;
      kindCodes[count] = kindToCode(parsed.kind);
      ids[count] = parsed.id;
      inboxSeqs[count] = parsed.inboxSeq ?? 0;
      updatedAts[count] = Number(rawUpdatedAt ?? 0);
      count += 1;
    }
  } catch {
    byKey.delete(cacheKey);
    return null;
  }

  if (count < totalRows) ids.length = count;

  const entry: PackedEmbeddingMatrix = {
    dataVersion: ver.dataVersion,
    schemaVersion: ver.schemaVersion,
    totalChanges: ver.totalChanges,
    dims,
    count,
    matrix,
    invNorms,
    kindCodes,
    ids,
    inboxSeqs,
    updatedAts,
  };
  const verAfter = readDbVersionSnapshot(db);
  if (verAfter && cacheVersionMatches(entry, verAfter)) {
    storePackedMatrixLru(byKey, cacheKey, entry);
  }
  return entry;
}

export function hasAnyContextEmbeddings(
  db: DatabaseSync,
  model: string = DEFAULT_EMBEDDING_MODEL,
  dims: number = DEFAULT_EMBEDDING_DIMS,
): boolean {
  const cacheKey = `${model}\0${dims}`;
  const byKey = packedMatrixCache.get(db);
  const cached = byKey?.get(cacheKey);
  if (cached) {
    const ver = readDbVersionSnapshot(db);
    if (ver && cacheVersionMatches(cached, ver)) {
      return cached.count > 0;
    }
    byKey?.delete(cacheKey);
  }
  const stmt = getCachedPreparedStatement(
    db,
    `SELECT 1 AS ok FROM context_embeddings WHERE model = ? AND dims = ? LIMIT 1`,
  );
  if (!stmt) return false;
  try {
    return Boolean(stmt.get(model, dims));
  } catch {
    byKey?.delete(cacheKey);
    return false;
  }
}

function buildAllowedKindMask(scopes: ReadonlySet<string>, canReadWorkspaceKnowledge: boolean): number {
  let mask = 0;
  if (scopes.has('issues') && canReadWorkspaceKnowledge) mask |= 1 << KIND_ISSUE;
  if (scopes.has('messages')) {
    if (canReadWorkspaceKnowledge) mask |= 1 << KIND_NOTE;
    mask |= 1 << KIND_MESSAGE;
  }
  if (scopes.has('inbox')) mask |= 1 << KIND_INBOX;
  if (scopes.has('deliverables') && canReadWorkspaceKnowledge) mask |= 1 << KIND_DELIVERABLE;
  if (scopes.has('memories') && canReadWorkspaceKnowledge) {
    mask |= 1 << KIND_NOTE;
  }
  if (scopes.has('docs') && canReadWorkspaceKnowledge) mask |= 1 << KIND_CODE_FILE;
  return mask;
}

interface ScoredDoc {
  readonly parsed: ParsedEmbeddingDocId;
  readonly sim: number;
  readonly updatedAt?: number;
}

/**
 * Single deterministic best-first comparator shared by both Top-K min-heap eviction and final
 * sorting so tied items can never invert or be evicted inconsistently across locales.
 */
function compareScoredDocsBestFirst(a: ScoredDoc, b: ScoredDoc): number {
  if (a.sim !== b.sim) return b.sim - a.sim;
  if (a.parsed.id !== b.parsed.id) return a.parsed.id < b.parsed.id ? -1 : 1;
  if (a.parsed.kind !== b.parsed.kind) return a.parsed.kind < b.parsed.kind ? -1 : 1;
  return 0;
}

function isWorseScored(a: ScoredDoc, b: ScoredDoc): boolean {
  return compareScoredDocsBestFirst(a, b) > 0;
}

function pushBoundedTopK(heap: ScoredDoc[], entry: ScoredDoc, cap: number): void {
  if (heap.length < cap) {
    heap.push(entry);
    let idx = heap.length - 1;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (!isWorseScored(heap[idx]!, heap[parent]!)) break;
      const tmp = heap[parent]!;
      heap[parent] = heap[idx]!;
      heap[idx] = tmp;
      idx = parent;
    }
    return;
  }
  // Heap root is the WORST kept candidate; replace only if entry is strictly better.
  if (!isWorseScored(heap[0]!, entry)) return;
  heap[0] = entry;
  let idx = 0;
  const n = heap.length;
  while (true) {
    const left = (idx << 1) + 1;
    const right = left + 1;
    let worst = idx;
    if (left < n && isWorseScored(heap[left]!, heap[worst]!)) worst = left;
    if (right < n && isWorseScored(heap[right]!, heap[worst]!)) worst = right;
    if (worst === idx) break;
    const tmp = heap[idx]!;
    heap[idx] = heap[worst]!;
    heap[worst] = tmp;
    idx = worst;
  }
}

function scorePackedEmbeddingMatrix(
  packed: PackedEmbeddingMatrix,
  preparedQuery: PreparedInt8Query,
  allowedKindMask: number,
  minSimilarity: number,
  topCap: number,
): ScoredDoc[] {
  const { count, dims, matrix, invNorms, kindCodes, ids, inboxSeqs, updatedAts } = packed;
  const heap: ScoredDoc[] = [];
  for (let i = 0; i < count; i += 1) {
    const kc = kindCodes[i]!;
    if ((allowedKindMask & (1 << kc)) === 0) continue;
    const sim = cosineSimilarityPreparedPackedInt8(preparedQuery, matrix, i * dims, invNorms[i]!);
    if (sim < minSimilarity) continue;
    if (heap.length >= topCap && sim < heap[0]!.sim) continue;
    const kind = KIND_NAMES[kc]!;
    const id = ids[i]!;
    const parsed: ParsedEmbeddingDocId =
      kc === KIND_INBOX ? { kind: 'inbox', id, inboxSeq: inboxSeqs[i]! } : { kind, id };
    pushBoundedTopK(heap, { parsed, sim, updatedAt: updatedAts[i]! }, topCap);
  }
  heap.sort(compareScoredDocsBestFirst);
  return heap;
}

/**
 * Pure read-only Int8 dense retrieval against `context_embeddings` with contiguous packed
 * matrix caching and optional online/local query embedding under strict 400ms hard fallback.
 */
export async function searchContextEmbeddingsReadOnly(
  ctx: ReadOnlyStoreContext,
  req: {
    readonly query: string;
    readonly scopes: ReadonlySet<string>;
    readonly limit: number;
    readonly actorId?: string;
    readonly actorScope?: ActorVisibilityScope | null;
    readonly asOfTs?: number;
    readonly includeInvalidated?: boolean;
    readonly dense?: DenseSearchOptions | null;
    readonly env?: NodeJS.ProcessEnv;
    readonly snippetSources?: Map<string, string>;
  },
): Promise<DenseSearchOutcome> {
  const emptyScores = new Map<string, number>();
  const emptyOutcome = (reason: string | null = null): DenseSearchOutcome => ({
    list: null,
    denseScores: emptyScores,
    usedDense: false,
    fallbackReason: reason,
  });
  const env = req.env ?? process.env;
  if (!isDenseSearchEnabled(req.dense, env)) {
    return emptyOutcome();
  }

  const actorScope =
    req.actorScope !== undefined
      ? req.actorScope
      : req.actorId !== undefined
        ? resolveActorVisibilityScope(ctx.db, req.actorId)
        : null;
  if (actorScope?.denied) {
    return emptyOutcome();
  }

  const cfg = resolveDenseEmbeddingConfig(req.dense, env);

  // Zero-cost short-circuit if `context_embeddings` table is missing or empty for (model, dims)
  if (!hasAnyContextEmbeddings(ctx.db, cfg.model, cfg.dims)) {
    return emptyOutcome();
  }

  let queryVec: ArrayLike<number> | null = null;
  let fallbackReason: string | null = null;

  if (req.dense?.queryVector) {
    if (req.dense.queryVector.length === cfg.dims) {
      queryVec = req.dense.queryVector;
    } else {
      return emptyOutcome('dense_query_dim_mismatch');
    }
  } else {
    let embedder: QueryEmbedderFn | null = req.dense?.embedQuery ?? null;
    let missingReason: string | null = null;

    if (!embedder) {
      if (!cfg.apiBaseUrl) {
        missingReason = cfg.provider === 'gemini' && !cfg.apiKey ? 'dense_no_api_key' : 'dense_no_api_base';
      } else if (cfg.provider === 'openai') {
        if (cfg.apiKey || isLoopbackEmbeddingBaseUrl(cfg.apiBaseUrl)) {
          embedder = (q, embedOpts) =>
            fetchOpenAiQueryEmbedding(q, {
              apiKey: cfg.apiKey,
              model: embedOpts.model,
              dims: embedOpts.dims,
              apiBaseUrl: cfg.apiBaseUrl!,
              signal: embedOpts.signal,
              fetchImpl: req.dense?.fetchImpl,
            });
        } else {
          missingReason = 'dense_no_api_key';
        }
      } else if (cfg.apiKey) {
        embedder = (q, embedOpts) =>
          fetchGeminiQueryEmbedding(q, {
            apiKey: cfg.apiKey!,
            model: embedOpts.model,
            dims: embedOpts.dims,
            apiBaseUrl: cfg.apiBaseUrl!,
            signal: embedOpts.signal,
            fetchImpl: req.dense?.fetchImpl,
          });
      } else {
        missingReason = 'dense_no_api_key';
      }
    }

    if (!embedder) {
      return emptyOutcome(missingReason ?? 'dense_no_api_key');
    }

    const embedded = await embedQueryWithHardFallback(req.query, embedder, {
      model: cfg.model,
      dims: cfg.dims,
      timeoutMs: cfg.timeoutMs,
    });
    queryVec = embedded.vector;
    fallbackReason = embedded.fallbackReason;
  }

  if (!queryVec) {
    return emptyOutcome(fallbackReason ?? 'dense_embed_unavailable');
  }

  let preparedQuery: PreparedInt8Query;
  try {
    preparedQuery = prepareInt8Query(queryVec);
  } catch {
    return emptyOutcome('dense_invalid_query_vector');
  }
  const isScoped = Boolean(actorScope && !actorScope.unrestricted);
  const canReadWorkspaceKnowledge = !isScoped || actorScope!.actorExists;
  const visibleIds =
    isScoped && actorScope!.visibleActorIds !== null ? [...actorScope!.visibleActorIds] : null;
  const visibleSet = visibleIds ? new Set(visibleIds) : null;
  const nowMs = Date.now();
  const allowedKindMask = buildAllowedKindMask(req.scopes, canReadWorkspaceKnowledge);
  if (allowedKindMask === 0) {
    return { list: null, denseScores: emptyScores, usedDense: true, fallbackReason: null };
  }

  const topCap = Math.max(req.limit * 2, 64);
  let topScored: ScoredDoc[];

  const packed = getOrBuildPackedEmbeddingMatrix(ctx.db, cfg.model, cfg.dims);
  if (packed) {
    topScored = scorePackedEmbeddingMatrix(
      packed,
      preparedQuery,
      allowedKindMask,
      cfg.minSimilarity,
      topCap,
    );
  } else {
    const scanStmt = getCachedPreparedStatement(
      ctx.db,
      `SELECT doc_id, vec_int8_blob, updated_at FROM context_embeddings WHERE model = ? AND dims = ?`,
    );
    if (!scanStmt) {
      return { list: null, denseScores: emptyScores, usedDense: false, fallbackReason: null };
    }
    const heap: ScoredDoc[] = [];
    try {
      for (const raw of scanStmt.iterate(cfg.model, cfg.dims)) {
        const row = raw as { doc_id: string; vec_int8_blob: Uint8Array; updated_at?: number };
        const parsed = parseEmbeddingDocId(row.doc_id);
        if (!parsed) continue;
        if ((allowedKindMask & (1 << kindToCode(parsed.kind))) === 0) continue;
        if (!row.vec_int8_blob) continue;
        const blob =
          row.vec_int8_blob instanceof Uint8Array
            ? row.vec_int8_blob
            : new Uint8Array(row.vec_int8_blob as ArrayBufferLike);
        const sim = cosineSimilarityPreparedInt8(preparedQuery, blob);
        if (sim < cfg.minSimilarity) continue;
        if (heap.length >= topCap && sim < heap[0]!.sim) continue;
        pushBoundedTopK(heap, { parsed, sim, updatedAt: Number(row.updated_at ?? 0) }, topCap);
      }
    } catch {
      return { list: null, denseScores: emptyScores, usedDense: false, fallbackReason: null };
    }
    heap.sort(compareScoredDocsBestFirst);
    topScored = heap;
  }

  if (topScored.length === 0) {
    return { list: null, denseScores: emptyScores, usedDense: true, fallbackReason: null };
  }

  const needIssueIds: string[] = [];
  const needNoteOrMsgIds: string[] = [];
  const needInboxSeqs: number[] = [];
  const needDelivPaths: string[] = [];
  const needCodeFiles: Array<{ path: string; updatedAt: number }> = [];

  for (const s of topScored) {
    switch (s.parsed.kind) {
      case 'issue':
        needIssueIds.push(s.parsed.id);
        break;
      case 'note':
      case 'message':
        needNoteOrMsgIds.push(s.parsed.id);
        break;
      case 'inbox':
        if (s.parsed.inboxSeq !== undefined) needInboxSeqs.push(s.parsed.inboxSeq);
        break;
      case 'deliverable':
        needDelivPaths.push(s.parsed.id);
        break;
      case 'memory':
        break;
      case 'code_file':
        needCodeFiles.push({ path: s.parsed.id, updatedAt: s.updatedAt ?? 0 });
        break;
    }
  }

  const rootId = ctx.getRootActorId();
  const deferSnippet = createDeferredSnippet(req.snippetSources);

  const hydratedByDocKey = new Map<string, RoFindHit>();
  const asOfTs = req.asOfTs;

  hydrateIssueSearchHits(ctx.db, [...new Set(needIssueIds)], rootId, deferSnippet, hydratedByDocKey, asOfTs);

  if (needNoteOrMsgIds.length > 0) {
    const uniq = [...new Set(needNoteOrMsgIds)];
    const stmt = getCachedPreparedStatement(
      ctx.db,
      `SELECT ${MSG_COLS} FROM messages_meta WHERE id IN (${sqlPlaceholders(uniq.length)}) AND ${MSG_BASE_WHERE}`,
    );
    if (stmt) {
      const rows = stmt.all(...uniq) as unknown as RawMessageSearchRow[];
      for (const m of rows) {
        if (asOfTs !== undefined && Number(m.created_at ?? 0) > asOfTs) continue;
        if (m.kind === 'note') {
          if (!canReadWorkspaceKnowledge) continue;
          if (
            !req.scopes.has('messages') &&
            !isSystemPinMemoryNoteRow(
              m,
              { asOfTs: req.asOfTs, includeInvalidated: req.includeInvalidated },
              nowMs,
            )
          ) {
            continue;
          }
          if (isScoped && actorScope && !canActorReadSystemPinNoteMeta(m, actorScope)) continue;
        }
        if (m.kind !== 'note' && visibleSet && !visibleSet.has(m.actor_id)) continue;
        if (m.kind !== 'note' && m.id.startsWith('inbox:')) continue;
        const hit = mapMessageSearchHit(m, rootId, deferSnippet);
        hydratedByDocKey.set(`note:${m.id}`, hit);
        hydratedByDocKey.set(`message:${m.id}`, hit);
      }
    }
  }

  if (needInboxSeqs.length > 0 && (visibleIds === null || visibleIds.length > 0)) {
    const uniq = [...new Set(needInboxSeqs)];
    const stmt = getCachedPreparedStatement(
      ctx.db,
      `SELECT ${INBOX_COLS} FROM inbox WHERE seq IN (${sqlPlaceholders(uniq.length)}) AND ${INBOX_BASE_WHERE}`,
    );
    if (stmt) {
      const rows = stmt.all(...uniq) as unknown as RawInboxSearchRow[];
      for (const ib of rows) {
        if (asOfTs !== undefined && Number(ib.created_at ?? 0) > asOfTs) continue;
        if (
          visibleSet &&
          !visibleSet.has(ib.target_actor_id) &&
          !visibleSet.has(ib.sender_id)
        ) {
          continue;
        }
        hydratedByDocKey.set(`inbox:inbox:${ib.seq}`, mapInboxSearchHit(ib, rootId, deferSnippet));
      }
    }
  }

  hydrateDeliverableSearchHits(
    ctx.db,
    [...new Set(needDelivPaths)],
    rootId,
    deferSnippet,
    hydratedByDocKey,
    { asOfTs, includeInvalidated: req.includeInvalidated },
  );

  if (needCodeFiles.length > 0 && canReadWorkspaceKnowledge) {
    for (const cf of needCodeFiles) {
      if (asOfTs !== undefined && cf.updatedAt > asOfTs) continue;
      if (hydratedByDocKey.has(`code_file:${cf.path}`)) continue;
      const base = path.basename(cf.path) || cf.path;
      hydratedByDocKey.set(`code_file:${cf.path}`, {
        kind: 'docs',
        id: cf.path,
        name: base,
        title: base,
        snippet: deferSnippet('docs', cf.path, cf.path),
        file_path: cf.path,
        file_name: base,
        from: rootId,
        at: cf.updatedAt,
        updated_at: cf.updatedAt,
      });
    }
  }

  const items: RoFindHit[] = [];
  const denseScores = new Map<string, number>();
  const seenHitKeys = new Set<string>();

  for (const s of topScored) {
    const lookupKey = `${s.parsed.kind}:${s.parsed.id}`;
    const hit = hydratedByDocKey.get(lookupKey);
    if (!hit) continue;
    const hitKey = `${hit.kind}:${hit.id}`;
    if (seenHitKeys.has(hitKey)) continue;
    seenHitKeys.add(hitKey);
    items.push(hit);
    denseScores.set(hitKey, s.sim);
    if (items.length >= req.limit) break;
  }

  return {
    list:
      items.length > 0
        ? { source: 'dense_int8', weight: DENSE_INT8_LIST_WEIGHT, items }
        : null,
    denseScores,
    usedDense: true,
    fallbackReason: null,
  };
}

/**
 * Factory creating a `SearchSemanticCandidateHook` backed by SQLite `context_embeddings`
 * and strict 400ms timeout hard-fallback.
 */
export function createContextEmbeddingRetriever(
  ctx: ReadOnlyStoreContext,
  denseOpts: DenseSearchOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): SearchSemanticCandidateHook {
  return {
    async retrieve(req) {
      const outcome = await searchContextEmbeddingsReadOnly(ctx, {
        query: req.query,
        scopes: req.scopes,
        limit: req.limit,
        actorId: req.actorId,
        asOfTs: req.asOfTs,
        dense: { enabled: true, ...denseOpts },
        env,
      });
      return outcome.list;
    },
  };
}
