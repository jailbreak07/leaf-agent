// Tool execution handler (`handleExecuteTool`) and unconditional actor/delegate cancellation
// sweep helpers (`cancelDaemonDelegateOrActor`, `killDaemonActor`) for `ExecdDaemon`.

import type net from "node:net";
import { EventLoopDelayTracker, type EventLoopDelaySnapshot } from "../../../../platform/src/index.ts";
import type { AdmissionController } from "../../admission/psi-cgroup.ts";
import { appendStateDbDenyWrite, deriveKernelAndDbPaths } from "../../capability/worker-proxy-policy.ts";
import {
	resolveExecdDelegatePlan,
	runExecdDelegate,
	type ActiveDelegateEntry,
	type ExecdDelegateAdapterHandle,
	type ExecdDelegateCancelParams,
	type ExecdDelegateCancelResult,
	type ExecdDelegateSteerParams,
	type ExecdDelegateSteerResult,
} from "../../delegate/rpc-runner.ts";
import { isDelegatePreemption, waitForActiveDelegateDrain } from "../../delegate/turn-fence.ts";
import { evictExecdActorPersistentHomes, type PersistentHomeWorkDirRecord } from "../../delegate/home-gc.ts";
import type { ExecdPingResult, ExecdResponse, ExecuteToolParams } from "../../daemon.ts";
import { ensureAccessibleChildTmpEnv, removeExecdWorkerTmpDir, type SandboxDriver } from "../../sandbox/driver.ts";
import { worktreePorts } from "../../sandbox/port-lease.ts";
import {
	handleWorktreeArchiveRemoveRpc,
	handleWorktreeGcRpc,
	type ExecdWorktreeArchiveRemoveResult,
} from "../../worktree/rpc.ts";
import type { OrphanWorktreeGcReport, PruneOrphanWorktreesOptions } from "../../worktree/gc.ts";
import { hasWritableScope, isNonBlankScopeEntry } from "../../worktree/scope.ts";
import { RpcValidationError, type WorkDirRefTracker } from "../../worktree/validation.ts";
import type { BackgroundTaskRegistry } from "../background-tasks.ts";
import { executeWithBashAdmission, filterRuntimeEnv } from "../bash-admission.ts";
import { executeSharedTool } from "../exec-tools.ts";
import { prepareAllowedRwBinds, type SharedToolResult, type SharedToolRuntimeContext } from "../file-tools.ts";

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

const CTX_POST_END_CUTOFF_REASON = "ctx_post_end_cutoff";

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
	const waitForDrain = isTerminal || isCleanPostEndCutoff || isDelegatePreemption(cancelReason);

	let cancelled = false;
	const actorsToClose = new Set<string>();
	const drainingPromises = new Set<Promise<void>>();
	if (rawActorId) actorsToClose.add(rawActorId);
	for (const key of new Set([rawRunId, targetId].filter(Boolean))) {
		const direct = deps.activeDelegates.get(key);
		if (direct) {
			if (direct.actorId) actorsToClose.add(direct.actorId);
			if (isTerminal) direct.evictHomeOnExit = true;
			if (waitForDrain && direct.done) drainingPromises.add(direct.done);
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
			if (waitForDrain && entry.done) drainingPromises.add(entry.done);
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
	if (waitForDrain && !isCleanPostEndCutoff) await waitForActiveDelegateDrain([...drainingPromises]);
	if (isTerminal) {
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

export async function steerDaemonDelegate(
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

