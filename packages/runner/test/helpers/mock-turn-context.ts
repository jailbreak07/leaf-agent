import type { TurnTrace } from '../../src/turn-trace.ts';
import { budgetInboxBatch } from '../../src/harness-inbox-format.ts';
import { discoveryHistory } from '../../src/discovery.ts';
import type { BoundaryMessageInput, BoundaryViewEntryInput } from '../../../kernel/src/index.ts';
import {
  isOwnerInboxMessage,
  neutralizeHandoffBody,
  isSyntheticInboxKind,
  isTrustedOwnerSenderId,
} from '../../../platform/src/index.ts';
import { groupOwnerThreads } from '../../src/boundary-client.ts';
import { readCompactSiblings } from '../../src/compact-handoff.ts';
import {
  findLatestCompactId, formatChannelEnvelope, isAlreadyChannelEnveloped,
  snapshotWorkerTelemetry,
} from '../../src/harness-turn-runner.ts';
import { resolveInboxAttachments } from '../../src/inbox-attachments.ts';
import { expandInboxText, extractInboxPayloadText } from '../../src/harness-turn-goal.ts';
import { createStoreEmbedResolver } from '../../../store/src/embed-resolver.ts';
import { createEmbedExpansionState, expandEmbeds } from '../../src/pi-core/embed.ts';
import { estimateTokens, type FrozenHead, type ViewMetaSnapshot } from '../../src/pi-core/freeze.ts';
import { hydrateViewEntriesToModelMessages, type RawViewMessageEntry } from '../../src/pi-core/history-sanitizer.ts';
import { estimateRequestTokens } from '../../src/pi-core/key-pool.ts';
import type { ModelMessage } from '../../src/pi-core/provider.ts';
import { formatMidTurnUserUpdateNote, type MidTurnInjectedUpdateInfo } from '../../src/step-inbox-drain.ts';
import { ReadOnlyLocalStore, type ActorContextSnapshot, type ActorRecord, type InboxRecord } from '../../src/store-ro.ts';
import { verifyAllCompactsSincePreBoundaryAreSelf } from '../../src/turn-settlement-core.ts';

export interface PendingInboxPersist {
  id: string; text: string; tokenCount: number; seq: number;
  senderId: string; inboxKind: string; refId: string | null;
  /** Original unexpanded payload text, used to keep later #L slices stable. */
  originalText?: string;
  createdAt?: number; deliverAt?: number; dedupKey?: string | null;
  inboxPayloadMeta?: Record<string, unknown>;
  workerCtx?: string;
  renderedEnvelope?: string;
  attachments?: ModelMessage['attachments'];
}

const INBOX_ENVELOPE_PAYLOAD_KEYS = [
  'issueId', 'issue', 'issueIds', 'cc', 'waitKind', 'targetKind', 'waitId', 'targetId', 'targetActorId', 'target',
  'errorCode', 'code', 'event', 'reason', 'commandId', 'cmdId', 'exitCode',
  'compactNoteId', 'compactCount', 'dream', 'external', 'src', 'source', 'bridge', 'channel',
  'key', 'scheduleKey', '_schedule', 'scheduled',
  'timedOut', 'terminatedReason', 'terminatedActorId', 'conditionSatisfiedAt',
  'attachments', 'images', 'files', 'discovery', 'stopDiscoveryId',
] as const;

function extractWorkerAttrsFromEnvelope(envelope: string): { ctx?: string } | null {
  if (!envelope.startsWith('<ch:worker ')) return null;
  const openEnd = envelope.indexOf('>');
  if (openEnd === -1) return null;
  const openTag = envelope.slice(0, openEnd + 1);
  const ctxMatch = /\bctx="([^"]+)"/.exec(openTag);
  if (!ctxMatch) return null;
  return { ctx: ctxMatch[1] };
}

function pickInboxEnvelopePayloadMeta(payload: Record<string, unknown> | null | undefined): Record<string, unknown> | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const out: Record<string, unknown> = {};
  let hasAny = false;
  for (const k of INBOX_ENVELOPE_PAYLOAD_KEYS) {
    if (payload[k] !== undefined) {
      out[k] = payload[k];
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

const OWNER_PRE_ENVELOPED_TAGS = ['ch:owner'] as const;
const SYSTEM_PRE_ENVELOPED_TAGS = ['sys', 'recovery-notice'] as const;

function resolveAllowedPreEnvelopedTags(params: {
  senderId: string;
  kind: string;
  payload: Record<string, unknown>;
}): readonly string[] | null {
  const { senderId, kind, payload } = params;
  const isExternal =
    kind === 'external' ||
    kind.startsWith('external.') ||
    kind.startsWith('watcher.') ||
    payload.external === true;
  if (isExternal) return null;
  if (payload.cc === true) return null;
  if (kind === 'dream' || payload.dream === true || senderId.startsWith('dream-')) return null;

  const isOwner =
    isOwnerInboxMessage({ senderId, kind }) ||
    ((kind === 'input' || kind === 'user' || kind === '') && isTrustedOwnerSenderId(senderId));
  if (isOwner) return OWNER_PRE_ENVELOPED_TAGS;

  const isTrustedSystemSender =
    senderId === '' || senderId === 'system' || senderId === 'kernel' || senderId === 'harness';
  const isAgentWait =
    kind === 'wait.satisfied' &&
    ((typeof payload.waitKind === 'string' && payload.waitKind.trim() === 'agent') ||
      (typeof payload.targetKind === 'string' && payload.targetKind.trim() === 'agent'));
  if (isTrustedSystemSender && !isAgentWait) {
    return SYSTEM_PRE_ENVELOPED_TAGS;
  }

  if (isSyntheticInboxKind(kind) && isTrustedOwnerSenderId(senderId)) {
    return SYSTEM_PRE_ENVELOPED_TAGS;
  }

  return null;
}

export function formatHydratedUserEntryContent(
  entryId: string,
  entryKind: string,
  text: string,
  senderId?: string | null,
  opts?: {
    actor?: Pick<ActorRecord, 'id' | 'kind' | 'parentId' | 'projectId'> | null;
    store?: ReadOnlyLocalStore | null;
    inboxKind?: string | null;
    refId?: string | null;
    createdAt?: number | null;
    deliverAt?: number | null;
    dedupKey?: string | null;
    payload?: Record<string, unknown> | null;
    workerCtx?: string | null;
    targetActorId?: string | null;
    env?: NodeJS.ProcessEnv;
    allowPreEnveloped?: boolean;
  },
): string {
  const cleanId = entryId.trim();
  if (!cleanId) return text;
  const effectiveSender = (senderId ?? 'user').trim();
  const effectiveKind = (opts?.inboxKind ?? (entryKind.trim() || 'user_message')).trim();
  const effectivePayload = opts?.payload ?? {};
  if (opts?.allowPreEnveloped !== false) {
    const allowedTags = resolveAllowedPreEnvelopedTags({
      senderId: effectiveSender,
      kind: effectiveKind,
      payload: effectivePayload,
    });
    if (allowedTags && isAlreadyChannelEnveloped(text, allowedTags)) {
      return text;
    }
  }
  return formatChannelEnvelope(
    {
      id: cleanId,
      targetActorId: opts?.targetActorId ?? opts?.actor?.id ?? null,
      senderId: effectiveSender,
      kind: effectiveKind,
      refId: opts?.refId ?? null,
      createdAt: opts?.createdAt,
      deliverAt: opts?.deliverAt,
      dedupKey: opts?.dedupKey ?? null,
      payload: effectivePayload,
    },
    text,
    {
      actor: opts?.actor,
      store: opts?.store,
      dbPath: opts?.store?.dbPath,
      env: opts?.env,
      messageId: cleanId,
      workerCtx: opts?.workerCtx,
    },
  );
}

export function hydrateTurnContext(params: {
  trace?: TurnTrace;
  store: ReadOnlyLocalStore;
  actorId: string;
  peekedInbox: readonly InboxRecord[];
  // Rehydration can have an empty inbox. Keep the original turn's chat selection.
  hiddenStopEntryIds?: Set<string>;
  readTraceBodies: Record<string, { text: string; expired: boolean }>;
  env?: NodeJS.ProcessEnv;
}): {
  modelMessages: ModelMessage[];
  viewMetaSnapshots: ViewMetaSnapshot[];
  pendingInboxPersist: PendingInboxPersist[];
  hiddenStopEntryIds: Set<string>;
  snapshot: ActorContextSnapshot;
} {
  const { store, actorId, peekedInbox, readTraceBodies, env } = params;
  const embedResolver = createStoreEmbedResolver(store, { viewerActorId: actorId, env });
  const modelMessages: ModelMessage[] = [];
  const viewMetaSnapshots: ViewMetaSnapshot[] = [];
  const pendingInboxPersist: PendingInboxPersist[] = [];
  const hiddenStopEntryIds = params.hiddenStopEntryIds ?? new Set<string>();
  const readValidTraceText = (traceRef: string | null): string | null => {
    if (!traceRef) return null;
    const body = store.traces.readBody(traceRef);
    return !body.corrupt && !body.expired && body.text.length > 0 ? body.text : null;
  };

  const snapshot = store.withReadSnapshot(() => {
    const actor = store.actors.get(actorId) ?? null;
    const activeView = store.view.entries(actorId, true);
    const captured = store.readActorContextSnapshot(actorId);
    const existingViewEntryIds = new Set(activeView.map((ve) => ve.entryId));
    store.messages.prefetch(existingViewEntryIds);
    const retries = new Map(peekedInbox.filter(item => item.senderId === 'user' && item.kind === 'user_message' && item.payload.discovery)
      .map(item => [`inbox:${actorId}:${item.seq}`, item]));
    const stopped = new Set<string>();
    for (const item of peekedInbox) {
      if (item.senderId === 'user' && typeof item.payload.stopDiscoveryId === 'string') stopped.add(item.payload.stopDiscoveryId);
    }
    const threads = params.hiddenStopEntryIds ? null : groupOwnerThreads(peekedInbox);
    const otherChatSeqs: number[] = [];
    for (const entry of activeView) {
      if (entry.entryKind !== 'user') continue;
      const meta = store.messages.get(entry.entryId)?.meta;
      if (meta?.senderId === 'user' && typeof meta.stopDiscoveryId === 'string') stopped.add(meta.stopDiscoveryId);
      if (threads && typeof meta?.inboxSeq === 'number' &&
          !threads.has(typeof meta.refId === 'string' ? meta.refId : null)) {
        otherChatSeqs.push(meta.inboxSeq);
      }
    }
    // Keep stopped history active for follow-ups in its own chat.
    // A sibling resuming the same turn must still see its committed tool steps.
    for (const { seq, turnId } of store.inbox.conversationStops(actorId, otherChatSeqs)) {
      hiddenStopEntryIds.add(`inbox:${actorId}:${seq}`);
      const partial = `msg:${turnId}:partial`;
      if (existingViewEntryIds.has(partial)) hiddenStopEntryIds.add(partial);
    }
    const visible = new Map<string, string>();
    const embedState = createEmbedExpansionState({ visible });
    const expandNote = (text: string, id: string, kind: string) => {
      const result = expandEmbeds(neutralizeHandoffBody(text), embedResolver, { state: embedState });
      if (result.stats.references.length) params.trace?.expansion(id, kind, text, result);
      return result.text;
    };
    const rawViewEntries: RawViewMessageEntry[] = [];
    for (const ve of activeView) {
      const msg = store.messages.get(ve.entryId);
      // A hidden partial can still carry the actor's frozen session head.
      viewMetaSnapshots.push({
        entryId: ve.entryId, entryKind: ve.entryKind, kind: msg?.kind ?? null, meta: msg?.meta ?? null,
      });
      if (hiddenStopEntryIds.has(ve.entryId)) continue;
      const isCompactOrNoteOrSystem =
        ve.entryKind === 'compact' || ve.entryKind === 'note' || msg?.role === 'system';
      const isAssistant = ve.entryKind === 'assistant' || msg?.role === 'assistant';
      const isTool = ve.entryKind === 'tool' || msg?.role === 'tool' || msg?.kind === 'tool';
      const traceRef = ve.traceId ?? msg?.traceId ?? null;
      let text = '';
      let hydratedFromTrace = false;
      if (isTool) {
        // Prefer persisted msg.summary so Turn N+1 stays byte-identical to Turn N (preserving KV prefix cache).
        if (typeof msg?.summary === 'string' && msg.summary.length > 0) {
          text = msg.summary;
        } else if (typeof msg?.meta?.content === 'string' && msg.meta.content.length > 0) {
          text = msg.meta.content;
        } else {
          const traced = readValidTraceText(traceRef);
          if (traced !== null) { text = traced; hydratedFromTrace = true; }
        }
      } else {
        const traced = readValidTraceText(traceRef);
        if (traced !== null) { text = traced; hydratedFromTrace = true; }
        if (!text && typeof msg?.meta?.content === 'string') text = msg.meta.content;
        if (!text && msg?.summary) text = msg.summary;
      }
      if (hydratedFromTrace && isTool && Array.isArray(msg?.meta?.midTurnUserUpdates) && msg.meta.midTurnUserUpdates.length > 0) {
        const updates = (msg.meta.midTurnUserUpdates as Array<Record<string, unknown>>)
          .filter(
            (u): u is Record<string, unknown> & { seq: number; text: string } =>
              !!u && typeof u === 'object' && typeof u.seq === 'number' && typeof u.text === 'string',
          )
          .map((u) => {
            const rawPayload =
              u.payload && typeof u.payload === 'object' && !Array.isArray(u.payload)
                ? { ...(u.payload as Record<string, unknown>) }
                : {};
            if (typeof u.issueId === 'string' && u.issueId.trim() && !rawPayload.issueId) {
              rawPayload.issueId = u.issueId.trim();
            }
            return {
              id: typeof u.id === 'string' ? u.id : undefined,
              seq: u.seq,
              targetActorId: typeof u.targetActorId === 'string' ? u.targetActorId : actorId,
              senderId: typeof u.senderId === 'string' ? u.senderId : 'user',
              inboxKind: typeof u.inboxKind === 'string' ? u.inboxKind : 'user_message',
              refId: typeof u.refId === 'string' ? u.refId : null,
              createdAt: typeof u.createdAt === 'number' ? u.createdAt : (msg?.createdAt ?? ve.createdAt),
              ...(Object.keys(rawPayload).length > 0 ? { payload: rawPayload } : {}),
              text: u.text,
              actor,
            };
          });
        if (updates.length > 0) {
          const noteText = formatMidTurnUserUpdateNote(updates);
          if (noteText && !text.includes(noteText)) text = text ? `${text}\n\n${noteText}` : noteText;
        }
      }

      const hasAttachments = Array.isArray(msg?.meta?.attachments) && msg.meta.attachments.length > 0;
      const senderId = typeof msg?.meta?.senderId === 'string' ? msg.meta.senderId : undefined;
      const inboxKind = typeof msg?.meta?.inboxKind === 'string' ? msg.meta.inboxKind : undefined;
      const refId = typeof msg?.meta?.refId === 'string' ? msg.meta.refId : null;
      const entryCreatedAt =
        typeof msg?.meta?.inboxCreatedAt === 'number'
          ? msg.meta.inboxCreatedAt
          : (msg?.createdAt ?? ve.createdAt);
      const deliverAt = typeof msg?.meta?.inboxDeliverAt === 'number' ? msg.meta.inboxDeliverAt : null;
      const dedupKey = typeof msg?.meta?.inboxDedupKey === 'string' ? msg.meta.inboxDedupKey : null;
      const payloadMeta =
        msg?.meta?.inboxPayloadMeta && typeof msg.meta.inboxPayloadMeta === 'object' && !Array.isArray(msg.meta.inboxPayloadMeta)
          ? (msg.meta.inboxPayloadMeta as Record<string, unknown>)
          : undefined;
      const effectivePayloadMeta =
        hasAttachments && (!payloadMeta || payloadMeta.attachments === undefined)
          ? { ...(payloadMeta ?? {}), attachments: msg!.meta.attachments }
          : payloadMeta;
      const hasPayloadMedia = Boolean(
        hasAttachments ||
          (effectivePayloadMeta &&
            ((Array.isArray(effectivePayloadMeta.attachments) && effectivePayloadMeta.attachments.length > 0) ||
              (Array.isArray(effectivePayloadMeta.images) && effectivePayloadMeta.images.length > 0) ||
              (Array.isArray(effectivePayloadMeta.files) && effectivePayloadMeta.files.length > 0))),
      );
      const workerCtx = typeof msg?.meta?.workerCtx === 'string' ? msg.meta.workerCtx : undefined;
      const persistedRenderedEnvelope =
        typeof msg?.meta?.renderedEnvelope === 'string' && msg.meta.renderedEnvelope.length > 0
          ? msg.meta.renderedEnvelope
          : undefined;
      const retry = retries.get(ve.entryId);
      if (!retry && senderId === 'user' && inboxKind === 'user_message') text += discoveryHistory(msg?.meta?.discovery, stopped);
      const hydratedText = retry ? formatChannelEnvelope(retry, text, { actor, store, env }) :
        !isCompactOrNoteOrSystem && !isAssistant && !isTool && (text.length > 0 || hasPayloadMedia || persistedRenderedEnvelope !== undefined)
          ? (persistedRenderedEnvelope ??
              formatHydratedUserEntryContent(ve.entryId, ve.entryKind, text, senderId, {
                actor,
                store,
                env,
                inboxKind,
                refId,
                createdAt: entryCreatedAt,
                deliverAt,
                dedupKey,
                payload: effectivePayloadMeta,
                workerCtx,
                targetActorId: actorId,
              }))
          : text;

      // A retained report can be reduced to a receipt by either the single
      // report valve or the batch budget. Compare its rendering to the source
      // on lookup, since even the persisted summary can be a preview.
      if (ve.entryKind !== 'compact' && hydratedText && msg?.meta?.zeroDeliveryGuard !== true) {
        visible.set(ve.entryId, hydratedText);
      }
      rawViewEntries.push({
        entryId: ve.entryId,
        entryKind: ve.entryKind,
        role: msg?.role ?? null,
        text: hydratedText,
        createdAt: msg?.createdAt ?? ve.createdAt,
        meta: msg?.meta ?? null,
      });
    }
    // A note can refer forward to a kept entry, so defer expansion until
    // all visible bodies (including legacy entries without envelopes) are known.
    for (const entry of rawViewEntries) {
      if (entry.entryKind !== 'note' && entry.entryKind !== 'compact') continue;
      const msg = entry.entryKind === 'compact' ? store.messages.get(entry.entryId) : undefined;
      const siblings = msg ? readCompactSiblings(store, actorId, msg, existingViewEntryIds) : [];
      entry.text = [
        ...siblings.map(s => expandNote(s.raw, s.entry.entryId, entry.entryKind)),
        expandNote(entry.text, entry.entryId, entry.entryKind),
      ].join('\n\n');
    }
    modelMessages.push(...hydrateViewEntriesToModelMessages(rawViewEntries, text => {
      params.trace?.handoff(text);
    }, captured.compactBoundaryId));
    // A pre-compact cold hydration historically re-expanded tiny retained
    // entries when quoting them as ordinary inbox text. Keep that boundary
    // while resumed/compacted turns share the active view's full visibility
    // map, seen-set, and remaining byte budget.
    embedState.visible = captured.compactBoundaryId === 'genesis'
      ? new Map([...visible].filter(([, body]) => body.length >= 1_024))
      : visible;
    const batchStart = modelMessages.length;
    const batchItems: InboxRecord[] = [];

    for (const item of peekedInbox) {
      const refIds: string[] = [];
      if (item.refId) refIds.push(item.refId);
      if (Array.isArray(item.payload.refs)) {
        for (const r of item.payload.refs) if (typeof r === 'string') refIds.push(r);
      }
      for (const refId of refIds) {
        const body = store.traces.readBody(refId);
        readTraceBodies[refId] = { text: body.text, expired: body.expired };
      }
      const inboxEntryId = `inbox:${actorId}:${item.seq}`;
      if (!existingViewEntryIds.has(inboxEntryId)) {
        const effectiveExpandedText = expandInboxText(item, createStoreEmbedResolver(store, {
          viewerActorId: actorId, source: item, env,
        }), params.trace, embedState);
        existingViewEntryIds.add(inboxEntryId);
        // Persist the rendering policy only on new images. Unversioned history must
        // keep sending its original pixels, even after an upgrade or a restart.
        const attachments = resolveInboxAttachments(item, { dbPath: store.dbPath, env, actor })?.map(att =>
          att && (!att.type || att.type === 'image') && (!att.kind || att.kind === 'image')
            ? { ...att, imageProfile: 'screen-v2' as const } : att);
        const hasAttachments = Boolean(attachments && attachments.length > 0);
        const hasPayloadMedia = Boolean(
          hasAttachments ||
            (Array.isArray(item.payload.images) && item.payload.images.length > 0) ||
            (Array.isArray(item.payload.files) && item.payload.files.length > 0),
        );
        const rawWaitKind =
          typeof item.payload.waitKind === 'string' && item.payload.waitKind.trim()
            ? item.payload.waitKind.trim()
            : typeof item.payload.targetKind === 'string' && item.payload.targetKind.trim()
              ? item.payload.targetKind.trim()
              : '';
        const waitTargetId =
          item.kind === 'wait.satisfied' && rawWaitKind === 'agent'
            ? (typeof item.payload.targetId === 'string' && item.payload.targetId.trim()
                ? item.payload.targetId.trim()
                : typeof item.payload.targetActorId === 'string' && item.payload.targetActorId.trim()
                  ? item.payload.targetActorId.trim()
                  : (item.refId?.trim() || item.senderId || ''))
            : '';
        const workerSenderId = waitTargetId || item.senderId;
        const senderActor = workerSenderId ? store.actors.get(workerSenderId) : undefined;
        const shouldSnapshotWorker = Boolean(
          waitTargetId ||
            item.kind === 'worker_completed' ||
            (senderActor &&
              (senderActor.kind === 'worker' || (actor && senderActor.parentId === actor.id)) &&
              workerSenderId !== actor?.parentId),
        );
        const workerSnap = shouldSnapshotWorker
          ? snapshotWorkerTelemetry(workerSenderId, store, { payload: item.payload, dbPath: store.dbPath, env })
          : null;
        const hydratedInboxText =
          effectiveExpandedText.length > 0 || hasPayloadMedia
            ? formatChannelEnvelope(item, effectiveExpandedText, {
                actor,
                store,
                dbPath: store.dbPath,
                env,
                messageId: inboxEntryId,
                workerCtx: workerSnap?.ctx,
              })
            : effectiveExpandedText;
        const renderedWorkerAttrs = !workerSnap ? extractWorkerAttrsFromEnvelope(hydratedInboxText) : null;
        const persistedWorkerCtx = workerSnap?.ctx ?? renderedWorkerAttrs?.ctx;
        modelMessages.push({
          role: 'user', content: hydratedInboxText, ...(hasAttachments ? { attachments } : {}),
        });
        batchItems.push(item);
        const inboxPayloadMeta = pickInboxEnvelopePayloadMeta(item.payload);
        pendingInboxPersist.push({
          id: inboxEntryId, text: effectiveExpandedText,
          originalText: extractInboxPayloadText(item.payload),
          tokenCount: Math.ceil(Buffer.byteLength(effectiveExpandedText, 'utf8') / 4),
          seq: item.seq, senderId: item.senderId, inboxKind: item.kind, refId: item.refId,
          createdAt: item.createdAt,
          deliverAt: item.deliverAt,
          dedupKey: item.dedupKey,
          ...(inboxPayloadMeta ? { inboxPayloadMeta } : {}),
          ...(persistedWorkerCtx ? { workerCtx: persistedWorkerCtx } : {}),
          ...(hydratedInboxText.length > 0 && !item.payload.discovery ? { renderedEnvelope: hydratedInboxText } : {}),
          ...(hasAttachments ? { attachments } : {}),
        });
      }
    }

    const rendered = modelMessages.slice(batchStart).map(message => String(message.content));
    budgetInboxBatch(batchItems, rendered).forEach((part, i) => {
      params.trace?.received(batchItems[i]!, part);
      if (part === rendered[i]) return;
      modelMessages[batchStart + i]!.content = part;
      pendingInboxPersist[i]!.renderedEnvelope = part;
      pendingInboxPersist[i]!.tokenCount = estimateTokens(part);
    });

    return captured;
  });

  return { modelMessages, viewMetaSnapshots, pendingInboxPersist, hiddenStopEntryIds, snapshot };
}

export function appendPendingInboxStepEntries(
  pendingInboxPersist: readonly PendingInboxPersist[],
  stepMessages: BoundaryMessageInput[],
  stepViewEntries: BoundaryViewEntryInput[],
  nextViewPos: number,
): number {
  let pos = nextViewPos;
  for (const u of pendingInboxPersist) {
    // Keep the full payload for pending compact replay, but never persist it
    // as a live envelope that would restart discovery on every follow-up.
    const { discovery, stopDiscoveryId, ...otherMeta } = u.inboxPayloadMeta ?? {};
    stepMessages.push({
      id: u.id, role: 'user', kind: 'user', summary: u.text, tokenCount: u.tokenCount,
      meta: {
        inboxSeq: u.seq, senderId: u.senderId, inboxKind: u.inboxKind,
        ...(u.refId ? { refId: u.refId } : {}),
        ...(u.originalText !== undefined && u.originalText !== u.text ? { inboxOriginalText: u.originalText } : {}),
        ...(typeof u.createdAt === 'number' ? { inboxCreatedAt: u.createdAt } : {}),
        ...(typeof u.deliverAt === 'number' ? { inboxDeliverAt: u.deliverAt } : {}),
        ...(u.dedupKey ? { inboxDedupKey: u.dedupKey } : {}),
        ...(Object.keys(otherMeta).length ? { inboxPayloadMeta: otherMeta } : {}),
        ...(discovery ? { discovery } : {}),
        ...(stopDiscoveryId ? { stopDiscoveryId } : {}),
        ...(u.workerCtx ? { workerCtx: u.workerCtx } : {}),
        ...(u.renderedEnvelope ? { renderedEnvelope: u.renderedEnvelope } : {}),
        ...(u.attachments && u.attachments.length > 0 ? { attachments: u.attachments } : {}),
      },
    });
    stepViewEntries.push({
      entryId: u.id, entryKind: 'user', position: pos++, active: true, tokenCount: u.tokenCount,
    });
  }
  return pos;
}

function reconcilePendingInboxStepViewEntries(params: {
  store: ReadOnlyLocalStore;
  actorId: string;
  pendingInboxPersist: readonly PendingInboxPersist[];
  preStepCompactId: string;
  stepViewEntries: BoundaryViewEntryInput[];
}): boolean {
  const postStepCompactId = findLatestCompactId(params.store, params.actorId);
  const compactedByTool = Boolean(
    postStepCompactId && postStepCompactId !== 'genesis' && postStepCompactId !== params.preStepCompactId,
  );
  if (params.pendingInboxPersist.length === 0) return compactedByTool;
  const pendingIds = new Set(params.pendingInboxPersist.map((u) => u.id));
  const existingViewIds = compactedByTool
    ? null
    : new Set(params.store.view.entries(params.actorId, false).map((ve) => ve.entryId));
  for (let i = params.stepViewEntries.length - 1; i >= 0; i -= 1) {
    const entryId = params.stepViewEntries[i]!.entryId;
    if (pendingIds.has(entryId) && (compactedByTool || existingViewIds!.has(entryId))) {
      params.stepViewEntries.splice(i, 1);
    }
  }
  return compactedByTool;
}

/**
 * Reconcile a pi-core step after `executeStepToolCalls` ONLY when a tool executed `ctx compact`
 * proven by Kernel's authoritative `(turnId, leaseEpoch)` receipt on the compact message row:
 * - Any external compaction lacking this lease's receipt is NEVER misclassified as `compactedByTool`,
 *   ensuring it flows into Kernel's `BoundaryStale(context_generation_changed)` reconciliation path.
 */
export function reconcilePostToolStepCompaction(params: {
  store: ReadOnlyLocalStore;
  actorId: string;
  turnId: string;
  leaseEpoch?: number;
  hasToolCalls: boolean;
  pendingInboxPersist: readonly PendingInboxPersist[];
  preStepCompactId: string;
  preStepContextGeneration?: number;
  assistantStepMsg: BoundaryMessageInput;
  stepViewEntries: BoundaryViewEntryInput[];
}): { compactedByTool: boolean; postStepCompactId: string; postStepContextGeneration: number; postStepActorVersion: number } {
  const snap = params.store.readActorContextSnapshot(params.actorId);
  const postStepCompactId = snap.compactBoundaryId;
  const compactObservedChanged = Boolean(
    (params.preStepContextGeneration !== undefined &&
      snap.contextGeneration !== params.preStepContextGeneration) ||
      (postStepCompactId && postStepCompactId !== 'genesis' && postStepCompactId !== params.preStepCompactId),
  );
  const compactedByTool =
    params.hasToolCalls &&
    compactObservedChanged &&
    verifyAllCompactsSincePreBoundaryAreSelf({
      store: params.store,
      actorId: params.actorId,
      preBoundaryCompactId: params.preStepCompactId,
      preContextGeneration: params.preStepContextGeneration,
      targetCompactId: postStepCompactId,
      observedGeneration: snap.contextGeneration,
      turnId: params.turnId,
      leaseEpoch: params.leaseEpoch,
    });
  if (compactedByTool) {
    if (params.assistantStepMsg.meta) {
      params.assistantStepMsg.meta.compactedInTurn = true;
      params.assistantStepMsg.meta.compactBoundaryId = postStepCompactId;
      delete params.assistantStepMsg.meta.frozenHead;
    }
    params.stepViewEntries.length = 0;
  } else if (!compactObservedChanged) {
    reconcilePendingInboxStepViewEntries(params);
  }
  return { compactedByTool, postStepCompactId, postStepContextGeneration: snap.contextGeneration, postStepActorVersion: snap.actorVersion };
}

export function buildStepRequestMessages(
  baseMessages: readonly ModelMessage[],
  ...transientUserNotes: Array<string | null | undefined>
): ModelMessage[] {
  const out: ModelMessage[] = [...baseMessages];
  for (const note of transientUserNotes) {
    if (typeof note === 'string' && note.length > 0) out.push({ role: 'user', content: note, transient: true });
  }
  return out;
}

export function createApiView(hydrated: ReturnType<typeof hydrateTurnContext>) {
  return {
    pendingInboxPersist: hydrated.pendingInboxPersist,
    hiddenStopEntryIds: hydrated.hiddenStopEntryIds,
    snapshot: hydrated.snapshot,
    nextViewPos: hydrated.snapshot.viewWatermarkPos + 1,
    actorSyncSeq: hydrated.snapshot.actorVersion,
    unsampledMidTurnUpdates: [] as MidTurnInjectedUpdateInfo[],
    autoCompactCount: 0,
    compactNoteId: undefined as string | undefined,
  };
}

export function estHeadTokens(messages: readonly ModelMessage[], head: FrozenHead) {
  return estimateRequestTokens({ model: head.spec.model, system: head.system, messages: [...messages], tools: head.tools });
}
