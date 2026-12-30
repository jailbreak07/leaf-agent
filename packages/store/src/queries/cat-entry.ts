import type { DatabaseSync } from 'node:sqlite';
import { EXPIRED_TOOL_PLACEHOLDER, readTrace } from '../cas-ro.ts';
import { hasTable, parseJsonObject } from '../db.ts';
import { extractInboxPayloadBody } from './inbox-and-waits.ts';
import {
  canActorReadInboxActors,
  canActorReadInboxRow,
  canActorReadMessageMetaRow,
  isRootInboxViewer,
  resolveActorVisibilityScope,
} from './visibility.ts';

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
