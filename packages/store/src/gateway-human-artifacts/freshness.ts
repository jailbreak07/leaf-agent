import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { getTableIndexes, hasTable, hasTableColumn, readDbVersionSnapshot, withPinnedDbSchema } from '../db.ts';
import { hasArtifactMarker } from '../deliverable-links.ts';
import {
  ARTIFACT_INBOX_APPEND_SQL,
  ARTIFACTS_OWNER_INBOX_PREDICATE_SQL,
  markerSql,
} from './types.ts';

function issueHasArtifactRefs(db: DatabaseSync, issueId: string, includeBodyAndRetired: boolean): boolean {
  if (includeBodyAndRetired) {
    const row = db.prepare(`SELECT body, meta FROM issues WHERE id = ? LIMIT 1`).get(issueId) as
      | { body?: string; meta?: string }
      | undefined;
    if (row && (hasArtifactMarker(row.body ?? '') || hasArtifactMarker(row.meta ?? ''))) return true;
  }
  const delivSql = includeBodyAndRetired
    ? `SELECT 1 FROM deliverables WHERE source_kind = 'issue' AND source_id = ? LIMIT 1`
    : `SELECT 1 FROM deliverables WHERE source_kind = 'issue' AND source_id = ? AND removed_from_source = 0 LIMIT 1`;
  if (db.prepare(delivSql).get(issueId)) return true;
  if (
    db
      .prepare(`SELECT 1 FROM inbox WHERE ref_id = ? AND kind = 'issue_say' AND ${markerSql('payload')} LIMIT 1`)
      .get(issueId)
  ) {
    return true;
  }
  return Boolean(
    db
      .prepare(`SELECT 1 FROM issue_close_events WHERE issue_id = ? AND ${markerSql('summary')} LIMIT 1`)
      .get(issueId),
  );
}

export function issueHasDeliverableReferences(db: DatabaseSync, issueId: string): boolean {
  return issueHasArtifactRefs(db, issueId, false);
}

export function getHumanArtifactsMutationWatermark(db: DatabaseSync): string {
  const row = db
    .prepare(
      `SELECT
         (SELECT COALESCE(MAX(rowid), 0) FROM deliverables) AS d,
         (SELECT COALESCE(MAX(seq), 0) FROM inbox) AS ib,
         (SELECT COALESCE(MAX(rowid), 0) FROM owner_requests) AS r,
         (SELECT COALESCE(MAX(rowid), 0) FROM issue_close_events) AS c`,
    )
    .get() as { d?: number; ib?: number; r?: number; c?: number };
  return `${Number(row.d ?? 0)}:${Number(row.ib ?? 0)}:${Number(row.r ?? 0)}:${Number(row.c ?? 0)}`;
}

interface ArtifactsFreshnessProbeRow {
  db_epoch: string | null;
  sync_seq: number;
  message_rowid: number;
  max_deliv_mtime: number;
  issue_sync_seq: number;
  inbox_sync_seq: number;
  max_issue_ts: number;
  max_issue_exposed: number;
  max_issue_rowid: number;
  max_deliv_rowid: number;
  max_deliv_at: number;
  max_deliv_exposed: number;
  max_inbox_seq: number;
  min_inbox_seq: number;
  max_inbox_drained_at: number;
  max_turn_epoch: number;
  max_turn_settled_at: number;
  max_recent_turn_updated_at: number;
  max_turn_takes_seq: number;
  max_req_rowid: number;
  min_open_req_issue: string;
  max_open_req_issue: string;
  max_close_id: number | null;
}

const MAX_ARTIFACTS_INBOX_DELTA_SCAN = 2048;

interface ArtifactsFreshnessState {
  dv: number;
  sv: number;
  tc: number;
  initialized: boolean;
  seed: string;
  token: string;
  issueArtifactGen: number;
  prevDirectArtifactEdges: string;
  hasCloseEvents: boolean;
  prevSyncSeq: number;
  prevMessageRowid: number;
  prevIssueSyncSeq: number;
  prevInboxSyncSeq: number;
  prevMaxIssueTs: number;
  prevMaxIssueExposed: number;
  prevMaxIssueRowid: number;
  prevMaxInboxSeq: number;
  prevMinInboxSeq: number;
  prevMinOwnerInboxSeq: number;
  prevMaxInboxDrainedAt: number;
  prevTurnActivitySig: string;
  knownArtifactIssueIds: Set<string>;
  stmtProbe: StatementSync;
  stmtIssueSyncDelta: StatementSync;
  stmtInboxSyncDelta: StatementSync;
  stmtInboxDeltaOwnerHit: StatementSync;
  stmtInboxDrainedOwnerHit: StatementSync | null;
  stmtMinOwnerInboxSeq: StatementSync;
  stmtInboxBySeqOwnerCheck: StatementSync;
}

const artifactsFreshnessByDb = new WeakMap<DatabaseSync, ArtifactsFreshnessState>();

export function getArtifactsFreshnessHasCloseEvents(db: DatabaseSync): boolean {
  return artifactsFreshnessByDb.get(db)!.hasCloseEvents;
}

export function noteKnownArtifactIssueIds(db: DatabaseSync, ids: ReadonlySet<string>): void {
  const st = artifactsFreshnessByDb.get(db);
  if (st && ids.size > 0) {
    for (const id of ids) {
      if (st.knownArtifactIssueIds.size >= 10_000) break;
      st.knownArtifactIssueIds.add(id);
    }
  }
}

function didArtifactsInboxSyncDeltaMutate(
  delta: ReadonlyArray<{ seq: number; entity_id: string; op: string }>,
  prevMaxInboxSeq: number,
  newRowsCheckedClean: boolean,
  stmtInboxBySeqOwnerCheck: StatementSync,
): boolean {
  if (delta.length === 0 || delta.length > 50) return true;
  let checkedCount = 0;
  for (const d of delta) {
    if (d.op === 'delete') return true;
    const rawIds = d.entity_id.trim();
    if (!rawIds) continue;
    const parts = rawIds.split(',');
    if (parts.length > 64) return true;
    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const seqNum = Number(trimmed);
      if (!Number.isInteger(seqNum) || seqNum <= 0) return true;
      if (seqNum > prevMaxInboxSeq && newRowsCheckedClean) continue;
      checkedCount += 1;
      if (checkedCount > 64) return true;
      const row = stmtInboxBySeqOwnerCheck.get(seqNum) as { owner_rel?: number } | undefined;
      if (!row || Number(row.owner_rel) === 1) return true;
    }
  }
  return false;
}

function getOrCreateArtifactsFreshnessState(
  db: DatabaseSync,
  snap = readDbVersionSnapshot(db) ?? { dataVersion: 0, schemaVersion: 0, totalChanges: 0 },
): ArtifactsFreshnessState {
  let st = artifactsFreshnessByDb.get(db);
  if (st && (st.sv === -1 || st.sv === snap.schemaVersion)) return st;

  const epoch = hasTable(db, 'kernel_meta') ? "(SELECT val FROM kernel_meta WHERE key = 'db_epoch')" : 'NULL';
  const messages = hasTable(db, 'messages_meta') ? '(SELECT COALESCE(MAX(rowid), 0) FROM messages_meta)' : '0';
  const mtime = hasTableColumn(db, 'deliverables', 'content_mtime')
    ? '(SELECT COALESCE(MAX(content_mtime), 0) FROM deliverables WHERE content_mtime IS NOT NULL)'
    : '0';
  const hasInboxDrainedAt = hasTableColumn(db, 'inbox', 'drained_at');
  const maxInboxDrainedAtSql = hasInboxDrainedAt
    ? '(SELECT COALESCE(MAX(drained_at), 0) FROM inbox WHERE drained_at IS NOT NULL)'
    : '0';
  const hasTurnAttempts = hasTable(db, 'turn_attempts');
  const turnAttemptIndexes = hasTurnAttempts ? getTableIndexes(db, 'turn_attempts') : new Set<string>();
  const maxTurnEpochSql = hasTurnAttempts && turnAttemptIndexes.has('idx_turn_attempts_epoch')
    ? '(SELECT COALESCE(MAX(lease_epoch), 0) FROM turn_attempts)'
    : '0';
  const maxTurnSettledSql =
    hasTurnAttempts &&
    hasTableColumn(db, 'turn_attempts', 'settled_at') &&
    turnAttemptIndexes.has('idx_turn_attempts_settled_gc')
      ? "(SELECT COALESCE(MAX(settled_at), 0) FROM turn_attempts WHERE status != 'running' AND settled_at IS NOT NULL)"
      : '0';
  const maxRecentTurnUpdatedSql =
    hasTurnAttempts &&
    hasTableColumn(db, 'turn_attempts', 'updated_at') &&
    turnAttemptIndexes.has('idx_turn_attempts_updated')
      ? '(SELECT COALESCE(MAX(updated_at), 0) FROM turn_attempts)'
      : '0';
  const maxTurnTakesSeqSql = hasTable(db, 'turn_attempt_takes')
    ? '(SELECT COALESCE(MAX(inbox_seq), 0) FROM turn_attempt_takes)'
    : '0';
  st = {
    dv: -1,
    sv: snap.schemaVersion,
    tc: -1,
    initialized: false,
    seed: '',
    token: '',
    issueArtifactGen: 0,
    prevDirectArtifactEdges: '',
    hasCloseEvents: false,
    prevSyncSeq: -1,
    prevMessageRowid: -1,
    prevIssueSyncSeq: -1,
    prevInboxSyncSeq: -1,
    prevMaxIssueTs: -1,
    prevMaxIssueExposed: -1,
    prevMaxIssueRowid: -1,
    prevMaxInboxSeq: -1,
    prevMinInboxSeq: -1,
    prevMinOwnerInboxSeq: 0,
    prevMaxInboxDrainedAt: -1,
    prevTurnActivitySig: '',
    knownArtifactIssueIds: new Set<string>(),
    stmtProbe: db.prepare(
      `SELECT
         ${epoch} AS db_epoch,
         ${messages} AS message_rowid,
         ${mtime} AS max_deliv_mtime,
         (SELECT COALESCE(MAX(seq), 0) FROM sync_actions) AS sync_seq,
         (SELECT COALESCE(MAX(seq), 0) FROM sync_actions WHERE entity_type = 'issue') AS issue_sync_seq,
         (SELECT COALESCE(MAX(seq), 0) FROM sync_actions WHERE entity_type = 'inbox') AS inbox_sync_seq,
         (SELECT COALESCE(MAX(updated_at), 0) FROM issues) AS max_issue_ts,
         (SELECT COALESCE(MAX(owner_exposed_at), 0) FROM issues WHERE owner_exposed_at IS NOT NULL) AS max_issue_exposed,
         (SELECT COALESCE(MAX(rowid), 0) FROM issues) AS max_issue_rowid,
         (SELECT COALESCE(MAX(rowid), 0) FROM deliverables) AS max_deliv_rowid,
         (SELECT COALESCE(MAX(at), 0) FROM deliverables) AS max_deliv_at,
         (SELECT COALESCE(MAX(human_exposed_at), 0) FROM deliverables WHERE human_exposed_at IS NOT NULL) AS max_deliv_exposed,
         (SELECT COALESCE(MAX(seq), 0) FROM inbox) AS max_inbox_seq,
         (SELECT COALESCE(MIN(seq), 0) FROM inbox) AS min_inbox_seq,
         ${maxInboxDrainedAtSql} AS max_inbox_drained_at,
         ${maxTurnEpochSql} AS max_turn_epoch,
         ${maxTurnSettledSql} AS max_turn_settled_at,
         ${maxRecentTurnUpdatedSql} AS max_recent_turn_updated_at,
         ${maxTurnTakesSeqSql} AS max_turn_takes_seq,
         (SELECT COALESCE(MAX(rowid), 0) FROM owner_requests) AS max_req_rowid,
         (SELECT COALESCE(MIN(issue_id), '') FROM owner_requests WHERE resolved_at IS NULL) AS min_open_req_issue,
         (SELECT COALESCE(MAX(issue_id), '') FROM owner_requests WHERE resolved_at IS NULL) AS max_open_req_issue,
         (SELECT MAX(id) FROM issue_close_events) AS max_close_id`,
    ),
    stmtIssueSyncDelta: db.prepare(
      `SELECT seq, entity_id, op FROM sync_actions WHERE entity_type = 'issue' AND seq > ? ORDER BY seq ASC LIMIT 51`,
    ),
    stmtInboxSyncDelta: db.prepare(
      `SELECT seq, entity_id, op FROM sync_actions WHERE entity_type = 'inbox' AND seq > ? ORDER BY seq ASC LIMIT 51`,
    ),
    stmtInboxDeltaOwnerHit: db.prepare(
      `SELECT 1 AS hit FROM inbox WHERE seq > ? AND ${ARTIFACT_INBOX_APPEND_SQL} LIMIT 1`,
    ),
    stmtInboxDrainedOwnerHit: hasInboxDrainedAt
      ? db.prepare(
          `SELECT 1 AS hit FROM inbox WHERE drained_at > ? AND ${ARTIFACT_INBOX_APPEND_SQL} LIMIT 1`,
        )
      : null,
    stmtMinOwnerInboxSeq: db.prepare(
      `SELECT COALESCE(MIN(seq), 0) AS seq FROM inbox WHERE ${ARTIFACTS_OWNER_INBOX_PREDICATE_SQL}`,
    ),
    stmtInboxBySeqOwnerCheck: db.prepare(
      `SELECT (CASE WHEN ${ARTIFACTS_OWNER_INBOX_PREDICATE_SQL} THEN 1 ELSE 0 END) AS owner_rel FROM inbox WHERE seq = ? LIMIT 1`,
    ),
  };
  artifactsFreshnessByDb.set(db, st);
  return st;
}

/**
 * O(1) `sync_actions(entity_type, seq)` + B-tree edge-seek freshness token for `GET /api/artifacts`.
 * Message appends, unrelated sync actions, internal inbox deliveries and
 * artifact-free issue updates leave the exposed corpus hot.
 */
export function getHumanArtifactsFreshnessToken(db: DatabaseSync): string {
  const snap = readDbVersionSnapshot(db) ?? { dataVersion: 0, schemaVersion: 0, totalChanges: 0 };
  return withPinnedDbSchema(db, () => readArtifactsFreshnessToken(db, snap));
}

export function readArtifactsFreshnessToken(db: DatabaseSync, snap: NonNullable<ReturnType<typeof readDbVersionSnapshot>>): string {
  const st = getOrCreateArtifactsFreshnessState(db, snap);
  if (st.dv === snap.dataVersion && st.sv === snap.schemaVersion && st.tc === snap.totalChanges && st.token) {
    return st.token;
  }

  const p = st.stmtProbe.get() as unknown as ArtifactsFreshnessProbeRow;
  st.hasCloseEvents = p.max_close_id !== null;
  const syncSeq = Number(p.sync_seq ?? 0);
  const messageRowid = Number(p.message_rowid ?? 0);
  const issueSyncSeq = Number(p.issue_sync_seq ?? 0);
  const inboxSyncSeq = Number(p.inbox_sync_seq ?? 0);
  const maxIssueTs = Number(p.max_issue_ts ?? 0);
  const maxIssueExposed = Number(p.max_issue_exposed ?? 0);
  const maxIssueRowid = Number(p.max_issue_rowid ?? 0);
  const maxInboxSeq = Number(p.max_inbox_seq ?? 0);
  const minInboxSeq = Number(p.min_inbox_seq ?? 0);
  const maxInboxDrainedAt = Number(p.max_inbox_drained_at ?? 0);
  const turnActivitySig =
    `${Number(p.max_turn_epoch ?? 0)}:${Number(p.max_turn_settled_at ?? 0)}:` +
    `${Number(p.max_recent_turn_updated_at ?? 0)}:${Number(p.max_turn_takes_seq ?? 0)}`;
  const directArtifactEdges =
    `${p.db_epoch ?? ''}:${p.max_deliv_mtime}:` +
    `${Number(p.max_deliv_rowid ?? 0)}:${Number(p.max_deliv_at ?? 0)}:${Number(p.max_deliv_exposed ?? 0)}:` +
    `${Number(p.max_req_rowid ?? 0)}:${String(p.min_open_req_issue ?? '')}:${String(p.max_open_req_issue ?? '')}:${Number(p.max_close_id ?? 0)}`;

  if (!st.initialized) {
    st.initialized = true;
    const minOwnerRow = st.stmtMinOwnerInboxSeq.get() as { seq?: number } | undefined;
    st.prevMinOwnerInboxSeq = Number(minOwnerRow?.seq ?? 0);
    st.seed = `${snap.schemaVersion}:${issueSyncSeq}:${inboxSyncSeq}:${maxIssueTs}:${maxIssueExposed}:${maxIssueRowid}:${maxInboxSeq}:${minInboxSeq}:${directArtifactEdges}`;
  } else {
    let artifactsMutated = directArtifactEdges !== st.prevDirectArtifactEdges;
    let inboxPrunedClean = false;
    let inboxDrainedClean = false;

    if (!artifactsMutated) {
      const issueTableMoved = maxIssueTs !== st.prevMaxIssueTs ||
        maxIssueExposed !== st.prevMaxIssueExposed ||
        maxIssueRowid !== st.prevMaxIssueRowid;
      if (issueSyncSeq < st.prevIssueSyncSeq) {
        artifactsMutated = true;
      } else if (issueSyncSeq > st.prevIssueSyncSeq) {
        const delta = st.stmtIssueSyncDelta.all(st.prevIssueSyncSeq) as unknown as Array<{
          seq: number;
          entity_id: string;
          op: string;
        }>;
        if (delta.length === 0 || delta.length > 50) {
          artifactsMutated = true;
        } else {
          for (const d of delta) {
            if (d.op === 'delete') {
              st.knownArtifactIssueIds.delete(d.entity_id);
              artifactsMutated = true;
              break;
            }
            const wasKnown = st.knownArtifactIssueIds.has(d.entity_id);
            if (wasKnown || issueHasArtifactRefs(db, d.entity_id, true)) {
              if (!wasKnown && st.knownArtifactIssueIds.size < 10_000) st.knownArtifactIssueIds.add(d.entity_id);
              artifactsMutated = true;
              break;
            }
          }
        }
      } else if (issueTableMoved) {
        artifactsMutated = true;
      }
    }

    if (!artifactsMutated) {
      let newRowsCheckedClean = false;
      if (maxInboxSeq < st.prevMaxInboxSeq) {
        if (st.prevMinOwnerInboxSeq > 0) {
          artifactsMutated = true;
        } else {
          inboxPrunedClean = true;
        }
      } else if (st.prevMinInboxSeq > 0 && minInboxSeq !== st.prevMinInboxSeq) {
        if (st.prevMinOwnerInboxSeq > 0 && (minInboxSeq === 0 || minInboxSeq > st.prevMinOwnerInboxSeq)) {
          artifactsMutated = true;
        } else {
          inboxPrunedClean = true;
        }
      }
      if (!artifactsMutated && maxInboxSeq > st.prevMaxInboxSeq) {
        if (
          maxInboxSeq - st.prevMaxInboxSeq > MAX_ARTIFACTS_INBOX_DELTA_SCAN ||
          st.stmtInboxDeltaOwnerHit.get(st.prevMaxInboxSeq)
        ) {
          artifactsMutated = true;
        } else {
          newRowsCheckedClean = true;
        }
      }

      if (!artifactsMutated && maxInboxDrainedAt !== st.prevMaxInboxDrainedAt) {
        if (
          (maxInboxDrainedAt < st.prevMaxInboxDrainedAt && !inboxPrunedClean) ||
          (maxInboxDrainedAt > st.prevMaxInboxDrainedAt &&
            (!st.stmtInboxDrainedOwnerHit || st.stmtInboxDrainedOwnerHit.get(st.prevMaxInboxDrainedAt)))
        ) {
          artifactsMutated = true;
        } else {
          inboxDrainedClean = true;
        }
      }

      if (!artifactsMutated) {
        if (inboxSyncSeq < st.prevInboxSyncSeq) {
          artifactsMutated = true;
        } else if (inboxSyncSeq > st.prevInboxSyncSeq) {
          const delta = st.stmtInboxSyncDelta.all(st.prevInboxSyncSeq) as unknown as Array<{
            seq: number;
            entity_id: string;
            op: string;
          }>;
          artifactsMutated = didArtifactsInboxSyncDeltaMutate(
            delta,
            st.prevMaxInboxSeq,
            newRowsCheckedClean,
            st.stmtInboxBySeqOwnerCheck,
          );
        }
      }
    }

    // A writer that bypasses the sync log can edit an older title, retire
    // an embed, or refresh the FTS index without moving a maximum. Fail
    // closed on unexplained commits, while recognizing raw message appends,
    // internal inbox drains/prunes, and turn_attempts-only commits.
    const turnActivityMoved = turnActivitySig !== st.prevTurnActivitySig;
    if (
      !artifactsMutated &&
      syncSeq === st.prevSyncSeq &&
      messageRowid === st.prevMessageRowid &&
      maxInboxSeq === st.prevMaxInboxSeq &&
      !inboxPrunedClean &&
      !inboxDrainedClean &&
      !turnActivityMoved
    ) {
      artifactsMutated = true;
    }
    if (artifactsMutated) {
      st.issueArtifactGen += 1;
      const minOwnerRow = st.stmtMinOwnerInboxSeq.get() as { seq?: number } | undefined;
      st.prevMinOwnerInboxSeq = Number(minOwnerRow?.seq ?? 0);
    }
  }

  st.prevDirectArtifactEdges = directArtifactEdges;
  st.prevSyncSeq = syncSeq;
  st.prevMessageRowid = messageRowid;
  st.prevIssueSyncSeq = issueSyncSeq;
  st.prevInboxSyncSeq = inboxSyncSeq;
  st.prevMaxIssueTs = maxIssueTs;
  st.prevMaxIssueExposed = maxIssueExposed;
  st.prevMaxIssueRowid = maxIssueRowid;
  st.prevMaxInboxSeq = maxInboxSeq;
  st.prevMinInboxSeq = minInboxSeq;
  st.prevMaxInboxDrainedAt = maxInboxDrainedAt;
  st.prevTurnActivitySig = turnActivitySig;
  st.dv = snap.dataVersion;
  st.sv = snap.schemaVersion;
  st.tc = snap.totalChanges;
  st.token = `${st.seed}|${st.issueArtifactGen}`;
  return st.token;
}
