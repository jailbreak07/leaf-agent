// Edge-triggered parent alert guard for single-model consecutive all-slots 429/quota cooldown spins.
// Prevents silent multi-hour idle loops when every runtime slot for a model family is rate-limited
// while strictly avoiding per-turn spam (fires once on threshold crossing with a stable dedupKey,
// and only re-arms after recovery/completion or stale gap expiry).

import type { InboxPostInput } from '../../kernel/src/index.ts';
import { RELEASE_CANARY_ACTOR_ID } from '../../platform/src/turn-target/model-specs.ts';
import type { ActorRecord, ReadOnlyLocalStore } from './store-ro.ts';
import { resolveEscalationTargetActorId } from './turn-retry-policy/turn-outcome.ts';

export const DEFAULT_ALL_COOLDOWN_ALERT_MIN_HITS = 3;
export const DEFAULT_ALL_COOLDOWN_ALERT_MIN_ELAPSED_MS = 15 * 60_000;
export const DEFAULT_ALL_COOLDOWN_STALE_WINDOW_MS = 6 * 60 * 60_000;
/** A single CLI must explain a long subscription-window reset immediately. */
export const LONG_RESET_IMMEDIATE_ALERT_MS = 5 * 60_000;
const MAX_TRACKED_SPIN_KEYS = 512;

export interface AllCooldownSpinPolicy {
  readonly minHits: number;
  readonly minElapsedMs: number;
  readonly staleWindowMs: number;
}

export interface AllCooldownSpinEntry {
  consecutiveHits: number;
  firstHitAtMs: number;
  lastHitAtMs: number;
  alerted: boolean;
  alertedAtMs: number | null;
}

const defaultSpinTracker = new Map<string, AllCooldownSpinEntry>();

function parseIntEnv(raw: string | undefined, min: number, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

export function resolveAllCooldownSpinPolicy(
  env: NodeJS.ProcessEnv = process.env,
): AllCooldownSpinPolicy {
  return {
    minHits: parseIntEnv(
      env.LEAF_ALL_COOLDOWN_ALERT_MIN_HITS,
      1,
      DEFAULT_ALL_COOLDOWN_ALERT_MIN_HITS,
    ),
    minElapsedMs: parseIntEnv(
      env.LEAF_ALL_COOLDOWN_ALERT_MIN_ELAPSED_MS,
      0,
      DEFAULT_ALL_COOLDOWN_ALERT_MIN_ELAPSED_MS,
    ),
    staleWindowMs: parseIntEnv(
      env.LEAF_ALL_COOLDOWN_STALE_WINDOW_MS,
      60_000,
      DEFAULT_ALL_COOLDOWN_STALE_WINDOW_MS,
    ),
  };
}

function normalizeModelScopeKey(opts: {
  modelFamily?: string | null;
  resolvedModel?: string | null;
  rawCli: string;
}): string {
  const raw =
    opts.modelFamily?.trim() ||
    opts.resolvedModel?.trim() ||
    opts.rawCli.trim() ||
    'default';
  return raw.toLowerCase().replace(/[^a-z0-9._:/-]+/g, '-');
}

export function buildAllCooldownSpinDedupKey(
  actorId: string,
  engine: string,
  modelScopeKey: string,
): string {
  return `rate_limit_all_cooldown:${actorId}:${engine.trim().toLowerCase()}:${modelScopeKey}`;
}

function buildTrackerKey(
  store: Pick<ReadOnlyLocalStore, 'dbPath'> | null | undefined,
  actorId: string,
  engine: string,
  modelScopeKey: string,
): string {
  return `${store?.dbPath ?? ''}::${actorId}::${engine.trim().toLowerCase()}::${modelScopeKey}`;
}

export interface RecordAllCooldownSpinInput {
  store: ReadOnlyLocalStore;
  actor: Pick<ActorRecord, 'id' | 'name' | 'kind' | 'parentId' | 'model'>;
  engine: string;
  rawCli: string;
  modelFamily?: string | null;
  resolvedModel?: string | null;
  retryAfterMs?: number;
  issueId?: string | null;
  isHandshake?: boolean;
  nowMs?: number;
  env?: NodeJS.ProcessEnv;
  tracker?: Map<string, AllCooldownSpinEntry>;
}

export interface RecordAllCooldownSpinResult {
  readonly consecutiveHits: number;
  readonly elapsedMs: number;
  readonly thresholdCrossed: boolean;
  readonly alert: InboxPostInput | null;
  readonly rollbackAlert: () => void;
}

// Disabled by default. Historical reasons identify the CLI and engine, but do
// not distinguish model families or single-slot vs all-slot 429s. Only opt in
// for actors pinned to one model and slot. Never infer a hit across recovery.
function readPriorSpin(
  input: RecordAllCooldownSpinInput,
  modelScopeKey: string,
  nowMs: number,
  policy: AllCooldownSpinPolicy,
): AllCooldownSpinEntry | undefined {
  if ((input.env ?? process.env).LEAF_ALL_COOLDOWN_HYDRATE_ATTEMPTS !== '1') return;
  const reason = input.engine.startsWith('api:')
    ? `delegate_rate_limited_429:${input.engine}`
    : input.engine.startsWith('delegate:')
      ? `delegate_rate_limited_429:${input.rawCli}`
      : `${input.rawCli}_cli_rate_limited_429`;
  try {
    const rows = input.store.db.prepare(
      `SELECT status, failure_reason, settled_at FROM turn_attempts
       WHERE actor_id = ? ORDER BY lease_epoch DESC, updated_at DESC, attempt_id DESC LIMIT ?`,
    ).all(input.actor.id, MAX_TRACKED_SPIN_KEYS) as Array<{
      status: string; failure_reason: string | null; settled_at: number | null;
    }>;
    let first = nowMs;
    let hits = 0;
    for (const row of rows) {
      if (row === rows[0] && row.status === 'running') continue;
      if ((row.status !== 'released' && row.status !== 'failed') || row.failure_reason !== reason ||
          row.settled_at === null || row.settled_at > first || first - row.settled_at > policy.staleWindowMs) break;
      first = row.settled_at;
      hits++;
    }
    if (!hits) return;
    const key = buildAllCooldownSpinDedupKey(input.actor.id, input.engine, modelScopeKey);
    const priorAlert = input.store.db.prepare(
      `SELECT created_at FROM inbox WHERE sender_id = ? AND dedup_key = ?
       AND created_at BETWEEN ? AND ? ORDER BY created_at DESC LIMIT 1`,
    ).get(input.actor.id, key, first, nowMs) as { created_at: number } | undefined;
    return {
      consecutiveHits: hits + 1, firstHitAtMs: first, lastHitAtMs: nowMs,
      alerted: Boolean(priorAlert), alertedAtMs: priorAlert?.created_at ?? null,
    };
  } catch {
    // A missing or unavailable read store must not prevent live tracking.
    return;
  }
}

export function recordAllCooldownSpinAndMaybeBuildAlert(
  input: RecordAllCooldownSpinInput,
): RecordAllCooldownSpinResult {
  const noop = () => {};
  if (input.isHandshake || input.actor.id === RELEASE_CANARY_ACTOR_ID) {
    return {
      consecutiveHits: 0,
      elapsedMs: 0,
      thresholdCrossed: false,
      alert: null,
      rollbackAlert: noop,
    };
  }

  const nowMs =
    typeof input.nowMs === 'number' && Number.isFinite(input.nowMs)
      ? input.nowMs
      : Date.now();
  const policy = resolveAllCooldownSpinPolicy(input.env ?? process.env);
  const modelScopeKey = normalizeModelScopeKey({
    modelFamily: input.modelFamily,
    resolvedModel: input.resolvedModel,
    rawCli: input.rawCli,
  });
  const tracker = input.tracker ?? defaultSpinTracker;
  const key = buildTrackerKey(input.store, input.actor.id, input.engine, modelScopeKey);

  let entry = tracker.get(key);
  if (entry && nowMs - entry.lastHitAtMs > policy.staleWindowMs) {
    tracker.delete(key);
    entry = undefined;
  }

  if (!entry) {
    if (tracker.size >= MAX_TRACKED_SPIN_KEYS) {
      const oldestKey = tracker.keys().next().value;
      if (oldestKey !== undefined) tracker.delete(oldestKey);
    }
    entry = readPriorSpin(input, modelScopeKey, nowMs, policy) ?? {
      consecutiveHits: 1,
      firstHitAtMs: nowMs,
      lastHitAtMs: nowMs,
      alerted: false,
      alertedAtMs: null,
    };
    tracker.set(key, entry);
  } else {
    entry.consecutiveHits += 1;
    entry.lastHitAtMs = Math.max(entry.lastHitAtMs, nowMs);
  }

  const elapsedMs = Math.max(0, nowMs - entry.firstHitAtMs);
  const targetActorId = resolveEscalationTargetActorId(input.store, input.actor);
  const isUserTarget = targetActorId === 'user' || targetActorId === 'owner';
  const retryAfterMs =
    typeof input.retryAfterMs === 'number' &&
    Number.isFinite(input.retryAfterMs) &&
    input.retryAfterMs > 0
      ? Math.round(input.retryAfterMs)
      : undefined;
  // A multi-hour subscription/quota reset on the sole user-facing runtime is
  // actionable immediately. Worker/sub-pool alerts retain the existing
  // threshold to avoid turning one slot's cooldown into user noise.
  const longResetImmediate = Boolean(
    isUserTarget && retryAfterMs !== undefined && retryAfterMs >= LONG_RESET_IMMEDIATE_ALERT_MS,
  );
  const thresholdMet =
    longResetImmediate || (entry.consecutiveHits >= policy.minHits && elapsedMs >= policy.minElapsedMs);
  if (!thresholdMet || entry.alerted) {
    return {
      consecutiveHits: entry.consecutiveHits,
      elapsedMs,
      thresholdCrossed: false,
      alert: null,
      rollbackAlert: noop,
    };
  }

  entry.alerted = true;
  entry.alertedAtMs = nowMs;

  const actorLabel =
    input.actor.name && input.actor.name !== input.actor.id
      ? `${input.actor.name} (${input.actor.id})`
      : input.actor.id;
  const resolvedModelClean = input.resolvedModel?.trim() || undefined;
  const modelFamilyClean = input.modelFamily?.trim() || undefined;
  const modelDisplay = resolvedModelClean
    ? `${input.engine}/${resolvedModelClean}`
    : modelFamilyClean
      ? `${input.engine} (${modelFamilyClean})`
      : input.engine;
  const retryAfterSec = retryAfterMs !== undefined ? Math.max(1, Math.round(retryAfterMs / 1000)) : null;
  const elapsedMin = Math.max(0, Math.round(elapsedMs / 60_000));
  const dedupKey = buildAllCooldownSpinDedupKey(input.actor.id, input.engine, modelScopeKey);

  const alertText = isUserTarget
    ? longResetImmediate
      ? `当前模型服务（${modelDisplay}）的配额/订阅窗口已用尽，预计约 ${retryAfterSec ?? 0} 秒后重置。系统已暂停本次任务并会在窗口恢复后重试；你也可以等待重置，或在设置中切换/新增其他运行时。`
      : `当前模型服务（${modelDisplay}）已连续多次触发限流或配额冷却（约 ${elapsedMin} 分钟内已受限 ${entry.consecutiveHits} 次${retryAfterSec !== null ? `，预计约 ${retryAfterSec} 秒后会自动重试` : ''}）。系统会自动等待恢复；如果你急需继续，可以稍后再试或切换其他模型。`
    : `ALERT: ${actorLabel} hit consecutive all-slots 429/quota cooldown on ${modelDisplay} (${entry.consecutiveHits}x over ${elapsedMin}m${retryAfterSec !== null ? `, next retry in ~${retryAfterSec}s` : ''}). All slots for this model are throttled; consider holding this worker (ctx actor hold ${input.actor.id}) or switching/re-delegating to another model family.`;

  const alert: InboxPostInput = {
    targetActorId,
    senderId: input.actor.id,
    kind: 'alert',
    readUrgency: 'now',
    ...(input.issueId ? { refId: input.issueId } : {}),
    dedupKey,
    payload: {
      event: 'runner.rate_limit.all_slots_cooldown',
      priority: 'high',
      severity: 'warn',
      reason: 'all_slots_rate_limited_429',
      actorId: input.actor.id,
      actorName: input.actor.name,
      parentId: input.actor.parentId,
      engine: input.engine,
      rawCli: input.rawCli,
      ...(modelFamilyClean ? { modelFamily: modelFamilyClean } : {}),
      ...(resolvedModelClean ? { model: resolvedModelClean } : {}),
      consecutiveHits: entry.consecutiveHits,
      thresholdHits: policy.minHits,
      elapsedMs,
      firstHitAtMs: entry.firstHitAtMs,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(input.issueId ? { issueId: input.issueId } : {}),
      ts: nowMs,
      text: alertText,
    },
  };

  const capturedEntry = entry;
  return {
    consecutiveHits: entry.consecutiveHits,
    elapsedMs,
    thresholdCrossed: true,
    alert,
    rollbackAlert: () => {
      if (tracker.get(key) === capturedEntry) {
        capturedEntry.alerted = false;
        capturedEntry.alertedAtMs = null;
      }
    },
  };
}

export function clearAllCooldownSpinState(opts: {
  store?: Pick<ReadOnlyLocalStore, 'dbPath'> | null;
  actorId: string;
  tracker?: Map<string, AllCooldownSpinEntry>;
}): void {
  const tracker = opts.tracker ?? defaultSpinTracker;
  const prefix = `${opts.store?.dbPath ?? ''}::${opts.actorId}::`;
  for (const key of tracker.keys()) {
    if (key.startsWith(prefix)) {
      tracker.delete(key);
    }
  }
}
