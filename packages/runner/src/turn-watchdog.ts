// Layered turn timeout watchdog + step-boundary user-input interrupt controller.
// - Watchdog tracks initial setup/first-progress timeout (default 2m before first model/tool
//   progress), silent model/tool windows and a non-renewable hard cap using monotonic hrtime.
// - Step-boundary interrupt controller waits for any active tool step to finish (up to
//   short grace window, default 12s) before cleanly aborting the turn.

export {
  DEFAULT_ADMISSION_QUEUE_TIMEOUT_MS,
  DEFAULT_TURN_TIMEOUT_POLICY,
  OUTER_FALLBACK_TIMEOUT_MS,
  PERSISTENT_TURN_TIMEOUT_POLICY,
  resolveTurnTimeoutPolicy,
  summarizeTimeoutInput,
  type ResolveTurnTimeoutOptions,
  type TurnTimeoutPolicy,
} from './turn-watchdog/policy.ts';

export {
  createTurnWatchdog,
  type TurnTimeoutSnapshot,
  type TurnWatchdogHandle,
  type TurnWatchdogTimeoutReason,
} from './turn-watchdog/watchdog.ts';

export {
  DEFAULT_USER_INTERRUPT_STEP_GRACE_MS,
  createActiveToolKeyTracker,
  createStepBoundaryInterruptController,
  resolveUserInterruptStepGraceMs,
  type ActiveToolKeyTracker,
  type StepBoundaryInterruptController,
} from './turn-watchdog/interrupt-controller.ts';
