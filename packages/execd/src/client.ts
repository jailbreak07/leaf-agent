// Unix-socket NDJSON client for @leaf/execd + ToolExecutor adapter for @leaf/runner's runTurnLoop.
// Zero circular dependencies on @leaf/runner or @leaf/kernel.

import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import {
	assertRuntimeResource,
	createNdjsonChunkHandler,
	isWindowsNamedPipe,
	normalizeWindowsNamedPipe,
	resolveShortPosixSocketPath,
} from "../../platform/src/index.ts";
import type { CgroupLimits } from "./admission/psi-cgroup.ts";
import { MAX_FRAME_BYTES } from "./ndjson.ts";
import {
	DEFAULT_EXECD_SOCKET_PATH,
	type ExecdDelegateCancelParams,
	type ExecdDelegateCancelResult,
	type ExecdDelegateSteerParams,
	type ExecdDelegateSteerResult,
	type ExecdDelegateResolvePlanParams,
	type ExecdDelegateResolvePlanResult,
	type ExecdDelegateRunParams,
	type ExecdPingResult,
	type ExecdResponse,
	type ExecdToolCall,
	type ExecdToolResult,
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

const DEFAULT_CLIENT_TIMEOUT_MS = 30_000;
// Requests retain the historical 16 MiB cap. Responses can contain combined
// stdout/stderr, so bound the line reader separately with a generous limit.
const DEFAULT_CLIENT_RESPONSE_FRAME_BYTES = 64 * 1024 * 1024;

export class ExecdClientError extends Error {
	readonly code: string;
	readonly data: unknown;

	constructor(code: string, message: string, data?: unknown) {
		super(message);
		this.name = "ExecdClientError";
		this.code = code;
		this.data = data;
	}
}

export interface ExecdClientOptions {
	socketPath?: string;
	authToken?: string;
	defaultTimeoutMs?: number;
	maxFrameBytes?: number;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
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

interface PendingRequest {
	socket: net.Socket;
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	onStreamEvent?: (event: unknown) => void;
	timer?: ReturnType<typeof setTimeout>;
	cleanupAbort?: () => void;
}

export class ExecdClient {
	readonly socketPath: string;
	readonly defaultTimeoutMs: number;
	readonly maxFrameBytes: number;
	private readonly authToken: string | undefined;
	private readonly responseMaxFrameBytes: number;
	private socket: net.Socket | null = null;
	private connecting: Promise<void> | null = null;
	private connectingSocket: net.Socket | null = null;
	private rejectConnecting: ((err: Error) => void) | null = null;
	private connectEpoch = 0;
	private nextId = 1;
	private readonly pending = new Map<string, PendingRequest>();

	constructor(options: ExecdClientOptions = {}) {
		const env = options.env ?? process.env;
		const rawSock =
			options.socketPath ??
			(env.LEAF_EXECD_SOCK && env.LEAF_EXECD_SOCK.trim() !== ""
				? env.LEAF_EXECD_SOCK.trim()
				: DEFAULT_EXECD_SOCKET_PATH);
		this.socketPath = isWindowsNamedPipe(rawSock)
			? normalizeWindowsNamedPipe(rawSock)
			: resolveShortPosixSocketPath({
					canonical: path.resolve(rawSock),
					shortPrefix: "e",
					platform: options.platform,
					tmpDir: env.TMPDIR?.trim() || undefined,
					reserveSiblingTemp: true,
				}).address;
		const rawToken = options.authToken ?? env.LEAF_EXECD_AUTH_TOKEN;
		this.authToken =
			typeof rawToken === "string" && rawToken.trim().length > 0 ? rawToken.trim() : undefined;
		this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_CLIENT_TIMEOUT_MS;
		const limit = options.maxFrameBytes;
		const configuredLimit = limit !== undefined && Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : undefined;
		this.maxFrameBytes = configuredLimit ?? MAX_FRAME_BYTES;
		this.responseMaxFrameBytes = configuredLimit ?? DEFAULT_CLIENT_RESPONSE_FRAME_BYTES;
	}

	async connect(): Promise<void> {
		assertRuntimeResource(this.socketPath, "socket", "client");
		if (this.socket && !this.socket.destroyed) return;
		if (this.connecting) return this.connecting;

		const epoch = this.connectEpoch;
		const connectPromise = new Promise<void>((resolve, reject) => {
			let sock: net.Socket;
			try {
				sock = net.createConnection(this.socketPath);
			} catch (err) {
				reject(
					new ExecdClientError(
						"CONNECTION_FAILED",
						`Failed to connect to leaf-execd at "${this.socketPath}": ${err instanceof Error ? err.message : String(err)}`,
						{ dispatched: false },
					),
				);
				return;
			}
			sock.setEncoding("utf8");
			this.connectingSocket = sock;
			this.rejectConnecting = reject;

			const clearConnecting = () => {
				if (this.connectingSocket === sock) this.connectingSocket = null;
				if (this.rejectConnecting === reject) this.rejectConnecting = null;
				if (this.connectEpoch === epoch) this.connecting = null;
			};

			const onError = (err: Error) => {
				sock.removeListener("connect", onConnect);
				clearConnecting();
				if (!sock.destroyed) sock.destroy();
				reject(
					new ExecdClientError(
						"CONNECTION_FAILED",
						`Failed to connect to leaf-execd at "${this.socketPath}": ${err.message}`,
						{ dispatched: false },
					),
				);
			};

			const onConnect = () => {
				sock.removeListener("error", onError);
				clearConnecting();
				if (this.connectEpoch !== epoch) {
					sock.destroy();
					reject(new ExecdClientError("CLOSED", "ExecdClient closed", { dispatched: false }));
					return;
				}
				this.attach(sock);
				resolve();
			};

			sock.once("error", onError);
			sock.once("connect", onConnect);
		});

		if (this.connectingSocket) {
			this.connecting = connectPromise;
		}
		return connectPromise;
	}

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

	async close(): Promise<void> {
		this.connectEpoch += 1;
		const sock = this.socket;
		const connectingSock = this.connectingSocket;
		const rejectConnecting = this.rejectConnecting;
		this.socket = null;
		this.connecting = null;
		this.connectingSocket = null;
		this.rejectConnecting = null;
		this.failAllPending("ExecdClient closed");
		if (rejectConnecting) {
			rejectConnecting(new ExecdClientError("CLOSED", "ExecdClient closed"));
		}
		const socketsToClose: net.Socket[] = [];
		if (connectingSock && !connectingSock.destroyed) socketsToClose.push(connectingSock);
		if (sock && sock !== connectingSock && !sock.destroyed) socketsToClose.push(sock);
		if (socketsToClose.length === 0) return;
		await Promise.all(
			socketsToClose.map(
				(s) =>
					new Promise<void>((resolve) => {
						s.once("close", () => resolve());
						if (s === sock) s.end();
						s.destroy();
					}),
			),
		);
	}

	private async request<T>(
		method: string,
		params: Record<string, unknown> | undefined,
		timeoutMs: number,
		signal?: AbortSignal,
		onStreamEvent?: (event: unknown) => void,
	): Promise<T> {
		const throwIfAborted = () => {
			if (signal?.aborted) {
				const reason = typeof signal.reason === "string" ? signal.reason : "aborted";
				throw new ExecdClientError("ABORTED", `Execd request "${method}" aborted: ${reason}`);
			}
		};
		throwIfAborted();
		await this.connect();
		throwIfAborted();
		const sock = this.socket;
		if (!sock || sock.destroyed) {
			throw new ExecdClientError("CLOSED", "ExecdClient socket is not connected", { dispatched: false });
		}

		const id = `x${this.nextId++}`;
		const payload: Record<string, unknown> = {
			id,
			method,
			...(this.authToken !== undefined ? { token: this.authToken } : {}),
			...(params !== undefined ? { params } : {}),
		};
		const payloadJson = JSON.stringify(payload);
		const payloadBytes = Buffer.byteLength(payloadJson, "utf8");
		if (payloadBytes > this.maxFrameBytes) {
			throw new ExecdClientError(
				"FRAME_TOO_LARGE",
				`Execd RPC "${method}" request frame (${payloadBytes} bytes) exceeds maximum allowed size (${this.maxFrameBytes} bytes)`,
				{ dispatched: false, frameBytes: payloadBytes, maxFrameBytes: this.maxFrameBytes },
			);
		}
		const frame = `${payloadJson}\n`;

		return new Promise<T>((resolve, reject) => {
			const entry: PendingRequest = {
				socket: sock,
				resolve: resolve as (v: unknown) => void,
				reject,
				...(onStreamEvent ? { onStreamEvent } : {}),
			};

			if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
				entry.timer = setTimeout(() => {
					if (!this.pending.has(id)) return;
					const timeoutError = new ExecdClientError(
						"TIMEOUT",
						`Execd RPC "${method}" timed out after ${timeoutMs}ms`,
					);
					this.pending.delete(id);
					entry.timer = undefined;
					entry.cleanupAbort?.();
					reject(timeoutError);
					// A timed-out RPC has an unknown server-side outcome. Reset the
					// session so a late response cannot corrupt a later request.
					this.resetSocket(
						sock,
						new ExecdClientError("CLOSED", "Execd socket reset after RPC timeout"),
					);
				}, timeoutMs);
			}

			if (signal) {
				const onAbort = () => {
					if (this.pending.delete(id)) {
						if (entry.timer) clearTimeout(entry.timer);
						const reason = typeof signal.reason === "string" ? signal.reason : "aborted";
						reject(new ExecdClientError("ABORTED", `Execd RPC "${method}" aborted: ${reason}`));
					}
				};
				signal.addEventListener("abort", onAbort, { once: true });
				entry.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
			}

			this.pending.set(id, entry);

			sock.write(frame, (err) => {
				if (err) {
					const reason = `Execd socket write failed: ${err.message}`;
					if (this.socket === sock) this.socket = null;
					const existing = this.pending.get(id);
					if (existing && existing.socket === sock) {
						this.pending.delete(id);
						if (existing.timer) clearTimeout(existing.timer);
						existing.cleanupAbort?.();
						existing.reject(new ExecdClientError("CLOSED", reason));
					}
					this.failPendingForSocket(sock, reason);
					if (!sock.destroyed) sock.destroy();
				}
			});
		});
	}

	private attach(sock: net.Socket): void {
		const prev = this.socket;
		if (prev && prev !== sock) {
			this.socket = null;
			this.failPendingForSocket(prev, "Execd socket replaced");
			if (!prev.destroyed) prev.destroy();
		}
		this.socket = sock;

		sock.on("data", createNdjsonChunkHandler({
			onLine: (line) => this.handleLine(sock, line),
			isStopped: () => this.socket !== sock,
			// Responses can contain both stdout and stderr plus JSON escaping.
			limit: {
				maxFrameBytes: this.responseMaxFrameBytes,
				onOversized: () => {
					this.resetSocket(
						sock,
						new ExecdClientError(
							"FRAME_TOO_LARGE",
							`Execd response frame exceeded maximum allowed size (${this.responseMaxFrameBytes} bytes)`,
						),
					);
				},
			},
		}));

		sock.on("error", (err) => {
			if (this.socket !== sock) return;
			this.socket = null;
			this.failPendingForSocket(sock, `Execd socket error: ${err.message}`);
			if (!sock.destroyed) sock.destroy();
		});

		sock.on("close", () => {
			if (this.socket !== sock) return;
			this.socket = null;
			this.failPendingForSocket(sock, "Execd socket closed");
		});
	}

	private failPendingForSocket(sock: net.Socket, reason: string, error?: Error): void {
		for (const [id, entry] of this.pending) {
			if (entry.socket !== sock) continue;
			this.pending.delete(id);
			if (entry.timer) clearTimeout(entry.timer);
			entry.cleanupAbort?.();
			entry.reject(error ?? new ExecdClientError("CLOSED", reason));
		}
	}

	private failAllPending(reason: string): void {
		for (const [id, entry] of this.pending) {
			this.pending.delete(id);
			if (entry.timer) clearTimeout(entry.timer);
			entry.cleanupAbort?.();
			entry.reject(new ExecdClientError("CLOSED", reason));
		}
	}

	private resetSocket(sock: net.Socket, error: Error): void {
		if (this.socket === sock) this.socket = null;
		this.failPendingForSocket(sock, error.message, error);
		if (!sock.destroyed) sock.destroy();
	}

	private handleLine(sock: net.Socket, line: string): void {
		let resp: ExecdResponse;
		try {
			resp = JSON.parse(line) as ExecdResponse;
		} catch {
			this.resetSocket(sock, new ExecdClientError("INVALID_JSON", "Execd response contained malformed JSON"));
			return;
		}
		if (!resp || typeof resp !== "object" || Array.isArray(resp) || typeof resp.id !== "string" || typeof resp.ok !== "boolean") {
			this.resetSocket(sock, new ExecdClientError("INVALID_FRAME", "Execd response frame is invalid"));
			return;
		}
		const waiter = this.pending.get(resp.id);
		if (!waiter) return;
		if (resp.stream === true && resp.ok) {
			waiter.onStreamEvent?.(resp.event);
			return;
		}
		this.pending.delete(resp.id);
		if (waiter.timer) clearTimeout(waiter.timer);
		waiter.cleanupAbort?.();

		if (resp.ok) {
			waiter.resolve(resp.result);
		} else {
			waiter.reject(
				new ExecdClientError(
					resp.error?.code ?? "EXECD_ERROR",
					resp.error?.message ?? "Execd RPC failed",
					resp.error?.data,
				),
			);
		}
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
