// Background task registry facade. Domain-specific lifecycle and reconciliation methods live in submodules.
export type { BackgroundTaskRegistryOptions } from "./background-tasks/registry-base.ts";
export { BackgroundTaskRegistry } from "./background-tasks/registry.ts";
export {
	DEFAULT_MAX_BG_TASKS_PER_ACTOR, DEFAULT_MAX_BG_TASKS_TOTAL, DEFAULT_MAX_COMPLETED_BG_TASKS,
	DEFAULT_BG_NOTIFY_COORDINATOR_MS, DEFAULT_BG_NOTIFY_WORKER_MS,
} from "./background-tasks/registry-base.ts";
export {
	BackgroundTaskError, createKernelSocketNotifier, DEFAULT_MAX_KNOWN_ACTOR_LINEAGE,
	executePrivilegedBgNotify, formatBackgroundedBashResult, formatDurationHuman, MAX_ESCALATION_HOPS,
	parseExtendDurationMs, resolveBackgroundTasksStateFilePath, resolveMultiHopEscalationTargets, summarizeCommand,
	type ActiveBackgroundTasksQueryInput, type ActiveBackgroundTasksQueryResult,
	type ActiveBackgroundTaskSummary, type BackgroundTaskErrorCode, type BackgroundTaskInboxMessage,
	type BackgroundTaskKernelActorInfo, type BackgroundTaskNotifier, type BackgroundTaskSnapshot, type BackgroundTaskStatus,
	type PersistedBackgroundTaskRecord, type PersistedBackgroundTaskStateKind, type PromoteBackgroundTaskInput,
	type PromoteBackgroundTaskResult, type ReconcileInterruptedTasksResult, type RecordActorLineageInput,
} from "./background-tasks/registry-base.ts";
