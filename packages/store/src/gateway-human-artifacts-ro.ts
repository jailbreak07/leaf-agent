import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { buildLexicalFtsQueryPlan, ownerInboxSqlPredicate } from '../../platform/src/index.ts';
import { forEachChunk, getTableIndexes, hasTable, hasTableColumn, parseJsonObject, readDbVersionSnapshot, sqlPlaceholders, withPinnedDbSchema } from './db.ts';
import {
  basenameCrossPlatform,
  canonicalizeDeliverablePath,
  checkSecretRelativePath,
  extractFileLinksFromText,
  hasArtifactMarker,
  inferFileFormat,
  isDeliverableFilePathCandidate,
  mapFormatToArtifactKind,
  type DeliverablePathNormOptions,
  type WireHumanArtifactItem,
} from './deliverable-links.ts';
import { MARKDOWN_CODE_FENCES_RE, MARKDOWN_INLINE_CODE_RE } from './deliverables-projection.ts';
import { HANDLED_ISSUE_WHERE } from './inbox-hot-paths.ts';
import { CLOSED_ISSUE_STATUS_SET } from './issue-status.ts';
import { OWNER_AUTHORED_SENDER_RANGES } from './owner-inbox.ts';
import {
  OWNER_EXPOSURE_EXCLUDED_INBOX_KINDS_SQL,
  batchLoadOpenOwnerRequests,
  deliveredInboxSqlPredicate,
  ownerExposureInboxSqlPredicate,
  queryNextScheduledOwnerInboxDeliverAt,
  resolveCanonicalIssueResult,
} from './owner-rail-ro.ts';
import { extractFeedText } from './record-helpers.ts';
import type { ReadOnlyStoreContext } from './watermarks.ts';

interface RawHumanArtifactIssueRow {
  id: string;
  num: number;
  title: string;
  body: string;
  status: string;
  updated_at: number;
  meta: string;
}

interface RawHumanArtifactReplyRow {
  seq: number;
  payload: string;
  created_at: number;
  id: string;
  num: number;
  title: string;
  status: string;
}

interface TextArtifactSourceCandidate {
  sourceKind: 'issue' | 'close' | 'reply';
  at: number;
  num: number;
  seq: number;
  id: string;
  title: string;
  status: string;
  text: string;
}

interface DeliverableArtifactSourceCandidate {
  sourceKind: 'deliverable';
  at: number;
  num: number;
  seq: number;
  id: string;
  title: string;
  status: string;
  filePath: string;
  fileName: string;
}

type ArtifactSourceCandidate = TextArtifactSourceCandidate | DeliverableArtifactSourceCandidate;

interface RawDeliverableJoinedRow {
  row_id: number;
  source_id: string;
  file_n: number;
  file_path: string;
  file_name: string;
  file_role: string;
  message_id: string;
  at: number;
  human_exposed_at: number | null;
  num: number;
  title: string;
  status: string;
  is_exposed: number;
}

interface FoldedDeliverableEmbed {
  source_id: string;
  file_n: number;
  file_path: string;
  file_name: string;
  message_id: string;
  at: number;
  has_body_embed: number;
  human_exposed_at: number | null;
  num: number;
  title: string;
  status: string;
  is_exposed: boolean;
  bestTuple: [number, number, number, number, number, number];
  hasEmbed: boolean;
}

const SOURCE_KIND_RANK: Record<ArtifactSourceCandidate['sourceKind'], number> = {
  reply: 0,
  close: 1,
  issue: 2,
  deliverable: 3,
};

const INBOX_MSG_ID_RE = /^inbox:(\d+)$/;
const HOST_PREFIX_RE = /^([a-zA-Z0-9._-]+):([~/\\])/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const WINDOWS_DRIVE_PATH_RE = /^[a-zA-Z]:[\\/]/;
const ENTITY_REF_RE = /^[INA]\d+$/i;
const BATCH_CHUNK_SIZE = 500;
const SAFE_PATH_NEEDLE_RE = /^[A-Za-z0-9._+-]{2,}$/;
const SAFE_Q_TOKEN_RE = /^[a-z0-9._-]{2,}$/;
const CANONICAL_PATH_PREFIXES_LOWER: readonly string[] = [
  'local:~/leafagent/',
  'local:~/tmp/',
];

const CLOSED_ISSUE_STATUSES_SQL = `('done', 'cancelled', 'closed', 'not_planned')`;
const isClosedStatus = (status: string) => CLOSED_ISSUE_STATUS_SET.has(status.trim().toLowerCase());

const ARTIFACTS_OWNER_INBOX_PREDICATE_SQL =
  "(target_actor_id = 'user' OR LOWER(TRIM(COALESCE(sender_id, ''))) IN ('user', 'owner') OR sender_id LIKE 'im:%')";
const NON_CC_SQL = `(NOT json_valid(ib.payload) OR COALESCE(json_extract(ib.payload, '$.cc'), 0) != 1)`;
const DELIVERED_IB_SQL = deliveredInboxSqlPredicate('ib');
const OWNER_PRED_IB_SQL = ownerInboxSqlPredicate('ib');
const OWNER_VISIBLE_REPLY_SQL = `(
  ${OWNER_PRED_IB_SQL}
  OR (
    ib.target_actor_id = 'user'
    AND (
      NOT json_valid(ib.payload)
      OR COALESCE(LOWER(TRIM(CAST(json_extract(ib.payload, '$.signal') AS TEXT))), '') != 'quiet'
    )
  )
)`;
const ISSUE_EXPOSED_SQL = [
  'i.owner_exposed_at IS NOT NULL',
  `LOWER(TRIM(COALESCE(i.created_by, ''))) IN ('user', 'owner')`,
  `COALESCE(i.owner_signal, '') IN ('needs_decision', 'notify')`,
  `(json_valid(i.meta) AND (json_extract(i.meta, '$.decidedBy') IN ('user', 'owner') OR json_extract(i.meta, '$.approval') IS NOT NULL))`,
  `EXISTS (SELECT 1 FROM inbox ib WHERE ${ownerExposureInboxSqlPredicate('ib', 'i.id')})`,
].join('\n           OR ');
const DELIV_SELECT_COLS =
  `d.rowid AS row_id, d.source_id, d.file_n, d.file_path, d.file_name, d.file_role, d.message_id, d.at, d.human_exposed_at, i.num, i.title, i.status`;

const markerSql = (col: string) => `(instr(${col}, '![[') > 0 OR instr(${col}, 'deliverables/') > 0)`;
// A new chat row without any file references cannot change the library.
// A referenced issue can still become exposed, or a quiet/scheduled reply
// can affect deliverable visibility even when its text has no marker.
const ARTIFACT_INBOX_APPEND_SQL = `(${ARTIFACTS_OWNER_INBOX_PREDICATE_SQL} AND (
  ${markerSql('payload')} OR (ref_id IS NOT NULL AND (
    kind = 'issue_say' OR EXISTS (SELECT 1 FROM issues i WHERE i.id = inbox.ref_id AND i.owner_exposed_at IS NULL)
  ))
))`;
const prefixSenderRange = (rangeSql: string, alias: string) => rangeSql.replaceAll('sender_id', `${alias}.sender_id`);

type NormalizedArtifactStatusFilter = 'all' | 'pending' | 'open' | 'closed';

function normalizeArtifactStatusFilter(raw?: string): NormalizedArtifactStatusFilter {
  const s = raw?.trim().toLowerCase() ?? '';
  if (s === 'pending' || s === 'pending_reply') return 'pending';
  if (s === 'open' || s === 'closed') return s;
  return 'all';
}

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

function readArtifactsFreshnessToken(db: DatabaseSync, snap: NonNullable<ReturnType<typeof readDbVersionSnapshot>>): string {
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

// The Console renders bare deliverables as cards. Keep plain wiki links, Markdown
// links and examples out of the library. Feed matches through the same path and
// secret checks as explicit embeds, placing explicit aliases first.
function artifactMarkdown(text: string): string {
  const hasCode = text.includes('`') || text.includes('~');
  const unfenced = hasCode ? text.replace(MARKDOWN_CODE_FENCES_RE, ' ') : text;
  const stripped = hasCode ? unfenced.replace(MARKDOWN_INLINE_CODE_RE, ' ') : unfenced;
  if (!text.includes('deliverables/')) return stripped;
  const proseBase = unfenced.replace(/\[\[[^\[\]\n]*\]\]|\[[^\[\]\n]*\]\([^()\n]*\)|<[^<>\s]+>/g, ' ');
  if (!proseBase.includes('deliverables/')) return stripped;
  const prose = hasCode
    ? proseBase.replace(MARKDOWN_INLINE_CODE_RE, (_, code: string) => (/\s/.test(code.trim()) ? ' ' : code))
    : proseBase;
  const refs: string[] = [];
  for (const token of prose.split(/[\s"'\x60<>()\[\]{}|,;\\，。！？；：、（）【】《》「」『』“”‘’]+/u)) {
    if (token.length > 1024 || !token.includes('deliverables/') || token.includes('..') || token.includes('://')) continue;
    const file = token
      .replace(/^(?:[*_]|~~)*[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]*/u, '')
      .replace(/[.,;:!?*_~]+$/, '');
    if (file.length > 512 || !/^(?:~?\/.*\/|~?\/)?deliverables\//.test(file)) continue;
    if (!/\/[^/]+\.(?:md|markdown|html?|png|jpe?g|webp|gif|svg)$/i.test(file)) continue;
    refs.push(`![[${file}]]`);
  }
  return refs.length > 0 ? [stripped, ...refs].join('\n') : stripped;
}

function stripHostPrefixForSecretCheck(raw: string): string {
  if (URL_SCHEME_RE.test(raw) || WINDOWS_DRIVE_PATH_RE.test(raw)) return raw;
  const m = HOST_PREFIX_RE.exec(raw);
  return m ? raw.slice(m[0].length - m[2]!.length) : raw;
}

function extractAliasLabel(ref: string, fallbackName: string): string {
  const pipeIdx = ref.indexOf('|');
  if (pipeIdx !== -1) {
    const alias = ref.slice(pipeIdx + 1).trim();
    if (alias) return alias;
  }
  return fallbackName;
}

function extractReplyEmbedText(rawPayload: string | null | undefined): string {
  if (!rawPayload) return '';
  const trimmed = rawPayload.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{') || trimmed.startsWith('"')) {
    try {
      return extractFeedText(JSON.parse(trimmed));
    } catch {
      return rawPayload;
    }
  }
  return rawPayload;
}

function extractSafePathNeedle(target: string | undefined, normOpts?: DeliverablePathNormOptions): string | null {
  if (!target) return null;
  const base = basenameCrossPlatform(target.split('#')[0] ?? target);
  if (!SAFE_PATH_NEEDLE_RE.test(base)) return null;
  if (normOpts?.aliases) {
    for (const toRaw of Object.values(normOpts.aliases)) {
      const toBase = basenameCrossPlatform(toRaw.replace(/\\/g, '/'));
      if (toBase === base || toBase.includes('.')) return null;
    }
  }
  return base;
}

interface ArtifactFtsMatchSet {
  /** `(source_id + '\0' + canonicalPath)` keys matched by full-row FTS (title/path/issue_id/body). */
  readonly issuePaths: Set<string>;
  /** Canonicalized `file_path` keys matched specifically in the `body` column of `deliverables_fts_v3`. */
  readonly bodyCanonicalPaths: Set<string>;
  /** Raw `deliverables.file_path` values matched in the `body` column (for direct SQL row loading). */
  readonly bodyRawPaths: Set<string>;
  /** `source_id` values matched by full-row FTS (for loading sibling embed rows). */
  readonly matchedIssueIds: Set<string>;
}

// Keep the FTS result pool wider than the UI page. Results are ordered newest-first so
// large workspaces do not hide reports written after the former 500-row cutoff.
const ARTIFACTS_FTS_QUERY_LIMIT = 2_000;

function queryDeliverablesFtsMatchesForArtifacts(
  db: DatabaseSync,
  rawQuery: string,
  normOpts?: DeliverablePathNormOptions,
): ArtifactFtsMatchSet | null {
  const trimmed = rawQuery.trim();
  if (!trimmed || !hasTable(db, 'deliverables_fts_v3')) return null;

  const plan = buildLexicalFtsQueryPlan(trimmed);
  const queries: string[] = [];
  if (plan.exactQuery) queries.push(plan.exactQuery);
  if (plan.broadenedQuery && plan.broadenedQuery !== plan.exactQuery) queries.push(plan.broadenedQuery);
  if (queries.length === 0) return null;

  const issuePaths = new Set<string>();
  const bodyCanonicalPaths = new Set<string>();
  const bodyRawPaths = new Set<string>();
  const matchedIssueIds = new Set<string>();

  let stmt: StatementSync;
  try {
    stmt = db.prepare(
      `SELECT d.source_id, d.file_path
       FROM deliverables_fts_v3
       JOIN deliverables d ON d.rowid = deliverables_fts_v3.rowid
       WHERE deliverables_fts_v3 MATCH ?
         AND d.source_kind = 'issue'
         AND d.removed_from_source = 0
       ORDER BY d.rowid DESC
       LIMIT ?`,
    );
  } catch {
    return null;
  }

  const runPass = (ftsExpr: string, bodyOnly: boolean): number => {
    try {
      const expr = bodyOnly ? `body : (${ftsExpr})` : ftsExpr;
      const rows = stmt.all(expr, ARTIFACTS_FTS_QUERY_LIMIT) as unknown as Array<{
        source_id: string;
        file_path: string;
      }>;
      for (const r of rows) {
        const cleanPath = (r.file_path ?? '').split('#')[0]?.trim() ?? '';
        if (!cleanPath) continue;
        const canonical = canonicalizeDeliverablePath(cleanPath, normOpts);
        if (bodyOnly) {
          bodyCanonicalPaths.add(canonical);
          bodyRawPaths.add(r.file_path);
        } else {
          issuePaths.add(`${r.source_id}\0${canonical}`);
          matchedIssueIds.add(r.source_id);
        }
      }
      return rows.length;
    } catch {
      return -1;
    }
  };

  let exactHits = 0;
  let anyFtsSucceeded = false;
  for (let i = 0; i < queries.length; i += 1) {
    const q = queries[i]!;
    const allCount = runPass(q, false);
    if (allCount >= 0) {
      anyFtsSucceeded = true;
      if (i === 0) exactHits = allCount;
      if (allCount > 0) runPass(q, true);
    }
  }
  if (exactHits === 0 && plan.zeroHitBroadenedQuery) {
    const zeroCount = runPass(plan.zeroHitBroadenedQuery, false);
    if (zeroCount >= 0) {
      anyFtsSucceeded = true;
      if (zeroCount > 0) runPass(plan.zeroHitBroadenedQuery, true);
    }
  }

  if (!anyFtsSucceeded) return null;
  return { issuePaths, bodyCanonicalPaths, bodyRawPaths, matchedIssueIds };
}

function matchesArtifactQueryNeedle(
  item: Pick<WireHumanArtifactItem, 'label' | 'name' | 'path' | 'issueId' | 'issueTitle'>,
  dedupKey: string,
  needle: string,
  needleTokens: readonly string[],
  ftsMatches: ArtifactFtsMatchSet | null,
): boolean {
  if (!needle) return true;
  if (
    ftsMatches &&
    (ftsMatches.issuePaths.has(`${item.issueId}\0${dedupKey}`) ||
      ftsMatches.bodyCanonicalPaths.has(dedupKey))
  ) {
    return true;
  }
  const hay = `${item.label} ${item.name} ${item.path} ${item.issueId} ${item.issueTitle}`.toLowerCase();
  if (hay.includes(needle)) return true;
  if (needleTokens.length >= 2) {
    return needleTokens.every((tok) => hay.includes(tok));
  }
  return false;
}

function extractSafeQSqlToken(needle: string, normOpts?: DeliverablePathNormOptions): string | null {
  if (!needle) return null;
  const prefixes = [...CANONICAL_PATH_PREFIXES_LOWER];
  if (normOpts?.canonicalHost) prefixes.push(`${normOpts.canonicalHost.toLowerCase()}:~/leafagent/`);
  if (normOpts?.aliases) {
    for (const toRaw of Object.values(normOpts.aliases)) prefixes.push(toRaw.replace(/\\/g, '/').toLowerCase());
  }
  let best: string | null = null;
  for (const token of needle.split(/\s+/)) {
    if (!SAFE_Q_TOKEN_RE.test(token) || prefixes.some((p) => p.includes(token))) continue;
    if (!best || token.length > best.length) best = token;
  }
  return best;
}

function hasMetaArtifactMarker(rawMeta: string | null | undefined): boolean {
  return Boolean(rawMeta && rawMeta !== '{}' && (rawMeta.includes('![[') || rawMeta.includes('deliverables/') || rawMeta.includes('deliverables\\/')));
}

function loadRetiredBodyDeliverableKeysForIssues(
  db: DatabaseSync,
  issueIds: readonly string[],
  normOpts?: DeliverablePathNormOptions,
): Set<string> {
  const retired = new Set<string>();
  if (issueIds.length === 0) return retired;
  // Only issues with removals need canonical alias resolution. An active
  // sibling can still restore a retired path under another host prefix.
  const rawRows = db.prepare(
    `SELECT source_id, file_path, removed_from_source
     FROM deliverables
     WHERE source_kind = 'issue' AND message_id NOT LIKE 'inbox:%'
       AND source_id IN (
         SELECT source_id FROM deliverables
         WHERE source_kind = 'issue' AND removed_from_source <> 0
           AND message_id NOT LIKE 'inbox:%'
           AND source_id IN (SELECT value FROM json_each(?))
       )`,
  ).all(JSON.stringify(issueIds)) as unknown as Array<{ source_id: string; file_path: string; removed_from_source: number }>;
  const activeBodyKeys = new Set<string>();
  const retiredCandidates: string[] = [];
  for (const r of rawRows) {
    const key = `${r.source_id}\0${canonicalizeDeliverablePath(r.file_path, normOpts)}`;
    if (Number(r.removed_from_source) === 0) activeBodyKeys.add(key);
    else retiredCandidates.push(key);
  }
  for (const key of retiredCandidates) {
    if (!activeBodyKeys.has(key)) retired.add(key);
  }
  return retired;
}

function isTupleBetter(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return a[i]! < b[i]!;
  }
  return false;
}

function foldRawDeliverableRowsToEmbeds(rows: readonly RawDeliverableJoinedRow[]): FoldedDeliverableEmbed[] {
  const groups = new Map<string, FoldedDeliverableEmbed>();
  for (const r of rows) {
    const key = `${r.source_id}\0${r.file_path}`;
    const isInbox = r.message_id.startsWith('inbox:') ? 1 : 0;
    const isEmbed = r.file_role === 'embed';
    const rawHe = r.human_exposed_at !== null && r.human_exposed_at !== undefined ? Number(r.human_exposed_at) : null;
    const fileN = Number(r.file_n);
    const atVal = Number(r.at);
    const bodyEmbedFlag = !isInbox && isEmbed ? 1 : 0;
    const tuple: [number, number, number, number, number, number] = [
      isInbox,
      isEmbed ? 0 : 1,
      rawHe !== null ? 0 : 1,
      rawHe ?? 0,
      fileN,
      Number(r.row_id),
    ];

    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        source_id: r.source_id,
        file_n: fileN,
        file_path: r.file_path,
        file_name: r.file_name,
        message_id: r.message_id,
        at: atVal,
        has_body_embed: bodyEmbedFlag,
        human_exposed_at: rawHe !== null && rawHe > 0 ? rawHe : null,
        num: Number(r.num),
        title: r.title,
        status: r.status,
        is_exposed: Number(r.is_exposed) === 1,
        bestTuple: tuple,
        hasEmbed: isEmbed,
      });
      continue;
    }

    if (isEmbed) existing.hasEmbed = true;
    if (bodyEmbedFlag === 1) existing.has_body_embed = 1;
    if (atVal > existing.at) existing.at = atVal;
    if (Number(r.is_exposed) === 1) existing.is_exposed = true;
    if (rawHe !== null && rawHe > 0 && (existing.human_exposed_at === null || rawHe < existing.human_exposed_at)) {
      existing.human_exposed_at = rawHe;
    }
    if (isTupleBetter(tuple, existing.bestTuple)) {
      existing.file_n = fileN;
      existing.file_name = r.file_name;
      existing.message_id = r.message_id;
      existing.bestTuple = tuple;
    }
  }
  return [...groups.values()].filter((g) => g.hasEmbed);
}

function batchLoadIssuesWithUnexposedUserSay(db: DatabaseSync, issueIds: readonly string[], nowMs: number): Set<string> {
  const out = new Set<string>();
  forEachChunk(issueIds, BATCH_CHUNK_SIZE, (chunk) => {
    const rows = db
      .prepare(
        `SELECT DISTINCT ib.ref_id AS issue_id
         FROM inbox ib
         WHERE ib.ref_id IN (${sqlPlaceholders(chunk.length)})
           AND ib.target_actor_id = 'user'
           AND ib.kind = 'issue_say'
           AND (
             NOT ${DELIVERED_IB_SQL}
             OR (json_valid(ib.payload) AND (
               COALESCE(json_extract(ib.payload, '$.cc'), 0) = 1
               OR COALESCE(LOWER(TRIM(CAST(json_extract(ib.payload, '$.signal') AS TEXT))), '') = 'quiet'
             ))
           )`,
      )
      .all(...chunk, nowMs) as unknown as Array<{ issue_id: string }>;
    for (const r of rows) out.add(r.issue_id);
  });
  return out;
}

function queryOpenPendingIssueIds(db: DatabaseSync, nowMs: number): Set<string> {
  const rows = db
    .prepare(
      `SELECT DISTINCT owner_requests.issue_id
       FROM owner_requests
       LEFT JOIN inbox ib_req ON ib_req.seq = owner_requests.inbox_seq
       JOIN issues i ON i.id = owner_requests.issue_id
       WHERE owner_requests.resolved_at IS NULL
         AND NOT (LOWER(TRIM(COALESCE(i.status, ''))) IN ${CLOSED_ISSUE_STATUSES_SQL})
         AND (ib_req.seq IS NULL OR ${deliveredInboxSqlPredicate('ib_req')})`,
    )
    .all(nowMs) as unknown as Array<{ issue_id: string }>;
  return new Set(rows.map((r) => r.issue_id));
}

// Keep each sender range as its own index seek, but cross the JS/SQLite
// boundary only once. Ranges are disjoint from the user-targeted branch.
function ownerSenderBranches(select: (range: string) => string): string {
  return OWNER_AUTHORED_SENDER_RANGES.map(range => select(prefixSenderRange(range, 'ib'))).join(' UNION ALL ');
}

function queryUnlatchedExposedIssueIds(db: DatabaseSync, nowMs: number): Set<string> {
  // Test the latch before parsing potentially large payloads. SQLite can
  // otherwise push the JSON predicates ahead of the issue lookup.
  const rows = db.prepare(
    `SELECT id FROM issues
     WHERE owner_signal IN ('needs_decision', 'notify')
       AND status NOT IN ('done', 'cancelled')
       AND owner_exposed_at IS NULL
     UNION ALL
     SELECT id FROM issues WHERE ${HANDLED_ISSUE_WHERE} AND owner_exposed_at IS NULL
     UNION ALL
     SELECT DISTINCT ib.ref_id AS id
     FROM inbox ib INDEXED BY idx_inbox_console_unseen
     CROSS JOIN issues i ON i.id = ib.ref_id
     WHERE ib.target_actor_id = 'user' AND ib.ref_id IS NOT NULL
       AND CASE WHEN i.owner_exposed_at IS NULL THEN
         LOWER(TRIM(COALESCE(ib.kind, ''))) NOT IN (${OWNER_EXPOSURE_EXCLUDED_INBOX_KINDS_SQL})
         AND ${DELIVERED_IB_SQL}
         AND (
           ib.kind = 'issue.closed'
           OR NOT json_valid(ib.payload)
           OR (
             COALESCE(json_extract(ib.payload, '$.cc'), 0) != 1
             AND COALESCE(LOWER(TRIM(CAST(json_extract(ib.payload, '$.signal') AS TEXT))), '') != 'quiet'
           )
         )
       END
     UNION ALL
     ${ownerSenderBranches(range => `
       SELECT DISTINCT ib.ref_id AS id
       FROM inbox ib INDEXED BY idx_inbox_sender_created_seq_desc
       CROSS JOIN issues i ON i.id = ib.ref_id
       WHERE ${range} AND ib.target_actor_id != 'user' AND ib.ref_id IS NOT NULL
         AND CASE WHEN i.owner_exposed_at IS NULL THEN
           LOWER(TRIM(COALESCE(ib.kind, ''))) NOT IN (${OWNER_EXPOSURE_EXCLUDED_INBOX_KINDS_SQL})
           AND ${DELIVERED_IB_SQL} AND ${NON_CC_SQL} AND ${OWNER_PRED_IB_SQL}
         END`)}`,
  ).all(nowMs, ...OWNER_AUTHORED_SENDER_RANGES.map(() => nowMs)) as unknown as Array<{ id: string }>;
  return new Set(rows.map(r => r.id));
}

function queryVisibleArtifactReplies(db: DatabaseSync, nowMs: number, pushdown = '', params: string[] = [], status = '') {
  const select = (index: string, where: string) => `
    SELECT ib.seq, ib.payload, ib.created_at, i.id, i.num, i.title, i.status
    FROM inbox ib INDEXED BY ${index}
    CROSS JOIN issues i ON i.id = ib.ref_id
    WHERE ${where} AND ib.ref_id IS NOT NULL AND ib.kind = 'issue_say'
      AND ${markerSql('ib.payload')} ${pushdown}
      AND ${DELIVERED_IB_SQL} AND ${NON_CC_SQL} AND ${OWNER_VISIBLE_REPLY_SQL} ${status}`;
  const args = [...params, nowMs];
  return db.prepare(
    `${select('idx_inbox_console_unseen', "ib.target_actor_id = 'user'")}
     UNION ALL
     ${ownerSenderBranches(range => select('idx_inbox_sender_created_seq_desc', `${range} AND ib.target_actor_id != 'user'`))}`,
  ).all(...args, ...OWNER_AUTHORED_SENDER_RANGES.flatMap(() => args)) as unknown as RawHumanArtifactReplyRow[];
}

// One indexed top-one lookup per matching issue, independent of the
// number of revisions. A plain latest summary still shadows meta.result.
function latestArtifactClosures(db: DatabaseSync, issues: RawHumanArtifactIssueRow[], hasCloseEvents: boolean) {
  const out = new Map<string, { id: number; createdAt: number; summary: string }>();
  if (!hasCloseEvents || issues.length === 0) return out;
  const rows = db.prepare(
    `SELECT ce.issue_id, ce.id, ce.created_at, CASE WHEN ${markerSql('ce.summary')} THEN ce.summary ELSE '' END AS summary
     FROM json_each(?) ids
     CROSS JOIN issue_close_events ce ON ce.id = (
       SELECT id FROM issue_close_events WHERE issue_id = ids.value ORDER BY created_at DESC, id DESC LIMIT 1
     )`,
  ).iterate(JSON.stringify(issues.map(r => r.id)));
  for (const r of rows) {
    out.set(String(r.issue_id), { id: Number(r.id), createdAt: Number(r.created_at), summary: String(r.summary) });
  }
  return out;
}

function batchLoadInboxReplyVisibility(db: DatabaseSync, seqs: readonly number[], nowMs: number): Map<number, boolean> {
  const out = new Map<number, boolean>();
  forEachChunk(seqs, BATCH_CHUNK_SIZE, (chunk) => {
    const rows = db
      .prepare(
        `SELECT ib.seq,
                CASE WHEN (
                  ib.kind = 'issue_say'
                  AND ${NON_CC_SQL}
                  AND ${DELIVERED_IB_SQL}
                  AND ${OWNER_VISIBLE_REPLY_SQL}
                ) THEN 1 ELSE 0 END AS is_visible
         FROM inbox ib
         WHERE ib.seq IN (${sqlPlaceholders(chunk.length)})`,
      )
      .all(nowMs, ...chunk) as unknown as Array<{ seq: number; is_visible: number }>;
    for (const r of rows) out.set(Number(r.seq), Number(r.is_visible) === 1);
  });
  return out;
}

export interface HumanArtifactQuery {
  q?: string;
  status?: string;
  kind?: string;
  format?: string;
  issueId?: string;
  path?: string;
  offset?: number;
  limit?: number;
  lookahead?: boolean;
  nowMs?: number;
}

const MAX_CACHED_ARTIFACT_PROJECTIONS = 16;
const MAX_PARTIAL_CACHED_PROJECTIONS = 4;
const MAX_CACHED_BASE_CORPUS = 4;
const MAX_CACHED_PATH_PROJECTIONS = 128;

interface PreExtractedArtifactMention {
  readonly item: WireHumanArtifactItem;
  readonly dedupKey: string;
  readonly issuePathKey: string;
  readonly isClosed: boolean;
  readonly formatLower: string;
  readonly searchHayLower: string;
}

interface HumanArtifactsBaseCorpus {
  /** Until expanded, only these latched issues plus all replies and unlatched sources are loaded. */
  recent?: { ids: string[]; cutoff: number };
  normOpts?: DeliverablePathNormOptions;
  candidates: ArtifactSourceCandidate[] | null;
  openCandidateIndices: number[] | null;
  textCandidatesByIssue: Map<string, TextArtifactSourceCandidate[]> | null;
  aliasByIssuePath: Map<string, string> | null;
  aliasesParsedIssues: Set<string> | null;
  textEmbedsCache: Map<TextArtifactSourceCandidate, ReturnType<typeof extractFileLinksFromText>> | null;
  retiredBodyKeys: Set<string> | null;
  extractedByCandidateIdx: Array<readonly PreExtractedArtifactMention[] | undefined> | null;
  extractedCandidateCount: number;
  allMentions: readonly PreExtractedArtifactMention[] | null;
  mentionsByDedupKey: Map<string, PreExtractedArtifactMention[]> | null;
  openMentionIndices: readonly number[] | null;
  candidateMentionStartOffsets: Int32Array | null;
  pendingIssueIds: Set<string> | null;
  openReqCountByIssue: Map<string, number>;
}

interface ResumableArtifactProjection {
  items: WireHumanArtifactItem[];
  seenPaths: Set<string>;
  closedSlots: Map<string, number>;
  exhausted: boolean;
  scanIdx: number;
  /** When backed by a shared `HumanArtifactsBaseCorpus`, tracks whether `scanIdx` indexes `candidates` or flattened `allMentions`. */
  scanMode: 'candidate' | 'mention';
  baseCorpus: HumanArtifactsBaseCorpus | null;
  candidates: ArtifactSourceCandidate[] | null;
  openCandidateIndices: number[] | null;
  textCandidatesByIssue: Map<string, TextArtifactSourceCandidate[]> | null;
  aliasByIssuePath: Map<string, string> | null;
  aliasesParsedIssues: Set<string> | null;
  textEmbedsCache: Map<TextArtifactSourceCandidate, ReturnType<typeof extractFileLinksFromText>> | null;
  retiredBodyKeys: Set<string> | null;
  openReqCountByIssue: Map<string, number>;
  normOpts?: DeliverablePathNormOptions;
  kindFilter: string;
  formatFilter: string;
  needle: string;
  needleTokens: readonly string[];
  ftsMatches: ArtifactFtsMatchSet | null;
  statusFilter: NormalizedArtifactStatusFilter;
  issueId?: string;
}

interface HumanArtifactsProjectionCache {
  freshnessToken: string;
  minNowMs: number;
  maxValidNowMs: number;
  baseCorpusByNormKey: Map<string, HumanArtifactsBaseCorpus>;
  entries: Map<string, ResumableArtifactProjection>;
  pathEntries: Map<string, WireHumanArtifactItem[]>;
}

const humanArtifactsProjectionCacheByDb = new WeakMap<DatabaseSync, HumanArtifactsProjectionCache>();

function buildArtifactNormOptsKey(normOpts?: DeliverablePathNormOptions): string {
  if (!normOpts) return '';
  const host = normOpts.canonicalHost ?? '';
  if (!normOpts.aliases) return host;
  const entries = Object.entries(normOpts.aliases).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `${host}|${JSON.stringify(entries)}`;
}

function releaseResumableProjectionBodies(proj: ResumableArtifactProjection): void {
  proj.exhausted = true;
  proj.closedSlots.clear();
  proj.candidates = null;
  proj.openCandidateIndices = null;
  proj.textCandidatesByIssue = null;
  proj.aliasByIssuePath = null;
  proj.aliasesParsedIssues = null;
  proj.textEmbedsCache = null;
  proj.retiredBodyKeys = null;
}

function getOrResetHumanArtifactsProjectionCache(
  db: DatabaseSync,
  nowMs: number,
): HumanArtifactsProjectionCache | null {
  if (Boolean((db as unknown as { isTransaction?: boolean }).isTransaction)) return null;
  const snap = readDbVersionSnapshot(db);
  if (!snap) return null;
  const freshnessToken = readArtifactsFreshnessToken(db, snap);
  let cache = humanArtifactsProjectionCacheByDb.get(db);
  const versionMatch = cache?.freshnessToken === freshnessToken;
  const clockValid =
    cache !== undefined &&
    nowMs >= cache.minNowMs &&
    nowMs < cache.maxValidNowMs;
  if (cache && versionMatch && clockValid) {
    return cache;
  }
  const nextDeliverAt = queryNextScheduledOwnerInboxDeliverAt(db, nowMs);
  cache = {
    freshnessToken,
    minNowMs: nowMs,
    maxValidNowMs: nextDeliverAt ?? Infinity,
    baseCorpusByNormKey: new Map(),
    entries: new Map(),
    pathEntries: new Map(),
  };
  humanArtifactsProjectionCacheByDb.set(db, cache);
  return cache;
}

function storeBaseCorpus(
  cache: HumanArtifactsProjectionCache,
  normKey: string,
  corpus: HumanArtifactsBaseCorpus,
): void {
  cache.baseCorpusByNormKey.delete(normKey);
  while (cache.baseCorpusByNormKey.size >= MAX_CACHED_BASE_CORPUS) {
    const oldest = cache.baseCorpusByNormKey.keys().next().value;
    if (oldest === undefined) break;
    cache.baseCorpusByNormKey.delete(oldest);
  }
  cache.baseCorpusByNormKey.set(normKey, corpus);
}

function storePathProjectionEntry(
  cache: HumanArtifactsProjectionCache,
  key: string,
  items: WireHumanArtifactItem[],
): void {
  cache.pathEntries.delete(key);
  while (cache.pathEntries.size >= MAX_CACHED_PATH_PROJECTIONS) {
    const oldest = cache.pathEntries.keys().next().value;
    if (oldest === undefined) break;
    cache.pathEntries.delete(oldest);
  }
  cache.pathEntries.set(key, items);
}

function getBaseCorpusMentionsByDedupKey(
  corpus: HumanArtifactsBaseCorpus,
): Map<string, PreExtractedArtifactMention[]> | null {
  if (corpus.allMentions === null) return null;
  if (corpus.mentionsByDedupKey !== null) return corpus.mentionsByDedupKey;
  const map = new Map<string, PreExtractedArtifactMention[]>();
  for (let i = 0; i < corpus.allMentions.length; i += 1) {
    const m = corpus.allMentions[i]!;
    let list = map.get(m.dedupKey);
    if (!list) {
      list = [];
      map.set(m.dedupKey, list);
    }
    list.push(m);
  }
  corpus.mentionsByDedupKey = map;
  return map;
}

function hydrateCachedSinglePathItems(
  db: DatabaseSync,
  items: readonly WireHumanArtifactItem[],
  openReqCountByIssue: Map<string, number>,
  nowMs: number,
): WireHumanArtifactItem[] {
  if (items.length === 0) return [];
  const missingActiveIssueIds: string[] = [];
  for (const it of items) {
    if (!isClosedStatus(it.issueStatus) && !openReqCountByIssue.has(it.issueId)) {
      missingActiveIssueIds.push(it.issueId);
    }
  }
  if (missingActiveIssueIds.length > 0) {
    const unique = [...new Set(missingActiveIssueIds)];
    const openReqsByIssue = batchLoadOpenOwnerRequests(db, unique, nowMs);
    for (const id of unique) {
      openReqCountByIssue.set(id, openReqsByIssue.get(id)?.length ?? 0);
    }
  }
  return items.map((it) => {
    const count = !isClosedStatus(it.issueStatus) ? (openReqCountByIssue.get(it.issueId) ?? 0) : 0;
    return count > 0 ? { ...it, openRequestCount: count } : { ...it };
  });
}

// A literal path (or its unchanged basename) is a necessary condition for
// an older open source to replace a closed slot. Skip unrelated bodies before
// Markdown parsing and path validation. If rewriting might synthesize the
// needle, fall back to the full parser.
function candidatePathFilter(keys: Iterable<string>, normOpts?: DeliverablePathNormOptions) {
  const needles = new Set<string>();
  const hasAliases = normOpts?.aliases && Object.keys(normOpts.aliases).length > 0;
  for (const key of keys) {
    const start = key.lastIndexOf('deliverables/');
    const literal = !hasAliases && start >= 0 && !/\s/.test(key.slice(start))
      ? key.slice(start) : extractSafePathNeedle(key, normOpts);
    if (!literal) return () => true;
    needles.add(literal);
  }
  return (candidate: ArtifactSourceCandidate) => {
    const raw = candidate.sourceKind === 'deliverable' ? candidate.filePath : candidate.text;
    if (raw.includes('\x60')) return true;
    const text = raw.includes('\\') ? raw.replaceAll('\\', '/') : raw;
    for (const needle of needles) if (text.includes(needle)) return true;
    return false;
  };
}

function mentionsForPath(corpus: HumanArtifactsBaseCorpus, target: string): readonly PreExtractedArtifactMention[] {
  const indexed = getBaseCorpusMentionsByDedupKey(corpus);
  if (indexed) return indexed.get(target) ?? [];
  const matches = candidatePathFilter([target], corpus.normOpts);
  const found: PreExtractedArtifactMention[] = [];
  for (const [i, candidate] of corpus.candidates!.entries()) {
    if (!matches(candidate)) continue;
    const mentions = getBaseCorpusCandidateMentions(corpus, i);
    // The final outstanding candidate may be followed by entries parsed
    // during pagination. In that case the complete index is now available.
    if (corpus.allMentions) return getBaseCorpusMentionsByDedupKey(corpus)!.get(target) ?? [];
    for (const m of mentions) if (m.dedupKey === target) found.push(m);
  }
  return found;
}

function lookupSinglePathInBaseCorpus(
  db: DatabaseSync,
  corpus: HumanArtifactsBaseCorpus,
  target: string,
  opts: {
    statusFilter: NormalizedArtifactStatusFilter;
    kindFilter: string;
    formatFilter: string;
    needle: string;
    rawQuery: string;
    issueId?: string;
    nowMs: number;
  },
): WireHumanArtifactItem[] {
  const mentions = mentionsForPath(corpus, target);
  if (mentions.length === 0) return [];

  let pendingIssueIds: Set<string> | null = null;
  if (opts.statusFilter === 'pending' || opts.statusFilter === 'open') {
    if (corpus.pendingIssueIds === null) {
      corpus.pendingIssueIds = queryOpenPendingIssueIds(db, opts.nowMs);
    }
    pendingIssueIds = corpus.pendingIssueIds;
    if (opts.statusFilter === 'pending' && pendingIssueIds.size === 0) return [];
  }

  const needleTokens = opts.needle ? opts.needle.split(/\s+/).filter(Boolean) : [];
  const ftsMatches = opts.needle && extractSafePathNeedle(target, corpus.normOpts) === null
    ? queryDeliverablesFtsMatchesForArtifacts(db, opts.rawQuery, corpus.normOpts)
    : null;

  let winner: PreExtractedArtifactMention | null = null;
  let winnerIsClosedSlot = false;
  for (let i = 0; i < mentions.length; i += 1) {
    const m = mentions[i]!;
    if (opts.issueId !== undefined && m.item.issueId !== opts.issueId) continue;
    if (opts.statusFilter === 'closed') {
      if (!m.isClosed) continue;
    } else if (opts.statusFilter === 'pending') {
      if (m.isClosed || !pendingIssueIds!.has(m.item.issueId)) continue;
    } else if (opts.statusFilter === 'open') {
      if (m.isClosed || pendingIssueIds!.has(m.item.issueId)) continue;
    }
    if (opts.kindFilter && m.item.kind !== opts.kindFilter) continue;
    if (opts.formatFilter && m.formatLower !== opts.formatFilter) continue;
    if (opts.needle && !matchesPreExtractedMentionNeedle(m, opts.needle, needleTokens, ftsMatches)) continue;

    if (winner === null) {
      winner = m;
      winnerIsClosedSlot = m.isClosed && opts.statusFilter === 'all' && opts.issueId === undefined;
      if (!winnerIsClosedSlot) break;
    } else if (winnerIsClosedSlot && !m.isClosed) {
      winner = m;
      winnerIsClosedSlot = false;
      break;
    }
  }
  if (!winner) return [];
  return hydrateCachedSinglePathItems(db, [winner.item], corpus.openReqCountByIssue, opts.nowMs);
}

function buildPreExtractedMention(
  candidate: ArtifactSourceCandidate,
  rawPath: string,
  canonicalPath: string,
  dedupKey: string,
  name: string,
  label: string,
  format: string,
): PreExtractedArtifactMention | null {
  if (
    checkSecretRelativePath(rawPath) ||
    checkSecretRelativePath(stripHostPrefixForSecretCheck(rawPath)) ||
    checkSecretRelativePath(canonicalPath) ||
    checkSecretRelativePath(dedupKey)
  ) {
    return null;
  }
  const kind = mapFormatToArtifactKind(format, rawPath);
  const item: WireHumanArtifactItem = {
    id: `${candidate.id}:${canonicalPath}`,
    path: canonicalPath,
    rawPath,
    name,
    label,
    kind,
    format,
    issueId: candidate.id,
    issueTitle: candidate.title,
    issueStatus: candidate.status,
    updatedAt: candidate.at,
  };
  return {
    item,
    dedupKey,
    issuePathKey: `${item.issueId}\0${dedupKey}`,
    isClosed: isClosedStatus(candidate.status),
    formatLower: format.toLowerCase(),
    searchHayLower: `${item.label} ${item.name} ${item.path} ${item.issueId} ${item.issueTitle}`.toLowerCase(),
  };
}

function finalizeBaseCorpusMentions(corpus: HumanArtifactsBaseCorpus): void {
  const candidates = corpus.candidates;
  const extracted = corpus.extractedByCandidateIdx;
  if (!candidates || !extracted) return;
  const offsets = new Int32Array(candidates.length + 1);
  const allMentions: PreExtractedArtifactMention[] = [];
  const openMentionIndices: number[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    offsets[i] = allMentions.length;
    const list = extracted[i];
    if (list && list.length > 0) {
      for (let j = 0; j < list.length; j += 1) {
        const m = list[j]!;
        if (!m.isClosed) openMentionIndices.push(allMentions.length);
        allMentions.push(m);
      }
    }
  }
  offsets[candidates.length] = allMentions.length;
  corpus.allMentions = allMentions;
  corpus.openMentionIndices = openMentionIndices;
  corpus.candidateMentionStartOffsets = offsets;
  corpus.candidates = null;
  corpus.openCandidateIndices = null;
  corpus.textCandidatesByIssue = null;
  corpus.aliasByIssuePath = null;
  corpus.aliasesParsedIssues = null;
  corpus.textEmbedsCache = null;
  corpus.retiredBodyKeys = null;
  corpus.extractedByCandidateIdx = null;
}

function getBaseCorpusCandidateMentions(
  corpus: HumanArtifactsBaseCorpus,
  candidateIdx: number,
): readonly PreExtractedArtifactMention[] {
  const extracted = corpus.extractedByCandidateIdx!;
  const existing = extracted[candidateIdx];
  if (existing !== undefined) return existing;

  const candidates = corpus.candidates!;
  const candidate = candidates[candidateIdx]!;
  const normOpts = corpus.normOpts;
  const textCandidatesByIssue = corpus.textCandidatesByIssue!;
  const aliasByIssuePath = corpus.aliasByIssuePath!;
  const aliasesParsedIssues = corpus.aliasesParsedIssues!;
  const textEmbedsCache = corpus.textEmbedsCache!;
  const retiredBodyKeys = corpus.retiredBodyKeys;

  const parseTextCandidateEmbeds = (c: TextArtifactSourceCandidate) => {
    let embeds = textEmbedsCache.get(c);
    if (embeds) return embeds;
    embeds = extractFileLinksFromText(artifactMarkdown(c.text), normOpts).filter((f) => f.kind === 'embed');
    textEmbedsCache.set(c, embeds);
    return embeds;
  };

  const ensureIssueAliasesParsed = (targetIssueId: string) => {
    if (aliasesParsedIssues.has(targetIssueId)) return;
    aliasesParsedIssues.add(targetIssueId);
    for (const c of textCandidatesByIssue.get(targetIssueId) ?? []) {
      if (!c.text.includes('![[') || !c.text.includes('|')) continue;
      // Path lookup may visit candidates out of order. Resolve aliases in
      // source order, independent of which path was queried first.
      for (const file of parseTextCandidateEmbeds(c)) {
        const alias = extractAliasLabel(file.ref, file.name);
        if (alias === file.name) continue;
        const key = `${c.id}\0${canonicalizeDeliverablePath(file.deliverable?.path || file.path, normOpts)}`;
        if (!aliasByIssuePath.has(key)) aliasByIssuePath.set(key, alias);
      }
    }
  };

  const mentions: PreExtractedArtifactMention[] = [];
  if (candidate.sourceKind === 'deliverable') {
    const cleanPath = candidate.filePath.split('#')[0]?.trim() ?? '';
    if (cleanPath && !ENTITY_REF_RE.test(cleanPath) && isDeliverableFilePathCandidate(cleanPath)) {
      const canonicalPath = normOpts ? canonicalizeDeliverablePath(cleanPath, normOpts) : cleanPath;
      const dedupKey = canonicalizeDeliverablePath(canonicalPath, normOpts);
      const { format } = inferFileFormat(cleanPath);
      const name = candidate.fileName || basenameCrossPlatform(cleanPath) || cleanPath;
      ensureIssueAliasesParsed(candidate.id);
      const label = aliasByIssuePath.get(`${candidate.id}\0${dedupKey}`) ?? name;
      const m = buildPreExtractedMention(candidate, cleanPath, canonicalPath, dedupKey, name, label, format);
      if (m) mentions.push(m);
    }
  } else {
    for (const file of parseTextCandidateEmbeds(candidate)) {
      const canonicalPath = file.deliverable?.path || file.path;
      const dedupKey = canonicalizeDeliverablePath(canonicalPath, normOpts);
      if (candidate.sourceKind === 'issue' && retiredBodyKeys?.has(`${candidate.id}\0${dedupKey}`)) continue;
      const m = buildPreExtractedMention(
        candidate,
        file.path,
        canonicalPath,
        dedupKey,
        file.name,
        extractAliasLabel(file.ref, file.name),
        file.format,
      );
      if (m) mentions.push(m);
    }
  }

  extracted[candidateIdx] = mentions;
  corpus.extractedCandidateCount += 1;
  if (!corpus.recent && corpus.extractedCandidateCount === candidates.length) {
    finalizeBaseCorpusMentions(corpus);
  }
  return mentions;
}

function matchesPreExtractedMentionNeedle(
  m: PreExtractedArtifactMention,
  needle: string,
  needleTokens: readonly string[],
  ftsMatches: ArtifactFtsMatchSet | null,
): boolean {
  if (!needle) return true;
  if (
    ftsMatches &&
    (ftsMatches.issuePaths.has(m.issuePathKey) ||
      ftsMatches.bodyCanonicalPaths.has(m.dedupKey))
  ) {
    return true;
  }
  if (m.searchHayLower.includes(needle)) return true;
  if (needleTokens.length >= 2) {
    return needleTokens.every((tok) => m.searchHayLower.includes(tok));
  }
  return false;
}

function advanceBaseCorpusProjection(
  db: DatabaseSync,
  proj: ResumableArtifactProjection,
  needCount: number,
  nowMs: number,
): void {
  if (proj.exhausted) return;
  const corpus = proj.baseCorpus;
  if (!corpus) {
    releaseResumableProjectionBodies(proj);
    return;
  }

  const {
    items,
    seenPaths,
    closedSlots,
    kindFilter,
    formatFilter,
    needle,
    needleTokens,
    ftsMatches,
    statusFilter,
    issueId,
  } = proj;

  let pendingIssueIds: Set<string> | null = null;
  if (statusFilter === 'pending' || statusFilter === 'open') {
    if (corpus.pendingIssueIds === null) {
      corpus.pendingIssueIds = queryOpenPendingIssueIds(db, nowMs);
    }
    pendingIssueIds = corpus.pendingIssueIds;
    if (statusFilter === 'pending' && pendingIssueIds.size === 0) {
      proj.exhausted = true;
      closedSlots.clear();
      return;
    }
  }

  const maybePushMention = (m: PreExtractedArtifactMention, replaceClosedOnly: boolean): void => {
    if (statusFilter === 'closed') {
      if (!m.isClosed) return;
    } else if (statusFilter === 'pending') {
      if (m.isClosed || !pendingIssueIds!.has(m.item.issueId)) return;
    } else if (statusFilter === 'open') {
      if (m.isClosed || pendingIssueIds!.has(m.item.issueId)) return;
    }
    const slot = m.isClosed ? undefined : closedSlots.get(m.dedupKey);
    if (replaceClosedOnly) {
      if (slot === undefined) return;
    } else if (slot === undefined && seenPaths.has(m.dedupKey)) {
      return;
    }
    if (kindFilter && m.item.kind !== kindFilter) return;
    if (formatFilter && m.formatLower !== formatFilter) return;
    if (needle && !matchesPreExtractedMentionNeedle(m, needle, needleTokens, ftsMatches)) return;

    if (slot !== undefined) {
      items[slot] = m.item;
      closedSlots.delete(m.dedupKey);
      return;
    }
    seenPaths.add(m.dedupKey);
    if (m.isClosed && statusFilter === 'all' && issueId === undefined) {
      closedSlots.set(m.dedupKey, items.length);
    }
    items.push(m.item);
  };

  if (corpus.allMentions !== null && proj.scanMode === 'candidate') {
    const offsets = corpus.candidateMentionStartOffsets!;
    proj.scanIdx = offsets[Math.min(proj.scanIdx, offsets.length - 1)]!;
    proj.scanMode = 'mention';
  }

  if (proj.scanMode === 'mention' && corpus.allMentions !== null) {
    const allMentions = corpus.allMentions;
    while (items.length < needCount && proj.scanIdx < allMentions.length) {
      maybePushMention(allMentions[proj.scanIdx++]!, false);
    }
    if (proj.scanIdx >= allMentions.length) {
      proj.exhausted = true;
      closedSlots.clear();
      return;
    }
    const openIndices = corpus.openMentionIndices;
    if (closedSlots.size > 0 && openIndices && openIndices.length > 0) {
      const lastOpenIdx = openIndices[openIndices.length - 1]!;
      if (lastOpenIdx < proj.scanIdx) {
        closedSlots.clear();
      } else {
        let lo = 0;
        let hi = openIndices.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (openIndices[mid]! < proj.scanIdx) lo = mid + 1;
          else hi = mid;
        }
        for (let i = lo; i < openIndices.length; i += 1) {
          if (closedSlots.size === 0) break;
          maybePushMention(allMentions[openIndices[i]!]!, true);
        }
        closedSlots.clear();
      }
    }
    return;
  }

  const candidates = corpus.candidates;
  if (!candidates) {
    proj.exhausted = true;
    closedSlots.clear();
    return;
  }

  // A text candidate cannot match a literal alphanumeric token absent
  // from its source, issue id and title. Keep canonical rewrites, inline
  // code, file aliases and full-text matches on the full extraction path.
  const token = !ftsMatches?.issuePaths.size && !ftsMatches?.bodyCanonicalPaths.size &&
    /^[a-z0-9]+$/.test(needle) ? extractSafeQSqlToken(needle, corpus.normOpts) : null;
  while (items.length < needCount && proj.scanIdx < candidates.length) {
    const candidate = candidates[proj.scanIdx]!;
    if (corpus.recent && candidate.at <= corpus.recent.cutoff) break;
    const cIdx = proj.scanIdx++;
    if (token && candidate.sourceKind !== 'deliverable' && !candidate.text.includes('\x60') &&
        !candidate.text.toLowerCase().includes(token) && !candidate.title.toLowerCase().includes(token) &&
        !candidate.id.toLowerCase().includes(token)) continue;
    const mentions = getBaseCorpusCandidateMentions(corpus, cIdx);
    for (let j = 0; j < mentions.length; j += 1) {
      maybePushMention(mentions[j]!, false);
    }
    if (corpus.allMentions !== null) {
      const offsets = corpus.candidateMentionStartOffsets!;
      proj.scanIdx = offsets[Math.min(proj.scanIdx, offsets.length - 1)]!;
      proj.scanMode = 'mention';
      break;
    }
  }

  if (items.length < needCount && corpus.recent) {
    // Only candidates strictly newer than the cutoff have been consumed.
    // Their order and offsets survive expansion, including timestamp ties.
    completeArtifactCorpus(db, nowMs, corpus);
    return advanceBaseCorpusProjection(db, proj, needCount, nowMs);
  }

  if (proj.scanMode === 'mention' && corpus.allMentions !== null) {
    const allMentions = corpus.allMentions;
    while (items.length < needCount && proj.scanIdx < allMentions.length) {
      maybePushMention(allMentions[proj.scanIdx++]!, false);
    }
    if (proj.scanIdx >= allMentions.length) {
      proj.exhausted = true;
      closedSlots.clear();
      return;
    }
    const openIndices = corpus.openMentionIndices;
    if (closedSlots.size > 0 && openIndices && openIndices.length > 0) {
      const lastOpenIdx = openIndices[openIndices.length - 1]!;
      if (lastOpenIdx < proj.scanIdx) {
        closedSlots.clear();
      } else {
        let lo = 0;
        let hi = openIndices.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (openIndices[mid]! < proj.scanIdx) lo = mid + 1;
          else hi = mid;
        }
        for (let i = lo; i < openIndices.length; i += 1) {
          if (closedSlots.size === 0) break;
          maybePushMention(allMentions[openIndices[i]!]!, true);
        }
        closedSlots.clear();
      }
    }
    return;
  }

  if (proj.scanIdx >= candidates.length) {
    proj.exhausted = !corpus.recent;
    closedSlots.clear();
    return;
  }

  const openIndices = corpus.openCandidateIndices;
  if (closedSlots.size > 0 && openIndices && openIndices.length > 0) {
    const lastOpenIdx = openIndices[openIndices.length - 1]!;
    if (lastOpenIdx < proj.scanIdx) {
      closedSlots.clear();
    } else {
      let lo = 0;
      let hi = openIndices.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (openIndices[mid]! < proj.scanIdx) lo = mid + 1;
        else hi = mid;
      }
      const matches = candidatePathFilter(closedSlots.keys(), corpus.normOpts);
      for (let i = lo; i < openIndices.length; i += 1) {
        if (closedSlots.size === 0) break;
        const openIdx = openIndices[i]!;
        if (!matches(candidates[openIdx]!)) continue;
        if (corpus.allMentions !== null) {
          const offsets = corpus.candidateMentionStartOffsets!;
          const start = offsets[openIdx]!;
          const end = offsets[openIdx + 1]!;
          for (let mIdx = start; mIdx < end; mIdx += 1) {
            maybePushMention(corpus.allMentions[mIdx]!, true);
          }
        } else {
          const mentions = getBaseCorpusCandidateMentions(corpus, openIdx);
          for (let j = 0; j < mentions.length; j += 1) {
            maybePushMention(mentions[j]!, true);
          }
        }
      }
      closedSlots.clear();
    }
  }
}

function storeResumableArtifactProjection(
  cache: HumanArtifactsProjectionCache,
  key: string,
  proj: ResumableArtifactProjection,
): void {
  cache.entries.delete(key);
  if (!proj.exhausted) {
    let partialCount = 0;
    for (const entry of cache.entries.values()) {
      if (!entry.exhausted) partialCount += 1;
    }
    if (partialCount >= MAX_PARTIAL_CACHED_PROJECTIONS) {
      for (const [oldKey, oldEntry] of cache.entries) {
        if (!oldEntry.exhausted) {
          cache.entries.delete(oldKey);
          partialCount -= 1;
          if (partialCount < MAX_PARTIAL_CACHED_PROJECTIONS) break;
        }
      }
    }
  }
  while (cache.entries.size >= MAX_CACHED_ARTIFACT_PROJECTIONS) {
    const oldest = cache.entries.keys().next().value;
    if (oldest === undefined) break;
    cache.entries.delete(oldest);
  }
  cache.entries.set(key, proj);
}

function advanceResumableArtifactProjection(
  db: DatabaseSync,
  proj: ResumableArtifactProjection,
  needCount: number,
  nowMs: number,
): void {
  if (proj.exhausted) return;
  if (proj.baseCorpus !== null) {
    advanceBaseCorpusProjection(db, proj, needCount, nowMs);
    return;
  }
  const candidates = proj.candidates;
  if (!candidates) {
    releaseResumableProjectionBodies(proj);
    return;
  }
  const {
    items,
    seenPaths,
    closedSlots,
    normOpts,
    kindFilter,
    formatFilter,
    needle,
    needleTokens,
    ftsMatches,
    statusFilter,
    issueId,
    retiredBodyKeys,
  } = proj;
  const textCandidatesByIssue = proj.textCandidatesByIssue!;
  const aliasByIssuePath = proj.aliasByIssuePath!;
  const aliasesParsedIssues = proj.aliasesParsedIssues!;
  const textEmbedsCache = proj.textEmbedsCache!;

  const parseTextCandidateEmbeds = (candidate: TextArtifactSourceCandidate) => {
    let embeds = textEmbedsCache.get(candidate);
    if (embeds) return embeds;
    embeds = extractFileLinksFromText(artifactMarkdown(candidate.text), normOpts).filter((f) => f.kind === 'embed');
    textEmbedsCache.set(candidate, embeds);
    for (const file of embeds) {
      const alias = extractAliasLabel(file.ref, file.name);
      if (alias !== file.name) {
        const key = `${candidate.id}\0${canonicalizeDeliverablePath(file.deliverable?.path || file.path, normOpts)}`;
        if (!aliasByIssuePath.has(key)) aliasByIssuePath.set(key, alias);
      }
    }
    return embeds;
  };

  const ensureIssueAliasesParsed = (targetIssueId: string) => {
    if (aliasesParsedIssues.has(targetIssueId)) return;
    aliasesParsedIssues.add(targetIssueId);
    for (const c of textCandidatesByIssue.get(targetIssueId) ?? []) {
      if (c.text.includes('![[') && c.text.includes('|')) parseTextCandidateEmbeds(c);
    }
  };

  const maybePushItem = (
    candidate: ArtifactSourceCandidate,
    rawPath: string,
    canonicalPath: string,
    dedupKey: string,
    name: string,
    label: string,
    format: string,
    replaceClosedOnly: boolean,
  ) => {
    const closed = isClosedStatus(candidate.status);
    const slot = closed ? undefined : closedSlots.get(dedupKey);
    if (replaceClosedOnly) {
      if (slot === undefined) return;
    } else if (slot === undefined && seenPaths.has(dedupKey)) {
      return;
    }
    if (
      checkSecretRelativePath(rawPath) ||
      checkSecretRelativePath(stripHostPrefixForSecretCheck(rawPath)) ||
      checkSecretRelativePath(canonicalPath) ||
      checkSecretRelativePath(dedupKey)
    ) {
      return;
    }

    const kind = mapFormatToArtifactKind(format, rawPath);
    if (kindFilter && kind !== kindFilter) return;
    if (formatFilter && format.toLowerCase() !== formatFilter) return;
    const item: WireHumanArtifactItem = {
      id: `${candidate.id}:${canonicalPath}`,
      path: canonicalPath,
      rawPath,
      name,
      label,
      kind,
      format,
      issueId: candidate.id,
      issueTitle: candidate.title,
      issueStatus: candidate.status,
      updatedAt: candidate.at,
    };

    if (needle && !matchesArtifactQueryNeedle(item, dedupKey, needle, needleTokens, ftsMatches)) {
      return;
    }

    if (slot !== undefined) {
      items[slot] = item;
      closedSlots.delete(dedupKey);
      return;
    }
    seenPaths.add(dedupKey);
    if (closed && statusFilter === 'all' && issueId === undefined) closedSlots.set(dedupKey, items.length);
    items.push(item);
  };

  const processCandidate = (candidate: ArtifactSourceCandidate, replaceClosedOnly: boolean) => {
    if (candidate.sourceKind === 'deliverable') {
      const cleanPath = candidate.filePath.split('#')[0]?.trim() ?? '';
      if (!cleanPath || ENTITY_REF_RE.test(cleanPath) || !isDeliverableFilePathCandidate(cleanPath)) return;
      const canonicalPath = normOpts ? canonicalizeDeliverablePath(cleanPath, normOpts) : cleanPath;
      const dedupKey = canonicalizeDeliverablePath(canonicalPath, normOpts);
      if (replaceClosedOnly && !closedSlots.has(dedupKey)) return;
      const { format } = inferFileFormat(cleanPath);
      const name = candidate.fileName || basenameCrossPlatform(cleanPath) || cleanPath;
      ensureIssueAliasesParsed(candidate.id);
      const label = aliasByIssuePath.get(`${candidate.id}\0${dedupKey}`) ?? name;
      maybePushItem(candidate, cleanPath, canonicalPath, dedupKey, name, label, format, replaceClosedOnly);
      return;
    }

    for (const file of parseTextCandidateEmbeds(candidate)) {
      const canonicalPath = file.deliverable?.path || file.path;
      const dedupKey = canonicalizeDeliverablePath(canonicalPath, normOpts);
      if (replaceClosedOnly && !closedSlots.has(dedupKey)) continue;
      if (candidate.sourceKind === 'issue' && retiredBodyKeys?.has(`${candidate.id}\0${dedupKey}`)) continue;
      maybePushItem(
        candidate,
        file.path,
        canonicalPath,
        dedupKey,
        file.name,
        extractAliasLabel(file.ref, file.name),
        file.format,
        replaceClosedOnly,
      );
    }
  };

  // Phase 1: sequentially advance through sorted candidates until `items` covers `needCount`.
  while (items.length < needCount && proj.scanIdx < candidates.length) {
    const candidate = candidates[proj.scanIdx++]!;
    processCandidate(candidate, false);
  }

  if (proj.scanIdx >= candidates.length) {
    releaseResumableProjectionBodies(proj);
    return;
  }

  // Phase 2: finalize any closed-issue slots against remaining older non-closed candidates in O(open).
  const openIndices = proj.openCandidateIndices;
  if (closedSlots.size > 0 && openIndices && openIndices.length > 0) {
    const lastOpenIdx = openIndices[openIndices.length - 1]!;
    if (lastOpenIdx < proj.scanIdx) {
      closedSlots.clear();
    } else {
      // Binary search for the first open candidate at or after `proj.scanIdx`.
      let lo = 0;
      let hi = openIndices.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (openIndices[mid]! < proj.scanIdx) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < openIndices.length; i += 1) {
        if (closedSlots.size === 0) break;
        processCandidate(candidates[openIndices[i]!]!, true);
      }
      // Every slot currently in `closedSlots` has now been verified against all remaining open candidates.
      closedSlots.clear();
    }
  }
}

function hydrateAndSliceArtifactPage(
  db: DatabaseSync,
  proj: ResumableArtifactProjection,
  offset: number,
  limit: number,
  nowMs: number,
): WireHumanArtifactItem[] {
  const slice = proj.items.slice(offset, offset + limit);
  if (slice.length === 0) return [];
  const missingActiveIds = new Set<string>();
  for (const it of slice) {
    if (!isClosedStatus(it.issueStatus) && !proj.openReqCountByIssue.has(it.issueId)) {
      missingActiveIds.add(it.issueId);
    }
  }
  if (missingActiveIds.size > 0) {
    const openReqsByIssue = batchLoadOpenOwnerRequests(db, [...missingActiveIds], nowMs);
    for (const id of missingActiveIds) {
      proj.openReqCountByIssue.set(id, openReqsByIssue.get(id)?.length ?? 0);
    }
  }
  return slice.map((it) => {
    if (isClosedStatus(it.issueStatus)) return { ...it };
    const count = proj.openReqCountByIssue.get(it.issueId) ?? 0;
    return count > 0 ? { ...it, openRequestCount: count } : { ...it };
  });
}

// Bound the first page by two descending index walks. Any omitted
// closed issue can only contribute a newer mention through a close or
// reply. Replies are loaded independently. Keep all open issues: an old
// open mention can replace a newer closed one in the same slot.
function recentArtifactIssues(db: DatabaseSync, limit: number) {
  const take = Math.max(64, limit * 2);
  const recent = db.prepare(
    `SELECT id, updated_at AS at FROM issues
     WHERE status IN ('done', 'cancelled') AND owner_exposed_at IS NOT NULL
     ORDER BY updated_at DESC LIMIT ?`,
  ).all(take + 1) as unknown as Array<{ id: string; at: number }>;
  if (recent.length <= take) return null;
  let cutoff = recent.pop()!.at;
  const ids = new Set(recent.map(r => r.id));
  // Include all siblings of each selected file. The newest row in its
  // group sets the timestamp but an older row may supply the embed.
  const files = db.prepare(
    `SELECT d.source_id, d.at FROM deliverables d INDEXED BY idx_deliverables_active_group
     CROSS JOIN issues i ON i.id = d.source_id
     WHERE d.removed_from_source = 0 AND d.source_kind = 'issue' AND d.at > ?
       AND i.owner_exposed_at IS NOT NULL AND i.status IN ('done', 'cancelled')
     ORDER BY d.at DESC LIMIT ?`,
  ).all(cutoff, take + 1);
  if (files.length > take) cutoff = Number(files.pop()!.at);
  for (const file of files) ids.add(String(file.source_id));

  // The close index is ordered by issue, then time. Check its narrow
  // timestamp keys here and only fetch the winning summaries later.
  for (const r of db.prepare(
    `SELECT ce.issue_id AS id FROM issue_close_events ce
     CROSS JOIN issues i ON i.id = ce.issue_id
     WHERE ce.created_at > ? AND i.owner_exposed_at IS NOT NULL
     UNION ALL
     SELECT id FROM issues WHERE status NOT IN ('done', 'cancelled') AND owner_exposed_at IS NOT NULL`,
  ).iterate(cutoff)) ids.add(String(r.id));
  return { ids: [...ids], cutoff };
}

// A prefix already includes all open issues, replies and unlatched sources.
// Merge only the omitted closed issues into the same shared corpus so every
// projection keeps its cursor and previously extracted candidates.
function completeArtifactCorpus(db: DatabaseSync, nowMs: number, corpus: HumanArtifactsBaseCorpus): void {
  Object.assign(corpus, loadArtifactSources(db, nowMs, corpus.normOpts, undefined, corpus));
}

function loadArtifactSources(
  db: DatabaseSync,
  nowMs: number,
  normOpts: DeliverablePathNormOptions | undefined,
  recent?: HumanArtifactsBaseCorpus['recent'],
  prefix?: HumanArtifactsBaseCorpus,
): HumanArtifactsBaseCorpus {
  const unlatchedExposedIdSet = prefix ? new Set<string>() : queryUnlatchedExposedIssueIds(db, nowMs);
  const replyRows = prefix ? [] : queryVisibleArtifactReplies(db, nowMs);
  const hasAnyCloseEvents = artifactsFreshnessByDb.get(db)!.hasCloseEvents;
  const issueMarkersSql = hasAnyCloseEvents
    ? `(${markerSql('i.body')} OR ${markerSql('i.meta')} OR EXISTS (SELECT 1 FROM issue_close_events ce WHERE ce.issue_id = i.id AND ${markerSql('ce.summary')}))`
    : `(${markerSql('i.body')} OR ${markerSql('i.meta')})`;

  const exposed = recent
    ? [JSON.stringify([...recent.ids, ...unlatchedExposedIdSet])]
    : unlatchedExposedIdSet.size ? [null, JSON.stringify([...unlatchedExposedIdSet])] : [null];
  const issueRows: RawHumanArtifactIssueRow[] = [];
  const rawDelivRows: RawDeliverableJoinedRow[] = [];
  for (const ids of exposed) {
    const where = prefix
      ? "i.owner_exposed_at IS NOT NULL AND i.status IN ('done', 'cancelled') AND i.id NOT IN (SELECT value FROM json_each(?))"
      : ids === null ? 'i.owner_exposed_at IS NOT NULL' : 'i.id IN (SELECT value FROM json_each(?))';
    const args = prefix ? [JSON.stringify(prefix.recent!.ids)] : ids === null ? [] : [ids];
    const issues = db.prepare(
      `SELECT i.id, i.num, i.title, i.body, i.status, i.updated_at, i.meta
       FROM issues i WHERE ${where} AND ${issueMarkersSql}`,
    ).iterate(...args) as unknown as Iterable<RawHumanArtifactIssueRow>;
    for (const row of issues) issueRows.push(row);
    const files = db.prepare(
      `SELECT ${DELIV_SELECT_COLS}, 1 AS is_exposed
       FROM issues i
       CROSS JOIN deliverables d ON d.source_kind = 'issue' AND d.source_id = i.id
       WHERE ${where} AND d.removed_from_source = 0`,
    ).iterate(...args) as unknown as Iterable<RawDeliverableJoinedRow>;
    for (const row of files) rawDelivRows.push(row);
  }
  const latestCloseByIssue = latestArtifactClosures(db, issueRows, hasAnyCloseEvents);

  const candidates: ArtifactSourceCandidate[] = [];
  const knownArtifactIssueIds = new Set<string>();

  for (const row of issueRows) {
    knownArtifactIssueIds.add(row.id);
    const latestClose = latestCloseByIssue.get(row.id) ?? null;
    const metaHasMarker = hasMetaArtifactMarker(row.meta);
    const meta = metaHasMarker ? parseJsonObject(row.meta) : {};
    const canonicalResult = latestClose !== null || metaHasMarker ? resolveCanonicalIssueResult(latestClose, meta) : null;

    if (latestClose !== null) {
      if (hasArtifactMarker(row.body ?? '')) {
        candidates.push({ sourceKind: 'issue', at: Number(row.updated_at), num: Number(row.num), seq: 0, id: row.id, title: row.title, status: row.status, text: row.body ?? '' });
      }
      if (canonicalResult && hasArtifactMarker(canonicalResult)) {
        candidates.push({ sourceKind: 'close', at: latestClose.createdAt, num: Number(row.num), seq: latestClose.id, id: row.id, title: row.title, status: row.status, text: canonicalResult });
      }
    } else {
      const combined = canonicalResult ? `${row.body ?? ''}\n${canonicalResult}` : (row.body ?? '');
      if (hasArtifactMarker(combined)) {
        candidates.push({ sourceKind: 'issue', at: Number(row.updated_at), num: Number(row.num), seq: 0, id: row.id, title: row.title, status: row.status, text: combined });
      }
    }
  }

  for (const row of replyRows) {
    const text = extractReplyEmbedText(row.payload);
    if (!hasArtifactMarker(text)) continue;
    knownArtifactIssueIds.add(row.id);
    candidates.push({ sourceKind: 'reply', at: Number(row.created_at), num: Number(row.num), seq: Number(row.seq), id: row.id, title: row.title, status: row.status, text });
  }

  const retiredBodyKeys = loadRetiredBodyDeliverableKeysForIssues(db, issueRows.map(r => r.id), normOpts);

  const heRows = prefix ? [] : db
    .prepare(
      `SELECT ${DELIV_SELECT_COLS}, 0 AS is_exposed
       FROM deliverables d
       JOIN issues i ON i.id = d.source_id
       WHERE d.human_exposed_at IS NOT NULL
         AND d.human_exposed_at > 0
         AND d.source_kind = 'issue'
         AND i.owner_exposed_at IS NULL
         AND d.removed_from_source = 0`,
    )
    .all() as unknown as RawDeliverableJoinedRow[];
  for (const r of heRows) {
    if (!unlatchedExposedIdSet.has(r.source_id)) rawDelivRows.push(r);
  }

  if (rawDelivRows.length > 0) {
    const embedRows = foldRawDeliverableRowsToEmbeds(rawDelivRows);
    if (embedRows.length > 0) {
      const inboxSeqs: number[] = [];
      const needUnexposedUserSayIds = new Set<string>();
      for (const d of embedRows) {
        const m = INBOX_MSG_ID_RE.exec(d.message_id);
        if (m) inboxSeqs.push(Number(m[1]));
        else if (!d.is_exposed || d.has_body_embed !== 1) needUnexposedUserSayIds.add(d.source_id);
      }
      const inboxVisibilityBySeq =
        inboxSeqs.length > 0 ? batchLoadInboxReplyVisibility(db, [...new Set(inboxSeqs)], nowMs) : new Map<number, boolean>();
      const unexposedUserSayIssueIds =
        needUnexposedUserSayIds.size > 0 ? batchLoadIssuesWithUnexposedUserSay(db, [...needUnexposedUserSayIds], nowMs) : new Set<string>();

      for (const d of embedRows) {
        const inboxMatch = INBOX_MSG_ID_RE.exec(d.message_id);
        if (inboxMatch) {
          const visible = inboxVisibilityBySeq.get(Number(inboxMatch[1]));
          if (visible !== undefined ? !visible : !(d.human_exposed_at !== null && d.human_exposed_at > 0 && d.is_exposed)) {
            continue;
          }
        } else {
          const hasUnexposedUserSay = unexposedUserSayIssueIds.has(d.source_id);
          const exposedViaDeliverable = d.human_exposed_at !== null && d.human_exposed_at > 0 && !hasUnexposedUserSay;
          if ((!d.is_exposed && !exposedViaDeliverable) || (hasUnexposedUserSay && d.has_body_embed !== 1)) continue;
        }
        knownArtifactIssueIds.add(d.source_id);
        candidates.push({
          sourceKind: 'deliverable',
          at: d.at,
          num: d.num,
          seq: d.file_n,
          id: d.source_id,
          title: d.title,
          status: d.status,
          filePath: d.file_path,
          fileName: d.file_name,
        });
      }
    }
  }

  const st = artifactsFreshnessByDb.get(db);
  if (st && knownArtifactIssueIds.size > 0) {
    for (const id of knownArtifactIssueIds) {
      if (st.knownArtifactIssueIds.size >= 10_000) break;
      st.knownArtifactIssueIds.add(id);
    }
  }

  // Candidate offsets change during the merge. Use the original objects to
  // carry parsed mentions across it, including open-slot replacements.
  const parsed = new Map<ArtifactSourceCandidate, readonly PreExtractedArtifactMention[]>();
  if (prefix?.candidates) {
    for (const [i, c] of prefix.candidates.entries()) {
      candidates.push(c);
      const mentions = prefix.extractedByCandidateIdx?.[i];
      if (mentions) parsed.set(c, mentions);
    }
    for (const key of prefix.retiredBodyKeys ?? []) retiredBodyKeys.add(key);
  }

  candidates.sort(
    (a, b) =>
      b.at - a.at ||
      b.num - a.num ||
      SOURCE_KIND_RANK[a.sourceKind] - SOURCE_KIND_RANK[b.sourceKind] ||
      b.seq - a.seq,
  );

  const textCandidatesByIssue = new Map<string, TextArtifactSourceCandidate[]>();
  const openCandidateIndices: number[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i]!;
    if (!isClosedStatus(c.status)) openCandidateIndices.push(i);
    if (c.sourceKind === 'deliverable') continue;
    let list = textCandidatesByIssue.get(c.id);
    if (!list) textCandidatesByIssue.set(c.id, (list = []));
    list.push(c);
  }

  const corpus: HumanArtifactsBaseCorpus = {
    recent,
    normOpts,
    candidates,
    openCandidateIndices,
    textCandidatesByIssue,
    aliasByIssuePath: prefix?.aliasByIssuePath ?? new Map(),
    aliasesParsedIssues: prefix?.aliasesParsedIssues ?? new Set(),
    textEmbedsCache: prefix?.textEmbedsCache ?? new Map(),
    retiredBodyKeys,
    extractedByCandidateIdx: parsed.size ? candidates.map(c => parsed.get(c)) : new Array(candidates.length),
    extractedCandidateCount: parsed.size,
    allMentions: null,
    mentionsByDedupKey: null,
    openMentionIndices: null,
    candidateMentionStartOffsets: null,
    pendingIssueIds: null,
    openReqCountByIssue: prefix?.openReqCountByIssue ?? new Map(),
  };
  if (!recent && parsed.size === candidates.length) {
    finalizeBaseCorpusMentions(corpus);
  }
  return corpus;
}

export function clearHumanArtifactsProjectionCache(db: DatabaseSync): void {
  humanArtifactsProjectionCacheByDb.delete(db);
}

/**
 * List bare deliverable paths and `![[...]]` embeds inside Owner-exposed issues
 * (both open/in-progress and closed), aligned with canonical `deliverables`
 * (`removed_from_source = 0`, `human_exposed_at`), `issues.owner_exposed_at`,
 * `issue_close_events.summary`, and Owner-visible non-quiet `issue_say` replies.
 */
export function queryHumanEmbeddedArtifacts(
  ctx: ReadOnlyStoreContext,
  opts: HumanArtifactQuery & { normOpts?: DeliverablePathNormOptions } = {},
): WireHumanArtifactItem[] {
  return withPinnedDbSchema(ctx.db, () => readHumanEmbeddedArtifacts(ctx.db, opts));
}

function readHumanEmbeddedArtifacts(
  db: DatabaseSync,
  opts: HumanArtifactQuery & { normOpts?: DeliverablePathNormOptions },
): WireHumanArtifactItem[] {
  const limit = Math.max(1, Math.min(opts.limit ?? 200, 500)) + (opts.lookahead ? 1 : 0);
  const offset = Math.max(0, opts.offset ?? 0);
  const target = opts.path === undefined ? undefined : canonicalizeDeliverablePath(opts.path, opts.normOpts);
  const needle = opts.q?.trim().toLowerCase() ?? '';
  const kindFilter = opts.kind?.trim().toLowerCase() ?? '';
  const formatFilter = opts.format?.trim().toLowerCase() ?? '';
  const statusFilter = normalizeArtifactStatusFilter(opts.status);
  const nowMs = opts.nowMs ?? Date.now();
  const projectionCache = getOrResetHumanArtifactsProjectionCache(db, nowMs);
  const normKey = projectionCache !== null ? buildArtifactNormOptsKey(opts.normOpts) : '';
  const pathProjectionKey =
    projectionCache !== null && target !== undefined
      ? `${normKey}\0${statusFilter}\0${kindFilter}\0${formatFilter}\0${needle}\0${opts.issueId ?? ''}\0${target}`
      : '';

  if (projectionCache !== null && target !== undefined) {
    const cachedPathItems = projectionCache.pathEntries.get(pathProjectionKey);
    if (cachedPathItems !== undefined) {
      // Refresh LRU position and return cloned items so caller mutations never corrupt cache.
      projectionCache.pathEntries.delete(pathProjectionKey);
      projectionCache.pathEntries.set(pathProjectionKey, cachedPathItems);
      return cachedPathItems.slice(offset, offset + limit).map((it) => ({ ...it }));
    }

    const warmBaseCorpus = projectionCache.baseCorpusByNormKey.get(normKey);
    if (warmBaseCorpus) {
      const filters = { statusFilter, kindFilter, formatFilter, needle, rawQuery: opts.q ?? '', issueId: opts.issueId, nowMs };
      let items = lookupSinglePathInBaseCorpus(db, warmBaseCorpus, target, filters);
      const winner = items[0];
      // Missing sources are closed. Only a miss or a closed winner no
      // newer than the cutoff can be affected by them.
      if (warmBaseCorpus.recent && (!winner ||
          (isClosedStatus(winner.issueStatus) && winner.updatedAt <= warmBaseCorpus.recent.cutoff))) {
        completeArtifactCorpus(db, nowMs, warmBaseCorpus);
        items = lookupSinglePathInBaseCorpus(db, warmBaseCorpus, target, filters);
      }
      storePathProjectionEntry(projectionCache, pathProjectionKey, items);
      return items.slice(offset, offset + limit).map(it => ({ ...it }));
    }
  }

  const canUseProjectionCache = target === undefined;
  const projectionKey =
    canUseProjectionCache && projectionCache !== null
      ? `${normKey}\0${statusFilter}\0${kindFilter}\0${formatFilter}\0${needle}\0${opts.issueId ?? ''}`
      : '';
  if (canUseProjectionCache && projectionCache !== null) {
    const cachedProj = projectionCache.entries.get(projectionKey);
    if (cachedProj) {
      // Refresh LRU position.
      projectionCache.entries.delete(projectionKey);
      projectionCache.entries.set(projectionKey, cachedProj);
      advanceResumableArtifactProjection(db, cachedProj, offset + limit, nowMs);
      return hydrateAndSliceArtifactPage(db, cachedProj, offset, limit, nowMs);
    }

    // Decoupled base corpus cache for library-wide queries (`issueId === undefined && path === undefined`):
    // share the DB-epoch/watermark-keyed exposed corpus across `?q=`, `?kind=`, `?format=`, and `?status=`
    // filters so interactive search keystrokes and format toggles avoid rescanning SQLite or re-parsing bodies.
    if (opts.issueId === undefined) {
      let baseCorpus = projectionCache.baseCorpusByNormKey.get(normKey);
      if (!baseCorpus) {
        const firstPage = offset === 0 && statusFilter === 'all' && !kindFilter && !formatFilter && !needle;
        const recent = firstPage ? recentArtifactIssues(db, limit) : null;
        baseCorpus = loadArtifactSources(db, nowMs, opts.normOpts, recent ?? undefined);
      }
      storeBaseCorpus(projectionCache, normKey, baseCorpus);

      const needleTokens = needle ? needle.split(/\s+/).filter(Boolean) : [];
      const ftsMatches = needle
        ? queryDeliverablesFtsMatchesForArtifacts(db, opts.q ?? '', opts.normOpts)
        : null;
      const proj: ResumableArtifactProjection = {
        items: [],
        seenPaths: new Set<string>(),
        closedSlots: new Map<string, number>(),
        exhausted: false,
        scanIdx: 0,
        scanMode: baseCorpus.allMentions !== null ? 'mention' : 'candidate',
        baseCorpus,
        candidates: null,
        openCandidateIndices: null,
        textCandidatesByIssue: null,
        aliasByIssuePath: null,
        aliasesParsedIssues: null,
        textEmbedsCache: null,
        retiredBodyKeys: null,
        openReqCountByIssue: baseCorpus.openReqCountByIssue,
        normOpts: opts.normOpts,
        kindFilter,
        formatFilter,
        needle,
        needleTokens,
        ftsMatches,
        statusFilter,
        issueId: undefined,
      };
      advanceResumableArtifactProjection(db, proj, offset + limit, nowMs);
      storeResumableArtifactProjection(projectionCache, projectionKey, proj);
      return hydrateAndSliceArtifactPage(db, proj, offset, limit, nowMs);
    }
  }

  const closedIssueSql = `LOWER(TRIM(COALESCE(i.status, ''))) IN ${CLOSED_ISSUE_STATUSES_SQL}`;
  let scopedIssueIds: string[] | null = null;
  let excludePendingIssueIds: Set<string> | null = null;
  if (opts.issueId !== undefined) {
    if (statusFilter === 'pending') {
      if (!queryOpenPendingIssueIds(db, nowMs).has(opts.issueId)) return [];
    } else if (statusFilter === 'open') {
      excludePendingIssueIds = queryOpenPendingIssueIds(db, nowMs);
      if (excludePendingIssueIds.has(opts.issueId)) return [];
    }
    scopedIssueIds = [opts.issueId];
  } else if (statusFilter === 'pending') {
    const pendingSet = queryOpenPendingIssueIds(db, nowMs);
    if (pendingSet.size === 0) return [];
    scopedIssueIds = [...pendingSet];
  } else if (statusFilter === 'open') {
    excludePendingIssueIds = queryOpenPendingIssueIds(db, nowMs);
  }

  const baseStatusSql =
    statusFilter === 'pending' || statusFilter === 'open'
      ? `AND NOT (${closedIssueSql})`
      : statusFilter === 'closed'
        ? `AND (${closedIssueSql})`
        : '';

  const pathNeedle = extractSafePathNeedle(target, opts.normOpts);
  const needleTokens = needle ? needle.split(/\s+/).filter(Boolean) : [];
  const ftsMatches = pathNeedle === null && needle ? queryDeliverablesFtsMatchesForArtifacts(db, opts.q ?? '', opts.normOpts) : null;
  const qSqlToken = pathNeedle === null ? extractSafeQSqlToken(needle, opts.normOpts) : null;
  const hasAnyCloseEvents = projectionCache ? artifactsFreshnessByDb.get(db)!.hasCloseEvents : Boolean(db.prepare(`SELECT 1 FROM issue_close_events LIMIT 1`).get());

  const issueMarkersSql = hasAnyCloseEvents
    ? `(${markerSql('i.body')} OR ${markerSql('i.meta')} OR EXISTS (SELECT 1 FROM issue_close_events ce WHERE ce.issue_id = i.id AND ${markerSql('ce.summary')}))`
    : `(${markerSql('i.body')} OR ${markerSql('i.meta')})`;

  let issuePushdownSql = '';
  const issuePushdownParams: string[] = [];
  if (pathNeedle !== null) {
    issuePushdownSql = hasAnyCloseEvents
      ? `AND (instr(i.body, ?) > 0 OR instr(i.meta, ?) > 0 OR EXISTS (SELECT 1 FROM issue_close_events ce WHERE ce.issue_id = i.id AND instr(ce.summary, ?) > 0))`
      : `AND (instr(i.body, ?) > 0 OR instr(i.meta, ?) > 0)`;
    issuePushdownParams.push(...(hasAnyCloseEvents ? [pathNeedle, pathNeedle, pathNeedle] : [pathNeedle, pathNeedle]));
  } else if (qSqlToken !== null) {
    issuePushdownSql = hasAnyCloseEvents
      ? `AND (instr(lower(i.id), ?) > 0 OR instr(lower(i.title), ?) > 0 OR instr(lower(i.body), ?) > 0 OR instr(lower(i.meta), ?) > 0 OR EXISTS (SELECT 1 FROM issue_close_events ce WHERE ce.issue_id = i.id AND instr(lower(ce.summary), ?) > 0))`
      : `AND (instr(lower(i.id), ?) > 0 OR instr(lower(i.title), ?) > 0 OR instr(lower(i.body), ?) > 0 OR instr(lower(i.meta), ?) > 0)`;
    issuePushdownParams.push(
      ...(hasAnyCloseEvents ? [qSqlToken, qSqlToken, qSqlToken, qSqlToken, qSqlToken] : [qSqlToken, qSqlToken, qSqlToken, qSqlToken]),
    );
  }

  let replyPushdownSql = '';
  const replyPushdownParams: string[] = [];
  if (pathNeedle !== null) {
    replyPushdownSql = `AND instr(ib.payload, ?) > 0`;
    replyPushdownParams.push(pathNeedle);
  } else if (qSqlToken !== null) {
    replyPushdownSql = `AND (instr(lower(ib.payload), ?) > 0 OR instr(lower(i.id), ?) > 0 OR instr(lower(i.title), ?) > 0)`;
    replyPushdownParams.push(qSqlToken, qSqlToken, qSqlToken);
  }

  const unlatchedExposedIdSet = scopedIssueIds === null ? queryUnlatchedExposedIssueIds(db, nowMs) : new Set<string>();
  const unlatchedExposedIds = [...unlatchedExposedIdSet];

  // 1) Issue body / meta / close-event candidates (indexed via idx_issues_owner_exposed or PK)
  const issueRows: RawHumanArtifactIssueRow[] = [];
  const seenIssueRowIds = new Set<string>();
  const pushIssueRows = (rows: readonly RawHumanArtifactIssueRow[]) => {
    for (const r of rows) {
      if (excludePendingIssueIds?.has(r.id) || seenIssueRowIds.has(r.id)) continue;
      seenIssueRowIds.add(r.id);
      issueRows.push(r);
    }
  };

  if (scopedIssueIds !== null) {
    forEachChunk(scopedIssueIds, BATCH_CHUNK_SIZE, (chunk) => {
      pushIssueRows(
        db
          .prepare(
            `SELECT i.id, i.num, i.title, i.body, i.status, i.updated_at, i.meta
             FROM issues i
             WHERE i.id IN (${sqlPlaceholders(chunk.length)})
               AND ${issueMarkersSql}
               AND (${ISSUE_EXPOSED_SQL})
               ${issuePushdownSql}
               ${baseStatusSql}`,
          )
          .all(...chunk, nowMs, ...issuePushdownParams) as unknown as RawHumanArtifactIssueRow[],
      );
    });
  } else {
    pushIssueRows(
      db
        .prepare(
          `SELECT i.id, i.num, i.title, i.body, i.status, i.updated_at, i.meta
           FROM issues i
           WHERE i.owner_exposed_at IS NOT NULL
             AND ${issueMarkersSql}
             ${issuePushdownSql}
             ${baseStatusSql}`,
        )
        .all(...issuePushdownParams) as unknown as RawHumanArtifactIssueRow[],
    );
    forEachChunk(unlatchedExposedIds, BATCH_CHUNK_SIZE, (chunk) => {
      pushIssueRows(
        db
          .prepare(
            `SELECT i.id, i.num, i.title, i.body, i.status, i.updated_at, i.meta
             FROM issues i
             WHERE i.id IN (${sqlPlaceholders(chunk.length)})
               AND ${issueMarkersSql}
               ${issuePushdownSql}
               ${baseStatusSql}`,
          )
          .all(...chunk, ...issuePushdownParams) as unknown as RawHumanArtifactIssueRow[],
      );
    });
  }

  const latestCloseByIssue = latestArtifactClosures(db, issueRows, hasAnyCloseEvents);

  // 2) Visible issue_say reply candidates (indexed via idx_inbox_ref_id or idx_inbox_console_unseen + idx_inbox_sender_created_seq_desc)
  const replyRows: RawHumanArtifactReplyRow[] = [];
  const seenReplySeqs = new Set<number>();
  const pushReplyRows = (rows: readonly RawHumanArtifactReplyRow[]) => {
    for (const r of rows) {
      const seq = Number(r.seq);
      if (excludePendingIssueIds?.has(r.id) || seenReplySeqs.has(seq)) continue;
      seenReplySeqs.add(seq);
      replyRows.push(r);
    }
  };

  if (scopedIssueIds !== null) {
    forEachChunk(scopedIssueIds, BATCH_CHUNK_SIZE, (chunk) => {
      pushReplyRows(
        db
          .prepare(
            `SELECT ib.seq, ib.payload, ib.created_at, i.id, i.num, i.title, i.status
             FROM inbox ib
             JOIN issues i ON i.id = ib.ref_id
             WHERE ib.ref_id IN (${sqlPlaceholders(chunk.length)})
               AND ib.kind = 'issue_say'
               AND ${markerSql('ib.payload')}
               ${replyPushdownSql}
               AND ${NON_CC_SQL}
               AND ${DELIVERED_IB_SQL}
               AND ${OWNER_VISIBLE_REPLY_SQL}
               ${baseStatusSql}`,
          )
          .all(...chunk, ...replyPushdownParams, nowMs) as unknown as RawHumanArtifactReplyRow[],
      );
    });
  } else {
    pushReplyRows(queryVisibleArtifactReplies(db, nowMs, replyPushdownSql, replyPushdownParams, baseStatusSql));
  }

  const candidates: ArtifactSourceCandidate[] = [];
  const knownArtifactIssueIds = new Set<string>();
  const textAliasMatchedIssueIds = new Set<string>();

  for (const row of issueRows) {
    knownArtifactIssueIds.add(row.id);
    const latestClose = latestCloseByIssue.get(row.id) ?? null;
    const metaHasMarker = hasMetaArtifactMarker(row.meta);
    const meta = metaHasMarker ? parseJsonObject(row.meta) : {};
    const canonicalResult = latestClose !== null || metaHasMarker ? resolveCanonicalIssueResult(latestClose, meta) : null;

    if (latestClose !== null) {
      if (hasArtifactMarker(row.body ?? '')) {
        candidates.push({ sourceKind: 'issue', at: Number(row.updated_at), num: Number(row.num), seq: 0, id: row.id, title: row.title, status: row.status, text: row.body ?? '' });
      }
      if (canonicalResult && hasArtifactMarker(canonicalResult)) {
        textAliasMatchedIssueIds.add(row.id);
        candidates.push({ sourceKind: 'close', at: latestClose.createdAt, num: Number(row.num), seq: latestClose.id, id: row.id, title: row.title, status: row.status, text: canonicalResult });
      }
    } else {
      const combined = canonicalResult ? `${row.body ?? ''}\n${canonicalResult}` : (row.body ?? '');
      if (hasArtifactMarker(combined)) {
        candidates.push({ sourceKind: 'issue', at: Number(row.updated_at), num: Number(row.num), seq: 0, id: row.id, title: row.title, status: row.status, text: combined });
      }
    }
  }

  for (const row of replyRows) {
    const text = extractReplyEmbedText(row.payload);
    if (!hasArtifactMarker(text)) continue;
    knownArtifactIssueIds.add(row.id);
    textAliasMatchedIssueIds.add(row.id);
    candidates.push({ sourceKind: 'reply', at: Number(row.created_at), num: Number(row.num), seq: Number(row.seq), id: row.id, title: row.title, status: row.status, text });
  }

  // 3) Canonical deliverables projection (PK-backed join + O(N) fold)
  const retiredBodyKeys =
    issueRows.length > 0 ? loadRetiredBodyDeliverableKeysForIssues(db, issueRows.map((r) => r.id), opts.normOpts) : null;

  let delivPushdownSql = '';
  const delivPushdownParams: string[] = [];
  if (pathNeedle !== null) {
    delivPushdownSql = `AND instr(d.file_path, ?) > 0`;
    delivPushdownParams.push(pathNeedle);
  } else if (qSqlToken !== null) {
    delivPushdownSql = `AND (instr(lower(d.file_path), ?) > 0 OR instr(lower(d.file_name), ?) > 0 OR instr(lower(i.id), ?) > 0 OR instr(lower(i.title), ?) > 0 OR instr(lower(i.body), ?) > 0 OR instr(lower(i.meta), ?) > 0)`;
    delivPushdownParams.push(qSqlToken, qSqlToken, qSqlToken, qSqlToken, qSqlToken, qSqlToken);
  }

  const rawDelivRows: RawDeliverableJoinedRow[] = [];
  const seenDelivRowIds = new Set<number>();
  const pushDelivRows = (rows: readonly RawDeliverableJoinedRow[]) => {
    for (const r of rows) {
      const rid = Number(r.row_id);
      if (excludePendingIssueIds?.has(r.source_id) || seenDelivRowIds.has(rid)) continue;
      seenDelivRowIds.add(rid);
      rawDelivRows.push(r);
    }
  };

  const queryDeliverablesByIds = (
    ids: readonly string[],
    exposedExpr: string,
    extraWhere: string,
    extraParams: readonly (string | number)[],
    leadingParams: readonly (string | number)[] = [],
  ) => {
    forEachChunk(ids, BATCH_CHUNK_SIZE, (chunk) => {
      const rows = db
        .prepare(
          `SELECT ${DELIV_SELECT_COLS}, ${exposedExpr} AS is_exposed
           FROM deliverables d
           JOIN issues i ON i.id = d.source_id
           WHERE d.source_kind = 'issue'
             AND d.source_id IN (${sqlPlaceholders(chunk.length)})
             AND d.removed_from_source = 0
             ${extraWhere}
             ${baseStatusSql}`,
        )
        .all(...leadingParams, ...chunk, ...extraParams) as unknown as RawDeliverableJoinedRow[];
      for (const r of rows) {
        if (unlatchedExposedIdSet.has(r.source_id)) r.is_exposed = 1;
      }
      pushDelivRows(rows);
    });
  };

  if (scopedIssueIds !== null) {
    queryDeliverablesByIds(
      scopedIssueIds,
      `CASE WHEN (${ISSUE_EXPOSED_SQL}) THEN 1 ELSE 0 END`,
      delivPushdownSql,
      delivPushdownParams,
      [nowMs],
    );
  } else {
    // Drive from idx_issues_owner_exposed -> probe deliverables PRIMARY KEY (source_kind, source_id, ...)
    pushDelivRows(
      db
        .prepare(
          `SELECT ${DELIV_SELECT_COLS}, 1 AS is_exposed
           FROM issues i
           CROSS JOIN deliverables d ON d.source_kind = 'issue' AND d.source_id = i.id
           WHERE i.owner_exposed_at IS NOT NULL
             AND d.removed_from_source = 0
             ${delivPushdownSql}
             ${baseStatusSql}`,
        )
        .all(...delivPushdownParams) as unknown as RawDeliverableJoinedRow[],
    );
    queryDeliverablesByIds(unlatchedExposedIds, '1', delivPushdownSql, delivPushdownParams);

    // Deliverables with human_exposed_at > 0 on unlatched issues (indexed via idx_deliverables_human_exposed)
    const heRows = db
      .prepare(
        `SELECT ${DELIV_SELECT_COLS}, 0 AS is_exposed
         FROM deliverables d
         JOIN issues i ON i.id = d.source_id
         WHERE d.human_exposed_at IS NOT NULL
           AND d.human_exposed_at > 0
           AND d.source_kind = 'issue'
           AND i.owner_exposed_at IS NULL
           AND d.removed_from_source = 0
           ${delivPushdownSql}
           ${baseStatusSql}`,
      )
      .all(...delivPushdownParams) as unknown as RawDeliverableJoinedRow[];
    for (const r of heRows) {
      if (unlatchedExposedIdSet.has(r.source_id)) r.is_exposed = 1;
    }
    pushDelivRows(heRows);

    // Preserve reply/close alias matches when ?q= pushed down
    if (qSqlToken !== null && textAliasMatchedIssueIds.size > 0) {
      queryDeliverablesByIds(
        [...textAliasMatchedIssueIds],
        'CASE WHEN i.owner_exposed_at IS NOT NULL THEN 1 ELSE 0 END',
        '',
        [],
      );
    }
  }

  // Merge deliverables_fts_v3 full-body & multi-word matches into the exact same exposure/dedup pipeline
  if (ftsMatches !== null) {
    const scopedIssueIdSet = scopedIssueIds !== null ? new Set(scopedIssueIds) : null;
    if (ftsMatches.bodyRawPaths.size > 0) {
      const bodyPaths = [...ftsMatches.bodyRawPaths];
      forEachChunk(bodyPaths, BATCH_CHUNK_SIZE, (chunk) => {
        const rows = db
          .prepare(
            `SELECT ${DELIV_SELECT_COLS},
                    CASE WHEN (${ISSUE_EXPOSED_SQL}) THEN 1 ELSE 0 END AS is_exposed
             FROM deliverables d
             JOIN issues i ON i.id = d.source_id
             WHERE d.source_kind = 'issue'
               AND d.removed_from_source = 0
               AND d.file_path IN (${sqlPlaceholders(chunk.length)})
               ${baseStatusSql}`,
          )
          .all(nowMs, ...chunk) as unknown as RawDeliverableJoinedRow[];
        for (const r of rows) {
          if (scopedIssueIdSet && !scopedIssueIdSet.has(r.source_id)) continue;
          if (unlatchedExposedIdSet.has(r.source_id)) r.is_exposed = 1;
          pushDelivRows([r]);
        }
      });
    }
    if (ftsMatches.matchedIssueIds.size > 0) {
      const ftsIssueIds = scopedIssueIdSet
        ? [...ftsMatches.matchedIssueIds].filter((id) => scopedIssueIdSet.has(id))
        : [...ftsMatches.matchedIssueIds];
      if (ftsIssueIds.length > 0) {
        queryDeliverablesByIds(
          ftsIssueIds,
          `CASE WHEN (${ISSUE_EXPOSED_SQL}) THEN 1 ELSE 0 END`,
          '',
          [],
          [nowMs],
        );
      }
    }
  }

  if (rawDelivRows.length > 0) {
    const embedRows = foldRawDeliverableRowsToEmbeds(rawDelivRows);
    if (embedRows.length > 0) {
      const inboxSeqs: number[] = [];
      const needUnexposedUserSayIds = new Set<string>();
      for (const d of embedRows) {
        const m = INBOX_MSG_ID_RE.exec(d.message_id);
        if (m) inboxSeqs.push(Number(m[1]));
        else if (!d.is_exposed || d.has_body_embed !== 1) needUnexposedUserSayIds.add(d.source_id);
      }
      const inboxVisibilityBySeq =
        inboxSeqs.length > 0 ? batchLoadInboxReplyVisibility(db, [...new Set(inboxSeqs)], nowMs) : new Map<number, boolean>();
      const unexposedUserSayIssueIds =
        needUnexposedUserSayIds.size > 0 ? batchLoadIssuesWithUnexposedUserSay(db, [...needUnexposedUserSayIds], nowMs) : new Set<string>();

      for (const d of embedRows) {
        const inboxMatch = INBOX_MSG_ID_RE.exec(d.message_id);
        if (inboxMatch) {
          const visible = inboxVisibilityBySeq.get(Number(inboxMatch[1]));
          if (visible !== undefined ? !visible : !(d.human_exposed_at !== null && d.human_exposed_at > 0 && d.is_exposed)) {
            continue;
          }
        } else {
          const hasUnexposedUserSay = unexposedUserSayIssueIds.has(d.source_id);
          const exposedViaDeliverable = d.human_exposed_at !== null && d.human_exposed_at > 0 && !hasUnexposedUserSay;
          if ((!d.is_exposed && !exposedViaDeliverable) || (hasUnexposedUserSay && d.has_body_embed !== 1)) continue;
        }
        knownArtifactIssueIds.add(d.source_id);
        candidates.push({
          sourceKind: 'deliverable',
          at: d.at,
          num: d.num,
          seq: d.file_n,
          id: d.source_id,
          title: d.title,
          status: d.status,
          filePath: d.file_path,
          fileName: d.file_name,
        });
      }
    }
  }

  const st = artifactsFreshnessByDb.get(db);
  if (st && knownArtifactIssueIds.size > 0) {
    for (const id of knownArtifactIssueIds) {
      if (st.knownArtifactIssueIds.size >= 10_000) break;
      st.knownArtifactIssueIds.add(id);
    }
  }

  candidates.sort(
    (a, b) =>
      b.at - a.at ||
      b.num - a.num ||
      SOURCE_KIND_RANK[a.sourceKind] - SOURCE_KIND_RANK[b.sourceKind] ||
      b.seq - a.seq,
  );

  // Lazily parse text candidates per issue so alias labels (`![[path|Label]]`) are preserved for deliverable rows.
  const textCandidatesByIssue = new Map<string, TextArtifactSourceCandidate[]>();
  const openCandidateIndices: number[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i]!;
    if (!isClosedStatus(c.status)) openCandidateIndices.push(i);
    if (c.sourceKind === 'deliverable') continue;
    let list = textCandidatesByIssue.get(c.id);
    if (!list) textCandidatesByIssue.set(c.id, (list = []));
    list.push(c);
  }

  if (canUseProjectionCache) {
    const proj: ResumableArtifactProjection = {
      items: [],
      seenPaths: new Set<string>(),
      closedSlots: new Map<string, number>(),
      exhausted: false,
      scanIdx: 0,
      scanMode: 'candidate',
      baseCorpus: null,
      candidates,
      openCandidateIndices,
      textCandidatesByIssue,
      aliasByIssuePath: new Map<string, string>(),
      aliasesParsedIssues: new Set<string>(),
      textEmbedsCache: new Map(),
      retiredBodyKeys,
      openReqCountByIssue: new Map<string, number>(),
      normOpts: opts.normOpts,
      kindFilter,
      formatFilter,
      needle,
      needleTokens,
      ftsMatches,
      statusFilter,
      issueId: opts.issueId,
    };
    advanceResumableArtifactProjection(db, proj, offset + limit, nowMs);
    if (projectionCache !== null) {
      storeResumableArtifactProjection(projectionCache, projectionKey, proj);
    }
    return hydrateAndSliceArtifactPage(db, proj, offset, limit, nowMs);
  }

  const aliasByIssuePath = new Map<string, string>();
  const aliasesParsedIssues = new Set<string>();
  const textEmbedsCache = new Map<TextArtifactSourceCandidate, ReturnType<typeof extractFileLinksFromText>>();

  const parseTextCandidateEmbeds = (candidate: TextArtifactSourceCandidate) => {
    let embeds = textEmbedsCache.get(candidate);
    if (embeds) return embeds;
    embeds = extractFileLinksFromText(artifactMarkdown(candidate.text), opts.normOpts).filter((f) => f.kind === 'embed');
    textEmbedsCache.set(candidate, embeds);
    for (const file of embeds) {
      const alias = extractAliasLabel(file.ref, file.name);
      if (alias !== file.name) {
        const key = `${candidate.id}\0${canonicalizeDeliverablePath(file.deliverable?.path || file.path, opts.normOpts)}`;
        if (!aliasByIssuePath.has(key)) aliasByIssuePath.set(key, alias);
      }
    }
    return embeds;
  };

  const ensureIssueAliasesParsed = (issueId: string) => {
    if (aliasesParsedIssues.has(issueId)) return;
    aliasesParsedIssues.add(issueId);
    for (const c of textCandidatesByIssue.get(issueId) ?? []) {
      if (c.text.includes('![[') && c.text.includes('|')) parseTextCandidateEmbeds(c);
    }
  };

  const seenPaths = new Set<string>();
  const items: WireHumanArtifactItem[] = [];
  // The newest matching mention fixes the path's page and position. An older active
  // issue can still replace a closed owner in that slot, even after the page fills.
  const closedSlots = new Map<string, number>();
  const pageSize = 1;

  const maybePushItem = (
    candidate: ArtifactSourceCandidate,
    rawPath: string,
    canonicalPath: string,
    dedupKey: string,
    name: string,
    label: string,
    format: string,
  ) => {
    if (target !== undefined && target !== dedupKey) return;
    const closed = isClosedStatus(candidate.status);
    const slot = closed ? undefined : closedSlots.get(dedupKey);
    if (slot === undefined && (items.length >= pageSize || seenPaths.has(dedupKey))) return;
    if (
      checkSecretRelativePath(rawPath) ||
      checkSecretRelativePath(stripHostPrefixForSecretCheck(rawPath)) ||
      checkSecretRelativePath(canonicalPath) ||
      checkSecretRelativePath(dedupKey)
    ) {
      return;
    }

    const kind = mapFormatToArtifactKind(format, rawPath);
    if (kindFilter && kind !== kindFilter) return;
    if (formatFilter && format.toLowerCase() !== formatFilter) return;
    const item: WireHumanArtifactItem = {
      id: `${candidate.id}:${canonicalPath}`,
      path: canonicalPath,
      rawPath,
      name,
      label,
      kind,
      format,
      issueId: candidate.id,
      issueTitle: candidate.title,
      issueStatus: candidate.status,
      updatedAt: candidate.at,
    };

    if (needle && !matchesArtifactQueryNeedle(item, dedupKey, needle, needleTokens, ftsMatches)) {
      return;
    }

    if (slot !== undefined) {
      items[slot] = item;
      closedSlots.delete(dedupKey);
      return;
    }
    seenPaths.add(dedupKey);
    if (seenPaths.size <= offset) return;
    if (closed && statusFilter === 'all' && opts.issueId === undefined) closedSlots.set(dedupKey, items.length);
    items.push(item);
  };

  for (const candidate of candidates) {
    if (items.length >= pageSize) {
      if (closedSlots.size === 0) break;
      if (isClosedStatus(candidate.status)) continue;
    }
    if (candidate.sourceKind === 'deliverable') {
      const cleanPath = candidate.filePath.split('#')[0]?.trim() ?? '';
      if (!cleanPath || ENTITY_REF_RE.test(cleanPath) || !isDeliverableFilePathCandidate(cleanPath)) continue;
      const canonicalPath = opts.normOpts ? canonicalizeDeliverablePath(cleanPath, opts.normOpts) : cleanPath;
      const dedupKey = canonicalizeDeliverablePath(canonicalPath, opts.normOpts);
      const { format } = inferFileFormat(cleanPath);
      const name = candidate.fileName || basenameCrossPlatform(cleanPath) || cleanPath;
      ensureIssueAliasesParsed(candidate.id);
      const label = aliasByIssuePath.get(`${candidate.id}\0${dedupKey}`) ?? name;
      maybePushItem(candidate, cleanPath, canonicalPath, dedupKey, name, label, format);
      continue;
    }

    for (const file of parseTextCandidateEmbeds(candidate)) {
      const canonicalPath = file.deliverable?.path || file.path;
      const dedupKey = canonicalizeDeliverablePath(canonicalPath, opts.normOpts);
      if (candidate.sourceKind === 'issue' && retiredBodyKeys?.has(`${candidate.id}\0${dedupKey}`)) continue;
      maybePushItem(candidate, file.path, canonicalPath, dedupKey, file.name, extractAliasLabel(file.ref, file.name), file.format);
    }
  }

  if (items.length === 0) {
    if (projectionCache !== null && target !== undefined && offset === 0) {
      storePathProjectionEntry(projectionCache, pathProjectionKey, []);
    }
    return items;
  }
  const activeIssueIds = [...new Set(items.filter((it) => !isClosedStatus(it.issueStatus)).map((it) => it.issueId))];
  if (activeIssueIds.length > 0) {
    const openReqsByIssue = batchLoadOpenOwnerRequests(db, activeIssueIds, nowMs);
    for (const it of items) {
      const count = openReqsByIssue.get(it.issueId)?.length ?? 0;
      if (count > 0) it.openRequestCount = count;
    }
  }
  if (projectionCache !== null && target !== undefined && offset === 0) {
    storePathProjectionEntry(
      projectionCache,
      pathProjectionKey,
      items.map((it) => ({ ...it })),
    );
  }
  return items;
}
