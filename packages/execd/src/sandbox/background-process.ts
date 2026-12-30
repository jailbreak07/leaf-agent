// Bounded output ring buffer + background-promotable child process spawning helper
// for LightweightSandboxDriver and StrictSandboxDriver (`bwrap` / `seatbelt`).

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import {
	applyHeadlessPagerEnvInPlace, isSubpath, LEAF_ENVELOPE_ID_ENV, reapExitedProcessGroup, reapProcessTree, validateExistingWritableMountDirSync,
} from "../../../platform/src/index.ts";
import { assertWithinWorktreeRoot } from "../worktree/driver.ts";
import { assertWorkDirWithinWriteScope, hasWritableScope } from "../worktree/scope.ts";
import type { SandboxBackend, SandboxExecRequest, SandboxExecResult, SandboxMode } from "./driver.ts";
import { prepareWorktreePorts } from "./port-lease.ts";
import { buildProxyEnv, ensureAccessibleChildTmpEnv, sanitizeSandboxChildEnv } from "./env-sanitize.ts";
import {
	BINARY_HEADER_BYTES,
	BINARY_SNIFF_BYTES,
	detectBinaryMime,
	estimateJsonEscapedBytes,
	inspectBinarySample,
	trimIncompleteUtf8Head,
	trimIncompleteUtf8Tail,
} from "./binary-sniff.ts";

const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
// Keep each inline stream safely under ExecdDaemon's 16 MiB MAX_FRAME_BYTES
// even after JSON escaping (\u00XX / \n / \"). Overflowing transitions into
// the bounded head+tail rolling buffer (~256 KiB raw, <= 1.5 MiB worst-case JSON).
const DEFAULT_MAX_STREAM_JSON_BYTES = 15 * 1024 * 1024;
const DEFAULT_BG_HEAD_BYTES = 64 * 1024;
const DEFAULT_BG_TAIL_BYTES = 192 * 1024;
export const DEFAULT_BG_MAX_STREAM_BYTES = DEFAULT_BG_HEAD_BYTES + DEFAULT_BG_TAIL_BYTES;
const KILL_GRACE_MS = 1_000;
/** Maximum Node.js `setTimeout` 32-bit signed integer delay (`2^31 - 1` ms, ~24.85 days). */
export const MAX_SAFE_TIMEOUT_MS = 2_147_483_647;

export { trimIncompleteUtf8Head, trimIncompleteUtf8Tail };

function formatTimeoutInput(raw: unknown): string {
	if (typeof raw === "string") return JSON.stringify(raw);
	if (
		typeof raw === "number" ||
		typeof raw === "boolean" ||
		typeof raw === "bigint" ||
		raw === null ||
		raw === undefined
	) {
		return String(raw);
	}
	if (typeof raw === "symbol") return raw.toString();
	return typeof raw;
}

/**
 * Validates an explicit millisecond timeout/wait duration as a finite positive integer
 * within Node.js's 32-bit signed timer range `[1, maxMs]`, preventing silent `setTimeout`
 * overflow back to `1ms` (`TimeoutOverflowWarning`).
 */
export function parseBoundedTimeoutMs(
	raw: unknown,
	fieldName = "timeoutMs",
	maxMs: number = MAX_SAFE_TIMEOUT_MS,
): number {
	const safeMax =
		typeof maxMs === "number" && Number.isInteger(maxMs) && maxMs >= 1 && maxMs <= MAX_SAFE_TIMEOUT_MS
			? maxMs
			: MAX_SAFE_TIMEOUT_MS;
	if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw)) {
		throw new RangeError(
			`invalid "${fieldName}": expected a finite integer in [1, ${safeMax}] ms, got ${formatTimeoutInput(raw)}`,
		);
	}
	if (raw < 1 || raw > safeMax) {
		throw new RangeError(
			`invalid "${fieldName}": expected an integer in [1, ${safeMax}] ms, got ${raw}`,
		);
	}
	return raw;
}

function clampSafeGraceMs(graceMs: number): number {
	if (typeof graceMs !== "number" || !Number.isFinite(graceMs)) {
		return KILL_GRACE_MS;
	}
	return Math.min(MAX_SAFE_TIMEOUT_MS, Math.max(50, Math.floor(graceMs)));
}

export interface SandboxLiveOutputSnapshot {
	stdout: string;
	stderr: string;
	stdoutTail: string;
	stderrTail: string;
	stdoutBytes: number;
	stderrBytes: number;
	truncated: boolean;
}

type OutputTail = Omit<SandboxLiveOutputSnapshot, "stdout" | "stderr">;

export interface SandboxLiveProcessHandle {
	readonly pid: number | undefined;
	readonly startedAt: number;
	readonly detached: boolean;
	readonly sandboxed: boolean;
	readonly mode: SandboxMode;
	readonly backend: SandboxBackend;
	readonly allocatedPort?: number;
	/** Switches output buffering to a bounded head+tail ring buffer and detaches foreground wait AbortSignal. */
	promoteToBackground(maxStreamBytes?: number): { stdout: string; stderr: string };
	/** Reads bounded stdout/stderr snapshots and rolling tails without unbounded memory allocation. */
	readOutput(maxTailBytes?: number): SandboxLiveOutputSnapshot;
	/** Lists and alerts need only the last bytes, never the full output strings. */
	readOutputTail(maxTailBytes: number): OutputTail;
	/** Terminates the process tree (`reapProcessTree`: SIGTERM -> graceMs -> SIGKILL). Idempotent. */
	kill(graceMs?: number): void;
	/** Resolves once the child process closes (pipes drained & orphan process group swept). */
	readonly exitPromise: Promise<SandboxExecResult>;
}

export type SandboxBackgroundWaitOutcome =
	| { readonly kind: "exited"; readonly result: SandboxExecResult }
	| { readonly kind: "wait_timeout"; readonly handle: SandboxLiveProcessHandle };

// Work backwards so reading a small tail never copies the retained prefix.
// Decode once across chunk boundaries, including a split multibyte character.
function suffixBytes(chunks: Buffer[], size: number): Buffer {
	const last = chunks.at(-1);
	if (!last || !size) return Buffer.alloc(0);
	if (last.length >= size) return last.subarray(last.length - size);
	const buf = Buffer.allocUnsafe(size);
	for (let i = chunks.length - 1, end = size; end > 0; i--) {
		const chunk = chunks[i]!;
		const take = Math.min(end, chunk.length);
		end -= take;
		chunk.copy(buf, end, chunk.length - take);
	}
	return buf;
}

/**
 * Bounded head + rolling-tail memory buffer (`<= maxBytes`, default 256 KiB: 64 KiB head + 192 KiB tail)
 * so long-running background commands never grow daemon memory unboundedly or corrupt split UTF-8 codepoints.
 */
export class BoundedOutputBuffer {
	readonly headMaxBytes: number;
	readonly tailMaxBytes: number;
	private readonly headChunks: Buffer[] = [];
	private tailChunks: Buffer[] = [];
	private headBytes = 0;
	private tailBytes = 0;
	private totalBytesSeen = 0;
	private droppedBytes = 0;
	private snapshot?: string;

	constructor(maxBytes: number = DEFAULT_BG_MAX_STREAM_BYTES) {
		const effectiveMax = Math.max(64, Math.floor(maxBytes));
		this.headMaxBytes = Math.min(DEFAULT_BG_HEAD_BYTES, Math.floor(effectiveMax / 4));
		this.tailMaxBytes = Math.max(32, effectiveMax - this.headMaxBytes);
	}

	get totalBytes(): number {
		return this.totalBytesSeen;
	}

	get truncated(): boolean {
		return this.droppedBytes > 0;
	}

	append(chunk: Buffer): void {
		if (chunk.byteLength === 0) return;
		this.snapshot = undefined;
		this.totalBytesSeen += chunk.byteLength;
		let rest = chunk;
		if (this.droppedBytes === 0 && this.headBytes < this.headMaxBytes) {
			const take = Math.min(rest.byteLength, this.headMaxBytes - this.headBytes);
			this.headChunks.push(Buffer.from(rest.subarray(0, take)));
			this.headBytes += take;
			if (take === rest.byteLength) return;
			rest = rest.subarray(take);
		}
		if (rest.byteLength >= this.tailMaxBytes) {
			this.droppedBytes += this.tailBytes + (rest.byteLength - this.tailMaxBytes);
			this.tailChunks = [Buffer.from(rest.subarray(rest.byteLength - this.tailMaxBytes))];
			this.tailBytes = this.tailMaxBytes;
			return;
		}
		this.tailChunks.push(Buffer.from(rest));
		this.tailBytes += rest.byteLength;
		while (this.tailBytes > this.tailMaxBytes && this.tailChunks.length > 0) {
			const excess = this.tailBytes - this.tailMaxBytes;
			const first = this.tailChunks[0]!;
			if (first.byteLength <= excess) {
				this.tailChunks.shift();
				this.tailBytes -= first.byteLength;
				this.droppedBytes += first.byteLength;
			} else {
				this.tailChunks[0] = Buffer.from(first.subarray(excess));
				this.tailBytes -= excess;
				this.droppedBytes += excess;
			}
		}
	}

	// The default foreground overflow buffer retains the largest possible head.
	// When resizing, keep any missing bytes between the head and the rolling tail.
	resize(maxBytes: number): BoundedOutputBuffer {
		const next = new BoundedOutputBuffer(maxBytes);
		if (next.headMaxBytes === this.headMaxBytes && next.tailMaxBytes === this.tailMaxBytes) return this;
		for (const chunk of this.headChunks) next.append(chunk);
		if (this.droppedBytes) {
			next.droppedBytes += this.droppedBytes + next.tailBytes;
			next.totalBytesSeen += this.droppedBytes;
			next.tailChunks = [];
			next.tailBytes = 0;
		}
		for (const chunk of this.tailChunks) next.append(chunk);
		return next;
	}

	readSnapshot(): string {
		return this.snapshot ??= this.decodeSnapshot();
	}

	private decodeSnapshot(): string {
		if (this.headBytes === 0 && this.tailBytes === 0) return "";
		if (this.droppedBytes === 0) {
			const combined = Buffer.concat([...this.headChunks, ...this.tailChunks]);
			return trimIncompleteUtf8Tail(combined).toString("utf8");
		}
		const headStr =
			this.headBytes > 0
				? trimIncompleteUtf8Tail(Buffer.concat(this.headChunks)).toString("utf8")
				: "";
		const tailStr =
			this.tailBytes > 0
				? trimIncompleteUtf8Tail(trimIncompleteUtf8Head(Buffer.concat(this.tailChunks))).toString("utf8")
				: "";
		return `${headStr}\n...[omitted ${this.droppedBytes} bytes]...\n${tailStr}`;
	}

	readTail(maxTailBytes = 8_192): string {
		if (maxTailBytes <= 0 || !this.totalBytesSeen) return "";
		const tailOnly = this.droppedBytes > 0 || this.tailBytes >= maxTailBytes;
		const available = tailOnly ? this.tailBytes : this.headBytes + this.tailBytes;
		const chunks = tailOnly ? this.tailChunks : [...this.headChunks, ...this.tailChunks];
		const buf = suffixBytes(chunks, Math.min(available, Math.ceil(maxTailBytes)));
		const sliced = tailOnly || available > maxTailBytes;
		return trimIncompleteUtf8Tail(sliced ? trimIncompleteUtf8Head(buf) : buf).toString("utf8");
	}
}

class ProcessOutput {
	private readonly prefix: Buffer[] = [];
	private prefixBytes = 0;
	private prefixJsonBytes = 0;
	private totalRawBytes = 0;
	private readonly headerChunks: Buffer[] = [];
	private headerBytes = 0;
	private readonly sniffChunks: Buffer[] = [];
	private sniffBytes = 0;
	private sniffDone = false;
	private binaryReason: string | null = null;
	private rolling?: BoundedOutputBuffer;
	private promoted = false;
	private overflowed = false;
	private readonly limit: number;
	private readonly jsonLimit: number;

	constructor(limit: number) {
		this.limit = limit;
		this.jsonLimit = Math.min(DEFAULT_MAX_STREAM_JSON_BYTES, Math.max(limit * 6, DEFAULT_BG_MAX_STREAM_BYTES));
	}

	private overflowRollingBytes(): number {
		return Math.min(this.limit, DEFAULT_BG_MAX_STREAM_BYTES);
	}

	private enterBinaryMode(reason: string): void {
		if (this.binaryReason !== null) return;
		this.binaryReason = reason;
		this.prefix.length = 0;
		this.prefixBytes = 0;
		this.prefixJsonBytes = 0;
		this.rolling = undefined;
		this.sniffChunks.length = 0;
		this.sniffDone = true;
	}

	private formatBinarySummary(): string {
		const header = this.headerBytes > 0 ? Buffer.concat(this.headerChunks, this.headerBytes) : Buffer.alloc(0);
		const mime = detectBinaryMime(header);
		return `[Binary output suppressed: ${this.totalRawBytes} bytes (${mime}, ${this.binaryReason})]`;
	}

	append(chunk: Buffer): void {
		if (chunk.byteLength === 0) return;
		this.totalRawBytes += chunk.byteLength;

		if (this.headerBytes < BINARY_HEADER_BYTES) {
			const take = Math.min(chunk.byteLength, BINARY_HEADER_BYTES - this.headerBytes);
			this.headerChunks.push(Buffer.from(chunk.subarray(0, take)));
			this.headerBytes += take;
		}

		if (this.binaryReason !== null) return;

		// Fast native memchr scan for NUL bytes across the entire stream prevents late
		// binary floods from expanding 6x into \u0000 over the JSON RPC socket.
		if (chunk.includes(0x00)) {
			this.enterBinaryMode("contains NUL bytes");
			return;
		}

		if (!this.sniffDone) {
			const remaining = BINARY_SNIFF_BYTES - this.sniffBytes;
			if (remaining > 0) {
				const take = Math.min(chunk.byteLength, remaining);
				this.sniffChunks.push(Buffer.from(chunk.subarray(0, take)));
				this.sniffBytes += take;
				const sample = this.sniffChunks.length === 1 ? this.sniffChunks[0]! : Buffer.concat(this.sniffChunks, this.sniffBytes);
				const header = this.headerBytes > 0 ? Buffer.concat(this.headerChunks, this.headerBytes) : sample;
				const detected = inspectBinarySample(sample, header);
				if (detected) {
					this.enterBinaryMode(detected.reason);
					return;
				}
			}
			if (this.sniffBytes >= BINARY_SNIFF_BYTES) {
				this.sniffChunks.length = 0;
				this.sniffDone = true;
			}
		}

		if (this.rolling) {
			this.rolling.append(chunk);
			return;
		}

		const chunkJsonBytes = estimateJsonEscapedBytes(chunk);
		if (
			this.prefixBytes + chunk.byteLength > this.limit ||
			this.prefixJsonBytes + chunkJsonBytes > this.jsonLimit
		) {
			this.overflowed = true;
			this.rolling = this.copyPrefix(this.overflowRollingBytes());
			this.prefix.length = 0;
			this.prefixBytes = 0;
			this.prefixJsonBytes = 0;
			this.rolling.append(chunk);
			return;
		}

		this.prefix.push(Buffer.from(chunk));
		this.prefixBytes += chunk.byteLength;
		this.prefixJsonBytes += chunkJsonBytes;
	}

	private copyPrefix(maxBytes?: number): BoundedOutputBuffer {
		const buffer = new BoundedOutputBuffer(maxBytes);
		for (const chunk of this.prefix) buffer.append(chunk);
		return buffer;
	}

	promote(maxBytes: number): void {
		this.promoted = true;
		if (this.binaryReason !== null) return;
		this.rolling = this.rolling?.resize(maxBytes) ?? this.copyPrefix(maxBytes);
		this.prefix.length = 0;
		this.prefixBytes = 0;
		this.prefixJsonBytes = 0;
	}

	read(): string {
		if (this.binaryReason !== null) return this.formatBinarySummary();
		if (this.promoted || this.overflowed) return this.rolling!.readSnapshot();
		if (!this.prefix.length) return "";
		if (this.prefix.length > 1) {
			const combined = Buffer.concat(this.prefix, this.prefixBytes);
			this.prefix.length = 0;
			this.prefix.push(combined);
		}
		return trimIncompleteUtf8Tail(this.prefix[0]!).toString("utf8");
	}

	tail(bytes: number): string {
		if (bytes <= 0) return "";
		if (this.binaryReason !== null) {
			const summary = this.formatBinarySummary();
			if (Buffer.byteLength(summary, "utf8") <= bytes) return summary;
			return trimIncompleteUtf8Tail(Buffer.from(summary, "utf8").subarray(0, Math.floor(bytes))).toString("utf8");
		}
		if (this.rolling) return this.rolling.readTail(bytes);
		const buf = suffixBytes(this.prefix, Math.min(this.prefixBytes, Math.floor(bytes)));
		return trimIncompleteUtf8Tail(trimIncompleteUtf8Head(buf)).toString("utf8");
	}

	get totalBytes(): number {
		return this.totalRawBytes;
	}

	get truncated(): boolean {
		return this.binaryReason !== null || this.overflowed || !!this.rolling?.truncated;
	}
}

export async function prepareSandboxExecContext(
	baseEnv: NodeJS.ProcessEnv,
	req: SandboxExecRequest,
	opts?: { strict?: boolean },
): Promise<{ safeCwd: string; childEnv: NodeJS.ProcessEnv; allocatedPort?: number; releasePort?: () => void; externalProject?: boolean }> {
	// A read-only bind alone (uploads, skills, etc.) never authorizes a cwd.
	const externalProject = req.policy.readOnlyProjects?.includes(req.cwd) && req.policy.roBinds?.includes(req.cwd)
		&& !isSubpath(req.policy.worktreeRoot, req.cwd, { caseInsensitive: false });
	if (externalProject && validateExistingWritableMountDirSync(req.cwd) !== req.cwd) {
		throw new Error("Refusing redirected or invalid project cwd");
	}
	const safeCwd = externalProject ? req.cwd : !hasWritableScope(req.policy.writeScope)
		? assertWithinWorktreeRoot(req.policy.worktreeRoot, req.cwd)
		: assertWorkDirWithinWriteScope(req.policy.worktreeRoot, req.cwd, req.policy.writeScope);
	const proxyEnv = buildProxyEnv(req.policy.upstreamProxyUrl, req.policy.noProxy);
	const ports = externalProject ? undefined : await prepareWorktreePorts(
		req.policy.worktreeRoot, baseEnv, req.env?.PORT, req.allocatePort ?? req.policy.allocatePort,
	);
	try {
		const childEnv = ensureAccessibleChildTmpEnv(
			sanitizeSandboxChildEnv(
				baseEnv,
				{ ...(req.env ?? {}), ...proxyEnv, ...ports?.env },
				{
					allowDelegateAuthEnv: req.allowDelegateAuthEnv,
					delegateAuthEnv: req.delegateAuthEnv,
					strict: opts?.strict,
				},
			),
			{ actorId: req.env?.LEAF_ACTOR_ID ?? baseEnv.LEAF_ACTOR_ID, baseEnv },
		);
		applyHeadlessPagerEnvInPlace(childEnv);
		return { safeCwd, childEnv, allocatedPort: ports?.basePort, releasePort: ports?.release, externalProject };
	} catch (err) {
		ports?.release();
		throw err;
	}
}

export function spawnBackgroundableProcess(
	bin: string,
	args: readonly string[],
	opts: Pick<
		SandboxExecRequest,
		"cwd" | "stdin" | "timeoutMs" | "maxOutputBytes" | "signal" | "onSpawn" | "onStdout" | "onStderr"
	> & {
		env: NodeJS.ProcessEnv;
		sandboxed: boolean;
		mode: SandboxMode;
		backend: SandboxBackend;
		allocatedPort?: number;
		windowsVerbatimArguments?: boolean;
		wrapSpawnError?: (err: Error) => Error;
		onCloseCleanup?: () => void;
		registerForeground?: (pid: number) => () => void;
	},
): Promise<SandboxBackgroundWaitOutcome> {
	const startedAt = Date.now();
	let validatedTimeoutMs: number | undefined;
	if (opts.timeoutMs !== undefined) {
		try {
			validatedTimeoutMs = parseBoundedTimeoutMs(opts.timeoutMs, "timeoutMs");
		} catch (err) {
			opts.onCloseCleanup?.();
			return Promise.reject(err);
		}
	}
	const fgMaxBytes =
		opts.maxOutputBytes && opts.maxOutputBytes > 0 ? opts.maxOutputBytes : DEFAULT_MAX_OUTPUT_BYTES;
	const meta = {
		sandboxed: opts.sandboxed,
		mode: opts.mode,
		backend: opts.backend,
		...(opts.allocatedPort !== undefined ? { allocatedPort: opts.allocatedPort } : {}),
	};
	if (opts.signal?.aborted) {
		opts.onCloseCleanup?.();
		return Promise.resolve({
			kind: "exited",
			result: {
				exitCode: null,
				signal: "SIGTERM",
				stdout: "",
				stderr: "",
				timedOut: false,
				aborted: true,
				durationMs: 0,
				...meta,
			},
		});
	}

	const detached = process.platform !== "win32";
	const envelopeId = `leaf-env-${crypto.randomUUID()}`;
	const childEnv: NodeJS.ProcessEnv = { ...opts.env, [LEAF_ENVELOPE_ID_ENV]: envelopeId };
	return new Promise<SandboxBackgroundWaitOutcome>((resolveWait, rejectWait) => {
		let unregister: (() => void) | undefined;
		let closeCleanupRan = false;
		const runCloseCleanupOnce = () => {
			if (closeCleanupRan) return;
			closeCleanupRan = true;
			unregister?.();
			opts.onCloseCleanup?.();
		};
		let child;
		try {
			// Gate exec on fd 3 so a crash before registration only leaves a shell
			// reading EOF. exec preserves the verified PID, PGID and start time.
			const gated = Boolean(opts.registerForeground);
			const argv = gated
				? ["-c", 'read -r ready <&3 || exit 125; exec 3<&-; exec "$@"', "leaf", bin, ...args]
				: [...args];
			child = spawn(gated ? "/bin/sh" : bin, argv, {
				cwd: opts.cwd,
				env: childEnv,
				detached,
				stdio: [opts.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe", ...(gated ? ["pipe" as const] : [])],
				windowsHide: true,
				...(opts.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
			});
		} catch (err) {
			runCloseCleanupOnce();
			const wrapped = opts.wrapSpawnError ? opts.wrapSpawnError(err as Error) : (err as Error);
			rejectWait(wrapped);
			return;
		}
		const pid = child.pid;
		const stdout = new ProcessOutput(fgMaxBytes);
		const stderr = new ProcessOutput(fgMaxBytes);
		let promoted = false;
		let aborted = false;
		let orphanSwept = false;
		let closed = false;
		let waitSettled = false;
		let waitTimer: NodeJS.Timeout | undefined;
		let postExitPipeTimer: NodeJS.Timeout | undefined;
		let cancelReap: (() => void) | null = null;
		let sigkillDeadlineMs: number | null = null;

		const terminate = (graceMs = KILL_GRACE_MS) => {
			if (closed || orphanSwept) return;
			const effectiveGraceMs = clampSafeGraceMs(graceMs);
			const requestedDeadline = Date.now() + effectiveGraceMs;
			if (sigkillDeadlineMs !== null) {
				// Escalation already started: pin the initial SIGKILL deadline so repeated kill() calls
				// never push SIGKILL further out; only allow tightening to an earlier deadline.
				if (requestedDeadline >= sigkillDeadlineMs) return;
				sigkillDeadlineMs = requestedDeadline;
				if (cancelReap) cancelReap();
				cancelReap = reapProcessTree(pid, { graceMs: effectiveGraceMs, detached, envelopeId });
				return;
			}
			sigkillDeadlineMs = requestedDeadline;
			cancelReap = reapProcessTree(pid, { graceMs: effectiveGraceMs, detached, envelopeId });
		};

		const sweepOrphansOnce = () => {
			if (!orphanSwept && pid) {
				orphanSwept = true;
				// buildBwrapArgs always sets --unshare-pid and --die-with-parent.
				if (process.platform === "linux" && opts.sandboxed && opts.backend === "bwrap") {
					cancelReap?.();
				} else if (!cancelReap) {
					reapExitedProcessGroup(pid, { graceMs: 500, envelopeId });
				}
				// An explicit stop already tracks descendants that may lose their
				// parent link at exit. Let that sweep finish even if pipes close.
				cancelReap = null;
			}
			if (!closed && !postExitPipeTimer) {
				postExitPipeTimer = setTimeout(() => {
					if (!closed) {
						child.stdin?.destroy();
						child.stdout?.destroy();
						child.stderr?.destroy();
					}
				}, 750);
				postExitPipeTimer.unref();
			}
		};

		const onAbort = () => {
			if (promoted) return;
			aborted = true;
			terminate();
		};
		opts.signal?.addEventListener("abort", onAbort, { once: true });

		if (opts.stdin !== undefined && child.stdin) {
			child.stdin.on("error", () => {});
			child.stdin.end(opts.stdin);
		}

		child.stdout?.on("data", (chunk: Buffer) => {
			stdout.append(chunk);
			opts.onStdout?.(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr.append(chunk);
			opts.onStderr?.(chunk);
		});

		let resolveExit!: (res: SandboxExecResult) => void;
		const exitPromise = new Promise<SandboxExecResult>((res) => {
			resolveExit = res;
		});

		const readOutputTail = (maxTailBytes: number): OutputTail => ({
			stdoutTail: stdout.tail(maxTailBytes),
			stderrTail: stderr.tail(maxTailBytes),
			stdoutBytes: stdout.totalBytes,
			stderrBytes: stderr.totalBytes,
			truncated: stdout.truncated || stderr.truncated,
		});
		const handle: SandboxLiveProcessHandle = {
			pid,
			startedAt,
			detached,
			...meta,
			exitPromise,
			promoteToBackground(maxStreamBytes = DEFAULT_BG_MAX_STREAM_BYTES) {
				if (!promoted) {
					promoted = true;
					opts.signal?.removeEventListener("abort", onAbort);
					stdout.promote(maxStreamBytes);
					stderr.promote(maxStreamBytes);
				}
				return { stdout: stdout.read(), stderr: stderr.read() };
			},
			readOutputTail,
			readOutput(maxTailBytes = 8_192): SandboxLiveOutputSnapshot {
				return { stdout: stdout.read(), stderr: stderr.read(), ...readOutputTail(maxTailBytes) };
			},
			kill(graceMs = KILL_GRACE_MS) {
				terminate(graceMs);
			},
		};

		if (validatedTimeoutMs !== undefined) {
			waitTimer = setTimeout(() => {
				waitTimer = undefined;
				if (waitSettled || closed) return;
				if (opts.signal?.aborted) {
					aborted = true;
					terminate();
					return;
				}
				waitSettled = true;
				resolveWait({ kind: "wait_timeout", handle });
			}, validatedTimeoutMs);
			waitTimer.unref();
		}

		const cleanupTimers = () => {
			if (waitTimer) {
				clearTimeout(waitTimer);
				waitTimer = undefined;
			}
			if (postExitPipeTimer) {
				clearTimeout(postExitPipeTimer);
				postExitPipeTimer = undefined;
			}
			cancelReap?.();
			cancelReap = null;
			sigkillDeadlineMs = null;
			opts.signal?.removeEventListener("abort", onAbort);
			runCloseCleanupOnce();
		};

		child.once("exit", sweepOrphansOnce);
		child.on("error", (err) => {
			closed = true;
			cleanupTimers();
			const wrapped = opts.wrapSpawnError ? opts.wrapSpawnError(err) : err;
			const fallbackResult: SandboxExecResult = {
				exitCode: -1,
				signal: null,
				stdout: stdout.read(),
				stderr: stderr.read() || wrapped.message,
				timedOut: false,
				aborted,
				durationMs: Date.now() - startedAt,
				...meta,
			};
			resolveExit(fallbackResult);
			if (!waitSettled) {
				waitSettled = true;
				rejectWait(wrapped);
			}
		});
		child.on("close", (code, sig) => {
			closed = true;
			cleanupTimers();
			const finalResult: SandboxExecResult = {
				exitCode: code,
				signal: sig,
				stdout: stdout.read(),
				stderr: stderr.read(),
				timedOut: false,
				aborted,
				durationMs: Date.now() - startedAt,
				...meta,
			};
			resolveExit(finalResult);
			if (!waitSettled) {
				waitSettled = true;
				resolveWait({ kind: "exited", result: finalResult });
			}
		});

		// Install all lifecycle handlers first. A failed hook must never strand a child
		// without a handle. Keep the original hook error until close has run cleanup.
		if (pid !== undefined && (opts.onSpawn || opts.registerForeground)) {
			const failSpawn = (err: unknown) => {
				if (waitSettled) return; // Already exited or handed off to the caller.
				waitSettled = true;
				terminate();
				void exitPromise.then(() => rejectWait(err));
			};
			try {
				if (opts.registerForeground) {
					const gate = child.stdio[3] as import("node:stream").Writable;
					gate.on("error", failSpawn);
					unregister = opts.registerForeground(pid);
					gate.end("ready\n");
				}
				void Promise.resolve(opts.onSpawn?.(pid)).catch(failSpawn);
			} catch (err) {
				failSpawn(err);
			}
		}
	});
}
