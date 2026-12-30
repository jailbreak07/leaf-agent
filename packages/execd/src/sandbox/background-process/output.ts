// Bounded process output buffering and timeout validation for sandbox execution.

import type { SandboxBackend, SandboxExecResult, SandboxMode } from "../driver.ts";
import {
	BINARY_HEADER_BYTES,
	BINARY_SNIFF_BYTES,
	detectBinaryMime,
	estimateJsonEscapedBytes,
	inspectBinarySample,
	trimIncompleteUtf8Head,
	trimIncompleteUtf8Tail,
} from "../binary-sniff.ts";

export const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
// Keep each inline stream safely under ExecdDaemon's 16 MiB MAX_FRAME_BYTES
// even after JSON escaping (\u00XX / \n / \"). Overflowing transitions into
// the bounded head+tail rolling buffer (~256 KiB raw, <= 1.5 MiB worst-case JSON).
const DEFAULT_MAX_STREAM_JSON_BYTES = 15 * 1024 * 1024;
const DEFAULT_BG_HEAD_BYTES = 64 * 1024;
const DEFAULT_BG_TAIL_BYTES = 192 * 1024;
export const DEFAULT_BG_MAX_STREAM_BYTES = DEFAULT_BG_HEAD_BYTES + DEFAULT_BG_TAIL_BYTES;
export const KILL_GRACE_MS = 1_000;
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

export function clampSafeGraceMs(graceMs: number): number {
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

export type OutputTail = Omit<SandboxLiveOutputSnapshot, "stdout" | "stderr">;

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

export class ProcessOutput {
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

