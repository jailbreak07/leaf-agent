import {
  MAX_SEARCH_TOKENS,
  buildLexicalFtsQueryPlan,
  extractExplicitEntityIds,
  normalizeSearchQuery,
  type DetectedEntityId,
  type LexicalFtsQueryPlan,
  type RrfCandidateList,
} from '../../../platform/src/index.ts';
import { getCachedPreparedStatement, prepareInboxQuery, sqlPlaceholders } from '../db.ts';
import {
  INBOX_FTS_MAX_CHARS,
  INBOX_FTS_TAIL_WHERE,
  inboxFtsSourceText,
} from '../inbox-search.ts';
import {
  canActorReadSystemPinNoteMeta,
  resolveActorVisibilityScope,
  type ActorVisibilityScope,
} from '../queries.ts';
import type { RawIssueProjectionRow } from '../record-helpers.ts';
import { FEED_INBOX_WHERE, type ReadOnlyStoreContext } from '../watermarks.ts';
import {
  collectDirectEntityIdHits,
  createFixedRowMatchers,
  createMessageFixedCjkSupplement,
  resolveSelfTurnExclusionKeys,
} from './fixed-and-entity-lookup.ts';
import {
  createDeferredSnippet,
  isSystemPinMemoryNoteRow,
  mapDeliverableSearchHit,
  mapInboxSearchHit,
  mapIssueSearchHit,
  mapMessageSearchHit,
} from './hit-mappers.ts';
import {
  LONG_QUERY_SCAN_CAP_CHARS,
  combineRowFilters,
  extractTailSegmentsForLongQuery,
  querySearchEntity,
} from './query-helpers.ts';
import {
  DELIV_COLS,
  INBOX_ALIASED,
  INBOX_BASE_WHERE,
  INBOX_COLS,
  ISSUE_ALIASED,
  ISSUE_COLS,
  MSG_ALIASED,
  MSG_BASE_WHERE,
  MSG_COLS,
  SCOPE_WEIGHTS,
  buildBoundedFtsSql,
  buildWindowedInboxFtsSql,
  consoleFeedInboxSearchFilterSql,
  inboxBaseWhereSql,
  wrapMessagesFtsMatchQuery,
  wrapNotesFtsMatchQuery,
  wrapSystemPinNoteFtsMatchQuery,
} from './sql-and-statements.ts';
import type {
  DbScopeSearchOutput,
  PreparedSearchStatements,
  RawDeliverableSearchRow,
  RawInboxSearchRow,
  RawMessageSearchRow,
  RoFindHit,
  SearchQueryOptions,
} from './types.ts';

const EXACT_PASS_WEIGHT_FACTOR = 1.0;
const BROADENED_PASS_WEIGHT_FACTOR = 0.65;
const OR_PASS_WEIGHT_FACTOR = 0.35;
const ENTITY_ID_DIRECT_WEIGHT = 3.0;

export function queryDbSearchScopes(
  ctx: ReadOnlyStoreContext,
  stmts: PreparedSearchStatements,
  trimmed: string,
  scopes: ReadonlySet<string>,
  candidateLimit: number,
  opts: SearchQueryOptions,
  preResolvedActorScope?: ActorVisibilityScope | null,
  rawFixedQuery?: string,
  deferFixedDeliverableDiskCheck = false,
): DbScopeSearchOutput {
  const fixedMode = Boolean(opts.fixed);
  const effectiveRawQuery = fixedMode ? (rawFixedQuery ?? trimmed).trim() : trimmed;
  const normalized = normalizeSearchQuery(effectiveRawQuery);
  const tailSegments = !fixedMode ? extractTailSegmentsForLongQuery(effectiveRawQuery) : null;
  const fullEntityIds: readonly DetectedEntityId[] = tailSegments
    ? (() => {
        const seen = new Set<string>();
        const out: DetectedEntityId[] = [];
        const addFrom = (text: string) => {
          for (const ent of extractExplicitEntityIds(text)) {
            const key = `${ent.kind}:${ent.id}`;
            if (!seen.has(key)) {
              seen.add(key);
              out.push(ent);
            }
          }
        };
        if (effectiveRawQuery.length > LONG_QUERY_SCAN_CAP_CHARS * 2) {
          addFrom(effectiveRawQuery.slice(0, LONG_QUERY_SCAN_CAP_CHARS));
          addFrom(effectiveRawQuery.slice(-LONG_QUERY_SCAN_CAP_CHARS));
        } else {
          addFrom(effectiveRawQuery);
        }
        return out;
      })()
    : [];
  const singlePlan = tailSegments ? null : buildLexicalFtsQueryPlan(effectiveRawQuery, { fixed: fixedMode });
  const effectiveEntityIds = tailSegments ? fullEntityIds : singlePlan!.entityIds;
  const effectiveQuery = tailSegments ? tailSegments.map((s) => s.text).join('\n') : normalized;
  const snippetQuery = tailSegments ? tailSegments[0]!.text : trimmed;

  const {
    fixedNeedleLower,
    fixedNeedleCaseInvariant,
    matchesFixedText,
    matchesFixedIssueRow,
    matchesFixedInboxRow,
    matchesFixedMessageRow,
    matchesFixedDeliverableRow,
    prepareDeliverableBatch,
    deferredFixedDeliverablePending,
  } = createFixedRowMatchers(ctx.db, fixedMode, effectiveRawQuery, opts, deferFixedDeliverableDiskCheck);

  const buildQueryCtx = (rawSeg: string, segPlan: LexicalFtsQueryPlan) => {
    const segNormalized = normalizeSearchQuery(rawSeg);
    const dedupedTokens: string[] = [];
    const seenTokens = new Set<string>();
    for (const tok of segNormalized.split(/\s+/)) {
      if (!tok || seenTokens.has(tok)) continue;
      seenTokens.add(tok);
      dedupedTokens.push(tok);
      if (dedupedTokens.length >= MAX_SEARCH_TOKENS) break;
    }
    return {
      plan: segPlan,
      trimmed: segNormalized,
      tokens: dedupedTokens,
      candidateLimit,
      fixed: fixedMode,
    };
  };
  const rootId = ctx.getRootActorId();
  const actorScope =
    preResolvedActorScope !== undefined
      ? preResolvedActorScope
      : opts.actorId !== undefined
        ? resolveActorVisibilityScope(ctx.db, opts.actorId)
        : null;
  if (actorScope?.denied) {
    return {
      lists: [],
      anyScopeTruncated: false,
      snippetSources: new Map(),
      entityIds: effectiveEntityIds,
      actorScope,
      isScoped: true,
      canReadWorkspaceKnowledge: false,
      effectiveQuery,
      snippetQuery,
    };
  }
  const isScoped = Boolean(actorScope && !actorScope.unrestricted);
  // All registered workspace actors have consistent read-only visibility across
  // workspace issues, deliverables, notes (including active systemPin decisions), memories,
  // messages, and inbox history; blank/unknown `actorId` values still fail closed
  // (`actorExists === false`, `visibleActorIds` empty).
  const canReadWorkspaceKnowledge = !isScoped || actorScope!.actorExists;
  const visibleIds =
    isScoped && actorScope!.visibleActorIds !== null ? [...actorScope!.visibleActorIds] : null;
  const ph = visibleIds && visibleIds.length > 0 ? sqlPlaceholders(visibleIds.length) : '';
  const inboxWhere = opts.consoleFeed ? FEED_INBOX_WHERE : INBOX_BASE_WHERE;
  const scopedInboxWhere = visibleIds
    ? `${inboxWhere} AND (target_actor_id IN (${ph}) OR sender_id IN (${ph}))`
    : inboxWhere;
  const canReadNoteRow = (m: { actor_id: string; kind: string; meta: string }): boolean =>
    !isScoped || canActorReadSystemPinNoteMeta(m, actorScope);
  const selfTurnKeys = resolveSelfTurnExclusionKeys(ctx.db, opts.actorId, opts.excludeSelfTurnId);
  const keepMessage = (row: RawMessageSearchRow) => !selfTurnKeys.has(`message:${row.id}`);
  const keepInbox = (row: RawInboxSearchRow) => !selfTurnKeys.has(`inbox:inbox:${row.seq}`);
  const nowMs = Date.now();
  const lists: RrfCandidateList<RoFindHit>[] = [];
  const snippetSources = new Map<string, string>();
  let anyScopeTruncated = false;

  const deferSnippet = createDeferredSnippet(snippetSources, true);

  const mapIssueRow = (r: RawIssueProjectionRow): RoFindHit =>
    mapIssueSearchHit(r, rootId, deferSnippet);

  const mapInboxRow = (ib: RawInboxSearchRow): RoFindHit =>
    mapInboxSearchHit(ib, rootId, deferSnippet);

  const mapMessageRow = (m: RawMessageSearchRow): RoFindHit =>
    mapMessageSearchHit(m, rootId, deferSnippet);

  const pushScope = <T>(
    source: keyof typeof SCOPE_WEIGHTS,
    res: { primary: T[]; broadened: T[]; fallback: T[]; truncated: boolean },
    mapRow: (row: T) => RoFindHit,
    weightScale = 1.0,
    sourcePrefix = '',
  ) => {
    if (res.truncated) anyScopeTruncated = true;
    const weight = SCOPE_WEIGHTS[source] * weightScale;
    const baseSource = sourcePrefix ? `${sourcePrefix}${source}` : source;
    if (res.primary.length > 0) {
      lists.push({ source: baseSource, weight: weight * EXACT_PASS_WEIGHT_FACTOR, items: res.primary.map(mapRow) });
    }
    if (res.broadened.length > 0) {
      lists.push({
        source: `${baseSource}:broadened`,
        weight: weight * BROADENED_PASS_WEIGHT_FACTOR,
        items: res.broadened.map(mapRow),
      });
    }
    if (res.fallback.length > 0) {
      lists.push({
        source: `${baseSource}:or`,
        weight: weight * OR_PASS_WEIGHT_FACTOR,
        items: res.fallback.map(mapRow),
      });
    }
  };

  if (effectiveEntityIds.length > 0) {
    const directHits = collectDirectEntityIdHits({
      db: ctx.db,
      entityIds: effectiveEntityIds,
      scopes,
      isScoped,
      canReadWorkspaceKnowledge,
      visibleIds,
      ph,
      scopedInboxWhere,
      opts,
      nowMs,
      canReadNoteRow,
      keepMessage,
      keepInbox,
      mapIssueRow,
      mapMessageRow,
      mapInboxRow,
    });
    if (directHits.length > 0) {
      lists.push({ source: 'entity_id', weight: ENTITY_ID_DIRECT_WEIGHT, items: directHits });
    }
  }

  const executeScopesForPass = (
    qCtx: ReturnType<typeof buildQueryCtx>,
    weightScale: number,
    sourcePrefix: string,
  ) => {
    const makeMessageFixedCjkSupplement = (
      whereSql: string,
      extraParams: readonly (string | number)[] = [],
    ) =>
      createMessageFixedCjkSupplement(
        ctx.db,
        qCtx.trimmed,
        effectiveRawQuery,
        matchesFixedText,
        whereSql,
        extraParams,
      );
    let searchTitlePrefix: (() => void) | undefined;
    if (scopes.has('issues') && canReadWorkspaceKnowledge) {
      // Match loadBitemporalStatesForHits before FTS or LIKE applies LIMIT.
      // Older databases and issues without a temporal row use creation time.
      let issueFts = stmts.stmtSearchIssuesFtsV2;
      let validAtWhere: string | undefined;
      if (opts.asOfTs !== undefined) {
        const temporal = getCachedPreparedStatement(ctx.db, 'SELECT valid_at FROM search_temporal LIMIT 0');
        validAtWhere = temporal
          ? `COALESCE((SELECT valid_at FROM search_temporal WHERE entity_kind = 'issue' AND entity_id = i.id), i.created_at) <= ?`
          : 'i.created_at <= ?';
        if (issueFts) {
          issueFts = getCachedPreparedStatement(
            ctx.db,
            buildBoundedFtsSql({
              ftsTable: 'issues_fts_v2',
              bm25Weights: '10.0, 5.0, 1.0',
              projectedCols: ISSUE_ALIASED,
              candidateJoinSql: 'JOIN issues i_candidate ON i_candidate.rowid = issues_fts_v2.rowid',
              candidateWhereSql: validAtWhere!.replaceAll('i.', 'i_candidate.'),
              resultJoinSql: 'JOIN issues i ON i.rowid = f.__search_rowid',
            }),
          );
        }
      }
      const queryIssues = (query: typeof qCtx) => querySearchEntity<RawIssueProjectionRow>(ctx.db, query, {
        ftsV2: issueFts,
        extraWhereSql: validAtWhere,
        extraParams: opts.asOfTs === undefined ? [] : [opts.asOfTs],
        like: stmts.stmtSearchIssuesLike,
        table: 'issues i',
        selectCols: ISSUE_COLS,
        likeCols: ['id', 'title', 'body'],
        includeCloseSummaries: fixedMode && Boolean(
          getCachedPreparedStatement(ctx.db, 'SELECT issue_id, summary FROM issue_close_events LIMIT 0'),
        ),
        orderCol: 'updated_at',
        getRowKey: (r) => r.id,
        ...(matchesFixedIssueRow ? { rowFilter: matchesFixedIssueRow } : {}),
      });
      pushScope('issues', queryIssues(qCtx), mapIssueRow, weightScale, sourcePrefix);

      // Only an unquoted word may implicitly expand to a title prefix. Defer
      // this until every DB scope has had a chance to find the actual word.
      const { plan, trimmed: segTrimmed } = qCtx;
      if (
        lists.length === 0 && issueFts && !fixedMode && !opts.word && !tailSegments &&
        !plan.entityIds.length && /^[\p{L}\p{N}]+$/u.test(segTrimmed) &&
        plan.exactQuery === `"${segTrimmed.toLowerCase()}"`
      ) {
        searchTitlePrefix = () => {
          const prefixPlan = {
            ...plan,
            exactQuery: `title : ${plan.exactQuery}*`,
            broadenedQuery: null,
            zeroHitBroadenedQuery: null,
            orQuery: null,
          };
          const res = queryIssues({ ...qCtx, plan: prefixPlan });
          pushScope('issues', { ...res, primary: [], broadened: res.primary }, mapIssueRow);
        };
      }
    }

    if (scopes.has('inbox') && (visibleIds === null || visibleIds.length > 0)) {
      const inboxParams = visibleIds ? [...visibleIds, ...visibleIds] : [];
      const hasStrictFilter = Boolean(opts.consoleFeed || visibleIds);
      const buildInboxFilter = (alias: string) => {
        const base = opts.consoleFeed
          ? consoleFeedInboxSearchFilterSql(alias)
          : inboxBaseWhereSql(alias);
        return visibleIds
          ? `${base} AND (${alias}.target_actor_id IN (${ph}) OR ${alias}.sender_id IN (${ph}))`
          : base;
      };
      const windowedStmt = !hasStrictFilter
        ? stmts.stmtSearchInboxFtsV2Windowed
        : stmts.stmtSearchInboxFtsV2Windowed
          ? getCachedPreparedStatement(ctx.db, buildWindowedInboxFtsSql(buildInboxFilter('ib')))
          : null;
      const getFallbackInboxFtsStmt = () => {
        if (!hasStrictFilter) return stmts.stmtSearchInboxFtsV2;
        if (!stmts.stmtSearchInboxFtsV2) return null;
        return getCachedPreparedStatement(
          ctx.db,
          buildBoundedFtsSql({
            ftsTable: 'inbox_fts_v2',
            bm25Weights: '1.0, 1.0, 6.0, 1.0, 2.0',
            projectedCols: INBOX_ALIASED,
            candidateJoinSql: 'JOIN inbox ib_candidate ON ib_candidate.seq = inbox_fts_v2.rowid',
            candidateWhereSql: buildInboxFilter('ib_candidate'),
            resultJoinSql: 'JOIN inbox ib ON ib.seq = f.__search_rowid',
          }),
        );
      };
      const inboxFtsRunner = windowedStmt
        ? (match: string, sqlLimit: number): RawInboxSearchRow[] => {
            const matched: RawInboxSearchRow[] = [];
            const initialWindow = Math.min(
              Math.max(sqlLimit * (hasStrictFilter ? 4 : 2), hasStrictFilter ? 256 : 128),
              Math.max(sqlLimit * 2, 2048),
            );
            const windowSizes = [
              initialWindow,
              Math.min(Math.max(initialWindow * 4, 1024), 4096),
            ];
            let offset = 0;
            for (const windowSize of windowSizes) {
              const page = windowedStmt.all(match, windowSize, offset, ...inboxParams) as unknown as Array<
                RawInboxSearchRow & { seq: number | null }
              >;
              for (const row of page) {
                if (row.seq !== null && row.seq !== undefined) {
                  matched.push(row);
                  if (matched.length >= sqlLimit) return matched;
                }
              }
              if (page.length < windowSize) return matched;
              offset += windowSize;
            }
            // High rejection rate across the top FTS windows: fall back to a single filtered
            // candidate scan so exact top-K recall is preserved even for skewed scopes.
            const fallbackStmt = getFallbackInboxFtsStmt();
            if (!fallbackStmt) return matched;
            return fallbackStmt.all(match, ...inboxParams, sqlLimit) as unknown as RawInboxSearchRow[];
          }
        : undefined;
      const res = querySearchEntity<RawInboxSearchRow>(ctx.db, qCtx, {
        ftsV2: null,
        ftsRunner: inboxFtsRunner,
        like: visibleIds || opts.consoleFeed ? null : stmts.stmtSearchInboxLike,
        table: 'inbox',
        selectCols: INBOX_COLS,
        likeCols: ['payload', 'ref_id', 'sender_id'],
        fixedCols: ['target_actor_id', 'kind'],
        fixedCjkSupplement: {
          query: (limit) => prepareInboxQuery(ctx.db,
            `SELECT ${INBOX_COLS} FROM inbox INDEXED BY idx_inbox_fts_tail
             WHERE ${INBOX_FTS_TAIL_WHERE} AND instr(payload, ?) > 0 AND ${scopedInboxWhere}
             ORDER BY created_at DESC, seq DESC LIMIT ?`,
          ).iterate(qCtx.trimmed, ...inboxParams, limit) as unknown as Iterable<RawInboxSearchRow>,
          matches: (ib) => {
            const text = inboxFtsSourceText(ib.kind, ib.payload);
            // Include phrases that straddle the cut as well as those entirely past it.
            return text.length > INBOX_FTS_MAX_CHARS &&
              matchesFixedText(text, Math.max(0, INBOX_FTS_MAX_CHARS + 1 - effectiveRawQuery.length));
          },
        },
        jsonColumn: 'payload',
        orderCol: 'created_at',
        extraWhereSql: scopedInboxWhere,
        getRowKey: (ib) => String(ib.seq),
        extraParams: inboxParams,
        rowFilter: combineRowFilters(matchesFixedInboxRow, selfTurnKeys.size ? keepInbox : undefined),
      });
      pushScope('inbox', res, mapInboxRow, weightScale, sourcePrefix);
    }

    if (scopes.has('memories') && canReadWorkspaceKnowledge) {
      // Query `messages_meta` systemPin memory notes (active by default; unpinned/historical
      // notes included according to `unpinnedAt`, `--include-invalidated`, and `--as-of` semantics).
      const includeHistoricalPins = Boolean(opts.includeInvalidated || opts.asOfTs !== undefined);
      const buildPinFilter = (col: string) =>
        includeHistoricalPins
          ? `json_valid(${col}) = 1 AND (json_extract(${col}, '$.systemPin') = 1 OR (json_extract(${col}, '$.systemPin') = 0 AND json_extract(${col}, '$.unpinnedAt') IS NOT NULL))`
          : `json_valid(${col}) = 1 AND json_extract(${col}, '$.systemPin') = 1 AND json_extract(${col}, '$.unpinnedAt') IS NULL`;
      const pinSqlFilter = buildPinFilter('meta');
      const pinAliasedFilter = buildPinFilter('m.meta');
      const pinFtsV2 = stmts.stmtSearchNotesFtsV2
        ? getCachedPreparedStatement(
            ctx.db,
            buildBoundedFtsSql({
              ftsTable: 'messages_meta_fts_v2',
              bm25Weights: '15.0, 0.0, 1.0, 2.0',
              projectedCols: MSG_ALIASED,
              candidateJoinSql: 'JOIN messages_meta m_candidate ON m_candidate.rowid = messages_meta_fts_v2.rowid',
              candidateWhereSql: `m_candidate.role != 'tool' AND m_candidate.kind NOT IN ('tool', 'tool_result', 'tool_call', 'tool_output', 'command', 'note-files') AND m_candidate.kind = 'note' AND ${pinAliasedFilter.replaceAll('m.', 'm_candidate.')}`,
              resultJoinSql: 'JOIN messages_meta m ON m.rowid = f.__search_rowid',
            }),
          )
        : null;
      const pinLike = getCachedPreparedStatement(
        ctx.db,
        `SELECT ${MSG_COLS} FROM messages_meta WHERE ${MSG_BASE_WHERE} AND kind = 'note' AND ${pinSqlFilter} AND (id LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR actor_id LIKE ? ESCAPE '\\' OR meta LIKE ? ESCAPE '\\') ORDER BY created_at DESC LIMIT ?`,
      );
      if (pinFtsV2 || pinLike) {
        const pinRowFilter = combineRowFilters(
          (m: RawMessageSearchRow) =>
            isSystemPinMemoryNoteRow(m, opts, nowMs) &&
            canReadNoteRow(m),
          matchesFixedMessageRow,
        );
        const pinExtraWhere = `${MSG_BASE_WHERE} AND kind = 'note' AND ${pinSqlFilter}`;
        const pinNotesRes = querySearchEntity<RawMessageSearchRow>(ctx.db, qCtx, {
          ftsV2: pinFtsV2,
          ftsMatchWrap: wrapSystemPinNoteFtsMatchQuery,
          like: pinLike,
          table: 'messages_meta',
          selectCols: MSG_COLS,
          likeCols: ['id', 'summary', 'actor_id', 'meta'],
          fixedCjkSupplement: makeMessageFixedCjkSupplement(pinExtraWhere),
          jsonColumn: 'meta',
          orderCol: 'created_at',
          extraWhereSql: pinExtraWhere,
          getRowKey: (m) => m.id,
          rowFilter: pinRowFilter,
        });
        pushScope('memories', pinNotesRes, mapMessageRow, weightScale, sourcePrefix);
      }
    }

    if (scopes.has('deliverables') && stmts.stmtSearchDeliverablesLike && canReadWorkspaceKnowledge) {
      // Workspace deliverables are open knowledge for all registered actors, so `deliverables_fts_v3`
      // queries the canonical `file_path` body directly with path deduplication (`dedupePass: true`).
      // Default live search excludes soft-retired rows (`removed_from_source = 1`) to prevent 404s
      // on removed/archived drafts while preserving explicit `includeInvalidated` / `--as-of` lookup.
      const includeRemoved = Boolean(opts.includeInvalidated || opts.asOfTs !== undefined);
      const res = querySearchEntity<RawDeliverableSearchRow>(ctx.db, qCtx, {
        ftsV2: includeRemoved
          ? (stmts.stmtSearchDeliverablesFtsV3All ?? stmts.stmtSearchDeliverablesFtsV3)
          : stmts.stmtSearchDeliverablesFtsV3,
        like: includeRemoved
          ? (stmts.stmtSearchDeliverablesLikeAll ?? stmts.stmtSearchDeliverablesLike)
          : stmts.stmtSearchDeliverablesLike,
        table: 'deliverables',
        selectCols: DELIV_COLS,
        likeCols: ['title', 'file_name', 'file_path', 'source_id', 'from_actor'],
        fixedCols: fixedMode && getCachedPreparedStatement(ctx.db, 'SELECT content_excerpt FROM deliverables LIMIT 0')
          ? ['content_excerpt'] : [],
        orderCol: 'at',
        extraWhereSql:
          !includeRemoved && stmts.deliverablesHasRemovedColumn ? 'removed_from_source = 0' : null,
        getRowKey: (d) => d.file_path || `${d.source_kind}:${d.source_id}:${d.file_n}`,
        dedupePass: true,
        ...(matchesFixedDeliverableRow ? {
          prepareBatch: prepareDeliverableBatch,
          rowFilter: matchesFixedDeliverableRow,
        } : {}),
      });
      pushScope('deliverables', res, (d) => mapDeliverableSearchHit(d, rootId, deferSnippet), weightScale, sourcePrefix);
    }

    if (scopes.has('messages')) {
      // 1. Dedicated notes & compact handoffs bucket (`kind IN ('note', 'compact')`) — open workspace
      //    knowledge for all registered actors, with id-weighted BM25 and FTS5 `kind` pushdown +
      //    a separate result budget from ordinary messages.
      if (canReadWorkspaceKnowledge) {
        const noteRowFilter = combineRowFilters(
          isScoped
            ? (m: RawMessageSearchRow) =>
                m.kind === 'compact'
                  ? visibleIds === null || visibleIds.includes(m.actor_id)
                  : canReadNoteRow(m)
            : undefined,
          matchesFixedMessageRow,
        );
        const notesExtraWhere = `${MSG_BASE_WHERE} AND kind IN ('note', 'compact')`;
        const notesRes = querySearchEntity<RawMessageSearchRow>(ctx.db, qCtx, {
          ftsV2: stmts.stmtSearchNotesFtsV2,
          ftsMatchWrap: wrapNotesFtsMatchQuery,
          like: stmts.stmtSearchNotesLike,
          table: 'messages_meta',
          selectCols: MSG_COLS,
          likeCols: ['id', 'summary', 'actor_id', 'meta'],
          fixedCols: ["CASE WHEN kind != 'note' THEN kind END"],
          fixedCjkSupplement: makeMessageFixedCjkSupplement(notesExtraWhere),
          jsonColumn: 'meta',
          orderCol: 'created_at',
          extraWhereSql: notesExtraWhere,
          getRowKey: (m) => m.id,
          ...(noteRowFilter ? { rowFilter: noteRowFilter } : {}),
        });
        pushScope('notes', notesRes, mapMessageRow, weightScale, sourcePrefix);
      }

      // 2. Non-note/non-compact chatter messages excluding `id LIKE 'inbox:%'` mirror rows
      //    (eliminating inbox duplicates), strictly scoped to the caller's visible actor subtree.
      if (visibleIds === null || visibleIds.length > 0) {
        const msgFtsV2 = visibleIds
          ? stmts.stmtSearchMessagesFtsV2
            ? getCachedPreparedStatement(
                ctx.db,
                buildBoundedFtsSql({
                  ftsTable: 'messages_meta_fts_v2',
                  bm25Weights: '15.0, 0.0, 1.0, 2.0',
                  projectedCols: MSG_ALIASED,
                  candidateJoinSql: 'JOIN messages_meta m_candidate ON m_candidate.rowid = messages_meta_fts_v2.rowid',
                  candidateWhereSql: `m_candidate.role != 'tool' AND m_candidate.kind NOT IN ('tool', 'tool_result', 'tool_call', 'tool_output', 'command', 'note-files') AND m_candidate.kind NOT IN ('note', 'compact') AND m_candidate.id NOT LIKE 'inbox:%' AND m_candidate.actor_id IN (${ph})`,
                  resultJoinSql: 'JOIN messages_meta m ON m.rowid = f.__search_rowid',
                }),
              )
            : null
          : stmts.stmtSearchMessagesFtsV2;
        const msgExtraWhere = visibleIds
          ? `${MSG_BASE_WHERE} AND kind NOT IN ('note', 'compact') AND id NOT LIKE 'inbox:%' AND actor_id IN (${ph})`
          : `${MSG_BASE_WHERE} AND kind NOT IN ('note', 'compact') AND id NOT LIKE 'inbox:%'`;
        const msgRes = querySearchEntity<RawMessageSearchRow>(ctx.db, qCtx, {
          ftsV2: msgFtsV2,
          ftsMatchWrap: wrapMessagesFtsMatchQuery,
          like: visibleIds ? null : stmts.stmtSearchMessagesLike,
          table: 'messages_meta',
          selectCols: MSG_COLS,
          likeCols: ['summary', 'kind', 'actor_id', 'meta'],
          fixedCols: ['id'],
          fixedCjkSupplement: makeMessageFixedCjkSupplement(msgExtraWhere, visibleIds ?? []),
          jsonColumn: 'meta',
          orderCol: 'created_at',
          extraWhereSql: msgExtraWhere,
          getRowKey: (m) => m.id,
          extraParams: visibleIds ?? [],
          rowFilter: combineRowFilters(matchesFixedMessageRow, selfTurnKeys.size ? keepMessage : undefined),
        });
        pushScope('messages', msgRes, mapMessageRow, weightScale, sourcePrefix);
      }
    }
    if (lists.length === 0) searchTitlePrefix?.();
  };

  if (tailSegments) {
    for (let i = 0; i < tailSegments.length; i += 1) {
      const seg = tailSegments[i]!;
      const segPlan = buildLexicalFtsQueryPlan(seg.text, { fixed: false });
      executeScopesForPass(buildQueryCtx(seg.text, segPlan), seg.weight, `seg${i}:`);
    }
  } else {
    executeScopesForPass(buildQueryCtx(effectiveRawQuery, singlePlan!), 1.0, '');
  }

  return {
    lists,
    selfTurnKeys,
    anyScopeTruncated,
    snippetSources,
    entityIds: effectiveEntityIds,
    actorScope,
    isScoped,
    canReadWorkspaceKnowledge,
    effectiveQuery,
    snippetQuery,
    ...(deferredFixedDeliverablePending && deferredFixedDeliverablePending.size > 0
      ? {
          deferredFixedDeliverables: {
            fixedNeedleLower,
            fixedNeedleCaseInvariant,
            pendingByKey: deferredFixedDeliverablePending,
          },
        }
      : {}),
  };
}
