// Tool execution handler (`handleExecuteTool`) and unconditional actor/delegate cancellation
// sweep helpers (`cancelDaemonDelegateOrActor`, `killDaemonActor`) for `ExecdDaemon`.

import type net from "node:net";
import { EventLoopDelayTracker, type EventLoopDelaySnapshot } from "../../../platform/src/index.ts";
import type { AdmissionController } from "../admission/psi-cgroup.ts";
import { appendStateDbDenyWrite, deriveKernelAndDbPaths } from "../capability/worker-proxy-policy.ts";
import {
	resolveExecdDelegatePlan,
	runExecdDelegate,
	type ActiveDelegateEntry,
	type ExecdDelegateAdapterHandle,
	type ExecdDelegateCancelParams,
	type ExecdDelegateCancelResult,
	type ExecdDelegateSteerParams,
	type ExecdDelegateSteerResult,
} from "../delegate/rpc-runner.ts";
import { evictExecdActorPersistentHomes, type PersistentHomeWorkDirRecord } from "../delegate/home-gc.ts";
import type { ExecdPingResult, ExecdResponse, ExecuteToolParams } from "../daemon.ts";
import { ensureAccessibleChildTmpEnv, removeExecdWorkerTmpDir, type SandboxDriver } from "../sandbox/driver.ts";
import { worktreePorts } from "../sandbox/port-lease.ts";
import {
	handleWorktreeArchiveRemoveRpc,
	handleWorktreeGcRpc,
	type ExecdWorktreeArchiveRemoveResult,
} from "../worktree/rpc.ts";
import type { OrphanWorktreeGcReport, PruneOrphanWorktreesOptions } from "../worktree/gc.ts";
import { hasWritableScope, isNonBlankScopeEntry } from "../worktree/scope.ts";
import { RpcValidationError, type WorkDirRefTracker } from "../worktree/validation.ts";
import type { BackgroundTaskRegistry } from "./background-tasks.ts";
import { executeWithBashAdmission, filterRuntimeEnv } from "./bash-admission.ts";
import { executeSharedTool } from "./exec-tools.ts";
import { prepareAllowedRwBinds, type SharedToolResult, type SharedToolRuntimeContext } from "./file-tools.ts";

const DEFAULT_TOOL_TIMEOUT_MS = 30_000;

let sharedExecdEventLoopDelay: EventLoopDelayTracker | null = null;

function ensureExecdEventLoopDelayTracker(override?: EventLoopDelayTracker): EventLoopDelayTracker {
	if (override) {
		if (!override.enabled) override.start();
		return override;
	}
	if (!sharedExecdEventLoopDelay) {
		sharedExecdEventLoopDelay = new EventLoopDelayTracker();
		sharedExecdEventLoopDelay.start();
	} else if (!sharedExecdEventLoopDelay.enabled) {
		sharedExecdEventLoopDelay.start();
	}
	return sharedExecdEventLoopDelay;
}

export interface ExecdPingTelemetryResult extends ExecdPingResult {
	memory: {
		rssBytes: number;
		heapUsedBytes: number;
		heapTotalBytes: number;
	};
	eventLoopDelay: EventLoopDelaySnapshot;
	activeBackgroundTasks: {
		active: number;
		max: number;
	};
	activeSandboxCount: number;
}

export interface InFlightToolMeta {
	actorId: string;
	callId?: string;
	owner?: net.Socket;
	tool?: string;
}

export interface DaemonToolHandlerDeps {
	readonly env: NodeJS.ProcessEnv;
	readonly socketPath: string;
	readonly startedAt: number;
	readonly admission: AdmissionController;
	readonly bashAdmission: AdmissionController;
	readonly backgroundTasks: BackgroundTaskRegistry;
	readonly workDirTracker: WorkDirRefTracker;
	readonly inFlightControllers: Map<AbortController, InFlightToolMeta>;
	readonly activeDelegates: Map<string, ActiveDelegateEntry>;
	readonly persistentHomeWorkDirs?: Map<string, PersistentHomeWorkDirRecord>;
	readonly delegateAdapter?: ExecdDelegateAdapterHandle;
	readonly eventLoopDelay?: EventLoopDelayTracker;
	readonly resolveSandboxForActor: (actorKind?: string | null) => SandboxDriver;
	readonly validateWorktree: (
		worktreeRoot: string,
		workDir: string,
		writeScope: readonly string[],
		tool: string,
	) => { realWorktreeRoot: string; realWorkDir: string };
	readonly forbiddenWorktreeRoots: readonly string[];
	readonly worktreeGcOptions: PruneOrphanWorktreesOptions | false;
	readonly getActiveWorkDirs: () => string[];
	readonly runWorktreeGcSerialized?: <T>(fn: () => Promise<T>) => Promise<T>;
	readonly onWorktreeGcReport: (report: OrphanWorktreeGcReport, pushedAt: number, dryRun: boolean) => void;
	readonly log: (entry: Record<string, unknown>) => void;
	readonly platform?: NodeJS.Platform;
}

export async function handleDaemonExecuteTool(
	deps: DaemonToolHandlerDeps,
	rawParams: unknown,
	owner?: net.Socket,
): Promise<SharedToolResult> {
	if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
		throw new RpcValidationError("INVALID_PARAMS", "executeTool requires an object params payload");
	}
	const params = rawParams as Partial<ExecuteToolParams>;
	const call = params.call;
	if (!call || typeof call !== "object" || typeof call.tool !== "string" || !call.tool.trim()) {
		throw new RpcValidationError("INVALID_PARAMS", "executeTool requires params.call.tool string");
	}
	const args =
		call.args && typeof call.args === "object" && !Array.isArray(call.args)
			? (call.args as Record<string, unknown>)
			: {};

	const worktreeRoot = typeof params.worktreeRoot === "string" ? params.worktreeRoot : "";
	const workDir = typeof params.workDir === "string" && params.workDir.trim() ? params.workDir : worktreeRoot;
	const writeScope = Array.isArray(params.writeScope)
		? params.writeScope.filter(isNonBlankScopeEntry)
		: ["."];
	const actorId = typeof params.actorId === "string" && params.actorId.trim() ? params.actorId.trim() : "unknown";
	const actorKind = typeof params.actorKind === "string" ? params.actorKind : null;
	const parentId = typeof params.parentId === "string" ? params.parentId : null;
	const timeoutMs =
		typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
			? params.timeoutMs
			: DEFAULT_TOOL_TIMEOUT_MS;

	const { realWorktreeRoot, realWorkDir } = deps.validateWorktree(
		worktreeRoot,
		workDir,
		writeScope,
		call.tool,
	);

	const runtimeEnv = filterRuntimeEnv(params.runtimeEnv);
	if (!runtimeEnv.LEAF_ACTOR_ID && actorId) {
		runtimeEnv.LEAF_ACTOR_ID = actorId;
	}
	const projectId =
		typeof params.projectId === "string" && params.projectId.trim()
			? params.projectId.trim()
			: (runtimeEnv.LEAF_PROJECT_ID ?? null);

	deps.backgroundTasks.recordActorLineage({ actorId, actorKind, parentId, projectId });

	const pathEnv: NodeJS.ProcessEnv = { ...deps.env, ...runtimeEnv };
	if (deps.env.TMPDIR?.trim()) pathEnv.TMPDIR = deps.env.TMPDIR.trim();
	ensureAccessibleChildTmpEnv(runtimeEnv, { actorId, baseEnv: deps.env, allocateWhenMissing: true });
	const derivedPaths = deriveKernelAndDbPaths(pathEnv, realWorkDir);
	const allStateDbPaths = new Set(derivedPaths.allStateDbPaths);
	if (realWorkDir !== realWorktreeRoot) {
		for (const p of deriveKernelAndDbPaths(pathEnv, realWorktreeRoot).allStateDbPaths) {
			allStateDbPaths.add(p);
		}
	}
	const mergedDenyWrite = appendStateDbDenyWrite(params.sandboxPolicy?.denyWrite, allStateDbPaths);
	const existingDenyRead = params.sandboxPolicy?.denyRead ?? [];
	const mergedDenyRead = existingDenyRead.includes(deps.socketPath)
		? existingDenyRead
		: [...existingDenyRead, deps.socketPath];

	const callId = typeof call.callId === "string" && call.callId.trim() ? call.callId.trim() : undefined;
	const bgNotifyToken =
		typeof params.bgNotifyToken === "string" && params.bgNotifyToken.trim()
			? params.bgNotifyToken.trim()
			: null;
	const trackedDirs =
		realWorkDir === realWorktreeRoot ? [realWorktreeRoot] : [realWorktreeRoot, realWorkDir];

	const preparedRwBinds = prepareAllowedRwBinds(params.sandboxPolicy?.rwBinds, !hasWritableScope(writeScope));
	const ctx: SharedToolRuntimeContext = {
		worktreeRoot: realWorktreeRoot,
		cwd: realWorkDir,
		writeScope,
		sandbox: deps.resolveSandboxForActor(actorKind),
		sandboxPolicy: {
			...(params.sandboxPolicy ?? {}),
			rwBinds: preparedRwBinds,
			denyRead: mergedDenyRead,
			...(mergedDenyWrite.length > 0 ? { denyWrite: mergedDenyWrite } : {}),
		},
		actorId,
		actorKind,
		parentId,
		projectId,
		callId,
		bgNotifyToken,
		env: runtimeEnv,
		pathEnv,
		defaultTimeoutMs: timeoutMs,
		includeEnvDenyRead: true,
		useWorkerCapabilityProxy: true,
		backgroundTasks: deps.backgroundTasks,
		bgProxyHandler: (op, p) => deps.backgroundTasks.handleRpc(op, p),
		retainWorkDirs: () => deps.workDirTracker.retain(trackedDirs),
	};

	const ac = new AbortController();
	deps.inFlightControllers.set(ac, { actorId, callId, owner, tool: call.tool });
	deps.workDirTracker.track(trackedDirs, 1);
	try {
		if (call.tool === "bash") {
			const admissionWaitTimeoutMs =
				typeof params.admissionWaitTimeoutMs === "number" &&
				Number.isFinite(params.admissionWaitTimeoutMs) &&
				params.admissionWaitTimeoutMs > 0
					? params.admissionWaitTimeoutMs
					: timeoutMs;
			return await executeWithBashAdmission({
				admission: deps.bashAdmission,
				callId,
				limits: params.cgroupLimits,
				waitTimeoutMs: admissionWaitTimeoutMs,
				signal: ac.signal,
				allowForwardProgress: true,
				run: (onSpawn, detachAdmissionSlot) =>
					executeSharedTool(call.tool, args, { ...ctx, onSpawn, detachAdmissionSlot }, ac.signal),
			});
		}
		return await executeSharedTool(call.tool, args, ctx, ac.signal);
	} finally {
		deps.workDirTracker.track(trackedDirs, -1);
		deps.inFlightControllers.delete(ac);
	}
}

const TERMINAL_ACTOR_CLOSE_REASONS = new Set([
	"actor_closed",
	"actor_cancelled",
	"actor_killed",
	"actor_exited",
	"actor_terminated",
	"killed",
	"killed_by_cli",
	"issue_closed",
	"issue_merged",
	"issue_cancelled",
	"explicit_kill",
	"user_delete",
]);

const DEFAULT_TERMINAL_DRAIN_WAIT_MS = 2_500;
const CTX_POST_END_CUTOFF_REASON = "ctx_post_end_cutoff";

async function waitForActiveDelegateDrain(
	drainingPromises: readonly Promise<void>[],
	maxWaitMs = DEFAULT_TERMINAL_DRAIN_WAIT_MS,
): Promise<void> {
	if (drainingPromises.length === 0) return;
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			Promise.allSettled(drainingPromises),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, maxWaitMs);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * Unconditional `delegate.cancel` sweep (`B4.1`):
 * Never short-circuits on `activeDelegates.get(targetId)`; always sweeps `activeDelegates`,
 * `inFlightControllers`, `originCallId === runId`, AND `killActorTasks(actorId)` when `actorId` is provided.
 * When called with an explicit terminal actor close/kill reason or `terminal: true`, marks matching
 * in-flight delegates for post-drain home eviction, waits boundedly for drain, and evicts the actor's
 * persistent delegate home(s) under active-delegate and live-lease guards.
 */
export async function cancelDaemonDelegateOrActor(
	deps: Pick<DaemonToolHandlerDeps, "activeDelegates" | "inFlightControllers" | "backgroundTasks" | "delegateAdapter"> &
		Partial<Pick<DaemonToolHandlerDeps, "env" | "log" | "platform">>,
	rawParams: Record<string, unknown> | undefined,
): Promise<ExecdDelegateCancelResult> {
	const cancelParams = (rawParams ?? {}) as Partial<ExecdDelegateCancelParams>;
	const rawRunId = typeof cancelParams.runId === "string" ? cancelParams.runId.trim() : "";
	const rawActorId = typeof cancelParams.actorId === "string" ? cancelParams.actorId.trim() : "";
	const targetId = rawRunId || rawActorId;
	if (!targetId) {
		throw new RpcValidationError(
			"INVALID_PARAMS",
			"delegate.cancel requires params.runId or params.actorId",
		);
	}
	const cancelReason =
		typeof cancelParams.reason === "string" && cancelParams.reason.trim()
			? cancelParams.reason.trim()
			: "delegate.cancel";
	const isTerminal = cancelParams.terminal === true || TERMINAL_ACTOR_CLOSE_REASONS.has(cancelReason);
	const isCleanPostEndCutoff = !isTerminal && cancelReason === CTX_POST_END_CUTOFF_REASON;

	let cancelled = false;
	const actorsToClose = new Set<string>();
	const drainingPromises = new Set<Promise<void>>();
	if (rawActorId) actorsToClose.add(rawActorId);
	for (const key of new Set([rawRunId, targetId].filter(Boolean))) {
		const direct = deps.activeDelegates.get(key);
		if (direct) {
			if (direct.actorId) actorsToClose.add(direct.actorId);
			if (isTerminal) direct.evictHomeOnExit = true;
			if ((isTerminal || isCleanPostEndCutoff) && direct.done) drainingPromises.add(direct.done);
			if (!direct.controller.signal.aborted) {
				direct.controller.abort(cancelReason);
				cancelled = true;
			}
		}
	}
	for (const [key, entry] of deps.activeDelegates) {
		const matchActor = rawActorId ? entry.actorId === rawActorId : entry.actorId === targetId;
		const matchRun = rawRunId ? key === rawRunId : false;
		if (matchActor || matchRun) {
			if (entry.actorId) actorsToClose.add(entry.actorId);
			if (isTerminal) entry.evictHomeOnExit = true;
			if ((isTerminal || isCleanPostEndCutoff) && entry.done) drainingPromises.add(entry.done);
			if (!entry.controller.signal.aborted) {
				entry.controller.abort(cancelReason);
				cancelled = true;
			}
		}
	}
	for (const [ac, meta] of deps.inFlightControllers) {
		const matchCall = rawRunId ? meta.callId === rawRunId : meta.callId === targetId;
		const matchActor = rawActorId ? meta.actorId === rawActorId : meta.actorId === targetId;
		if ((matchCall || matchActor) && !ac.signal.aborted) {
			ac.abort(cancelReason);
			cancelled = true;
		}
	}
	// Clean `ctx post --end` early-stop ends only the active LLM turn; never kill
	// background tasks spawned during the turn or tear down the actor's persistent home.
	if (!isCleanPostEndCutoff) {
		if (rawRunId) {
			const killedByCall = await deps.backgroundTasks.killByOriginCallId(rawRunId, cancelReason);
			if (killedByCall.length > 0) cancelled = true;
		}
		if (rawActorId) {
			const killedByActor = await deps.backgroundTasks.killActorTasks(rawActorId, cancelReason);
			if (killedByActor.length > 0) cancelled = true;
		}
	}
	const effectivePlatform = deps.platform ?? process.platform;
	if (isCleanPostEndCutoff) {
		// Wait for the aborted CLI subprocess to finish exiting before returning from
		// `delegate.cancel` so a subsequent turn never races with Turn 1's process/lockfile.
		await waitForActiveDelegateDrain([...drainingPromises]);
		// On Windows, a warm pooled CLI child process holds an OS directory handle on its
		// worktree `cwd` without FILE_SHARE_DELETE, causing immediate `git worktree remove` cleanup to
		// fail with EPERM until idle TTL expires. Release the warm session after drain while
		// still preserving background tasks and persistent HOME for clean resume on the next turn.
		if (effectivePlatform === "win32" && deps.delegateAdapter) {
			if (!rawActorId && actorsToClose.size === 0) actorsToClose.add(targetId);
			for (const actorToClose of actorsToClose) {
				const closed = await deps.delegateAdapter.closeSession(actorToClose).catch(() => 0);
				if (typeof closed === "number" && closed > 0) cancelled = true;
				await deps.delegateAdapter.persistentPool?.waitPendingDisposalsForActor?.(actorToClose).catch(() => {});
			}
		}
	} else if (deps.delegateAdapter) {
		if (!rawActorId && actorsToClose.size === 0) actorsToClose.add(targetId);
		for (const actorToClose of actorsToClose) {
			const closed = await deps.delegateAdapter.closeSession(actorToClose).catch(() => 0);
			if (typeof closed === "number" && closed > 0) cancelled = true;
		}
	}
	if (isTerminal) {
		await waitForActiveDelegateDrain([...drainingPromises]);
		const evictActors = rawActorId ? new Set([rawActorId, ...actorsToClose]) : actorsToClose;
		for (const actorToEvict of evictActors) {
			if (deps.delegateAdapter) {
				const closedAfterDrain = await deps.delegateAdapter.closeSession(actorToEvict).catch(() => 0);
				if (typeof closedAfterDrain === "number" && closedAfterDrain > 0) cancelled = true;
				await deps.delegateAdapter.persistentPool?.waitPendingDisposalsForActor?.(actorToEvict).catch(() => {});
			}
			deps.backgroundTasks.evictActorLineage?.(actorToEvict);
			if (deps.env) {
				await evictExecdActorPersistentHomes(
					deps.env,
					actorToEvict,
					deps.activeDelegates,
					deps.delegateAdapter?.persistentPool,
					deps.log,
				).catch(() => {});
				await removeExecdWorkerTmpDir(actorToEvict, { baseEnv: deps.env }).catch(() => {});
			}
		}
	}
	return { runId: targetId, cancelled };
}

async function steerDaemonDelegate(
	deps: Pick<DaemonToolHandlerDeps, "activeDelegates">,
	socket: net.Socket | undefined,
	rawParams: Record<string, unknown> | undefined,
): Promise<ExecdDelegateSteerResult> {
	const { runId, actorId, inputId, text } = (rawParams ?? {}) as Partial<ExecdDelegateSteerParams>;
	if (typeof runId !== "string" || !runId.trim() || typeof actorId !== "string" || !actorId.trim() ||
		typeof inputId !== "string" || !inputId.trim() || typeof text !== "string" || !text.trim()) {
		throw new RpcValidationError("INVALID_PARAMS", "delegate.steer requires runId, actorId, inputId and text");
	}
	const entry = deps.activeDelegates.get(runId);
	if (!socket || !entry?.steer || entry.owner !== socket || entry.actorId !== actorId || entry.controller.signal.aborted) {
		return { runId, ok: false, code: "NOT_FOUND" };
	}
	try {
		return await entry.steer(inputId, text);
	} catch {
		return { runId, ok: false, code: "STEER_FAILED" };
	}
}

export async function killDaemonActor(
	deps: Pick<DaemonToolHandlerDeps, "activeDelegates" | "inFlightControllers" | "backgroundTasks" | "delegateAdapter"> &
		Partial<Pick<DaemonToolHandlerDeps, "env" | "log">>,
	actorIdRaw: string,
	reason = "actor.kill",
): Promise<{ actorId: string; cancelled: boolean; killedTaskIds: string[] }> {
	const actorId = actorIdRaw.trim();
	if (!actorId) {
		throw new RpcValidationError("INVALID_PARAMS", "killActor requires a non-empty actorId");
	}
	let cancelled = false;
	const drainingPromises = new Set<Promise<void>>();
	for (const entry of deps.activeDelegates.values()) {
		if (entry.actorId === actorId) {
			entry.evictHomeOnExit = true;
			if (entry.done) drainingPromises.add(entry.done);
			if (!entry.controller.signal.aborted) {
				entry.controller.abort(reason);
				cancelled = true;
			}
		}
	}
	for (const [ac, meta] of deps.inFlightControllers) {
		if (meta.actorId === actorId && !ac.signal.aborted) {
			ac.abort(reason);
			cancelled = true;
		}
	}
	if (deps.delegateAdapter) {
		const closed = await deps.delegateAdapter.closeSession(actorId).catch(() => 0);
		if (typeof closed === "number" && closed > 0) cancelled = true;
	}
	const killedTaskIds = await deps.backgroundTasks.killActorTasks(actorId, reason);
	await waitForActiveDelegateDrain([...drainingPromises]);
	if (deps.delegateAdapter) {
		const closedAfterDrain = await deps.delegateAdapter.closeSession(actorId).catch(() => 0);
		if (typeof closedAfterDrain === "number" && closedAfterDrain > 0) cancelled = true;
		await deps.delegateAdapter.persistentPool?.waitPendingDisposalsForActor?.(actorId).catch(() => {});
	}
	deps.backgroundTasks.evictActorLineage?.(actorId);
	if (deps.env) {
		await evictExecdActorPersistentHomes(
			deps.env,
			actorId,
			deps.activeDelegates,
			deps.delegateAdapter?.persistentPool,
			deps.log,
		).catch(() => {});
		await removeExecdWorkerTmpDir(actorId, { baseEnv: deps.env }).catch(() => {});
	}
	return { actorId, cancelled: cancelled || killedTaskIds.length > 0, killedTaskIds };
}

export function buildExecdPingResult(deps: DaemonToolHandlerDeps): ExecdPingTelemetryResult {
	const admStatus = deps.admission.status();
	const bashAdmStatus = deps.bashAdmission !== deps.admission ? deps.bashAdmission.status() : null;
	const combinedCounts: Record<string, number> = { ...admStatus.errorCounts };
	if (bashAdmStatus) {
		for (const [k, v] of Object.entries(bashAdmStatus.errorCounts)) {
			combinedCounts[k] = (combinedCounts[k] ?? 0) + v;
		}
	}
	const activeBgCount =
		typeof deps.backgroundTasks?.activeCount === "function" ? deps.backgroundTasks.activeCount() : 0;
	const maxBgCount =
		typeof deps.backgroundTasks?.maxTotal === "number" && Number.isFinite(deps.backgroundTasks.maxTotal)
			? deps.backgroundTasks.maxTotal
			: 0;
	let activeForegroundBash = 0;
	for (const meta of deps.inFlightControllers.values()) {
		if (meta.tool === "bash") activeForegroundBash += 1;
	}
	const effectiveBashActive = Math.max(activeForegroundBash, bashAdmStatus?.activeCount ?? 0);
	const activeSandboxCount = effectiveBashActive + deps.activeDelegates.size + activeBgCount;
	const mem = process.memoryUsage();
	const elTracker = ensureExecdEventLoopDelayTracker(deps.eventLoopDelay);
	return {
		ok: true,
		uid: typeof process.getuid === "function" ? process.getuid() : -1,
		gid: typeof process.getgid === "function" ? process.getgid() : -1,
		pid: process.pid,
		uptimeMs: deps.startedAt > 0 ? Date.now() - deps.startedAt : 0,
		admissionErrorTotal: admStatus.totalErrors + (bashAdmStatus?.totalErrors ?? 0),
		admissionErrorCounts: combinedCounts,
		memory: {
			rssBytes: mem.rss,
			heapUsedBytes: mem.heapUsed,
			heapTotalBytes: mem.heapTotal,
		},
		eventLoopDelay: elTracker.snapshot(),
		activeBackgroundTasks: {
			active: activeBgCount,
			max: maxBgCount,
		},
		activeSandboxCount,
	};
}

export async function dispatchDaemonRpcMethod(
	deps: DaemonToolHandlerDeps,
	id: string,
	method: string,
	params: Record<string, unknown> | undefined,
	writeResponse: (resp: ExecdResponse) => void,
	socket?: net.Socket,
): Promise<void> {
	ensureExecdEventLoopDelayTracker(deps.eventLoopDelay);

	if (method === "ping") {
		const pingResult = buildExecdPingResult(deps);
		writeResponse({ id, ok: true, result: pingResult });
		return;
	}

	if (method === "executeTool") {
		const result = await handleDaemonExecuteTool(deps, params, socket);
		writeResponse({ id, ok: true, result });
		return;
	}

	if (method === "delegate.resolve_plan") {
		const result = resolveExecdDelegatePlan({
			rawParams: params,
			env: deps.env,
			delegateAdapter: deps.delegateAdapter,
			filterEnv: filterRuntimeEnv,
			validationError: (code, message, data) => new RpcValidationError(code, message, data),
		});
		writeResponse({ id, ok: true, result });
		return;
	}

	if (method === "delegate.run") {
		const p = params && typeof params === "object" ? params : {};
		const rawDelegateActorKind = typeof p.actorKind === "string" ? p.actorKind : null;
		if (typeof p.actorId === "string" && p.actorId.trim()) {
			deps.backgroundTasks.recordActorLineage({
				actorId: p.actorId,
				actorKind: rawDelegateActorKind,
				parentId: typeof p.parentId === "string" ? p.parentId : null,
				projectId: typeof p.projectId === "string" ? p.projectId : null,
			});
		}
		const result = await runExecdDelegate({
			rawParams: params,
			env: deps.env,
			socketPath: deps.socketPath,
			sandbox: deps.resolveSandboxForActor(rawDelegateActorKind),
			admission: deps.admission,
			activeDelegates: deps.activeDelegates,
			persistentHomeWorkDirs: deps.persistentHomeWorkDirs,
			delegateAdapter: deps.delegateAdapter,
			owner: socket,
			bgProxyHandler: (op, bgParams) => deps.backgroundTasks.handleRpc(op, bgParams),
			validateWorktree: deps.validateWorktree,
			filterEnv: filterRuntimeEnv,
			onEvent: (event) => writeResponse({ id, ok: true, stream: true, event }),
			validationError: (code, message, data) => new RpcValidationError(code, message, data),
			log: deps.log,
		});
		writeResponse({ id, ok: true, result });
		return;
	}

	if (method === "delegate.cancel") {
		const result = await cancelDaemonDelegateOrActor(deps, params);
		writeResponse({ id, ok: true, result });
		return;
	}

	if (method === "delegate.steer") {
		const result = await steerDaemonDelegate(deps, socket, params);
		writeResponse({ id, ok: true, result });
		return;
	}

	if (method === "delegate.commit_watermark") {
		const rawActorId = typeof params?.actorId === "string" ? params.actorId.trim() : "";
		if (!rawActorId) {
			throw new RpcValidationError("INVALID_PARAMS", "delegate.commit_watermark requires a non-empty actorId");
		}
		if (params?.watermark !== null && typeof params?.watermark !== "string") {
			throw new RpcValidationError("INVALID_PARAMS", "delegate.commit_watermark requires watermark string or null");
		}
		const pObj = params as Record<string, unknown>;
		// Reject invalid optional fields fail-closed with `{ updated: false }` instead of silently dropping them.
		const hasCasField = Object.prototype.hasOwnProperty.call(pObj, "expectedPreviousWatermark") && pObj.expectedPreviousWatermark !== undefined;
		if (hasCasField && (typeof pObj.expectedPreviousWatermark !== "string" || !pObj.expectedPreviousWatermark.trim())) {
			writeResponse({ id, ok: true, result: { updated: false } });
			return;
		}
		const hasRetentionKeyField = Object.prototype.hasOwnProperty.call(pObj, "retentionKey") && pObj.retentionKey !== undefined;
		if (hasRetentionKeyField && (typeof pObj.retentionKey !== "string" || pObj.retentionKey.length === 0)) {
			writeResponse({ id, ok: true, result: { updated: false } });
			return;
		}
		const hasRunIdField = Object.prototype.hasOwnProperty.call(pObj, "runId") && pObj.runId !== undefined;
		if (hasRunIdField && (typeof pObj.runId !== "string" || !pObj.runId.trim())) {
			writeResponse({ id, ok: true, result: { updated: false } });
			return;
		}
		if (hasCasField && hasRunIdField) {
			writeResponse({ id, ok: true, result: { updated: false } });
			return;
		}
		const retentionKey = hasRetentionKeyField ? (pObj.retentionKey as string) : undefined;
		const runId = hasRunIdField ? (pObj.runId as string).trim() : undefined;
		const expectedPreviousWatermark = hasCasField ? (pObj.expectedPreviousWatermark as string) : undefined;
		const updated = deps.delegateAdapter?.commitSessionWatermark
			? deps.delegateAdapter.commitSessionWatermark({
					actorId: rawActorId,
					...(retentionKey !== undefined ? { retentionKey } : {}),
					...(runId !== undefined ? { runId } : {}),
					...(expectedPreviousWatermark !== undefined ? { expectedPreviousWatermark } : {}),
					watermark: params.watermark,
				})
			: false;
		writeResponse({ id, ok: true, result: { updated } });
		return;
	}

	if (method === "delegate.evict_stale") {
		const rawActorId = typeof params?.actorId === "string" ? params.actorId.trim() : "";
		if (!rawActorId) {
			throw new RpcValidationError("INVALID_PARAMS", "delegate.evict_stale requires a non-empty actorId");
		}
		const retentionKey =
			typeof params?.retentionKey === "string" && params.retentionKey.length > 0
				? params.retentionKey
				: undefined;
		const runId = typeof params?.runId === "string" && params.runId.trim() ? params.runId.trim() : undefined;
		const expectedPreviousWatermark =
			typeof params?.expectedPreviousWatermark === "string" && params.expectedPreviousWatermark.trim()
				? params.expectedPreviousWatermark.trim()
				: undefined;
		const evicted = deps.delegateAdapter?.evictStaleSession
			? await deps.delegateAdapter.evictStaleSession({
					actorId: rawActorId,
					...(retentionKey !== undefined ? { retentionKey } : {}),
					...(runId !== undefined ? { runId } : {}),
					...(expectedPreviousWatermark !== undefined ? { expectedPreviousWatermark } : {}),
				})
			: 0;
		writeResponse({ id, ok: true, result: { evicted } });
		return;
	}

	if (method === "delegate.evict_runtime") {
		const rawRuntimeId = typeof params?.runtimeId === "string" ? params.runtimeId.trim() : "";
		if (!rawRuntimeId) {
			throw new RpcValidationError("INVALID_PARAMS", "delegate.evict_runtime requires a non-empty runtimeId");
		}
		const provider = typeof params?.provider === "string" && params.provider.trim() ? params.provider.trim() : undefined;
		const counts = deps.delegateAdapter?.evictRuntime
			? await deps.delegateAdapter.evictRuntime(rawRuntimeId, provider)
			: { evictedImmediate: 0, markedInUse: 0, total: 0 };
		deps.log?.({
			event: "execd.delegate.runtime_evicted",
			ts: Date.now(),
			runtimeId: rawRuntimeId,
			...(provider ? { provider } : {}),
			...counts,
		});
		writeResponse({ id, ok: true, result: { runtimeId: rawRuntimeId, ...counts } });
		return;
	}

	if (method === "delegate.evict_worktree") {
		const rawWorktreePath = typeof params?.worktreePath === "string" ? params.worktreePath.trim() : "";
		if (!rawWorktreePath || rawWorktreePath.includes("\0")) {
			throw new RpcValidationError("INVALID_PARAMS", "delegate.evict_worktree requires a non-empty worktreePath");
		}
		const counts = deps.delegateAdapter?.evictWorkDir
			? await deps.delegateAdapter.evictWorkDir(rawWorktreePath)
			: deps.delegateAdapter?.persistentPool?.evictForWorkDir
				? await deps.delegateAdapter.persistentPool.evictForWorkDir(rawWorktreePath)
				: { evictedImmediate: 0, markedInUse: 0, total: 0 };
		worktreePorts.evict(rawWorktreePath);
		deps.log?.({
			event: "execd.delegate.worktree_evicted",
			ts: Date.now(),
			worktreePath: rawWorktreePath,
			...counts,
		});
		writeResponse({ id, ok: true, result: { worktreePath: rawWorktreePath, ...counts } });
		return;
	}

	if (method === "actor.kill") {
		const rawActor = typeof params?.actorId === "string" ? params.actorId : "";
		const reason = typeof params?.reason === "string" ? params.reason : "actor.kill";
		writeResponse({ id, ok: true, result: await killDaemonActor(deps, rawActor, reason) });
		return;
	}

	if (method === "bg.active") {
		if (params !== undefined && (typeof params !== "object" || params === null || Array.isArray(params))) {
			throw new RpcValidationError("INVALID_PARAMS", "bg.active params must be an object when provided");
		}
		const p = params ?? {};
		let actorId: string | null | undefined;
		if (p.actorId !== undefined && p.actorId !== null) {
			if (typeof p.actorId !== "string") {
				throw new RpcValidationError("INVALID_PARAMS", 'bg.active "actorId" must be a string');
			}
			actorId = p.actorId;
		}
		let actorIds: string[] | null | undefined;
		if (p.actorIds !== undefined && p.actorIds !== null) {
			if (!Array.isArray(p.actorIds) || !p.actorIds.every((item) => typeof item === "string")) {
				throw new RpcValidationError("INVALID_PARAMS", 'bg.active "actorIds" must be an array of strings');
			}
			actorIds = p.actorIds;
		}
		writeResponse({
			id,
			ok: true,
			result: deps.backgroundTasks.listActiveTasks({
				...(actorId !== undefined ? { actorId } : {}),
				...(actorIds !== undefined ? { actorIds } : {}),
			}),
		});
		return;
	}

	if (method === "bg.list" || method === "bg.status" || method === "bg.extend" || method === "bg.kill") {
		writeResponse({ id, ok: true, result: await deps.backgroundTasks.handleRpc(method, params) });
		return;
	}

	if (method === "worktree.gc") {
		const result = await handleWorktreeGcRpc({
			rawParams: params,
			env: deps.env,
			forbiddenWorktreeRoots: deps.forbiddenWorktreeRoots,
			worktreeGcOptions: deps.worktreeGcOptions,
			getActiveWorkDirs: deps.getActiveWorkDirs,
			runSerialized: deps.runWorktreeGcSerialized,
			onReport: deps.onWorktreeGcReport,
			log: deps.log,
		});
		writeResponse({ id, ok: true, result });
		return;
	}

	if (method === "worktree.archive_remove") {
		const evictIdleWorktreeSessions = deps.delegateAdapter?.evictWorkDir
			? (worktreePath: string) => deps.delegateAdapter!.evictWorkDir!(worktreePath)
			: deps.delegateAdapter?.persistentPool?.evictForWorkDir
				? (worktreePath: string) => deps.delegateAdapter!.persistentPool!.evictForWorkDir!(worktreePath)
				: undefined;
		const result: ExecdWorktreeArchiveRemoveResult = await handleWorktreeArchiveRemoveRpc({
			rawParams: params,
			env: deps.env,
			forbiddenWorktreeRoots: deps.forbiddenWorktreeRoots,
			getActiveWorkDirs: deps.getActiveWorkDirs,
			...(evictIdleWorktreeSessions ? { evictIdleWorktreeSessions } : {}),
			log: deps.log,
		});
		if (result.removed) worktreePorts.evict(result.worktreePath);
		writeResponse({ id, ok: true, result });
		return;
	}

	writeResponse({
		id,
		ok: false,
		error: { code: "UNKNOWN_METHOD", message: `Unknown execd RPC method: "${method}"` },
	});
}
