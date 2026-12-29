// ToolExecutor adapter matching @leaf/runner's ToolExecutorBridge / runTurnLoop,
// backed by ExecdClient over Unix domain socket.

import crypto from "node:crypto";
import { writeTraceBlobAtomic } from "../../kernel/src/store/cas.ts";
import { capToolOutput, DEFAULT_MAX_INLINE_TOOL_BYTES, redactSecrets } from "../../platform/src/index.ts";
import { ExecdClient, ExecdClientError, type ExecdExecuteContext } from "./client.ts";
import type { ExecdInboxPost, ExecdToolResult, ExecdWaitRegister } from "./daemon.ts";
import type { SandboxPolicy } from "./sandbox/driver.ts";

const DAY_MS = 86_400_000;
const DEFAULT_TRACE_RETENTION_DAYS = 14;

const INTERRUPTED_UNKNOWN_NOTICE =
	"Interrupted while running: what this call already did is unknown. Check state before retrying.";
const TRANSPORT_UNKNOWN_NOTICE =
	"Execution outcome unknown (runner/executor interrupted before result arrived). Check state before retrying.";

export type ExecdToolOutcomeKind = "ok" | "error" | "unknown" | "not_run";

export interface ExecdToolCallSpec {
	callId: string;
	tool: string;
	args: Record<string, unknown>;
}

export interface ExecdStartedCall {
	name: string;
	callId: string;
	tool: string;
	args: Record<string, unknown>;
	startedAt: number;
	interrupted?: boolean;
	interruptReason?: string;
}

export interface ExecdToolResultMeta {
	assistantId: string;
	callId: string;
	tool: string;
	outcome: ExecdToolOutcomeKind;
	interrupted?: boolean;
	interruptReason?: string;
	exitCode?: number;
	backgrounded?: boolean;
	taskId?: string;
	truncated?: boolean;
	originalBytes?: number;
	execdDisconnected?: boolean;
	notDispatched?: boolean;
}

export interface ExecdToolResultRecord {
	id: string;
	assistantId: string;
	callId: string;
	tool: string;
	text: string;
	isError: boolean;
	meta: ExecdToolResultMeta;
}

export interface ExecdToolBatchState {
	assistantId: string;
	started: Map<string, ExecdStartedCall>;
	results: Map<string, ExecdToolResultRecord>;
	interruptController: AbortController;
}

export interface ExecdBoundaryTraceInput {
	id: string;
	sha256: string;
	bytes: number;
	compressedBytes: number;
	codec: "zstd";
	expiresAt: number | null;
	pinned: boolean;
}

export interface ExecdExecutedToolOutcome {
	record: ExecdToolResultRecord;
	trace?: ExecdBoundaryTraceInput;
	outboundInbox: ExecdInboxPost[];
	waits?: ExecdWaitRegister[];
	next?: string;
	endTurn: boolean;
}

export interface ExecdToolExecutor {
	readonly tracesDir: string;
	readonly maxInlineBytes: number;
	readonly traceRetentionDays: number;
	readonly traceExpiresAt?: number | null;
	readonly alwaysSpillToCas: boolean;
	readonly client: ExecdClient;
	allocateToolId(): string;
	executeCall(
		batch: ExecdToolBatchState,
		spec: ExecdToolCallSpec,
		signal?: AbortSignal,
	): Promise<ExecdExecutedToolOutcome>;
	close(): Promise<void>;
}

export interface CreateExecdToolExecutorOptions {
	/** Optional pre-created ExecdClient (caller owns lifecycle if provided). */
	client?: ExecdClient;
	/** Socket path when creating an internal ExecdClient. */
	socketPath?: string;
	/** Auth token when creating an internal ExecdClient. */
	authToken?: string;
	/** Path to workspace `traces/` CAS directory. */
	tracesDir: string;
	/** Root directory of the isolated worktree. */
	worktreeRoot: string;
	/** Working directory inside worktreeRoot (defaults to worktreeRoot). */
	workDir?: string;
	/** A host may bind an Owner-selected project after acquiring the turn. */
	leaseWorktreeRoot?: () => string | undefined;
	/** Allowed writeScope paths inside worktreeRoot (defaults to ["."]). */
	writeScope?: readonly string[];
	/** Actor ID executing these tools. */
	actorId: string;
	/** Actor kind (`root` | `project` | `worker`); forwarded to execd for proxy allowlisting. */
	actorKind?: string | null;
	/** Parent actor ID (target when post uses to: "parent"). */
	parentId?: string | null;
	/** Optional project ID associated with the executing actor. */
	projectId?: string | null;
	/** Non-secret runtime env vars forwarded to execd. */
	runtimeEnv?: Record<string, string>;
	/** Optional per-call runtimeEnv preparation hook (e.g. runner-owned WorkerCapabilityProxy for bash). */
	prepareCallRuntimeEnv?: (
		spec: ExecdToolCallSpec,
		baseRuntimeEnv: Record<string, string> | undefined,
	) => Promise<{
		runtimeEnv?: Record<string, string>;
		bgNotifyToken?: string | null;
		cleanup?: (result?: ExecdToolResult) => Promise<void>;
	} | void>;
	/** Default timeout per tool call in ms (default: 30_000). */
	defaultTimeoutMs?: number;
	/** Optional extra SandboxPolicy fields. */
	sandboxPolicy?: Partial<Omit<SandboxPolicy, "worktreeRoot" | "writeScope">>;
	/** Threshold in UTF-8 bytes above which tool output is truncated inline and spilled to traces/ CAS. */
	maxInlineBytes?: number;
	/** Retention window in days for spilled toolN traces (default: 14). */
	traceRetentionDays?: number;
	/** Optional explicit expiration timestamp override (ms since epoch, or null for no expiry). */
	traceExpiresAt?: number | null;
	/** Spill every tool output to traces/ CAS regardless of size (default: false). */
	alwaysSpillToCas?: boolean;
	/** Starting numeric sequence for allocated `tool<N>` IDs. */
	initialToolSeq?: number;
	/** Optional clock override for deterministic tests. */
	now?: () => number;
	/** Optional env override when constructing internal ExecdClient. */
	env?: NodeJS.ProcessEnv;
}

function finishCall(
	batch: ExecdToolBatchState,
	callId: string,
	input: {
		text: string;
		isError: boolean;
		exitCode?: number;
		backgrounded?: boolean;
		taskId?: string;
		unknown?: boolean;
		interrupted?: boolean;
		interruptReason?: string;
		maxBytes?: number;
	},
): ExecdToolResultRecord {
	const started = batch.started.get(callId);
	if (!started) {
		throw new Error(`Cannot finish tool call ${callId}: not started in batch ${batch.assistantId}`);
	}

	const wasInterrupted = input.interrupted === true || started.interrupted === true;
	const isUnknown = wasInterrupted || input.unknown === true;
	const isError = isUnknown ? true : input.isError;
	const outcome: ExecdToolOutcomeKind = isUnknown ? "unknown" : isError ? "error" : "ok";

	const rawText = wasInterrupted
		? input.text.length > 0
			? `${input.text}\n${INTERRUPTED_UNKNOWN_NOTICE}`
			: INTERRUPTED_UNKNOWN_NOTICE
		: input.unknown
			? input.text.length > 0
				? `${input.text}\n${TRANSPORT_UNKNOWN_NOTICE}`
				: TRANSPORT_UNKNOWN_NOTICE
			: input.text;

	const capped = capToolOutput(rawText, started.name, input.maxBytes);
	const meta: ExecdToolResultMeta = {
		assistantId: batch.assistantId,
		callId,
		tool: started.tool,
		outcome,
		...(wasInterrupted
			? {
					interrupted: true,
					interruptReason: input.interruptReason ?? started.interruptReason ?? "interrupted",
				}
			: {}),
		...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
		...(input.backgrounded ? { backgrounded: true } : {}),
		...(input.taskId ? { taskId: input.taskId } : {}),
		...(capped.truncated ? { truncated: true, originalBytes: capped.originalBytes } : {}),
	};

	const record: ExecdToolResultRecord = {
		id: started.name,
		assistantId: batch.assistantId,
		callId,
		tool: started.tool,
		text: capped.text,
		isError,
		meta,
	};
	batch.results.set(callId, record);
	return record;
}

let globalExecdToolCounter = 0;

/**
 * Creates a remote ToolExecutor backed by `leaf-execd` over Unix domain socket,
 * matching the `executeCall(batch, spec, signal)` contract expected by `@leaf/runner`'s `runTurnLoop`.
 */
export function createExecdToolExecutor(
	opts: CreateExecdToolExecutorOptions,
): ExecdToolExecutor {
	const ownsClient = !opts.client;
	const client =
		opts.client ??
		new ExecdClient({
			socketPath: opts.socketPath,
			authToken: opts.authToken,
			defaultTimeoutMs: opts.defaultTimeoutMs,
			env: opts.env,
		});

	const tracesDir = opts.tracesDir;
	const maxInlineBytes = Math.max(64, opts.maxInlineBytes ?? DEFAULT_MAX_INLINE_TOOL_BYTES);
	const traceRetentionDays = opts.traceRetentionDays ?? DEFAULT_TRACE_RETENTION_DAYS;
	const traceExpiresAt = opts.traceExpiresAt;
	const alwaysSpillToCas = opts.alwaysSpillToCas ?? false;
	const explicitSeqMode = opts.initialToolSeq !== undefined;
	const instancePrefix = String(crypto.randomInt(100_000_000, 999_999_999));
	let nextToolSeq = Math.max(1, opts.initialToolSeq ?? 1);
	const now = opts.now ?? Date.now;

	const executeContext: ExecdExecuteContext = {
		workDir: opts.workDir ?? opts.worktreeRoot,
		worktreeRoot: opts.worktreeRoot,
		writeScope: opts.writeScope ?? ["."],
		actorId: opts.actorId,
		actorKind: opts.actorKind,
		parentId: opts.parentId,
		projectId: opts.projectId,
		runtimeEnv: opts.runtimeEnv,
		timeoutMs: opts.defaultTimeoutMs,
		sandboxPolicy: opts.sandboxPolicy,
	};

	function allocateToolId(): string {
		if (explicitSeqMode) {
			const id = `tool${nextToolSeq}`;
			nextToolSeq += 1;
			return id;
		}
		globalExecdToolCounter += 1;
		const seqPart = String(globalExecdToolCounter).padStart(4, "0");
		return `tool${instancePrefix}${seqPart}`;
	}

	async function executeCall(
		batch: ExecdToolBatchState,
		spec: ExecdToolCallSpec,
		signal?: AbortSignal,
	): Promise<ExecdExecutedToolOutcome> {
		const toolId = allocateToolId();
		batch.started.set(spec.callId, {
			name: toolId,
			callId: spec.callId,
			tool: spec.tool,
			args: spec.args,
			startedAt: now(),
		});

		if (signal?.aborted) {
			const reason = typeof signal.reason === "string" ? signal.reason : "interrupted";
			for (const [cid, started] of batch.started) {
				if (!batch.results.has(cid)) {
					started.interrupted = true;
					started.interruptReason = reason;
				}
			}
			if (!batch.interruptController.signal.aborted) {
				batch.interruptController.abort(reason);
			}
			const record = finishCall(batch, spec.callId, {
				text: "",
				isError: true,
				interrupted: true,
				interruptReason: reason,
			});
			return { record, outboundInbox: [], endTurn: false };
		}

		let rawResult: ExecdToolResult | undefined;
		let cleanupCallEnv: ((result?: ExecdToolResult) => Promise<void>) | undefined;
		try {
			const root = opts.leaseWorktreeRoot?.();
			let callContext = root ? { ...executeContext, workDir: root, worktreeRoot: root } : executeContext;
			if (opts.prepareCallRuntimeEnv) {
				const prepared = await opts.prepareCallRuntimeEnv(spec, executeContext.runtimeEnv);
				if (prepared) {
					cleanupCallEnv = prepared.cleanup;
					if (prepared.runtimeEnv !== undefined || prepared.bgNotifyToken !== undefined) {
						callContext = {
							...callContext,
							...(prepared.runtimeEnv !== undefined ? { runtimeEnv: prepared.runtimeEnv } : {}),
							...(prepared.bgNotifyToken !== undefined ? { bgNotifyToken: prepared.bgNotifyToken } : {}),
						};
					}
				}
			}
			rawResult = await client.execute(
				{ callId: spec.callId, tool: spec.tool, args: spec.args },
				callContext,
				signal,
			);
		} catch (err) {
			const isAborted = err instanceof ExecdClientError && err.code === "ABORTED";
			const isDeterministicPreExecRejection =
				err instanceof ExecdClientError &&
				(err.code === "SANDBOX_UNAVAILABLE" ||
					err.code === "ADMISSION_TIMEOUT" ||
					err.code === "ADMISSION_ABORTED" ||
					err.code === "ADMISSION_REJECTED" ||
					err.code === "WORKTREE_REJECTED" ||
					err.code === "INVALID_PARAMS" ||
					err.code === "FRAME_TOO_LARGE");
			const errMsg = err instanceof Error ? err.message : String(err);
			const isDisconnected =
				!isAborted &&
				!isDeterministicPreExecRejection &&
				((err instanceof ExecdClientError &&
					(err.code === "CLOSED" || err.code === "CONNECTION_FAILED")) ||
					/\b(socket\s+closed|enoent|econnrefused|econnreset|epipe|execd_disconnected)\b/i.test(
						errMsg,
					));
			const isNotDispatched =
				isDisconnected &&
				err instanceof ExecdClientError &&
				(err.code === "CONNECTION_FAILED" ||
					(err.data !== null &&
						typeof err.data === "object" &&
						(err.data as { dispatched?: unknown }).dispatched === false));
			const record = finishCall(batch, spec.callId, {
				text: redactSecrets(errMsg),
				isError: true,
				unknown: !isDeterministicPreExecRejection && !isNotDispatched,
				...(isAborted ? { interrupted: true, interruptReason: "aborted" } : {}),
			});
			if (isDisconnected) record.meta.execdDisconnected = true;
			if (isNotDispatched) record.meta.notDispatched = true;
			return { record, outboundInbox: [], endTurn: false };
		} finally {
			if (cleanupCallEnv) {
				await cleanupCallEnv(rawResult).catch(() => {});
			}
		}

		const sanitizedText = redactSecrets(rawResult.text);
		const rawBytes = Buffer.byteLength(sanitizedText, "utf8");
		const shouldSpill = alwaysSpillToCas || rawBytes > maxInlineBytes;

		let trace: ExecdBoundaryTraceInput | undefined;
		if (shouldSpill) {
			try {
				const written = writeTraceBlobAtomic(tracesDir, sanitizedText);
				const nowMs = now();
				const expiresAt =
					traceExpiresAt !== undefined
						? traceExpiresAt
						: traceRetentionDays > 0
							? nowMs + traceRetentionDays * DAY_MS
							: null;
				trace = {
					id: toolId,
					sha256: written.sha256,
					bytes: written.bytes,
					compressedBytes: written.compressedBytes,
					codec: written.codec,
					expiresAt,
					pinned: false,
				};
			} catch (err) {
				try {
					process.stderr.write(
						`${JSON.stringify({
							event: "execd.tool_executor.trace_spill_failed",
							ts: now(),
							toolId,
							callId: spec.callId,
							tool: spec.tool,
							rawBytes,
							error: redactSecrets(err instanceof Error ? err.message : String(err)),
						})}\n`,
					);
				} catch {
					// Never crash tool completion on stderr write error
				}
			}
		}

		const record = finishCall(batch, spec.callId, {
			text: sanitizedText,
			isError: rawResult.isError,
			exitCode: rawResult.exitCode,
			backgrounded: rawResult.backgrounded,
			taskId: rawResult.taskId,
			interrupted: rawResult.interrupted,
			interruptReason: rawResult.interruptReason,
			maxBytes: shouldSpill ? maxInlineBytes : undefined,
		});

		return {
			record,
			trace,
			outboundInbox: rawResult.outboundInbox ?? [],
			...(rawResult.waits && rawResult.waits.length > 0 ? { waits: rawResult.waits } : {}),
			...(rawResult.next !== undefined ? { next: rawResult.next } : {}),
			endTurn: rawResult.endTurn === true,
		};
	}

	return {
		tracesDir,
		maxInlineBytes,
		traceRetentionDays,
		traceExpiresAt,
		alwaysSpillToCas,
		client,
		allocateToolId,
		executeCall,
		async close(): Promise<void> {
			if (ownsClient) {
				await client.close();
			}
		},
	};
}
