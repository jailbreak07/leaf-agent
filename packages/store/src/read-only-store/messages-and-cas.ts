import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  EXPIRED_TOOL_PLACEHOLDER,
  readTraceBlob,
  type ReadBodyResult,
} from '../cas-ro.ts';
import { forEachChunk, sqlPlaceholders } from '../db.ts';
import {
  mapMessageRow,
  mapTraceRow,
  type MessageRow,
  type TraceRow,
} from '../row-mappers.ts';
import type {
  ListRecentMessagesOptions,
  MessageMetaRecord,
  TraceIndexRecord,
} from '../types.ts';
import type { ReadOnlyStoreMetrics } from './inbox-candidates.ts';

export const DEFAULT_CAS_CACHE_MAX_ENTRIES = 256;
export const DEFAULT_CAS_CACHE_MAX_BYTES = 32 * 1024 * 1024;

const MESSAGE_COLUMNS = 'id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta';
const LEGACY_MESSAGE_ID = /^(?:note|mem)-/i;
const TOOL_ID_RE = /^tool\d+$/;

export class ReadOnlyMessagesAndCasReader {
  private readonly db: DatabaseSync;
  private readonly tracesDir: string;
  private readonly now: () => number;
  private readonly metrics: ReadOnlyStoreMetrics;

  // Immutable CAS blob text LRU cache (keyed by sha256, oldest entry first)
  private readonly casCache = new Map<string, { text: string; bytes: number }>();
  private casCacheBytes = 0;
  private readonly casCacheMaxEntries: number;
  private readonly casCacheMaxBytes: number;
  private batchTraceCache: Map<string, TraceIndexRecord | undefined> | null = null;
  private batchMsgCache: Map<string, MessageMetaRecord | undefined> | null = null;

  private readonly stmtMsgById: StatementSync;
  private readonly stmtMsgByLegacyId: StatementSync;
  private readonly stmtMsgsByActor: StatementSync;
  private readonly stmtMsgsRecentByActor: StatementSync;
  private readonly stmtLatestCompactId: StatementSync;
  private readonly stmtTraceById: StatementSync;

  constructor(opts: {
    db: DatabaseSync;
    tracesDir: string;
    now: () => number;
    metrics: ReadOnlyStoreMetrics;
    casCacheMaxEntries?: number;
    casCacheMaxBytes?: number;
  }) {
    this.db = opts.db;
    this.tracesDir = opts.tracesDir;
    this.now = opts.now;
    this.metrics = opts.metrics;

    const rawMaxEntries = opts.casCacheMaxEntries;
    this.casCacheMaxEntries =
      typeof rawMaxEntries === 'number' && Number.isFinite(rawMaxEntries)
        ? Math.max(0, Math.floor(rawMaxEntries))
        : DEFAULT_CAS_CACHE_MAX_ENTRIES;
    const rawMaxBytes = opts.casCacheMaxBytes;
    this.casCacheMaxBytes =
      typeof rawMaxBytes === 'number' && Number.isFinite(rawMaxBytes)
        ? Math.max(0, Math.floor(rawMaxBytes))
        : DEFAULT_CAS_CACHE_MAX_BYTES;

    this.stmtMsgById = this.db.prepare(
      `SELECT ${MESSAGE_COLUMNS}
       FROM messages_meta WHERE id = ?`,
    );
    this.stmtMsgByLegacyId = this.db.prepare(
      `SELECT ${MESSAGE_COLUMNS}
       FROM messages_meta
       WHERE kind IN ('note', 'compact') AND json_valid(meta) AND json_extract(meta, '$.legacyId') = ?
       LIMIT 1`,
    );
    this.stmtMsgsByActor = this.db.prepare(
      `SELECT ${MESSAGE_COLUMNS}
       FROM messages_meta WHERE actor_id = ? ORDER BY created_at ASC, rowid ASC`,
    );
    this.stmtMsgsRecentByActor = this.db.prepare(
      `SELECT ${MESSAGE_COLUMNS}
       FROM messages_meta WHERE actor_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    );
    this.stmtLatestCompactId = this.db.prepare(
      `SELECT id FROM messages_meta WHERE actor_id = ? AND kind = 'compact' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    );
    this.stmtTraceById = this.db.prepare(
      `SELECT id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned
       FROM trace_index WHERE id = ?`,
    );
  }

  withReadBatch<T>(fn: () => T): T {
    if (this.batchTraceCache !== null) return fn();
    this.batchTraceCache = new Map();
    this.batchMsgCache = new Map();
    try {
      return fn();
    } finally {
      this.batchTraceCache = null;
      this.batchMsgCache = null;
    }
  }

  clearCasCache(): void {
    this.casCache.clear();
    this.casCacheBytes = 0;
  }

  queryLatestCompactIdRaw(actorId: string): string | null {
    const row = this.stmtLatestCompactId.get(actorId) as { id: string } | undefined;
    return row ? row.id : null;
  }

  findLatestCompactId(actorId: string): string | null {
    this.metrics.sqliteReads += 1;
    return this.queryLatestCompactIdRaw(actorId);
  }

  listRecentByActor(
    actorId: string,
    opts?: ListRecentMessagesOptions,
  ): MessageMetaRecord[] {
    if (opts?.kinds !== undefined && opts.kinds.length === 0) return [];
    const rawLimit = opts?.limit;
    const safeLimit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(1000, Math.floor(rawLimit)))
        : 50;
    this.metrics.sqliteReads += 1;
    const hasKinds = Boolean(opts?.kinds && opts.kinds.length > 0);
    const hasAfterSeq = typeof opts?.afterSeq === 'number' && Number.isFinite(opts.afterSeq);
    if (!hasKinds && !hasAfterSeq) {
      const rows = this.stmtMsgsRecentByActor.all(actorId, safeLimit) as unknown as MessageRow[];
      return rows.map(mapMessageRow);
    }
    const clauses = ['actor_id = ?'];
    const params: Array<string | number> = [actorId];
    if (hasKinds && opts?.kinds) {
      const placeholders = sqlPlaceholders(opts.kinds.length);
      clauses.push(`kind IN (${placeholders})`);
      params.push(...opts.kinds);
    }
    if (hasAfterSeq && opts?.afterSeq !== undefined) {
      clauses.push('rowid > ?');
      params.push(Math.floor(opts.afterSeq));
    }
    params.push(safeLimit);
    const rows = this.db
      .prepare(
        `SELECT ${MESSAGE_COLUMNS}
         FROM messages_meta
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(...params) as unknown as MessageRow[];
    return rows.map(mapMessageRow);
  }

  // Populate only the current snapshot. Readers still walk view order and
  // share the same records (including negative lookups) across passes.
  prefetchMessages(ids: ReadonlySet<string>): void {
    const cache = this.batchMsgCache;
    if (!cache) return;
    forEachChunk(
      [...ids].filter((id) => !cache.has(id)),
      500,
      (chunk) => {
        this.metrics.sqliteReads += 1;
        const rows = this.db
          .prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages_meta WHERE id IN (${sqlPlaceholders(chunk.length)})`)
          .all(...chunk) as unknown as MessageRow[];
        for (const row of rows) cache.set(row.id, mapMessageRow(row));
        const aliases: string[] = [];
        for (const id of chunk) {
          if (cache.has(id)) continue;
          cache.set(id, undefined);
          if (LEGACY_MESSAGE_ID.test(id)) aliases.push(id);
        }
        if (!aliases.length) return;
        // Preserve direct-ID precedence and the single lookup's first legacy match.
        this.metrics.sqliteReads += 1;
        const legacy = this.db
          .prepare(
            `SELECT ${MESSAGE_COLUMNS}, json_extract(meta, '$.legacyId') AS alias
             FROM messages_meta WHERE kind IN ('note', 'compact') AND json_valid(meta)
             AND json_extract(meta, '$.legacyId') IN (${sqlPlaceholders(aliases.length)})`,
          )
          .all(...aliases) as unknown as (MessageRow & { alias: string })[];
        for (const row of legacy) if (!cache.get(row.alias)) cache.set(row.alias, mapMessageRow(row));
      },
    );
  }

  getMessage(id: string): MessageMetaRecord | undefined {
    if (this.batchMsgCache?.has(id)) return this.batchMsgCache.get(id);
    this.metrics.sqliteReads += 1;
    let row = this.stmtMsgById.get(id) as MessageRow | undefined;
    if (!row && LEGACY_MESSAGE_ID.test(id)) {
      this.metrics.sqliteReads += 1;
      row = this.stmtMsgByLegacyId.get(id) as MessageRow | undefined;
    }
    const rec = row ? mapMessageRow(row) : undefined;
    if (this.batchMsgCache) this.batchMsgCache.set(id, rec);
    return rec;
  }

  listMessagesByActor(actorId: string): MessageMetaRecord[] {
    this.metrics.sqliteReads += 1;
    const rows = this.stmtMsgsByActor.all(actorId) as unknown as MessageRow[];
    return rows.map(mapMessageRow);
  }

  getTrace(id: string): TraceIndexRecord | undefined {
    if (this.batchTraceCache?.has(id)) return this.batchTraceCache.get(id);
    this.metrics.sqliteReads += 1;
    const row = this.stmtTraceById.get(id) as TraceRow | undefined;
    const rec = row ? mapTraceRow(row) : undefined;
    if (this.batchTraceCache) this.batchTraceCache.set(id, rec);
    return rec;
  }

  readMessageOrTraceBody(id: string): ReadBodyResult {
    const msg = this.getMessage(id);
    if (msg) {
      const text =
        typeof msg.meta?.content === 'string' && msg.meta.content.length > 0
          ? msg.meta.content
          : msg.summary;
      const inlineResult = (): ReadBodyResult => ({
        text,
        corrupt: false,
        expired: false,
        fromCache: false,
        bytes: Buffer.byteLength(text, 'utf8'),
      });
      if (msg.traceId) {
        const isToolMsg =
          msg.kind === 'tool' || TOOL_ID_RE.test(msg.id) || msg.id.startsWith('tool');
        const tr = this.readTraceBody(msg.traceId, {
          countExpiredPlaceholder: isToolMsg || text.length === 0,
        });
        if (!tr.expired && !tr.corrupt) return tr;
        if (!isToolMsg && text.length > 0) return inlineResult();
        return tr;
      }
      return inlineResult();
    }
    return this.readTraceBody(id);
  }

  readTraceBody(
    id: string,
    opts?: { countExpiredPlaceholder?: boolean },
  ): ReadBodyResult {
    const isTool = TOOL_ID_RE.test(id);
    const trace = this.getTrace(id);
    const countExpired = opts?.countExpiredPlaceholder ?? true;

    if (!trace) {
      if (isTool) return this.makeExpiredPlaceholderResult(countExpired);
      return { text: '', corrupt: true, expired: false, fromCache: false, bytes: 0 };
    }

    if (!trace.pinned && trace.expiresAt !== null && trace.expiresAt <= this.now()) {
      return this.makeExpiredPlaceholderResult(countExpired);
    }

    const cached = this.getCasCache(trace.sha256);
    if (cached !== undefined) {
      this.metrics.casHits += 1;
      return {
        text: cached.text,
        corrupt: false,
        expired: false,
        fromCache: true,
        bytes: cached.bytes,
      };
    }

    let raw: Buffer | undefined;
    try {
      raw = this.readBlob(trace.sha256, trace.codec);
    } catch {
      raw = undefined;
    }
    if (raw !== undefined) {
      const text = raw.toString('utf8');
      const bytes = Buffer.byteLength(text, 'utf8');
      this.setCasCache(trace.sha256, text, bytes);
      return {
        text,
        corrupt: false,
        expired: false,
        fromCache: false,
        bytes: raw.byteLength,
      };
    }

    // Missing/GC'd/corrupt blob -> silent placeholder for toolN (zero error, zero warning)
    if (isTool) return this.makeExpiredPlaceholderResult(countExpired);
    return { text: '', corrupt: true, expired: false, fromCache: false, bytes: 0 };
  }

  readBlob(sha256: string, codec = 'zstd'): Buffer | undefined {
    this.metrics.casReads += 1;
    return readTraceBlob(this.tracesDir, sha256, codec);
  }

  readBlobText(sha256: string, codec = 'zstd'): string | undefined {
    const cached = this.getCasCache(sha256);
    if (cached !== undefined) {
      this.metrics.casHits += 1;
      return cached.text;
    }
    const buf = this.readBlob(sha256, codec);
    if (buf === undefined) return undefined;
    const text = buf.toString('utf8');
    this.setCasCache(sha256, text, Buffer.byteLength(text, 'utf8'));
    return text;
  }

  private makeExpiredPlaceholderResult(countPlaceholder = true): ReadBodyResult {
    if (countPlaceholder) {
      this.metrics.expiredPlaceholders += 1;
    }
    return {
      text: EXPIRED_TOOL_PLACEHOLDER,
      corrupt: false,
      expired: true,
      fromCache: false,
      bytes: Buffer.byteLength(EXPIRED_TOOL_PLACEHOLDER, 'utf8'),
    };
  }

  private getCasCache(sha256: string): { text: string; bytes: number } | undefined {
    const entry = this.casCache.get(sha256);
    if (entry === undefined) return undefined;
    this.casCache.delete(sha256);
    this.casCache.set(sha256, entry);
    return entry;
  }

  private setCasCache(sha256: string, text: string, bytes: number): void {
    if (this.casCacheMaxEntries <= 0 || this.casCacheMaxBytes <= 0 || bytes > this.casCacheMaxBytes) {
      return;
    }
    const existing = this.casCache.get(sha256);
    if (existing !== undefined) {
      this.casCacheBytes -= existing.bytes;
      this.casCache.delete(sha256);
    }
    while (
      this.casCache.size > 0 &&
      (this.casCache.size >= this.casCacheMaxEntries ||
        this.casCacheBytes + bytes > this.casCacheMaxBytes)
    ) {
      const oldestKey = this.casCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.casCache.get(oldestKey);
      this.casCache.delete(oldestKey);
      if (oldest) this.casCacheBytes -= oldest.bytes;
    }
    this.casCache.set(sha256, { text, bytes });
    this.casCacheBytes += bytes;
  }
}
