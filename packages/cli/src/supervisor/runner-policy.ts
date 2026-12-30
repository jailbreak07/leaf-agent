export interface SupervisorRunnerShutdownBudgets {
  readonly reserveMs: number;
  readonly runnerStopBudgetMs: number;
  readonly drainGraceMs: number;
  readonly abortGraceMs: number;
}

/**
 * Splits supervisor `shutdownTimeoutMs` across multi-process stage reserves and
 * runner two-phase graceful drain (80% Phase 1 drain, 20% Phase 2 abort) so in-flight
 * turns transition `draining -> aborting` (`drain_timeout`) and settle before `stopChild`
 * escalates to `SIGKILL`.
 */
export function computeSupervisorRunnerShutdownBudgets(
  shutdownTimeoutMs: number,
): SupervisorRunnerShutdownBudgets {
  const budget = Math.max(100, Math.floor(shutdownTimeoutMs));
  const reserveMs = Math.min(200, budget * 0.04);
  const runnerStopBudgetMs = Math.max(0, Math.floor(budget - 2.5 * reserveMs));
  const childExitReserveMs = Math.min(150, Math.floor(runnerStopBudgetMs * 0.08));
  const runnerDrainAbortBudgetMs = Math.max(0, runnerStopBudgetMs - childExitReserveMs);
  const drainGraceMs = Math.floor(runnerDrainAbortBudgetMs * 0.8);
  const abortGraceMs = Math.max(0, runnerDrainAbortBudgetMs - drainGraceMs);
  return {
    reserveMs,
    runnerStopBudgetMs,
    drainGraceMs,
    abortGraceMs,
  };
}

export interface RunnerRestartPolicy {
  readonly baseBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly maxRestartsInWindow: number;
  readonly restartWindowMs: number;
  readonly circuitCooldownMs: number;
  readonly maxCircuitCooldownMs: number;
}

export const DEFAULT_RUNNER_RESTART_POLICY: RunnerRestartPolicy = {
  baseBackoffMs: 500,
  maxBackoffMs: 30_000,
  maxRestartsInWindow: 5,
  restartWindowMs: 60_000,
  circuitCooldownMs: 60_000,
  maxCircuitCooldownMs: 300_000,
};

export interface RunnerRestartDecision {
  readonly action: 'restart' | 'circuit_open';
  readonly attempt: number;
  readonly backoffMs: number;
  readonly restartsInWindow: number;
  readonly recentTimestamps: number[];
}

function parseNonNegIntEnv(raw: string | undefined, fallback: number, min: number): number {
  if (!raw?.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

export function resolveRunnerRestartPolicy(
  env: NodeJS.ProcessEnv,
  overrides?: Partial<RunnerRestartPolicy>,
): RunnerRestartPolicy {
  const baseBackoffMs = Math.max(
    10,
    Math.floor(
      overrides?.baseBackoffMs ??
        parseNonNegIntEnv(env.LEAF_RUNNER_RESTART_BASE_MS, DEFAULT_RUNNER_RESTART_POLICY.baseBackoffMs, 10),
    ),
  );
  const maxBackoffMs = Math.max(
    baseBackoffMs,
    Math.floor(
      overrides?.maxBackoffMs ??
        parseNonNegIntEnv(env.LEAF_RUNNER_RESTART_MAX_MS, DEFAULT_RUNNER_RESTART_POLICY.maxBackoffMs, baseBackoffMs),
    ),
  );
  const maxRestartsInWindow = Math.max(
    0,
    Math.floor(
      overrides?.maxRestartsInWindow ??
        parseNonNegIntEnv(
          env.LEAF_RUNNER_RESTART_MAX_ATTEMPTS,
          DEFAULT_RUNNER_RESTART_POLICY.maxRestartsInWindow,
          0,
        ),
    ),
  );
  const restartWindowMs = Math.max(
    100,
    Math.floor(
      overrides?.restartWindowMs ??
        parseNonNegIntEnv(env.LEAF_RUNNER_RESTART_WINDOW_MS, DEFAULT_RUNNER_RESTART_POLICY.restartWindowMs, 100),
    ),
  );
  const rawCircuitCooldownMs =
    overrides?.circuitCooldownMs ??
    parseNonNegIntEnv(env.LEAF_RUNNER_CIRCUIT_COOLDOWN_MS, restartWindowMs, 0);
  const circuitCooldownMs = rawCircuitCooldownMs === 0 ? 0 : Math.max(50, Math.floor(rawCircuitCooldownMs));
  const defaultMaxCooldownMs =
    circuitCooldownMs === 0
      ? 0
      : Math.max(circuitCooldownMs, DEFAULT_RUNNER_RESTART_POLICY.maxCircuitCooldownMs);
  const maxCircuitCooldownMs =
    circuitCooldownMs === 0
      ? 0
      : Math.max(
          circuitCooldownMs,
          Math.floor(
            overrides?.maxCircuitCooldownMs ??
              parseNonNegIntEnv(
                env.LEAF_RUNNER_CIRCUIT_MAX_COOLDOWN_MS,
                defaultMaxCooldownMs,
                circuitCooldownMs,
              ),
          ),
        );
  return {
    baseBackoffMs,
    maxBackoffMs,
    maxRestartsInWindow,
    restartWindowMs,
    circuitCooldownMs,
    maxCircuitCooldownMs,
  };
}

export function computeRunnerCircuitCooldownMs(
  consecutiveOpens: number,
  policy: Pick<RunnerRestartPolicy, 'circuitCooldownMs' | 'maxCircuitCooldownMs'>,
): number {
  if (policy.circuitCooldownMs <= 0) return 0;
  const exp = Math.max(0, Math.min(10, Math.floor(consecutiveOpens) - 1));
  return Math.min(policy.maxCircuitCooldownMs, policy.circuitCooldownMs * 2 ** exp);
}

export function evaluateRunnerRestartAttempt(
  priorTimestamps: readonly number[],
  nowMs: number,
  policy: RunnerRestartPolicy,
): RunnerRestartDecision {
  const recent = priorTimestamps.filter((ts) => nowMs - ts <= policy.restartWindowMs);
  if (recent.length >= policy.maxRestartsInWindow) {
    return {
      action: 'circuit_open',
      attempt: recent.length,
      backoffMs: 0,
      restartsInWindow: recent.length,
      recentTimestamps: recent,
    };
  }
  const nextTimestamps = [...recent, nowMs];
  const attempt = nextTimestamps.length;
  const backoffMs = Math.min(policy.maxBackoffMs, policy.baseBackoffMs * 2 ** (attempt - 1));
  return {
    action: 'restart',
    attempt,
    backoffMs,
    restartsInWindow: attempt,
    recentTimestamps: nextTimestamps,
  };
}
