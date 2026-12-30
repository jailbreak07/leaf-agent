// Atomic persistence helpers for active / pending-notification background tasks.
// Stores routing metadata, process identity and bounded exit details (NEVER persists `bgNotifyToken`) so an abrupt crash
// or temporary Kernel outage during `execd` shutdown can be reconciled and notified on restart.
// Thin public facade over cohesive domain submodules under `./background-persistence/`.

export {
	parseDarwinBootTimeOutput,
	parseWindowsBootTimeOutput,
	readHostBootId,
} from "../../../platform/src/index.ts";

export {
	captureBackgroundGroup,
	detectUntrackedLiveChildPid,
	terminateBackgroundGroup,
	type BackgroundGroupReapOutcome,
	type BackgroundProcessOps,
	type GroupIdentity,
} from "./background-persistence/process-group.ts";

export {
	BackgroundTaskStateFile,
	isExpiredNotification,
	MAX_PERSISTED_PENDING_AGE_MS,
	resolveBackgroundTasksStateFilePath,
	type PersistedBackgroundTaskRecord,
	type PersistedBackgroundTaskStateKind,
} from "./background-persistence/state-file.ts";

export {
	reconcilePersistedInterruptedTasks,
	type ReconcileInterruptedTasksResult,
} from "./background-persistence/reconcile.ts";
