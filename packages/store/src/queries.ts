import { VISIBLE_TIMER_SQL } from './autopilot.ts';
import type { DatabaseSync } from 'node:sqlite';
import { inboxDeliveryReadySql, inboxDueSql, isIdempotentInboxDedup, ownerInboxSqlPredicate, soonFlushedSql } from './owner-inbox.ts';
import { EXPIRED_TOOL_PLACEHOLDER, readTrace } from './cas-ro.ts';
import { hasTable, hasTableColumn, parseJsonObject, safeParseJson, sqlPlaceholders } from './db.ts';
import { isClosedIssueStatus, normalizeIssueId } from './issue-status.ts';
import {
  buildActorScopes,
  collectActorAncestors,
} from './pinned-notes.ts';

export { inboxDeliveryReadySql, isIdempotentInboxDedup };

export {
  buildRootBacklogState,
  queryIssueDetail,
  queryIssueList,
  type IssueDetailReply,
  type IssueDetailResult,
  type IssueListFilter,
  type IssueListRow,
  type QueryRootBacklogOptions,
  type RootBacklogState,
} from './queries-issues.ts';

// Shared by inbox.post and the Runner's final boundary delivery check.
export const SELECT_INBOX_BY_DEDUP_KEY = `
  SELECT seq, target_actor_id FROM inbox WHERE target_actor_id = ? AND dedup_key = ? AND sender_id = ? ORDER BY seq DESC LIMIT 1
`;

// never replace a different sender's unread inbox rows or
// timers. An open Owner request must also belong to the same issue.
export function findSupersededInboxSeqs(
  db: DatabaseSync, target: string, key: string, sender: string, refId?: string | null,
): number[] {
  return db.prepare(
    `SELECT ib.seq
    FROM inbox ib
    LEFT JOIN owner_requests r ON r.inbox_seq = ib.seq AND r.resolved_at IS NULL
    WHERE ib.target_actor_id = ?
      AND ib.dedup_key = ?
      AND ib.drained_at IS NULL
      AND ib.sender_id = ?
      AND (
        r.inbox_seq IS NULL
        OR (r.sender_id = ? AND COALESCE(ib.ref_id, '') = COALESCE(?, ''))
      )`,
  ).all(target, key, sender, sender, refId ?? '').map(row => Number(row.seq));
}

const INBOX_COLS = 'seq, target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, created_at';

export interface CatEntryResult {
  found: boolean;
  expired: boolean;
  id: string;
  content: string;
  /** True when the historical CAS detail was reclaimed while metadata survived. */
  detailsReclaimed?: boolean;
  /** Optional structured provenance for imported CLI history entries. */
  kind?: string;
  source?: string;
  projectPath?: string;
  projectName?: string;
  sessionId?: string;
  createdAt?: number;
}

export const TRACE_DETAILS_RECLAIMED_PLACEHOLDER = '[trace details reclaimed by CAS quota]';

export interface ResolveCatEntryOptions {
  /** Optional caller actor ID used to enforce inbox read visibility boundaries. */
  viewerActorId?: string;
}

/**
 * Extracts the primary human-readable text body from a raw JSON or plain-text `inbox.payload`.
 * Priority: `body` -> `text` -> `goal` -> `message` -> raw payload string.
 */
export function extractInboxPayloadBody(rawPayload: string): string {
  const parsed = safeParseJson(rawPayload);
  if (typeof parsed === 'string') return parsed;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const p = parsed as Record<string, unknown>;
    for (const field of ['body', 'text', 'goal', 'message']) {
      if (typeof p[field] === 'string') return p[field] as string;
    }
  }
  return rawPayload;
}

function isBootstrapUnseededRootAgent1(
  db: DatabaseSync,
  viewer: string,
  actorRow: { kind: string } | undefined,
): boolean {
  // Only recognize canonical default root ID `agent1` when the `actors` table is completely empty
  // (fresh/unseeded DB). Once any actor row exists, `actors.kind === 'root'` is strictly authoritative.
  if (viewer !== 'agent1' || actorRow !== undefined) return false;
  return !db.prepare(`SELECT 1 FROM actors LIMIT 1`).get();
}

export function isRootInboxViewer(db: DatabaseSync, viewerActorId: string): boolean {
  const viewer = viewerActorId.trim();
  if (!viewer) return false;
  if (viewer === 'root') return true;
  const row = db
    .prepare(`SELECT kind FROM actors WHERE id = ? LIMIT 1`)
    .get(viewer) as { kind: string } | undefined;
  return row?.kind === 'root' || isBootstrapUnseededRootAgent1(db, viewer, row);
}

// Only the Kernel can mature an adaptive batch. A wall-clock jump must
// not let the legacy age cutoff race its monotonic deadline.
export function soonBatchPendingSql(alias = 'inbox'): string {
  return `(json_valid(${alias}.payload) AND json_type(${alias}.payload, '$._soonBatch') IS 'text')`;
}

export function soonInboxReadySql(alias = 'inbox'): string {
  return `(${alias}.read_urgency != 'soon' OR ${soonFlushedSql(alias)} OR
    (MAX(${alias}.created_at, ${alias}.deliver_at) <= ? AND NOT ${soonBatchPendingSql(alias)}))`;
}

/**
 * Returns `null` for `root` and all registered workspace actors (full read-only workspace
 * context visibility per), or an empty set for blank/invalid/unregistered actor IDs
 * (fail-closed).
 */
export function collectVisibleInboxActorIds(
  db: DatabaseSync,
  viewerActorId: string,
): Set<string> | null {
  const viewer = viewerActorId.trim();
  if (!viewer) return new Set<string>();
  if (viewer === 'root') return null;

  const viewerRow = db
    .prepare(`SELECT kind FROM actors WHERE id = ? LIMIT 1`)
    .get(viewer) as { kind: string } | undefined;
  if (viewerRow || isBootstrapUnseededRootAgent1(db, viewer, viewerRow)) {
    return null;
  }

  return new Set<string>();
}

export function canActorReadInboxActors(
  db: DatabaseSync,
  viewerActorId: string,
  actorIds: readonly string[],
): boolean {
  const visible = collectVisibleInboxActorIds(db, viewerActorId);
  if (visible === null) return true;
  if (visible.size === 0) return false;
  return actorIds.some((id) => visible.has(id));
}

export function canActorReadInboxRow(
  db: DatabaseSync,
  viewerActorId: string,
  row: { target_actor_id: string; sender_id: string },
): boolean {
  return canActorReadInboxActors(db, viewerActorId, [row.target_actor_id, row.sender_id]);
}

export interface ActorVisibilityScope {
  /** True for `root` actors (unrestricted workspace visibility). */
  unrestricted: boolean;
  /** True when `viewerActorId` is blank/invalid (fail-closed: sees nothing). */
  denied: boolean;
  /** Trimmed viewer actor ID (empty string if denied). */
  actorId: string;
  /** Whether the actor row exists in `actors` (unknown IDs never receive global/role grants). */
  actorExists: boolean;
  /** Actor kind (`root`, `worker`, `command`, or null if unknown). */
  actorKind: string | null;
  /** Viewer's own project ID (`project.id` for projects, or `actor.project_id` / project ancestor for workers; `null` for root-scoped workers). */
  projectId: string | null;
  /** Exact actor IDs visible to this viewer (`null` for unrestricted root; empty set for denied). */
  visibleActorIds: Set<string> | null;
  /** Precomputed pinned-note scope tokens for `matchesPinnedScopes`. */
  pinnedScopes: string[];
  /** Ancestor IDs for `subtree:` evaluation in `matchesPinnedScopes`. */
  ancestorIds: string[];
}

/**
 * Resolves the unified RBAC visibility scope for a caller actor ID across search,
 * `ctx show`, issues, memories, deliverables, messages, and workspace roots.
 */
export function resolveActorVisibilityScope(
  db: DatabaseSync,
  viewerActorId: string,
): ActorVisibilityScope {
  const viewer = viewerActorId.trim();
  if (!viewer) {
    return {
      unrestricted: false,
      denied: true,
      actorId: '',
      actorExists: false,
      actorKind: null,
      projectId: null,
      visibleActorIds: new Set<string>(),
      pinnedScopes: [],
      ancestorIds: [],
    };
  }
  if (viewer === 'root') {
    return {
      unrestricted: true,
      denied: false,
      actorId: 'root',
      actorExists: true,
      actorKind: 'root',
      projectId: null,
      visibleActorIds: null,
      pinnedScopes: [],
      ancestorIds: [],
    };
  }

  const hasParentCol = hasTableColumn(db, 'actors', 'parent_id');
  const hasProjectCol = hasTableColumn(db, 'actors', 'project_id');
  const row = db
    .prepare(
      `SELECT id, kind${hasParentCol ? ', parent_id' : ', NULL AS parent_id'}${hasProjectCol ? ', project_id' : ', NULL AS project_id'}
       FROM actors WHERE id = ? LIMIT 1`,
    )
    .get(viewer) as
    | { id: string; kind: string; parent_id: string | null; project_id: string | null }
    | undefined;

  if (row?.kind === 'root' || isBootstrapUnseededRootAgent1(db, viewer, row)) {
    return {
      unrestricted: true,
      denied: false,
      actorId: viewer,
      actorExists: Boolean(row),
      actorKind: 'root',
      projectId: null,
      visibleActorIds: null,
      pinnedScopes: [],
      ancestorIds: [],
    };
  }

  const visibleActorIds = collectVisibleInboxActorIds(db, viewer);
  const actorExists = Boolean(row);
  const actorKind = row?.kind ?? null;
  const ancestorIds = actorExists && hasParentCol ? collectActorAncestors(db, viewer) : [];

  const projectId = row?.project_id?.trim() || null;

  const pinnedScopes = row
    ? buildActorScopes({
        id: viewer,
        kind: row.kind,
        parentId: row.parent_id ?? null,
        projectId,
      })
    : [];

  return {
    unrestricted: false,
    denied: false,
    actorId: viewer,
    actorExists,
    actorKind,
    projectId,
    visibleActorIds,
    pinnedScopes,
    ancestorIds,
  };
}

/**
 * Evaluates whether a viewer with `scope` is permitted to read a memory or system-pinned
 * note carrying `rawScope` in internal read-only context retrieval (open to all
 * registered workspace actors; blank/unknown actors remain fail-closed).
 */
export function canActorReadMemoryScope(
  _rawScope: string,
  scope: ActorVisibilityScope,
): boolean {
  if (scope.unrestricted) return true;
  if (scope.denied || !scope.actorExists) return false;
  return true;
}

/**
 * Evaluates read-only visibility for `systemPin` notes across `ctx show`, lexical/direct search,
 * 1-hop graph expansion, and dense vector recall (open to all registered workspace
 * actors; blank/unknown actors remain fail-closed).
 */
export function canActorReadSystemPinNoteMeta(
  _row: { actor_id?: string | null; kind?: string | null; meta?: string | null },
  scope: ActorVisibilityScope | null | undefined,
): boolean {
  if (!scope || scope.unrestricted) return true;
  if (scope.denied || !scope.actorExists) return false;
  return true;
}

function canActorReadMessageMetaRow(
  _db: DatabaseSync,
  _row: { actor_id: string; kind: string; meta: string },
  scope: ActorVisibilityScope,
): boolean {
  if (scope.unrestricted) return true;
  if (scope.denied || !scope.actorExists) return false;
  return true;
}

export interface PrunedInboxMessageRow {
  id: string;
  actor_id: string;
  kind: string;
  summary: string;
  trace_id: string | null;
  created_at: number;
  meta: string;
}

/**
 * Looks up a materialized `messages_meta` row for an inbox entry whose live `inbox` row
 * was pruned. Matches canonical `inbox:<actor>:<seq>` when `explicitActor` is given, or
 * exact `inbox:<seq>` / unambiguous `inbox:%:<seq>` otherwise.
 */
export function findMaterializedInboxMessageRow(
  db: DatabaseSync,
  seq: number,
  explicitActor: string | null,
): PrunedInboxMessageRow | undefined {
  if (!Number.isSafeInteger(seq) || seq <= 0) return undefined;
  if (explicitActor !== null) {
    const row = db
      .prepare(
        `SELECT id, actor_id, kind, summary, trace_id, created_at, meta FROM messages_meta WHERE id = ? LIMIT 1`,
      )
      .get(`inbox:${explicitActor}:${seq}`) as PrunedInboxMessageRow | undefined;
    return row && row.actor_id === explicitActor ? row : undefined;
  }
  const direct = db
    .prepare(
      `SELECT id, actor_id, kind, summary, trace_id, created_at, meta FROM messages_meta WHERE id = ? LIMIT 1`,
    )
    .get(`inbox:${seq}`) as PrunedInboxMessageRow | undefined;
  if (direct) return direct;
  const rows = db
    .prepare(
      `SELECT id, actor_id, kind, summary, trace_id, created_at, meta FROM messages_meta WHERE id LIKE ? ORDER BY rowid ASC LIMIT 2`,
    )
    .all(`inbox:%:${seq}`) as unknown as PrunedInboxMessageRow[];
  return rows.length === 1 ? rows[0] : undefined;
}

/**
 * Resolves a context entry (`toolN`, `msgN`, `noteN`, `inbox:<seq>`, `inbox:<actor>:<seq>`)
 * from CAS traces, `messages_meta`, or `inbox`. Returns `null` if non-tool entry is not found
 * or not visible to `options.viewerActorId`.
 */
export function resolveCatEntry(
  db: DatabaseSync,
  tracesDir: string,
  targetId: string,
  now?: number,
  options?: ResolveCatEntryOptions,
): CatEntryResult | null {
  const viewerScope =
    options?.viewerActorId !== undefined
      ? resolveActorVisibilityScope(db, options.viewerActorId)
      : null;
  if (viewerScope?.denied) return null;
  const enforceNonRootRbac = Boolean(viewerScope && !viewerScope.unrestricted);

  // 0. Canonical inbox resolution + upfront RBAC gate for `inbox:<seq>`, `inbox:<actor>:<seq>`,
  //    and `timer:<seq>` BEFORE CAS/messages_meta lookups.
  //    When a live `inbox` row exists, its raw unexpanded payload is always authoritative so
  //    `ctx show`, `--full`, `--lines`, `#L`, and embed truncation pointers share identical
  //    1-indexed line coordinates across unconsumed and consumed states.
  const inboxTwoPart = /^(?:inbox|timer):(\d+)$/i.exec(targetId);
  const inboxThreePart = inboxTwoPart ? null : /^inbox:(.+):(\d+)$/i.exec(targetId);
  const isInboxTarget = Boolean(inboxTwoPart || inboxThreePart);

  if (isInboxTarget) {
    const seq = Number(inboxTwoPart ? inboxTwoPart[1] : inboxThreePart![2]);
    const explicitActor = inboxThreePart ? inboxThreePart[1] : null;
    if (!Number.isSafeInteger(seq) || seq <= 0) return null;

    const liveInboxRow = db
      .prepare(
        `SELECT target_actor_id, sender_id, payload FROM inbox WHERE seq = ? LIMIT 1`,
      )
      .get(seq) as { target_actor_id: string; sender_id: string; payload: string } | undefined;

    if (liveInboxRow) {
      if (explicitActor !== null && liveInboxRow.target_actor_id !== explicitActor) {
        return null;
      }
      if (options?.viewerActorId !== undefined) {
        const viewer = options.viewerActorId.trim();
        if (!viewer || !canActorReadInboxRow(db, viewer, liveInboxRow)) return null;
      }
      return {
        found: true,
        expired: false,
        id: targetId,
        content: extractInboxPayloadBody(liveInboxRow.payload),
      };
    }

    // Pruned from `inbox` table: fall back to materialized `messages_meta` / CAS trace,
    // preferring `meta.inboxOriginalText` over expanded `summary` to preserve `#L` coordinates.
    const prunedMsg = findMaterializedInboxMessageRow(db, seq, explicitActor);
    if (options?.viewerActorId !== undefined) {
      const viewer = options.viewerActorId.trim();
      if (!viewer) return null;
      if (explicitActor !== null) {
        if (!canActorReadInboxActors(db, viewer, [explicitActor])) return null;
      } else if (prunedMsg) {
        if (!canActorReadInboxActors(db, viewer, [prunedMsg.actor_id])) return null;
      } else if (!isRootInboxViewer(db, viewer)) {
        return null;
      }
    }

    if (prunedMsg) {
      const meta = parseJsonObject(prunedMsg.meta);
      if (typeof meta.inboxOriginalText === 'string') {
        return {
          found: true,
          expired: false,
          id: prunedMsg.id,
          content: meta.inboxOriginalText,
        };
      }
      const inlineContent =
        typeof meta.content === 'string' && meta.content.length > 0
          ? meta.content
          : typeof prunedMsg.summary === 'string'
            ? prunedMsg.summary
            : '';
      const linked = prunedMsg.trace_id
        ? readTrace(db, tracesDir, prunedMsg.trace_id, now)
        : null;
      const expired = !!linked && !linked.hit && !inlineContent;
      return {
        found: true,
        expired,
        id: prunedMsg.id,
        content: linked?.hit ? linked.content : expired ? EXPIRED_TOOL_PLACEHOLDER : inlineContent,
      };
    }

    const canonicalTraceId = explicitActor !== null ? `inbox:${explicitActor}:${seq}` : targetId;
    const directInboxTrace = readTrace(db, tracesDir, canonicalTraceId, now);
    if (directInboxTrace.hit) {
      return {
        found: true,
        expired: false,
        id: canonicalTraceId,
        content: directInboxTrace.content,
      };
    }
    if (directInboxTrace.reason === 'expired' || directInboxTrace.reason === 'missing_blob') {
      return {
        found: true,
        expired: true,
        id: canonicalTraceId,
        content: EXPIRED_TOOL_PLACEHOLDER,
      };
    }
    return null;
  }

  // Pre-resolve messages_meta row so non-root RBAC runs BEFORE direct CAS trace lookup
  // (preventing CAS trace_index hits from bypassing actor/project visibility boundaries).
  type CatMsgRow = {
    id: string;
    actor_id: string;
    kind: string;
    summary: string;
    trace_id: string | null;
    created_at?: number;
    meta: string;
  };

  const contextSha = /^context:([0-9a-f]{64})$/i.exec(targetId)?.[1] ?? null;
  let msg = db
    .prepare(`SELECT id, actor_id, kind, summary, trace_id, created_at, meta FROM messages_meta WHERE id = ?`)
    .get(targetId) as CatMsgRow | undefined;
  let matchedByAlias = false;

  if (!msg && /^\d+$/.test(targetId)) {
    msg = db
      .prepare(
        `SELECT id, actor_id, kind, summary, trace_id, created_at, meta FROM messages_meta WHERE id = ? AND kind IN ('note', 'compact') LIMIT 1`,
      )
      .get(`note${targetId}`) as CatMsgRow | undefined;
    if (msg) matchedByAlias = true;
  }

  if (!msg && /^(?:note|mem)-/i.test(targetId)) {
    msg = db
      .prepare(
        `SELECT id, actor_id, kind, summary, trace_id, created_at, meta FROM messages_meta
         WHERE kind IN ('note', 'compact') AND json_valid(meta) AND json_extract(meta, '$.legacyId') = ?
         LIMIT 1`,
      )
      .get(targetId) as CatMsgRow | undefined;
    if (msg) matchedByAlias = true;
  }

  const isToolTarget = /^tool\d+$/i.test(targetId) || targetId.startsWith('tool');
  let prefetchedDirectTrace: ReturnType<typeof readTrace> | null = null;
  const getDirectTrace = () => {
    if (prefetchedDirectTrace === null) {
      prefetchedDirectTrace = readTrace(db, tracesDir, targetId, now);
    }
    return prefetchedDirectTrace;
  };

  if (enforceNonRootRbac) {
    if (msg && !matchedByAlias) {
      if (!canActorReadMessageMetaRow(db, msg, viewerScope!)) return null;
    } else {
      let authorizedByOwner = false;
      if (targetId.startsWith('steps:') && targetId.length > 'steps:'.length) {
        const parentMsg = db
          .prepare(`SELECT id, actor_id, kind, summary, trace_id, meta FROM messages_meta WHERE id = ? LIMIT 1`)
          .get(targetId.slice('steps:'.length)) as CatMsgRow | undefined;
        if (parentMsg) {
          if (!canActorReadMessageMetaRow(db, parentMsg, viewerScope!)) return null;
          authorizedByOwner = true;
        }
      }
      if (!authorizedByOwner) {
        const traceOwners = db
          .prepare(
            `SELECT id, actor_id, kind, summary, trace_id, meta FROM messages_meta WHERE trace_id = ? LIMIT 16`,
          )
          .all(targetId) as unknown as CatMsgRow[];
        if (traceOwners.length > 0) {
          if (!traceOwners.some((row) => canActorReadMessageMetaRow(db, row, viewerScope!))) {
            return null;
          }
          authorizedByOwner = true;
        }
      }
      if (!authorizedByOwner) {
        const viewOwners = hasTable(db, 'view_entries')
          ? (db
              .prepare(
                `SELECT DISTINCT actor_id FROM view_entries WHERE entry_id = ? OR trace_id = ? LIMIT 16`,
              )
              .all(targetId, targetId) as Array<{ actor_id: string }>)
          : [];
        if (viewOwners.length > 0) {
          if (
            viewerScope!.visibleActorIds !== null &&
            !viewOwners.some((r) => viewerScope!.visibleActorIds!.has(r.actor_id))
          ) {
            return null;
          }
          authorizedByOwner = true;
        }
      }
      if (!authorizedByOwner) {
        // Unowned/orphan trace_index entry: fail closed for non-root actors on active content
        // (and on expired/missing non-tool entries), even if targetId collides with a note alias.
        // Expired/missing toolN targets return the standard [output expired] placeholder.
        const traceRow = getDirectTrace();
        if (
          traceRow.hit ||
          (!isToolTarget &&
            (traceRow.reason === 'expired' || traceRow.reason === 'missing_blob'))
        ) {
          return null;
        }
        if (msg && !canActorReadMessageMetaRow(db, msg, viewerScope!)) return null;
      }
    }
  }

  // 1. Direct CAS trace lookup
  const directTrace = getDirectTrace();
  if (directTrace.hit) {
    return {
      found: true,
      expired: false,
      id: targetId,
      content: directTrace.content,
    };
  }

  // 2. Check messages_meta (e.g. noteN, msgN, toolN with trace_id or inline summary/meta.content)
  //    BEFORE short-circuiting on expired/missing direct trace_index entries so non-tool entries
  //    (both id === trace_id and id !== trace_id) fall back to inline meta.content / summary.
  const resolveMsgRow = (row: CatMsgRow): CatEntryResult => {
    const meta = parseJsonObject(row.meta);
    const inlineContent =
      typeof meta.content === 'string' && meta.content.length > 0
        ? meta.content
        : typeof row.summary === 'string'
          ? row.summary
          : '';
    const isToolMsg =
      row.kind === 'tool' ||
      /^tool\d+$/i.test(row.id) ||
      row.id.startsWith('tool') ||
      /^tool\d+$/i.test(targetId) ||
      targetId.startsWith('tool');

    const linked = row.trace_id
      ? row.trace_id === targetId ? directTrace : readTrace(db, tracesDir, row.trace_id, now)
      : null;
    const expired = !!linked && !linked.hit && (isToolMsg || !inlineContent);
    const reclaimed = meta.detailsReclaimed === true || meta.detailsReclaimed === 1 ||
      (row.trace_id?.startsWith('steps:') && !linked?.hit);
    const cliProvenance =
      row.kind === 'cli_history'
        ? {
            kind: 'cli_history',
            ...(typeof meta.source === 'string' && meta.source.trim() ? { source: meta.source.trim() } : {}),
            ...(typeof meta.projectPath === 'string' && meta.projectPath.trim()
              ? { projectPath: meta.projectPath.trim() }
              : {}),
            ...(typeof meta.projectName === 'string' && meta.projectName.trim()
              ? { projectName: meta.projectName.trim() }
              : {}),
            ...(typeof meta.sessionId === 'string' && meta.sessionId.trim()
              ? { sessionId: meta.sessionId.trim() }
              : {}),
            ...(typeof row.created_at === 'number' && Number.isFinite(row.created_at) && row.created_at > 0
              ? { createdAt: row.created_at }
              : {}),
          }
        : {};
    return {
      found: true,
      expired,
      id: row.id,
      content: linked?.hit ? linked.content : expired ? EXPIRED_TOOL_PLACEHOLDER : inlineContent,
      ...(reclaimed ? { detailsReclaimed: true } : {}),
      ...cliProvenance,
    };
  };

  if (msg) return resolveMsgRow(msg);

  // A diagnostic ID can outlive its index row. Only acknowledge a known
  // message's steps or a manifest explicitly marked reclaimed by GC.
  if (targetId.startsWith('steps:') || contextSha) {
    const owner = contextSha
      ? db.prepare(`SELECT id, actor_id, kind, meta FROM messages_meta
          WHERE role = 'assistant' AND instr(meta, '"contextManifestCasSha256"') > 0
            AND json_valid(meta) AND json_extract(meta, '$.contextManifestCasSha256') = ?
            AND json_extract(meta, '$.detailsReclaimed') = 1 LIMIT 1`).get(contextSha)
      : db.prepare(`SELECT id, actor_id, kind, meta FROM messages_meta
          WHERE trace_id = ? OR (id = ? AND json_valid(meta)
            AND json_type(meta, '$.stepsCasSha256') = 'text') LIMIT 1`).get(targetId, targetId.slice(6));
    if (owner && (!enforceNonRootRbac || canActorReadMessageMetaRow(db, owner as CatMsgRow, viewerScope!))) {
      return { found: true, expired: false, id: targetId, content: TRACE_DETAILS_RECLAIMED_PLACEHOLDER, detailsReclaimed: true };
    }
  }

  // 3. If trace_index had an expired/missing-blob entry (with no messages_meta fallback),
  //    return silent placeholder immediately.
  if (directTrace.reason === 'expired' || directTrace.reason === 'missing_blob') {
    return {
      found: true,
      expired: true,
      id: targetId,
      content: EXPIRED_TOOL_PLACEHOLDER,
    };
  }

  // 4. Missing toolN returns silent placeholder with 0 errors/warnings
  if (/^tool\d+$/i.test(targetId) || targetId.startsWith('tool')) {
    return {
      found: false,
      expired: true,
      id: targetId,
      content: EXPIRED_TOOL_PLACEHOLDER,
    };
  }

  return null;
}

export interface WaitTargetState {
  satisfied: boolean;
  kind: 'issue' | 'agent' | 'owner';
  targetId: string;
  status?: string | null;
  inboxSeq?: number | null;
}

export function queryWaitTargetState(
  db: DatabaseSync,
  kind: 'issue' | 'agent' | 'owner',
  targetId: string,
  now = Date.now(),
): WaitTargetState {
  if (kind === 'issue') {
    const row = db
      .prepare(`SELECT id, status, meta FROM issues WHERE id = ?`)
      .get(targetId) as { id: string; status: string; meta: string } | undefined;
    return {
      satisfied: Boolean(row && isClosedIssueStatus(row.status)),
      kind,
      targetId: row?.id ?? targetId,
      status: row?.status ?? null,
    };
  }
  if (kind === 'agent') {
    const row = db
      .prepare(`SELECT id, status FROM actors WHERE id = ?`)
      .get(targetId) as { id: string; status: string } | undefined;
    return {
      satisfied: Boolean(
        row && (row.status === 'exited' || row.status === 'closed' || row.status === 'killed'),
      ),
      kind,
      targetId: row?.id ?? targetId,
      status: row?.status ?? null,
    };
  }
  const row = db
    .prepare(
      `SELECT seq, sender_id, payload FROM inbox
       WHERE target_actor_id = ?
         AND drained_at IS NULL
         AND deliver_at <= ?
         AND ${ownerInboxSqlPredicate()}
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(targetId, now) as { seq: number; sender_id: string; payload: string } | undefined;
  return {
    satisfied: Boolean(row),
    kind,
    targetId,
    inboxSeq: row ? Number(row.seq) : null,
  };
}

export interface ActorHierarchyNode {
  id: string;
  name: string;
  parent_id: string | null;
}

export function buildActorPath(
  actorId: string,
  actorMap: Map<string, ActorHierarchyNode>,
): string {
  const segments: string[] = [];
  const visited = new Set<string>();
  let currentId: string | null = actorId;
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const node = actorMap.get(currentId);
    if (!node) {
      segments.push(currentId);
      break;
    }
    segments.push(node.name || node.id);
    currentId = node.parent_id;
  }
  return segments.reverse().join(' / ');
}

export interface RunningRetry {
  attempt: number;
  maxAttempts: number;
  startedAt: number;
  lastError: string;
}

// Each acquire has a new turn id and may batch fresh messages with retries. Follow
// the same per-inbox membership as claim, never a worker's unrelated last failure.
export function queryRunningRetries(db: DatabaseSync, actorIds: readonly string[]): Map<string, RunningRetry> {
  const retries = new Map<string, RunningRetry>();
  if (!actorIds.length) return retries;
  try {
    const rows = db.prepare(`SELECT cur.actor_id, cur.attempt_num, cur.max_attempts,
          cur.started_at, prev.started_at AS first_at,
          COALESCE(old.failure_reason, prev.failure_reason, old.status) AS reason
        FROM turn_attempts cur
        JOIN turn_attempt_inbox claim USING (actor_id, attempt_id)
        JOIN turn_attempt_inbox old ON old.actor_id = claim.actor_id AND old.inbox_seq = claim.inbox_seq
        JOIN turn_attempts prev ON prev.actor_id = old.actor_id AND prev.attempt_id = old.attempt_id
        WHERE cur.status = 'running' AND cur.attempt_num > 1
          AND cur.actor_id IN (SELECT value FROM json_each(?))
          AND claim.status = 'running' AND claim.attempt_num > 1
          AND old.status IN ('failed', 'interrupted', 'exhausted')
          AND prev.lease_epoch < cur.lease_epoch
        ORDER BY prev.lease_epoch DESC, prev.updated_at DESC, old.inbox_seq ASC`)
      .all(JSON.stringify(actorIds)) as Array<{
        actor_id: string; attempt_num: number; max_attempts: number;
        started_at: number; first_at: number; reason: string;
      }>;
    for (const row of rows) {
      const prior = retries.get(row.actor_id);
      if (prior) {
        prior.startedAt = Math.min(prior.startedAt, row.first_at);
        continue;
      }
      // failure_reason can contain shell guidance or arbitrary provider text.
      // Expose only a bounded category, never the command, details or inbox ids.
      const code = /^([a-z][a-z0-9_]{1,48})(?=:|$)/.exec(row.reason)?.[1];
      const lastError = /^(?:turn_timeout:(?:hard_limit|no_output|setup_no_output|admission_queue_timeout)|[a-z_]+_exit_code:-?\d{1,4})(?=\s|$)/.exec(row.reason)?.[0];
      retries.set(row.actor_id, {
        attempt: row.attempt_num, maxAttempts: row.max_attempts,
        startedAt: Math.min(row.started_at, row.first_at), lastError: lastError ?? code ?? 'unknown',
      });
    }
  } catch {
    // Older snapshots may lack the attempt ledger. Keep the normal actor list usable.
  }
  return retries;
}

export interface PsActorsSnapshotOptions {
  showAll?: boolean;
  showFull?: boolean;
  projectFilter?: string;
  statuses?: readonly string[];
  kinds?: readonly string[];
  limit?: number;
  offset?: number;
}

export interface PsActorsSnapshot {
  actors: Array<Record<string, unknown>>;
  hasMore?: boolean;
  total?: number;
}

export function queryPsActorsSnapshot(
  db: DatabaseSync,
  opts: PsActorsSnapshotOptions = {},
): PsActorsSnapshot {
  const { showAll = false, showFull = false, projectFilter, statuses, kinds, limit, offset } = opts;
  const clauses: string[] = [];
  const whereParams: Array<string | number> = [];
  const normStatuses = statuses?.map((s) => s.trim()).filter(Boolean) ?? [];
  const normKinds = kinds?.map((k) => k.trim()).filter(Boolean) ?? [];
  if (normStatuses.length > 0) {
    clauses.push(`status IN (${sqlPlaceholders(normStatuses.length)})`);
    whereParams.push(...normStatuses);
  } else if (!showAll) {
    clauses.push(`status NOT IN ('exited', 'closed', 'killed')`);
  }
  if (normKinds.length > 0) {
    clauses.push(`kind IN (${sqlPlaceholders(normKinds.length)})`);
    whereParams.push(...normKinds);
  }
  if (projectFilter) {
    clauses.push(`project_id = ?`);
    whereParams.push(projectFilter);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const safeLimit = typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? limit : undefined;
  const safeOffset = typeof offset === 'number' && Number.isInteger(offset) && offset > 0 ? offset : 0;
  const params: Array<string | number> = [...whereParams];
  let limitClause = '';
  if (safeLimit !== undefined) {
    limitClause = safeOffset > 0 ? ' LIMIT ? OFFSET ?' : ' LIMIT ?';
    params.push(safeLimit + 1);
    if (safeOffset > 0) params.push(safeOffset);
  } else if (safeOffset > 0) {
    limitClause = ' LIMIT -1 OFFSET ?';
    params.push(safeOffset);
  }
  const contextGenSelect = hasTableColumn(db, 'actors', 'context_generation')
    ? 'context_generation'
    : '0 AS context_generation';
  const workspaceJsonSelect = hasTableColumn(db, 'actors', 'workspace_json')
    ? 'workspace_json'
    : 'NULL AS workspace_json';
  const issueIdSelect = hasTableColumn(db, 'actors', 'issue_id')
    ? 'issue_id'
    : 'NULL AS issue_id';
  const fetchedActors = db
    .prepare(
      `SELECT id, kind, name, parent_id, project_id, ${issueIdSelect}, status, status_line, model, work_dir, budget_cents, spent_cents, ${contextGenSelect}, ${workspaceJsonSelect}, updated_at
       FROM actors ${where}
       ORDER BY updated_at DESC, id ASC${limitClause}`,
    )
    .all(...params) as Array<Record<string, unknown>>;
  const hasMore = safeLimit !== undefined ? fetchedActors.length > safeLimit : undefined;
  const rawActors = hasMore ? fetchedActors.slice(0, safeLimit) : fetchedActors;
  let total: number | undefined;
  if (hasMore || safeOffset > 0) {
    const countRow = db
      .prepare(`SELECT COUNT(*) AS c FROM actors ${where}`)
      .get(...whereParams) as { c?: number } | undefined;
    total = Number(countRow?.c ?? rawActors.length);
  } else if (safeLimit !== undefined) {
    total = rawActors.length;
  }

  const boundIssuesByActor = new Map<string, string[]>();
  if (rawActors.length > 0 && hasTable(db, 'actor_issues')) {
    try {
      const actorIdsJson = JSON.stringify(rawActors.map((a) => String(a.id)));
      const boundRows = db
        .prepare(
          `SELECT actor_id, issue_id FROM actor_issues
           WHERE actor_id IN (SELECT value FROM json_each(?))
           ORDER BY created_at ASC, issue_id ASC`,
        )
        .all(actorIdsJson) as Array<{ actor_id: string; issue_id: string }>;
      for (const row of boundRows) {
        const norm = normalizeIssueId(row.issue_id);
        if (!norm) continue;
        let list = boundIssuesByActor.get(row.actor_id);
        if (!list) {
          list = [];
          boundIssuesByActor.set(row.actor_id, list);
        }
        if (!list.includes(norm)) list.push(norm);
      }
    } catch {
      // Older DB without actor_issues table
    }
  }

  const retries = queryRunningRetries(
    db,
    rawActors
      .filter((a) => a.kind === 'worker' && a.status !== 'closed' && a.status !== 'killed' && a.status !== 'exited')
      .map((a) => String(a.id)),
  );
  let actors: PsActorsSnapshot['actors'] = rawActors.map((a) => {
    const id = String(a.id);
    const merged: string[] = [];
    const primary = normalizeIssueId(a.issue_id);
    if (primary) merged.push(primary);
    for (const extra of boundIssuesByActor.get(id) ?? []) {
      if (!merged.includes(extra)) merged.push(extra);
    }
    const retry = retries.get(id);
    return { ...a, ...(merged.length ? { issue_ids: merged } : {}), ...(retry ? { retry } : {}) };
  });
  if (showFull) {
    const allNodes = db.prepare(`SELECT id, name, parent_id FROM actors`).all() as unknown as ActorHierarchyNode[];
    const actorMap = new Map(allNodes.map((n) => [n.id, n]));
    actors = actors.map((a) => ({ ...a, path: buildActorPath(String(a.id), actorMap) }));
  }

  return {
    actors,
    ...(hasMore !== undefined ? { hasMore } : {}),
    ...(total !== undefined ? { total } : {}),
  };
}

export interface PendingInboxRow {
  seq: number;
  target_actor_id: string;
  sender_id: string;
  kind: string;
  ref_id: string | null;
  payload: string;
  deliver_at: number;
  dedup_key: string | null;
  created_at: number;
}

// An acquired input stays undrained for retry until boundary settlement.
// Only filter the pending list: the runner still needs to load claimed inputs.
export function pendingInboxSql(hasDeliveredAt = true, hasTurnAttemptClaims = true): string {
  const readyClause = inboxDueSql('inbox', hasDeliveredAt);
  if (!hasTurnAttemptClaims) {
    return `drained_at IS NULL AND ${readyClause}`;
  }
  return `drained_at IS NULL AND ${readyClause} AND NOT EXISTS (
    SELECT 1 FROM turn_attempt_inbox claim
    JOIN turn_attempts attempt USING (actor_id, attempt_id)
    WHERE claim.actor_id = inbox.target_actor_id AND claim.inbox_seq = inbox.seq
      AND claim.status = 'running' AND attempt.status = 'running'
  )`;
}

export function queryPendingInboxRows(
  db: DatabaseSync,
  actorId: string,
  nowMs: number,
): PendingInboxRow[] {
  const hasDeliveredAt = hasTableColumn(db, 'inbox', 'delivered_at');
  const hasTurnAttemptClaims =
    hasTableColumn(db, 'turn_attempt_inbox', 'actor_id') &&
    hasTableColumn(db, 'turn_attempts', 'attempt_id');
  return db
    .prepare(
      `SELECT ${INBOX_COLS} FROM inbox WHERE target_actor_id = ? AND ${pendingInboxSql(hasDeliveredAt, hasTurnAttemptClaims)} ORDER BY deliver_at ASC, seq ASC`,
    )
    .all(actorId, nowMs) as unknown as PendingInboxRow[];
}

export function queryPendingTimedInboxRows(
  db: DatabaseSync,
  actorId: string,
  nowMs: number,
  all = false,
): PendingInboxRow[] {
  return all
    ? (db
        .prepare(
          `SELECT ${INBOX_COLS} FROM inbox WHERE drained_at IS NULL AND deliver_at > ? AND ${VISIBLE_TIMER_SQL} ORDER BY deliver_at ASC, seq ASC`,
        )
        .all(nowMs) as unknown as PendingInboxRow[])
    : (db
        .prepare(
          `SELECT ${INBOX_COLS} FROM inbox WHERE drained_at IS NULL AND deliver_at > ? AND ${VISIBLE_TIMER_SQL} AND (sender_id = ? OR target_actor_id = ?) ORDER BY deliver_at ASC, seq ASC`,
        )
        .all(nowMs, actorId, actorId) as unknown as PendingInboxRow[]);
}
