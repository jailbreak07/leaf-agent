import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  getTableIndexes,
  hasTable,
  hasTableColumn,
  readDbVersionSnapshot,
  type DbVersionSnapshot,
} from '../db.ts';

interface OwnerRailFreshnessProbeRow {
  issue_sync_seq: number;
  inbox_sync_seq: number;
  max_issue_ts: number;
  max_issue_rowid: number;
  max_exposed_ts: number;
  max_inbox_seq: number;
  min_inbox_seq: number;
  max_unseen_user_seq: number;
  max_owner_seen_at: number;
  sync_seq: number;
  message_rowid: number;
  deliverable_rowid: number;
  deliverable_sync_seq: number;
  max_req_rowid: number;
  min_open_req_issue: string;
  max_open_req_issue: string;
  max_close_id: number;
  max_ois_rowid: number;
}

interface OwnerRailFreshnessState {
  dv: number;
  sv: number;
  tc: number;
  initialized: boolean;
  seed: string;
  token: string;
  exposedIssueGen: number;
  prevDirectOwnerEdges: string;
  prevSyncSeq: number;
  prevMessageRowid: number;
  prevIssueSyncSeq: number;
  prevInboxSyncSeq: number;
  prevMaxIssueTs: number;
  prevMaxIssueRowid: number;
  prevMaxInboxSeq: number;
  prevMinInboxSeq: number;
  knownExposedIssueIds: Set<string>;
  stmtProbe: StatementSync;
  stmtIssueSyncDelta: StatementSync | null;
  stmtIssueIsExposed: StatementSync | null;
  stmtInboxSyncDelta: StatementSync | null;
  stmtInboxDeltaOwnerHit: StatementSync | null;
  stmtInboxBySeqOwnerCheck: StatementSync | null;
}

const ownerRailFreshnessByDb = new WeakMap<DatabaseSync, OwnerRailFreshnessState>();

const OWNER_RELEVANT_INBOX_PREDICATE_SQL =
  "(target_actor_id = 'user' OR LOWER(TRIM(COALESCE(sender_id, ''))) IN ('user', 'owner') OR sender_id LIKE 'im:%')";
const MAX_OWNER_RAIL_SYNC_DELTA_ROWS = 4096;

function didOwnerInboxSyncDeltaMutate(
  delta: ReadonlyArray<{ seq: number; entity_id: string; op: string }>,
  prevMaxInboxSeq: number,
  newRowsCheckedClean: boolean,
  stmtInboxBySeqOwnerCheck: StatementSync | null,
): boolean {
  if (delta.length === 0 || delta.length > MAX_OWNER_RAIL_SYNC_DELTA_ROWS || !stmtInboxBySeqOwnerCheck) return true;
  for (const d of delta) {
    if (d.op === 'delete') return true;
    const rawIds = d.entity_id.trim();
    if (!rawIds) continue;
    const parts = rawIds.split(',');
    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const seqNum = Number(trimmed);
      if (!Number.isInteger(seqNum) || seqNum <= 0) return true;
      if (seqNum > prevMaxInboxSeq && newRowsCheckedClean) continue;
      const row = stmtInboxBySeqOwnerCheck.get(seqNum) as { owner_rel?: number } | undefined;
      if (!row || Number(row.owner_rel) === 1) return true;
    }
  }
  return false;
}

function createOwnerRailFreshnessState(db: DatabaseSync): OwnerRailFreshnessState {
  const hasExposedCol = hasTableColumn(db, 'issues', 'owner_exposed_at');
  const issuesIndexes = getTableIndexes(db, 'issues');
  const hasIssuesUpdatedIndex = issuesIndexes.has('idx_issues_updated');
  const hasOwnerExposedIndex = hasExposedCol && issuesIndexes.has('idx_issues_owner_exposed');
  const hasSyncActions = hasTable(db, 'sync_actions');
  const syncIndexes = hasSyncActions ? getTableIndexes(db, 'sync_actions') : new Set<string>();
  const hasSyncEntitySeqIndex = syncIndexes.has('idx_sync_actions_entity_seq');
  const hasOwnerRequests = hasTable(db, 'owner_requests');
  const reqIndexes = hasOwnerRequests ? getTableIndexes(db, 'owner_requests') : new Set<string>();
  const hasOpenReqIndex = reqIndexes.has('idx_owner_requests_issue_open');
  const hasOwnerIssueState = hasTable(db, 'owner_issue_state');
  const hasCloseEvents = hasTable(db, 'issue_close_events');
  const hasInbox = hasTable(db, 'inbox');
  const hasConsoleSeenCol = hasInbox && hasTableColumn(db, 'inbox', 'console_seen_at');
  const inboxIndexes = hasInbox ? getTableIndexes(db, 'inbox') : new Set<string>();
  const hasConsoleUnseenIndex = hasConsoleSeenCol && inboxIndexes.has('idx_inbox_console_unseen');

  const issueSyncExpr = hasSyncEntitySeqIndex
    ? "(SELECT COALESCE(MAX(seq), 0) FROM sync_actions WHERE entity_type = 'issue')"
    : hasSyncActions
      ? '(SELECT COALESCE(MAX(seq), 0) FROM sync_actions)'
      : '0';
  const inboxSyncExpr = hasSyncEntitySeqIndex
    ? "(SELECT COALESCE(MAX(seq), 0) FROM sync_actions WHERE entity_type = 'inbox')"
    : hasSyncActions
      ? '(SELECT COALESCE(MAX(seq), 0) FROM sync_actions)'
      : '0';
  const maxIssueTsExpr = hasIssuesUpdatedIndex
    ? '(SELECT COALESCE(MAX(updated_at), 0) FROM issues)'
    : '0';
  const maxExposedTsExpr = hasOwnerExposedIndex
    ? '(SELECT COALESCE(MAX(owner_exposed_at), 0) FROM issues WHERE owner_exposed_at IS NOT NULL)'
    : '0';
  const maxInboxSeqExpr = hasInbox ? '(SELECT COALESCE(MAX(seq), 0) FROM inbox)' : '0';
  const minInboxSeqExpr = hasInbox ? '(SELECT COALESCE(MIN(seq), 0) FROM inbox)' : '0';
  const maxUnseenUserSeqExpr = hasConsoleUnseenIndex
    ? "(SELECT COALESCE(MAX(seq), 0) FROM inbox WHERE target_actor_id = 'user' AND console_seen_at IS NULL)"
    : '0';
  const maxOwnerSeenAtExpr = hasConsoleUnseenIndex
    ? "(SELECT COALESCE(MAX(console_seen_at), 0) FROM inbox WHERE target_actor_id = 'user' AND console_seen_at IS NOT NULL)"
    : '0';
  const syncSeqExpr = hasSyncActions ? '(SELECT COALESCE(MAX(seq), 0) FROM sync_actions)' : '0';
  const messageRowidExpr = hasTable(db, 'messages_meta') ? '(SELECT COALESCE(MAX(rowid), 0) FROM messages_meta)' : '0';
  const deliverableRowidExpr = hasTable(db, 'deliverables') ? '(SELECT COALESCE(MAX(rowid), 0) FROM deliverables)' : '0';
  const deliverableSyncExpr = hasSyncEntitySeqIndex
    ? "(SELECT COALESCE(MAX(seq), 0) FROM sync_actions WHERE entity_type = 'deliverable')"
    : '0';
  const maxReqRowidExpr = hasOwnerRequests ? '(SELECT COALESCE(MAX(rowid), 0) FROM owner_requests)' : '0';
  const minOpenReqExpr = hasOpenReqIndex
    ? "(SELECT COALESCE(MIN(issue_id), '') FROM owner_requests WHERE resolved_at IS NULL)"
    : "''";
  const maxOpenReqExpr = hasOpenReqIndex
    ? "(SELECT COALESCE(MAX(issue_id), '') FROM owner_requests WHERE resolved_at IS NULL)"
    : "''";
  const maxCloseIdExpr = hasCloseEvents ? '(SELECT COALESCE(MAX(id), 0) FROM issue_close_events)' : '0';
  const maxOisRowidExpr = hasOwnerIssueState ? '(SELECT COALESCE(MAX(rowid), 0) FROM owner_issue_state)' : '0';

  return {
    dv: -1,
    sv: -1,
    tc: -1,
    initialized: false,
    seed: '',
    token: '',
    exposedIssueGen: 0,
    prevDirectOwnerEdges: '',
    prevSyncSeq: -1,
    prevMessageRowid: -1,
    prevIssueSyncSeq: -1,
    prevInboxSyncSeq: -1,
    prevMaxIssueTs: -1,
    prevMaxIssueRowid: -1,
    prevMaxInboxSeq: -1,
    prevMinInboxSeq: -1,
    knownExposedIssueIds: new Set<string>(),
    stmtProbe: db.prepare(
      `SELECT
         ${issueSyncExpr} AS issue_sync_seq,
         ${inboxSyncExpr} AS inbox_sync_seq,
         ${maxIssueTsExpr} AS max_issue_ts,
         (SELECT COALESCE(MAX(rowid), 0) FROM issues) AS max_issue_rowid,
         ${maxExposedTsExpr} AS max_exposed_ts,
         ${maxInboxSeqExpr} AS max_inbox_seq,
         ${minInboxSeqExpr} AS min_inbox_seq,
         ${maxUnseenUserSeqExpr} AS max_unseen_user_seq,
         ${maxOwnerSeenAtExpr} AS max_owner_seen_at,
         ${syncSeqExpr} AS sync_seq,
         ${messageRowidExpr} AS message_rowid,
         ${deliverableRowidExpr} AS deliverable_rowid,
         ${deliverableSyncExpr} AS deliverable_sync_seq,
         ${maxReqRowidExpr} AS max_req_rowid,
         ${minOpenReqExpr} AS min_open_req_issue,
         ${maxOpenReqExpr} AS max_open_req_issue,
         ${maxCloseIdExpr} AS max_close_id,
         ${maxOisRowidExpr} AS max_ois_rowid`,
    ),
    stmtIssueSyncDelta: hasSyncEntitySeqIndex
      ? db.prepare(
          `SELECT seq, entity_id, op FROM sync_actions WHERE entity_type = 'issue' AND seq > ? ORDER BY seq ASC LIMIT ${MAX_OWNER_RAIL_SYNC_DELTA_ROWS + 1}`,
        )
      : null,
    stmtIssueIsExposed: hasExposedCol
      ? db.prepare(
          hasOwnerIssueState
            ? `SELECT 1 AS ok FROM issues WHERE id = ? AND (owner_exposed_at IS NOT NULL OR EXISTS (SELECT 1 FROM owner_issue_state s WHERE s.issue_id = issues.id)) LIMIT 1`
            : `SELECT 1 AS ok FROM issues WHERE id = ? AND owner_exposed_at IS NOT NULL LIMIT 1`,
        )
      : null,
    stmtInboxSyncDelta: hasSyncEntitySeqIndex
      ? db.prepare(
          `SELECT seq, entity_id, op FROM sync_actions WHERE entity_type = 'inbox' AND seq > ? ORDER BY seq ASC LIMIT ${MAX_OWNER_RAIL_SYNC_DELTA_ROWS + 1}`,
        )
      : null,
    stmtInboxDeltaOwnerHit: hasInbox
      ? db.prepare(
          `SELECT 1 AS hit FROM inbox WHERE seq > ? AND ${OWNER_RELEVANT_INBOX_PREDICATE_SQL} LIMIT 1`,
        )
      : null,
    stmtInboxBySeqOwnerCheck: hasInbox
      ? db.prepare(
          `SELECT (CASE WHEN ${OWNER_RELEVANT_INBOX_PREDICATE_SQL} THEN 1 ELSE 0 END) AS owner_rel FROM inbox WHERE seq = ? LIMIT 1`,
        )
      : null,
  };
}

export function noteKnownExposedIssueIds(db: DatabaseSync, ids: Iterable<string>): void {
  const st = ownerRailFreshnessByDb.get(db);
  if (!st) return;
  for (const id of ids) {
    if (st.knownExposedIssueIds.size >= 10_000) break;
    st.knownExposedIssueIds.add(id);
  }
}

/**
 * O(1) `sync_actions(entity_type, seq)` + B-tree edge-seek freshness token for `GET /api/issues/owner-rail`.
 * Immune to unrelated writes (`messages_meta`, `view_entries`, `actors`, `turn_attempts`, internal worker `inbox`,
 * and unexposed internal `issues`) with zero table or covering-index scans on `owner_requests`, `owner_issue_state`,
 * `issues`, or `inbox`, while invalidating immediately on any Owner-visible mutation.
 */
export function getOwnerRailFreshnessToken(db: DatabaseSync): string {
  const snap = readDbVersionSnapshot(db) ?? { dataVersion: 0, schemaVersion: 0, totalChanges: 0 };
  return readOwnerRailFreshnessToken(db, snap);
}

export function readOwnerRailFreshnessToken(db: DatabaseSync, snap: DbVersionSnapshot): string {
  let st = ownerRailFreshnessByDb.get(db);
  if (!st || (st.sv !== -1 && st.sv !== snap.schemaVersion)) {
    st = createOwnerRailFreshnessState(db);
    ownerRailFreshnessByDb.set(db, st);
  }
  if (st.dv === snap.dataVersion && st.sv === snap.schemaVersion && st.tc === snap.totalChanges && st.token) {
    return st.token;
  }

  const p = st.stmtProbe.get() as unknown as OwnerRailFreshnessProbeRow;
  const issueSyncSeq = Number(p.issue_sync_seq ?? 0);
  const inboxSyncSeq = Number(p.inbox_sync_seq ?? 0);
  const maxIssueTs = Number(p.max_issue_ts ?? 0);
  const maxIssueRowid = Number(p.max_issue_rowid ?? 0);
  const maxExposedTs = Number(p.max_exposed_ts ?? 0);
  const maxInboxSeq = Number(p.max_inbox_seq ?? 0);
  const minInboxSeq = Number(p.min_inbox_seq ?? 0);
  const maxUnseenUserSeq = Number(p.max_unseen_user_seq ?? 0);
  const maxOwnerSeenAt = Number(p.max_owner_seen_at ?? 0);
  const syncSeq = Number(p.sync_seq ?? 0);
  const messageRowid = Number(p.message_rowid ?? 0);
  const maxReqRowid = Number(p.max_req_rowid ?? 0);
  const minOpenReqIssue = String(p.min_open_req_issue ?? '');
  const maxOpenReqIssue = String(p.max_open_req_issue ?? '');
  const maxCloseId = Number(p.max_close_id ?? 0);
  const maxOisRowid = Number(p.max_ois_rowid ?? 0);

  const directOwnerEdges = `${maxExposedTs}:${maxUnseenUserSeq}:${maxOwnerSeenAt}:${p.deliverable_rowid}:${p.deliverable_sync_seq}:${maxReqRowid}:${minOpenReqIssue}:${maxOpenReqIssue}:${maxCloseId}:${maxOisRowid}`;

  if (!st.initialized) {
    st.initialized = true;
    st.seed = `${snap.schemaVersion}:${issueSyncSeq}:${inboxSyncSeq}:${maxIssueTs}:${maxIssueRowid}:${maxInboxSeq}:${minInboxSeq}:${directOwnerEdges}`;
  } else {
    // Raw updates (e.g. a read receipt or an older issue edited in place)
    // may leave every maximum unchanged. Rebuild on unexplained commits.
    let railMutated = directOwnerEdges !== st.prevDirectOwnerEdges ||
      (syncSeq === st.prevSyncSeq && maxInboxSeq === st.prevMaxInboxSeq && messageRowid === st.prevMessageRowid);

    if (!railMutated) {
      const issueTableMoved = maxIssueTs !== st.prevMaxIssueTs || maxIssueRowid !== st.prevMaxIssueRowid;
      if (issueSyncSeq < st.prevIssueSyncSeq) {
        railMutated = true;
      } else if (issueSyncSeq > st.prevIssueSyncSeq) {
        if (!st.stmtIssueSyncDelta) {
          railMutated = true;
        } else {
          const delta = st.stmtIssueSyncDelta.all(st.prevIssueSyncSeq) as unknown as Array<{
            seq: number;
            entity_id: string;
            op: string;
          }>;
          if (delta.length === 0 || delta.length > MAX_OWNER_RAIL_SYNC_DELTA_ROWS) {
            railMutated = true;
          } else {
            for (const d of delta) {
              if (d.op === 'delete' || !st.stmtIssueIsExposed) {
                railMutated = true;
                break;
              }
              const isExp = Boolean(st.stmtIssueIsExposed.get(d.entity_id));
              if (isExp) {
                if (st.knownExposedIssueIds.size < 10_000) st.knownExposedIssueIds.add(d.entity_id);
                railMutated = true;
                break;
              }
              if (st.knownExposedIssueIds.has(d.entity_id)) {
                st.knownExposedIssueIds.delete(d.entity_id);
                railMutated = true;
                break;
              }
            }
          }
        }
      } else if (issueTableMoved) {
        // Raw SQL update on issues without sync_actions: invalidate conservatively.
        railMutated = true;
      }
    }

    if (!railMutated) {
      let newRowsCheckedClean = false;
      if (maxInboxSeq < st.prevMaxInboxSeq || (st.prevMinInboxSeq > 0 && minInboxSeq !== st.prevMinInboxSeq)) {
        railMutated = true;
      } else if (maxInboxSeq > st.prevMaxInboxSeq) {
        if (!st.stmtInboxDeltaOwnerHit) {
          railMutated = true;
        } else if (st.stmtInboxDeltaOwnerHit.get(st.prevMaxInboxSeq)) {
          railMutated = true;
        } else {
          newRowsCheckedClean = true;
        }
      }

      if (!railMutated) {
        if (inboxSyncSeq < st.prevInboxSyncSeq) {
          railMutated = true;
        } else if (inboxSyncSeq > st.prevInboxSyncSeq) {
          if (!st.stmtInboxSyncDelta) {
            railMutated = true;
          } else {
            const delta = st.stmtInboxSyncDelta.all(st.prevInboxSyncSeq) as unknown as Array<{
              seq: number;
              entity_id: string;
              op: string;
            }>;
            railMutated = didOwnerInboxSyncDeltaMutate(
              delta,
              st.prevMaxInboxSeq,
              newRowsCheckedClean,
              st.stmtInboxBySeqOwnerCheck,
            );
          }
        }
      }
    }

    if (railMutated) {
      st.exposedIssueGen += 1;
    }
  }

  st.prevDirectOwnerEdges = directOwnerEdges;
  st.prevSyncSeq = syncSeq;
  st.prevMessageRowid = messageRowid;
  st.prevIssueSyncSeq = issueSyncSeq;
  st.prevInboxSyncSeq = inboxSyncSeq;
  st.prevMaxIssueTs = maxIssueTs;
  st.prevMaxIssueRowid = maxIssueRowid;
  st.prevMaxInboxSeq = maxInboxSeq;
  st.prevMinInboxSeq = minInboxSeq;
  st.dv = snap.dataVersion;
  st.sv = snap.schemaVersion;
  st.tc = snap.totalChanges;
  st.token = `${st.seed}|${st.exposedIssueGen}`;
  return st.token;
}
