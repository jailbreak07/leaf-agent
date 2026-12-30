import type { DatabaseSync } from 'node:sqlite';
import { forEachChunk, parseJsonObject, sqlPlaceholders } from '../db.ts';
import { hasArtifactMarker, type DeliverablePathNormOptions } from '../deliverable-links.ts';
import { resolveCanonicalIssueResult } from '../owner-rail-ro.ts';
import {
  extractReplyEmbedText,
  extractSafePathNeedle,
  extractSafeQSqlToken,
  hasMetaArtifactMarker,
  queryDeliverablesFtsMatchesForArtifacts,
} from './extraction-and-fts.ts';
import {
  getArtifactsFreshnessHasCloseEvents,
  noteKnownArtifactIssueIds,
} from './freshness.ts';
import {
  batchLoadInboxReplyVisibility,
  batchLoadIssuesWithUnexposedUserSay,
  foldRawDeliverableRowsToEmbeds,
  latestArtifactClosures,
  loadRetiredBodyDeliverableKeysForIssues,
  queryOpenPendingIssueIds,
  queryUnlatchedExposedIssueIds,
  queryVisibleArtifactReplies,
} from './source-queries.ts';
import {
  BATCH_CHUNK_SIZE,
  CLOSED_ISSUE_STATUSES_SQL,
  DELIVERED_IB_SQL,
  DELIV_SELECT_COLS,
  INBOX_MSG_ID_RE,
  ISSUE_EXPOSED_SQL,
  NON_CC_SQL,
  OWNER_VISIBLE_REPLY_SQL,
  SOURCE_KIND_RANK,
  isClosedStatus,
  markerSql,
  type ArtifactFtsMatchSet,
  type ArtifactSourceCandidate,
  type NormalizedArtifactStatusFilter,
  type RawDeliverableJoinedRow,
  type RawHumanArtifactIssueRow,
  type RawHumanArtifactReplyRow,
  type TextArtifactSourceCandidate,
} from './types.ts';

export interface ScopedArtifactCandidatesResult {
  candidates: ArtifactSourceCandidate[];
  openCandidateIndices: number[];
  textCandidatesByIssue: Map<string, TextArtifactSourceCandidate[]>;
  retiredBodyKeys: Set<string> | null;
  needleTokens: readonly string[];
  ftsMatches: ArtifactFtsMatchSet | null;
}

export function loadScopedArtifactCandidates(
  db: DatabaseSync,
  params: {
    issueId?: string;
    target?: string;
    statusFilter: NormalizedArtifactStatusFilter;
    needle: string;
    rawQuery: string;
    normOpts?: DeliverablePathNormOptions;
    nowMs: number;
    hasProjectionCache: boolean;
  },
): ScopedArtifactCandidatesResult | null {
  const { issueId, target, statusFilter, needle, rawQuery, normOpts, nowMs, hasProjectionCache } = params;

  const closedIssueSql = `LOWER(TRIM(COALESCE(i.status, ''))) IN ${CLOSED_ISSUE_STATUSES_SQL}`;
  let scopedIssueIds: string[] | null = null;
  let excludePendingIssueIds: Set<string> | null = null;
  if (issueId !== undefined) {
    if (statusFilter === 'pending') {
      if (!queryOpenPendingIssueIds(db, nowMs).has(issueId)) return null;
    } else if (statusFilter === 'open') {
      excludePendingIssueIds = queryOpenPendingIssueIds(db, nowMs);
      if (excludePendingIssueIds.has(issueId)) return null;
    }
    scopedIssueIds = [issueId];
  } else if (statusFilter === 'pending') {
    const pendingSet = queryOpenPendingIssueIds(db, nowMs);
    if (pendingSet.size === 0) return null;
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

  const pathNeedle = extractSafePathNeedle(target, normOpts);
  const needleTokens = needle ? needle.split(/\s+/).filter(Boolean) : [];
  const ftsMatches = pathNeedle === null && needle ? queryDeliverablesFtsMatchesForArtifacts(db, rawQuery, normOpts) : null;
  const qSqlToken = pathNeedle === null ? extractSafeQSqlToken(needle, normOpts) : null;
  const hasAnyCloseEvents = hasProjectionCache
    ? getArtifactsFreshnessHasCloseEvents(db)
    : Boolean(db.prepare(`SELECT 1 FROM issue_close_events LIMIT 1`).get());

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
    issueRows.length > 0 ? loadRetiredBodyDeliverableKeysForIssues(db, issueRows.map((r) => r.id), normOpts) : null;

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

  noteKnownArtifactIssueIds(db, knownArtifactIssueIds);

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

  return {
    candidates,
    openCandidateIndices,
    textCandidatesByIssue,
    retiredBodyKeys,
    needleTokens,
    ftsMatches,
  };
}
