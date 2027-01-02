import { statSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { RELEASE_CANARY_ACTOR_ID } from '../../../platform/src/index.ts';
import type { ControlledPiTurn } from '../api-pi-turn.ts';
import { groupOwnerThreads } from '../boundary-client.ts';
import type { PersistedTurnStep } from '../harness-turn-helpers.ts';
import type { InboxRecord } from '../store-ro.ts';
import { DELIVERY_HINT_INBOX_KIND } from '../turn-retry-policy.ts';
import type { FinalizeHarnessTurnInput, TurnClassification } from './classification.ts';
import type { RetryDecision } from './disposition.ts';

// Accept a small literal grammar, not shell syntax. In particular neither
// quoting nor a prefix match can hide another command after a filename.
function isLiteralCat(command: unknown, cwd: string | undefined): boolean {
  if (typeof command !== 'string' || !cwd || !path.isAbsolute(cwd) || command.length > 4096) return false;
  const [program, ...files] = command.split(/[ \t]+/);
  if (program !== 'cat' || !files.length) return false;
  return files.every(file => {
    if (!/^[\p{L}\p{N}_./][\p{L}\p{N}_./+-]*$/u.test(file)) return false;
    try {
      return statSync(path.resolve(cwd, file)).isFile();
    } catch {
      return false;
    }
  });
}

/** Match every wire call to exactly one completed execution. Display summaries
 * and details can be shortened or redacted and are never proof of arguments. */
export function verifiedReadSteps(pi: Pick<ControlledPiTurn, 'toolCalls' | 'cwd'>,
  steps: readonly PersistedTurnStep[], count: number): boolean {
  if (!count || steps.length !== count || pi.toolCalls.length !== count) return false;
  const calls = new Map(pi.toolCalls.map(call => [call.callId, call]));
  if (calls.size !== count) return false;
  for (const step of steps) {
    if (!step.callId || step.status !== 'done' || step.exitCode !== 0) return false;
    const call = calls.get(step.callId);
    if (!call || call.tool !== step.toolName) return false;
    calls.delete(step.callId);
    if (call.tool === 'read' && typeof call.args.path === 'string' && call.args.path.trim()) continue;
    if (call.tool !== 'bash' || !isLiteralCat(call.args.command, pi.cwd)) return false;
  }
  return true;
}

function readHintText(issueId: string | null, seqs: number[]) {
  return `Your previous turn read files but did not reply to the Owner in ${issueId ?? 'main chat'} (inbox seq ${seqs.join(', ')}). ` +
    'If this reminder is the only input, reply directly in plain text without tools. ' +
    'Your text in this turn will be delivered to the Owner as the final answer. ' +
    'If other inputs arrived, send each reply explicitly with ctx post or ctx issue say.';
}

function directThread(rows: readonly InboxRecord[]) {
  const threads = groupOwnerThreads(rows);
  const [issueId] = threads.keys();
  if (issueId === undefined || threads.size !== 1 || threads.get(issueId)?.length !== rows.length ||
      rows.some(row => !['user_message', 'user', 'message', 'issue_say'].includes(row.kind) ||
        row.payload.cancelled || row.readUrgency === 'next' ||
        (row.refId && row.refId !== issueId) || (row.kind === 'issue_say' && !issueId))) return;
  return { issueId, inboxSeqs: rows.map(row => row.seq).sort((a, b) => a - b) };
}

export function planReadReply(
  input: FinalizeHarnessTurnInput, outcome: TurnClassification, decision: RetryDecision,
  leadIssues?: ReadonlyMap<string, number>,
) {
  const { actor, peekedInbox, store, leaseEpoch, controlledPi: pi } = input.params;
  const { disposition, persistedSessionId } = decision;
  const leadIssue = actor.kind === 'worker'
    ? peekedInbox.find(row => row.refId !== null && leadIssues?.has(row.refId))?.refId
    : undefined;
  const leadEpoch = leadIssue != null ? leadIssues?.get(leadIssue) : undefined;
  if (!pi || pi.result?.stopReason !== 'stop' || !input.isDelegate || input.rawCli !== 'pi' ||
      input.isHandshake || (actor.kind === 'worker' ? !leadEpoch : actor.kind !== 'root' || actor.parentId) ||
      actor.id === RELEASE_CANARY_ACTOR_ID ||
      !leaseEpoch || !persistedSessionId || !decision.turnSucceeded || disposition.willRetry ||
      disposition.isLiveHeld || disposition.isLiveTerminal || input.priorRetry ||
      input.priorPreemptedUnaddressedSeqs?.length || input.promptTruncations.length ||
      outcome.compactedInTurn || outcome.observedCompactChanged || outcome.endedByCtxPost ||
      outcome.sentSinceTurnStart.length || decision.outboundInbox.length ||
      !peekedInbox.length || disposition.effectiveDrainInboxSeqs?.length !== peekedInbox.length) return;
  // A worker report or Owner message may arrive after the scheduler claim and
  // remain undrained. It is outside `peekedInbox`, so reject the one-shot
  // marker before the boundary transaction has a chance to race it.
  const lastClaimedSeq = Math.max(...peekedInbox.map(row => row.seq));
  const lateInbox = store.db.prepare(
    'SELECT 1 FROM inbox WHERE target_actor_id = ? AND seq > ? LIMIT 1',
  ).get(actor.id, lastClaimedSeq);
  if (lateInbox) return;
  const identity = {
    ...(leadEpoch ? { leadEpoch } : {}),
    provider: pi.providerKind, model: pi.config.model.id, session: persistedSessionId, compact: input.compactBoundary,
  };
  if (outcome.effectiveToolCallsCount) {
    const thread = directThread(peekedInbox);
    if (!thread || (leadEpoch && peekedInbox.some(row => row.kind !== 'issue_say' || row.refId !== thread.issueId ||
        row.payload.messageType === 'system_recall_notice')) || !verifiedReadSteps(pi, input.stepCollector.getSteps().filter(s => s.kind === 'tool'),
      outcome.execOutcome.toolCallsCount ?? 0)) return;
    return { pending: { ...identity, ...thread }, text: readHintText(thread.issueId, thread.inboxSeqs) };
  }

  const [hint] = peekedInbox;
  if (!hint || peekedInbox.length !== 1 || hint.senderId !== 'system' || hint.kind !== DELIVERY_HINT_INBOX_KIND ||
      hint.targetActorId !== actor.id || hint.readUrgency !== 'now' || hint.dedupKey !== `delivery_hint:${actor.id}` ||
      hint.payload.event !== 'turn.delivery_hint' || hint.payload.reason !== 'zero_delivery_clean_exit' ||
      hint.payload.actorId !== actor.id || hint.payload.plainTextReply !== true || hint.payload.cc || pi.toolCalls.length ||
      input.resumeSessionId !== persistedSessionId) return;

  // Only the immediately preceding completed attempt can authorize this
  // claim. A failed, mixed, interrupted or already settled follow-up burns
  // the opportunity even if someone posts an exact copy of its hint.
  const source = store.db.prepare(`
    SELECT attempt_id, turn_id, status, settled_at FROM turn_attempts WHERE actor_id = ? AND lease_epoch < ?
    ORDER BY lease_epoch DESC LIMIT 1
  `).get(actor.id, leaseEpoch);
  if (!source || source.status !== 'completed' || source.turn_id !== hint.payload.turnId ||
      source.settled_at !== hint.createdAt) return;
  const previous = store.db.prepare(`
    SELECT turn_id, meta -> 'pendingReadReply' AS pending FROM messages_meta
    WHERE actor_id = ? AND role = 'assistant' ORDER BY rowid DESC LIMIT 1
  `).get(actor.id);
  if (!previous || previous.turn_id !== source.turn_id || typeof previous.pending !== 'string') return;
  const seqs = hint.payload.inboxSeqs;
  if (!Array.isArray(seqs) || !seqs.length || !seqs.every(Number.isSafeInteger)) return;
  const claimed = store.db.prepare(`
    SELECT inbox_seq FROM turn_attempt_inbox WHERE actor_id = ? AND attempt_id = ? AND status = 'completed'
    ORDER BY inbox_seq
  `).all(actor.id, source.attempt_id).map(row => row.inbox_seq);
  if (!isDeepStrictEqual(claimed, seqs)) return;
  const original = store.inbox.getBySeqs(actor.id, seqs, { includeDrained: true });
  const thread = directThread(original);
  if (!thread || original.some(row => row.drainedAt === null) ||
      !isDeepStrictEqual(JSON.parse(previous.pending), { ...identity, ...thread }) ||
      !isDeepStrictEqual(seqs, thread.inboxSeqs) || !isDeepStrictEqual(hint.payload.unansweredThreads, [thread]) ||
      hint.refId !== thread.issueId || (hint.payload.issueId ?? null) !== thread.issueId ||
      hint.payload.text !== readHintText(thread.issueId, seqs)) return;
  return { original, hintSeq: hint.seq, inboxSeqs: thread.inboxSeqs };
}
