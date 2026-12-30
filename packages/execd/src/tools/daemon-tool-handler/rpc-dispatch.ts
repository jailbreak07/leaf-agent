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

import { handleDaemonExecuteTool } from "./execute-tool.ts";
import { cancelDaemonDelegateOrActor, killDaemonActor, steerDaemonDelegate } from "./lifecycle.ts";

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
