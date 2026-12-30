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

import { BackgroundTaskRegistryBase } from "./registry-base.ts";

export class BackgroundTaskRegistryExecution extends BackgroundTaskRegistryBase {
	promoteProcess(input: PromoteBackgroundTaskInput): PromoteBackgroundTaskResult {
		if (this.closed) {
			return {
				ok: false,
				reason: "closing",
				message: "execd is shutting down; refusing to background timed-out command",
			};
		}
		const totalActive = this.activeCount();
		if (totalActive >= this.maxTotal) {
			return {
				ok: false,
				reason: "total_limit",
				message: `background task pool is full (${totalActive}/${this.maxTotal} active tasks across daemon); inspect/stop old tasks with \`ctx ps --bg\` / \`ctx cancel <taskId>\``,
			};
		}
		const actorActive = this.activeCount(input.actorId);
		if (actorActive >= this.maxPerActor) {
			return {
				ok: false,
				reason: "actor_limit",
				message: `actor "${input.actorId}" reached max background tasks (${actorActive}/${this.maxPerActor}); inspect/stop old tasks with \`ctx ps --bg\` / \`ctx cancel <taskId>\``,
			};
		}

		const nowMs = this.now();
		const notifyAfterMs = this.resolveNotifyAfterMs(input.actorKind, input.notifyAfterMs);
		const { entry, initialStdout, initialStderr } = createPromotedTaskEntry(input, {
			nowMs,
			notifyAfterMs,
			maxStreamBytes: this.maxStreamBytes,
			defaultKernelSockPath: this.defaultKernelSockPath,
		});

		this.recordActorLineage(entry);
		const targetPlatform = this.processOps?.platform ?? process.platform;
		if (this.stateFilePath && (input.handle.detached || targetPlatform === "win32")) {
			const group = captureBackgroundGroup(input.handle.pid, {
				detached: input.handle.detached,
				ops: this.processOps,
			});
			if (group) {
				this.groups.set(entry, group);
			} else {
				const untrackedPid = detectUntrackedLiveChildPid(input.handle.pid, this.processOps);
				if (untrackedPid !== undefined) {
					this.untrackedPids.set(entry, untrackedPid);
				}
			}
		}
		this.tasks.set(entry.taskId, entry);
		this.scheduleOverdue(entry);
		this.enqueuePersistState();
		void input.handle.exitPromise.then((res) => this.handleProcessExit(entry, res));

		this.log?.({
			event: "execd.bg_task.promoted",
			ts: nowMs,
			taskId: entry.taskId,
			actorId: entry.actorId,
			actorKind: entry.actorKind,
			pid: input.handle.pid ?? null,
			notifyAfterMs,
		});

		return {
			ok: true,
			snapshot: toBackgroundTaskSnapshot(entry, nowMs),
			initialStdout,
			initialStderr,
		};
	}

	completeSlotDetach(taskId: string, cleanupCgroup: (() => Promise<void>) | null | undefined): void {
		const entry = this.tasks.get(taskId);
		if (!entry) {
			if (cleanupCgroup) {
				const p = cleanupCgroup().catch(() => {}).finally(() => this.pendingCleanups.delete(p));
				this.pendingCleanups.add(p);
			}
			return;
		}
		if (cleanupCgroup) {
			if (entry.finishedAt !== null && !entry.slotDetachDone) {
				const p = cleanupCgroup().catch(() => {}).finally(() => this.pendingCleanups.delete(p));
				this.pendingCleanups.add(p);
			} else {
				entry.cleanupCgroup = cleanupCgroup;
			}
		}
		const resolveDetach = entry.resolveSlotDetachDone;
		entry.resolveSlotDetachDone = null;
		entry.slotDetachDone = null;
		resolveDetach?.();
	}

	attachCgroupCleanup(taskId: string, cleanupCgroup: (() => Promise<void>) | null | undefined): void {
		this.completeSlotDetach(taskId, cleanupCgroup);
	}

	protected alertDeps() {
		return {
			notifier: this.notifier,
			hasCustomGetActor: this.hasCustomGetActor,
			hasCustomNotifier: this.hasCustomNotifier,
			onNotification: this.onNotification,
			log: this.log,
		};
	}

	protected scheduleOverdue(entry: InternalBackgroundTask): void {
		scheduleTaskOverdueTimer(entry, () => this.closed, this.now, (e) => {
			void this.handleOverdueTick(e);
		});
	}

	protected async handleOverdueTick(entry: InternalBackgroundTask): Promise<void> {
		if (this.closed || entry.finishedAt !== null) return;
		const nowMs = this.now();
		if (nowMs < entry.notifyAt) {
			this.scheduleOverdue(entry);
			return;
		}
		if (entry.status === "running") entry.status = "overdue";
		if (entry.overdueNotifiedRenewal === entry.renewalCount) return;
		entry.overdueNotifiedRenewal = entry.renewalCount;
		await emitOverdueTaskAlert(entry, nowMs, this.alertDeps());
	}

	protected async handleProcessExit(entry: InternalBackgroundTask, res: SandboxExecResult): Promise<void> {
		if (entry.overdueTimer) {
			clearTimeout(entry.overdueTimer);
			entry.overdueTimer = null;
		}
		if (entry.slotDetachDone) await entry.slotDetachDone;

		const finishedAt = this.now();
		entry.finishedAt = finishedAt;
		entry.exitCode = res.exitCode;
		entry.signal = res.signal;
		entry.status = entry.killRequested ? "killed" : "exited";

		const persistExit = this.persistExitBeforeDelivery(entry, finishedAt);

		const proxy = entry.ctxProxy;
		entry.ctxProxy = null;
		const cleanupCg = entry.cleanupCgroup;
		entry.cleanupCgroup = null;
		const releaseDirs = entry.releaseWorkDirs;
		entry.releaseWorkDirs = null;
		// Process has already exited and detached its foreground slot; release worktree ref-counts
		// atomically with transitioning status to terminal so bgStatus/worktree GC never observe an
		// exited task still pinning its workDir while async state/proxy/cgroup teardown finishes.
		try {
			releaseDirs?.();
		} catch {
			// Ignore ref release errors
		}

		try {
			await Promise.allSettled([
				persistExit,
				proxy ? proxy.close() : Promise.resolve(),
				cleanupCg ? cleanupCg() : Promise.resolve(),
			]);
		} finally {
			entry.resolveTeardownDone();
		}

		this.log?.({
			event: "execd.bg_task.exited",
			ts: finishedAt,
			taskId: entry.taskId,
			actorId: entry.actorId,
			status: entry.status,
			exitCode: entry.exitCode,
			signal: entry.signal,
			durationMs: Math.max(0, finishedAt - entry.startedAt),
		});

		try {
			await this.notifyTaskExitOnce(entry, finishedAt);
		} finally {
			entry.settled = true;
			this.completedOrder.push(entry.taskId);
			evictSettledCompletedHistory(this.completedOrder, this.tasks, this.maxCompletedHistory);
		}
	}

	protected shouldNotifyOnExit(entry: InternalBackgroundTask): boolean {
		return !entry.suppressExitNotification && !(entry.killRequested && entry.killedBy === entry.actorId);
	}

	protected persistExitBeforeDelivery(entry: InternalBackgroundTask, finishedAt: number): Promise<void> | undefined {
		if (!this.stateFilePath || entry.exitNotificationPromise || !this.shouldNotifyOnExit(entry)) return;
		// Include the outcome in every snapshot through teardown and delivery. Only a failed post enters the retry queue.
		this.inFlightExits.set(entry.taskId, this.toPersistedRecord(entry, finishedAt, "pending_notify"));
		return this.enqueuePersistState();
	}

	protected toPersistedRecord(
		entry: InternalBackgroundTask,
		finishedAt: number | null,
		state: PersistedBackgroundTaskStateKind,
	): PersistedBackgroundTaskRecord {
		const out = state === "pending_notify" ? entry.handle.readOutputTail(4000) : null;
		return {
			...(out ? {
				terminalStatus: entry.killRequested ? "killed" as const : "exited" as const,
				exitCode: entry.exitCode,
				signal: entry.signal,
				killedBy: entry.killedBy,
				stdoutTail: out.stdoutTail,
				stderrTail: out.stderrTail,
			} : {
				group: this.groups.get(entry),
				...(this.groups.get(entry) ? {} : { untrackedPid: this.untrackedPids.get(entry) }),
			}),
			taskId: entry.taskId,
			actorId: entry.actorId,
			actorKind: entry.actorKind,
			parentId: entry.parentId,
			projectId: entry.projectId,
			command: entry.command,
			cwd: entry.cwd,
			startedAt: entry.startedAt,
			finishedAt,
			kernelSockPath: entry.kernelSockPath,
			killReason: entry.killReason,
			state,
			updatedAt: this.now(),
		};
	}

	protected buildPersistedRecords(): PersistedBackgroundTaskRecord[] {
		const byTaskId = new Map(this.inFlightExits);
		const nowMs = this.now();
		for (const [taskId, pending] of this.pendingRestartNotifications) {
			if (isExpiredNotification(pending, nowMs)) {
				this.pendingRestartNotifications.delete(taskId);
				continue;
			}
			byTaskId.set(taskId, pending);
		}
		for (const entry of this.tasks.values()) {
			if (entry.finishedAt !== null || entry.exitNotificationPromise || !this.shouldNotifyOnExit(entry)) continue;
			byTaskId.set(entry.taskId, this.toPersistedRecord(entry, null, "active"));
		}
		return [...byTaskId.values()];
	}

	protected enqueuePersistState(restore?: (records: readonly PersistedBackgroundTaskRecord[]) => void): Promise<void> {
		const filePath = this.stateFilePath;
		if (!filePath) return Promise.resolve();
		return this.stateFile.enqueue({
			filePath,
			legacyFilePaths: this.legacyStateFilePaths,
			env: this.env,
			now: this.now,
			log: this.log,
			restore,
			records: () => this.buildPersistedRecords(),
		});
	}

	async flushState(): Promise<void> {
		if (!this.stateFilePath) return;
		await this.enqueuePersistState();
	}

	protected clearReconcileRetryTimer(): void {
		if (this.reconcileRetryTimer) {
			clearTimeout(this.reconcileRetryTimer);
			this.reconcileRetryTimer = null;
		}
		this.reconcileRetryTimerDelayMs = null;
	}

	protected enqueuePendingRestartNotification(
		taskId: string,
		record: PersistedBackgroundTaskRecord,
		reason = "exit_notify_retry",
	): void {
		this.pendingRestartNotifications.set(taskId, record);
		this.reconcileRetryAttempt = 0;
		if (this.reconcileRetryTimer && this.reconcileRetryDelaysMs.length > 0) {
			const firstDelayMs = Math.max(10, this.reconcileRetryDelaysMs[0]!);
			if (this.reconcileRetryTimerDelayMs !== null && this.reconcileRetryTimerDelayMs > firstDelayMs) {
				this.clearReconcileRetryTimer();
			}
		}
		this.enqueuePersistState();
		this.scheduleReconcileRetry(reason);
	}

	protected scheduleReconcileRetry(_reason: string): void {}

	protected notifyTaskExitOnce(
		entry: InternalBackgroundTask,
		finishedAt: number,
	): Promise<{ delivered: boolean; suppressed: boolean; ownerStatus: string }> {
		if (entry.exitNotificationPromise) return entry.exitNotificationPromise;
		if (!this.shouldNotifyOnExit(entry)) {
			const skipped = Promise.resolve({ delivered: false, suppressed: true, ownerStatus: "skipped" });
			entry.exitNotificationPromise = skipped;
			this.enqueuePersistState();
			return skipped;
		}
		const canRetry = Boolean(
			this.stateFilePath || this.hasCustomNotifier || entry.kernelSockPath || this.defaultKernelSockPath,
		);
		const p = emitExitTaskWakeup(entry, finishedAt, this.alertDeps())
			.catch(() => ({ delivered: false, suppressed: false, ownerStatus: "error" }))
			.then((res) => {
				const pending = this.inFlightExits.get(entry.taskId);
				this.inFlightExits.delete(entry.taskId);
				if (!res.delivered && !res.suppressed && canRetry) {
					this.enqueuePendingRestartNotification(
						entry.taskId,
						pending ?? this.toPersistedRecord(entry, finishedAt, "pending_notify"),
					);
				} else {
					this.pendingRestartNotifications.delete(entry.taskId);
					this.enqueuePersistState();
				}
				return res;
			});
		entry.exitNotificationPromise = p;
		return p;
	}
}
