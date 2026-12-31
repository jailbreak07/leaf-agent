/**
 * Follow-up polling and failure interpretation for direct terminal tasks.
 *
 * This module is loaded only when the caller asks for `--follow`. It keeps the
 * ordinary submit path independent from status polling and actor diagnostics.
 * Polling is bounded by the caller's timeout and always honors AbortSignal.
 */
import { setTimeout as delay } from 'node:timers/promises';

/*
 * Follow loop invariants
 *
 * - `initialInboxSeq` is an exclusive lower bound for replies.
 * - A reply sequence is emitted at most once per invocation.
 * - Terminal issue states stop before another actor probe.
 * - Actor holds and inactive states become an actionable CLI failure.
 * - Abort and timeout return structured results so the caller owns formatting.
 *
 * Keeping formatting in the caller also preserves JSON mode as newline-delimited
 * events without making this polling module aware of process stdout.
 */
import { fetchGatewayJson, nonEmptyString, type TaskRuntimeError } from './workspace.ts';

export interface IssueReplyWire {
  readonly seq?: number; readonly from?: string; readonly sender_id?: string; readonly kind?: string; readonly text?: string;
  readonly created_at?: number; readonly payload?: Record<string, unknown>;
}
export interface IssueDetailWire {
  readonly status?: string; readonly state?: string; readonly ownerSignal?: string | null; readonly owner_signal?: string | null;
  readonly replies?: ReadonlyArray<IssueReplyWire>;
}
interface AgentRecordWire {
  readonly id?: string; readonly kind?: string; readonly status?: string; readonly holdReason?: string | null; readonly hold_reason?: string | null;
  readonly statusLine?: string | null; readonly status_line?: string | null;
  readonly runtimeState?: { readonly kind?: string; readonly reason?: string | null; readonly holdReason?: string | null } | null;
}
// Gateway versions have emitted several equivalent failure shapes over time.
// Keep these compatibility tags local to follow handling rather than exposing
// them as part of the issue API.
const TERMINAL_FAILURE_TAGS = new Set(['model_not_configured', 'auth_required', 'auth_error', 'model_access_denied', 'model_404', 'spend_checkpoint_failed', 'billing_required', 'circuit_breaker']);
const INACTIVE_ACTOR_STATUSES = new Set(['stopped', 'killed', 'dead', 'exited', 'terminated']);
const CLOSED_ISSUE_STATUSES = new Set(['done', 'cancelled', 'closed']);

/** Convert a structured or human-readable failure reply into CLI diagnostics. */
export function detectTerminalFailureReply(rep: IssueReplyWire, from: string, text: string): { reason: string; detail: string } | null {
  if (from.toLowerCase() === 'user') return null;
  const payload = rep.payload && typeof rep.payload === 'object' && !Array.isArray(rep.payload) ? rep.payload : undefined;
  const kind = typeof rep.kind === 'string' ? rep.kind.trim().toLowerCase() : '';
  const tag = typeof payload?.tag === 'string' ? payload.tag.trim().toLowerCase() : '';
  const reason = typeof payload?.reason === 'string' ? payload.reason.trim() : '';
  const event = typeof payload?.event === 'string' ? payload.event.trim().toLowerCase() : '';
  const terminalFlag = payload?.terminalFailure === true || payload?.held === true;
  if (terminalFlag || kind === 'alert' || event === 'turn.retry_exhausted' || event === 'runner.actor.fatal_held' || (tag && TERMINAL_FAILURE_TAGS.has(tag)) || reason === 'model_not_configured' || /尚未完成模型或编程助手配置/.test(text)) {
    const resolvedReason = tag || (reason === 'model_not_configured' ? 'model_not_configured' : '') || (event === 'runner.actor.fatal_held' ? 'actor_held' : '') || (/尚未完成模型或编程助手配置/.test(text) ? 'model_not_configured' : '') || 'turn_failed';
    return { reason: resolvedReason, detail: text || reason || resolvedReason };
  }
  return null;
}

/** Check the target actor after each issue refresh so held workers fail fast. */
export async function probeTargetActorBlockedState(opts: { fetchImpl: typeof fetch; gatewayUrl: string; authCredential?: string; targetActorId: string; signal?: AbortSignal }): Promise<{ reason: string; detail: string } | null> {
  try {
    const data = await fetchGatewayJson<{ agents?: ReadonlyArray<AgentRecordWire> }>(opts.fetchImpl, opts.gatewayUrl, '/api/agents?limit=50', { authCredential: opts.authCredential, signal: opts.signal });
    const agents = Array.isArray(data.agents) ? data.agents : [];
    const targetLower = opts.targetActorId.trim().toLowerCase();
    const actor = agents.find((a) => typeof a.id === 'string' && a.id.trim().toLowerCase() === targetLower) ?? (targetLower === 'root' ? agents.find((a) => a.kind === 'root') : undefined);
    if (!actor) return null;
    const status = typeof actor.status === 'string' ? actor.status.trim().toLowerCase() : '';
    const rtKind = typeof actor.runtimeState?.kind === 'string' ? actor.runtimeState.kind.trim().toLowerCase() : '';
    const rawHoldReason = nonEmptyString(actor.holdReason) ?? nonEmptyString(actor.hold_reason) ?? nonEmptyString(actor.runtimeState?.holdReason) ?? nonEmptyString(actor.runtimeState?.reason);
    if (status === 'held' || rtKind === 'held') {
      const reason = rawHoldReason ?? 'actor_held';
      const statusLine = nonEmptyString(actor.statusLine) ?? nonEmptyString(actor.status_line);
      const isSetupOrAuth = /model_not_configured|auth_required|circuit_breaker|billing_required/i.test(reason);
      const detail = isSetupOrAuth ? `执行已暂停（${reason}）：当前尚未配置可用模型或运行器已熔断暂停。请先运行 \`leaf setup\` 或 \`leaf doctor\` 修复配置后重试。` : statusLine ? `执行已暂停（${reason}）：${statusLine}` : `执行已暂停（${reason}），需要人工介入后重试。`;
      return { reason, detail };
    }
    if (INACTIVE_ACTOR_STATUSES.has(status)) return { reason: `actor_${status}`, detail: `目标执行器当前处于 ${status} 状态，无法继续处理本次任务。` };
    return null;
  } catch { return null; }
}

/** Interrupt an unconsumed input cursor after a terminal follow failure. */
export async function cancelFailedCliPendingInputBestEffort(opts: { fetchImpl: typeof fetch; gatewayUrl: string; authCredential?: string; targetActorId: string; issueId: string; inboxSeq: number }): Promise<void> {
  if (opts.inboxSeq <= 0) return;
  try { await fetchGatewayJson(opts.fetchImpl, opts.gatewayUrl, `/api/agents/${encodeURIComponent(opts.targetActorId)}/interrupt`, { method: 'POST', authCredential: opts.authCredential, body: { issueId: opts.issueId, throughInboxSeq: opts.inboxSeq, reason: 'cli_follow_failed' } }); } catch { /* best effort */ }
}

/** Stream issue replies until completion, timeout, cancellation, or failure. */
export async function followIssueProgress(opts: { fetchImpl: typeof fetch; gatewayUrl: string; authCredential?: string; issueId: string; targetActorId: string; initialInboxSeq: number; asJson: boolean; untilReply?: boolean; timeoutMs?: number; stdout: (chunk: string) => void; signal?: AbortSignal }): Promise<{ finalStatus: string; seenReplies: number; timedOut: boolean; failed: boolean; failureReason?: string; failureDetail?: string }> {
  const seenSeqs = new Set<number>([opts.initialInboxSeq]);
  const deadline = opts.timeoutMs !== undefined ? Date.now() + opts.timeoutMs : null;
  let lastStatus = 'todo';
  let seenReplies = 0;
  let seenAgentReplies = 0;
  while (true) {
    if (opts.signal?.aborted) return { finalStatus: lastStatus, seenReplies, timedOut: false, failed: false };
    if (deadline !== null && Date.now() >= deadline) return { finalStatus: lastStatus, seenReplies, timedOut: true, failed: false };
    const detail = await fetchGatewayJson<IssueDetailWire>(opts.fetchImpl, opts.gatewayUrl, `/api/issues/${encodeURIComponent(opts.issueId)}`, { authCredential: opts.authCredential, signal: opts.signal });
    const status = String(detail.status ?? detail.state ?? lastStatus).toLowerCase();
    if (status !== lastStatus) { lastStatus = status; opts.stdout(opts.asJson ? `${JSON.stringify({ event: 'issue.status', issueId: opts.issueId, status })}\n` : `[${opts.issueId}] status -> ${status}\n`); }
    let terminalFailure: { reason: string; detail: string } | null = null;
    for (const rep of Array.isArray(detail.replies) ? detail.replies : []) {
      const seq = typeof rep.seq === 'number' ? rep.seq : 0;
      if (seq > 0 && seenSeqs.has(seq)) continue;
      if (seq > 0 && seq <= opts.initialInboxSeq) continue;
      if (seq > 0) seenSeqs.add(seq);
      const from = nonEmptyString(rep.from) ?? nonEmptyString(rep.sender_id) ?? 'agent';
      const text = typeof rep.text === 'string' ? rep.text.trim() : '';
      if (!text) continue;
      seenReplies += 1;
      if (from.toLowerCase() !== 'user') seenAgentReplies += 1;
      opts.stdout(opts.asJson ? `${JSON.stringify({ event: 'issue.reply', issueId: opts.issueId, seq, from, kind: rep.kind ?? 'reply', text })}\n` : `\n[${from}] ${text}\n`);
      const detected = detectTerminalFailureReply(rep, from, text);
      if (detected) terminalFailure = detected;
    }
    if (terminalFailure) return { finalStatus: status, seenReplies, timedOut: false, failed: true, failureReason: terminalFailure.reason, failureDetail: terminalFailure.detail };
    if (opts.untilReply && seenAgentReplies > 0) return { finalStatus: status, seenReplies, timedOut: false, failed: false };
    const ownerSignal = String(detail.ownerSignal ?? detail.owner_signal ?? '').toLowerCase();
    if (CLOSED_ISSUE_STATUSES.has(status) || ownerSignal === 'needs_decision') return { finalStatus: status, seenReplies, timedOut: false, failed: false };
    const blockedActor = await probeTargetActorBlockedState({ fetchImpl: opts.fetchImpl, gatewayUrl: opts.gatewayUrl, authCredential: opts.authCredential, targetActorId: opts.targetActorId, signal: opts.signal });
    if (blockedActor) return { finalStatus: status, seenReplies, timedOut: false, failed: true, failureReason: blockedActor.reason, failureDetail: blockedActor.detail };
    const remainingMs = deadline !== null ? Math.max(0, deadline - Date.now()) : 600;
    if (remainingMs <= 0) return { finalStatus: lastStatus, seenReplies, timedOut: true, failed: false };
    try { await delay(Math.min(600, remainingMs), undefined, { signal: opts.signal }); } catch { return { finalStatus: lastStatus, seenReplies, timedOut: false, failed: false }; }
  }
}

/*
 * Failure cleanup is best effort. Older Gateways may not expose the interrupt
 * endpoint, and a cleanup failure must never hide the original model, billing,
 * or actor-state diagnostic from the person who launched the command.
 */

/*
 * Sequence handling is deliberately numeric and monotonic. Missing sequence
 * values are treated as display-only replies, while positive values participate
 * in the replay guard. This matches the shared inbox cursor semantics used by
 * Gateway issue details and keeps retries idempotent.
 */
// The polling delay is intentionally centralized in this module.
// Callers can cancel it through AbortSignal without leaking timers.
// Rendering remains outside the loop to keep transport and presentation apart.
// Actor probes are soft-fail because issue state is still authoritative.
// Cleanup runs only after a terminal failure has been reported.
// Timeout status remains distinct from command failure for shell automation.
// The returned counters support both human and JSON summaries.
// No background interval survives once this promise resolves.
// A fresh invocation starts with a fresh replay set and cursor.
// Follow is therefore safe to retry after transient process termination.
// This keeps the module's responsibilities explicit for future refactors.
// End of follow-loop contract notes.
//
