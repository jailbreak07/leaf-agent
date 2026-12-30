import type { KernelHandlerContext } from "../../protocol/handlers/handler-context.ts";
import {
  emitUndrainedClaimReceiptSyncInTx,
  type TurnAttemptStatus,
} from "../turn-attempts.ts";

type RecoveryCompletionInboxRow = {
  seq: number;
  target_actor_id: string;
  kind: string;
  payload: string;
  deliver_at: number;
  created_at: number;
};

const NON_DELIVERY_COMPLETION_KINDS = new Set([
  "alarm",
  "idle_sweep",
  "wait.satisfied",
  "issue.read",
  "drain",
  "seen",
  "compact",
  "memory.changed",
  "settings.update",
  "delivery_hint",
]);

/**
 * A post-end write is a durable completion boundary only when it carries the
 * exact execution identity of the interrupted attempt.  In particular, a
 * previous turn's `end=true` report must never settle a later turn that happens
 * to be recovered in the same startup sweep.  `leaseEpoch` is stamped into the
 * payload by the capability proxy or direct inbox handler for this recovery
 * fence. Rows without that stamp are deliberately ignored because their turn
 * identity is insufficient when callers reuse a turn id across leases.
 */
export function hasDurableCompletionPostForAttempt(
  ctx: KernelHandlerContext,
  actor: { id: string; kind: string; parent_id: string | null },
  attempt: { turnId: string; leaseEpoch: number },
  now: number,
): boolean {
  const rows = ctx.db.raw
    .prepare(
      `SELECT seq, target_actor_id, kind, payload, deliver_at, created_at
       FROM inbox
       WHERE sender_id = ?
         AND json_valid(payload)
         AND json_extract(payload, '$.turnId') = ?
         AND json_extract(payload, '$.leaseEpoch') = ?
         AND (json_extract(payload, '$.end') = 1
           OR json_extract(payload, '$.endTurn') = 1
           OR json_extract(payload, '$.ctxPostEnd') = 1)
         AND deliver_at <= ?`,
    )
    .all(
      actor.id,
      attempt.turnId,
      attempt.leaseEpoch,
      now,
    ) as RecoveryCompletionInboxRow[];
  if (rows.length === 0) return false;

  const rootRows =
    actor.kind === "worker"
      ? (ctx.db.raw
          .prepare(
            `SELECT id FROM actors WHERE kind = 'root' AND status NOT IN ('exited', 'killed', 'closed', 'held')`,
          )
          .all() as Array<{ id: string }>)
      : [];
  const rootIds = new Set(rootRows.map((r) => r.id));
  const parentId = actor.parent_id?.trim() || null;
  const parentIsRoot = parentId
    ? Boolean(
        ctx.db.raw
          .prepare(
            `SELECT 1 FROM actors WHERE id = ? AND kind = 'root' AND status NOT IN ('exited', 'killed', 'closed', 'held')`,
          )
          .get(parentId),
      )
    : false;

  return rows.some((row) => {
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(row.payload) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        return false;
      payload = parsed as Record<string, unknown>;
    } catch {
      return false;
    }
    if (
      !row.kind.trim() ||
      NON_DELIVERY_COMPLETION_KINDS.has(row.kind.trim().toLowerCase())
    )
      return false;
    const completionText =
      typeof payload.body === "string" ? payload.body : payload.text;
    if (
      typeof completionText !== "string" ||
      completionText.trim().length === 0
    )
      return false;
    // A delayed or periodic post is not a completion of the current turn even
    // when its delivery has become due by the time recovery runs.
    if (
      (typeof payload.when === "string"
        ? payload.when.trim().length > 0
        : payload.when !== undefined && payload.when !== null) ||
      (payload._schedule !== undefined && payload._schedule !== null) ||
      row.deliver_at > row.created_at
    )
      return false;
    if (
      payload.turnId !== attempt.turnId ||
      Number(payload.leaseEpoch) !== attempt.leaseEpoch
    )
      return false;
    if (row.target_actor_id === actor.id) return false;
    if (actor.kind === "worker" && parentId) {
      const targetsParent =
        row.target_actor_id === parentId ||
        (parentId === "root" &&
          (row.target_actor_id === "root" ||
            rootIds.has(row.target_actor_id))) ||
        (row.target_actor_id === "root" && parentIsRoot);
      if (!targetsParent) return false;
    }
    // `kind` is intentionally not used as an attribution key. The lease fence,
    // sender, target, and completion marker above are the durable contract.
    return true;
  });
}

export type TurnRecoverySource =
  | "kernel_restart"
  | "runner_disconnect"
  | "runner_drain"
  | "turn_lease_expired";

export interface InterruptedActorRecoveryInput {
  id: string;
  name?: string | null;
  kind?: string | null;
  parentId?: string | null;
}

export interface TurnRecoveryResult {
  resumedActorIds: string[];
  exhaustedActorIds: string[];
}

export function selectUndrainedInboxRowsBySeqs(
  ctx: KernelHandlerContext,
  actorId: string,
  seqs: readonly number[],
): Array<{ seq: number; sender_id: string; kind: string; payload: string }> {
  const clean = [...new Set(seqs.filter((s) => Number.isInteger(s) && s > 0))];
  if (clean.length === 0) return [];
  const placeholders = clean.map(() => "?").join(", ");
  return ctx.db.raw
    .prepare(
      `SELECT seq, sender_id, kind, payload FROM inbox
       WHERE target_actor_id = ? AND drained_at IS NULL AND seq IN (${placeholders})
       ORDER BY seq ASC`,
    )
    .all(actorId, ...clean) as Array<{
    seq: number;
    sender_id: string;
    kind: string;
    payload: string;
  }>;
}

/**
 * Settle an existing durable `running` TurnAttempt row + its `turn_attempt_inbox` rows.
 * Enforces conditional `status = 'running'` transitions and propagates all SQLite errors
 * so the enclosing transaction rolls back atomically on failure.
 */
export function settleRecoveredRunningAttemptInTx(
  ctx: KernelHandlerContext,
  opts: {
    actorId: string;
    attemptId: string;
    attemptStatusBySeq: ReadonlyMap<
      number,
      { attemptNum: number; status: TurnAttemptStatus }
    >;
    attemptStatus: TurnAttemptStatus;
    reason: string;
    recoverySource: TurnRecoverySource;
    now: number;
  },
): void {
  let maxAttemptNum = 1;
  for (const info of opts.attemptStatusBySeq.values()) {
    if (info.attemptNum > maxAttemptNum) maxAttemptNum = info.attemptNum;
  }
  const res = ctx.db.raw
    .prepare(
      `UPDATE turn_attempts
       SET status = ?,
           attempt_num = MAX(attempt_num, ?),
           failure_reason = ?,
           recovery_source = ?,
           settled_at = ?,
           updated_at = ?
       WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
    )
    .run(
      opts.attemptStatus,
      maxAttemptNum,
      opts.reason,
      opts.recoverySource,
      opts.now,
      opts.now,
      opts.actorId,
      opts.attemptId,
    );
  if (Number(res.changes) === 0) return;

  const parentProgRow = ctx.db.raw
    .prepare(
      `SELECT had_progress FROM turn_attempts WHERE actor_id = ? AND attempt_id = ?`,
    )
    .get(opts.actorId, opts.attemptId) as { had_progress: number } | undefined;
  const parentHadProgress = Number(parentProgRow?.had_progress ?? 0);

  if (opts.attemptStatusBySeq.size > 0) {
    const stmtUpdateSeq = ctx.db.raw.prepare(
      `UPDATE turn_attempt_inbox
       SET attempt_num = ?, status = ?,
           had_progress = CASE WHEN ? != 0 THEN 1 ELSE had_progress END,
           failure_reason = COALESCE(?, failure_reason), updated_at = ?
       WHERE actor_id = ? AND inbox_seq = ? AND attempt_id = ? AND status = 'running'`,
    );
    for (const [seq, info] of opts.attemptStatusBySeq.entries()) {
      stmtUpdateSeq.run(
        info.attemptNum,
        info.status,
        parentHadProgress,
        opts.reason,
        opts.now,
        opts.actorId,
        seq,
        opts.attemptId,
      );
    }
  }

  // Settle any remaining still-running seqs on that attempt (e.g., already drained before crash),
  // strictly preserving any already-'completed' child dispositions.
  ctx.db.raw
    .prepare(
      `UPDATE turn_attempt_inbox
       SET status = ?,
           had_progress = CASE WHEN ? != 0 THEN 1 ELSE had_progress END,
           failure_reason = COALESCE(?, failure_reason), updated_at = ?
       WHERE actor_id = ? AND attempt_id = ? AND status = 'running'`,
    )
    .run(
      opts.attemptStatus,
      parentHadProgress,
      opts.reason,
      opts.now,
      opts.actorId,
      opts.attemptId,
    );
}

export function resolveEscalationTarget(
  ctx: KernelHandlerContext,
  actor: { id: string; kind: string; parent_id: string | null },
): string {
  const parent = actor.parent_id?.trim();
  if (parent && parent !== actor.id) {
    const parentRow = ctx.db.raw
      .prepare(
        `SELECT id FROM actors WHERE id = ? AND status NOT IN ('exited', 'killed', 'closed', 'held')`,
      )
      .get(parent) as { id: string } | undefined;
    if (parentRow?.id) return parentRow.id;
  }
  if (actor.kind !== "root") {
    const rootRow = ctx.db.raw
      .prepare(
        `SELECT id FROM actors WHERE kind = 'root' AND status NOT IN ('exited', 'killed', 'closed', 'held') ORDER BY updated_at DESC LIMIT 1`,
      )
      .get() as { id: string } | undefined;
    if (rootRow?.id && rootRow.id !== actor.id) return rootRow.id;
  }
  return "user";
}

export function isRetryExhaustedAlertRows(
  rows: ReadonlyArray<{ kind: string; payload: string }>,
): boolean {
  if (rows.length === 0) return false;
  return rows.every((r) => {
    if (r.kind !== "alert") return false;
    try {
      const p = JSON.parse(r.payload) as { event?: unknown };
      return p?.event === "turn.retry_exhausted";
    } catch {
      return false;
    }
  });
}

export function buildInboxPreview(
  rows: ReadonlyArray<{
    seq: number;
    sender_id: string;
    kind: string;
    payload: string;
  }>,
): Array<{ seq: number; senderId: string; kind: string; preview: string }> {
  return rows.slice(0, 8).map((r) => {
    let text = r.payload;
    try {
      const p = JSON.parse(r.payload) as Record<string, unknown>;
      if (typeof p.goal === "string") text = p.goal;
      else if (typeof p.text === "string") text = p.text;
    } catch {
      // keep raw payload
    }
    return {
      seq: Number(r.seq),
      senderId: r.sender_id,
      kind: r.kind,
      preview: String(text).replace(/\s+/g, " ").trim().slice(0, 200),
    };
  });
}

/**
 * Must be called inside a SQLite transaction (startup transaction or GroupCommitQueue batch).
 * Resets interrupted actors from 'running' -> 'idle', settles durable `turn_attempts` rows
 * using their persisted claim membership & `max_attempts`, and drains + escalates exhausted seqs.
 * Legacy running actors without a durable `running` `turn_attempts` row have unknown ownership:
 * they are reset to 'idle' with ALL pending inbox messages preserved untouched.
 */
