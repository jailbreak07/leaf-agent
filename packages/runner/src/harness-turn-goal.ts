import type { TurnTrace } from './turn-trace.ts';
// Inbox goal/body extraction and drained-batch prompt assembly for @leaf/runner's
// unified harness-turn-runner (extracted to keep harness-turn-runner.ts well below 800 LOC).

import {
  compactInboxMeta,
  extractInboxPayloadText,
  normalizePolicyRoleName,
  normalizePolicySandboxMode,
  type PolicyRoleName,
  type PolicySandboxMode,
} from '../../platform/src/index.ts';
import { createStoreEmbedResolver } from '../../store/src/embed-resolver.ts';
import { safeParseJson } from '../../store/src/json.ts';
import { formatInboxBody } from './inbox-attachments.ts';
import { budgetInboxBatch, formatIssueRevisitText, WORKER_REPORT_OVERFLOW_THRESHOLD_CHARS, wrapChannelBody } from './harness-inbox-format.ts';
import { normalizeAgyEffort, type AgyEffortLevel } from './harness-turn-helpers.ts';
import { createEmbedExpansionState, expandEmbeds, type EmbedExpansionState, type EmbedResolver } from './pi-core/embed.ts';
import { estimateTokens } from './pi-core/freeze.ts';
import { asObj } from './runner-primitives.ts';
import type { ActorRecord, InboxRecord, ReadOnlyLocalStore } from './store-ro.ts';

export interface DelegateExecutionOptions {
  readonly subagents?: boolean;
  readonly effort?: AgyEffortLevel;
  readonly timeoutMs?: number;
  readonly role?: PolicyRoleName;
  readonly sandboxMode?: PolicySandboxMode;
}

function parseDelegateOptionsPayload(payload: Record<string, unknown> | null | undefined): DelegateExecutionOptions {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const subagents = typeof payload.subagents === 'boolean' ? payload.subagents : undefined;
  const effort = normalizeAgyEffort(payload.effort);
  const rawTimeout = payload.timeoutMs;
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.floor(rawTimeout)
      : undefined;
  const role = normalizePolicyRoleName(payload.role);
  const sandboxMode = normalizePolicySandboxMode(payload.sandboxMode);
  return {
    ...(subagents !== undefined ? { subagents } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(sandboxMode !== undefined ? { sandboxMode } : {}),
  };
}

function isAuthoritativeDelegateProvisioner(
  senderId: string | null | undefined,
  actorId: string,
  store?: Pick<ReadOnlyLocalStore, 'actors'> | null,
): boolean {
  const s = typeof senderId === 'string' ? senderId.trim() : '';
  if (!s) return true;
  if (s === actorId) return false;
  const lower = s.toLowerCase();
  if (lower.startsWith('del-') || lower.startsWith('dream-')) return false;
  const senderRow = store?.actors?.get(s);
  if (senderRow) {
    const k = senderRow.kind?.trim().toLowerCase();
    if (k && k !== 'root') return false;
  }
  return true;
}

/**
 * Resolves persistent Turn-1 delegate execution options (`subagents`, `effort`, `timeoutMs`)
 * from authoritative `delegate`/`goal` inbox rows, checking `peekedInbox` first and falling back
 * to `store.db` so Turn 2+ follow-ups preserve the worker's configured native options.
 */
export function resolveDelegateExecutionOptions(
  actor: Pick<ActorRecord, 'id'>,
  peekedInbox: readonly InboxRecord[],
  store?: Pick<ReadOnlyLocalStore, 'db' | 'actors'> | null,
): DelegateExecutionOptions {
  for (let i = peekedInbox.length - 1; i >= 0; i--) {
    const item = peekedInbox[i]!;
    const kind = item.kind?.trim().toLowerCase();
    if (kind !== 'delegate' && kind !== 'goal') continue;
    if (!isAuthoritativeDelegateProvisioner(item.senderId, actor.id, store)) continue;
    return parseDelegateOptionsPayload(item.payload);
  }
  const db = store?.db;
  if (!db || typeof db.prepare !== 'function') return {};
  try {
    const rows = db
      .prepare(
        `SELECT sender_id, payload FROM inbox
         WHERE target_actor_id = ?
           AND LOWER(kind) IN ('delegate', 'goal')
           AND (sender_id IS NULL OR sender_id != ?)
           AND NOT EXISTS (
             SELECT 1 FROM actors sa
             WHERE sa.id = inbox.sender_id AND LOWER(sa.kind) != 'root'
           )
         ORDER BY seq DESC
         LIMIT 20`,
      )
      .all(actor.id, actor.id) as Array<{ sender_id?: string | null; payload?: string }>;
    for (const row of rows) {
      if (!isAuthoritativeDelegateProvisioner(row?.sender_id, actor.id, store)) continue;
      if (typeof row?.payload !== 'string') continue;
      return parseDelegateOptionsPayload(asObj(safeParseJson(row.payload)));
    }
  } catch {
    // Best-effort DB lookup
  }
  return {};
}

export { extractInboxPayloadText };

export interface PendingInboxPersistEntry {
  readonly discovery?: unknown;
  readonly stopDiscoveryId?: unknown;
  readonly id: string;
  readonly text: string;
  readonly originalText?: string;
  readonly tokenCount: number;
  readonly seq: number;
  readonly senderId: string;
  readonly inboxKind: string;
  readonly refId: string | null;
  readonly createdAt?: number;
  readonly deliverAt?: number;
  readonly payloadMeta?: Record<string, unknown>;
}

export function expandInboxText(
  item: InboxRecord,
  resolver: EmbedResolver,
  trace?: TurnTrace,
  state?: EmbedExpansionState,
): string {
  // Revisit excerpts quote existing issue text. Do not expand its links into
  // full documents, including in persisted history and compact input.
  if (item.kind === 'issue.revisit' && item.senderId === 'harness') {
    return formatIssueRevisitText(item.payload) || extractInboxPayloadText(item.payload);
  }
  const original = extractInboxPayloadText(item.payload);
  const expanded = expandEmbeds(original, resolver, state ? { state } : {});
  if (state && item.senderId !== 'user') {
    for (const ref of expanded.stats.references) {
      if (ref.status === 'expanded' || ref.status === 'truncated') (state.foldable ??= new Set()).add(ref.id);
    }
  }
  trace?.expansion(`inbox:${item.targetActorId}:${item.seq}`, item.kind, original, expanded, item.senderId);
  return expanded.text;
}

/**
 * Expands embeds, reads trace refs (native mode), and formats a drained batch of inbox records
 * into prompt fragments and pending history persistence entries.
 */
export function collectHarnessTurnInboxBatch(opts: {
  readonly actor: ActorRecord;
  readonly peekedInbox: readonly InboxRecord[];
  readonly isDelegate: boolean;
  readonly store: ReadOnlyLocalStore;
  readonly existingViewIds: Set<string>;
  readonly trace?: TurnTrace;
  readonly readTraceBodies: Record<string, { text: string; expired: boolean }>;
  readonly dbPath?: string;
  readonly env: NodeJS.ProcessEnv;
  /** Shared across every inbox item in this batch. */
  readonly embedState?: EmbedExpansionState;
}): {
  readonly inboxPromptParts: string[];
  readonly pendingInboxPersist: PendingInboxPersistEntry[];
} {
  const { actor, peekedInbox, isDelegate, store, existingViewIds, readTraceBodies, dbPath, env } = opts;
  const inboxPromptParts: string[] = [];
  const pendingInboxPersist: PendingInboxPersistEntry[] = [];
  const persistIndexByItem = new Map<number, number>();
  // On a resumed session inspect only referenced entries. IDs alone do not
  // distinguish a complete report from a preview, folded receipt or stale trace.
  const visible = new Map<string, string>();
  const embedState = opts.embedState ?? createEmbedExpansionState({ visible });
  const retained = new Set(existingViewIds);

  for (let idx = 0; idx < peekedInbox.length; idx += 1) {
    const item = peekedInbox[idx]!;
    if (!isDelegate) {
      const refs = [
        ...(item.refId ? [item.refId] : []),
        ...(Array.isArray(item.payload.refs)
          ? item.payload.refs.filter((r): r is string => typeof r === 'string')
          : []),
      ];
      for (const refId of refs) {
        const b = store.traces.readBody(refId);
        readTraceBodies[refId] = { text: b.text, expired: b.expired };
      }
    }
    const resolver = createStoreEmbedResolver(store, { viewerActorId: actor.id, source: item, env });
    const expandedRaw = expandInboxText(item, {
      resolve(id) {
        const target = resolver.resolve(id);
        if (!opts.embedState && target && retained.has(target.id) && !visible.has(target.id)) {
          const entry = store.messages.get(target.id);
          if (entry && !entry.meta.zeroDeliveryGuard && !entry.meta.systemPin) {
            const rendered = entry.meta.renderedEnvelope ?? entry.meta.content ?? entry.summary;
            if (typeof rendered === 'string' && rendered.length >= 1_024) visible.set(target.id, rendered);
          }
        }
        return target;
      },
    }, opts.trace, embedState);
    const options = { actor, store, dbPath: dbPath ?? store.dbPath, env };
    const body = formatInboxBody(item.payload, expandedRaw, options);
    inboxPromptParts.push(wrapChannelBody(item, body, options));
    const inboxEntryId = `inbox:${actor.id}:${item.seq}`;
    if (!existingViewIds.has(inboxEntryId)) {
      existingViewIds.add(inboxEntryId);
      persistIndexByItem.set(idx, pendingInboxPersist.length);
      pendingInboxPersist.push({
        id: inboxEntryId,
        text: body,
        originalText: extractInboxPayloadText(item.payload),
        ...(item.senderId === 'user' && item.kind === 'user_message'
          ? { discovery: item.payload.discovery, stopDiscoveryId: item.payload.stopDiscoveryId } : {}),
        tokenCount: Math.ceil(Buffer.byteLength(body, 'utf8') / 4),
        seq: item.seq,
        senderId: item.senderId,
        inboxKind: item.kind,
        refId: item.refId,
        payloadMeta: compactInboxMeta(item.payload, item.refId),
        createdAt: item.createdAt,
        deliverAt: item.deliverAt,
      });
    }
  }

  const parts = budgetInboxBatch(peekedInbox, inboxPromptParts);
  parts.forEach((text, i) => {
    opts.trace?.received(peekedInbox[i]!, text);
    const persistIdx = persistIndexByItem.get(i);
    if (persistIdx !== undefined) {
      const valved = actor.kind === 'root' && text.startsWith('<ch:worker ') &&
        pendingInboxPersist[persistIdx]!.text.length > WORKER_REPORT_OVERFLOW_THRESHOLD_CHARS;
      if (text === inboxPromptParts[i] && !valved) return;
      pendingInboxPersist[persistIdx] = {
        ...pendingInboxPersist[persistIdx]!,
        tokenCount: estimateTokens(text),
        payloadMeta: { ...pendingInboxPersist[persistIdx]!.payloadMeta, renderedEnvelope: text },
      };
    }
  });
  return { inboxPromptParts: parts, pendingInboxPersist };
}
