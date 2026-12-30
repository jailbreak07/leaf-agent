import { isSyntheticInboxKind } from '../../../../platform/src/index.ts';
import { isClosedIssueStatus } from '../../../../store/src/index.ts';
import { isTerminalActorStatus } from '../../store/schema.ts';
import type { TurnScheduler } from '../turn-scheduler.ts';
import type { WaitRow, WaitTrackerStatements } from './statements.ts';

export function isSqliteLockConflict(err: unknown): boolean {
  const e = err as { errcode?: unknown; code?: unknown; message?: unknown; errstr?: unknown } | null;
  // node:sqlite provides extended codes. A trigger can supply arbitrary
  // message text, so never override an authoritative code with a substring.
  if (typeof e?.errcode === 'number') {
    const primary = e.errcode & 0xff;
    return primary === 5 || primary === 6; // SQLITE_BUSY / SQLITE_LOCKED
  }
  if (typeof e?.code === 'string' && /^SQLITE_/i.test(e.code)) {
    return /^SQLITE_(BUSY|LOCKED)(_|$)/i.test(e.code);
  }
  return /\bSQLITE_(BUSY|LOCKED)(_|\b)|\bdatabase (?:table |schema )?is (?:locked|busy)\b/i.test(
    String(e?.message ?? e?.errstr ?? err),
  );
}

function parsePayloadObjectBestEffort(rawPayload: unknown): Record<string, unknown> | null {
  if (rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)) {
    return rawPayload as Record<string, unknown>;
  }
  if (typeof rawPayload === 'string') {
    const trimmed = rawPayload.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Returns true when an agent inbox payload explicitly signals turn/task completion
 * (`ctx post --to parent --end` -> `payload.end === true`, or equivalent runner flags).
 */
export function isCompletionInboxPayload(rawPayload: unknown): boolean {
  const obj = parsePayloadObjectBestEffort(rawPayload);
  if (!obj) return false;
  return obj.end === true || obj.endTurn === true || obj.ctxPostEnd === true;
}

// Keep a backlog from crowding the worker's report out of the parent prompt.
export function unreadInboxRefs(rows: readonly { seq: number }[]): string {
  const refs = rows.slice(0, 8).map((row) => `inbox:${row.seq}`).join(', ');
  return rows.length > 8 ? `${refs} …（共 ${rows.length} 条）` : refs;
}

export function hasNonEmptyNextHint(wait: Pick<WaitRow, 'next_hint'>): boolean {
  return typeof wait.next_hint === 'string' && wait.next_hint.trim().length > 0;
}

export function isIdleCompletedWorker(
  stmts: WaitTrackerStatements,
  scheduler: TurnScheduler,
  actorId: string,
): boolean {
  return !scheduler.getActiveTurn(actorId) && Boolean(stmts.stmtIsIdleCompletedWorker.get(actorId));
}

export function findPendingMatureOwnerInbox(
  stmts: WaitTrackerStatements,
  actorId: string,
  now: number,
): { seq: number; sender_id: string; kind: string } | undefined {
  return stmts.stmtLatestPendingOwnerInbox.get(actorId, now) as
    | { seq: number; sender_id: string; kind: string }
    | undefined;
}

export function findDeliveredAgentInboxSinceWait(
  stmts: WaitTrackerStatements,
  wait: WaitRow,
  now: number,
): number | null {
  if (!wait.target_id) return null;
  const rows = stmts.stmtHasDeliveredAgentInboxSince.all(
    wait.actor_id,
    wait.target_id,
    now,
    wait.created_at,
    wait.created_at,
  ) as Array<{ seq: number; kind: string }>;
  for (const row of rows) {
    if (!isSyntheticInboxKind(row.kind)) {
      return Number(row.seq);
    }
  }
  return null;
}

export function isAgentSenderStillRunning(
  stmts: WaitTrackerStatements,
  scheduler: TurnScheduler,
  senderId: string,
): boolean {
  if (scheduler.getActiveTurn(senderId)) return true;
  const actor = stmts.stmtActorStatus.get(senderId) as
    | { kind: string; status: string }
    | undefined;
  return Boolean(actor && actor.status === 'running');
}

export function canSettleAgentWait(
  stmts: WaitTrackerStatements,
  scheduler: TurnScheduler,
  target: string,
  sender: string,
  urgency: string,
  payload: unknown,
): boolean {
  if (!sender || sender.trim().toLowerCase() === 'harness' || sender === target) return false;
  // --end arrives before turn.release. Even a passive completion consumes
  // the wait and carries its hint, without a second wait.satisfied wakeup.
  return (
    isCompletionInboxPayload(payload) ||
    (urgency !== 'next' && !isAgentSenderStillRunning(stmts, scheduler, sender))
  );
}

export function attachSatisfiedWaitHintsToInboxRow(
  stmts: WaitTrackerStatements,
  inboxSeq: number,
  firedWaits: readonly WaitRow[],
  opts: { appendTextFooter: boolean },
): void {
  const withHints = firedWaits.filter(
    (w) => typeof w.next_hint === 'string' && w.next_hint.trim().length > 0,
  );
  if (withHints.length === 0) return;
  const row = stmts.stmtInboxPayloadBySeq.get(inboxSeq) as { payload: string } | undefined;
  if (!row) return;
  let payloadObj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(row.payload) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payloadObj = { ...(parsed as Record<string, unknown>) };
    } else {
      payloadObj = { text: typeof parsed === 'string' ? parsed : row.payload };
    }
  } catch {
    payloadObj = { text: row.payload };
  }
  const hints = withHints.map((w) => w.next_hint.trim());
  const joinedHint = hints.join(' | ');
  payloadObj.waitNext = joinedHint;
  payloadObj.satisfiedWaits = withHints.map((w) => ({
    id: w.id,
    waitKind: w.wait_kind,
    targetId: w.target_id,
    next: w.next_hint.trim(),
  }));
  if (opts.appendTextFooter) {
    const footer = `[wait next: ${joinedHint}]`;
    const textKey =
      typeof payloadObj.body === 'string'
        ? 'body'
        : typeof payloadObj.text === 'string'
          ? 'text'
          : typeof payloadObj.message === 'string'
            ? 'message'
            : null;
    if (textKey) {
      const cur = payloadObj[textKey] as string;
      if (!cur.includes(joinedHint)) {
        payloadObj[textKey] = cur.trim().length > 0 ? `${cur}\n\n${footer}` : footer;
      }
    } else {
      payloadObj.text = footer;
    }
  }
  stmts.stmtUpdateInboxPayloadBySeq.run(JSON.stringify(payloadObj), inboxSeq);
}

export function buildHeldTriggerInfo(
  targetId: string,
  actorStatus: 'held',
  holdReason: string | null | undefined,
  statusLine: string | null | undefined,
  trigger: 'agent_held' | 'agent_already_held' | 'agent_held_on_restart',
  rawReason?: string | null,
): Record<string, unknown> {
  const cleanHoldReason = typeof holdReason === 'string' && holdReason.trim() ? holdReason.trim() : null;
  const cleanReason = typeof rawReason === 'string' && rawReason.trim() ? rawReason.trim() : null;
  const cleanStatusLine = typeof statusLine === 'string' && statusLine.trim() ? statusLine.trim() : null;
  const detailParts: string[] = [];
  if (cleanHoldReason) detailParts.push(`hold_reason=${cleanHoldReason}`);
  if (cleanReason && cleanReason !== cleanHoldReason) detailParts.push(`reason=${cleanReason}`);
  if (cleanStatusLine) detailParts.push(`status_line=${cleanStatusLine}`);
  const detail = detailParts.length > 0 ? ` (${detailParts.join('; ')})` : '';
  return {
    trigger,
    actorStatus,
    holdReason: cleanHoldReason,
    ...(cleanReason ? { reason: cleanReason } : {}),
    ...(cleanStatusLine ? { statusLine: cleanStatusLine } : {}),
    text: `Wait satisfied: agent ${targetId} is ${actorStatus}${detail}. Inspect status and resume, kill, or re-delegate as needed.`,
  };
}

export function evaluateIssueWaitTarget(
  stmts: WaitTrackerStatements,
  targetId: string | null,
  onRestart = false,
): Record<string, unknown> | null {
  const trimmed = typeof targetId === 'string' ? targetId.trim() : '';
  if (!trimmed) {
    return { trigger: onRestart ? 'issue_missing_on_restart' : 'issue_missing' };
  }
  const issue = stmts.stmtIssueStatus.get(trimmed) as { status: string } | undefined;
  if (!issue) {
    return { trigger: onRestart ? 'issue_missing_on_restart' : 'issue_missing' };
  }
  if (isClosedIssueStatus(issue.status)) {
    return { trigger: onRestart ? 'issue_closed_on_restart' : 'issue_already_closed' };
  }
  return null;
}

export function evaluateAgentWaitTarget(
  stmts: WaitTrackerStatements,
  scheduler: TurnScheduler,
  targetId: string,
  onRestart = false,
): Record<string, unknown> | null {
  const actor = stmts.stmtActorStatus.get(targetId) as
    | { kind: string; status: string; hold_reason: string | null; status_line: string | null }
    | undefined;
  if (!actor) return { trigger: onRestart ? 'agent_missing_on_restart' : 'agent_missing' };
  if (isTerminalActorStatus(actor.status)) {
    return {
      trigger: onRestart ? 'agent_exited_on_restart' : 'agent_already_exited',
      exitStatus: actor.status,
    };
  }
  if (actor.status === 'held') {
    return buildHeldTriggerInfo(
      targetId,
      actor.status,
      actor.hold_reason,
      actor.status_line,
      onRestart ? 'agent_held_on_restart' : 'agent_already_held',
    );
  }
  if (isIdleCompletedWorker(stmts, scheduler, targetId)) {
    return { trigger: onRestart ? 'agent_idle_completed_on_restart' : 'agent_idle_completed' };
  }
  return null;
}

export function assertNoAgentWaitCycle(
  stmts: WaitTrackerStatements,
  actorId: string,
  targetId: string,
): void {
  if (actorId === targetId) {
    const err = new Error(
      `Cannot register agent wait: actor "${actorId}" cannot wait on itself (cycle detected: ${actorId} -> ${targetId})`,
    ) as Error & { code?: string; data?: unknown };
    err.code = 'INVALID_ARGUMENT';
    err.data = { actorId, targetId, cycle: [actorId, targetId] };
    throw err;
  }

  // BFS from targetId following active agent waits to check reachability back to actorId.
  const parent = new Map<string, string>();
  const visited = new Set<string>([targetId]);
  const queue: string[] = [targetId];
  let head = 0;
  while (head < queue.length) {
    const curr = queue[head++]!;
    const rows = stmts.stmtWaitingAgentTargetsByActor.all(curr) as Array<{ target_id: string }>;
    for (const r of rows) {
      const next = r.target_id;
      if (!next) continue;
      if (next === actorId) {
        const cycle: string[] = [actorId];
        const tail: string[] = [curr];
        let cursor = curr;
        while (parent.has(cursor)) {
          cursor = parent.get(cursor)!;
          tail.push(cursor);
        }
        tail.reverse();
        cycle.push(...tail, actorId);
        const err = new Error(
          `Cannot register agent wait: cycle detected (${cycle.join(' -> ')})`,
        ) as Error & { code?: string; data?: unknown };
        err.code = 'INVALID_ARGUMENT';
        err.data = { actorId, targetId, cycle };
        throw err;
      }
      if (!visited.has(next)) {
        visited.add(next);
        parent.set(next, curr);
        queue.push(next);
      }
    }
  }
}
