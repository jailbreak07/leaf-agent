import type { DatabaseSync } from 'node:sqlite';
import { forEachChunk, parseJsonObject, sqlPlaceholders } from '../db.ts';
import {
  canonicalizeDeliverablePath,
  hasArtifactMarker,
  type DeliverablePathNormOptions,
} from '../deliverable-links.ts';
import { HANDLED_ISSUE_WHERE } from '../inbox-hot-paths.ts';
import { OWNER_AUTHORED_SENDER_RANGES } from '../owner-inbox.ts';
import {
  OWNER_EXPOSURE_EXCLUDED_INBOX_KINDS_SQL,
  deliveredInboxSqlPredicate,
  resolveCanonicalIssueResult,
} from '../owner-rail-ro.ts';
import {
  extractReplyEmbedText,
  finalizeBaseCorpusMentions,
  hasMetaArtifactMarker,
} from './extraction-and-fts.ts';
import {
  getArtifactsFreshnessHasCloseEvents,
  noteKnownArtifactIssueIds,
} from './freshness.ts';
import {
  BATCH_CHUNK_SIZE,
  CLOSED_ISSUE_STATUSES_SQL,
  DELIVERED_IB_SQL,
  DELIV_SELECT_COLS,
  INBOX_MSG_ID_RE,
  NON_CC_SQL,
  OWNER_PRED_IB_SQL,
  OWNER_VISIBLE_REPLY_SQL,
  SOURCE_KIND_RANK,
  isClosedStatus,
  markerSql,
  prefixSenderRange,
  type ArtifactSourceCandidate,
  type FoldedDeliverableEmbed,
  type HumanArtifactsBaseCorpus,
  type PreExtractedArtifactMention,
  type RawDeliverableJoinedRow,
  type RawHumanArtifactIssueRow,
  type RawHumanArtifactReplyRow,
  type TextArtifactSourceCandidate,
} from './types.ts';

export function loadRetiredBodyDeliverableKeysForIssues(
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

export function foldRawDeliverableRowsToEmbeds(rows: readonly RawDeliverableJoinedRow[]): FoldedDeliverableEmbed[] {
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

export function batchLoadIssuesWithUnexposedUserSay(db: DatabaseSync, issueIds: readonly string[], nowMs: number): Set<string> {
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

export function queryOpenPendingIssueIds(db: DatabaseSync, nowMs: number): Set<string> {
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

export function queryUnlatchedExposedIssueIds(db: DatabaseSync, nowMs: number): Set<string> {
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

export function queryVisibleArtifactReplies(db: DatabaseSync, nowMs: number, pushdown = '', params: string[] = [], status = '') {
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
export function latestArtifactClosures(db: DatabaseSync, issues: RawHumanArtifactIssueRow[], hasCloseEvents: boolean) {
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

export function batchLoadInboxReplyVisibility(db: DatabaseSync, seqs: readonly number[], nowMs: number): Map<number, boolean> {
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

// Bound the first page by two descending index walks. Any omitted
// closed issue can only contribute a newer mention through a close or
// reply. Replies are loaded independently. Keep all open issues: an old
// open mention can replace a newer closed one in the same slot.
export function recentArtifactIssues(db: DatabaseSync, limit: number) {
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
export function completeArtifactCorpus(db: DatabaseSync, nowMs: number, corpus: HumanArtifactsBaseCorpus): void {
  Object.assign(corpus, loadArtifactSources(db, nowMs, corpus.normOpts, undefined, corpus));
}

export function loadArtifactSources(
  db: DatabaseSync,
  nowMs: number,
  normOpts: DeliverablePathNormOptions | undefined,
  recent?: HumanArtifactsBaseCorpus['recent'],
  prefix?: HumanArtifactsBaseCorpus,
): HumanArtifactsBaseCorpus {
  const unlatchedExposedIdSet = prefix ? new Set<string>() : queryUnlatchedExposedIssueIds(db, nowMs);
  const replyRows = prefix ? [] : queryVisibleArtifactReplies(db, nowMs);
  const hasAnyCloseEvents = getArtifactsFreshnessHasCloseEvents(db);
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

  noteKnownArtifactIssueIds(db, knownArtifactIssueIds);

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
