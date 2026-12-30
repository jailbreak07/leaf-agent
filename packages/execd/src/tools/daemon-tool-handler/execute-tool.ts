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
