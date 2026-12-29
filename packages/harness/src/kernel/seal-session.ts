// Safe, idempotent session sealing and immutable terminal summary builder.

import { classifyFailure, type ClassifiedFailure } from '../contracts/failure.ts';
import type { ArtifactRef } from '../contracts/records.ts';
import type { ContextUsageSnapshot, SessionUsageReport } from '../contracts/session.ts';
import type { FoldedSessionState } from './fold-state.ts';

export type TerminalSessionOutcome = 'completed' | 'cancelled' | 'failed' | 'exited';

export interface SessionTerminalSummary {
  readonly sessionId: string;
  readonly externalSessionId: string | null;
  readonly driverId: string;
  readonly sealed: boolean;
  readonly sealedAt: number;
  readonly lastSeq: number;
  readonly outcome: TerminalSessionOutcome;
  readonly failure?: ClassifiedFailure;
  readonly finalText: string;
  readonly thinkingText: string;
  readonly usage: SessionUsageReport;
  readonly contextUsage: ContextUsageSnapshot | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly permissionMode: string | null;
  readonly artifacts: readonly ArtifactRef[];
  readonly turnCount: number;
  readonly completedToolsCount: number;
  readonly danglingToolsCount: number;
  readonly exitCode: number | null;
  readonly exitSignal: NodeJS.Signals | null;
  readonly sealError?: string;
}

export interface TerminalSummaryMeta {
  readonly driverId: string;
  readonly externalSessionId?: string | null;
  readonly sealed?: boolean;
  readonly sealedAt?: number;
  readonly overrideOutcome?: TerminalSessionOutcome;
  readonly overrideFailure?: ClassifiedFailure;
  readonly sealError?: string;
}

export interface SealSessionOptions {
  readonly reason?: string;
  readonly outcome?: TerminalSessionOutcome;
  readonly failure?: ClassifiedFailure;
  readonly nowMs?: number;
}

export interface SessionSealerConfig {
  readonly driverId: string;
  readonly getState: () => FoldedSessionState;
  readonly getExternalSessionId?: () => string | null;
  readonly onSeal?: (opts: SealSessionOptions) => Promise<void> | void;
  readonly now?: () => number;
}

export interface SessionSealer {
  seal(opts?: SealSessionOptions): Promise<SessionTerminalSummary>;
  isSealed(): boolean;
  isSealing(): boolean;
  getSummary(): SessionTerminalSummary | null;
  snapshotSummary(nowMs?: number): SessionTerminalSummary;
}

function resolveTerminalOutcome(
  state: FoldedSessionState,
  overrideOutcome?: TerminalSessionOutcome,
  failure?: ClassifiedFailure,
): TerminalSessionOutcome {
  if (overrideOutcome) return overrideOutcome;
  if (failure) {
    return failure.kind === 'cancelled' ? 'cancelled' : 'failed';
  }
  if (state.lastTurnOutcome) return state.lastTurnOutcome;
  if (state.turnState === 'cancelled') return 'cancelled';
  if (state.turnState === 'failed') return 'failed';
  if (state.turnState === 'completed') return 'completed';
  if (state.lifecycle === 'exited') {
    if (state.exitCode === 0 && !state.exitSignal) return 'completed';
    return 'exited';
  }
  return 'exited';
}

/** Pure immutable terminal summary builder from folded session state. */
export function buildTerminalSummary(
  state: FoldedSessionState,
  meta: TerminalSummaryMeta,
): SessionTerminalSummary {
  const failure =
    meta.overrideFailure ??
    state.lastFailure ??
    (state.lifecycle === 'exited' &&
    ((state.exitCode !== null && state.exitCode !== 0) || state.exitSignal !== null)
      ? classifyFailure({ exitCode: state.exitCode, signal: state.exitSignal })
      : undefined);

  const outcome = resolveTerminalOutcome(state, meta.overrideOutcome, failure);
  const danglingToolsCount = Object.keys(state.activeTools).length;

  return Object.freeze({
    sessionId: state.rootSessionId,
    externalSessionId: meta.externalSessionId ?? state.externalSessionId,
    driverId: meta.driverId,
    sealed: meta.sealed ?? true,
    sealedAt: meta.sealedAt ?? state.lastEventAt,
    lastSeq: state.lastSeq,
    outcome,
    ...(failure ? { failure } : {}),
    finalText: state.finalText,
    thinkingText: state.thinkingText,
    usage: {
      root: { ...state.usage.root },
      withChildren: { ...state.usage.withChildren },
    },
    contextUsage: state.contextUsage ? { ...state.contextUsage } : null,
    model: state.model,
    effort: state.effort,
    permissionMode: state.permissionMode,
    artifacts: [...state.artifacts],
    turnCount: state.turnCount,
    completedToolsCount: state.completedToolsCount,
    danglingToolsCount,
    exitCode: state.exitCode,
    exitSignal: state.exitSignal,
    ...(meta.sealError ? { sealError: meta.sealError } : {}),
  });
}

/**
 * Creates a safe, idempotent, single-flight session sealer.
 * - Concurrent calls to `seal()` share the exact same in-flight Promise.
 * - Repeated calls after completion return the exact frozen SessionTerminalSummary without re-running `onSeal`.
 * - Errors thrown by `onSeal` are captured cleanly into `sealError` and never leave the sealer wedged.
 */
export function createSessionSealer(config: SessionSealerConfig): SessionSealer {
  const now = config.now ?? (() => Date.now());
  let settledSummary: SessionTerminalSummary | null = null;
  let inFlight: Promise<SessionTerminalSummary> | null = null;

  const snapshotSummary = (nowMs?: number): SessionTerminalSummary => {
    if (settledSummary) return settledSummary;
    const state = config.getState();
    return buildTerminalSummary(state, {
      driverId: config.driverId,
      externalSessionId: config.getExternalSessionId?.() ?? state.externalSessionId,
      sealed: false,
      sealedAt: nowMs ?? now(),
    });
  };

  const seal = (opts: SealSessionOptions = {}): Promise<SessionTerminalSummary> => {
    if (settledSummary) return Promise.resolve(settledSummary);
    if (inFlight) return inFlight;

    // Assign inFlight BEFORE running config.onSeal(opts) so isSealing() is immediately true
    // even during the synchronous prelude of onSeal() (e.g. observer flushes or spi.dispose() entry).
    let resolveSeal!: (summary: SessionTerminalSummary) => void;
    inFlight = new Promise<SessionTerminalSummary>((resolve) => {
      resolveSeal = resolve;
    });

    void (async () => {
      let sealError: string | undefined;
      if (config.onSeal) {
        try {
          await config.onSeal(opts);
        } catch (err: unknown) {
          sealError = err instanceof Error ? err.message : String(err);
        }
      }

      const state = config.getState();
      const summary = buildTerminalSummary(state, {
        driverId: config.driverId,
        externalSessionId: config.getExternalSessionId?.() ?? state.externalSessionId,
        sealed: true,
        sealedAt: opts.nowMs ?? now(),
        overrideOutcome: opts.outcome,
        overrideFailure: opts.failure,
        sealError,
      });

      settledSummary = summary;
      inFlight = null;
      resolveSeal(summary);
    })();

    return inFlight;
  };

  return {
    seal,
    isSealed: () => settledSummary !== null,
    isSealing: () => inFlight !== null,
    getSummary: () => settledSummary,
    snapshotSummary,
  };
}
