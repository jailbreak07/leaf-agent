// BackgroundTaskRegistry for @leaf/execd:
// - Decouples foreground bash wait-timeout from process termination (`backgrounded: true`, `bg_<id>`).
// - Preserves `ctxProxy`, worktree GC ref-counts, and detached admission cgroups until actual exit.
// - Enforces per-actor (`8`) and daemon-wide (`32`) active capacity bounds + 256 KiB/stream output buffers.

import { DEFAULT_BG_MAX_STREAM_BYTES, type SandboxExecResult } from "../sandbox/driver.ts";
import {
	applyAuthorizedTaskExtension, createAuthzActorLookup, createPromotedTaskEntry,
	DEFAULT_MAX_KNOWN_ACTOR_LINEAGE, dispatchBackgroundTaskRpc, evictActorLineageEntry,
	evictSettledCompletedHistory, killMatchingActiveTasks,
	listAuthorizedTaskSnapshots, markAndKillTaskEntry, queryActiveTaskSummaries,
	requireAuthorizedTaskEntry, sleepMs, toBackgroundTaskSnapshot, updateActorLineageCache,
	type ActorLineageNode, type InternalBackgroundTask, type PromoteBackgroundTaskInput,
	type PromoteBackgroundTaskResult, type RecordActorLineageInput,
} from "./background-authz.ts";
import {
	emitExitTaskWakeup, emitOverdueTaskAlert, executePrivilegedBgNotify,
	MAX_ESCALATION_HOPS, resolveMultiHopEscalationTargets, scheduleTaskOverdueTimer,
} from "./background-escalation.ts";
import {
	BackgroundTaskError, createKernelSocketNotifier, formatBackgroundedBashResult,
	formatDurationHuman, parseExtendDurationMs, summarizeCommand,
	type ActiveBackgroundTasksQueryInput, type ActiveBackgroundTasksQueryResult,
	type ActiveBackgroundTaskSummary, type BackgroundTaskErrorCode,
	type BackgroundTaskInboxMessage, type BackgroundTaskKernelActorInfo,
	type BackgroundTaskNotifier, type BackgroundTaskSnapshot, type BackgroundTaskStatus,
} from "./background-notifier.ts";
import {
	BackgroundTaskStateFile, captureBackgroundGroup, detectUntrackedLiveChildPid, isExpiredNotification,
	reconcilePersistedInterruptedTasks, resolveBackgroundTasksStateFilePath,
	type BackgroundProcessOps, type PersistedBackgroundTaskRecord, type PersistedBackgroundTaskStateKind,
	type ReconcileInterruptedTasksResult,
} from "./background-persistence.ts";
import { isTrustedSandboxActorKind } from "./bash-admission.ts";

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

export class BackgroundTaskRegistry {
	readonly maxPerActor: number;
	readonly maxTotal: number;
	readonly maxCompletedHistory: number;
	readonly maxKnownActorLineage: number;
	readonly maxStreamBytes: number;
	readonly coordinatorNotifyAfterMs: number;
	readonly workerNotifyAfterMs: number;
	readonly stateFilePath: string | null;
	readonly legacyStateFilePaths: readonly string[];
	private readonly env: NodeJS.ProcessEnv;
	private readonly stateFile = new BackgroundTaskStateFile();
	private readonly defaultKernelSockPath: string | null;
	private readonly rootTokenSecret: string | null;
	private readonly teardownWaitBoundMs: number;
	private readonly closeNotifyTimeoutMs: number;
	private readonly reconcileRetryDelaysMs: readonly number[];
	private readonly notifier: BackgroundTaskNotifier;
	private readonly hasCustomNotifier: boolean;
	private readonly hasCustomGetActor: boolean;
	private readonly onNotification?: (msg: BackgroundTaskInboxMessage) => void | Promise<void>;
	private readonly processOps?: BackgroundProcessOps;
	private readonly now: () => number;
	private readonly log?: (entry: Record<string, unknown>) => void;

	private readonly tasks = new Map<string, InternalBackgroundTask>();
	private readonly knownActorLineage = new Map<string, ActorLineageNode>();
	private readonly pendingCleanups = new Set<Promise<void>>();
	private readonly inFlightExits = new Map<string, PersistedBackgroundTaskRecord>();
	private readonly pendingRestartNotifications = new Map<string, PersistedBackgroundTaskRecord>();
	private readonly completedOrder: string[] = [];
	private readonly cancelledOriginCalls = new Set<string>();
	private readonly groups = new WeakMap<InternalBackgroundTask, PersistedBackgroundTaskRecord["group"]>();
	private readonly untrackedPids = new WeakMap<InternalBackgroundTask, number>();
	private reconcileInFlight: Promise<ReconcileInterruptedTasksResult> | null = null;
	private reconciling = false;
	private reconcileRetryTimer: NodeJS.Timeout | null = null;
	private reconcileRetryTimerDelayMs: number | null = null;
	private reconcileRetryAttempt = 0;
	private closed = false;
	private closePromise: Promise<void> | null = null;

	constructor(options: BackgroundTaskRegistryOptions = {}) {
		const env = options.env ?? process.env;
		this.env = env;
		this.maxPerActor =
			options.maxPerActor ?? parsePositiveIntEnv(env, "LEAF_BG_MAX_PER_ACTOR", DEFAULT_MAX_BG_TASKS_PER_ACTOR);
		this.maxTotal =
			options.maxTotal ?? parsePositiveIntEnv(env, "LEAF_BG_MAX_TOTAL", DEFAULT_MAX_BG_TASKS_TOTAL);
		this.maxCompletedHistory = Math.max(8, options.maxCompletedHistory ?? DEFAULT_MAX_COMPLETED_BG_TASKS);
		this.maxKnownActorLineage = Math.max(
			1,
			options.maxKnownActorLineage ??
				parsePositiveIntEnv(env, "LEAF_BG_MAX_KNOWN_ACTOR_LINEAGE", DEFAULT_MAX_KNOWN_ACTOR_LINEAGE),
		);
		this.maxStreamBytes = options.maxStreamBytes ?? DEFAULT_BG_MAX_STREAM_BYTES;
		this.coordinatorNotifyAfterMs =
			options.coordinatorNotifyAfterMs ??
			parsePositiveIntEnv(env, "LEAF_BG_NOTIFY_COORDINATOR_MS", DEFAULT_BG_NOTIFY_COORDINATOR_MS);
		this.workerNotifyAfterMs =
			options.workerNotifyAfterMs ??
			parsePositiveIntEnv(env, "LEAF_BG_NOTIFY_WORKER_MS", DEFAULT_BG_NOTIFY_WORKER_MS);
		this.defaultKernelSockPath =
			options.defaultKernelSockPath !== undefined
				? options.defaultKernelSockPath
				: (env.LEAF_KERNEL_SOCK?.trim() || null);
		this.stateFilePath = resolveBackgroundTasksStateFilePath({
			explicitPath: options.stateFilePath,
			socketPath: options.socketPath,
			env,
			ignoreAmbientDataDirInTest: options.ignoreAmbientDataDirInTest,
		});
		this.legacyStateFilePaths = options.legacyStateFilePaths ? [...options.legacyStateFilePaths] : [];
		this.teardownWaitBoundMs = Math.max(50, options.teardownWaitBoundMs ?? TEARDOWN_WAIT_BOUND_MS);
		this.closeNotifyTimeoutMs = Math.max(50, options.closeNotifyTimeoutMs ?? DEFAULT_CLOSE_NOTIFY_TIMEOUT_MS);
		this.reconcileRetryDelaysMs = options.reconcileRetryDelaysMs ?? DEFAULT_RECONCILE_RETRY_DELAYS_MS;
		this.rootTokenSecret = env.LEAF_ROOT_TOKEN_SECRET?.trim() || null;
		this.hasCustomNotifier = Boolean(options.notifier);
		this.hasCustomGetActor = Boolean(options.notifier?.getActor);
		this.notifier =
			options.notifier ??
			createKernelSocketNotifier(this.defaultKernelSockPath, env.LEAF_KERNEL_AUTH_TOKEN?.trim() || null);
		this.onNotification = options.onNotification;
		this.processOps = options.processOps;
		this.now = options.now ?? Date.now;
		this.log = options.log;
	}

	recordActorLineage(input: RecordActorLineageInput): void {
		updateActorLineageCache(this.knownActorLineage, input, {
			maxEntries: this.maxKnownActorLineage,
			tasks: this.tasks,
		});
	}

	evictActorLineage(actorIdRaw: string): boolean {
		return evictActorLineageEntry(this.knownActorLineage, actorIdRaw, this.tasks);
	}

	get knownActorLineageSize(): number {
		return this.knownActorLineage.size;
	}

	resolveNotifyAfterMs(actorKind?: string | null, rawOverride?: unknown): number {
		if (rawOverride !== undefined && rawOverride !== null && rawOverride !== "") {
			return parseExtendDurationMs(rawOverride, this.now());
		}
		return isTrustedSandboxActorKind(actorKind) ? this.coordinatorNotifyAfterMs : this.workerNotifyAfterMs;
	}

	activeCount(actorId?: string): number {
		let count = 0;
		for (const entry of this.tasks.values()) {
			if (entry.finishedAt !== null) continue;
			if (actorId === undefined || entry.actorId === actorId) count += 1;
		}
		return count;
	}

	hasActiveTasks(actorId?: string | null): boolean {
		const trimmed = actorId?.trim();
		return this.activeCount(trimmed ? trimmed : undefined) > 0;
	}

	listActiveTasks(input?: ActiveBackgroundTasksQueryInput): ActiveBackgroundTasksQueryResult {
		return queryActiveTaskSummaries(this.tasks, input, this.now());
	}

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

	private alertDeps() {
		return {
			notifier: this.notifier,
			hasCustomGetActor: this.hasCustomGetActor,
			hasCustomNotifier: this.hasCustomNotifier,
			onNotification: this.onNotification,
			log: this.log,
		};
	}

	private scheduleOverdue(entry: InternalBackgroundTask): void {
		scheduleTaskOverdueTimer(entry, () => this.closed, this.now, (e) => {
			void this.handleOverdueTick(e);
		});
	}

	private async handleOverdueTick(entry: InternalBackgroundTask): Promise<void> {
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

	private async handleProcessExit(entry: InternalBackgroundTask, res: SandboxExecResult): Promise<void> {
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

	private shouldNotifyOnExit(entry: InternalBackgroundTask): boolean {
		return !entry.suppressExitNotification && !(entry.killRequested && entry.killedBy === entry.actorId);
	}

	private persistExitBeforeDelivery(entry: InternalBackgroundTask, finishedAt: number): Promise<void> | undefined {
		if (!this.stateFilePath || entry.exitNotificationPromise || !this.shouldNotifyOnExit(entry)) return;
		// Include the outcome in every snapshot through teardown and delivery. Only a failed post enters the retry queue.
		this.inFlightExits.set(entry.taskId, this.toPersistedRecord(entry, finishedAt, "pending_notify"));
		return this.enqueuePersistState();
	}

	private toPersistedRecord(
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

	private buildPersistedRecords(): PersistedBackgroundTaskRecord[] {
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

	private enqueuePersistState(restore?: (records: readonly PersistedBackgroundTaskRecord[]) => void): Promise<void> {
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

	private clearReconcileRetryTimer(): void {
		if (this.reconcileRetryTimer) {
			clearTimeout(this.reconcileRetryTimer);
			this.reconcileRetryTimer = null;
		}
		this.reconcileRetryTimerDelayMs = null;
	}

	private enqueuePendingRestartNotification(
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

	private notifyTaskExitOnce(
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

	private scheduleReconcileRetry(reason: string): void {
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

	private async performReconcileInterruptedTasks(reason: string): Promise<ReconcileInterruptedTasksResult> {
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

	list(input: {
		callerActorId: string;
		callerActorKind?: string | null;
		actorId?: string | null;
		all?: boolean;
	}): { tasks: BackgroundTaskSnapshot[] } {
		return listAuthorizedTaskSnapshots({
			tasks: this.tasks,
			lineageCache: this.knownActorLineage,
			callerActorId: input.callerActorId,
			callerActorKind: input.callerActorKind,
			actorId: input.actorId,
			all: input.all,
			nowMs: this.now(),
		});
	}

	private requireAuthorized(input: { callerActorId: string; callerActorKind?: string | null; taskId: string }) {
		return requireAuthorizedTaskEntry(
			this.tasks,
			this.knownActorLineage,
			input.taskId,
			input.callerActorId,
			input.callerActorKind,
		);
	}

	status(input: { callerActorId: string; callerActorKind?: string | null; taskId: string }): BackgroundTaskSnapshot {
		const { entry } = this.requireAuthorized(input);
		return toBackgroundTaskSnapshot(entry, this.now());
	}

	extend(input: {
		callerActorId: string;
		callerActorKind?: string | null;
		taskId: string;
		extendMs?: unknown;
		by?: unknown;
	}): BackgroundTaskSnapshot {
		const { entry } = this.requireAuthorized(input);
		const nowMs = this.now();
		applyAuthorizedTaskExtension(entry, input, nowMs);
		this.scheduleOverdue(entry);
		return toBackgroundTaskSnapshot(entry, nowMs);
	}

	async kill(input: {
		callerActorId: string;
		callerActorKind?: string | null;
		taskId: string;
		reason?: string;
	}): Promise<BackgroundTaskSnapshot> {
		const { entry, callerActorId } = this.requireAuthorized(input);
		if (entry.finishedAt === null) {
			markAndKillTaskEntry(entry, callerActorId, input.reason ?? "bg.kill", false, EXPLICIT_KILL_GRACE_MS);
			await Promise.race([entry.teardownDone, sleepMs(TEARDOWN_WAIT_BOUND_MS)]);
		}
		return toBackgroundTaskSnapshot(entry, this.now());
	}

	wasOriginCallCancelled(originCallIdRaw: string): boolean {
		const trimmed = originCallIdRaw.trim();
		return Boolean(trimmed && this.cancelledOriginCalls.has(trimmed));
	}

	async killByOriginCallId(originCallIdRaw: string, reason = "delegate.cancel"): Promise<string[]> {
		const originCallId = originCallIdRaw.trim();
		if (!originCallId) return [];
		this.cancelledOriginCalls.add(originCallId);
		while (this.cancelledOriginCalls.size > MAX_CANCELLED_ORIGIN_CALLS) {
			const oldest = this.cancelledOriginCalls.values().next().value;
			if (oldest === undefined) break;
			this.cancelledOriginCalls.delete(oldest);
		}
		return killMatchingActiveTasks(this.tasks, (e) => e.originCallId === originCallId, "system", reason);
	}

	async killSystemTask(taskIdRaw: string, reason = "system.kill"): Promise<void> {
		const taskId = taskIdRaw.trim();
		if (!taskId) return;
		await killMatchingActiveTasks(this.tasks, (e) => e.taskId === taskId, "system", reason);
	}

	async killActorTasks(actorIdRaw: string, reason = "actor.kill"): Promise<string[]> {
		const actorId = actorIdRaw.trim();
		if (!actorId) return [];
		return killMatchingActiveTasks(this.tasks, (e) => e.actorId === actorId, "system", reason);
	}

	async handleRpc(method: string, rawParams: unknown): Promise<unknown> {
		return dispatchBackgroundTaskRpc(method, rawParams, this, {
			lineageCache: this.knownActorLineage,
			maxLineageEntries: this.maxKnownActorLineage,
			tasks: this.tasks,
			rootTokenSecret: this.rootTokenSecret,
			nowMs: this.now(),
			lookupActorState: createAuthzActorLookup({
				notifier: this.notifier,
				hasCustomGetActor: this.hasCustomGetActor,
				defaultKernelSockPath: this.defaultKernelSockPath,
				tasks: this.tasks,
			}),
		});
	}

	close(reason = "daemon.close"): Promise<void> {
		if (this.closePromise) return this.closePromise;
		this.closePromise = this.performClose(reason);
		return this.closePromise;
	}

	private async performClose(reason: string): Promise<void> {
		this.closed = true;
		this.clearReconcileRetryTimer();
		for (const entry of this.tasks.values()) {
			if (entry.overdueTimer) {
				clearTimeout(entry.overdueTimer);
				entry.overdueTimer = null;
			}
		}

		const activeAtClose: InternalBackgroundTask[] = [];
		const inFlightTeardown: InternalBackgroundTask[] = [];
		for (const entry of this.tasks.values()) {
			if (entry.finishedAt === null) {
				activeAtClose.push(entry);
				inFlightTeardown.push(entry);
			} else if (!entry.settled) {
				inFlightTeardown.push(entry);
			}
		}

		for (const entry of activeAtClose) {
			if (!entry.killRequested) {
				markAndKillTaskEntry(entry, "daemon", reason, false, EXPLICIT_KILL_GRACE_MS);
			} else {
				entry.handle.kill(EXPLICIT_KILL_GRACE_MS);
			}
		}

		if (inFlightTeardown.length > 0) {
			await Promise.race([
				Promise.allSettled(inFlightTeardown.map((m) => m.teardownDone)),
				sleepMs(this.teardownWaitBoundMs),
			]);
		}

		const notifications: Promise<unknown>[] = [];
		for (const entry of this.tasks.values()) {
			if (entry.settled || !this.shouldNotifyOnExit(entry)) continue;
			const finishedAt = entry.finishedAt ?? this.now();
			// Teardown timed out before handleProcessExit could stage this interruption.
			if (entry.finishedAt === null) this.persistExitBeforeDelivery(entry, finishedAt);
			notifications.push(this.notifyTaskExitOnce(entry, finishedAt));
		}

		if (notifications.length > 0) {
			await Promise.race([
				Promise.allSettled(notifications),
				sleepMs(this.closeNotifyTimeoutMs),
			]);
		}

		if (this.stateFilePath) {
			await this.enqueuePersistState();
		}
		if (this.pendingCleanups.size > 0) {
			await Promise.allSettled([...this.pendingCleanups]);
		}
		this.knownActorLineage.clear();
	}
}
