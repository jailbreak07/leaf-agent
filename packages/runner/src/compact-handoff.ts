import type { TurnTrace } from './turn-trace.ts';
// Multi-block <compact-handoff> assembly for native CLI (agy-cli) turns.
// Emits plain compact note body when no kept entries exist; otherwise emits uniform
// <entry id="..." kind="..."> blocks in view order with shared embed dedup & 32k budget.

import {
  isOwnerInboxMessage,
  isSyntheticInboxKind,
  isTrustedOwnerSenderId,
} from '../../platform/src/owner-inbox.ts';
import { neutralizeHandoffBody } from '../../platform/src/inbox-payload.ts';
import { createStoreEmbedResolver, inboxReplayPayload, readInboxReference } from '../../store/src/embed-resolver.ts';
import { formatInboxBody } from './inbox-attachments.ts';
import { createEmbedExpansionState, escapeXmlAttr, expandEmbeds, type EmbedExpansionState } from './pi-core/embed.ts';
import type { ActorRecord, MessageMetaRecord, ReadOnlyLocalStore } from './store-ro.ts';

export interface AssembleCompactHandoffOptions {
  trace?: TurnTrace;
  embedState?: EmbedExpansionState;
  env?: NodeJS.ProcessEnv;
  /** Legacy fallback handoff text (e.g., priorNative.compactHandoff) when view_entries lacks the compact row. */
  fallbackHandoff?: string | null;
  /** Optional actor metadata used to distinguish parent vs worker senders on kept entries. */
  actor?: Pick<ActorRecord, 'id' | 'kind' | 'parentId'> | null;
}

export {
  COMPACT_HANDOFF_LLM_PROMPT,
  COMPACT_HANDOFF_REQUIRED_SECTIONS,
  extractFactualAnchors,
  formatFactualAnchorDigest,
  type CompactAnchorSource,
  type ExtractedFactualAnchors,
} from './compact-handoff-anchors.ts';

const ISSUE_ATTR_RE = /^I\d+$/i;

function readViewEntryText(
  store: ReadOnlyLocalStore,
  entryId: string,
  explicitTraceId?: string | null,
  msg = store.messages.get(entryId),
  env?: NodeJS.ProcessEnv,
): string {
  const withAttachments = (text: string) => (msg?.role === 'user' || entryId.startsWith('inbox:'))
    ? formatInboxBody(inboxReplayPayload(msg?.meta), text, { dbPath: store.dbPath, env })
    : text;
  const traceId = explicitTraceId ?? msg?.traceId ?? null;
  let expiredText = '';
  if (traceId) {
    const tr = store.traces.readBody(traceId);
    if (!tr.corrupt && !tr.expired && tr.text.length > 0) return withAttachments(tr.text);
    if (tr.expired && tr.text.length > 0) expiredText = tr.text;
  }
  if (msg) {
    if (typeof msg.meta?.content === 'string' && msg.meta.content.length > 0) return withAttachments(msg.meta.content);
    const payload = msg.meta?.payload as Record<string, unknown> | undefined;
    if (typeof payload?.text === 'string' && payload.text.length > 0) return withAttachments(payload.text);
    if (typeof msg.summary === 'string' && msg.summary.length > 0) return withAttachments(msg.summary);
    return withAttachments(expiredText);
  }
  if (expiredText) return withAttachments(expiredText);
  if (!msg && !traceId) {
    const direct = store.traces.readBody(entryId);
    if (!direct.corrupt && direct.text.length > 0) return direct.text;
  }
  return '';
}

function nonEmptyAttr(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function extractIssueAttr(meta: Record<string, unknown> | null | undefined): string | null {
  if (!meta) return null;
  const payload =
    meta.payload && typeof meta.payload === 'object' && !Array.isArray(meta.payload)
      ? (meta.payload as Record<string, unknown>)
      : null;
  const candidates = [meta.issueId, meta.issue, meta.refId, payload?.issueId, payload?.issue];
  for (const cand of candidates) {
    const s = nonEmptyAttr(cand);
    if (s && ISSUE_ATTR_RE.test(s)) return s;
  }
  return null;
}

function renderCompactEntryOpenTag(
  store: ReadOnlyLocalStore,
  actorId: string,
  entry: { entryId: string; entryKind: string },
  resolvedActor: Pick<ActorRecord, 'id' | 'kind' | 'parentId'> | null,
) {
  const msg = store.messages.get(entry.entryId);
  const isUserEntry =
    entry.entryKind === 'user' || entry.entryKind === 'input' || msg?.role === 'user';
  const match = isUserEntry && entry.entryId.match(/^inbox:(.+):(\d+)$/);
  // Legacy entries can lack sender, CC and timer metadata. Only consult the
  // receiving actor's inbox and never take sender identity from payload fields.
  const row = match && match[1] === actorId && typeof store.db?.prepare === 'function' &&
    (!msg?.meta?.senderId || !msg.meta.inboxKind || msg.meta.inboxDeliverAt === undefined)
    ? readInboxReference(store.db, Number(match[2]), actorId) : undefined;
  const meta = inboxReplayPayload(msg?.meta, row?.payload);
  const senderId = nonEmptyAttr(row?.senderId) ?? nonEmptyAttr(msg?.meta?.senderId) ?? nonEmptyAttr(msg?.meta?.from);
  const inboxKind = nonEmptyAttr(row?.kind) ?? nonEmptyAttr(msg?.meta?.inboxKind);
  const primary = extractIssueAttr(meta) ?? extractIssueAttr({ refId: row?.refId });
  const issues = new Set(primary ? [primary] : []);
  if (Array.isArray(meta.issueIds)) {
    for (const raw of meta.issueIds) {
      const issue = nonEmptyAttr(raw);
      if (issue && ISSUE_ATTR_RE.test(issue)) issues.add(issue);
    }
  }
  const issueId = [...issues].join(',');
  let trusted = false;
  const attrs: Array<readonly [string, string]> = [['id', entry.entryId]];
  if (!isUserEntry) {
    attrs.push(['kind', entry.entryKind]);
    if (entry.entryKind === 'note') {
      if (senderId) attrs.push(['from', senderId]);
      if (issueId) attrs.push(['issue', issueId]);
    }
  } else {
    let semanticKind = entry.entryKind;
    if (senderId || inboxKind || meta.cc === true) {
      const kindNorm = (inboxKind ?? '').toLowerCase();
      const senderNorm = (senderId ?? '').toLowerCase();
      const isOwner =
        isOwnerInboxMessage({ senderId: senderId ?? undefined, kind: inboxKind ?? undefined }) ||
        ((kindNorm === '' || kindNorm === 'input' || kindNorm === 'user') &&
          isTrustedOwnerSenderId(senderId ?? undefined));
      const isSystemSender =
        !senderNorm || senderNorm === 'system' || senderNorm === 'kernel' || senderNorm === 'harness';
      const isExternal =
        kindNorm === 'external' ||
        kindNorm.startsWith('external.') ||
        kindNorm.startsWith('watcher.') ||
        meta?.external === true;
      const isDream =
        kindNorm === 'dream' ||
        (!isOwner && (senderNorm.startsWith('dream-') || meta?.dream === true));
      const isFromParent = Boolean(
        (resolvedActor?.parentId && senderId === resolvedActor.parentId) ||
          (resolvedActor && resolvedActor.kind !== 'root' && senderId === 'root') ||
          ((kindNorm === 'goal' || kindNorm === 'delegate') && !isOwner),
      );
      const isTimer = kindNorm === 'timer' || (senderId === actorId &&
        (meta.scheduled === true || meta._schedule !== undefined ||
          Number(meta.inboxDeliverAt ?? row?.deliverAt) > Number(meta.inboxCreatedAt ?? row?.createdAt ?? msg?.createdAt)));
      if (meta.cc === true) {
        semanticKind = 'fyi';
      } else if (isExternal) {
        semanticKind = 'external';
      } else if (isDream) {
        semanticKind = 'dream';
      } else if (isOwner) {
        semanticKind = 'owner';
      } else if (isTimer || isSystemSender || isSyntheticInboxKind(inboxKind ?? undefined)) {
        semanticKind = 'sys';
      } else if (isFromParent) {
        semanticKind = 'parent';
      } else if (senderId && senderId !== actorId) {
        semanticKind = 'worker';
      }
      trusted = semanticKind === 'owner' ||
        (semanticKind === 'sys' && isSystemSender && kindNorm !== 'issue.revisit');
    }
    attrs.push(['kind', semanticKind]);
    if (senderId) attrs.push(['from', senderId]);
    if (inboxKind) attrs.push(['type', inboxKind]);
    if (issueId) attrs.push(['issue', issueId]);
  }

  const tag = `<entry ${attrs.map(([k, v]) => `${k}="${escapeXmlAttr(v)}"`).join(' ')}>`;
  return { tag, trusted };
}

// Older commits only identified siblings by timestamp. Stop at the previous
// compact in insertion order even when two commits share a millisecond.
function legacySiblingIds(store: ReadOnlyLocalStore, actorId: string, boundary: MessageMetaRecord): string[] {
  const rows = store.db?.prepare
    ? store.db.prepare(`SELECT id, kind FROM messages_meta
        WHERE actor_id = ? AND created_at = ? AND kind IN ('note', 'compact')
        ORDER BY rowid`).all(actorId, boundary.createdAt) as Array<{ id: string; kind: string }>
    : store.messages.listByActor?.(actorId) ?? store.messages.listRecentByActor?.(actorId, { limit: 24 }).reverse() ?? [];
  const ids: string[] = [];
  for (const row of rows) {
    if (row.id === boundary.id) break;
    if (row.kind === 'compact') ids.length = 0;
    if (row.kind === 'note') ids.push(row.id);
  }
  return ids;
}

export function readCompactSiblings(
  store: ReadOnlyLocalStore,
  actorId: string,
  boundary: MessageMetaRecord,
  activeIds: ReadonlySet<string>,
) {
  const recorded = boundary.meta?.compactSiblingIds;
  const ids = Array.isArray(recorded) ? recorded : legacySiblingIds(store, actorId, boundary);
  const siblings: Array<{ entry: { entryId: string; entryKind: 'compact' }; raw: string }> = [];
  for (const id of new Set(ids)) {
    if (typeof id !== 'string' || activeIds.has(id)) continue;
    const msg = store.messages.get(id);
    if (msg?.actorId !== actorId || msg.kind !== 'note' || msg.role !== 'system' ||
        msg.turnId !== null || msg.createdAt !== boundary.createdAt || msg.meta?.compact !== false) continue;
    const raw = readViewEntryText(store, id, msg.traceId, msg);
    if (raw.trim()) siblings.push({ entry: { entryId: id, entryKind: 'compact' }, raw });
  }
  return siblings;
}

export function assembleCompactHandoff(
  store: ReadOnlyLocalStore,
  actorId: string,
  compactBoundary?: string | null,
  opts?: AssembleCompactHandoffOptions,
): string | null {
  return store.withReadBatch(() => {
    const resolver = createStoreEmbedResolver(store, { viewerActorId: actorId, env: opts?.env });
    const expand = (id: string, raw: string, trusted?: boolean, state = opts?.embedState) => {
      const result = expandEmbeds(neutralizeHandoffBody(raw, trusted), resolver, { state });
      if (result.stats.references.length) opts?.trace?.expansion(id, 'compact', raw, result);
      return result.text;
    };
    const boundary = typeof compactBoundary === 'string' ? compactBoundary.trim() : '';
    const fallbackTrimmed = typeof opts?.fallbackHandoff === 'string' ? opts.fallbackHandoff.trim() : '';

    if (boundary === 'genesis') {
      return fallbackTrimmed ? expand(boundary, fallbackTrimmed) : null;
    }

    let activeEntries = store.view.entries(actorId, true);
    // Old terminal sweeps deactivated the entire window. The compact commit
    // records keep IDs in view order. Never infer keeps from note sources or
    // reactivate every earlier message. In particular, don't undo a deliberate
    // drop from a still-active window.
    if (boundary && !activeEntries.some(e => e.entryId === boundary)) {
      const msg = store.messages.get(boundary);
      if (msg?.actorId === actorId && msg.kind === 'compact' && Array.isArray(msg.meta?.keptIds)) {
        const rows = store.view.entries(actorId, false);
        const byId = new Map(rows.map(row => [row.entryId, row]));
        const compact = byId.get(boundary);
        if (compact) {
          const kept = msg.meta.keptIds.flatMap(id => {
            const e = typeof id === 'string' ? byId.get(id) : undefined;
            return e && e.position < compact.position ? [e] : [];
          });
          activeEntries = [...kept, compact];
        }
      }
    }
    const boundaryIdx = boundary
      ? activeEntries.findIndex((e) => e.entryId === boundary)
      : activeEntries.findLastIndex((e) => e.entryKind === 'compact');

    if (boundaryIdx >= 0) {
      const baseEntries = activeEntries.slice(0, boundaryIdx + 1);
      const boundaryEntry = activeEntries[boundaryIdx];
      const boundaryMsg =
        boundaryEntry?.entryKind === 'compact'
          ? store.messages.get(boundaryEntry.entryId)
          : undefined;

      const siblings = boundaryMsg
        ? readCompactSiblings(store, actorId, boundaryMsg, new Set(activeEntries.map((e) => e.entryId)))
        : [];
      const items = baseEntries.flatMap((entry, index) => {
        const raw = readViewEntryText(store, entry.entryId, entry.traceId, undefined, opts?.env);
        const current = raw.trim() ? [{ entry, raw }] : [];
        return index === boundaryIdx ? [...siblings, ...current] : current;
      });
      const hasKeptEntries = items.some((item) => item.entry.entryKind !== 'compact');
      const embedState = opts?.embedState ?? createEmbedExpansionState();
      const visible = new Map(embedState.visible);
      for (const { entry, raw } of items) {
        if (entry.entryKind !== 'compact') visible.set(entry.entryId, raw.trim());
      }
      embedState.visible = visible;
      const resolvedActor = opts?.actor ?? store.actors?.get?.(actorId) ?? null;
      const rendered = items.map(({ entry, raw }) => {
        const { tag, trusted } = renderCompactEntryOpenTag(store, actorId, entry, resolvedActor);
        const text = expand(entry.entryId, raw, trusted, embedState).trim();
        return { tag, text };
      }).filter(item => item.text.length > 0);
      if (rendered.length > 0) {
        if (!hasKeptEntries && rendered.length === 1) return rendered[0]!.text;
        return rendered.map(({ tag, text }) => `${tag}\n${text}\n</entry>`).join('\n\n');
      }
    }

    let legacyText = fallbackTrimmed;
    if (!legacyText) {
      const targetId =
        boundary ||
        (typeof store.messages.findLatestCompactId === 'function'
          ? store.messages.findLatestCompactId(actorId) ?? undefined
          : store.messages.listByActor(actorId).findLast((m) => m.kind === 'compact')?.id);
      if (targetId) legacyText = readViewEntryText(store, targetId, undefined, undefined, opts?.env).trim();
    }
    return legacyText ? expand(boundary, legacyText) : null;
  });
}
