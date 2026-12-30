// Internal background task state and lifecycle helpers.

import crypto from "node:crypto";
import type { WorkerCapabilityProxy } from "../../capability/ctx-proxy.ts";
import type { SandboxLiveProcessHandle } from "../../sandbox/driver.ts";
import {
	BackgroundTaskError,
	parseExtendDurationMs,
	type BackgroundTaskSnapshot,
	type BackgroundTaskStatus,
} from "../background-notifier.ts";

export interface ActorLineageNode {
	readonly kind: string | null;
	readonly parentId: string | null;
	readonly projectId: string | null;
}

export interface RecordActorLineageInput {
	readonly actorId: string;
	readonly actorKind?: string | null;
	readonly parentId?: string | null;
	readonly projectId?: string | null;
}

export interface PromoteBackgroundTaskInput {
	handle: SandboxLiveProcessHandle;
	command: string;
	cwd: string;
	actorId: string;
	actorKind?: string | null;
	parentId?: string | null;
	projectId?: string | null;
	originCallId?: string | null;
	notifyAfterMs?: unknown;
	kernelSockPath?: string | null;
	fallbackProxySockPath?: string | null;
	bgNotifyToken?: string | null;
	ctxProxy?: WorkerCapabilityProxy | null;
	releaseWorkDirs?: (() => void) | null;
	cleanupCgroup?: (() => Promise<void>) | null;
	awaitSlotDetach?: boolean;
}

export type PromoteBackgroundTaskResult =
	| { ok: true; snapshot: BackgroundTaskSnapshot; initialStdout: string; initialStderr: string }
	| { ok: false; reason: "closing" | "actor_limit" | "total_limit"; message: string };

export function createPromotedTaskEntry(
	input: PromoteBackgroundTaskInput,
	opts: {
		nowMs: number;
		notifyAfterMs: number;
		maxStreamBytes: number;
		defaultKernelSockPath: string | null;
	},
): { entry: InternalBackgroundTask; initialStdout: string; initialStderr: string } {
	const taskId = `bg_${crypto.randomBytes(6).toString("hex")}`;
	const initial = input.handle.promoteToBackground(opts.maxStreamBytes);
	let resolveTeardownDone!: () => void;
	const teardownDone = new Promise<void>((res) => {
		resolveTeardownDone = res;
	});
	let resolveSlotDetachDone: (() => void) | null = null;
	const slotDetachDone = input.awaitSlotDetach
		? new Promise<void>((res) => {
				resolveSlotDetachDone = res;
			})
		: null;

	const entry: InternalBackgroundTask = {
		taskId,
		handle: input.handle,
		command: input.command,
		cwd: input.cwd,
		actorId: input.actorId,
		actorKind: input.actorKind?.trim().toLowerCase() || null,
		parentId: input.parentId?.trim() || null,
		projectId: input.projectId?.trim() || null,
		originCallId: input.originCallId?.trim() || null,
		startedAt: input.handle.startedAt,
		kernelSockPath: input.kernelSockPath?.trim() || opts.defaultKernelSockPath,
		fallbackProxySockPath: input.fallbackProxySockPath?.trim() || null,
		bgNotifyToken: input.bgNotifyToken?.trim() || null,
		status: "running",
		finishedAt: null,
		notifyAfterMs: opts.notifyAfterMs,
		notifyAt: opts.nowMs + opts.notifyAfterMs,
		renewalCount: 0,
		overdueNotifiedRenewal: null,
		overdueTimer: null,
		exitCode: null,
		signal: null,
		killRequested: false,
		killedBy: null,
		killReason: null,
		suppressExitNotification: false,
		exitNotificationPromise: null,
		settled: false,
		ctxProxy: input.ctxProxy ?? null,
		releaseWorkDirs: input.releaseWorkDirs ?? null,
		cleanupCgroup: input.cleanupCgroup ?? null,
		slotDetachDone,
		resolveSlotDetachDone,
		teardownDone,
		resolveTeardownDone,
	};
	return { entry, initialStdout: initial.stdout, initialStderr: initial.stderr };
}

export const sleepMs = (ms: number): Promise<void> =>
	new Promise((resolve) => {
		const t = setTimeout(resolve, ms);
		t.unref();
	});

export function markAndKillTaskEntry(
	entry: InternalBackgroundTask,
	killedBy: string,
	reason: string,
	suppressNotification: boolean,
	graceMs = 300,
): void {
	if (suppressNotification) entry.suppressExitNotification = true;
	entry.killRequested = true;
	entry.killedBy = killedBy;
	entry.killReason = reason;
	entry.status = "killed";
	if (entry.overdueTimer) {
		clearTimeout(entry.overdueTimer);
		entry.overdueTimer = null;
	}
	entry.handle.kill(graceMs);
}

export async function killMatchingActiveTasks(
	tasks: ReadonlyMap<string, InternalBackgroundTask>,
	pred: (entry: InternalBackgroundTask) => boolean,
	killedBy: string,
	reason: string,
	graceMs = 300,
	teardownWaitBoundMs = 2_500,
	suppressNotification = true,
): Promise<string[]> {
	const matching: InternalBackgroundTask[] = [];
	for (const entry of tasks.values()) {
		if (entry.finishedAt === null && pred(entry)) matching.push(entry);
	}
	if (matching.length === 0) return [];
	for (const entry of matching) {
		markAndKillTaskEntry(entry, killedBy, reason, suppressNotification, graceMs);
	}
	await Promise.race([
		Promise.allSettled(matching.map((m) => m.teardownDone)),
		sleepMs(teardownWaitBoundMs),
	]);
	return matching.map((m) => m.taskId);
}

export function evictSettledCompletedHistory(
	completedOrder: string[],
	tasks: Map<string, InternalBackgroundTask>,
	maxCompletedHistory: number,
): void {
	let idx = 0;
	while (completedOrder.length > maxCompletedHistory && idx < completedOrder.length) {
		const candidateId = completedOrder[idx]!;
		const candidate = tasks.get(candidateId);
		if (!candidate) {
			completedOrder.splice(idx, 1);
			continue;
		}
		if (candidate.finishedAt !== null && candidate.settled === true) {
			completedOrder.splice(idx, 1);
			tasks.delete(candidateId);
			continue;
		}
		idx += 1;
	}
}

export interface InternalBackgroundTask {
	readonly taskId: string;
	readonly handle: SandboxLiveProcessHandle;
	readonly command: string;
	readonly cwd: string;
	readonly actorId: string;
	readonly actorKind: string | null;
	readonly parentId: string | null;
	readonly projectId: string | null;
	readonly originCallId: string | null;
	readonly startedAt: number;
	readonly kernelSockPath: string | null;
	readonly fallbackProxySockPath: string | null;
	readonly bgNotifyToken: string | null;
	status: BackgroundTaskStatus;
	finishedAt: number | null;
	notifyAfterMs: number;
	notifyAt: number;
	renewalCount: number;
	overdueNotifiedRenewal: number | null;
	overdueTimer: NodeJS.Timeout | null;
	exitCode: number | null;
	signal: string | null;
	killRequested: boolean;
	killedBy: string | null;
	killReason: string | null;
	suppressExitNotification: boolean;
	exitNotificationPromise: Promise<{ delivered: boolean; suppressed: boolean; ownerStatus: string }> | null;
	settled: boolean;
	ctxProxy: WorkerCapabilityProxy | null;
	releaseWorkDirs: (() => void) | null;
	cleanupCgroup: (() => Promise<void>) | null;
	slotDetachDone: Promise<void> | null;
	resolveSlotDetachDone: (() => void) | null;
	teardownDone: Promise<void>;
	resolveTeardownDone: () => void;
}

