import type { DatabaseSync } from 'node:sqlite';
import {
  OWNER_MSG_HIGH_DENSE_SIM,
  extractSnippetTerms,
  ownerInboxSqlPredicate,
  type RrfCandidateList,
} from '../../../platform/src/index.ts';
import { getCachedPreparedStatement, sqlPlaceholders } from '../db.ts';
import { mapInboxSearchHit } from '../gateway-search/hit-mappers.ts';
import { INBOX_BASE_WHERE, INBOX_COLS } from '../gateway-search/sql-and-statements.ts';
import type { DeferSnippetFn, RawInboxSearchRow, RoFindHit } from '../gateway-search/types.ts';
import { extractFeedText, safeParseJsonOrEmpty } from '../record-helpers.ts';
import { OWNER_REF_1HOP_LIST_WEIGHT, type SeedEntity } from './types.ts';

const MAX_TOP_ISSUE_OWNER_REFS = 10;
const MAX_OWNER_REF_PER_ISSUE = 2;
const MAX_OWNER_REF_TOTAL = 4;
const MAX_OWNER_REF_CANDIDATE_SCAN = 64;

const OWNER_REF_NOISE_TERMS: ReadonlySet<string> = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'have',
  'been',
  'were',
  'what',
  'when',
  'where',
  'which',
  'about',
  'into',
  'over',
  'after',
  'before',
  'query',
  'issue',
  'note',
  'data',
  'info',
  'item',
  'list',
  'type',
  'name',
  'code',
  'file',
  'text',
  'time',
  'date',
  'user',
  'mode',
  'path',
  'test',
  '的',
  '了',
  '吗',
  '呢',
  '吧',
  '啊',
  '是',
  '在',
  '有',
  '和',
  '与',
  '或',
  '就',
  '都',
  '也',
  '很',
  '这',
  '那',
  '我',
  '你',
]);

const CJK_TERM_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

interface OwnerMatchTerm {
  readonly text: string;
  readonly isCjk: boolean;
  readonly regex: RegExp | null;
}

function escapeOwnerTermRegex(term: string): string {
  return term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractOwnerMatchTerms(trimmedQuery: string): OwnerMatchTerm[] {
  const rawTerms = extractSnippetTerms(trimmedQuery, 16);
  const terms: OwnerMatchTerm[] = [];
  const seen = new Set<string>();
  const add = (t: string) => {
    const low = t.trim().toLowerCase();
    if (!low || seen.has(low) || OWNER_REF_NOISE_TERMS.has(low)) return;
    const isCjk = CJK_TERM_RE.test(low);
    const charLen = [...low].length;
    // Require >= 2 chars for CJK tokens and >= 3 chars for ASCII/non-CJK tokens
    // so short stop/filler words like "go" never pull off-topic Owner chatter.
    if (isCjk ? charLen < 2 : charLen < 3) return;
    seen.add(low);
    terms.push({
      text: low,
      isCjk,
      regex: isCjk ? null : new RegExp(`(?<![a-z0-9])${escapeOwnerTermRegex(low)}(?![a-z0-9])`),
    });
  };

  for (const term of rawTerms) {
    add(term);
    // Split camelCase / snake_case / kebab-case identifiers (e.g. `ZebraQuery` -> `zebra`)
    // keeping only distinctive parts (>= 4 chars, non-noise) so partial colloquial references match
    // without allowing generic noise words to trigger off-topic chatter pull-ups.
    const splitParts = term
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .split(/[\s_./:-]+/);
    if (splitParts.length >= 2) {
      for (const part of splitParts) {
        if (part.length >= 4) add(part);
      }
    }
  }
  return terms;
}

function matchesOwnerQueryTerms(text: string, terms: readonly OwnerMatchTerm[]): boolean {
  if (!text || terms.length === 0) return false;
  const hay = text.toLowerCase();
  for (const term of terms) {
    if (term.isCjk) {
      if (hay.includes(term.text)) return true;
    } else if (term.regex && term.regex.test(hay)) {
      return true;
    }
  }
  return false;
}

/**
 * 1-hop `ref_id` Owner verbatim message pull-up for Top-10 hit issues.
 * Requires genuine query relevance (lexical/query-term match OR dense similarity >= 0.72),
 * uses the SSOT `ownerInboxSqlPredicate()` (Console + IM Owner senders), and strictly caps
 * pull-ups to <= 2 per hit issue and <= 4 total so off-topic thread chatter can never flood search.
 */
export function pullUpOwnerRefMessages(params: {
  db: DatabaseSync;
  trimmedQuery: string;
  seeds: readonly SeedEntity[];
  rootId: string;
  deferSnippet: DeferSnippetFn;
  visibleIds: readonly string[] | null;
  asOfTs?: number;
  denseScores?: ReadonlyMap<string, number>;
  lexicalHitKeys?: ReadonlySet<string>;
  childToParentMap: Map<string, string>;
  protectedOwnerMsgKeys: Set<string>;
}): RrfCandidateList<RoFindHit> | null {
  const {
    db,
    trimmedQuery,
    seeds,
    rootId,
    deferSnippet,
    visibleIds,
    asOfTs,
    denseScores,
    lexicalHitKeys,
    childToParentMap,
    protectedOwnerMsgKeys,
  } = params;

  const topIssueIds: string[] = [];
  const seenTopIssues = new Set<string>();
  for (const s of seeds) {
    if (s.kind !== 'issue' || seenTopIssues.has(s.id)) continue;
    seenTopIssues.add(s.id);
    topIssueIds.push(s.id);
    if (topIssueIds.length >= MAX_TOP_ISSUE_OWNER_REFS) break;
  }
  if (topIssueIds.length === 0 || (visibleIds !== null && visibleIds.length === 0)) {
    return null;
  }

  const refPh = sqlPlaceholders(topIssueIds.length);
  const visPh = visibleIds ? sqlPlaceholders(visibleIds.length) : '';
  const ownerPred = ownerInboxSqlPredicate();
  const visFilter = visibleIds
    ? `\n             AND (target_actor_id IN (${visPh}) OR sender_id IN (${visPh}))`
    : '';
  const sql = `SELECT ${INBOX_COLS} FROM inbox
       WHERE ref_id IN (${refPh})
         AND ${ownerPred}
         AND ${INBOX_BASE_WHERE}${visFilter}
       ORDER BY created_at DESC
       LIMIT ${MAX_OWNER_REF_CANDIDATE_SCAN}`;
  const ownerStmt = getCachedPreparedStatement(db, sql);
  if (!ownerStmt) return null;

  const bindParams = visibleIds
    ? [...topIssueIds, ...visibleIds, ...visibleIds]
    : topIssueIds;
  const rows = ownerStmt.all(...bindParams) as unknown as RawInboxSearchRow[];
  const ownerMatchTerms = extractOwnerMatchTerms(trimmedQuery);
  const ownerItems: RoFindHit[] = [];
  const perIssueCounts = new Map<string, number>();

  for (const ib of rows) {
    if (ownerItems.length >= MAX_OWNER_REF_TOTAL) break;
    if (asOfTs !== undefined && Number(ib.created_at ?? 0) > asOfTs) continue;
    const refId = ib.ref_id ?? '';
    if (refId && (perIssueCounts.get(refId) ?? 0) >= MAX_OWNER_REF_PER_ISSUE) continue;

    const text = extractFeedText(safeParseJsonOrEmpty(ib.payload)) || '';
    const id = `inbox:${ib.seq}`;
    const hitKey = `inbox:${id}`;
    const hasLexicalHit = Boolean(lexicalHitKeys?.has(hitKey));
    const hasHighDense = (denseScores?.get(hitKey) ?? 0) >= OWNER_MSG_HIGH_DENSE_SIM;
    const hasQueryTermMatch = matchesOwnerQueryTerms(text, ownerMatchTerms);
    if (!hasLexicalHit && !hasHighDense && !hasQueryTermMatch) {
      continue;
    }

    const hit = mapInboxSearchHit(ib, rootId, deferSnippet, text);
    ownerItems.push(hit);
    if (refId) {
      perIssueCounts.set(refId, (perIssueCounts.get(refId) ?? 0) + 1);
      childToParentMap.set(hitKey, `issue:${refId}`);
    }
    protectedOwnerMsgKeys.add(hitKey);
  }

  if (ownerItems.length === 0) return null;
  return {
    source: 'owner_ref_1hop',
    weight: OWNER_REF_1HOP_LIST_WEIGHT,
    items: ownerItems,
  };
}
