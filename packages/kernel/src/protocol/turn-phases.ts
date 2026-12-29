import { createHistogram, type RecordableHistogram } from 'node:perf_hooks';
import { findSecretViolation } from '../../../platform/src/index.ts';
import type { ActiveTurn } from '../scheduler/turn-scheduler.ts';
import type { BoundaryRequest, TurnAttemptSettlementInput } from './types.ts';

const PHASES = ['queueWaitMs', 'harnessSpawnMs', 'llmTtftMs', 'toolExecMs', 'totalMs'] as const;
const SLOW_MS = 60_000;
type Phase = typeof PHASES[number];
type Outcome = TurnAttemptSettlementInput['status'] | 'stalled';
type Durations = Record<Phase, number | null>;
type Sample = Durations & {
  at: number; actor: string | null; driver: string | null; model: string | null;
  outcome: Outcome; retryReason: string | null;
};
type Bucket = { histogram: RecordableHistogram; max: number };
type Group = Map<Phase, Bucket>;

function bucket(group: Group, phase: Phase): Bucket {
  let entry = group.get(phase);
  if (!entry) {
    entry = { histogram: createHistogram({ figures: 2, highest: 2 ** 40 }), max: 0 };
    group.set(phase, entry);
  }
  return entry;
}

function summarize(group: Group) {
  return Object.fromEntries(PHASES.map(phase => {
    const item = group.get(phase);
    if (!item || item.histogram.count === 0) return [phase, { count: 0, p50: null, p95: null, max: null }];
    // HDR records positive integers. Undo the one millisecond offset, including true zeroes.
    const percentile = (p: number) => Math.min(item.max, item.histogram.percentile(p) - 1);
    return [phase, { count: item.histogram.count, p50: percentile(50), p95: percentile(95), max: item.max }];
  }));
}

function timestamp(value: number): number {
  return Number.isFinite(value) ? Math.round(value) : Date.now();
}

function duration(value: unknown, maxMs = 1e11): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= maxMs ? Math.round(value) : null;
}

function label(value: unknown): string | null {
  return typeof value === 'string' && /^[\w.-]+(?:[:/][\w.-]+)*$/.test(value) &&
    value.length <= 96 && !findSecretViolation(value) ? value : null;
}

// Never return arbitrary provider messages, exception text, or retry signatures.
function reasonCode(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return /^(?:turn_already_active|tool_call_during_handshake|account_fatal|rate_limited|user_abort|max_steps_reached|output_truncated|context_hard_limit_exceeded|context_pressure_interrupt|ttft_timeout|timeout|model_404|model_access_denied|auth_error|client_400|provider_5xx|provider_error|agy_cli_exit_1|harness_nonzero_exit|turn_failed|turn_lease_expired|runner_disconnect|runner_drain)(?=[:\s]|$)/.exec(value)?.[0] ?? null;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

/** One committed execution lease per observation. API steps contain cumulative
 * timings, so only keep the final step. A later release of that lease is a no-op. */
export class TurnPhaseMetrics {
  private readonly settled = new WeakSet<ActiveTurn>();
  private readonly lifetime: Group = new Map();
  private readonly minutes = new Map<number, Group>();
  private readonly recent: Sample[] = [];
  private readonly readModel: (actorId: string) => unknown;

  constructor(readModel: (actorId: string) => unknown) { this.readModel = readModel; }

  finish(turn: ActiveTurn, at: number, outcome: Outcome, reason?: string, boundary?: BoundaryRequest): void {
    // Commit hooks must continue through lease recovery even if a telemetry
    // field or the native histogram fails.
    try {
      this.record(turn, timestamp(at), outcome, reason, boundary);
    } catch { /* best-effort diagnostics */ }
  }

  private record(turn: ActiveTurn, at: number, outcome: Outcome, reason?: string, boundary?: BoundaryRequest): void {
    if (this.settled.has(turn)) return;
    this.settled.add(turn);
    const meta = boundary?.messages?.findLast(msg => msg.role === 'assistant' && msg.meta)?.meta ?? {};
    const timing = object(meta.timing);
    const retry = object(meta.turnRetry);
    const queueWaitMs = duration(timing.inboxQueueWaitMs ?? meta.queueMs);
    const wall = duration(timing.turnWallMs ?? meta.durationMs);
    const elapsed = wall === null ? duration(at - turn.startedAt) : wall + (duration(timing.priorAttemptsWallMs) ?? 0);
    const times = {
      queueWaitMs, harnessSpawnMs: timing.spawnReadyMeasured === false ? null : duration(timing.harnessSpawnMs),
      llmTtftMs: duration(timing.llmTtftMs ?? meta.ttftMs), toolExecMs: duration(timing.toolExecMs ?? meta.toolMs),
      totalMs: elapsed === null ? null : duration((queueWaitMs ?? 0) + elapsed, 3e11),
    };
    const minute = Math.floor(at / 60_000);
    let current = this.minutes.get(minute);
    if (!current) {
      current = new Map();
      for (const key of this.minutes.keys()) if (key <= minute - 60 || key > minute) this.minutes.delete(key);
      this.minutes.set(minute, current);
    }
    for (const phase of PHASES) {
      const value = times[phase];
      if (value === null) continue;
      for (const group of [this.lifetime, current]) {
        const b = bucket(group, phase);
        b.histogram.record(value + 1);
        b.max = Math.max(b.max, value);
      }
    }
    const retryReason = reasonCode(meta.errorCode) ?? reasonCode(reason) ?? reasonCode(retry.reason) ??
      ((duration(timing.attemptCount) ?? 0) > 1 ? 'driver_retry' :
        (retry.attempt || boundary?.quarantine) ? 'retry' : reason ? 'other' : null);
    if ((times.totalMs ?? 0) < SLOW_MS && !retryReason && (outcome === 'completed' || outcome === 'released')) return;
    let model = label(meta.model);
    if (!model) {
      try { model = label(this.readModel(turn.actorId)); } catch { /* actor removed */ }
    }
    this.recent.unshift({
      at, actor: label(turn.actorId), driver: label(meta.driverId ?? meta.delegateProvider ?? meta.runtimeMode ?? meta.engine),
      model, ...times, outcome, retryReason,
    });
    if (this.recent.length > 20) this.recent.pop();
  }

  snapshot(now = Date.now()) {
    const minute = Math.floor(timestamp(now) / 60_000);
    const hour: Group = new Map();
    for (const [key, group] of this.minutes) {
      if (key <= minute - 60 || key > minute) continue;
      for (const [phase, part] of group) {
        const merged = bucket(hour, phase);
        merged.histogram.add(part.histogram);
        merged.max = Math.max(merged.max, part.max);
      }
    }
    return {
      slowThresholdMs: SLOW_MS, window1h: summarize(hour), lifetime: summarize(this.lifetime),
      recent: this.recent.map(sample => ({ ...sample })),
    };
  }
}
