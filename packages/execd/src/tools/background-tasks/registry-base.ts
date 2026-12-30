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


export class BackgroundTaskRegistryBase {
	readonly maxPerActor: number;
	readonly maxTotal: number;
	readonly maxCompletedHistory: number;
	readonly maxKnownActorLineage: number;
	readonly maxStreamBytes: number;
	readonly coordinatorNotifyAfterMs: number;
	readonly workerNotifyAfterMs: number;
	readonly stateFilePath: string | null;
	readonly legacyStateFilePaths: readonly string[];
	protected readonly env: NodeJS.ProcessEnv;
	protected readonly stateFile = new BackgroundTaskStateFile();
	protected readonly defaultKernelSockPath: string | null;
	protected readonly rootTokenSecret: string | null;
	protected readonly teardownWaitBoundMs: number;
	protected readonly closeNotifyTimeoutMs: number;
	protected readonly reconcileRetryDelaysMs: readonly number[];
	protected readonly notifier: BackgroundTaskNotifier;
	protected readonly hasCustomNotifier: boolean;
	protected readonly hasCustomGetActor: boolean;
	protected readonly onNotification?: (msg: BackgroundTaskInboxMessage) => void | Promise<void>;
	protected readonly processOps?: BackgroundProcessOps;
	protected readonly now: () => number;
	protected readonly log?: (entry: Record<string, unknown>) => void;

	protected readonly tasks = new Map<string, InternalBackgroundTask>();
	protected readonly knownActorLineage = new Map<string, ActorLineageNode>();
	protected readonly pendingCleanups = new Set<Promise<void>>();
	protected readonly inFlightExits = new Map<string, PersistedBackgroundTaskRecord>();
	protected readonly pendingRestartNotifications = new Map<string, PersistedBackgroundTaskRecord>();
	protected readonly completedOrder: string[] = [];
	protected readonly cancelledOriginCalls = new Set<string>();
	protected readonly groups = new WeakMap<InternalBackgroundTask, PersistedBackgroundTaskRecord["group"]>();
	protected readonly untrackedPids = new WeakMap<InternalBackgroundTask, number>();
	protected reconcileInFlight: Promise<ReconcileInterruptedTasksResult> | null = null;
	protected reconciling = false;
	protected reconcileRetryTimer: NodeJS.Timeout | null = null;
	protected reconcileRetryTimerDelayMs: number | null = null;
	protected reconcileRetryAttempt = 0;
	protected closed = false;
	protected closePromise: Promise<void> | null = null;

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
}
