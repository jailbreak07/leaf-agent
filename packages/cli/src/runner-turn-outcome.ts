// Public compatibility surface for runner turn outcome helpers.
export type { RunnerTurnState, TurnFailureFlags, WorkspaceBudgetWaitEntry } from './runner-turn-outcome/state.ts';
export { pruneTerminalActorTurnState, stillDeniedCli, reconcileWorkspaceBudgetWaits } from './runner-turn-outcome/state.ts';
export { createGuardedModelProvider, handleRunnerTurnFailure } from './runner-turn-outcome/failure.ts';
export { settleRunnerTurnSummary } from './runner-turn-outcome/summary.ts';
