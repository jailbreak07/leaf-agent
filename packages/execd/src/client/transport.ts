import net from "node:net";
import {
	createNdjsonChunkHandler,
	resolveIpcClientAddress,
} from "../../../platform/src/index.ts";
import { MAX_FRAME_BYTES } from "../ndjson.ts";
import { DEFAULT_EXECD_SOCKET_PATH, type ExecdResponse } from "../daemon.ts";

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

interface PendingRequest {
	socket: net.Socket;
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	onStreamEvent?: (event: unknown) => void;
	timer?: ReturnType<typeof setTimeout>;
	cleanupAbort?: () => void;
}

/** Owns one NDJSON connection, including all in-flight requests and their cancellation. */
export abstract class ExecdTransport {
	private readonly resolveSocketPath: () => string;

	get socketPath(): string {
		return this.resolveSocketPath();
	}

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
		const endpoint = { platform: options.platform, tmpDir: env.TMPDIR, cwd: process.cwd() };
		this.resolveSocketPath = () => resolveIpcClientAddress(rawSock, "execd", endpoint);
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
		if (this.socket && !this.socket.destroyed) return;
		if (this.connecting) return this.connecting;

		const epoch = this.connectEpoch;
		const endpoint = this.socketPath;
		const connectPromise = new Promise<void>((resolve, reject) => {
			let sock: net.Socket;
			try {
				sock = net.createConnection(endpoint);
			} catch (err) {
				reject(
					new ExecdClientError(
						"CONNECTION_FAILED",
						`Failed to connect to leaf-execd at "${endpoint}": ${err instanceof Error ? err.message : String(err)}`,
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
						`Failed to connect to leaf-execd at "${endpoint}": ${err.message}`,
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

	protected async request<T>(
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
