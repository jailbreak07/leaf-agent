// BackgroundTaskRegistry for @leaf/execd:
// - Decouples foreground bash wait-timeout from process termination (`backgrounded: true`, `bg_<id>`).
// - Preserves `ctxProxy`, worktree GC ref-counts, and detached admission cgroups until actual exit.
// - Enforces per-actor (`8`) and daemon-wide (`32`) active capacity bounds + 256 KiB/stream output buffers.

import { DEFAULT_BG_MAX_STREAM_BYTES, type SandboxExecResult } from "../../sandbox/driver.ts";
import {
	applyAuthorizedTaskExtension, createAuthzActorLookup, createPromotedTaskEntry,
	DEFAULT_MAX_KNOWN_ACTOR_LINEAGE, dispatchBackgroundTaskRpc, evictActorLineageEntry,
	evictSettledCompletedHistory, killMatchingActiveTasks,
	listAuthorizedTaskSnapshots, markAndKillTaskEntry, queryActiveTaskSummaries,
	requireAuthorizedTaskEntry, sleepMs, toBackgroundTaskSnapshot, updateActorLineageCache,
	type ActorLineageNode, type InternalBackgroundTask, type PromoteBackgroundTaskInput,
	type PromoteBackgroundTaskResult, type RecordActorLineageInput,
} from "../background-authz.ts";
import {
	emitExitTaskWakeup, emitOverdueTaskAlert, executePrivilegedBgNotify,
	MAX_ESCALATION_HOPS, resolveMultiHopEscalationTargets, scheduleTaskOverdueTimer,
} from "../background-escalation.ts";
import {
	BackgroundTaskError, createKernelSocketNotifier, formatBackgroundedBashResult,
	formatDurationHuman, parseExtendDurationMs, summarizeCommand,
	type ActiveBackgroundTasksQueryInput, type ActiveBackgroundTasksQueryResult,
	type ActiveBackgroundTaskSummary, type BackgroundTaskErrorCode,
	type BackgroundTaskInboxMessage, type BackgroundTaskKernelActorInfo,
	type BackgroundTaskNotifier, type BackgroundTaskSnapshot, type BackgroundTaskStatus,
} from "../background-notifier.ts";
import {
	BackgroundTaskStateFile, captureBackgroundGroup, detectUntrackedLiveChildPid, isExpiredNotification,
	reconcilePersistedInterruptedTasks, resolveBackgroundTasksStateFilePath,
	type BackgroundProcessOps, type PersistedBackgroundTaskRecord, type PersistedBackgroundTaskStateKind,
	type ReconcileInterruptedTasksResult,
} from "../background-persistence.ts";
import { isTrustedSandboxActorKind } from "../bash-admission.ts";

export {
	BackgroundTaskError, createKernelSocketNotifier, DEFAULT_MAX_KNOWN_ACTOR_LINEAGE,
	executePrivilegedBgNotify, formatBackgroundedBashResult, formatDurationHuman, MAX_ESCALATION_HOPS,
	parseExtendDurationMs, resolveBackgroundTasksStateFilePath, resolveMultiHopEscalationTargets,
	summarizeCommand,
	type ActiveBackgroundTasksQueryInput, type ActiveBackgroundTasksQueryResult,
	type ActiveBackgroundTaskSummary, type BackgroundTaskErrorCode,
	type BackgroundTaskInboxMessage, type BackgroundTaskKernelActorInfo,
	type BackgroundTaskNotifier, type BackgroundTaskSnapshot, type BackgroundTaskStatus,
	type PersistedBackgroundTaskRecord, type PersistedBackgroundTaskStateKind,
	type PromoteBackgroundTaskInput, type PromoteBackgroundTaskResult,
	type ReconcileInterruptedTasksResult, type RecordActorLineageInput,
};

export const DEFAULT_MAX_BG_TASKS_PER_ACTOR = 8;
export const DEFAULT_MAX_BG_TASKS_TOTAL = 32;
export const DEFAULT_MAX_COMPLETED_BG_TASKS = 128;
export const DEFAULT_BG_NOTIFY_COORDINATOR_MS = 15 * 60_000;
export const DEFAULT_BG_NOTIFY_WORKER_MS = 5 * 60_000;
const EXPLICIT_KILL_GRACE_MS = 300;
const TEARDOWN_WAIT_BOUND_MS = 2_500;
const DEFAULT_CLOSE_NOTIFY_TIMEOUT_MS = 5_000;
const DEFAULT_RECONCILE_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000, 60_000];
const MAX_CANCELLED_ORIGIN_CALLS = 256;

export interface BackgroundTaskRegistryOptions {
	env?: NodeJS.ProcessEnv;
	maxPerActor?: number;
	maxTotal?: number;
	maxCompletedHistory?: number;
	maxKnownActorLineage?: number;
	maxStreamBytes?: number;
	coordinatorNotifyAfterMs?: number;
	workerNotifyAfterMs?: number;
	defaultKernelSockPath?: string | null;
	stateFilePath?: string | null;
	socketPath?: string | null;
	legacyStateFilePaths?: readonly string[];
	ignoreAmbientDataDirInTest?: boolean;
	teardownWaitBoundMs?: number;
	closeNotifyTimeoutMs?: number;
	reconcileRetryDelaysMs?: readonly number[];
	notifier?: BackgroundTaskNotifier;
	onNotification?: (msg: BackgroundTaskInboxMessage) => void | Promise<void>;
	processOps?: BackgroundProcessOps;
	now?: () => number;
	log?: (entry: Record<string, unknown>) => void;
}

function parsePositiveIntEnv(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
	const raw = env[key]?.trim();
	if (!raw) return fallback;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback;
}

import { BackgroundTaskRegistryExecution } from "./registry-execution.ts";

export class BackgroundTaskRegistryReconcile extends BackgroundTaskRegistryExecution {
	protected scheduleReconcileRetry(reason: string): void {
		if (this.closed || this.reconciling || this.stateFile.superseded || this.pendingRestartNotifications.size === 0) return;
		if (this.reconcileRetryTimer || this.reconcileRetryDelaysMs.length === 0) return;
		const lastIdx = this.reconcileRetryDelaysMs.length - 1;
		const delayMs = Math.max(10, this.reconcileRetryDelaysMs[Math.min(this.reconcileRetryAttempt, lastIdx)]!);
		this.reconcileRetryAttempt = Math.min(this.reconcileRetryAttempt + 1, lastIdx);
		this.reconcileRetryTimerDelayMs = delayMs;
		const timer = setTimeout(() => {
			this.reconcileRetryTimer = null;
			this.reconcileRetryTimerDelayMs = null;
			if (this.closed) return;
			void this.reconcileInterruptedTasks(reason).catch(() => {});
		}, delayMs);
		timer.unref();
		this.reconcileRetryTimer = timer;
	}

	async reconcileInterruptedTasks(reason = "execd_restarted"): Promise<ReconcileInterruptedTasksResult> {
		if (this.closed) {
			return { reconciled: 0, delivered: 0, suppressed: 0, retained: this.pendingRestartNotifications.size };
		}
		if (this.reconcileInFlight) return this.reconcileInFlight;
		const run = this.performReconcileInterruptedTasks(reason).finally(() => {
			if (this.reconcileInFlight === run) this.reconcileInFlight = null;
		});
		this.reconcileInFlight = run;
		return run;
	}

	protected async performReconcileInterruptedTasks(reason: string): Promise<ReconcileInterruptedTasksResult> {
		this.reconciling = true;
		this.clearReconcileRetryTimer();
		let result: ReconcileInterruptedTasksResult | null = null;
		try {
			await this.enqueuePersistState((records) => {
				for (const record of records) {
					if (!this.tasks.has(record.taskId)) this.pendingRestartNotifications.set(record.taskId, record);
				}
			});
			if (this.stateFile.superseded) {
				return { reconciled: 0, delivered: 0, suppressed: 0, retained: 0 };
			}
			result = await reconcilePersistedInterruptedTasks({
				reason,
				now: this.now,
				isClosed: () => this.closed,
				isSuperseded: () => this.stateFile.superseded,
				pendingRestartNotifications: this.pendingRestartNotifications,
				defaultKernelSockPath: this.defaultKernelSockPath,
				alertDeps: this.alertDeps(),
				enqueuePersistState: () => this.enqueuePersistState(),
				processOps: this.processOps,
				log: this.log,
			});
			return result;
		} finally {
			this.reconciling = false;
			if (!this.closed) {
				if ((result?.retained ?? 0) > 0 || this.pendingRestartNotifications.size > 0) {
					this.scheduleReconcileRetry(reason);
				} else {
					this.reconcileRetryAttempt = 0;
				}
			}
		}
	}
}
