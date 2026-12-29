import { isTrustedOwnerSenderId } from './owner-inbox.ts';
import { findSecretViolation } from './secret-guard.ts';

export const TRUSTED_ROUTING_SENDER_IDS = new Set<string>([
  'root',
  'system',
  'kernel',
  'gateway',
  'control_plane',
  'control-plane',
]);
export const ROUTING_MESSAGE_KINDS: ReadonlySet<string> = new Set([
  'message', 'issue_say', 'user_message', 'user_msg', 'user',
]);
export const TRUSTED_ROUTING_INBOX_KINDS: ReadonlySet<string> = new Set([
  ...ROUTING_MESSAGE_KINDS,
  'delegate',
  'goal',
  'remote_turn',
  'task',
]);
export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
export const MAX_REQUIRED_CAPABILITIES = 64;
export const MAX_CAPABILITY_LEN = 128;
export function appendValidCapabilities(raw: unknown, out: string[], seen: Set<string>, allowCsv = false): void {
  let items: unknown[] | null = null;
  if (Array.isArray(raw)) {
    items = raw;
  } else if (allowCsv && typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) items = parsed;
      } catch { /* ignore malformed JSON */ }
    } else {
      items = trimmed.split(',');
    }
  }
  if (!items) return;
  for (const item of items) {
    if (out.length >= MAX_REQUIRED_CAPABILITIES) break;
    if (typeof item !== 'string') continue;
    const cap = item.trim();
    if (!cap || cap.length > MAX_CAPABILITY_LEN || CONTROL_CHAR_RE.test(cap) || seen.has(cap) || findSecretViolation(cap)) {
      continue;
    }
    seen.add(cap);
    out.push(cap);
  }
}

export function isTrustedRoutingInboxRow(
  senderId: string | null | undefined,
  kind: string | null | undefined,
  senderActorKind: string | null | undefined,
): boolean {
  const normKind = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  if (!normKind || !TRUSTED_ROUTING_INBOX_KINDS.has(normKind)) return false;

  const normSenderActorKind = typeof senderActorKind === 'string' ? senderActorKind.trim().toLowerCase() : '';
  if (normSenderActorKind) {
    return normSenderActorKind === 'root';
  }
  const normSender = typeof senderId === 'string' ? senderId.trim().toLowerCase() : '';
  if (!normSender) return false;
  return TRUSTED_ROUTING_SENDER_IDS.has(normSender) || isTrustedOwnerSenderId(senderId);
}

export function inboxRequiredCapabilities(payload: Record<string, unknown>): string[] {
  const caps: string[] = [];
  const seen = new Set<string>();
  appendValidCapabilities(payload.requiredCapabilities, caps, seen);
  appendValidCapabilities(payload.required_capabilities, caps, seen);
  return caps;
}

export interface InboxCondition {
  when?: string;
  timedOut?: boolean;
  terminatedReason?: string;
  terminatedActorId?: string;
  conditionSatisfiedAt?: number;
}

// Only a conditional schedule gives these otherwise generic payload fields
// timer semantics. Keep the original text separate from the scheduler verdict.
export function inboxCondition(payload: Record<string, unknown>): InboxCondition {
  const schedule = payload._schedule as { kind?: unknown; raw?: unknown } | undefined;
  if (schedule?.kind !== 'conditional') return {};
  const raw = schedule.raw ?? payload.when;
  const result: InboxCondition = {};
  if (typeof raw === 'string' && raw.trim()) result.when = raw.trim();
  if (payload.timedOut === true) {
    result.timedOut = true;
    if (payload.terminatedReason === 'watched_actor_terminal') {
      result.terminatedReason = payload.terminatedReason;
      if (typeof payload.terminatedActorId === 'string') result.terminatedActorId = payload.terminatedActorId;
    }
  } else if (typeof payload.conditionSatisfiedAt === 'number') {
    result.conditionSatisfiedAt = payload.conditionSatisfiedAt;
  }
  return result;
}

export function inboxConditionWarning(condition: InboxCondition): string {
  if (!condition.timedOut) return '';
  const reason = condition.terminatedReason === 'watched_actor_terminal'
    ? `观察对象 ${condition.terminatedActorId ?? ''} 已退出或被终止 (watched_actor_terminal)`
    : '等待超时 (timeout)';
  const when = condition.when ? ` · ${condition.when}` : '';
  return `[条件未满足 · ${reason}${when}。执行前请先核实。]`.replace(/\s+/g, ' ');
}
