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

import { BackgroundTaskRegistryReconcile } from "./registry-reconcile.ts";

export class BackgroundTaskRegistry extends BackgroundTaskRegistryReconcile {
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

	protected requireAuthorized(input: { callerActorId: string; callerActorKind?: string | null; taskId: string }) {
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

	protected async performClose(reason: string): Promise<void> {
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
