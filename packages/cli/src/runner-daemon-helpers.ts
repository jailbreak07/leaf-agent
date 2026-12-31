// Cohesive helper module for packages/cli/src/runner-daemon.ts:
//   - Failure backoff & reason classification
//   - Unified actor.quarantine IPC helper & failure visibility reporting
//   - Re-exports shared worktree, tool-env, provider, and halt-alert helpers from @leaf/runner

import {
  CONTROL_CHAR_RE,
  MAX_CAPABILITY_LEN,
  findSecretViolation,
  inboxRequiredCapabilities,
  installGracefulShutdownListener,
  isTrustedRoutingInboxRow,
  type NodeDispatchMode,
  type ResolvedNodeDispatchPolicy,
} from '../../platform/src/index.ts';
import {
  isLocalNonProviderFailureReason,
  isProviderCircuitBreakerReason,
} from '../../kernel/src/scheduler/engine-health/fault-domains.ts';
import {
  DEFAULT_SOON_WAKEUP_MS,
  buildToolRuntimeEnv,
  classifyError,
  classifyFailure,
  createActorToolExecutor,
  createEngineHaltAlertHandler,
  emitJsonLine as emitJson,
  isReadOnlyReleasePath,
  resolveActorWorktreeRoot,
  resolveModelProviderFromEnv,
  resolveProviderForActorModel,
  resolveReadOnlyReleasePaths,
  type ActorToolExecutor,
  type BoundaryClient,
  type CreateActorToolExecutorOptions,
  type InboxRecord,
  type ReadOnlyLocalStore,
  type ToolRuntimeEnvOptions,
} from '../../runner/src/index.ts';

export {
  buildToolRuntimeEnv,
  createActorToolExecutor,
  createEngineHaltAlertHandler,
  emitJson,
  isLocalNonProviderFailureReason,
  isProviderCircuitBreakerReason,
  isReadOnlyReleasePath,
  resolveActorWorktreeRoot,
  resolveModelProviderFromEnv,
  resolveProviderForActorModel,
  resolveReadOnlyReleasePaths,
  type ActorToolExecutor,
  type CreateActorToolExecutorOptions,
  type ToolRuntimeEnvOptions,
};

export const MAX_FAILURE_BACKOFF_MS = 60_000;
export const PERMANENT_FAILURE_BACKOFF_MS = 300_000;
export const MAX_RETRY_AFTER_MS = 600_000;
const RATE_LIMIT_BACKOFF_LADDER_MS = [5_000, 15_000, 30_000, 60_000, 180_000, 300_000] as const;

export function computeFailureBackoffMs(consecutiveFailures: number): number {
  const n = Math.max(1, Math.floor(consecutiveFailures));
  return Math.min(MAX_FAILURE_BACKOFF_MS, 1000 * 2 ** (n - 1));
}

export function computeRateLimitBackoffMs(consecutiveRateLimits: number): number {
  const idx = Math.max(0, Math.min(RATE_LIMIT_BACKOFF_LADDER_MS.length - 1, Math.floor(consecutiveRateLimits) - 1));
  return RATE_LIMIT_BACKOFF_LADDER_MS[idx]!;
}

export function isPermanentFailureReason(reason: string | undefined): boolean {
  if (!reason) return false;
  return /^(actor_not_found|actor not found|actor_killed|actor_closed)\b/i.test(reason.trim());
}

const NON_FATAL_400_KINDS = new Set([
  'model_unavailable',
  'context_length',
  'auth',
  'account_fatal',
  'rate_limited',
  'quota',
  'overloaded',
  'provider',
  'billing',
]);

export function isFatalClient400Reason(reason: string | undefined): boolean {
  if (!reason || isLocalNonProviderFailureReason(reason)) return false;
  const h = classifyFailure({ message: reason });
  if (h.httpStatus === 404 || NON_FATAL_400_KINDS.has(h.kind)) return false;
  return h.invalidRequest === true || classifyError(reason).kind === 'request';
}

export function isExecdDisconnectedReason(reason: string | undefined): boolean {
  if (!reason) return false;
  return /\b(execd_disconnected|execd\s+socket\s+(?:closed|error|write\s+failed)|socket\s+closed|econnrefused|econnreset|epipe)\b/i.test(
    reason,
  );
}

export function isProviderHttpFailureReason(reason: string | undefined): boolean {
  if (!reason) return false;
  const h = classifyFailure({ message: reason });
  return (h.httpStatus !== undefined && h.httpStatus >= 400 && h.httpStatus <= 599) || h.kind === 'rate_limited' || h.kind === 'overloaded' || h.kind === 'provider';
}

export function isSchedulerSkipReason(reason: string | undefined): boolean {
  if (!reason) return false;
  return /^(actor_busy|actor_held|scheduler_draining|actor_terminal|actor_quarantined|provider_circuit_open|runtime_at_capacity|runtime_unavailable:all_at_capacity)\b/i.test(
    reason.trim(),
  );
}

/**
 * Provider 429 rate-limit responses are transient capacity backpressure — NEVER actor failures.
 */
export function isRateLimitBackoffReason(reason: string | undefined): boolean {
  if (!reason) return false;
  return /^(?:rate_limited_429|[a-z0-9_]+_cli_rate_limited_429|delegate_rate_limited_429)\b/i.test(
    reason.trim(),
  );
}

/**
 * Slot-level CLI authentication-required quarantine — route via non-global-CB backoff/failover.
 */
export function isSlotAuthBackoffReason(reason: string | undefined): boolean {
  if (!reason) return false;
  return /^(?:[a-z0-9_]+_cli_auth_required|delegate_auth_required)\b/i.test(reason.trim());
}

/**
 * Single-actor budget cap exhaustion (`actors.budget_cents` reached at Kernel `reserveBudget`).
 * Deterministic non-provider block — must hold the actor and alert instead of spinning retries.
 */
export function isActorBudgetExceededReason(reason: string | undefined): boolean {
  if (!reason) return false;
  return /^budget_exceeded(?:$|:)/i.test(reason.trim());
}

export interface QuarantineActorResult {
  actorId: string;
  status: string;
  quarantined: boolean;
  fatal: boolean;
  backoffMs: number;
  providerCircuitOpen: boolean;
  failuresInWindow: number;
  retryAfterMs: number;
}

/**
 * Single unified IPC helper for `actor.quarantine` requests (both fatal circuit-breaks
 * and transient HTTP/turn backoff quarantines). Swallows transient socket errors safely.
 */
export async function quarantineActor(
  client: Pick<BoundaryClient, 'request'>,
  opts: {
    actorId: string;
    reason: string;
    fatal: boolean;
    backoffMs?: number;
    countTowardsGlobalCb?: boolean;
    provider?: string;
  },
): Promise<QuarantineActorResult | null> {
  try {
    return await client.request<QuarantineActorResult>({
      op: 'actor.quarantine',
      actorId: opts.actorId,
      reason: opts.reason,
      fatal: opts.fatal,
      ...(opts.backoffMs !== undefined ? { backoffMs: opts.backoffMs } : {}),
      ...(opts.countTowardsGlobalCb !== undefined
        ? { countTowardsGlobalCb: opts.countTowardsGlobalCb }
        : {}),
      ...(opts.provider ? { provider: opts.provider } : {}),
    });
  } catch {
    return null;
  }
}

const RUNNER_ERROR_STATUS_PREFIX_RE = /^\[(circuit_open|model_404|fatal_4xx|turn_failed(?:_exhausted)?|cooldown|at_capacity|retrying|budget_exceeded)\b/;

export function classifyRunnerFailureTag(
  reason: string,
  opts: { circuitBroken?: boolean; providerCircuitOpen?: boolean } = {},
): 'circuit_open' | 'model_404' | 'fatal_4xx' | 'turn_failed' {
  if (opts.providerCircuitOpen || /^provider_circuit_open\b/i.test(reason.trim())) {
    return 'circuit_open';
  }
  const h = classifyFailure({ message: reason });
  if (h.kind === 'model_unavailable' || h.httpStatus === 404) {
    return 'model_404';
  }
  if (opts.circuitBroken || isFatalClient400Reason(reason)) {
    return 'fatal_4xx';
  }
  return 'turn_failed';
}

function formatRunnerFailureStatusLine(
  tag: 'circuit_open' | 'model_404' | 'fatal_4xx' | 'turn_failed',
  reason: string,
  failures?: number,
): string {
  const clean = reason.replace(/\s+/g, ' ').trim().slice(0, 160);
  const label = tag === 'turn_failed' && failures && failures > 1 ? `turn_failed x${failures}` : tag;
  return `[${label}] ${clean || 'turn failed'}`.slice(0, 200);
}

/**
 * Resolves whether `actorId` refers to the root (Master) actor, checking explicit `actorKind`,
 * the legacy `'root'` alias, and the local read-only actor table (since production Master uses
 * `id='agent1', kind='root'`).
 */
export function isRootActorIdentity(
  actorId: string,
  actorKind?: string | null,
  store?: ReadOnlyLocalStore | null,
): boolean {
  if (actorId === 'root' || actorKind === 'root') return true;
  try {
    return store?.actors?.get?.(actorId)?.kind === 'root';
  } catch {
    return false;
  }
}

/**
 * Persist runner failure visibility into state.db (`actors.status_line`) and post a
 * deduplicated alert to the parent actor (or directly to Owner `'user'` when the root actor
 * is held/fatally blocked) so `ctx ps`, parent, and Owner never see silent stalls.
 */
export async function reportActorFailureVisibility(
  client: Pick<BoundaryClient, 'request'>,
  opts: {
    actorId: string;
    actorName?: string | null;
    actorKind?: string | null;
    parentId?: string | null;
    store?: ReadOnlyLocalStore | null;
    reason: string;
    tag: 'circuit_open' | 'model_404' | 'fatal_4xx' | 'turn_failed';
    failures?: number;
    held?: boolean;
    wasAlreadyHeld?: boolean;
    provider?: string;
  },
): Promise<void> {
  const statusLine = formatRunnerFailureStatusLine(opts.tag, opts.reason, opts.failures);
  await client
    .request({
      op: 'actor.patch',
      actorId: opts.actorId,
      patch: { statusLine },
    })
    .catch(() => {});

  const isRootActor = isRootActorIdentity(opts.actorId, opts.actorKind, opts.store);
  const actorLabel = opts.actorName && opts.actorName !== opts.actorId
    ? `${opts.actorName} (${opts.actorId})`
    : opts.actorId;

  if (isRootActor) {
    // Route critical/held root actor alerts directly to Owner ('user') — NEVER self-post
    // to `'root'` (which Kernel resolves back to agent1's own held inbox!).
    const shouldNotifyOwner =
      Boolean(opts.held) ||
      opts.tag === 'fatal_4xx' ||
      opts.tag === 'circuit_open' ||
      opts.tag === 'model_404';
    if (!shouldNotifyOwner || opts.wasAlreadyHeld) return;
    const cleanReason = opts.reason.replace(/\s+/g, ' ').trim().slice(0, 320);
    const engineSuffix = opts.provider ? `，引擎：${opts.provider}` : '';
    const text = opts.held
      ? `【主控已自动挂起】主控 ${actorLabel} 因致命错误（${opts.tag}${engineSuffix}）已被系统自动挂起（held），当前无法响应消息。\n原因：${cleanReason}\n恢复步骤：排查上述错误并修复凭证/配置后，执行 \`ctx actor resume ${opts.actorId}\`（或在 Console 恢复主控）。`
      : `【主控运行异常】主控 ${actorLabel} 遇到严重故障（${opts.tag}${engineSuffix}），可能暂时无法响应消息。\n原因：${cleanReason}\n请检查受影响引擎状态，必要时执行 \`ctx actor resume ${opts.actorId}\` 恢复。`;
    await client
      .request({
        op: 'inbox.post',
        message: {
          targetActorId: 'user',
          senderId: 'system',
          kind: 'alert',
          readUrgency: 'now',
          dedupKey: `runner_alert:${opts.actorId}:${opts.tag}`,
          payload: {
            event: opts.held ? 'runner.actor.fatal_held' : 'runner.actor.failure',
            priority: 'high',
            severity: opts.held ? 'critical' : 'error',
            text,
            actorId: opts.actorId,
            actorKind: 'root',
            tag: opts.tag,
            ...(opts.held ? { held: true } : {}),
            ...(opts.provider ? { provider: opts.provider } : {}),
            reason: opts.reason.slice(0, 500),
            ...(opts.failures ? { consecutiveFailures: opts.failures } : {}),
          },
        },
      })
      .catch(() => {});
    return;
  }

  const parentTarget = opts.parentId?.trim() || 'root';
  if (!parentTarget || parentTarget === opts.actorId) return;

  await client
    .request({
      op: 'inbox.post',
      message: {
        targetActorId: parentTarget,
        senderId: opts.actorId,
        kind: 'alert',
        readUrgency: 'now',
        dedupKey: `runner_alert:${opts.actorId}:${opts.tag}`,
        payload: {
          text: `Runner alert for ${actorLabel}: ${statusLine}`,
          actorId: opts.actorId,
          tag: opts.tag,
          reason: opts.reason.slice(0, 500),
          ...(opts.failures ? { consecutiveFailures: opts.failures } : {}),
        },
      },
    })
    .catch(() => {});
}

export async function clearActorFailureStatusLine(
  client: Pick<BoundaryClient, 'request'>,
  actorId: string,
  currentStatusLine: string | null | undefined,
): Promise<void> {
  if (!currentStatusLine || !RUNNER_ERROR_STATUS_PREFIX_RE.test(currentStatusLine)) return;
  await client
    .request({
      op: 'actor.patch',
      actorId,
      patch: { statusLine: null },
    })
    .catch(() => {});
}

export function findCandidateActorsWithPendingInbox(
  store: ReadOnlyLocalStore,
  now: number = Date.now(),
  excludedActorIds: ReadonlySet<string> = new Set(),
  soonWakeupMs: number = DEFAULT_SOON_WAKEUP_MS,
  limit: number = 16,
): string[] {
  return store.findCandidateActors(now, excludedActorIds, soonWakeupMs, limit);
}

export function findNextActorWithPendingInbox(
  store: ReadOnlyLocalStore,
  now: number = Date.now(),
  excludedActorIds: ReadonlySet<string> = new Set(),
  soonWakeupMs: number = DEFAULT_SOON_WAKEUP_MS,
): string | null {
  return findCandidateActorsWithPendingInbox(store, now, excludedActorIds, soonWakeupMs, 1)[0] ?? null;
}

export interface RunnerFallbackEligibility {
  readonly claim: boolean;
  readonly isFallback: boolean;
  readonly waitMs: number | null;
  readonly mode: NodeDispatchMode;
  readonly fallbackDelayMs: number;
}

type InboxTiming = Pick<InboxRecord, 'drainedAt' | 'deliverAt' | 'createdAt' | 'readUrgency'>;

const TRUSTED_NULL_SENDER_SQL = `(
  sa.id IS NULL AND (
    LOWER(TRIM(COALESCE(i.sender_id, ''))) IN ('root', 'system', 'kernel', 'gateway', 'control_plane', 'control-plane', 'user', 'owner')
    OR (SUBSTR(LOWER(TRIM(COALESCE(i.sender_id, ''))), 1, 3) = 'im:' AND LENGTH(TRIM(COALESCE(i.sender_id, ''))) > 3)
  )
)`;

function hasNodeRequirementPayload(rawPayload: unknown): boolean {
  if (typeof rawPayload !== 'string' || !rawPayload || rawPayload === '{}') return false;
  let payload: unknown;
  try {
    payload = JSON.parse(rawPayload);
  } catch {
    return false;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const obj = payload as Record<string, unknown>;
  if (inboxRequiredCapabilities(obj).length > 0) return true;
  const rawNode = obj.preferredNodeId ?? obj.preferred_node_id;
  if (typeof rawNode === 'string') {
    const cleanNode = rawNode.trim();
    if (
      cleanNode.length > 0 &&
      cleanNode.length <= MAX_CAPABILITY_LEN &&
      !CONTROL_CHAR_RE.test(cleanNode) &&
      !/\s/.test(cleanNode) &&
      !findSecretViolation(cleanNode)
    ) {
      return true;
    }
  }
  return false;
}

// Unlike a bounded inbox peek, stream all due wakeups without loading payloads.
// A prefix of any length can consist entirely of non-waking next messages.
// The standalone Runner has no registered node capabilities. Check the entire
// deliverable batch, including 'next' rows which piggyback on a waking message.
// For workers with no undrained routing constraint (e.g. Turn 2+ plain follow-ups),
// also inspect the newest trusted `delegate`/`goal` row (matching Gateway's
// `queryActorTurnTimeoutOptionsFromDb`) so locally running Runners never hijack
// workers pinned to a remote node or remote capabilities when the node is briefly offline.
export function createNodeRequirementReader(store: ReadOnlyLocalStore) {
  const pendingRows = store.db.prepare(`
    SELECT i.sender_id, i.kind, i.payload, sa.kind AS sender_kind
    FROM inbox i LEFT JOIN actors sa ON sa.id = i.sender_id
    WHERE i.target_actor_id = ? AND i.drained_at IS NULL AND i.deliver_at <= ?
      AND (
        instr(i.payload, 'requiredCapabilities')
        OR instr(i.payload, 'required_capabilities')
        OR instr(i.payload, 'preferredNodeId')
        OR instr(i.payload, 'preferred_node_id')
      )`);
  const latestDelegateRows = store.db.prepare(`
    SELECT i.sender_id, i.kind, i.payload, sa.kind AS sender_kind
    FROM inbox i
    INNER JOIN actors ta ON ta.id = i.target_actor_id
    LEFT JOIN actors sa ON sa.id = i.sender_id
    WHERE i.target_actor_id = ?
      AND LOWER(TRIM(COALESCE(ta.kind, ''))) = 'worker'
      AND LOWER(TRIM(COALESCE(i.kind, ''))) IN ('delegate', 'goal')
      AND i.sender_id IS NOT NULL
      AND TRIM(i.sender_id) != ?
      AND (i.drained_at >= i.deliver_at OR (i.drained_at IS NULL AND i.deliver_at <= ?))
      AND (
        LOWER(TRIM(COALESCE(sa.kind, ''))) = 'root'
        OR ${TRUSTED_NULL_SENDER_SQL}
      )
    ORDER BY i.seq DESC
    LIMIT 20`);
  return (actorId: string, now: number, actorKind?: string | null): boolean => {
    for (const row of pendingRows.iterate(actorId, now)) {
      if (!isTrustedRoutingInboxRow(row.sender_id as string, row.kind as string, row.sender_kind as string | null)) continue;
      if (hasNodeRequirementPayload(row.payload)) return true;
    }
    const normKind = typeof actorKind === 'string' ? actorKind.trim().toLowerCase() : '';
    if (normKind && normKind !== 'worker') return false;
    const cleanActorId = actorId.trim();
    if (!cleanActorId) return false;
    for (const row of latestDelegateRows.iterate(cleanActorId, cleanActorId, now)) {
      const senderId = typeof row.sender_id === 'string' ? row.sender_id.trim() : '';
      if (!senderId || senderId === cleanActorId) continue;
      if (!isTrustedRoutingInboxRow(senderId, row.kind as string, row.sender_kind as string | null)) continue;
      return hasNodeRequirementPayload(row.payload);
    }
    return false;
  };
}

export function createInboxWaitReader(store: ReadOnlyLocalStore, soonWakeupMs: number) {
  const timings = store.db.prepare(
    `SELECT created_at AS createdAt, deliver_at AS deliverAt,
            read_urgency AS readUrgency, drained_at AS drainedAt,
            CASE WHEN json_valid(payload) THEN json_extract(payload, '$._soonFlushedAt') ELSE NULL END AS soonFlushedAt
       FROM inbox
      WHERE target_actor_id = ? AND drained_at IS NULL
        AND deliver_at <= ? AND read_urgency != 'next'`,
  );
  return (actorId: string, now: number) =>
    computeActorInboxWaitMs(
      timings.iterate(actorId, now) as Iterable<InboxTiming & { soonFlushedAt?: number | null }>,
      now,
      soonWakeupMs,
    );
}

export function computeActorInboxWaitMs(
  items: Iterable<InboxTiming & { soonFlushedAt?: number | null }>,
  now: number,
  soonWakeupMs: number = DEFAULT_SOON_WAKEUP_MS,
): number | null {
  const safeSoon = Math.max(0, Math.floor(soonWakeupMs));
  let oldestReadyAt = Number.POSITIVE_INFINITY;
  for (const item of items) {
    if (item.drainedAt !== null) continue;
    if (item.deliverAt > now) continue;
    if (item.readUrgency === 'next') continue;
    const baseAt = Math.max(item.createdAt, item.deliverAt);
    const flushedAt =
      typeof item.soonFlushedAt === 'number' && Number.isFinite(item.soonFlushedAt)
        ? item.soonFlushedAt
        : null;
    const readyAt =
      item.readUrgency === 'soon'
        ? flushedAt !== null
          ? Math.min(flushedAt, baseAt + safeSoon)
          : baseAt + safeSoon
        : baseAt;
    if (readyAt <= now && readyAt < oldestReadyAt) {
      oldestReadyAt = readyAt;
    }
  }
  return Number.isFinite(oldestReadyAt) ? Math.max(0, now - oldestReadyAt) : null;
}

export function evaluateRunnerFallbackEligibility(input: {
  actorKind: string | null | undefined;
  waitMs: number | null;
  nodeDispatch: ResolvedNodeDispatchPolicy;
}): RunnerFallbackEligibility {
  const { mode, fallbackDelayMs, canaryActorKinds } = input.nodeDispatch;
  if (mode === 'off' || mode === 'shadow') {
    return { claim: true, isFallback: false, waitMs: input.waitMs, mode, fallbackDelayMs: 0 };
  }
  const kind = (input.actorKind ?? '').trim().toLowerCase();
  const routedToNode =
    mode === 'active' || (mode === 'canary' && canaryActorKinds.some((k) => k === kind));
  if (!routedToNode) {
    return { claim: true, isFallback: false, waitMs: input.waitMs, mode, fallbackDelayMs: 0 };
  }
  if (fallbackDelayMs <= 0) {
    return { claim: true, isFallback: true, waitMs: input.waitMs, mode, fallbackDelayMs: 0 };
  }
  const claim = input.waitMs !== null && input.waitMs >= fallbackDelayMs;
  return { claim, isFallback: claim, waitMs: input.waitMs, mode, fallbackDelayMs };
}

export const PAIRED_STDIN_SIGTERM_GRACE_MS = 250;

export function createShutdownEscalationController(opts: {
  onStop: (signal: string) => void;
  now?: () => number;
  pairedSigTermGraceMs?: number;
}): {
  onInitialShutdown: (sig: string) => void;
  onEscalationSignal: (sig: 'SIGTERM' | 'SIGINT') => boolean;
} {
  const now = opts.now ?? Date.now;
  const pairedGraceMs = opts.pairedSigTermGraceMs ?? PAIRED_STDIN_SIGTERM_GRACE_MS;
  let drainStartedAt = 0;
  let startedByStdin = false;
  let pairedSigTermIgnored = false;

  return {
    onInitialShutdown(sig: string): void {
      drainStartedAt = now();
      startedByStdin = sig !== 'SIGTERM' && sig !== 'SIGINT';
      pairedSigTermIgnored = false;
      opts.onStop(sig);
    },
    onEscalationSignal(escalateSig: 'SIGTERM' | 'SIGINT'): boolean {
      if (
        startedByStdin &&
        !pairedSigTermIgnored &&
        escalateSig === 'SIGTERM' &&
        now() - drainStartedAt < pairedGraceMs
      ) {
        pairedSigTermIgnored = true;
        return false;
      }
      opts.onStop(escalateSig);
      return true;
    },
  };
}

export function installEscalatingShutdownListener(onStop: (signal: string) => void): () => void {
  let escalationAttached = false;
  const escalation = createShutdownEscalationController({ onStop });
  const onSigTermEscalate = () => { escalation.onEscalationSignal('SIGTERM'); };
  const onSigIntEscalate = () => { escalation.onEscalationSignal('SIGINT'); };
  const uninstall = installGracefulShutdownListener((sig) => {
    escalation.onInitialShutdown(sig);
    if (!escalationAttached) {
      escalationAttached = true;
      process.on('SIGTERM', onSigTermEscalate);
      process.on('SIGINT', onSigIntEscalate);
    }
  });
  return () => {
    uninstall();
    if (escalationAttached) {
      process.off('SIGTERM', onSigTermEscalate);
      process.off('SIGINT', onSigIntEscalate);
    }
  };
}
