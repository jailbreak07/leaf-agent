import type { TurnTrace } from './turn-trace.ts';
// Configurable, protocol-safe mid-turn step inbox draining for @leaf/runner.
//
// Safety invariant:
// - Default mode is `'off'` (zero mid-turn inbox drain; messages wait for the next turn).
// - When opted in via `'tool_result_note'` (Gateway `settings.json` / `RunnerLoopConfig`),
//   newly arrived user/parent inbox messages are persisted durably in `messages_meta`, marked drained
//   atomically inside the step's `boundary.commit` (preventing double-delivery on the next turn),
//   and appended as a source-based `<ch:owner ...>` / `<ch:parent ...>` envelope INSIDE the last `tool_result` content.
// - Never inserts a raw `role: 'user'` message after `tool_result` (preserving strict
//   `tool_result -> assistant` alternation on all providers) and never mutates the frozen system prefix.

import type { BoundaryMessageInput } from '../../kernel/src/protocol/types.ts';
import {
  inboxCondition,
  inboxRequiredCapabilities,
  isOwnerInboxMessage,
  isTrustedOwnerSenderId,
  isTrustedRoutingInboxRow,
} from '../../platform/src/index.ts';
import { isDiscoveryRequest } from './discovery.ts';
import { extractInboxPayloadText } from './harness-turn-goal.ts';
import { formatChannelEnvelope, readRuntimeSettings } from './harness-turn-helpers.ts';
import { createStoreEmbedResolver } from '../../store/src/embed-resolver.ts';
import { createEmbedExpansionState, expandEmbeds } from './pi-core/embed.ts';
import type { ModelMessage } from './pi-core/provider.ts';
import type { ActorRecord, InboxRecord, ReadOnlyLocalStore } from './store-ro.ts';

export type MidTurnInjectMode = 'off' | 'tool_result_note';

export const DEFAULT_MID_TURN_INJECT_MODE: MidTurnInjectMode = 'off';

export function normalizeMidTurnInjectMode(raw: unknown): MidTurnInjectMode | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'off' || v === 'tool_result_note') return v;
  return undefined;
}

/**
 * Resolve effective mid-turn injection mode:
 *   explicit config > Gateway `settings.json` (`midTurnInjectMode` / `runner.midTurnInjectMode`)
 *   > env (`LEAF_MID_TURN_INJECT_MODE`) > `'off'`.
 */
export function resolveMidTurnInjectMode(
  opts: {
    explicit?: MidTurnInjectMode;
    settingsPath?: string;
    dbPath?: string;
    env?: NodeJS.ProcessEnv;
    settings?: Record<string, unknown>;
  } = {},
): MidTurnInjectMode {
  const explicit = normalizeMidTurnInjectMode(opts.explicit);
  if (explicit) return explicit;

  const env = opts.env ?? process.env;
  const settings =
    opts.settings ??
    readRuntimeSettings({
      settingsPath: opts.settingsPath,
      dbPath: opts.dbPath,
      env,
    });

  return (
    normalizeMidTurnInjectMode(settings.midTurnInjectMode) ??
    normalizeMidTurnInjectMode(settings['runner.midTurnInjectMode']) ??
    normalizeMidTurnInjectMode(env.LEAF_MID_TURN_INJECT_MODE) ??
    DEFAULT_MID_TURN_INJECT_MODE
  );
}

export function isMidTurnUserInboxItem(
  item: Pick<InboxRecord, 'senderId' | 'kind'>,
  actor?: Pick<ActorRecord, 'id' | 'kind' | 'parentId'> | null,
): boolean {
  if (isOwnerInboxMessage(item)) return true;
  if (
    (item.kind ?? '').trim().toLowerCase() === 'input' &&
    isTrustedOwnerSenderId(item.senderId)
  ) {
    return true;
  }
  if (
    actor &&
    actor.kind !== 'root' &&
    actor.parentId &&
    item.senderId === actor.parentId &&
    (item.kind === 'message' || item.kind === 'goal' || item.kind === 'delegate' || item.kind === 'issue_say')
  ) {
    return true;
  }
  return false;
}

export interface MidTurnUpdateEntry {
  id?: string;
  seq: number;
  targetActorId?: string;
  senderId: string;
  inboxKind?: string;
  refId?: string | null;
  createdAt?: number | null;
  payload?: Record<string, unknown> | null;
  text: string;
  actor?: Pick<ActorRecord, 'id' | 'kind' | 'parentId' | 'projectId'> | null;
}

export function formatMidTurnUserUpdateNote(
  updates: ReadonlyArray<MidTurnUpdateEntry>,
): string {
  return updates
    .map((u) =>
      formatChannelEnvelope(
        {
          id: u.id,
          seq: u.seq,
          targetActorId: u.targetActorId,
          senderId: u.senderId || 'user',
          kind: u.inboxKind ?? 'user_message',
          refId: u.refId ?? null,
          createdAt: u.createdAt,
          payload: u.payload ?? {},
        },
        u.text,
        { actor: u.actor },
      ),
    )
    .join('\n');
}

export interface MidTurnDrainParams {
  trace?: TurnTrace;
  mode?: MidTurnInjectMode;
  settingsPath?: string;
  dbPath?: string;
  env?: NodeJS.ProcessEnv;
  actorId: string;
  store: ReadOnlyLocalStore;
  seenInboxSeqs: Set<number>;
  modelMessages: ModelMessage[];
  stepMessages: BoundaryMessageInput[];
  readTraceBodies?: Record<string, { text: string; expired: boolean }>;
  maxDrain?: number;
}

export interface MidTurnInjectedUpdateInfo {
  id: string;
  seq: number;
  senderId: string;
  inboxKind: string;
  refId: string | null;
  createdAt: number;
  text: string;
  renderedEnvelope: string;
}

export interface MidTurnDrainResult {
  mode: MidTurnInjectMode;
  drainedSeqs: number[];
  injectedCount: number;
  attachedToToolId?: string;
  noteText?: string;
  injectedUpdates?: MidTurnInjectedUpdateInfo[];
}

interface PreparedMidTurnUpdate {
  id: string;
  seq: number;
  targetActorId: string;
  senderId: string;
  inboxKind: string;
  refId: string | null;
  createdAt: number;
  payload: Record<string, unknown>;
  text: string;
  originalText: string;
  tokenCount: number;
  actor?: ActorRecord | null;
}

/**
 * Drain newly arrived user/parent inbox messages after a step's tool calls finish and before the next
 * LLM step, attaching them cleanly as `<ch:owner>` / `<ch:parent>` envelopes inside the last `tool_result` content.
 */
export function drainMidTurnInboxIntoLastToolResult(
  params: MidTurnDrainParams,
): MidTurnDrainResult {
  const mode = resolveMidTurnInjectMode({
    explicit: params.mode,
    settingsPath: params.settingsPath,
    dbPath: params.dbPath,
    env: params.env,
  });

  if (mode !== 'tool_result_note') {
    return { mode: 'off', drainedSeqs: [], injectedCount: 0 };
  }

  const lastModelMsg = params.modelMessages.at(-1);
  if (!lastModelMsg || lastModelMsg.role !== 'tool') {
    return { mode, drainedSeqs: [], injectedCount: 0 };
  }

  let lastStepToolMsg: BoundaryMessageInput | undefined;
  for (let i = params.stepMessages.length - 1; i >= 0; i -= 1) {
    if (params.stepMessages[i]!.role === 'tool') {
      lastStepToolMsg = params.stepMessages[i];
      break;
    }
  }

  const prepared: PreparedMidTurnUpdate[] = [];
  const limit = Math.max(1, params.maxDrain ?? 32);
  params.store.withReadBatch(() => {
    const actor = params.store.actors.get(params.actorId) ?? null;
    const peeked = params.store.inbox.peek(params.actorId, limit);
    // A selection needs a fresh claim with its own cwd. Still deliver Stop during inventory.
    const inventory = actor?.kind === 'root' && peeked.some(item => params.seenInboxSeqs.has(item.seq) && isDiscoveryRequest(item));
    const fresh = peeked.filter(
      (item) => (!inventory || item.payload.stopDiscoveryId) &&
        !item.payload.discovery && !params.seenInboxSeqs.has(item.seq) && isMidTurnUserInboxItem(item, actor) &&
        // Tool-result notes are text-only. Keep image questions for the next user turn.
        !(Array.isArray(item.payload.images) && item.payload.images.length > 0) &&
        !(item.senderId === 'user' && item.kind === 'issue_say' && item.payload.taskCwd !== undefined) &&
        !(inboxRequiredCapabilities(item.payload).length &&
          isTrustedRoutingInboxRow(item.senderId, item.kind, params.store.actors.get(item.senderId)?.kind)),
    );
    if (fresh.length === 0) return;

    // The history is immutable. Check the resolved source against a delivered
    // body, never assume that an ID in a receipt represents the full target.
    const visible = new Map<string, string>();
    if (fresh.some(item => extractInboxPayloadText(item.payload).includes('![['))) {
      for (const { content } of params.modelMessages) {
        for (const match of content.matchAll(/(?:<|&lt;)(?:embed|sys|ch:[a-z]+) [^>]*?\bid="([^"]+)"/g)) {
          visible.set(match[1]!, content);
        }
      }
    }
    const embedState = createEmbedExpansionState({ visible });

    for (const item of fresh) {
      if (params.readTraceBodies) {
        const refIds: string[] = [];
        if (item.refId) refIds.push(item.refId);
        if (Array.isArray(item.payload.refs)) {
          for (const r of item.payload.refs) {
            if (typeof r === 'string') refIds.push(r);
          }
        }
        for (const refId of refIds) {
          const body = params.store.traces.readBody(refId);
          params.readTraceBodies[refId] = { text: body.text, expired: body.expired };
        }
      }

      const rawText = extractInboxPayloadText(item.payload);
      const expanded = expandEmbeds(rawText, createStoreEmbedResolver(params.store, {
        viewerActorId: params.actorId, source: item, env: params.env,
      }), { state: embedState });
      params.trace?.expansion(`inbox:${params.actorId}:${item.seq}`, item.kind, rawText, expanded, item.senderId);
      params.trace?.observeIssue(item);
      prepared.push({
        id: `inbox:${params.actorId}:${item.seq}`,
        seq: item.seq,
        targetActorId: params.actorId,
        senderId: item.senderId,
        inboxKind: item.kind,
        refId: item.refId,
        createdAt: item.createdAt,
        payload: item.payload,
        text: expanded.text,
        originalText: rawText,
        tokenCount: Math.ceil(Buffer.byteLength(expanded.text, 'utf8') / 4),
        actor,
      });
    }
  });

  if (prepared.length === 0) {
    return { mode, drainedSeqs: [], injectedCount: 0 };
  }

  const injectedUpdates: MidTurnInjectedUpdateInfo[] = prepared.map((u) => ({
    id: u.id,
    seq: u.seq,
    senderId: u.senderId,
    inboxKind: u.inboxKind,
    refId: u.refId,
    createdAt: u.createdAt,
    text: u.text,
    renderedEnvelope: formatMidTurnUserUpdateNote([u]),
  }));
  for (const update of injectedUpdates) {
    const entry = params.trace?.expansions.get(update.id);
    if (entry) entry.received = update.renderedEnvelope;
  }
  const noteText = injectedUpdates.map((u) => u.renderedEnvelope).join('\n');
  lastModelMsg.content = lastModelMsg.content
    ? `${lastModelMsg.content}\n\n${noteText}`
    : noteText;

  if (lastStepToolMsg) {
    const prevSummary = lastStepToolMsg.summary ?? '';
    lastStepToolMsg.summary = prevSummary ? `${prevSummary}\n\n${noteText}` : noteText;
    lastStepToolMsg.tokenCount = Math.ceil(Buffer.byteLength(lastStepToolMsg.summary, 'utf8') / 4);
    lastStepToolMsg.meta = {
      ...(lastStepToolMsg.meta ?? {}),
      midTurnUserUpdates: prepared.map((u) => {
        const issueId =
          typeof u.payload?.issueId === 'string' && u.payload.issueId.trim()
            ? u.payload.issueId.trim()
            : undefined;
        const preservedPayload: Record<string, unknown> = {};
        const condition = inboxCondition(u.payload);
        if (condition.timedOut) Object.assign(preservedPayload, condition, { _schedule: u.payload._schedule });
        if (issueId) preservedPayload.issueId = issueId;
        if (u.payload?.cc === true) preservedPayload.cc = true;
        return {
          id: u.id,
          seq: u.seq,
          targetActorId: u.targetActorId,
          senderId: u.senderId,
          inboxKind: u.inboxKind,
          ...(u.refId ? { refId: u.refId } : {}),
          ...(issueId ? { issueId } : {}),
          ...(Object.keys(preservedPayload).length > 0 ? { payload: preservedPayload } : {}),
          createdAt: u.createdAt,
          text: u.text,
        };
      }),
    };
  }

  const drainedSeqs: number[] = [];
  for (const u of prepared) {
    params.seenInboxSeqs.add(u.seq);
    drainedSeqs.push(u.seq);
    params.stepMessages.push({
      id: u.id,
      role: 'user',
      kind: 'user',
      summary: u.text,
      tokenCount: u.tokenCount,
      meta: {
        inboxSeq: u.seq,
        senderId: u.senderId,
        inboxKind: u.inboxKind,
        ...(u.refId ? { refId: u.refId } : {}),
        inboxCreatedAt: u.createdAt,
        ...(u.originalText !== u.text ? { inboxOriginalText: u.originalText } : {}),
        midTurnInjected: true,
        ...(lastStepToolMsg ? { midTurnInjectedIntoToolId: lastStepToolMsg.id } : {}),
      },
    });
  }

  return {
    mode,
    drainedSeqs,
    injectedCount: prepared.length,
    ...(lastStepToolMsg ? { attachedToToolId: lastStepToolMsg.id } : {}),
    noteText,
    injectedUpdates,
  };
}
