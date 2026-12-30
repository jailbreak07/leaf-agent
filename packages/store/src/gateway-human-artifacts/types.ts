import { ownerInboxSqlPredicate } from '../../../platform/src/index.ts';
import {
  extractFileLinksFromText,
  type DeliverablePathNormOptions,
  type WireHumanArtifactItem,
} from '../deliverable-links.ts';
import { CLOSED_ISSUE_STATUS_SET } from '../issue-status.ts';
import { deliveredInboxSqlPredicate, ownerExposureInboxSqlPredicate } from '../owner-rail-ro.ts';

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

export interface RawHumanArtifactIssueRow {
  id: string;
  num: number;
  title: string;
  body: string;
  status: string;
  updated_at: number;
  meta: string;
}

export interface RawHumanArtifactReplyRow {
  seq: number;
  payload: string;
  created_at: number;
  id: string;
  num: number;
  title: string;
  status: string;
}

export interface TextArtifactSourceCandidate {
  sourceKind: 'issue' | 'close' | 'reply';
  at: number;
  num: number;
  seq: number;
  id: string;
  title: string;
  status: string;
  text: string;
}

export interface DeliverableArtifactSourceCandidate {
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

export type ArtifactSourceCandidate = TextArtifactSourceCandidate | DeliverableArtifactSourceCandidate;

export interface RawDeliverableJoinedRow {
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

export interface FoldedDeliverableEmbed {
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

export interface ArtifactFtsMatchSet {
  /** `(source_id + '\0' + canonicalPath)` keys matched by full-row FTS (title/path/issue_id/body). */
  readonly issuePaths: Set<string>;
  /** Canonicalized `file_path` keys matched specifically in the `body` column of `deliverables_fts_v3`. */
  readonly bodyCanonicalPaths: Set<string>;
  /** Raw `deliverables.file_path` values matched in the `body` column (for direct SQL row loading). */
  readonly bodyRawPaths: Set<string>;
  /** `source_id` values matched by full-row FTS (for loading sibling embed rows). */
  readonly matchedIssueIds: Set<string>;
}

export interface PreExtractedArtifactMention {
  readonly item: WireHumanArtifactItem;
  readonly dedupKey: string;
  readonly issuePathKey: string;
  readonly isClosed: boolean;
  readonly formatLower: string;
  readonly searchHayLower: string;
}

export interface HumanArtifactsBaseCorpus {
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

export interface ResumableArtifactProjection {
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

export interface HumanArtifactsProjectionCache {
  freshnessToken: string;
  minNowMs: number;
  maxValidNowMs: number;
  baseCorpusByNormKey: Map<string, HumanArtifactsBaseCorpus>;
  entries: Map<string, ResumableArtifactProjection>;
  pathEntries: Map<string, WireHumanArtifactItem[]>;
}

export type NormalizedArtifactStatusFilter = 'all' | 'pending' | 'open' | 'closed';

export const SOURCE_KIND_RANK: Record<ArtifactSourceCandidate['sourceKind'], number> = {
  reply: 0,
  close: 1,
  issue: 2,
  deliverable: 3,
};

export const INBOX_MSG_ID_RE = /^inbox:(\d+)$/;
export const ENTITY_REF_RE = /^[INA]\d+$/i;
export const BATCH_CHUNK_SIZE = 500;
export const CLOSED_ISSUE_STATUSES_SQL = `('done', 'cancelled', 'closed', 'not_planned')`;
export const isClosedStatus = (status: string) => CLOSED_ISSUE_STATUS_SET.has(status.trim().toLowerCase());

export const ARTIFACTS_OWNER_INBOX_PREDICATE_SQL =
  "(target_actor_id = 'user' OR LOWER(TRIM(COALESCE(sender_id, ''))) IN ('user', 'owner') OR sender_id LIKE 'im:%')";
export const NON_CC_SQL = `(NOT json_valid(ib.payload) OR COALESCE(json_extract(ib.payload, '$.cc'), 0) != 1)`;
export const DELIVERED_IB_SQL = deliveredInboxSqlPredicate('ib');
export const OWNER_PRED_IB_SQL = ownerInboxSqlPredicate('ib');
export const OWNER_VISIBLE_REPLY_SQL = `(
  ${OWNER_PRED_IB_SQL}
  OR (
    ib.target_actor_id = 'user'
    AND (
      NOT json_valid(ib.payload)
      OR COALESCE(LOWER(TRIM(CAST(json_extract(ib.payload, '$.signal') AS TEXT))), '') != 'quiet'
    )
  )
)`;
export const ISSUE_EXPOSED_SQL = [
  'i.owner_exposed_at IS NOT NULL',
  `LOWER(TRIM(COALESCE(i.created_by, ''))) IN ('user', 'owner')`,
  `COALESCE(i.owner_signal, '') IN ('needs_decision', 'notify')`,
  `(json_valid(i.meta) AND (json_extract(i.meta, '$.decidedBy') IN ('user', 'owner') OR json_extract(i.meta, '$.approval') IS NOT NULL))`,
  `EXISTS (SELECT 1 FROM inbox ib WHERE ${ownerExposureInboxSqlPredicate('ib', 'i.id')})`,
].join('\n           OR ');
export const DELIV_SELECT_COLS =
  `d.rowid AS row_id, d.source_id, d.file_n, d.file_path, d.file_name, d.file_role, d.message_id, d.at, d.human_exposed_at, i.num, i.title, i.status`;

export const markerSql = (col: string) => `(instr(${col}, '![[') > 0 OR instr(${col}, 'deliverables/') > 0)`;
// A new chat row without any file references cannot change the library.
// A referenced issue can still become exposed, or a quiet/scheduled reply
// can affect deliverable visibility even when its text has no marker.
export const ARTIFACT_INBOX_APPEND_SQL = `(${ARTIFACTS_OWNER_INBOX_PREDICATE_SQL} AND (
  ${markerSql('payload')} OR (ref_id IS NOT NULL AND (
    kind = 'issue_say' OR EXISTS (SELECT 1 FROM issues i WHERE i.id = inbox.ref_id AND i.owner_exposed_at IS NULL)
  ))
))`;
export const prefixSenderRange = (rangeSql: string, alias: string) => rangeSql.replaceAll('sender_id', `${alias}.sender_id`);

export function normalizeArtifactStatusFilter(raw?: string): NormalizedArtifactStatusFilter {
  const s = raw?.trim().toLowerCase() ?? '';
  if (s === 'pending' || s === 'pending_reply') return 'pending';
  if (s === 'open' || s === 'closed') return s;
  return 'all';
}
