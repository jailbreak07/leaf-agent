/**
 * Deterministic 1-hop entity association graph expansion, parent-issue protection,
 * and valid-time `[valid_at, invalid_at)` evaluation (`A4+`) for `SearchReadOnlyQueries`.
 *
 * Strictly read-only, zero external dependencies, gracefully falls back on unmigrated
 * legacy DBs lacking `search_edges` / `search_temporal`, and keeps local P95 well under 25ms.
 */

import type { DatabaseSync } from 'node:sqlite';
import {
  OWNER_MSG_HIGH_DENSE_SIM,
  extractNoteTemporalInterval,
  extractQueryCodeAnchors,
  extractSnippetTerms,
  isInvalidatedAtTimestamp,
  normalizeGraphCodeFilePath,
  ownerInboxSqlPredicate,
  type RrfCandidateList,
} from '../../platform/src/index.ts';
import { getCachedPreparedStatement, sqlPlaceholders } from './db.ts';
import {
  INBOX_BASE_WHERE,
  INBOX_COLS,
  MSG_BASE_WHERE,
  MSG_COLS,
  createDeferredSnippet,
  hydrateDeliverableSearchHits,
  hydrateIssueSearchHits,
  isSystemPinMemoryNoteRow,
  mapInboxSearchHit,
  mapMessageSearchHit,
  type RawInboxSearchRow,
  type RawMessageSearchRow,
  type RoFindHit,
} from './gateway-search-scopes.ts';
import {
  canActorReadSystemPinNoteMeta,
  type ActorVisibilityScope,
} from './queries.ts';
import {
  extractFeedText,
  safeParseJsonOrEmpty,
} from './record-helpers.ts';
import type { ReadOnlyStoreContext } from './watermarks.ts';

export const GRAPH_1HOP_LIST_WEIGHT = 0.82;
export const OWNER_REF_1HOP_LIST_WEIGHT = 0.96;
export const PARENT_PROTECTION_BOOST = 1.2;
export const SUPERSEDED_NOTE_WEIGHT = 0.65;

const MAX_GRAPH_SEEDS = 12;
const MAX_TOP_ISSUE_OWNER_REFS = 10;
const MAX_OWNER_REF_PER_ISSUE = 2;
const MAX_OWNER_REF_TOTAL = 4;
const MAX_OWNER_REF_CANDIDATE_SCAN = 64;
const MAX_CODE_BRIDGE_TARGETS = 16;
const MAX_HUB_DEGREE = 25;
const MAX_GRAPH_NEIGHBORS = 32;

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

export interface ResolvedTemporalState {
  readonly validAt: number;
  readonly invalidAt: number | null;
  readonly invalidatedAtQueryTime: boolean;
}

interface SearchEdgeRow {
  src_kind: string;
  src_id: string;
  dst_kind: string;
  dst_id: string;
  edge_type: string;
  weight: number;
  valid_at: number;
  invalid_at: number | null;
}

interface SearchTemporalRow {
  entity_kind: string;
  entity_id: string;
  valid_at: number;
  invalid_at: number | null;
}

function hitToTemporalKey(hit: RoFindHit): { kind: string; id: string } | null {
  if (hit.kind === 'issue') return { kind: 'issue', id: hit.id };
  if (hit.kind === 'message' && (hit.message_kind === 'note' || hit.message_kind === 'compact')) {
    return { kind: 'note', id: hit.id };
  }
  if (hit.kind === 'deliverable' && hit.file_path) return { kind: 'deliverable', id: hit.file_path };
  if (hit.kind === 'memory') return { kind: 'memory', id: hit.id };
  return null;
}

/**
 * Batch-loads bitemporal `[valid_at, invalid_at)` intervals for candidate hits from
 * `search_temporal` (falling back cleanly to base table metadata on unmigrated RO DBs)
 * and evaluates each hit against `asOfTs` (or `refNowMs` for live queries).
 */
export function loadBitemporalStatesForHits(
  db: DatabaseSync,
  hits: readonly RoFindHit[],
  refNowMs: number,
  asOfTs?: number,
): Map<string, ResolvedTemporalState> {
  const out = new Map<string, ResolvedTemporalState>();
  if (hits.length === 0) return out;

  // Live queries evaluate against current wall-clock time (`Date.now()`) rather than `+Infinity`
  // so future-scheduled `invalid_at` timestamps never prematurely hide currently-valid notes.
  const evalTs = asOfTs !== undefined ? asOfTs : Date.now();
  const idsByKind = new Map<string, Set<string>>();
  for (const hit of hits) {
    const tk = hitToTemporalKey(hit);
    if (!tk) continue;
    let set = idsByKind.get(tk.kind);
    if (!set) {
      set = new Set<string>();
      idsByKind.set(tk.kind, set);
    }
    set.add(tk.id);
  }

  const rawIntervals = new Map<string, { validAt: number; invalidAt: number | null }>();
  let hasTemporalTable = true;
  for (const [kind, idSet] of idsByKind) {
    const ids = [...idSet];
    if (ids.length === 0) continue;
    const ph = sqlPlaceholders(ids.length);
    const stmt = getCachedPreparedStatement(
      db,
      `SELECT entity_kind, entity_id, valid_at, invalid_at
       FROM search_temporal
       WHERE entity_kind = ? AND entity_id IN (${ph})`,
    );
    if (!stmt) {
      hasTemporalTable = false;
      break;
    }
    const rows = stmt.all(kind, ...ids) as unknown as SearchTemporalRow[];
    for (const r of rows) {
      rawIntervals.set(`${r.entity_kind}:${r.entity_id}`, {
        validAt: Number(r.valid_at ?? 0),
        invalidAt: r.invalid_at !== null && r.invalid_at !== undefined ? Number(r.invalid_at) : null,
      });
    }
  }

  // Fallback for notes/issues without search_temporal rows (e.g. unmigrated RO DB)
  const missingNoteIds: string[] = [];
  const missingIssueIds: string[] = [];
  for (const hit of hits) {
    const tk = hitToTemporalKey(hit);
    if (!tk) continue;
    if (rawIntervals.has(`${tk.kind}:${tk.id}`)) continue;
    if (tk.kind === 'note') missingNoteIds.push(tk.id);
    else if (tk.kind === 'issue' && (asOfTs !== undefined || !hasTemporalTable)) missingIssueIds.push(tk.id);
  }

  if (missingNoteIds.length > 0) {
    const uniq = [...new Set(missingNoteIds)];
    const ph = sqlPlaceholders(uniq.length);
    const stmt = getCachedPreparedStatement(
      db,
      `SELECT id, created_at, meta FROM messages_meta WHERE id IN (${ph})`,
    );
    if (stmt) {
      const rows = stmt.all(...uniq) as Array<{ id: string; created_at: number; meta: string }>;
      for (const r of rows) {
        const metaObj = safeParseJsonOrEmpty(r.meta) as Record<string, unknown>;
        const interval = extractNoteTemporalInterval(Number(r.created_at ?? 0), metaObj);
        rawIntervals.set(`note:${r.id}`, {
          validAt: interval.validAt,
          invalidAt: interval.invalidAt,
        });
      }
    }
  }

  if (missingIssueIds.length > 0) {
    const uniq = [...new Set(missingIssueIds)];
    const ph = sqlPlaceholders(uniq.length);
    const stmt = getCachedPreparedStatement(
      db,
      `SELECT id, status, created_at, updated_at FROM issues WHERE id IN (${ph})`,
    );
    if (stmt) {
      const rows = stmt.all(...uniq) as Array<{
        id: string;
        status: string;
        created_at: number;
        updated_at: number;
      }>;
      for (const r of rows) {
        const createdAt = Number(r.created_at ?? 0);
        const updatedAt = Number(r.updated_at ?? createdAt);
        rawIntervals.set(`issue:${r.id}`, {
          validAt: createdAt,
          invalidAt: r.status === 'cancelled' ? updatedAt : null,
        });
      }
    }
  }

  // LKG rollback/roll-forward safety: if a note is currently actively pinned in L0
  // (`systemPin = true`), never let a stale `invalid_at` left behind by an older binary's
  // `note.pin` hide the pinned note from live search.
  const activelyPinnedNoteIds = new Set<string>();
  if (asOfTs === undefined) {
    const invalidatedNoteIds: string[] = [];
    for (const hit of hits) {
      if (hit.kind === 'message' && hit.message_kind === 'note') {
        const interval = rawIntervals.get(`note:${hit.id}`);
        if (interval && interval.invalidAt !== null) {
          invalidatedNoteIds.push(hit.id);
        }
      }
    }
    if (invalidatedNoteIds.length > 0) {
      const uniq = [...new Set(invalidatedNoteIds)];
      const ph = sqlPlaceholders(uniq.length);
      const pinStmt = getCachedPreparedStatement(
        db,
        `SELECT id FROM messages_meta
         WHERE id IN (${ph})
           AND kind = 'note'
           AND json_valid(meta) = 1
           AND json_extract(meta, '$.systemPin') = 1`,
      );
      if (pinStmt) {
        const rows = pinStmt.all(...uniq) as Array<{ id: string }>;
        for (const r of rows) activelyPinnedNoteIds.add(r.id);
      }
    }
  }

  for (const hit of hits) {
    const hitKey = `${hit.kind}:${hit.id}`;
    const tk = hitToTemporalKey(hit);
    const interval = tk ? rawIntervals.get(`${tk.kind}:${tk.id}`) : undefined;
    if (interval) {
      // Defensive self-heal:
      // 1. If a note is currently actively pinned in L0 during a live query, ignore stale `invalid_at`.
      // 2. If an issue is cancelled in the authoritative `issues` table while a stale
      //    `search_temporal` row still has `invalid_at = null`, synthesize the invalidation
      //    timestamp from `updated_at` so cancelled issues are never left unpenalized.
      let effectiveInvalidAt = interval.invalidAt;
      if (
        asOfTs === undefined &&
        hit.kind === 'message' &&
        hit.message_kind === 'note' &&
        activelyPinnedNoteIds.has(hit.id)
      ) {
        effectiveInvalidAt = null;
      } else if (hit.kind === 'issue' && hit.status === 'cancelled' && interval.invalidAt === null) {
        effectiveInvalidAt = hit.updated_at || hit.at || interval.validAt;
      }
      const effectiveInterval =
        effectiveInvalidAt === interval.invalidAt
          ? interval
          : { validAt: interval.validAt, invalidAt: effectiveInvalidAt };
      out.set(hitKey, {
        validAt: effectiveInterval.validAt,
        invalidAt: effectiveInterval.invalidAt,
        invalidatedAtQueryTime: isInvalidatedAtTimestamp(effectiveInterval, evalTs),
      });
    } else {
      const fallbackTs = hit.at || hit.updated_at || 0;
      const fallbackInvalid =
        hit.kind === 'issue' && hit.status === 'cancelled' ? fallbackTs : null;
      out.set(hitKey, {
        validAt: fallbackTs,
        invalidAt: fallbackInvalid,
        invalidatedAtQueryTime:
          fallbackInvalid !== null && fallbackInvalid <= evalTs,
      });
    }
  }

  return out;
}

/**
 * Filters candidate lists to exclude entities whose `valid_at > asOfTs` BEFORE graph expansion,
 * preventing future entities from acting as graph seeds and leaking 1-hop neighbors into `--as-of`.
 */
export function filterCandidateListsForAsOf(
  db: DatabaseSync,
  lists: readonly RrfCandidateList<RoFindHit>[],
  asOfTs: number,
): RrfCandidateList<RoFindHit>[] {
  const allHits: RoFindHit[] = [];
  for (const list of lists) {
    for (const item of list.items) allHits.push(item);
  }
  if (allHits.length === 0) return [...lists];
  const states = loadBitemporalStatesForHits(db, allHits, asOfTs, asOfTs);
  const filtered: RrfCandidateList<RoFindHit>[] = [];
  for (const list of lists) {
    const kept = list.items.filter((item) => {
      const st = states.get(`${item.kind}:${item.id}`);
      return !st || st.validAt <= asOfTs;
    });
    if (kept.length > 0) {
      filtered.push({ ...list, items: kept });
    }
  }
  return filtered;
}

export interface GraphExpansionOutput {
  readonly list: RrfCandidateList<RoFindHit> | null;
  readonly ownerRefList: RrfCandidateList<RoFindHit> | null;
  readonly parentProtectionKeys: ReadonlySet<string>;
  readonly protectedOwnerMsgKeys: ReadonlySet<string>;
  readonly childToParentMap: ReadonlyMap<string, string>;
}

function edgeWeightForTraversal(edgeType: string, direction: 'fwd' | 'rev'): number {
  switch (edgeType) {
    case 'child_of':
      // Child -> Parent gets strong parent-protection weight; Parent -> Child gets standard 1-hop weight
      return direction === 'fwd' ? 1.45 : 0.85;
    case 'blocked_by':
      return 1.1;
    case 'deliverable_of':
      return direction === 'fwd' ? 1.15 : 1.0;
    case 'supersedes':
      return 1.15;
    case 'mentions_note':
      return 0.95;
    case 'mentions_issue':
      return 0.9;
    case 'mentions_commit':
      return 1.05;
    default:
      return 0.7;
  }
}

/**
 * Deterministic `A4+` 1-hop local entity graph expansion + parent-issue protection.
 *
 * Uses top-ranked lexical/doc seeds plus query code-file/symbol anchors to traverse
 * `search_edges` (1-hop forward/reverse + bounded code_file/symbol bridge), strictly honoring:
 * - active `scopes` (`issues`, `messages` [notes], `deliverables`, `memories`)
 * - actor visibility (`canReadWorkspaceKnowledge`, `canActorReadMemoryScope`)
 * - valid-time point-in-time `asOfTs` (excludes future seeds, edges, and entities)
 * - graceful structural fallback on unmigrated legacy RO DBs without `search_edges`.
 */
export function expandDeterministicSearchGraph(
  ctx: ReadOnlyStoreContext,
  trimmedQuery: string,
  baseLists: readonly RrfCandidateList<RoFindHit>[],
  scopes: ReadonlySet<string>,
  candidateLimit: number,
  snippetSources: Map<string, string>,
  opts: {
    canReadWorkspaceKnowledge: boolean;
    actorScope: ActorVisibilityScope | null;
    isScoped: boolean;
    asOfTs?: number;
    includeInvalidated?: boolean;
    denseScores?: ReadonlyMap<string, number>;
    lexicalHitKeys?: ReadonlySet<string>;
  },
): GraphExpansionOutput {
  const empty: GraphExpansionOutput = {
    list: null,
    ownerRefList: null,
    parentProtectionKeys: new Set(),
    protectedOwnerMsgKeys: new Set(),
    childToParentMap: new Map(),
  };
  if (!opts.canReadWorkspaceKnowledge) return empty;

  const allowIssues = scopes.has('issues');
  const allowNotes = scopes.has('messages');
  const allowDeliverables = scopes.has('deliverables');
  const allowMemories = scopes.has('memories');
  const allowInbox = scopes.has('inbox');
  if (!allowIssues && !allowNotes && !allowDeliverables && !allowMemories && !allowInbox) return empty;

  // 1. Collect top seed entities from base ranked lists + code file paths from `docs` (rg) hits
  interface SeedEntity {
    kind: 'issue' | 'note' | 'deliverable' | 'memory' | 'inbox';
    id: string;
    seedStrength: number;
  }
  const seedMap = new Map<string, SeedEntity>();
  const docCodeFiles = new Set<string>();
  // When strong (non-OR) lexical/doc/dense hits exist, exclude weak Pass-3 `:or`
  // lists from graph seeding so incidental OR matches never drag in unrelated 1-hop hubs.
  const hasNonOrBaseHits = baseLists.some((l) => !l.source.endsWith(':or') && l.items.length > 0);

  for (const list of baseLists) {
    if (hasNonOrBaseHits && list.source.endsWith(':or')) continue;
    const listWeight = list.weight ?? 1.0;
    const cap = Math.min(list.items.length, 10);
    for (let i = 0; i < cap; i += 1) {
      const hit = list.items[i]!;
      const strength = listWeight / (1 + i * 0.35);
      if (hit.kind === 'docs' && hit.file_path) {
        const norm = normalizeGraphCodeFilePath(hit.file_path);
        if (norm) {
          docCodeFiles.add(norm);
          const slash = norm.lastIndexOf('/');
          if (slash > 0) docCodeFiles.add(norm.slice(slash + 1));
        }
        continue;
      }
      let sKind: SeedEntity['kind'] | null = null;
      let sId = '';
      if (hit.kind === 'issue') {
        sKind = 'issue';
        sId = hit.id;
      } else if (
        hit.kind === 'message' &&
        (hit.message_kind === 'note' || hit.message_kind === 'compact')
      ) {
        sKind = 'note';
        sId = hit.id;
      } else if (hit.kind === 'deliverable' && hit.file_path) {
        sKind = 'deliverable';
        sId = hit.file_path;
      } else if (hit.kind === 'memory') {
        sKind = 'memory';
        sId = hit.id;
      } else if (hit.kind === 'inbox') {
        sKind = 'inbox';
        sId = hit.id;
      }
      if (!sKind || !sId) continue;
      const key = `${sKind}:${sId}`;
      const existing = seedMap.get(key);
      if (!existing || strength > existing.seedStrength) {
        seedMap.set(key, { kind: sKind, id: sId, seedStrength: strength });
      }
    }
  }

  const seeds = [...seedMap.values()]
    .sort((a, b) => b.seedStrength - a.seedStrength)
    .slice(0, MAX_GRAPH_SEEDS);

  const queryAnchors = extractQueryCodeAnchors(trimmedQuery);
  const directCodeFiles = new Set<string>(queryAnchors.codeFiles);
  const directSymbols = new Set<string>(queryAnchors.symbols);
  const directCommits = new Set<string>(queryAnchors.commits);

  if (
    seeds.length === 0 &&
    directCodeFiles.size === 0 &&
    docCodeFiles.size === 0 &&
    directSymbols.size === 0 &&
    directCommits.size === 0
  ) {
    return empty;
  }

  const db = ctx.db;
  const asOfTs = opts.asOfTs;
  const parentProtectionKeys = new Set<string>();
  const protectedOwnerMsgKeys = new Set<string>();
  const childToParentMap = new Map<string, string>();
  const neighborScores = new Map<
    string,
    { kind: 'issue' | 'note' | 'deliverable' | 'memory' | 'inbox'; id: string; score: number }
  >();

  // Direct deliverable -> parent issue protection from base hits (even if search_edges is absent)
  for (const list of baseLists) {
    for (const hit of list.items) {
      if (hit.kind === 'deliverable' && hit.source_kind === 'issue' && hit.source_id) {
        const parentKey = `issue:${hit.source_id}`;
        parentProtectionKeys.add(parentKey);
        childToParentMap.set(`deliverable:${hit.id}`, parentKey);
        if (hit.file_path) childToParentMap.set(`deliverable:${hit.file_path}`, parentKey);
      }
    }
  }

  const addNeighbor = (
    kind: string,
    id: string,
    scoreDelta: number,
  ) => {
    if (!id || scoreDelta <= 0) return;
    if (kind === 'issue' && !allowIssues) return;
    if (kind === 'note' && !allowNotes && !allowMemories) return;
    if (kind === 'deliverable' && !allowDeliverables) return;
    if (kind === 'memory' && !allowMemories) return;
    if (kind === 'inbox' && !allowInbox) return;
    if (
      kind !== 'issue' &&
      kind !== 'note' &&
      kind !== 'deliverable' &&
      kind !== 'memory' &&
      kind !== 'inbox'
    ) {
      return;
    }

    const key = `${kind}:${id}`;
    const prev = neighborScores.get(key);
    if (prev) {
      prev.score += scoreDelta;
    } else {
      neighborScores.set(key, { kind, id, score: scoreDelta });
    }
  };

  const liveNowMs = Date.now();
  const edgeIsActive = (validAt: number, invalidAt: number | null): boolean => {
    if (asOfTs === undefined) {
      if (opts.includeInvalidated) return true;
      return invalidAt === null || invalidAt > liveNowMs;
    }
    if (validAt > asOfTs) return false;
    if (invalidAt !== null && asOfTs >= invalidAt) return false;
    return true;
  };

  // Probe whether `search_edges` table exists
  const probeEdges = getCachedPreparedStatement(
    db,
    `SELECT 1 FROM search_edges LIMIT 1`,
  );

  // Track per-target contributing seed entities (`dst_id -> Map<seedKey, seedStrength>`) so
  // `runBridgeLookup` enforces strict self-exclusion and never bridges a seed back onto itself.
  const seedSharedFileSources = new Map<string, Map<string, number>>();
  const seedSharedSymbolSources = new Map<string, Map<string, number>>();
  const seedSharedCommitSources = new Map<string, Map<string, number>>();
  const recordBridgeSource = (
    targetMap: Map<string, Map<string, number>>,
    dstId: string,
    seedKey: string,
    seedStr: number,
  ) => {
    let sources = targetMap.get(dstId);
    if (!sources) {
      sources = new Map<string, number>();
      targetMap.set(dstId, sources);
    }
    const prev = sources.get(seedKey) ?? 0;
    if (seedStr > prev) sources.set(seedKey, seedStr);
  };

  if (probeEdges) {
    // 2a. Forward & reverse 1-hop entity edges grouped by seed kind
    const seedsByKind = new Map<string, SeedEntity[]>();
    for (const s of seeds) {
      let arr = seedsByKind.get(s.kind);
      if (!arr) {
        arr = [];
        seedsByKind.set(s.kind, arr);
      }
      arr.push(s);
    }

    for (const [sKind, group] of seedsByKind) {
      const ids = group.map((g) => g.id);
      const strengthById = new Map(group.map((g) => [g.id, g.seedStrength]));
      const ph = sqlPlaceholders(ids.length);

      // Forward edges: seed -> neighbor / code_file / symbol
      const fwdStmt = getCachedPreparedStatement(
        db,
        `SELECT src_kind, src_id, dst_kind, dst_id, edge_type, weight, valid_at, invalid_at
         FROM search_edges
         WHERE src_kind = ? AND src_id IN (${ph})
         LIMIT 256`,
      );
      if (fwdStmt) {
        const rows = fwdStmt.all(sKind, ...ids) as unknown as SearchEdgeRow[];
        const fwdFanout = new Map<string, number>();
        for (const e of rows) {
          const fk = `${e.src_id}:${e.edge_type}`;
          fwdFanout.set(fk, (fwdFanout.get(fk) ?? 0) + 1);
        }
        for (const e of rows) {
          if (e.edge_type !== 'child_of' && (fwdFanout.get(`${e.src_id}:${e.edge_type}`) ?? 0) > MAX_HUB_DEGREE) {
            continue;
          }
          if (!edgeIsActive(Number(e.valid_at ?? 0), e.invalid_at !== null ? Number(e.invalid_at) : null)) {
            continue;
          }
          const seedStr = strengthById.get(e.src_id) ?? 0.5;
          if (e.dst_kind === 'code_file') {
            recordBridgeSource(seedSharedFileSources, e.dst_id, `${e.src_kind}:${e.src_id}`, seedStr);
            continue;
          }
          if (e.dst_kind === 'symbol') {
            recordBridgeSource(seedSharedSymbolSources, e.dst_id, `${e.src_kind}:${e.src_id}`, seedStr);
            continue;
          }
          if (e.dst_kind === 'commit') {
            recordBridgeSource(seedSharedCommitSources, e.dst_id, `${e.src_kind}:${e.src_id}`, seedStr);
            continue;
          }
          if (e.dst_kind === e.src_kind && e.dst_id === e.src_id) {
            continue;
          }
          const edgeInvalidAt = e.invalid_at !== null ? Number(e.invalid_at) : null;
          if (
            (e.edge_type === 'child_of' || e.edge_type === 'deliverable_of') &&
            e.dst_kind === 'issue' &&
            (edgeInvalidAt === null || (asOfTs !== undefined && asOfTs < edgeInvalidAt))
          ) {
            const parentKey = `issue:${e.dst_id}`;
            parentProtectionKeys.add(parentKey);
            childToParentMap.set(`${e.src_kind}:${e.src_id}`, parentKey);
          }
          const w = Number(e.weight || 1.0) * edgeWeightForTraversal(e.edge_type, 'fwd');
          addNeighbor(e.dst_kind, e.dst_id, seedStr * w);
        }
      }

      // Reverse edges: neighbor -> seed
      const revStmt = getCachedPreparedStatement(
        db,
        `SELECT src_kind, src_id, dst_kind, dst_id, edge_type, weight, valid_at, invalid_at
         FROM search_edges
         WHERE dst_kind = ? AND dst_id IN (${ph})
         LIMIT 256`,
      );
      if (revStmt) {
        const rows = revStmt.all(sKind, ...ids) as unknown as SearchEdgeRow[];
        const revFanout = new Map<string, number>();
        for (const e of rows) {
          const rk = `${e.dst_id}:${e.edge_type}`;
          revFanout.set(rk, (revFanout.get(rk) ?? 0) + 1);
        }
        for (const e of rows) {
          if ((revFanout.get(`${e.dst_id}:${e.edge_type}`) ?? 0) > MAX_HUB_DEGREE) {
            continue;
          }
          if (!edgeIsActive(Number(e.valid_at ?? 0), e.invalid_at !== null ? Number(e.invalid_at) : null)) {
            continue;
          }
          if (e.src_kind === e.dst_kind && e.src_id === e.dst_id) {
            continue;
          }
          // Never pull arbitrary inbox chatter via blind reverse `issue <- inbox` edges;
          // issue-referenced Owner messages are handled with strict query-term filtering in Section 2c.
          if (e.src_kind === 'inbox') {
            continue;
          }
          const seedStr = strengthById.get(e.dst_id) ?? 0.5;
          const w = Number(e.weight || 1.0) * edgeWeightForTraversal(e.edge_type, 'rev');
          addNeighbor(e.src_kind, e.src_id, seedStr * w);
        }
      }
    }

    // 2b. Code-file, exported-symbol, & commit-SHA bridge lookup (direct query/doc anchors + shared seed anchors)
    const runBridgeLookup = (
      dstKind: 'code_file' | 'symbol' | 'commit',
      directSet: ReadonlySet<string>,
      seedSourcesMap: ReadonlyMap<string, ReadonlyMap<string, number>>,
      docAnchors?: ReadonlySet<string>,
    ) => {
      const targetWeights = new Map<string, number>();
      for (const id of directSet) {
        targetWeights.set(id, 1.3);
      }
      if (docAnchors) {
        for (const id of docAnchors) {
          const prev = targetWeights.get(id) ?? 0;
          targetWeights.set(id, Math.max(prev, 0.95 * 0.65));
        }
      }
      for (const [id, sources] of seedSourcesMap) {
        let maxStr = 0;
        for (const str of sources.values()) {
          if (str > maxStr) maxStr = str;
        }
        const prev = targetWeights.get(id) ?? 0;
        targetWeights.set(id, Math.max(prev, maxStr * 0.65));
      }
      const targets = [...targetWeights.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_CODE_BRIDGE_TARGETS)
        .map(([id]) => id);
      if (targets.length === 0) return;

      const ph = sqlPlaceholders(targets.length);
      const stmt = getCachedPreparedStatement(
        db,
        `SELECT src_kind, src_id, dst_kind, dst_id, edge_type, weight, valid_at, invalid_at
         FROM search_edges
         WHERE dst_kind = ? AND dst_id IN (${ph})
         LIMIT 256`,
      );
      if (!stmt) return;
      const rows = stmt.all(dstKind, ...targets) as unknown as SearchEdgeRow[];
      const degreeByTarget = new Map<string, number>();
      for (const r of rows) {
        degreeByTarget.set(r.dst_id, (degreeByTarget.get(r.dst_id) ?? 0) + 1);
      }
      for (const r of rows) {
        // Filter out overly generic hubs unless directly named in the query
        const deg = degreeByTarget.get(r.dst_id) ?? 0;
        if (deg > MAX_HUB_DEGREE && !directSet.has(r.dst_id)) continue;
        if (!edgeIsActive(Number(r.valid_at ?? 0), r.invalid_at !== null ? Number(r.invalid_at) : null)) {
          continue;
        }
        const srcKey = `${r.src_kind}:${r.src_id}`;
        let anchorW = 0;
        if (directSet.has(r.dst_id)) {
          anchorW = 1.3;
        }
        if (docAnchors?.has(r.dst_id)) {
          let isOwnDocFile = false;
          if (r.src_kind === 'deliverable') {
            const normDeliv = normalizeGraphCodeFilePath(r.src_id);
            if (normDeliv) {
              const slash = normDeliv.lastIndexOf('/');
              const baseDeliv = slash > 0 ? normDeliv.slice(slash + 1) : normDeliv;
              if (normDeliv === r.dst_id || baseDeliv === r.dst_id) {
                isOwnDocFile = true;
              }
            }
          }
          if (!isOwnDocFile) {
            anchorW = Math.max(anchorW, 0.95 * 0.65);
          }
        }
        const contributors = seedSourcesMap.get(r.dst_id);
        if (contributors) {
          for (const [seedKey, seedStr] of contributors) {
            // Self-exclusion: never let a seed loop back onto itself through its own code_file/symbol edge
            if (seedKey === srcKey) continue;
            const w = seedStr * 0.65;
            if (w > anchorW) anchorW = w;
          }
        }
        if (anchorW <= 0) continue;

        const idfFactor = 1 / Math.sqrt(Math.max(1, deg));
        addNeighbor(r.src_kind, r.src_id, anchorW * Number(r.weight || 0.85) * idfFactor);
      }
    };

    runBridgeLookup('code_file', directCodeFiles, seedSharedFileSources, docCodeFiles);
    runBridgeLookup('symbol', directSymbols, seedSharedSymbolSources);
    runBridgeLookup('commit', directCommits, seedSharedCommitSources);
  } else {
    // Graceful fallback on legacy unmigrated RO DB: structural parent_id + issue_deps + deliverables
    const issueSeeds = seeds.filter((s) => s.kind === 'issue');
    if (issueSeeds.length > 0) {
      const ids = issueSeeds.map((s) => s.id);
      const strengthById = new Map(issueSeeds.map((s) => [s.id, s.seedStrength]));
      const ph = sqlPlaceholders(ids.length);

      const stmtParents = getCachedPreparedStatement(
        db,
        `SELECT id, parent_id FROM issues WHERE id IN (${ph}) AND parent_id IS NOT NULL`,
      );
      if (stmtParents) {
        const rows = stmtParents.all(...ids) as Array<{ id: string; parent_id: string }>;
        for (const r of rows) {
          if (!r.parent_id || r.parent_id === r.id) continue;
          parentProtectionKeys.add(`issue:${r.parent_id}`);
          addNeighbor('issue', r.parent_id, (strengthById.get(r.id) ?? 0.5) * 1.45);
        }
      }

      const stmtDeps = getCachedPreparedStatement(
        db,
        `SELECT issue_id, blocked_by_id, created_at FROM issue_deps
         WHERE issue_id IN (${ph}) OR blocked_by_id IN (${ph})`,
      );
      if (stmtDeps) {
        const rows = stmtDeps.all(...ids, ...ids) as Array<{
          issue_id: string;
          blocked_by_id: string;
          created_at: number;
        }>;
        for (const r of rows) {
          if (asOfTs !== undefined && Number(r.created_at ?? 0) > asOfTs) continue;
          if (r.issue_id === r.blocked_by_id) continue;
          if (strengthById.has(r.issue_id)) {
            addNeighbor('issue', r.blocked_by_id, strengthById.get(r.issue_id)! * 1.1);
          }
          if (strengthById.has(r.blocked_by_id)) {
            addNeighbor('issue', r.issue_id, strengthById.get(r.blocked_by_id)! * 1.1);
          }
        }
      }

      if (allowDeliverables) {
        const includeRemoved = Boolean(opts.includeInvalidated || asOfTs !== undefined);
        const stmtDelivs =
          (!includeRemoved
            ? getCachedPreparedStatement(
                db,
                `SELECT source_id, file_path, at FROM deliverables
                 WHERE source_kind = 'issue' AND source_id IN (${ph}) AND removed_from_source = 0
                 LIMIT 64`,
              )
            : null) ??
          getCachedPreparedStatement(
            db,
            `SELECT source_id, file_path, at FROM deliverables
             WHERE source_kind = 'issue' AND source_id IN (${ph})
             LIMIT 64`,
          );
        if (stmtDelivs) {
          const rows = stmtDelivs.all(...ids) as Array<{ source_id: string; file_path: string; at: number }>;
          for (const r of rows) {
            if (asOfTs !== undefined && Number(r.at ?? 0) > asOfTs) continue;
            addNeighbor('deliverable', r.file_path, (strengthById.get(r.source_id) ?? 0.5) * 1.0);
          }
        }
      }
    }
  }

  // 2c. 1-hop `ref_id` Owner verbatim message pull-up for Top-10 hit issues
  // Requires genuine query relevance (lexical/query-term match OR dense similarity >= 0.72),
  // uses the SSOT `ownerInboxSqlPredicate()` (Console + IM Owner senders), and strictly caps
  // pull-ups to <= 2 per hit issue and <= 4 total so off-topic thread chatter can never flood search.
  const rootId = ctx.getRootActorId();
  const deferSnippet = createDeferredSnippet(snippetSources);
  const visibleIds =
    opts.isScoped &&
    opts.actorScope &&
    !opts.actorScope.unrestricted &&
    opts.actorScope.visibleActorIds !== null
      ? [...opts.actorScope.visibleActorIds]
      : null;

  let ownerRefList: RrfCandidateList<RoFindHit> | null = null;
  if (allowInbox) {
    const topIssueIds: string[] = [];
    const seenTopIssues = new Set<string>();
    for (const s of seeds) {
      if (s.kind !== 'issue' || seenTopIssues.has(s.id)) continue;
      seenTopIssues.add(s.id);
      topIssueIds.push(s.id);
      if (topIssueIds.length >= MAX_TOP_ISSUE_OWNER_REFS) break;
    }
    if (topIssueIds.length > 0 && (visibleIds === null || visibleIds.length > 0)) {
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
      if (ownerStmt) {
        const params = visibleIds
          ? [...topIssueIds, ...visibleIds, ...visibleIds]
          : topIssueIds;
        const rows = ownerStmt.all(...params) as unknown as RawInboxSearchRow[];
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
          const hasLexicalHit = Boolean(opts.lexicalHitKeys?.has(hitKey));
          const hasHighDense = (opts.denseScores?.get(hitKey) ?? 0) >= OWNER_MSG_HIGH_DENSE_SIM;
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
        if (ownerItems.length > 0) {
          ownerRefList = {
            source: 'owner_ref_1hop',
            weight: OWNER_REF_1HOP_LIST_WEIGHT,
            items: ownerItems,
          };
        }
      }
    }
  }

  const emptyGraphResult = (): GraphExpansionOutput => ({
    list: null,
    ownerRefList,
    parentProtectionKeys,
    protectedOwnerMsgKeys,
    childToParentMap,
  });

  if (neighborScores.size === 0) {
    return emptyGraphResult();
  }

  // Filter high-degree hub neighbors (> MAX_HUB_DEGREE total edges in search_edges,
  // e.g. summary notes & mega-epic issues) and apply inverse-degree damping (`1 / sqrt(deg)`)
  // to non-parent 1-hop neighbors so hubs cannot flood `graph_1hop` and crowd out exact hits.
  if (probeEdges && neighborScores.size > 0) {
    const neighborIdsByKind = new Map<string, string[]>();
    for (const n of neighborScores.values()) {
      const hitKey = n.kind === 'note' ? `message:${n.id}` : `${n.kind}:${n.id}`;
      if (parentProtectionKeys.has(hitKey)) continue;
      let arr = neighborIdsByKind.get(n.kind);
      if (!arr) {
        arr = [];
        neighborIdsByKind.set(n.kind, arr);
      }
      arr.push(n.id);
    }

    const totalDegreeByKey = new Map<string, number>();
    for (const [nKind, ids] of neighborIdsByKind) {
      if (ids.length === 0) continue;
      const ph = sqlPlaceholders(ids.length);
      for (const dir of ['src', 'dst'] as const) {
        const stmt = getCachedPreparedStatement(
          db,
          `SELECT ${dir}_id AS entity_id, COUNT(*) AS deg
           FROM search_edges
           WHERE ${dir}_kind = ? AND ${dir}_id IN (${ph})
           GROUP BY ${dir}_id`,
        );
        if (!stmt) continue;
        const rows = stmt.all(nKind, ...ids) as Array<{ entity_id: string; deg: number }>;
        for (const r of rows) {
          const k = `${nKind}:${r.entity_id}`;
          totalDegreeByKey.set(k, (totalDegreeByKey.get(k) ?? 0) + Number(r.deg ?? 0));
        }
      }
    }

    for (const [key, entry] of neighborScores) {
      const hitKey = entry.kind === 'note' ? `message:${entry.id}` : key;
      if (parentProtectionKeys.has(hitKey)) continue;
      const totalDeg = totalDegreeByKey.get(key) ?? 0;
      if (totalDeg > MAX_HUB_DEGREE) {
        neighborScores.delete(key);
      } else if (totalDeg > 1) {
        entry.score = entry.score / Math.sqrt(totalDeg);
      }
    }
  }

  if (neighborScores.size === 0) {
    return emptyGraphResult();
  }

  // 3. Sort top neighbors with a fixed page-invariant cap (`MAX_GRAPH_NEIGHBORS`) so
  //    RRF scores and cursor pagination (`offset = 0, 20, 40, ...`) remain 100% stable.
  const rankedNeighbors = [...neighborScores.values()]
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, MAX_GRAPH_NEIGHBORS);

  const needIssueIds: string[] = [];
  const needNoteIds: string[] = [];
  const needDelivPaths: string[] = [];
  const needInboxSeqs: number[] = [];
  for (const n of rankedNeighbors) {
    if (n.kind === 'issue') needIssueIds.push(n.id);
    else if (n.kind === 'note') needNoteIds.push(n.id);
    else if (n.kind === 'deliverable') needDelivPaths.push(n.id);
    else if (n.kind === 'inbox') {
      const m = /^inbox:(\d+)$/.exec(n.id);
      if (m) needInboxSeqs.push(Number.parseInt(m[1]!, 10));
    }
  }

  const visibleIdsForHydration = visibleIds;

  const hydratedByKey = new Map<string, RoFindHit>();

  hydrateIssueSearchHits(db, needIssueIds, rootId, deferSnippet, hydratedByKey, asOfTs);

  if (needNoteIds.length > 0) {
    const stmt = getCachedPreparedStatement(
      db,
      `SELECT ${MSG_COLS} FROM messages_meta WHERE id IN (${sqlPlaceholders(needNoteIds.length)}) AND kind IN ('note', 'compact') AND ${MSG_BASE_WHERE}`,
    );
    if (stmt) {
      const rows = stmt.all(...needNoteIds) as unknown as RawMessageSearchRow[];
      for (const m of rows) {
        if (asOfTs !== undefined && Number(m.created_at ?? 0) > asOfTs) continue;
        if (
          !allowNotes &&
          allowMemories &&
          !isSystemPinMemoryNoteRow(m, { asOfTs, includeInvalidated: opts.includeInvalidated }, liveNowMs)
        ) {
          continue;
        }
        if (opts.isScoped && opts.actorScope) {
          if (m.kind === 'compact') {
            if (visibleIdsForHydration !== null && !visibleIdsForHydration.includes(m.actor_id)) {
              continue;
            }
          } else if (!canActorReadSystemPinNoteMeta(m, opts.actorScope)) {
            continue;
          }
        }
        hydratedByKey.set(`note:${m.id}`, mapMessageSearchHit(m, rootId, deferSnippet));
      }
    }
  }

  hydrateDeliverableSearchHits(db, needDelivPaths, rootId, deferSnippet, hydratedByKey, {
    asOfTs,
    includeInvalidated: opts.includeInvalidated,
  });

  if (needInboxSeqs.length > 0 && (visibleIdsForHydration === null || visibleIdsForHydration.length > 0)) {
    const ph = sqlPlaceholders(needInboxSeqs.length);
    const visPh = visibleIdsForHydration ? sqlPlaceholders(visibleIdsForHydration.length) : '';
    const sql = visibleIdsForHydration
      ? `SELECT ${INBOX_COLS} FROM inbox WHERE seq IN (${ph}) AND ${INBOX_BASE_WHERE} AND (target_actor_id IN (${visPh}) OR sender_id IN (${visPh}))`
      : `SELECT ${INBOX_COLS} FROM inbox WHERE seq IN (${ph}) AND ${INBOX_BASE_WHERE}`;
    const stmt = getCachedPreparedStatement(db, sql);
    if (stmt) {
      const params = visibleIdsForHydration
        ? [...needInboxSeqs, ...visibleIdsForHydration, ...visibleIdsForHydration]
        : needInboxSeqs;
      const rows = stmt.all(...params) as unknown as RawInboxSearchRow[];
      for (const ib of rows) {
        if (asOfTs !== undefined && Number(ib.created_at ?? 0) > asOfTs) continue;
        hydratedByKey.set(`inbox:inbox:${ib.seq}`, mapInboxSearchHit(ib, rootId, deferSnippet));
      }
    }
  }

  const graphItems: RoFindHit[] = [];
  for (const n of rankedNeighbors) {
    const hit = hydratedByKey.get(`${n.kind}:${n.id}`);
    if (hit) graphItems.push(hit);
  }

  return {
    list:
      graphItems.length > 0
        ? { source: 'graph_1hop', weight: GRAPH_1HOP_LIST_WEIGHT, items: graphItems }
        : null,
    ownerRefList,
    parentProtectionKeys,
    protectedOwnerMsgKeys,
    childToParentMap,
  };
}
