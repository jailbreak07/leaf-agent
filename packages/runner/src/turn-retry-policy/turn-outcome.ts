// Read-only classification of turn interruptions, inbox replies and tool writebacks.
import { chatStopScope, isSyntheticInboxKind, isTrustedOwnerSenderId } from '../../../platform/src/owner-inbox.ts';
import type { InboxPostInput } from '../../../kernel/src/index.ts';
import { EXCLUDED_USER_REPLY_KINDS } from '../../../store/src/owner-inbox.ts';
import { groupOwnerThreads } from '../boundary-client.ts';
import type { ActorRecord, InboxRecord, ReadOnlyLocalStore } from '../store-ro.ts';
import type { TurnTimeoutSnapshot } from '../turn-watchdog.ts';

const HARD_STOP_FATAL_REASON_RE =
  /^(?:account_fatal|engine_halted_fatal|engine\.halt|engine_halt)(?:$|[^a-z0-9])/i;

export function isHardStopFatalReason(reason: string | null | undefined): boolean {
  if (!reason) return false;
  return HARD_STOP_FATAL_REASON_RE.test(reason.trim());
}

export function isIntentionalPreemptionInterruptReason(reason: string | null | undefined): boolean {
  if (!reason) return false;
  const r = reason.trim();
  return r === 'user_input_interrupt' || r === 'inbox_interrupt';
}

const USER_STOP_INTERRUPT_REASONS = new Set([
  'owner_stop_preview',
  'owner_stop_worker',
  'stopped',
  'cancelled',
  'canceled',
  'aborted',
]);

/**
 * Returns true when `reason` is an explicit user/Owner stop or cancellation reason
 * (e.g. Console Stop `owner_stop`/`owner_stopped`/`user_stop`/`owner_stop_preview`,
 * or terminal stop reasons `stopped`/`cancelled`/`aborted`) that must NEVER be
 * auto-retried and must drain the claimed trigger inbox batch.
 */
export function isUserStopInterruptReason(reason: string | null | undefined): boolean {
  if (!reason) return false;
  const r = reason.trim().toLowerCase();
  return chatStopScope(r) !== null || USER_STOP_INTERRUPT_REASONS.has(r);
}

export function isNonRetryableInterruptReason(reason: string | null | undefined): boolean {
  if (!reason) return false;
  const r = reason.trim();
  return (
    isIntentionalPreemptionInterruptReason(r) ||
    isUserStopInterruptReason(r) ||
    isHardStopFatalReason(r) ||
    r === 'tool_call_during_handshake' ||
    r === 'max_steps_reached' ||
    r === 'actor_killed' ||
    r === 'actor_closed' ||
    r === 'actor_missing' ||
    r === 'killed'
  );
}

export function shellTimeoutRecoveryReason(snapshot?: TurnTimeoutSnapshot): string | undefined {
  if (snapshot?.reason !== 'turn_timeout:no_output' && snapshot?.reason !== 'turn_timeout:hard_limit') return;
  const shell = snapshot.activeTools.findLast(t => ['run_command', 'commandExecution', 'bash', 'Bash'].includes(t.toolName));
  if (!shell) return;
  // Only the watchdog's allowlisted summary may enter prompts or parent alerts.
  const limit = snapshot.reason === 'turn_timeout:hard_limit' ? 'turn reached its limit of' : 'no runner activity for';
  return `${snapshot.reason} [shell] ${shell.toolName} ${shell.inputSummary}, ${limit} ${snapshot.thresholdMs / 1000}s. Check partial results. Split or time-box the command, or report the blocker. Do not replay unchanged.`;
}

export interface InboxPreviewItem {
  seq: number;
  senderId: string;
  kind: string;
  preview: string;
}

export function buildInboxPreview(peekedInbox: readonly InboxRecord[], maxItems = 8): InboxPreviewItem[] {
  return peekedInbox.slice(0, maxItems).map((item) => {
    const raw =
      typeof item.payload.goal === 'string'
        ? item.payload.goal
        : typeof item.payload.text === 'string'
          ? item.payload.text
          : JSON.stringify(item.payload);
    return {
      seq: item.seq,
      senderId: item.senderId,
      kind: item.kind,
      preview: raw.replace(/\s+/g, ' ').trim().slice(0, 200),
    };
  });
}

export function isRetryExhaustedAlertBatch(
  peekedInbox: readonly Pick<InboxRecord, 'kind' | 'payload'>[],
): boolean {
  return (
    peekedInbox.length > 0 &&
    peekedInbox.every((item) => item.kind === 'alert' && item.payload?.event === 'turn.retry_exhausted')
  );
}

export function resolveEscalationTargetActorId(
  store: ReadOnlyLocalStore,
  actor: Pick<ActorRecord, 'id' | 'kind' | 'parentId'>,
): string {
  const parent = actor.parentId?.trim();
  if (parent && parent !== actor.id) {
    try {
      const parentRow = store.db
        .prepare(
          `SELECT id FROM actors WHERE id = ? AND status NOT IN ('exited', 'killed', 'closed', 'held')`,
        )
        .get(parent) as { id: string } | undefined;
      if (parentRow?.id) return parentRow.id;
    } catch {
      // Fall through to active root / 'user' fallback
    }
  }
  if (actor.kind !== 'root') {
    try {
      const rootRow = store.db
        .prepare(
          `SELECT id FROM actors WHERE kind = 'root' AND status NOT IN ('exited', 'killed', 'closed', 'held') ORDER BY updated_at DESC LIMIT 1`,
        )
        .get() as { id: string } | undefined;
      if (rootRow?.id && rootRow.id !== actor.id) return rootRow.id;
    } catch {
      // Fallback to 'user' if root lookup fails
    }
  }
  return 'user';
}

export const DELIVERY_HINT_INBOX_KIND = 'delivery_hint' as const;

const NON_DELIVERY_INBOX_KINDS = new Set([
  'alarm',
  'idle_sweep',
  'wait.satisfied',
  'issue.read',
  'drain',
  'seen',
  'compact',
  'memory.changed',
  'settings.update',
  DELIVERY_HINT_INBOX_KIND,
]);

export function isPassiveCcInboxMessage(item: Pick<InboxRecord, 'payload'>): boolean {
  return item.payload?.cc === true;
}

export function isMeaningfulInboxDeliveryKind(kind: string | null | undefined): boolean {
  const norm = (kind ?? '').trim().toLowerCase();
  return norm.length > 0 && !NON_DELIVERY_INBOX_KINDS.has(norm);
}

export type TurnDelivery = Pick<InboxPostInput, 'targetActorId' | 'kind' | 'refId' | 'payload' | 'deliverAt' | 'ownerSignal'> & {
  seq?: number;
};

/** null denotes main chat. undefined means no visible Owner reply. */
export function ownerReplyThread(m: TurnDelivery): string | null | undefined {
  const kind = m.kind.trim().toLowerCase();
  if (m.targetActorId.trim() !== 'user' &&
      !(kind === 'issue_say' && isTrustedOwnerSenderId(m.targetActorId))) return undefined;
  if (EXCLUDED_USER_REPLY_KINDS.has(kind) || !isMeaningfulInboxDeliveryKind(kind)) return undefined;
  if (kind !== 'issue.closed' && isSyntheticInboxKind(kind)) return undefined;
  if (m.deliverAt && m.deliverAt > Date.now()) return undefined;
  const payload = m.payload as Record<string, unknown> | undefined;
  if (payload?.when || payload?._schedule || payload?.cancelled) return undefined;
  // A close notification is inserted by issue.close itself, never a pending post.
  if (kind === 'issue.closed' && (!m.seq || !Number.isSafeInteger(payload?.closeEventId))) return undefined;
  if (payload && kind !== 'issue.closed' && ![payload.text, payload.body].some(v => typeof v === 'string' && v.trim())) {
    return undefined;
  }
  if (payload?.cc || m.ownerSignal === 'quiet' || payload?.signal === 'quiet') return undefined;
  // The main feed excludes *all* references and non-empty about fields.
  // Quotes belong in payload.replyTo. Issue replies are selected by ref_id.
  const ref = m.refId?.trim();
  if (ref) return /^I\d+$/i.test(ref) ? ref.toUpperCase() : undefined;
  if (kind === 'issue_say' || kind === 'issue.closed' || String(payload?.about ?? '').trim()) return undefined;
  return null;
}

/** Match committed and pending replies to their originating conversation, including State-A resumes. */
export function unansweredOwnerThreads(
  inputs: readonly InboxRecord[], deliveries: readonly TurnDelivery[], sampledAfter?: ReadonlyMap<number, number>,
) {
  const threads = groupOwnerThreads(inputs);
  for (const m of deliveries) {
    if (!threads.size) break;
    const issueId = ownerReplyThread(m);
    if (issueId === undefined) continue;
    const rows = threads.get(issueId);
    if (!rows) continue;
    // Only fresh inserts have no seq. Replays retain their original sampling cutoff.
    const replySeq = m.seq;
    const later = replySeq === undefined ? [] : rows.filter(row => (sampledAfter?.get(row.seq) ?? row.seq) >= replySeq);
    if (later.length) threads.set(issueId, later);
    else threads.delete(issueId);
  }
  return threads;
}

export function isScheduledOrDelayedInboxRecord(m: {
  readonly deliverAt?: number;
  readonly createdAt?: number;
  readonly payload?: Record<string, unknown> | null;
}): boolean {
  const payload = m.payload;
  if (payload) {
    const rawWhen = payload.when;
    if (typeof rawWhen === 'string' ? rawWhen.trim().length > 0 : rawWhen !== undefined && rawWhen !== null) {
      return true;
    }
    if (payload._schedule !== undefined && payload._schedule !== null) {
      return true;
    }
  }
  if (
    typeof m.deliverAt === 'number' &&
    Number.isFinite(m.deliverAt) &&
    typeof m.createdAt === 'number' &&
    Number.isFinite(m.createdAt) &&
    m.deliverAt > m.createdAt
  ) {
    return true;
  }
  return false;
}

export function isImmediateCtxPostEndInboxRecord(
  m: {
    readonly targetActorId: string;
    readonly kind?: string;
    readonly deliverAt?: number;
    readonly createdAt?: number;
    readonly payload?: Record<string, unknown> | null;
  },
  opts?: {
    readonly senderActorId?: string;
    readonly senderKind?: ActorRecord['kind'] | string | null;
    readonly parentId?: string | null;
    readonly isRootActorId?: (actorId: string) => boolean;
  },
): boolean {
  const payload = m.payload;
  if (!payload) return false;
  const hasEndFlag =
    payload.end === true || payload.endTurn === true || payload.ctxPostEnd === true;
  if (!hasEndFlag) return false;
  if (isScheduledOrDelayedInboxRecord(m)) return false;
  if (opts?.senderActorId && m.targetActorId === opts.senderActorId) return false;
  if (opts?.senderKind === 'worker' && opts.parentId) {
    const parentId = opts.parentId;
    const targetsParent =
      m.targetActorId === parentId ||
      (parentId === 'root' && (m.targetActorId === 'root' || opts.isRootActorId?.(m.targetActorId) === true)) ||
      (m.targetActorId === 'root' && opts.isRootActorId?.(parentId) === true);
    if (!targetsParent) return false;
  }
  return true;
}

const INLINE_THOUGHT_BLOCK_RE =
  /<(think|thought|thinking|reasoning)\b[^>]*>[\s\S]*?<\/\1>|<\|(?:thought|thinking|think)\|>[\s\S]*?<\|\/(?:thought|thinking|think)\|>/gi;
const LEADING_STRAY_THOUGHT_CLOSE_RE =
  /^[\s\S]*?(?:<\/(?:think|thought|thinking|reasoning)>|<\|\/(?:thought|thinking|think)\|>)/i;
const UNCLOSED_THOUGHT_TAG_RE =
  /<(?:think|thought|thinking|reasoning)\b[^>]*>[\s\S]*$|<\|(?:thought|thinking|think)\|>[\s\S]*$/i;
const RAW_INTERNAL_PROTOCOL_OR_TOOL_RE =
  /<\|?\/?(?:analysis|tool_calls?|function_calls?|invoke|ch:(?:owner|parent|worker|dream|external)|world|world-delta|sys|compact-handoff|leaf-system-context|memory|recovery-notice)\b/i;

function containsToolCallJson(text: string): boolean {
  const first = text.search(/[\[{]/);
  if (first < 0) return false;
  // Inspect objects independently. A list of names and an unrelated field
  // called "arguments" elsewhere in the data do not constitute a call.
  const pending: unknown[] = [];
  try {
    pending.push(JSON.parse(text.slice(first, Math.max(text.lastIndexOf('}'), text.lastIndexOf(']')) + 1)));
  } catch {
    // Broken or concatenated envelopes are not usable answers either.
    return /"(?:tool_?calls?|function_?calls?)"\s*:/i.test(text) ||
      (/"name"\s*:/.test(text) && /"arguments"\s*:/.test(text));
  }
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object') continue;
    const obj = value as Record<string, unknown>;
    if ((typeof obj.name === 'string' && Object.hasOwn(obj, 'arguments')) ||
        (typeof obj.type === 'string' && /^(?:tool_?call|tool_use|function_call)$/i.test(obj.type)) ||
        Object.keys(obj).some(key => /^(?:tool|function)_?calls?$/i.test(key) && typeof obj[key] === 'object' && obj[key])) {
      return true;
    }
    for (const child of Object.values(obj)) if (child && typeof child === 'object') pending.push(child);
  }
  return false;
}

/**
 * Strip inline model reasoning tags (`<think>`, `<thought>`, `<thinking>`, `<reasoning>`, `<|thought|>`)
 * and reject raw tool-call XML or Leaf channel envelopes so internal scratchpads never leak to the Owner.
 */
export function sanitizeApiPlainTextReply(rawText: string | null | undefined): string | null {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  let cleaned = rawText.replace(INLINE_THOUGHT_BLOCK_RE, '');
  if (LEADING_STRAY_THOUGHT_CLOSE_RE.test(cleaned)) {
    cleaned = cleaned.replace(LEADING_STRAY_THOUGHT_CLOSE_RE, '');
  }
  cleaned = cleaned.replace(UNCLOSED_THOUGHT_TAG_RE, '').trim();
  if (!cleaned) return null;
  if (RAW_INTERNAL_PROTOCOL_OR_TOOL_RE.test(cleaned) || containsToolCallJson(cleaned)) return null;
  return cleaned;
}

export interface ZeroDeliveryToolStep {
  readonly kind?: string;
  readonly status?: string;
  readonly toolName?: string;
  readonly summary?: string;
  readonly detail?: string;
  readonly output?: string;
}

export interface FailedIssueSayTarget {
  /** Normalized issue ID (e.g. `I42`), or `null` when the target issue could not be parsed statically. */
  readonly issueId: string | null;
  /** Whether the failed `ctx issue say` explicitly targeted `user`/`owner`, explicitly targeted a non-user actor, or left `--to` implicit. */
  readonly toScope: 'user' | 'implicit' | 'non_user';
}

export interface FailedWritebackSummary {
  readonly totalWritebackErrors: number;
  readonly failedPostCount: number;
  readonly failedPostToUserCount: number;
  readonly failedIssueSayCount: number;
  readonly failedIssueSayTargets: readonly FailedIssueSayTarget[];
  readonly sampleError: string | null;
}

const ISSUE_SAY_VALUE_FLAGS = new Set([
  '--to',
  '--cc',
  '--handoff',
  '--reply-to',
  '--resolve',
  '--idempotency-key',
  '--file',
  '--body-file',
  '-f',
  '--text',
  '--body',
  '--message',
  '-m',
]);

const DIRECT_ISSUE_SAY_TOOL_RE = /^(?:issue_say|ctx_issue_say|leaf_ctx_issue_say|issue_reply|issue_comment)$/i;
const DIRECT_ISSUE_MUTATION_TOOL_RE =
  /^(?:(?:leaf_)?ctx_)?issue_(?:set|create|update|close|reopen|say|comment|reply|approve|reject)$/i;
const DIRECT_POST_TOOL_RE = /^(?:post|post_message|ctx_post|leaf_ctx_post)$/i;
const SHELL_WRAPPER_RE =
  /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)|env|exec)\s+)*(?:[^\s"'`;&|()]*\/)?(?:ba|z|da|a)?sh\s+-[a-zA-Z]*c[a-zA-Z]*\s+(['"])([\s\S]*)\1\s*$/i;
const CTX_CMD_START_RE =
  /^(?:(?:if|!)\s+)?(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)|env|exec)\s+)*(?:[^\s"'`;&|()]*\/)?ctx(?:\s+([\s\S]*))?$/i;

function splitShellCommandSegments(raw: string): string[] {
  const segments: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        cur += raw[++i]!;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    if ((ch === '&' && raw[i + 1] === '&') || (ch === '|' && raw[i + 1] === '|')) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    if (ch === '|') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function normalizeStaticIssueId(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  const m = /^#?(?:I)?(\d+)$/i.exec(trimmed);
  return m?.[1] ? `I${m[1]}` : null;
}

export function normalizeIssueRefId(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  return normalizeStaticIssueId(trimmed) ?? trimmed.toUpperCase();
}

function tokenizeShellArgs(raw: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  let inToken = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        cur += raw[++i]!;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      cur += raw[++i]!;
      inToken = true;
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (inToken) tokens.push(cur);
  return tokens;
}

function parseIssueSayArgs(rawArgs: string): FailedIssueSayTarget {
  const tokens = tokenizeShellArgs(rawArgs);
  let issueId: string | null = null;
  let sawFirstPositional = false;
  let hasUserTarget = false;
  let hasExplicitTo = false;

  const inspectToValue = (val: string) => {
    const recipients = val
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (recipients.length > 0) {
      hasExplicitTo = true;
      if (recipients.some((r) => r === 'user' || r === 'owner')) {
        hasUserTarget = true;
      }
    }
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!tok) continue;
    if (/^(?:\d*<<|\d*>>?|<)/.test(tok)) {
      if ((tok === '<<' || tok === '<<-' || tok === '>' || tok === '>>' || tok === '<') && i + 1 < tokens.length) {
        i += 1;
      }
      continue;
    }
    if (tok === '--') {
      if (!sawFirstPositional && i + 1 < tokens.length) {
        sawFirstPositional = true;
        issueId = normalizeStaticIssueId(tokens[i + 1]);
      }
      break;
    }
    if (tok.startsWith('-')) {
      const eqIdx = tok.indexOf('=');
      const flagName = (eqIdx >= 0 ? tok.slice(0, eqIdx) : tok).toLowerCase();
      const inlineVal = eqIdx >= 0 ? tok.slice(eqIdx + 1) : undefined;
      if (flagName === '--to') {
        const val = inlineVal ?? (i + 1 < tokens.length ? tokens[++i]! : '');
        inspectToValue(val);
        continue;
      }
      if (flagName === '--handoff') {
        const val = (inlineVal ?? (i + 1 < tokens.length ? tokens[++i]! : '')).trim().toLowerCase();
        if (val === 'user' || val === 'owner') {
          hasUserTarget = true;
        }
        continue;
      }
      if (flagName === '--notify' || flagName === '--needs-reply' || flagName === '--needs-decision') {
        hasUserTarget = true;
        continue;
      }
      if (ISSUE_SAY_VALUE_FLAGS.has(flagName)) {
        if (inlineVal === undefined && i + 1 < tokens.length) {
          i += 1;
        }
        continue;
      }
      continue;
    }
    if (!sawFirstPositional) {
      sawFirstPositional = true;
      issueId = normalizeStaticIssueId(tok);
    }
  }

  const toScope: FailedIssueSayTarget['toScope'] = hasUserTarget
    ? 'user'
    : hasExplicitTo
      ? 'non_user'
      : 'implicit';
  return { issueId, toScope };
}

function parseDirectIssueSayTarget(commandText: string): FailedIssueSayTarget {
  const idMatch = /"(?:issueId|issue_id|refId|id)"\s*:\s*"([^"]+)"/i.exec(commandText);
  const issueId = normalizeStaticIssueId(idMatch?.[1]);
  const hasUserTarget =
    /"(?:to|targetActorId|handoff)"\s*:\s*"(?:[^"]*,\s*)?(?:user|owner)(?:\s*,[^"]*)?"/i.test(commandText) ||
    /"(?:needsReply|needs_reply|notify)"\s*:\s*true/i.test(commandText);
  const hasExplicitTo = /"(?:to|targetActorId)"\s*:\s*"[^"]+"/i.test(commandText);
  const toScope: FailedIssueSayTarget['toScope'] = hasUserTarget
    ? 'user'
    : hasExplicitTo
      ? 'non_user'
      : 'implicit';
  return { issueId, toScope };
}

function dedupeFailedIssueSayTargets(targets: readonly FailedIssueSayTarget[]): FailedIssueSayTarget[] {
  const seen = new Set<string>();
  const out: FailedIssueSayTarget[] = [];
  for (const t of targets) {
    const key = `${t.issueId ?? ''}:${t.toScope}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

function classifyCtxCommandString(rawCmd: string): {
  failedPost: boolean;
  failedPostToUser: boolean;
  failedIssueSay: boolean;
  failedIssueSayTargets: FailedIssueSayTarget[];
  issueMutation: boolean;
} {
  let failedPost = false;
  let failedPostToUser = false;
  let failedIssueSay = false;
  const failedIssueSayTargets: FailedIssueSayTarget[] = [];
  let issueMutation = false;
  const queue = splitShellCommandSegments(rawCmd);
  let inspected = 0;
  while (queue.length > 0 && inspected < 32) {
    inspected += 1;
    const rawSeg = queue.shift()!.replace(/^\(\s*/, '').trim();
    if (!rawSeg) continue;
    const shellMatch = SHELL_WRAPPER_RE.exec(rawSeg);
    if (shellMatch?.[2]) {
      queue.push(...splitShellCommandSegments(shellMatch[2]));
      continue;
    }
    const ctxMatch = CTX_CMD_START_RE.exec(rawSeg);
    if (!ctxMatch) continue;
    const rest = (ctxMatch[1] ?? '').trim();
    const sayMatch = /^issue\s+(?:say|comment|reply)(?:\s+([\s\S]*))?$/i.exec(rest);
    if (sayMatch) {
      failedIssueSay = true;
      issueMutation = true;
      failedIssueSayTargets.push(parseIssueSayArgs(sayMatch[1] ?? ''));
      continue;
    }
    if (/^issue\s+(?:set|create|update|close|reopen|approve|reject)(?=\s|$)/i.test(rest)) {
      issueMutation = true;
      continue;
    }
    if (/^post(?=\s|$)/i.test(rest)) {
      const postArgs = rest.slice(4);
      const hasToFlag = /(?:^|\s)--to(?=\s|=|$)/i.test(postArgs);
      const hasWaitsFlag = /(?:^|\s)--waits(?=\s|=|$)/i.test(postArgs);
      if (hasWaitsFlag && !hasToFlag) continue;
      failedPost = true;
      const toMatches = postArgs.matchAll(/(?:^|\s)--to(?:=|\s+)["']?([^\s"'`;&|]+)/gi);
      for (const m of toMatches) {
        const recipients = (m[1] ?? '')
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
        if (recipients.some((r) => r === 'user' || r === 'owner')) {
          failedPostToUser = true;
        }
      }
    }
  }
  return { failedPost, failedPostToUser, failedIssueSay, failedIssueSayTargets, issueMutation };
}

/**
 * Detects whether a turn successfully completed at least one mutating issue operation
 * (e.g. `ctx issue set|create|close|reopen|say` or direct `issue_*` tool) so internal
 * issue-management turns never false-positive as "zero delivery".
 */
export function inspectCompletedIssueMutationSteps(
  toolSteps: readonly ZeroDeliveryToolStep[],
): boolean {
  for (const step of toolSteps) {
    if (step.kind !== undefined && step.kind !== 'tool') continue;
    if (step.status !== 'done') continue;
    const toolName = (step.toolName ?? '').trim();
    if (DIRECT_ISSUE_MUTATION_TOOL_RE.test(toolName)) {
      return true;
    }
    const commandParts = [step.summary, step.detail].filter(
      (s): s is string => typeof s === 'string' && s.trim().length > 0,
    );
    if (commandParts.length > 0 && classifyCtxCommandString(commandParts.join('\n')).issueMutation) {
      return true;
    }
  }
  return false;
}

/**
 * Inspects failed tool steps in a turn to distinguish writeback failures (`ctx post`, `ctx issue say`,
 * and direct post/issue_say tools) from unrelated non-writeback tool errors (e.g. `rg` exit 1).
 */
export function inspectZeroDeliveryToolErrors(
  toolSteps: readonly ZeroDeliveryToolStep[],
): FailedWritebackSummary {
  let failedPostCount = 0;
  let failedPostToUserCount = 0;
  let failedIssueSayCount = 0;
  const failedIssueSayTargets: FailedIssueSayTarget[] = [];
  let sampleError: string | null = null;

  for (const step of toolSteps) {
    if (step.kind !== undefined && step.kind !== 'tool') continue;
    if (step.status !== 'error') continue;
    const toolName = (step.toolName ?? '').trim();
    const detailText = typeof step.detail === 'string' && step.detail.trim().length > 0 ? step.detail : '';
    const summaryText = typeof step.summary === 'string' && step.summary.trim().length > 0 ? step.summary : '';
    const commandText = [detailText, summaryText].filter(Boolean).join('\n');
    let isPost = false;
    let isPostToUser = false;
    let isIssueSay = false;
    const stepIssueSayTargets: FailedIssueSayTarget[] = [];

    if (DIRECT_ISSUE_SAY_TOOL_RE.test(toolName)) {
      isIssueSay = true;
      stepIssueSayTargets.push(parseDirectIssueSayTarget(commandText));
    } else if (DIRECT_POST_TOOL_RE.test(toolName)) {
      isPost = true;
      if (/(?:"(?:to|targetActorId)"\s*:\s*"(?:[^"]*,\s*)?(?:user|owner)(?:\s*,[^"]*)?")/i.test(commandText)) {
        isPostToUser = true;
      }
    }

    if (detailText || summaryText) {
      // Prefer full `detail` over potentially truncated `summary`; only fall back to `summary`
      // when `detail` is absent or does not contain a writeback command.
      const primary = detailText ? classifyCtxCommandString(detailText) : null;
      const primaryHasWriteback = Boolean(primary && (primary.failedPost || primary.failedIssueSay));
      const classified = primaryHasWriteback
        ? primary!
        : summaryText
          ? classifyCtxCommandString(summaryText)
          : primary!;
      if (classified.failedPost) isPost = true;
      if (classified.failedPostToUser) isPostToUser = true;
      if (classified.failedIssueSay) {
        isIssueSay = true;
        stepIssueSayTargets.push(...classified.failedIssueSayTargets);
      }
    } else if (typeof step.output === 'string' && step.output.trim()) {
      // Fallback only when neither summary nor detail is present on the tool step.
      const outSayMatch = /\bctx\s+issue\s+(?:say|comment|reply)\b([^\n;&|]*)/i.exec(step.output);
      if (outSayMatch) {
        isIssueSay = true;
        stepIssueSayTargets.push(parseIssueSayArgs(outSayMatch[1] ?? ''));
      }
      if (/\bctx\s+post\b/i.test(step.output)) {
        isPost = true;
        if (/--to(?:=|\s+)(?:user|owner)\b/i.test(step.output)) isPostToUser = true;
      }
    }

    if (isPost || isIssueSay) {
      if (isPost) failedPostCount += 1;
      if (isPostToUser) failedPostToUserCount += 1;
      if (isIssueSay) {
        failedIssueSayCount += 1;
        failedIssueSayTargets.push(...stepIssueSayTargets);
      }
      if (!sampleError) {
        const excerpt = (step.output ?? step.detail ?? step.summary ?? '').trim();
        if (excerpt) sampleError = excerpt.slice(0, 400);
      }
    }
  }

  return {
    totalWritebackErrors: failedPostCount + failedIssueSayCount,
    failedPostCount,
    failedPostToUserCount,
    failedIssueSayCount,
    failedIssueSayTargets: dedupeFailedIssueSayTargets(failedIssueSayTargets),
    sampleError,
  };
}
