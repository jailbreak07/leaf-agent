// Unix-socket NDJSON client for @leaf/execd + ToolExecutor adapter for @leaf/runner's runTurnLoop.
// Zero circular dependencies on @leaf/runner or @leaf/kernel.

import crypto from "node:crypto";
import { ExecdClientError, ExecdTransport, type ExecdClientOptions } from "./client/transport.ts";
import type { CgroupLimits } from "./admission/psi-cgroup.ts";
import type {
	ExecdDelegateCancelParams,
	ExecdDelegateCancelResult,
	ExecdDelegateSteerParams,
	ExecdDelegateSteerResult,
	ExecdDelegateResolvePlanParams,
	ExecdDelegateResolvePlanResult,
	ExecdDelegateRunParams,
	ExecdPingResult,
	ExecdToolCall,
	ExecdToolResult,
} from "./daemon.ts";
import type {
	DelegateEvent,
	DelegateRunResult,
	ExecdDelegateCommitWatermarkParams,
	ExecdDelegateCommitWatermarkResult,
	ExecdDelegateEvictStaleParams,
	ExecdDelegateEvictStaleResult,
} from "./delegate/rpc-runner.ts";
import { isDelegatePreemption } from "./delegate/turn-fence.ts";
import type { SandboxPolicy } from "./sandbox/driver.ts";
import type { ActiveBackgroundTasksQueryResult, BackgroundTaskSnapshot } from "./tools/index.ts";
import type { OrphanWorktreeGcReport } from "./worktree/gc.ts";
import type {
	ExecdWorktreeArchiveRemoveParams,
	ExecdWorktreeArchiveRemoveResult,
	ExecdWorktreeGcParams,
} from "./worktree/rpc.ts";

export { ExecdClientError, type ExecdClientOptions };
export type {
	ExecdWorktreeArchiveRemoveParams,
	ExecdWorktreeArchiveRemoveResult,
	ExecdWorktreeGcParams,
};

export interface ExecdBgActiveParams {
	actorId?: string | null;
	actorIds?: readonly string[] | null;
}

export interface ExecdBgListParams {
	callerActorId: string;
	callerActorKind?: string | null;
	rootToken?: string | null;
	actorId?: string | null;
	all?: boolean;
}

export interface ExecdBgStatusParams {
	taskId: string;
	callerActorId: string;
	callerActorKind?: string | null;
	rootToken?: string | null;
}

export interface ExecdBgExtendParams {
	taskId: string;
	extendMs?: number;
	by?: string | number;
	callerActorId: string;
	callerActorKind?: string | null;
	rootToken?: string | null;
}

export interface ExecdBgKillParams {
	taskId: string;
	reason?: string;
	callerActorId: string;
	callerActorKind?: string | null;
	rootToken?: string | null;
}

export interface ExecdActorKillResult {
	actorId: string;
	cancelled: boolean;
	killedTaskIds: string[];
}

export interface ExecdExecuteContext {
	workDir: string;
	worktreeRoot: string;
	writeScope?: readonly string[];
	actorId: string;
	actorKind?: string | null;
	parentId?: string | null;
	projectId?: string | null;
	runtimeEnv?: Record<string, string>;
	bgNotifyToken?: string | null;
	timeoutMs?: number;
	admissionWaitTimeoutMs?: number;
	cgroupLimits?: CgroupLimits;
	sandboxPolicy?: Partial<Omit<SandboxPolicy, "worktreeRoot" | "writeScope">>;
}

export class ExecdClient extends ExecdTransport {
	async ping(timeoutMs?: number): Promise<ExecdPingResult> {
		return this.request<ExecdPingResult>(
			"ping",
			undefined,
			timeoutMs ?? Math.min(this.defaultTimeoutMs, 5_000),
		);
	}

	async execute(
		call: ExecdToolCall,
		context: ExecdExecuteContext,
		signal?: AbortSignal,
	): Promise<ExecdToolResult> {
		const callId = call.callId?.trim() || `call-${crypto.randomBytes(6).toString("hex")}`;
		const effectiveCall: ExecdToolCall = { ...call, callId };
		const callTimeoutMs = context.timeoutMs ?? this.defaultTimeoutMs;
		const argWaitMs =
			call.tool === "bash" && call.args && typeof call.args === "object"
				? (typeof call.args.waitMs === "number" && Number.isFinite(call.args.waitMs) && call.args.waitMs > 0
						? call.args.waitMs
						: typeof call.args.timeoutMs === "number" && Number.isFinite(call.args.timeoutMs) && call.args.timeoutMs > 0
							? call.args.timeoutMs
							: 0)
				: 0;
		const transportWaitMs = Math.max(callTimeoutMs, argWaitMs);
		const effectiveAdmissionWaitMs =
			typeof context.admissionWaitTimeoutMs === "number" &&
			Number.isFinite(context.admissionWaitTimeoutMs) &&
			context.admissionWaitTimeoutMs > 0
				? context.admissionWaitTimeoutMs
				: transportWaitMs;
		let cancelPromise: Promise<unknown> | null = null;
		const onAbortCancel = () => {
			const reason = typeof signal?.reason === "string" && signal.reason.trim() ? signal.reason : "client_abort";
			cancelPromise = this.cancelDelegate(callId, reason).catch(() => undefined);
		};
		signal?.addEventListener("abort", onAbortCancel, { once: true });
		try {
			return await this.request<ExecdToolResult>(
				"executeTool",
				{
					call: effectiveCall,
					workDir: context.workDir,
					worktreeRoot: context.worktreeRoot,
					...(context.writeScope !== undefined ? { writeScope: context.writeScope } : {}),
					actorId: context.actorId,
					...(context.actorKind !== undefined ? { actorKind: context.actorKind } : {}),
					...(context.parentId !== undefined ? { parentId: context.parentId } : {}),
					...(context.projectId !== undefined ? { projectId: context.projectId } : {}),
					...(context.runtimeEnv !== undefined ? { runtimeEnv: context.runtimeEnv } : {}),
					...(context.bgNotifyToken ? { bgNotifyToken: context.bgNotifyToken } : {}),
					timeoutMs: callTimeoutMs,
					...(context.admissionWaitTimeoutMs !== undefined
						? { admissionWaitTimeoutMs: context.admissionWaitTimeoutMs }
						: {}),
					...(context.cgroupLimits !== undefined ? { cgroupLimits: context.cgroupLimits } : {}),
					...(context.sandboxPolicy !== undefined ? { sandboxPolicy: context.sandboxPolicy } : {}),
				},
				transportWaitMs + effectiveAdmissionWaitMs + 5_000,
				signal,
			);
		} catch (err) {
			if (err instanceof ExecdClientError && err.code === "TIMEOUT") {
				void this.cancelDelegate(callId, "client_timeout").catch(() => {});
			}
			throw err;
		} finally {
			signal?.removeEventListener("abort", onAbortCancel);
			if (cancelPromise) await cancelPromise;
		}
	}

	async resolveDelegatePlan(
		params: ExecdDelegateResolvePlanParams,
		timeoutMs?: number,
	): Promise<ExecdDelegateResolvePlanResult> {
		return this.request<ExecdDelegateResolvePlanResult>(
			"delegate.resolve_plan",
			params as unknown as Record<string, unknown>,
			timeoutMs ?? Math.min(this.defaultTimeoutMs, 5_000),
		);
	}

	async runDelegate(
		params: ExecdDelegateRunParams,
		onEvent?: (event: DelegateEvent) => void,
		signal?: AbortSignal,
	): Promise<DelegateRunResult> {
		const runId = params.runId?.trim() || `del-${crypto.randomBytes(6).toString("hex")}`;
		const rpcTimeoutMs =
			params.timeoutMs && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
				? params.timeoutMs + 5_000
				: 0;
		let cancelPromise: Promise<unknown> | null = null;
		let cancelWaitMs = 2_000;
		const onAbortCancel = () => {
			const reason = typeof signal?.reason === "string" && signal.reason.trim() ? signal.reason : "client_abort";
			if (reason === "ctx_post_end_cutoff" || isDelegatePreemption(reason)) cancelWaitMs = 3_500;
			cancelPromise = this.cancelDelegate(runId, reason).catch(() => undefined);
		};
		signal?.addEventListener("abort", onAbortCancel, { once: true });
		try {
			return await this.request<DelegateRunResult>(
				"delegate.run",
				{ ...params, runId } as unknown as Record<string, unknown>,
				rpcTimeoutMs,
				signal,
				onEvent ? (ev) => onEvent(ev as DelegateEvent) : undefined,
			);
		} finally {
			signal?.removeEventListener("abort", onAbortCancel);
			if (cancelPromise) {
				let waitTimer: NodeJS.Timeout | undefined;
				await Promise.race([
					cancelPromise,
					new Promise<void>((resolve) => {
						waitTimer = setTimeout(resolve, cancelWaitMs);
						waitTimer.unref();
					}),
				]);
				if (waitTimer) clearTimeout(waitTimer);
			}
		}
	}

	async cancelDelegate(
		runIdOrParams: string | ExecdDelegateCancelParams,
		reason?: string,
	): Promise<ExecdDelegateCancelResult> {
		const payload: ExecdDelegateCancelParams =
			typeof runIdOrParams === "string"
				? { runId: runIdOrParams, ...(reason !== undefined ? { reason } : {}) }
				: {
						...runIdOrParams,
						...(reason !== undefined && runIdOrParams.reason === undefined ? { reason } : {}),
					};
		return this.request<ExecdDelegateCancelResult>(
			"delegate.cancel",
			payload as unknown as Record<string, unknown>,
			Math.min(this.defaultTimeoutMs, 5_000),
		);
	}

	async steerDelegate(
		params: ExecdDelegateSteerParams,
		timeoutMs?: number,
	): Promise<ExecdDelegateSteerResult> {
		return this.request<ExecdDelegateSteerResult>(
			"delegate.steer",
			params as unknown as Record<string, unknown>,
			timeoutMs ?? Math.min(this.defaultTimeoutMs, 5_000),
		);
	}

	async commitDelegateSessionWatermark(
		params: ExecdDelegateCommitWatermarkParams,
	): Promise<ExecdDelegateCommitWatermarkResult> {
		return this.request<ExecdDelegateCommitWatermarkResult>(
			"delegate.commit_watermark",
			params as unknown as Record<string, unknown>,
			Math.min(this.defaultTimeoutMs, 5_000),
		);
	}

	async evictStaleDelegateSession(
		params: ExecdDelegateEvictStaleParams,
	): Promise<ExecdDelegateEvictStaleResult> {
		return this.request<ExecdDelegateEvictStaleResult>(
			"delegate.evict_stale",
			params as unknown as Record<string, unknown>,
			Math.min(this.defaultTimeoutMs, 5_000),
		);
	}

	async evictRuntime(
		runtimeId: string,
		provider?: string,
	): Promise<{ readonly runtimeId: string; readonly evictedImmediate: number; readonly markedInUse: number; readonly total: number }> {
		return this.request(
			"delegate.evict_runtime",
			{ runtimeId, ...(provider !== undefined ? { provider } : {}) },
			Math.min(this.defaultTimeoutMs, 5_000),
		);
	}

	async evictWorktree(
		worktreePath: string,
		timeoutMs?: number,
	): Promise<{ readonly worktreePath: string; readonly evictedImmediate: number; readonly markedInUse: number; readonly total: number }> {
		return this.request(
			"delegate.evict_worktree",
			{ worktreePath },
			timeoutMs ?? Math.min(this.defaultTimeoutMs, 5_000),
		);
	}

	async killActor(actorId: string, reason?: string): Promise<ExecdActorKillResult> {
		return this.request<ExecdActorKillResult>(
			"actor.kill",
			{ actorId, ...(reason !== undefined ? { reason } : {}) },
			Math.min(this.defaultTimeoutMs, 5_000),
		);
	}

	async bgActive(
		params?: ExecdBgActiveParams,
		timeoutMs?: number,
	): Promise<ActiveBackgroundTasksQueryResult> {
		return this.request<ActiveBackgroundTasksQueryResult>(
			"bg.active",
			params as unknown as Record<string, unknown> | undefined,
			timeoutMs ?? Math.min(this.defaultTimeoutMs, 5_000),
		);
	}

	async bgList(params: ExecdBgListParams): Promise<{ tasks: BackgroundTaskSnapshot[] }> {
		return this.request<{ tasks: BackgroundTaskSnapshot[] }>(
			"bg.list",
			params as unknown as Record<string, unknown>,
			Math.min(this.defaultTimeoutMs, 5_000),
		);
	}

	async bgStatus(params: ExecdBgStatusParams): Promise<BackgroundTaskSnapshot> {
		return this.request<BackgroundTaskSnapshot>(
			"bg.status",
			params as unknown as Record<string, unknown>,
			Math.min(this.defaultTimeoutMs, 5_000),
		);
	}

	async bgExtend(params: ExecdBgExtendParams): Promise<BackgroundTaskSnapshot> {
		return this.request<BackgroundTaskSnapshot>(
			"bg.extend",
			params as unknown as Record<string, unknown>,
			Math.min(this.defaultTimeoutMs, 5_000),
		);
	}

	async bgKill(params: ExecdBgKillParams): Promise<BackgroundTaskSnapshot> {
		return this.request<BackgroundTaskSnapshot>(
			"bg.kill",
			params as unknown as Record<string, unknown>,
			Math.min(this.defaultTimeoutMs, 5_000),
		);
	}

	async pruneWorktrees(
		params: ExecdWorktreeGcParams,
		timeoutMs?: number,
	): Promise<OrphanWorktreeGcReport> {
		return this.request<OrphanWorktreeGcReport>(
			"worktree.gc",
			params as unknown as Record<string, unknown>,
			timeoutMs ?? Math.max(this.defaultTimeoutMs, 60_000),
		);
	}

	async archiveAndRemoveWorktree(
		params: ExecdWorktreeArchiveRemoveParams,
		timeoutMs?: number,
	): Promise<ExecdWorktreeArchiveRemoveResult> {
		return this.request<ExecdWorktreeArchiveRemoveResult>(
			"worktree.archive_remove",
			params as unknown as Record<string, unknown>,
			timeoutMs ?? Math.max(this.defaultTimeoutMs, 60_000),
		);
	}
}

export function createExecdClient(options: ExecdClientOptions = {}): ExecdClient {
	return new ExecdClient(options);
}

export {
	createExecdToolExecutor,
	type CreateExecdToolExecutorOptions,
	type ExecdBoundaryTraceInput,
	type ExecdExecutedToolOutcome,
	type ExecdStartedCall,
	type ExecdToolBatchState,
	type ExecdToolCallSpec,
	type ExecdToolExecutor,
	type ExecdToolOutcomeKind,
	type ExecdToolResultMeta,
	type ExecdToolResultRecord,
} from "./tool-executor.ts";
