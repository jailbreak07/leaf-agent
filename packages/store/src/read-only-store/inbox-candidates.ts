import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { chatStopScope } from '../../../platform/src/index.ts';
import {
  getTableIndexes,
  hasTable,
  hasTableColumn,
  prepareInboxQuery,
  sqlPlaceholders,
} from '../db.ts';
import { inboxDueSql, soonFlushedSql } from '../owner-inbox.ts';
import {
  SELECT_INBOX_BY_DEDUP_KEY,
  findSupersededInboxSeqs,
  inboxDeliveryReadySql,
  isIdempotentInboxDedup,
  soonBatchPendingSql,
  soonInboxReadySql,
} from '../queries.ts';
import { mapInboxRow, type InboxRow } from '../row-mappers.ts';
import type { InboxRecord } from '../types.ts';

export const DEFAULT_SOON_WAKEUP_MS = 30 * 60_000;

export interface ReadOnlyStoreMetrics {
  sqliteReads: number;
  casReads: number;
  casHits: number;
  expiredPlaceholders: number;
}

function findCandidatesSql(hasActorDueIndex: boolean, hasDeliveredAt = true, excludedCount = 0): string {
  const exclusion = excludedCount ? `AND i.target_actor_id NOT IN (${sqlPlaceholders(excludedCount)})` : '';
  return `SELECT i.target_actor_id
 FROM inbox i${hasActorDueIndex ? ' INDEXED BY idx_inbox_actor_due' : ''}
 INNER JOIN actors a ON a.id = i.target_actor_id
 WHERE i.drained_at IS NULL
   AND i.target_actor_id != 'user'
   AND ${inboxDueSql('i', hasDeliveredAt)}
   AND i.read_urgency != 'next'
   AND ${soonInboxReadySql('i')}
   AND a.status NOT IN ('running', 'held', 'exited', 'killed', 'closed')
   ${exclusion}
 GROUP BY i.target_actor_id
 ORDER BY (a.kind = 'root') DESC, MIN(i.seq) ASC
 LIMIT ?`;
}

function nextCandidateDueAtSql(hasActorDueIndex: boolean, hasDeliveredAt: boolean, hasBatches: boolean): string {
  // This deadline is only a poll hint. Once it passes, wait for the
  // marking transaction to change data_version instead of busy polling.
  const deadline = hasBatches
    ? `(SELECT due_at FROM soon_batches
    WHERE actor_id = i.target_actor_id AND epoch = json_extract(i.payload, '$._soonBatch') AND due_at > ?)`
    : 'NULL';
  return `SELECT MIN(
   CASE
     WHEN i.read_urgency = 'soon' AND NOT ${soonFlushedSql('i')} THEN
       CASE WHEN ${soonBatchPendingSql('i')} THEN ${deadline} ELSE MAX(i.created_at, i.deliver_at) + ? END
     ELSE i.deliver_at
   END
 ) AS next_due_at
 FROM inbox i${hasActorDueIndex ? ' INDEXED BY idx_inbox_actor_due' : ''}
 INNER JOIN actors a ON a.id = i.target_actor_id
 WHERE i.drained_at IS NULL
   AND i.target_actor_id != 'user'
   AND ${inboxDeliveryReadySql('i', hasDeliveredAt)}
   AND i.read_urgency != 'next'
   AND a.status NOT IN ('running', 'held', 'exited', 'killed', 'closed')`;
}

export class ReadOnlyInboxReader {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly metrics: ReadOnlyStoreMetrics;
  private stmtInboxPeek: StatementSync;
  private stmtInboxHasWaking: StatementSync;
  private stmtInboxPeekWaking: StatementSync;
  private readonly stmtInboxSentSince: StatementSync;
  private readonly stmtDataVersion: StatementSync;
  private hasActorDueIndex: boolean;
  private hasSoonBatches = false;
  private hasDeliveredAtCol: boolean;
  private stmtFindCandidates: StatementSync | null = null;
  private stmtNextCandidateDueAt: StatementSync | null = null;
  private emptyCandidatesCache: {
    dataVersion: number;
    nextDueAt: number | null;
    soonWakeupMs: number;
  } | null = null;

  constructor(db: DatabaseSync, now: () => number, metrics: ReadOnlyStoreMetrics) {
    this.db = db;
    this.now = now;
    this.metrics = metrics;
    this.hasActorDueIndex = getTableIndexes(this.db, 'inbox').has('idx_inbox_actor_due');
    this.hasDeliveredAtCol = hasTableColumn(this.db, 'inbox', 'delivered_at');
    this.stmtInboxPeek = this.prepareInboxPeekStmt(this.hasDeliveredAtCol);
    this.stmtInboxHasWaking = this.prepareInboxHasWakingStmt(this.hasDeliveredAtCol);
    this.stmtInboxPeekWaking = this.prepareInboxPeekWakingStmt(this.hasDeliveredAtCol);
    this.stmtInboxSentSince = this.db.prepare(
      `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at
       FROM inbox
       WHERE sender_id = ? AND created_at >= ? AND seq > ?
       ORDER BY seq ASC`,
    );
    this.stmtDataVersion = this.db.prepare(`PRAGMA data_version`);
  }

  getDataVersion(): number {
    const row = this.stmtDataVersion.get() as { data_version?: number } | undefined;
    return Number(row?.data_version ?? 0);
  }

  getEmptyCandidatesNextDueAt(): number | null {
    return this.emptyCandidatesCache?.nextDueAt ?? null;
  }

  // Routing eligibility lives in the runner. Stream one ordered snapshot so a
  // blocked prefix cannot exhaust a page or require growing SQL exclusion lists.
  *iterateCandidateActors(
    now: number,
    excludedActorIds: ReadonlySet<string>,
    soonWakeupMs: number,
  ): IterableIterator<string> {
    const safeSoonWakeupMs = Math.max(0, Math.floor(soonWakeupMs));
    const dv = this.getDataVersion();
    const cached = this.emptyCandidatesCache;
    if (
      cached !== null &&
      cached.dataVersion === dv &&
      (cached.nextDueAt === null || (now < cached.nextDueAt && safeSoonWakeupMs >= cached.soonWakeupMs))
    ) {
      return;
    }

    const hasDeliveredAt = this.resolveHasDeliveredAtCol();
    this.metrics.sqliteReads += 1;
    this.stmtFindCandidates ??= prepareInboxQuery(this.db, findCandidatesSql(this.hasActorDueIndex, hasDeliveredAt));
    const soonCutoff = now - safeSoonWakeupMs;
    let sawSqlRow = false;
    for (const row of this.stmtFindCandidates.iterate(now, soonCutoff, -1)) {
      if (!sawSqlRow) {
        sawSqlRow = true;
        this.emptyCandidatesCache = null;
      }
      const id = row.target_actor_id as string;
      if (!excludedActorIds.has(id)) yield id;
    }
    if (!sawSqlRow) {
      if (!this.stmtNextCandidateDueAt) {
        this.hasSoonBatches = hasTable(this.db, 'soon_batches');
        this.stmtNextCandidateDueAt = prepareInboxQuery(
          this.db,
          nextCandidateDueAtSql(this.hasActorDueIndex, hasDeliveredAt, this.hasSoonBatches),
        );
      }
      const params = this.hasSoonBatches ? [now, safeSoonWakeupMs] : [safeSoonWakeupMs];
      const dueRow = this.stmtNextCandidateDueAt.get(...params) as
        | { next_due_at: number | null }
        | undefined;
      const nextDueAt =
        typeof dueRow?.next_due_at === 'number' && Number.isFinite(dueRow.next_due_at)
          ? dueRow.next_due_at
          : null;
      this.emptyCandidatesCache = { dataVersion: dv, nextDueAt, soonWakeupMs: safeSoonWakeupMs };
    }
  }

  findCandidateActors(
    now: number = this.now(),
    excludedActorIds: ReadonlySet<string> = new Set(),
    soonWakeupMs: number = DEFAULT_SOON_WAKEUP_MS,
    limit: number = 16,
  ): string[] {
    const hasDeliveredAt = this.resolveHasDeliveredAtCol();
    this.metrics.sqliteReads += 1;
    const soonCutoff = now - Math.max(0, Math.floor(soonWakeupMs));
    const safeLimit = Math.max(1, Math.min(64, Math.floor(limit)));
    if (excludedActorIds.size === 0) {
      if (!this.stmtFindCandidates) {
        this.stmtFindCandidates = prepareInboxQuery(this.db, findCandidatesSql(this.hasActorDueIndex, hasDeliveredAt));
      }
      const rows = this.stmtFindCandidates.all(now, soonCutoff, safeLimit) as Array<{ target_actor_id: string }>;
      return rows.map((r) => r.target_actor_id);
    }
    const excluded = [...excludedActorIds];
    const rows = prepareInboxQuery(
      this.db,
      findCandidatesSql(this.hasActorDueIndex, hasDeliveredAt, excluded.length),
    ).all(now, soonCutoff, ...excluded, safeLimit) as Array<{ target_actor_id: string }>;
    return rows.map((r) => r.target_actor_id);
  }

  peek(actorId: string, limit: number): InboxRecord[] {
    this.resolveHasDeliveredAtCol();
    this.metrics.sqliteReads += 1;
    const rows = this.stmtInboxPeek.all(actorId, this.now(), limit) as unknown as InboxRow[];
    return rows.map(mapInboxRow);
  }

  hasWaking(actorId: string): boolean {
    this.resolveHasDeliveredAtCol();
    this.metrics.sqliteReads += 1;
    const row = this.stmtInboxHasWaking.get(actorId, this.now()) as { ok?: number } | undefined;
    return row !== undefined;
  }

  peekWaking(actorId: string, limit: number): InboxRecord[] {
    this.resolveHasDeliveredAtCol();
    this.metrics.sqliteReads += 1;
    const rows = this.stmtInboxPeekWaking.all(actorId, this.now(), limit) as unknown as InboxRow[];
    return rows.map(mapInboxRow);
  }

  getBySeqs(actorId: string, seqs: readonly number[], includeDrained = false): InboxRecord[] {
    const clean = [...new Set(seqs.filter((s) => typeof s === 'number' && Number.isInteger(s) && s > 0))];
    if (clean.length === 0) return [];
    const hasDeliveredAt = this.resolveHasDeliveredAtCol();
    this.metrics.sqliteReads += 1;
    const placeholders = sqlPlaceholders(clean.length);
    const rows = this.db
      .prepare(
        `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at
         FROM inbox
         WHERE target_actor_id = ? ${includeDrained ? '' : 'AND drained_at IS NULL'} AND ${inboxDeliveryReadySql('inbox', hasDeliveredAt)} AND seq IN (${placeholders})
         ORDER BY seq ASC`,
      )
      .all(actorId, ...clean) as unknown as InboxRow[];
    return rows.map(mapInboxRow);
  }

  latestSeq(): number {
    this.metrics.sqliteReads += 1;
    return Number(this.db.prepare('SELECT MAX(seq) AS seq FROM inbox').get()?.seq ?? 0);
  }

  userPostDedup(sender: string, key: string, kind: string, refId?: string | null) {
    this.metrics.sqliteReads += 1;
    if (isIdempotentInboxDedup(key, kind)) {
      const prior = this.db.prepare(SELECT_INBOX_BY_DEDUP_KEY).get('user', key, sender);
      return { idempotent: true as const, priorSeq: prior ? Number(prior.seq) : null };
    }
    return { idempotent: false as const, replaced: findSupersededInboxSeqs(this.db, 'user', key, sender, refId) };
  }

  isCloseNotification(row: InboxRecord): boolean {
    const { closeEventId } = row.payload;
    if (typeof closeEventId !== 'number' || !Number.isSafeInteger(closeEventId) || closeEventId <= 0) return false;
    this.metrics.sqliteReads += 1;
    return !!this.db
      .prepare('SELECT 1 FROM issue_close_events WHERE id = ? AND issue_id = ? AND inbox_seq = ?')
      .get(closeEventId, row.refId, row.seq);
  }

  takenDuringTurn(actorId: string, turnId: string, leaseEpoch: number, startedAt: number): Map<number, number> {
    this.metrics.sqliteReads += 1;
    const rows = this.db
      .prepare(`
        SELECT payload FROM sync_actions INDEXED BY idx_sync_actions_ts
        WHERE ts >= ? AND entity_type = 'inbox' AND op = 'event'
          AND json_extract(payload, '$.actorId') = ? AND json_extract(payload, '$.turnId') = ?
          AND json_extract(payload, '$.leaseEpoch') = ? AND json_extract(payload, '$.takenThrough') IS NOT NULL
        ORDER BY ts, seq
      `)
      .all(startedAt, actorId, turnId, leaseEpoch);
    const taken = new Map<number, number>();
    for (const row of rows) {
      const { seqs, takenThrough } = JSON.parse(String(row.payload));
      for (const seq of seqs) if (!taken.has(seq)) taken.set(seq, takenThrough);
    }
    return taken;
  }

  // A released batch can contain both cancelled and reclaimable inputs.
  // Only the selected deliveries carry the conversation stop reason.
  conversationStops(actorId: string, seqs: readonly number[]): Array<{ seq: number; turnId: string }> {
    if (!seqs.length) return [];
    this.metrics.sqliteReads += 1;
    const rows = this.db
      .prepare(`
        SELECT i.inbox_seq, i.failure_reason, a.turn_id
        FROM turn_attempt_inbox i JOIN turn_attempts a USING (actor_id, attempt_id)
        WHERE i.actor_id = ? AND i.inbox_seq IN (SELECT value FROM json_each(?))
          AND i.status = 'released' AND i.failure_reason IS NOT NULL
      `)
      .all(actorId, JSON.stringify(seqs));
    return rows
      .filter((row) => chatStopScope(String(row.failure_reason)) === 'conversation')
      .map((row) => ({ seq: Number(row.inbox_seq), turnId: String(row.turn_id) }));
  }

  // Retry membership comes from the execution ledger. Never borrow the last
  // assistant message of another turn merely because it used the same actor.
  retryReplyStates(actorId: string, seqs: readonly number[]) {
    this.metrics.sqliteReads += 1;
    const rows = this.db
      .prepare(`
        SELECT DISTINCT state FROM (
          SELECT json_extract(m.meta, '$.ownerReplyState') AS state,
            row_number() OVER (PARTITION BY i.inbox_seq ORDER BY a.lease_epoch DESC, m.rowid DESC) AS n
          FROM turn_attempt_inbox i
          JOIN turn_attempts a ON a.actor_id = i.actor_id AND a.attempt_id = i.attempt_id
          JOIN messages_meta m ON m.turn_id = a.turn_id AND m.actor_id = a.actor_id
          WHERE i.actor_id = ? AND i.inbox_seq IN (SELECT value FROM json_each(?))
            AND i.status IN ('failed','interrupted') AND m.role = 'assistant'
            AND json_type(m.meta, '$.ownerReplyState') = 'object'
        ) WHERE n = 1
      `)
      .all(actorId, JSON.stringify(seqs));
    return rows.map(
      (row) =>
        JSON.parse(String(row.state)) as {
          answered: number[];
          pending: number[];
          keyed?: [number, number[]][];
        },
    );
  }

  listSentSince(senderId: string, sinceMs: number, afterSeq: number): InboxRecord[] {
    this.metrics.sqliteReads += 1;
    const rows = this.stmtInboxSentSince.all(senderId, sinceMs, afterSeq) as unknown as InboxRow[];
    return rows.map(mapInboxRow);
  }

  private prepareInboxPeekStmt(hasDeliveredAt: boolean): StatementSync {
    return this.db.prepare(
      `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at
       FROM inbox
       WHERE target_actor_id = ? AND drained_at IS NULL AND ${inboxDueSql('inbox', hasDeliveredAt)}
       ORDER BY seq ASC
       LIMIT ?`,
    );
  }

  private prepareInboxHasWakingStmt(hasDeliveredAt: boolean): StatementSync {
    return this.db.prepare(
      `SELECT 1 AS ok
       FROM inbox
       WHERE target_actor_id = ? AND drained_at IS NULL AND ${inboxDueSql('inbox', hasDeliveredAt)} AND read_urgency != 'next'
       LIMIT 1`,
    );
  }

  private prepareInboxPeekWakingStmt(hasDeliveredAt: boolean): StatementSync {
    return this.db.prepare(
      `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at
       FROM inbox
       WHERE target_actor_id = ? AND drained_at IS NULL AND ${inboxDueSql('inbox', hasDeliveredAt)} AND read_urgency != 'next'
       ORDER BY seq ASC
       LIMIT ?`,
    );
  }

  private resolveHasDeliveredAtCol(): boolean {
    if (this.hasDeliveredAtCol) return true;
    if (!hasTableColumn(this.db, 'inbox', 'delivered_at')) return false;
    this.hasDeliveredAtCol = true;
    this.hasActorDueIndex = getTableIndexes(this.db, 'inbox').has('idx_inbox_actor_due');
    this.stmtInboxPeek = this.prepareInboxPeekStmt(true);
    this.stmtInboxHasWaking = this.prepareInboxHasWakingStmt(true);
    this.stmtInboxPeekWaking = this.prepareInboxPeekWakingStmt(true);
    this.stmtFindCandidates = null;
    this.stmtNextCandidateDueAt = null;
    this.emptyCandidatesCache = null;
    return true;
  }
}
