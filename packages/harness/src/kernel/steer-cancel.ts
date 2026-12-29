// Pure steer/cancel priority state machine (single source of truth).
// Strict total order: stop > close > steer, single cancel per prompt, reclaim timeout escalation.

import type { ArtifactRef } from '../contracts/records.ts';
import type { CancelReason } from '../contracts/session.ts';
import type { SteerCapability } from '../contracts/driver.ts';

export const DEFAULT_CANCEL_GRACE_MS = 4_000;

export const CANCEL_REASON_PRIORITY: Readonly<Record<CancelReason, 1 | 2 | 3>> = {
  steer: 1,
  close: 2,
  stop: 3,
};

export function compareCancelReason(a: CancelReason, b: CancelReason): number {
  return CANCEL_REASON_PRIORITY[a] - CANCEL_REASON_PRIORITY[b];
}

export function higherCancelReason(
  a: CancelReason | null,
  b: CancelReason | null,
): CancelReason | null {
  if (!a) return b;
  if (!b) return a;
  return compareCancelReason(a, b) >= 0 ? a : b;
}

export type SteerCancelPhase = 'idle' | 'active' | 'cancelling' | 'reclaiming' | 'settled';

export interface PendingSteerPayload {
  readonly inputId: string;
  readonly text: string;
  readonly artifacts?: readonly ArtifactRef[];
}

export interface SteerCancelState {
  readonly phase: SteerCancelPhase;
  readonly activeInputId: string | null;
  readonly activeReason: CancelReason | null;
  readonly cancelDispatchedForInputId: string | null;
  readonly pendingSteer: PendingSteerPayload | null;
  readonly cancelRequestedAtMs: number | null;
  readonly reclaimDeadlineMs: number | null;
  readonly reclaimTimedOut: boolean;
}

export type SteerCancelAction =
  | { readonly type: 'turn_started'; readonly inputId: string }
  | {
      readonly type: 'request_cancel';
      readonly reason: CancelReason;
      readonly nowMs: number;
      readonly graceMs?: number;
    }
  | {
      readonly type: 'request_steer';
      readonly inputId: string;
      readonly text: string;
      readonly artifacts?: readonly ArtifactRef[];
      readonly mode: SteerCapability;
      readonly nowMs: number;
      readonly graceMs?: number;
    }
  | { readonly type: 'reclaim_timeout'; readonly nowMs: number }
  | { readonly type: 'turn_settled'; readonly inputId?: string }
  | { readonly type: 'reset' };

export type SteerCancelEffect =
  | { readonly type: 'dispatch_cancel'; readonly inputId: string; readonly reason: CancelReason }
  | {
      readonly type: 'dispatch_steer';
      readonly inputId: string;
      readonly text: string;
      readonly artifacts?: readonly ArtifactRef[];
    }
  | {
      readonly type: 'dispatch_prompt';
      readonly inputId: string;
      readonly text: string;
      readonly artifacts?: readonly ArtifactRef[];
    }
  | { readonly type: 'escalate_reclaim'; readonly inputId: string; readonly reason: CancelReason }
  | { readonly type: 'steer_dropped'; readonly inputId: string; readonly reason: CancelReason }
  | { readonly type: 'reject_steer'; readonly inputId: string; readonly message: string };

export interface SteerCancelTransition {
  readonly state: SteerCancelState;
  readonly effects: readonly SteerCancelEffect[];
}

export function createInitialSteerCancelState(): SteerCancelState {
  return {
    phase: 'idle',
    activeInputId: null,
    activeReason: null,
    cancelDispatchedForInputId: null,
    pendingSteer: null,
    cancelRequestedAtMs: null,
    reclaimDeadlineMs: null,
    reclaimTimedOut: false,
  };
}

export function reduceSteerCancel(
  state: SteerCancelState,
  action: SteerCancelAction,
): SteerCancelTransition {
  switch (action.type) {
    case 'reset':
      return { state: createInitialSteerCancelState(), effects: [] };

    case 'turn_started':
      return {
        state: {
          phase: 'active',
          activeInputId: action.inputId,
          activeReason: null,
          cancelDispatchedForInputId: null,
          pendingSteer: null,
          cancelRequestedAtMs: null,
          reclaimDeadlineMs: null,
          reclaimTimedOut: false,
        },
        effects: [],
      };

    case 'request_cancel': {
      if (!state.activeInputId || state.phase === 'idle' || state.phase === 'settled') {
        const effects: SteerCancelEffect[] = [];
        if (state.pendingSteer && action.reason !== 'steer') {
          effects.push({
            type: 'steer_dropped',
            inputId: state.pendingSteer.inputId,
            reason: action.reason,
          });
        }
        return {
          state: {
            ...state,
            activeReason: null,
            pendingSteer: action.reason === 'steer' ? state.pendingSteer : null,
          },
          effects,
        };
      }

      const prevReason = state.activeReason;
      const mergedReason = higherCancelReason(prevReason, action.reason) ?? action.reason;
      const effects: SteerCancelEffect[] = [];

      // Escalation to close/stop always discards any staged steer payload.
      let nextPendingSteer = state.pendingSteer;
      if (nextPendingSteer && compareCancelReason(mergedReason, 'steer') > 0) {
        effects.push({
          type: 'steer_dropped',
          inputId: nextPendingSteer.inputId,
          reason: mergedReason,
        });
        nextPendingSteer = null;
      }

      const alreadyCancelledPrompt = state.cancelDispatchedForInputId === state.activeInputId;
      const graceMs = Math.max(50, action.graceMs ?? DEFAULT_CANCEL_GRACE_MS);

      if (!alreadyCancelledPrompt) {
        effects.push({
          type: 'dispatch_cancel',
          inputId: state.activeInputId,
          reason: mergedReason,
        });
      } else if (
        state.phase === 'reclaiming' &&
        prevReason !== 'stop' &&
        mergedReason === 'stop'
      ) {
        effects.push({
          type: 'escalate_reclaim',
          inputId: state.activeInputId,
          reason: 'stop',
        });
      }

      const cancelRequestedAtMs = state.cancelRequestedAtMs ?? action.nowMs;
      const candidateDeadline = action.nowMs + graceMs;
      const reclaimDeadlineMs =
        state.reclaimDeadlineMs === null
          ? candidateDeadline
          : Math.min(state.reclaimDeadlineMs, candidateDeadline);

      return {
        state: {
          ...state,
          phase: state.phase === 'reclaiming' ? 'reclaiming' : 'cancelling',
          activeReason: mergedReason,
          cancelDispatchedForInputId: state.activeInputId,
          pendingSteer: nextPendingSteer,
          cancelRequestedAtMs,
          reclaimDeadlineMs,
        },
        effects,
      };
    }

    case 'request_steer': {
      // If close or stop is already active, steer is strictly lower priority and rejected.
      if (state.activeReason && compareCancelReason(state.activeReason, 'steer') > 0) {
        return {
          state,
          effects: [
            {
              type: 'reject_steer',
              inputId: action.inputId,
              message: `Cannot steer while higher-priority "${state.activeReason}" cancellation is active`,
            },
          ],
        };
      }

      if (action.mode === 'none') {
        return {
          state,
          effects: [
            {
              type: 'reject_steer',
              inputId: action.inputId,
              message: 'Driver does not support steering active turns',
            },
          ],
        };
      }

      if (!state.activeInputId || state.phase === 'idle' || state.phase === 'settled') {
        return {
          state,
          effects: [
            {
              type: 'dispatch_prompt',
              inputId: action.inputId,
              text: action.text,
              ...(action.artifacts ? { artifacts: action.artifacts } : {}),
            },
          ],
        };
      }

      if (
        (action.mode === 'native' || action.mode === 'prompt_concurrent') &&
        state.phase === 'active'
      ) {
        return {
          state,
          effects: [
            {
              type: 'dispatch_steer',
              inputId: action.inputId,
              text: action.text,
              ...(action.artifacts ? { artifacts: action.artifacts } : {}),
            },
          ],
        };
      }

      // cancel_resend (or already cancelling for steer): stage latest steer and ensure single cancel.
      const effects: SteerCancelEffect[] = [];
      if (state.pendingSteer) {
        effects.push({
          type: 'steer_dropped',
          inputId: state.pendingSteer.inputId,
          reason: 'steer',
        });
      }

      const pendingSteer: PendingSteerPayload = {
        inputId: action.inputId,
        text: action.text,
        ...(action.artifacts ? { artifacts: action.artifacts } : {}),
      };

      const alreadyCancelledPrompt = state.cancelDispatchedForInputId === state.activeInputId;
      const graceMs = Math.max(50, action.graceMs ?? DEFAULT_CANCEL_GRACE_MS);

      if (!alreadyCancelledPrompt) {
        effects.push({
          type: 'dispatch_cancel',
          inputId: state.activeInputId,
          reason: 'steer',
        });
      }

      return {
        state: {
          ...state,
          phase: state.phase === 'reclaiming' ? 'reclaiming' : 'cancelling',
          activeReason: higherCancelReason(state.activeReason, 'steer'),
          cancelDispatchedForInputId: state.activeInputId,
          pendingSteer,
          cancelRequestedAtMs: state.cancelRequestedAtMs ?? action.nowMs,
          reclaimDeadlineMs: state.reclaimDeadlineMs ?? action.nowMs + graceMs,
        },
        effects,
      };
    }

    case 'reclaim_timeout': {
      if (
        state.phase !== 'cancelling' ||
        !state.activeInputId ||
        !state.activeReason ||
        state.reclaimDeadlineMs === null ||
        action.nowMs < state.reclaimDeadlineMs
      ) {
        return { state, effects: [] };
      }

      return {
        state: {
          ...state,
          phase: 'reclaiming',
          reclaimTimedOut: true,
        },
        effects: [
          {
            type: 'escalate_reclaim',
            inputId: state.activeInputId,
            reason: state.activeReason,
          },
        ],
      };
    }

    case 'turn_settled': {
      if (action.inputId && state.activeInputId && action.inputId !== state.activeInputId) {
        return { state, effects: [] };
      }

      const effects: SteerCancelEffect[] = [];
      const shouldDispatchPendingSteer =
        state.pendingSteer !== null &&
        (state.activeReason === null || state.activeReason === 'steer');

      if (shouldDispatchPendingSteer && state.pendingSteer) {
        effects.push({
          type: 'dispatch_prompt',
          inputId: state.pendingSteer.inputId,
          text: state.pendingSteer.text,
          ...(state.pendingSteer.artifacts ? { artifacts: state.pendingSteer.artifacts } : {}),
        });
      } else if (state.pendingSteer && state.activeReason) {
        effects.push({
          type: 'steer_dropped',
          inputId: state.pendingSteer.inputId,
          reason: state.activeReason,
        });
      }

      return {
        state: {
          phase: 'settled',
          activeInputId: null,
          activeReason: null,
          cancelDispatchedForInputId: null,
          pendingSteer: null,
          cancelRequestedAtMs: null,
          reclaimDeadlineMs: null,
          reclaimTimedOut: false,
        },
        effects,
      };
    }
  }
}
