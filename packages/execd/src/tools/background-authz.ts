// Internal task state shape, snapshot builder, actor lineage cache, RBAC authorization,
// and fail-closed `bg.*` RPC dispatcher for BackgroundTaskRegistry (`B2` + `NB3`).

import crypto from "node:crypto";
import type { WorkerCapabilityProxy } from "../capability/ctx-proxy.ts";
import { verifyRootToken } from "../../../kernel/src/protocol/root-policy.ts";
import type { SandboxLiveProcessHandle } from "../sandbox/driver.ts";
import {
	BackgroundTaskError,
	parseExtendDurationMs,
	summarizeCommand,
	TERMINAL_ACTOR_STATUSES,
	type ActiveBackgroundTasksQueryInput,
	type ActiveBackgroundTasksQueryResult,
	type ActiveBackgroundTaskSummary,
	type BackgroundTaskKernelActorInfo,
	type BackgroundTaskNotifier,
	type BackgroundTaskSnapshot,
	type BackgroundTaskStatus,
} from "./background-notifier.ts";
import { isTrustedSandboxActorKind } from "./bash-admission.ts";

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

interface BgRpcDispatchTargets {
	list(input: {
		callerActorId: string;
		callerActorKind?: string | null;
		actorId?: string | null;
		all?: boolean;
	}): { tasks: BackgroundTaskSnapshot[] };
	status(input: {
		callerActorId: string;
		callerActorKind?: string | null;
		taskId: string;
	}): BackgroundTaskSnapshot;
	extend(input: {
		callerActorId: string;
		callerActorKind?: string | null;
		taskId: string;
		extendMs?: unknown;
		by?: unknown;
	}): BackgroundTaskSnapshot;
	kill(input: {
		callerActorId: string;
		callerActorKind?: string | null;
		taskId: string;
		reason?: string;
	}): Promise<BackgroundTaskSnapshot>;
}

export function toBackgroundTaskSnapshot(
	entry: InternalBackgroundTask,
	nowMs: number,
	tailChars = 4_000,
): BackgroundTaskSnapshot {
	const endMs = entry.finishedAt ?? nowMs;
	const out = entry.handle.readOutputTail(tailChars);
	return {
		taskId: entry.taskId,
		status: entry.status,
		pid: entry.handle.pid ?? null,
		actorId: entry.actorId,
		actorKind: entry.actorKind,
		parentId: entry.parentId,
		projectId: entry.projectId,
		command: entry.command,
		cwd: entry.cwd,
		startedAt: entry.startedAt,
		finishedAt: entry.finishedAt,
		elapsedMs: Math.max(0, endMs - entry.startedAt),
		notifyAfterMs: entry.notifyAfterMs,
		notifyAt: entry.notifyAt,
		renewalCount: entry.renewalCount,
		exitCode: entry.exitCode,
		signal: entry.signal,
		stdoutTail: out.stdoutTail,
		stderrTail: out.stderrTail,
		stdoutBytes: out.stdoutBytes,
		stderrBytes: out.stderrBytes,
		outputTruncated: out.truncated,
		settled: entry.settled,
	};
}

function toActiveBackgroundTaskSummary(
	entry: InternalBackgroundTask,
	nowMs: number,
): ActiveBackgroundTaskSummary {
	const endMs = entry.finishedAt ?? nowMs;
	return {
		taskId: entry.taskId,
		actorId: entry.actorId,
		actorKind: entry.actorKind,
		parentId: entry.parentId,
		projectId: entry.projectId,
		status: entry.status,
		pid: entry.handle.pid ?? null,
		commandPreview: summarizeCommand(entry.command),
		cwd: entry.cwd,
		startedAt: entry.startedAt,
		elapsedMs: Math.max(0, endMs - entry.startedAt),
		notifyAfterMs: entry.notifyAfterMs,
		notifyAt: entry.notifyAt,
		renewalCount: entry.renewalCount,
	};
}

export function queryActiveTaskSummaries(
	tasks: ReadonlyMap<string, InternalBackgroundTask>,
	input: ActiveBackgroundTasksQueryInput | undefined,
	nowMs: number,
): ActiveBackgroundTasksQueryResult {
	const hasActorIdFilter = typeof input?.actorId === "string" && input.actorId.trim().length > 0;
	const hasActorIdsFilter = Array.isArray(input?.actorIds);
	let filterSet: Set<string> | null = null;
	if (hasActorIdFilter || hasActorIdsFilter) {
		filterSet = new Set<string>();
		if (hasActorIdFilter) filterSet.add(input!.actorId!.trim());
		if (hasActorIdsFilter) {
			for (const rawId of input!.actorIds!) {
				if (typeof rawId === "string" && rawId.trim()) {
					filterSet.add(rawId.trim());
				}
			}
		}
	}

	const activeByActor: Record<string, number> = {};
	const summaries: ActiveBackgroundTaskSummary[] = [];
	for (const entry of tasks.values()) {
		if (entry.finishedAt !== null) continue;
		if (filterSet !== null && !filterSet.has(entry.actorId)) continue;
		summaries.push(toActiveBackgroundTaskSummary(entry, nowMs));
		activeByActor[entry.actorId] = (activeByActor[entry.actorId] ?? 0) + 1;
	}
	summaries.sort((a, b) => b.startedAt - a.startedAt || a.taskId.localeCompare(b.taskId));
	return {
		activeCount: summaries.length,
		hasActive: summaries.length > 0,
		activeByActor,
		tasks: summaries,
	};
}

export const DEFAULT_MAX_KNOWN_ACTOR_LINEAGE = 1_024;
const MAX_LINEAGE_PROTECT_HOPS = 16;

interface UpdateActorLineageCacheOptions {
	readonly maxEntries?: number;
	readonly tasks?: ReadonlyMap<string, InternalBackgroundTask>;
}

function collectProtectedLineageActorIds(
	tasks: ReadonlyMap<string, InternalBackgroundTask> | undefined,
	lineageCache: ReadonlyMap<string, ActorLineageNode>,
	activeOnly: boolean,
	extraRoots: readonly (string | null | undefined)[] = [],
): Set<string> {
	const protectedIds = new Set<string>();
	const addWithAncestors = (startId: string | null | undefined) => {
		let cur = startId?.trim() || null;
		for (let hop = 0; cur && hop < MAX_LINEAGE_PROTECT_HOPS; hop += 1) {
			if (protectedIds.has(cur)) break;
			protectedIds.add(cur);
			const node = lineageCache.get(cur);
			if (!node) break;
			if (node.projectId && !protectedIds.has(node.projectId)) {
				protectedIds.add(node.projectId);
			}
			cur = node.parentId;
		}
	};

	for (const root of extraRoots) {
		addWithAncestors(root);
	}
	if (tasks) {
		for (const entry of tasks.values()) {
			if (activeOnly && entry.finishedAt !== null) continue;
			addWithAncestors(entry.actorId);
			addWithAncestors(entry.parentId);
			addWithAncestors(entry.projectId);
		}
	}
	return protectedIds;
}

function evictLineageCacheEntries(
	cache: Map<string, ActorLineageNode>,
	maxEntries: number,
	protectedIds: ReadonlySet<string>,
): void {
	for (const key of cache.keys()) {
		if (cache.size <= maxEntries) break;
		if (protectedIds.has(key)) continue;
		cache.delete(key);
	}
}

export function updateActorLineageCache(
	cache: Map<string, ActorLineageNode>,
	input: RecordActorLineageInput,
	opts?: UpdateActorLineageCacheOptions,
): void {
	const actorId = input.actorId.trim();
	if (!actorId || actorId === "unknown") return;
	const prev = cache.get(actorId);
	const kind = input.actorKind?.trim().toLowerCase() || prev?.kind || null;
	const parentId = input.parentId?.trim() || prev?.parentId || null;
	const projectId = input.projectId?.trim() || prev?.projectId || null;
	// Refresh insertion order so active actors stay at the MRU tail.
	if (prev !== undefined) cache.delete(actorId);
	cache.set(actorId, { kind, parentId, projectId });

	const rawCap = opts?.maxEntries ?? DEFAULT_MAX_KNOWN_ACTOR_LINEAGE;
	const maxEntries = Number.isFinite(rawCap) && rawCap >= 1 ? Math.floor(rawCap) : DEFAULT_MAX_KNOWN_ACTOR_LINEAGE;
	if (cache.size <= maxEntries) return;

	// Pass 1: Evict oldest entries not referenced by any retained task (active or completed) or its ancestors.
	const protectedAll = collectProtectedLineageActorIds(opts?.tasks, cache, false, [actorId, parentId, projectId]);
	evictLineageCacheEntries(cache, maxEntries, protectedAll);
	if (cache.size <= maxEntries) return;

	// Pass 2: If still above cap (e.g. tight cap with many completed tasks), evict oldest entries
	// not referenced by any *active* task or its ancestors, keeping active worker lineage intact.
	const protectedActive = collectProtectedLineageActorIds(opts?.tasks, cache, true, [actorId]);
	evictLineageCacheEntries(cache, maxEntries, protectedActive);
}

/**
 * Evicts a closed/terminated actor from `knownActorLineage` unless it is still referenced
 * as an owner or ancestor of an active background task.
 */
export function evictActorLineageEntry(
	cache: Map<string, ActorLineageNode>,
	actorIdRaw: string,
	tasks?: ReadonlyMap<string, InternalBackgroundTask>,
): boolean {
	const actorId = actorIdRaw.trim();
	if (!actorId || !cache.has(actorId)) return false;
	if (tasks && tasks.size > 0) {
		const protectedActive = collectProtectedLineageActorIds(tasks, cache, true);
		if (protectedActive.has(actorId)) return false;
	}
	return cache.delete(actorId);
}

function canCallerAccessTask(
	entry: Pick<InternalBackgroundTask, "taskId" | "actorId" | "actorKind" | "parentId" | "projectId">,
	callerActorId: string,
	callerActorKind: string | null | undefined,
	lineageCache: ReadonlyMap<string, ActorLineageNode>,
): boolean {
	const kind = (callerActorKind ?? "").trim().toLowerCase();
	if (kind === "root") return true;
	if (kind === "project") {
		if (entry.actorId === callerActorId) return true;
		if (entry.actorKind === "root" || entry.actorKind === "project") return false;
		if (entry.projectId) return entry.projectId === callerActorId;
		let cur = entry.parentId;
		const visited = new Set<string>([entry.actorId]);
		for (let hop = 0; cur && hop < 16; hop += 1) {
			if (cur === callerActorId) return true;
			if (visited.has(cur)) break;
			visited.add(cur);
			const node = lineageCache.get(cur);
			if (!node) break;
			if (node.projectId) return node.projectId === callerActorId;
			cur = node.parentId;
		}
		return false;
	}
	return entry.actorId === callerActorId;
}

export function requireAuthorizedTaskEntry(
	tasks: ReadonlyMap<string, InternalBackgroundTask>,
	lineageCache: ReadonlyMap<string, ActorLineageNode>,
	taskIdRaw: unknown,
	callerActorIdRaw: unknown,
	callerActorKind?: string | null,
): { entry: InternalBackgroundTask; callerActorId: string } {
	const taskId = typeof taskIdRaw === "string" ? taskIdRaw.trim() : "";
	if (!taskId) throw new BackgroundTaskError("INVALID_PARAMS", 'Missing required "taskId" string');
	const callerActorId = typeof callerActorIdRaw === "string" ? callerActorIdRaw.trim() : "";
	if (!callerActorId) throw new BackgroundTaskError("INVALID_PARAMS", 'Missing required "callerActorId" string');
	const entry = tasks.get(taskId);
	if (!entry) throw new BackgroundTaskError("TASK_NOT_FOUND", `Background task not found: "${taskId}"`);
	if (!canCallerAccessTask(entry, callerActorId, callerActorKind, lineageCache)) {
		throw new BackgroundTaskError(
			"PERMISSION_DENIED",
			`PERMISSION_DENIED: actor "${callerActorId}" cannot access background task "${taskId}" owned by "${entry.actorId}"`,
		);
	}
	return { entry, callerActorId };
}

export function listAuthorizedTaskSnapshots(opts: {
	tasks: ReadonlyMap<string, InternalBackgroundTask>;
	lineageCache: ReadonlyMap<string, ActorLineageNode>;
	callerActorId: string;
	callerActorKind?: string | null;
	actorId?: string | null;
	all?: boolean;
	nowMs: number;
}): { tasks: BackgroundTaskSnapshot[] } {
	const callerActorId = opts.callerActorId.trim();
	if (!callerActorId) {
		throw new BackgroundTaskError("INVALID_PARAMS", 'bg.list requires a non-empty "callerActorId"');
	}
	const filterActor = opts.actorId?.trim() || null;
	const isCoordinator = isTrustedSandboxActorKind(opts.callerActorKind);
	if (!isCoordinator && filterActor && filterActor !== callerActorId) {
		throw new BackgroundTaskError(
			"PERMISSION_DENIED",
			`PERMISSION_DENIED: worker "${callerActorId}" cannot list background tasks for actor "${filterActor}"`,
		);
	}
	const includeCompleted = opts.all === true;
	const results: BackgroundTaskSnapshot[] = [];
	for (const entry of opts.tasks.values()) {
		if (!canCallerAccessTask(entry, callerActorId, opts.callerActorKind, opts.lineageCache)) continue;
		if (filterActor && entry.actorId !== filterActor) continue;
		if (!includeCompleted && entry.finishedAt !== null) continue;
		results.push(toBackgroundTaskSnapshot(entry, opts.nowMs));
	}
	results.sort((a, b) => b.startedAt - a.startedAt || a.taskId.localeCompare(b.taskId));
	return { tasks: results };
}

export function applyAuthorizedTaskExtension(
	entry: InternalBackgroundTask,
	input: { extendMs?: unknown; by?: unknown },
	nowMs: number,
): void {
	if (entry.finishedAt !== null || entry.status === "exited" || entry.status === "killed") {
		throw new BackgroundTaskError(
			"INVALID_STATE",
			`Cannot extend completed background task "${entry.taskId}" (status=${entry.status})`,
		);
	}
	const rawDuration = input.extendMs !== undefined ? input.extendMs : (input.by ?? "15m");
	const extendMs = parseExtendDurationMs(rawDuration, nowMs);
	const nextNotifyAt = Math.max(nowMs, entry.notifyAt ?? nowMs) + extendMs;
	entry.renewalCount += 1;
	entry.notifyAt = nextNotifyAt;
	// Keep the duration field aligned with the effective window from this renewal.
	// This preserves a future deadline when callers extend before it expires.
	entry.notifyAfterMs = Math.max(0, nextNotifyAt - nowMs);
	entry.status = "running";
}

interface CallerRoleVerificationDeps {
	readonly lineageCache: Map<string, ActorLineageNode>;
	readonly maxLineageEntries?: number;
	readonly tasks?: ReadonlyMap<string, InternalBackgroundTask>;
	readonly rootTokenSecret?: string | null;
	readonly nowMs?: number;
	readonly lookupActorState?: (
		actorId: string,
	) => Promise<{ known: boolean; actor: BackgroundTaskKernelActorInfo | null }>;
}

export function createAuthzActorLookup(opts: {
	notifier: BackgroundTaskNotifier;
	hasCustomGetActor: boolean;
	defaultKernelSockPath: string | null;
	tasks: ReadonlyMap<string, InternalBackgroundTask>;
}): (actorId: string) => Promise<{ known: boolean; actor: BackgroundTaskKernelActorInfo | null }> {
	return async (actorId: string) => {
		let sock = opts.defaultKernelSockPath;
		if (!sock) {
			for (const entry of opts.tasks.values()) {
				if (entry.kernelSockPath) {
					sock = entry.kernelSockPath;
					break;
				}
			}
		}
		if ((!opts.hasCustomGetActor && !sock) || !opts.notifier.getActor) {
			return { known: false, actor: null };
		}
		try {
			const actor = await opts.notifier.getActor(actorId, sock);
			return { known: true, actor };
		} catch {
			return { known: false, actor: null };
		}
	};
}

/**
 * Server-side caller role verifier:
 * - Never blindly trusts client-supplied `callerActorKind: "root" | "project"`.
 * - Grants `"root"` ONLY when `callerActorId === "root"` or a valid HMAC `rootToken` for `callerActorId` is presented.
 * - Grants `"project"` ONLY when verified via `lookupActorState` (`state.kind === "project"`) or `knownActorLineage`.
 * - Downgrades all unverified privilege claims to `"worker"`.
 */
export async function resolveVerifiedCallerActorKind(
	callerActorId: string,
	claimedKindRaw: unknown,
	rawRootToken: unknown,
	deps?: CallerRoleVerificationDeps,
): Promise<string> {
	const claimed =
		typeof claimedKindRaw === "string" && claimedKindRaw.trim()
			? claimedKindRaw.trim().toLowerCase()
			: "worker";
	if (claimed === "root") {
		if (callerActorId === "root") return "root";
		if (typeof rawRootToken === "string" && rawRootToken.trim() && deps?.rootTokenSecret) {
			const verified = verifyRootToken(rawRootToken.trim(), deps.rootTokenSecret, deps.nowMs);
			if (
				verified.ok &&
				verified.actorId === callerActorId &&
				verified.actorKind !== "worker" &&
				verified.actorKind !== "command"
			) {
				return "root";
			}
		}
		return "worker";
	}
	if (claimed === "project") {
		if (!deps) return "worker";
		if (deps.lookupActorState) {
			const lookup = await deps.lookupActorState(callerActorId);
			if (lookup.known) {
				const dbKind = lookup.actor?.kind?.trim().toLowerCase() || null;
				const dbStatus = lookup.actor?.status?.trim().toLowerCase() || "";
				if (!lookup.actor || (dbStatus && TERMINAL_ACTOR_STATUSES.has(dbStatus))) {
					evictActorLineageEntry(deps.lineageCache, callerActorId, deps.tasks);
				} else {
					updateActorLineageCache(
						deps.lineageCache,
						{
							actorId: callerActorId,
							actorKind: dbKind,
							parentId: lookup.actor.parentId,
							projectId: lookup.actor.projectId,
						},
						{
							maxEntries: deps.maxLineageEntries,
							tasks: deps.tasks,
						},
					);
				}
				return dbKind === "project" ? "project" : "worker";
			}
		}
		const cached = deps.lineageCache.get(callerActorId);
		if (cached) {
			// Touch cached entry to keep actively verified coordinators fresh in LRU order.
			deps.lineageCache.delete(callerActorId);
			deps.lineageCache.set(callerActorId, cached);
		}
		if (cached?.kind) {
			return cached.kind === "project" ? "project" : "worker";
		}
		for (const node of deps.lineageCache.values()) {
			if (node.projectId === callerActorId || (!node.projectId && node.parentId === callerActorId)) {
				return "project";
			}
		}
		return "worker";
	}
	return "worker";
}

/**
 * Fail-closed `bg.*` RPC dispatcher:
 * - Rejects missing/empty `callerActorId` with `INVALID_PARAMS` (NEVER defaults to `"root"`).
 * - Defaults omitted `callerActorKind` to `"worker"` and verifies `"root"` / `"project"` claims server-side.
 */
export async function dispatchBackgroundTaskRpc(
	method: string,
	rawParams: unknown,
	targets: BgRpcDispatchTargets,
	verifyDeps?: CallerRoleVerificationDeps,
): Promise<unknown> {
	if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
		throw new BackgroundTaskError("INVALID_PARAMS", "bg.* requires non-empty callerActorId");
	}
	const params = rawParams as Record<string, unknown>;
	if (typeof params.callerActorId !== "string" || !params.callerActorId.trim()) {
		throw new BackgroundTaskError("INVALID_PARAMS", "bg.* requires non-empty callerActorId");
	}
	const callerActorId = params.callerActorId.trim();
	const callerActorKind = await resolveVerifiedCallerActorKind(
		callerActorId,
		params.callerActorKind,
		params.rootToken,
		verifyDeps,
	);

	switch (method) {
		case "bg.list":
			return targets.list({
				callerActorId,
				callerActorKind,
				actorId: typeof params.actorId === "string" ? params.actorId : null,
				all: params.all === true,
			});
		case "bg.status":
			return targets.status({
				callerActorId,
				callerActorKind,
				taskId: typeof params.taskId === "string" ? params.taskId : "",
			});
		case "bg.extend":
			return targets.extend({
				callerActorId,
				callerActorKind,
				taskId: typeof params.taskId === "string" ? params.taskId : "",
				extendMs: params.extendMs,
				by: params.by,
			});
		case "bg.kill":
			return targets.kill({
				callerActorId,
				callerActorKind,
				taskId: typeof params.taskId === "string" ? params.taskId : "",
				reason: typeof params.reason === "string" ? params.reason : undefined,
			});
		default:
			throw new BackgroundTaskError("INVALID_PARAMS", `Unsupported bg RPC method: "${method}"`);
	}
}
