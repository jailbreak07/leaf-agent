import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { prepareInboxQuery, readDbVersionSnapshot } from '../db.ts';
import { parseInboxPayloadFlags } from '../owner-inbox.ts';

const DELAYED_UNREAD_EXCLUDED_KINDS = new Set(['alarm', 'idle_sweep', 'wait.satisfied', 'issue.read']);

function isDelayedUnreadPayloadExcluded(payload: string | null | undefined): boolean {
  const flags = parseInboxPayloadFlags(payload);
  return flags.cancelled || flags.cc || flags.quiet;
}

export interface DelayedUserInboxEntry {
  refId: string;
  deliverAt: number;
  consoleSeenAt: number | null;
}

interface RawDelayedUserInboxRow {
  seq: number;
  ref_id: string | null;
  target_actor_id?: string;
  kind?: string;
  payload?: string;
  deliver_at: number;
  drained_at?: number | null;
  console_seen_at: number | null;
  created_at?: number;
}

const DELAYED_USER_INBOX_PREDICATE_SQL = `AND +ref_id IS NOT NULL
  AND deliver_at > created_at
  AND (console_seen_at IS NULL OR console_seen_at < deliver_at)
  AND NOT (drained_at IS NOT NULL AND drained_at < deliver_at)
  AND kind NOT IN ('alarm', 'idle_sweep', 'wait.satisfied', 'issue.read')
  AND (NOT json_valid(payload) OR (
    COALESCE(json_extract(payload, '$.cc'), 0) != 1
    AND COALESCE(LOWER(TRIM(CAST(json_extract(payload, '$.signal') AS TEXT))), '') != 'quiet'
    AND COALESCE(json_extract(payload, '$.cancelled'), 0) != 1
    AND COALESCE(json_extract(payload, '$._schedule.cancelled'), 0) != 1
  ))`;

/**
 * Single Source of Truth SQL for one-time cold seeding of active (unseen or prematurely-seen)
 * delayed Owner inbox rows (`deliver_at > created_at`).
 */
export function buildDelayedUserInboxColdSql(indexed = false): string {
  return `SELECT seq, ref_id, deliver_at, console_seen_at
FROM inbox${indexed ? ' INDEXED BY idx_inbox_delayed_user' : ''}
WHERE target_actor_id = 'user'
  ${DELAYED_USER_INBOX_PREDICATE_SQL}`;
}

/**
 * Single Source of Truth SQL for O(delta) catch-up of active delayed Owner inbox rows.
 * Locks `INTEGER PRIMARY KEY (rowid > ?)` via `+target_actor_id` and `+ref_id`.
 */
export function buildDelayedUserInboxDeltaSql(): string {
  return `SELECT seq, ref_id, deliver_at, console_seen_at
FROM inbox
WHERE seq > ?
  AND +target_actor_id = 'user'
  ${DELAYED_USER_INBOX_PREDICATE_SQL}`;
}

/**
 * Single Source of Truth primary-key lookup SQL for verifying a tracked delayed Owner inbox row
 * without dynamically compiling `WHERE seq IN (...)` statements.
 */
export function buildDelayedUserInboxBySeqSql(): string {
  return `SELECT seq, ref_id, target_actor_id, kind, payload, deliver_at, drained_at, console_seen_at, created_at
FROM inbox
WHERE seq = ?`;
}

/**
 * Bounded, DB-versioned cache of active delayed Owner inbox rows (`deliver_at > created_at`)
 * supporting O(delta) catch-up and primary-key re-verification without full inbox scans.
 */
export class DelayedUserInboxCache {
  private readonly db: DatabaseSync;
  private readonly inboxIndexes: ReadonlySet<string>;
  private readonly stmtInboxSeqBounds: StatementSync;
  private dv = -1;
  private sv = -1;
  private tc = -1;
  private lastSeq = -1;
  private minSeq = 0;
  private readonly bySeq = new Map<number, DelayedUserInboxEntry>();
  private stmtCold: StatementSync | null = null;
  private stmtDelta: StatementSync | null = null;
  private stmtBySeq: StatementSync | null = null;

  constructor(
    db: DatabaseSync,
    inboxIndexes: ReadonlySet<string>,
    stmtInboxSeqBounds: StatementSync,
  ) {
    this.db = db;
    this.inboxIndexes = inboxIndexes;
    this.stmtInboxSeqBounds = stmtInboxSeqBounds;
  }

  get size(): number {
    return this.bySeq.size;
  }

  entries(): IterableIterator<[number, DelayedUserInboxEntry]> {
    return this.bySeq.entries();
  }

  private ensureStmts(): {
    stmtCold: StatementSync;
    stmtDelta: StatementSync;
    stmtBySeq: StatementSync;
  } {
    if (!this.stmtCold) {
      this.stmtCold = prepareInboxQuery(
        this.db,
        buildDelayedUserInboxColdSql(this.inboxIndexes.has('idx_inbox_delayed_user')),
      );
    }
    if (!this.stmtDelta) {
      this.stmtDelta = this.db.prepare(buildDelayedUserInboxDeltaSql());
    }
    if (!this.stmtBySeq) {
      this.stmtBySeq = this.db.prepare(buildDelayedUserInboxBySeqSql());
    }
    return {
      stmtCold: this.stmtCold,
      stmtDelta: this.stmtDelta,
      stmtBySeq: this.stmtBySeq,
    };
  }

  sync(cutoverAt: number): void {
    const { dataVersion: dv, schemaVersion: sv, totalChanges: tc } =
      readDbVersionSnapshot(this.db) ?? { dataVersion: 0, schemaVersion: 0, totalChanges: 0 };

    const schemaChanged = this.sv !== -1 && this.sv !== sv;
    if (schemaChanged) {
      this.stmtCold = null;
      this.stmtDelta = null;
      this.stmtBySeq = null;
    }

    if (
      this.lastSeq >= 0 &&
      !schemaChanged &&
      this.dv === dv &&
      this.sv === sv &&
      this.tc === tc
    ) {
      if (cutoverAt > 0 && this.bySeq.size > 0) {
        for (const [seq, entry] of this.bySeq) {
          if (entry.deliverAt < cutoverAt) {
            this.bySeq.delete(seq);
          }
        }
      }
      return;
    }

    const { stmtCold, stmtDelta, stmtBySeq } = this.ensureStmts();

    const setCandidate = (r: RawDelayedUserInboxRow) => {
      const refId = r.ref_id;
      if (!refId) return;
      const deliverAt = Number(r.deliver_at);
      if (cutoverAt > 0 && deliverAt < cutoverAt) return;
      const consoleSeenAt =
        r.console_seen_at !== null && r.console_seen_at !== undefined
          ? Number(r.console_seen_at)
          : null;
      if (consoleSeenAt !== null && consoleSeenAt >= deliverAt) return;
      this.bySeq.set(Number(r.seq), { refId, deliverAt, consoleSeenAt });
    };

    const rebuild = () => {
      this.bySeq.clear();
      const bounds = this.stmtInboxSeqBounds.get() as { min_seq: number; max_seq: number } | undefined;
      let maxSeq = Number(bounds?.max_seq ?? 0);
      const minSeq = Number(bounds?.min_seq ?? 0);
      if (maxSeq > 0) {
        const rows = stmtCold.all() as unknown as RawDelayedUserInboxRow[];
        for (const r of rows) {
          const s = Number(r.seq);
          if (s > maxSeq) maxSeq = s;
          setCandidate(r);
        }
      }
      this.lastSeq = maxSeq;
      this.minSeq = minSeq;
      this.dv = dv;
      this.sv = sv;
      this.tc = tc;
    };

    if (this.lastSeq < 0 || schemaChanged) {
      rebuild();
      return;
    }

    const bounds = this.stmtInboxSeqBounds.get() as { min_seq: number; max_seq: number } | undefined;
    const minSeq = Number(bounds?.min_seq ?? 0);
    const maxSeq = Number(bounds?.max_seq ?? 0);

    if (maxSeq < this.lastSeq || (this.minSeq > 0 && minSeq > this.minSeq)) {
      rebuild();
      return;
    }

    const existingSeqs = [...this.bySeq.keys()];

    if (maxSeq > this.lastSeq) {
      const delta = stmtDelta.all(this.lastSeq) as unknown as RawDelayedUserInboxRow[];
      for (const r of delta) {
        const s = Number(r.seq);
        if (s > this.lastSeq) this.lastSeq = s;
        setCandidate(r);
      }
      if (maxSeq > this.lastSeq) this.lastSeq = maxSeq;
    }

    // Re-verify existing tracked delayed seqs using a single pre-prepared primary-key
    // statement (zero dynamic `WHERE seq IN (...)` recompilation) and evict deleted, properly-read,
    // cancelled, excluded, or pre-cutover rows so the cache remains strictly bounded.
    for (const seq of existingSeqs) {
      const row = stmtBySeq.get(seq) as RawDelayedUserInboxRow | undefined;
      if (!row) {
        this.bySeq.delete(seq);
        continue;
      }
      const deliverAt = Number(row.deliver_at);
      const createdAt = Number(row.created_at ?? 0);
      const drainedAt =
        row.drained_at !== null && row.drained_at !== undefined ? Number(row.drained_at) : null;
      const consoleSeenAt =
        row.console_seen_at !== null && row.console_seen_at !== undefined
          ? Number(row.console_seen_at)
          : null;
      const normKind = typeof row.kind === 'string' ? row.kind.trim().toLowerCase() : '';
      const stillEligible =
        row.target_actor_id === 'user' &&
        Boolean(row.ref_id) &&
        deliverAt > createdAt &&
        (consoleSeenAt === null || consoleSeenAt < deliverAt) &&
        !(drainedAt !== null && drainedAt < deliverAt) &&
        !(cutoverAt > 0 && deliverAt < cutoverAt) &&
        !DELAYED_UNREAD_EXCLUDED_KINDS.has(normKind) &&
        !isDelayedUnreadPayloadExcluded(row.payload);
      if (!stillEligible) {
        this.bySeq.delete(seq);
      } else {
        this.bySeq.set(seq, {
          refId: row.ref_id!,
          deliverAt,
          consoleSeenAt,
        });
      }
    }

    this.minSeq = minSeq;
    this.dv = dv;
    this.sv = sv;
    this.tc = tc;
  }
}
