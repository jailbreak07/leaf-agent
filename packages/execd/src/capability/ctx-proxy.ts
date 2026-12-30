import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { attachNdjsonLineReader, readRequestFrames } from "../ndjson.ts";
import { assertRuntimeResource, isWindowsNamedPipe, resolveIpcClientAddress } from "../../../platform/src/index.ts";
import { authorizeUpstreamIssueMutation } from "./ctx-proxy-issue-policy.ts";
import {
	filterWorkerActorQueryResponse,
	isPlainObject,
	PLATFORM_ALLOWED_KERNEL_OPS,
	ROOT_ALLOWED_KERNEL_OPS,
	sanitizeWorkerKernelRequest,
	TARGET_ACTOR_ID_OPS,
	WORKER_ALLOWED_KERNEL_OPS,
	type SanitizeWorkerRequestResult,
	type WorkerIdentity,
} from "./ctx-proxy-policy.ts";
import {
	applyProxySocketPermissions,
	ensurePrivateProxyDir,
	resolveProxySocketPath,
} from "./proxy-socket-perms.ts";

export {
	PLATFORM_ALLOWED_KERNEL_OPS,
	ROOT_ALLOWED_KERNEL_OPS,
	sanitizeWorkerKernelRequest,
	TARGET_ACTOR_ID_OPS,
	WORKER_ALLOWED_KERNEL_OPS,
	type SanitizeWorkerRequestResult,
	type WorkerIdentity,
};

const DEFAULT_UPSTREAM_TIMEOUT_MS = 15_000;
export const DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS = 30_000;

export type WorkerProxyBgOp = "bg.list" | "bg.status" | "bg.extend" | "bg.kill";

export const WORKER_PROXY_BG_OPS: ReadonlySet<string> = new Set<WorkerProxyBgOp>([
	"bg.list",
	"bg.status",
	"bg.extend",
	"bg.kill",
]);

export type WorkerProxyBgHandler = (
	op: WorkerProxyBgOp,
	params: Record<string, unknown>,
	identity: WorkerIdentity,
) => Promise<unknown>;

export type WorkerProxyBgNotifyHandler = (
	params: Record<string, unknown>,
	identity: WorkerIdentity,
	upstreamSocketPath: string,
	upstreamAuthToken?: string,
) => Promise<unknown>;

function verifyBgNotifyToken(provided: unknown, expected: string | undefined): boolean {
	if (typeof provided !== "string" || !expected || provided.length === 0) return false;
	const a = Buffer.from(provided, "utf8");
	const b = Buffer.from(expected, "utf8");
	if (a.byteLength !== b.byteLength) {
		crypto.timingSafeEqual(b, b);
		return false;
	}
	return crypto.timingSafeEqual(a, b);
}

export interface WorkerProxyAuditEvent {
	ts: number;
	actorId: string;
	op: string;
	allowed: boolean;
	reason: string;
	durationMs: number;
}

export interface WorkerExecutionLease {
	turnId: string;
	leaseEpoch?: number;
}

function normalizeWorkerExecutionLease(
	lease: WorkerExecutionLease | null | undefined,
): WorkerExecutionLease | null {
	if (!lease || typeof lease.turnId !== "string") return null;
	const turnId = lease.turnId.trim();
	if (!turnId) return null;
	const epoch =
		typeof lease.leaseEpoch === "number" &&
		Number.isInteger(lease.leaseEpoch) &&
		lease.leaseEpoch > 0
			? lease.leaseEpoch
			: undefined;
	return epoch !== undefined ? { turnId, leaseEpoch: epoch } : { turnId };
}

export interface WorkerCapabilityProxyOptions {
	/** Path to the upstream `leaf-kernel` Unix domain socket (optional only when `bgHandler` is set). */
	upstreamSocketPath?: string | null;
	/** Platform and temporary directory used to resolve POSIX socket paths. */
	platform?: NodeJS.Platform;
	tmpDir?: string;
	/** Optional shared IPC auth token for authenticating upstream `leaf-kernel` RPC frames (NEVER exposed to guest childEnv). */
	upstreamAuthToken?: string | null;
	/** Server-side pinned actor ID for this worker session. */
	actorId: string;
	/** Actor kind (`root` | `project` | `worker`); platform actors keep management primitives. */
	actorKind?: string | null;
	/** Server-side pinned parent actor ID (used when resolving target `"parent"`). */
	parentId?: string | null;
	/** Optional server-side pinned project ID. */
	projectId?: string | null;
	/** Optional explicit Unix socket path for the proxy (defaults to ephemeral temp socket). */
	socketPath?: string;
	/** Optional directory for ephemeral proxy sockets (defaults to `LEAF_CTX_PROXY_DIR` or `os.tmpdir()`). */
	socketDir?: string;
	/** File permissions for the proxy Unix socket (default: 0o600). */
	socketMode?: number;
	/** Optional Unix group name or GID to chgrp the proxy socket to (e.g. from `LEAF_WORKER_GROUP`). */
	socketGroup?: string | number;
	/** Override allowed kernel ops (defaults to `WORKER_ALLOWED_KERNEL_OPS`). */
	allowedOps?: ReadonlySet<string>;
	/** Timeout for upstream kernel RPC round-trips in milliseconds (default: 15000). */
	upstreamTimeoutMs?: number;
	/** Idle TTL in milliseconds before closing the pooled upstream kernel UDS connection (default: 30000). */
	upstreamIdleTimeoutMs?: number;
	/** Optional server-pinned handler for `bg.list|status|extend|kill` (`ctx bg` inside strict sandbox). */
	bgHandler?: WorkerProxyBgHandler;
	/** Optional 256-bit secret authenticating host `execd` `bg.notify` escalation RPCs (NEVER exposed to guest childEnv). */
	bgNotifyToken?: string;
	/** Privileged host handler invoked for `op === "bg.notify"` ONLY after constant-time `bgNotifyToken` verification. */
	bgNotifyHandler?: WorkerProxyBgNotifyHandler;
	/** Optional server-side callback to mint a fresh short-lived rootToken in-process for authorized `policy.*` RPCs. */
	mintRootToken?: (op: string, actorId: string) => string | undefined;
	/**
	 * Optional authoritative execution lease `(turnId, leaseEpoch)` bound to this proxy.
	 * When provided (including explicit `null`), the proxy stamps `(turnId, leaseEpoch, selfCompact: true)`
	 * onto self-scoped `compact.commit` requests and rejects self-compact while `null` (idle between turns).
	 */
	executionLease?: WorkerExecutionLease | null;
	/** Optional structured audit hook invoked for every proxy request. */
	onAudit?: (event: WorkerProxyAuditEvent) => void;
}

/**
 * Lightweight per-Worker Unix-socket capability proxy mediating `ctx` RPCs to `leaf-kernel`.
 * Exposed via `LEAF_CTX_PROXY_SOCK` (replacing raw `LEAF_KERNEL_SOCK` access) so
 * prompt-injected Workers cannot forge identities or invoke privileged kernel operations.
 */
export class WorkerCapabilityProxy {
	readonly upstreamSocketPath: string;
	readonly identity: WorkerIdentity;
	readonly socketPath: string;
	readonly socketMode: number;
	readonly socketGroup?: string | number;
	readonly allowedOps: ReadonlySet<string>;
	readonly upstreamTimeoutMs: number;
	readonly upstreamIdleTimeoutMs: number;
	private readonly upstreamAuthToken?: string;
	private readonly bgHandler?: WorkerProxyBgHandler;
	private readonly bgNotifyToken?: string;
	private readonly bgNotifyHandler?: WorkerProxyBgNotifyHandler;
	private readonly mintRootToken?: (op: string, actorId: string) => string | undefined;
	private readonly onAudit?: (event: WorkerProxyAuditEvent) => void;
	private leaseScoped: boolean;
	private executionLease: WorkerExecutionLease | null;
	private hadExecutionLease: boolean;
	private readonly resolveUpstream: () => string;

	private server: net.Server | null = null;
	private readonly clientSockets = new Set<net.Socket>();
	private readonly upstreamSockets = new Set<net.Socket>();
	private upstreamSocket: net.Socket | null = null;
	private upstreamConnecting: Promise<net.Socket> | null = null;
	private upstreamConnectingSocket: net.Socket | null = null;
	private upstreamConnectEpoch = 0;
	private upstreamIdleTimer: ReturnType<typeof setTimeout> | null = null;
	private totalUpstreamConnections = 0;
	private nextWireSeq = 0;
	private readonly upstreamPending = new Map<
		string,
		{
			readonly expectedId: string;
			readonly wireId: string;
			readonly sock: net.Socket;
			readonly resolve: (resp: Record<string, unknown>) => void;
			readonly reject: (err: Error) => void;
			readonly timer: ReturnType<typeof setTimeout>;
		}
	>();
	private closed = false;

	constructor(options: WorkerCapabilityProxyOptions) {
		const actorId = options.actorId.trim();
		if (!actorId) {
			throw new Error("WorkerCapabilityProxy requires a non-empty actorId");
		}
		const upstream = (options.upstreamSocketPath ?? "").trim();
		if (!upstream && !options.bgHandler) {
			throw new Error("WorkerCapabilityProxy requires a non-empty upstreamSocketPath");
		}
		this.upstreamSocketPath = upstream;
		const endpoint = { platform: options.platform, tmpDir: options.tmpDir, cwd: process.cwd() };
		this.resolveUpstream = () => resolveIpcClientAddress(upstream, "kernel", endpoint);
		this.upstreamAuthToken = options.upstreamAuthToken?.trim() || undefined;
		this.identity = {
			actorId,
			parentId: options.parentId ?? null,
			projectId: options.projectId ?? null,
			actorKind: options.actorKind?.trim().toLowerCase() || null,
		};
		this.socketPath = resolveProxySocketPath({
			socketPath: options.socketPath,
			socketDir: options.socketDir,
			socketGroup: options.socketGroup,
			platform: options.platform,
			tmpDir: options.tmpDir,
		});
		this.socketMode = options.socketMode ?? 0o600;
		this.socketGroup = options.socketGroup;
		this.allowedOps = options.allowedOps ?? WORKER_ALLOWED_KERNEL_OPS;
		this.upstreamTimeoutMs = options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
		this.upstreamIdleTimeoutMs =
			typeof options.upstreamIdleTimeoutMs === "number" &&
			Number.isFinite(options.upstreamIdleTimeoutMs) &&
			options.upstreamIdleTimeoutMs >= 0
				? Math.floor(options.upstreamIdleTimeoutMs)
				: DEFAULT_UPSTREAM_IDLE_TIMEOUT_MS;
		this.bgHandler = options.bgHandler;
		this.bgNotifyToken = options.bgNotifyToken;
		this.bgNotifyHandler = options.bgNotifyHandler;
		this.mintRootToken = options.mintRootToken;
		this.onAudit = options.onAudit;
		this.leaseScoped = options.executionLease !== undefined;
		this.executionLease = normalizeWorkerExecutionLease(options.executionLease);
		this.hadExecutionLease = this.executionLease !== null;
	}

	/** Updates or clears the authoritative execution lease stamped onto self-scoped `compact.commit`, `inbox.post` and `inbox.drain` RPCs. */
	setExecutionLease(lease: WorkerExecutionLease | null): void {
		this.leaseScoped = true;
		this.executionLease = normalizeWorkerExecutionLease(lease);
		if (this.executionLease !== null) {
			this.hadExecutionLease = true;
		}
	}

	getExecutionLease(): WorkerExecutionLease | null {
		return this.executionLease ? { ...this.executionLease } : null;
	}

	get isClosed(): boolean {
		return this.closed;
	}

	/** Diagnostic counter of total upstream kernel UDS connections opened over this proxy's lifetime. */
	get upstreamConnectionCount(): number {
		return this.totalUpstreamConnections;
	}

	async start(): Promise<string> {
		assertRuntimeResource(this.socketPath, "socket", "server");
		if (this.server) return this.socketPath;
		this.closed = false;

		const isWinPipe = isWindowsNamedPipe(this.socketPath);
		if (!isWinPipe) {
			const socketParentDir = path.resolve(path.dirname(this.socketPath));
			const sharedTmpRoots = new Set<string>([
				"/tmp",
				"/private/tmp",
				"/var/tmp",
				"/private/var/tmp",
				path.resolve(os.tmpdir()),
			]);
			try {
				sharedTmpRoots.add(fs.realpathSync(os.tmpdir()));
			} catch {
				// Ignore unresolvable tmpdir
			}
			if (sharedTmpRoots.has(socketParentDir)) {
				await fsp.mkdir(socketParentDir, { recursive: true });
			} else {
				ensurePrivateProxyDir(socketParentDir, this.socketGroup);
			}
			try {
				fs.unlinkSync(this.socketPath);
			} catch {
				// Socket does not yet exist
			}
		}

		const server = net.createServer((clientSocket) => this.handleClient(clientSocket));
		let listened = false;
		try {
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(this.socketPath, () => {
					server.removeListener("error", reject);
					listened = true;
					resolve();
				});
			});

			if (!isWinPipe) {
				applyProxySocketPermissions(this.socketPath, this.socketMode, this.socketGroup);
			}

			this.server = server;
			server.unref();
			return this.socketPath;
		} catch (err) {
			this.server = null;
			for (const sock of this.clientSockets) {
				try { sock.destroy(); } catch { /* ignore */ }
			}
			this.clientSockets.clear();
			await new Promise<void>((resolve) => {
				try {
					server.close(() => resolve());
				} catch {
					resolve();
				}
			});
			if (listened && !isWinPipe) {
				try {
					fs.unlinkSync(this.socketPath);
				} catch {
					// Ignore unlink error on failed startup
				}
			}
			throw err;
		}
	}

	async close(): Promise<void> {
		if (this.closed) return;
		assertRuntimeResource(this.socketPath, "socket", "server");
		this.closed = true;
		this.upstreamConnectEpoch += 1;
		this.clearUpstreamIdleTimer();

		for (const [, pending] of this.upstreamPending) {
			clearTimeout(pending.timer);
			pending.reject(new Error("Upstream kernel socket closed before responding"));
		}
		this.upstreamPending.clear();

		for (const sock of this.clientSockets) {
			try { sock.destroy(); } catch { /* ignore */ }
		}
		this.clientSockets.clear();

		this.upstreamSocket = null;
		this.upstreamConnecting = null;
		if (this.upstreamConnectingSocket) {
			try { this.upstreamConnectingSocket.destroy(); } catch { /* ignore */ }
			this.upstreamConnectingSocket = null;
		}
		for (const sock of this.upstreamSockets) {
			try { sock.destroy(); } catch { /* ignore */ }
		}
		this.upstreamSockets.clear();

		if (this.server) {
			const srv = this.server;
			this.server = null;
			await new Promise<void>((resolve) => {
				srv.close(() => resolve());
			});
		}

		if (!isWindowsNamedPipe(this.socketPath)) {
			try {
				fs.unlinkSync(this.socketPath);
			} catch {
				// Already removed
			}
		}
	}

	private emitAudit(op: string, allowed: boolean, reason: string, startedAt: number): void {
		if (!this.onAudit) return;
		try {
			this.onAudit({
				ts: Date.now(),
				actorId: this.identity.actorId,
				op,
				allowed,
				reason,
				durationMs: Date.now() - startedAt,
			});
		} catch {
			// Never let audit hook crash proxy
		}
	}

	private handleClient(socket: net.Socket): void {
		this.clientSockets.add(socket);
		const writeResponse = (resp: Record<string, unknown>) => {
			if (!socket.destroyed && !socket.writableEnded) {
				socket.write(`${JSON.stringify(resp)}\n`);
			}
		};

		readRequestFrames(socket, (line) => {
			void this.handleLine(line, writeResponse);
		});

		socket.on("close", () => this.clientSockets.delete(socket));
		socket.on("error", () => this.clientSockets.delete(socket));
	}

	private async handleLine(
		line: string,
		writeResponse: (resp: Record<string, unknown>) => void,
	): Promise<void> {
		const startedAt = Date.now();
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			this.emitAudit("", false, "invalid_json", startedAt);
			writeResponse({
				id: "unknown",
				ok: false,
				error: { code: "INVALID_JSON", message: "Malformed JSON request" },
			});
			return;
		}

		if (!isPlainObject(parsed)) {
			this.emitAudit("", false, "invalid_request", startedAt);
			writeResponse({
				id: "unknown",
				ok: false,
				error: { code: "INVALID_REQUEST", message: "Request must be a JSON object" },
			});
			return;
		}

		const id = typeof parsed.id === "string" && parsed.id.length > 0 ? parsed.id : "unknown";
		const rawOp = typeof parsed.op === "string" ? parsed.op.trim() : "";
		const reject = (op: string, code: string, reason: string, message: string): void => {
			this.emitAudit(op, false, reason, startedAt);
			writeResponse({ id, ok: false, error: { code, message } });
		};
		const runLocalHandler = async (op: string, okReason: string, fn: () => Promise<unknown>): Promise<void> => {
			try {
				const data = await fn();
				this.emitAudit(op, true, okReason, startedAt);
				writeResponse({ id, ok: true, data });
			} catch (err) {
				const code =
					err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
						? (err as { code: string }).code
						: "INTERNAL_ERROR";
				const message = err instanceof Error ? err.message : String(err);
				reject(op, code, code.toLowerCase(), message);
			}
		};

		if (rawOp === "bg.notify") {
			if (!this.bgNotifyHandler || !verifyBgNotifyToken(parsed.bgNotifyToken, this.bgNotifyToken)) {
				reject(
					rawOp,
					"PERMISSION_DENIED",
					"bg_notify_denied",
					'PERMISSION_DENIED: invalid or missing bgNotifyToken for "bg.notify"',
				);
				return;
			}
			await runLocalHandler(rawOp, "bg_notify_handled", () =>
				this.bgNotifyHandler!(parsed, this.identity, this.upstreamSocketPath, this.upstreamAuthToken),
			);
			return;
		}
		if (WORKER_PROXY_BG_OPS.has(rawOp)) {
			if (!this.bgHandler) {
				reject(
					rawOp,
					"UPSTREAM_UNAVAILABLE",
					"bg_handler_unavailable",
					`Background task handler unavailable for "${rawOp}"`,
				);
				return;
			}
			const pinnedParams: Record<string, unknown> = {
				...parsed,
				callerActorId: this.identity.actorId,
				callerActorKind: this.identity.actorKind ?? "worker",
			};
			await runLocalHandler(rawOp, "bg_handled", () =>
				this.bgHandler!(rawOp as WorkerProxyBgOp, pinnedParams, this.identity),
			);
			return;
		}
		const check = sanitizeWorkerKernelRequest(parsed, this.identity, this.allowedOps);
		if (!check.ok) {
			reject(check.op, check.code, check.reason, check.message);
			return;
		}

		const authzError = await this.checkUpstreamAuthorization(check.op, check.sanitized);
		if (authzError) {
			reject(check.op, authzError.code, authzError.reason, authzError.message);
			return;
		}

		const requestToSend: Record<string, unknown> = {
			...check.sanitized,
			id,
			callerActorId: this.identity.actorId,
			callerActorKind: this.identity.actorKind?.trim() || "worker",
		};
		if (!TARGET_ACTOR_ID_OPS.has(check.op) && check.op !== "actor.upsert" && check.op !== "worktree_lease.release") {
			requestToSend.actorId = this.identity.actorId;
		}
		if (check.op === "inbox.drain" && this.leaseScoped) {
			const lease = this.executionLease;
			if (
				lease?.leaseEpoch === undefined ||
				(requestToSend.turnId !== undefined && requestToSend.turnId !== lease.turnId) ||
				(requestToSend.leaseEpoch !== undefined && requestToSend.leaseEpoch !== lease.leaseEpoch)
			) {
				reject(
					check.op,
					"TURN_NOT_OWNED",
					"inbox_drain_lease_missing_or_mismatched",
					`Inbox drain rejected for actor "${this.identity.actorId}": no matching execution lease`,
				);
				return;
			}
			requestToSend.turnId = lease.turnId;
			requestToSend.leaseEpoch = lease.leaseEpoch;
		}
		if (check.op === "compact.commit" && isPlainObject(requestToSend.compact)) {
			const compactObj: Record<string, unknown> = { ...(requestToSend.compact as Record<string, unknown>) };
			const compactTargetActor = typeof compactObj.actorId === "string" ? compactObj.actorId.trim() : "";
			if (compactTargetActor === this.identity.actorId && this.leaseScoped) {
				if (!this.executionLease) {
					reject(
						check.op,
						"TURN_NOT_OWNED",
						"self_compact_no_active_lease",
						`Self-compact rejected for actor "${this.identity.actorId}": no active execution lease`,
					);
					return;
				}
				compactObj.turnId = this.executionLease.turnId;
				if (this.executionLease.leaseEpoch !== undefined) {
					compactObj.leaseEpoch = this.executionLease.leaseEpoch;
				} else {
					delete compactObj.leaseEpoch;
				}
				compactObj.selfCompact = true;
				requestToSend.compact = compactObj;
			}
		}
		if (
			check.op === "inbox.post" &&
			this.leaseScoped &&
			isPlainObject(requestToSend.message)
		) {
			if (!this.executionLease && this.hadExecutionLease) {
				reject(
					check.op,
					"TURN_NOT_OWNED",
					"inbox_post_no_active_lease",
					`Inbox post rejected for actor "${this.identity.actorId}": no active execution lease`,
				);
				return;
			}
			const msgObj: Record<string, unknown> = { ...(requestToSend.message as Record<string, unknown>) };
			if (this.executionLease) {
				const rawTurnId = msgObj.turnId;
				const rawLeaseEpoch = msgObj.leaseEpoch;
				const hasCallerTurnId = rawTurnId !== undefined && rawTurnId !== null;
				const hasCallerLeaseEpoch = rawLeaseEpoch !== undefined && rawLeaseEpoch !== null;
				if (hasCallerTurnId || hasCallerLeaseEpoch) {
					const callerTurnId = typeof rawTurnId === "string" ? rawTurnId.trim() : "";
					const turnMismatch = hasCallerTurnId && callerTurnId !== this.executionLease.turnId;
					const epochMismatch =
						hasCallerLeaseEpoch &&
						(typeof rawLeaseEpoch !== "number" ||
							!Number.isInteger(rawLeaseEpoch) ||
							rawLeaseEpoch <= 0 ||
							this.executionLease.leaseEpoch === undefined ||
							rawLeaseEpoch !== this.executionLease.leaseEpoch);
					if (turnMismatch || epochMismatch) {
						reject(
							check.op,
							"TURN_NOT_OWNED",
							"inbox_post_lease_mismatch",
							`Inbox post rejected for actor "${this.identity.actorId}": caller lease (turnId=${String(rawTurnId ?? "missing")}, leaseEpoch=${String(rawLeaseEpoch ?? "missing")}) does not match active execution lease (turnId=${this.executionLease.turnId}, leaseEpoch=${String(this.executionLease.leaseEpoch ?? "none")})`,
						);
						return;
					}
				}
			}
			if (this.executionLease?.leaseEpoch !== undefined) {
				msgObj.turnId = this.executionLease.turnId;
				msgObj.leaseEpoch = this.executionLease.leaseEpoch;
			} else {
				delete msgObj.turnId;
				delete msgObj.leaseEpoch;
			}
			if (isPlainObject(msgObj.payload)) {
				const payloadObj: Record<string, unknown> = { ...(msgObj.payload as Record<string, unknown>) };
				const hasTurnStamp =
					payloadObj.turnId !== undefined ||
					payloadObj.end === true ||
					payloadObj.endTurn === true ||
					payloadObj.ctxPostEnd === true;
				if (hasTurnStamp) {
					if (this.executionLease) {
						payloadObj.turnId = this.executionLease.turnId;
						if (this.executionLease.leaseEpoch !== undefined) {
							// Persist the full execution identity in the durable inbox payload.
							// Kernel recovery uses this fence to distinguish a previous turn's
							// post-end report from the interrupted attempt.
							payloadObj.leaseEpoch = this.executionLease.leaseEpoch;
						} else {
							delete payloadObj.leaseEpoch;
						}
					} else {
						delete payloadObj.turnId;
						delete payloadObj.leaseEpoch;
					}
					msgObj.payload = payloadObj;
				}
			}
			requestToSend.message = msgObj;
		}
		if (this.mintRootToken && check.op.startsWith("policy.")) {
			try {
				const freshToken = this.mintRootToken(check.op, this.identity.actorId);
				if (freshToken) {
					requestToSend.rootToken = freshToken;
				}
			} catch (err) {
				this.emitAudit(check.op, false, "root_token_mint_failed", startedAt);
				writeResponse({
					id,
					ok: false,
					error: {
						code: "INTERNAL_ERROR",
						message: err instanceof Error ? err.message : String(err),
					},
				});
				return;
			}
		}
		let postFilterLimit: number | undefined;
		if (
			check.op === "actor.ps" &&
			this.identity.actorKind?.trim().toLowerCase() !== "root" &&
			isPlainObject(requestToSend.filter)
		) {
			const rawLimit = requestToSend.filter.limit;
			if (typeof rawLimit === "number" && Number.isSafeInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 10_000) {
				postFilterLimit = rawLimit;
				const upstreamFilter = { ...requestToSend.filter };
				delete upstreamFilter.limit;
				requestToSend.filter = upstreamFilter;
			}
		}
		try {
			const upstreamResp = await this.forwardToUpstream(id, requestToSend);
			const responseToSend = filterWorkerActorQueryResponse(
				check.op,
				upstreamResp,
				this.identity,
				postFilterLimit,
			);
			this.emitAudit(check.op, true, "forwarded", startedAt);
			writeResponse(responseToSend);
		} catch (err) {
			this.emitAudit(check.op, false, "upstream_error", startedAt);
			writeResponse({
				id,
				ok: false,
				error: {
					code: "UPSTREAM_UNAVAILABLE",
					message: err instanceof Error ? err.message : String(err),
				},
			});
		}
	}

	private async checkUpstreamAuthorization(
		op: string,
		sanitized: Record<string, unknown>,
	): Promise<{ code: string; message: string; reason: string } | null> {
		// Kernel wait.cancel performs callerActorId ownership authorization in the
		// same transaction as the mutation. Do not add a stale pre-flight read that
		// costs an extra UDS hop and can race the write. Issue mutations retain the
		// policy preflight because it checks owner-governance and blocker-edge rules
		// that are enforced by the capability boundary as well as by the kernel.
		if (op !== "issue.update" && op !== "issue.dep.add" && op !== "issue.dep.remove" &&
			op !== "worktree_lease.release") return null;
		const deny = (reason: string, message: string, code = "PERMISSION_DENIED") => ({ code, message, reason });
		const isRootActor = this.identity.actorKind?.trim().toLowerCase() === "root";
		if (isRootActor) return null;
		try {
			if (op === "worktree_lease.release") {
				return deny(
					"op_not_allowlisted",
					`PERMISSION_DENIED: actor "${this.identity.actorId}" is not allowed to release worktree leases`,
				);
			}
			return await authorizeUpstreamIssueMutation(op, sanitized, this.identity.actorId, (payload) => {
				const reqId = `authz-${crypto.randomBytes(6).toString("hex")}`;
				return this.forwardToUpstream(reqId, { id: reqId, ...payload });
			}, this.identity.actorKind);
		} catch (err) {
			return deny(
				"kernel_authz_check_failed",
				`PERMISSION_DENIED: failed to verify ${op} authorization via kernel (${err instanceof Error ? err.message : String(err)})`,
			);
		}
	}

	private clearUpstreamIdleTimer(): void {
		if (this.upstreamIdleTimer !== null) {
			clearTimeout(this.upstreamIdleTimer);
			this.upstreamIdleTimer = null;
		}
	}

	private syncUpstreamRefAndIdleTimer(): void {
		const sock = this.upstreamSocket;
		if (!sock || sock.destroyed || this.closed) {
			this.clearUpstreamIdleTimer();
			return;
		}
		if (this.upstreamPending.size > 0) {
			this.clearUpstreamIdleTimer();
			sock.ref?.();
			return;
		}
		sock.unref?.();
		if (this.upstreamIdleTimer === null && this.upstreamIdleTimeoutMs > 0) {
			this.upstreamIdleTimer = setTimeout(() => {
				this.upstreamIdleTimer = null;
				if (this.upstreamSocket === sock && this.upstreamPending.size === 0) {
					this.teardownUpstreamSocket(sock, null);
				}
			}, this.upstreamIdleTimeoutMs);
			this.upstreamIdleTimer.unref?.();
		}
	}

	private teardownUpstreamSocket(sock: net.Socket, err: Error | null): void {
		if (this.upstreamSocket === sock) {
			this.upstreamSocket = null;
			this.clearUpstreamIdleTimer();
		}
		this.upstreamSockets.delete(sock);
		const failure = err ?? new Error("Upstream kernel socket closed before responding");
		for (const [wireId, pending] of this.upstreamPending) {
			if (pending.sock !== sock) continue;
			clearTimeout(pending.timer);
			this.upstreamPending.delete(wireId);
			pending.reject(failure);
		}
		try {
			if (!sock.destroyed) sock.destroy();
		} catch {
			// Ignore socket teardown errors
		}
	}

	private attachPooledUpstreamSocket(sock: net.Socket): void {
		let stopped = false;
		const fail = (err: Error) => {
			if (stopped) return;
			stopped = true;
			this.teardownUpstreamSocket(sock, err);
		};

		attachNdjsonLineReader(sock, {
			isStopped: () => stopped || this.closed || sock.destroyed,
			onOversized: () => {
				fail(new Error("Upstream kernel response exceeded maximum frame size"));
			},
			onLine: (line) => {
				try {
					const msg = JSON.parse(line) as Record<string, unknown>;
					if (msg.type === "notify" || ("event" in msg && !("id" in msg))) return;
					const rawId = typeof msg.id === "string" ? msg.id : "";
					let pending = rawId ? this.upstreamPending.get(rawId) : undefined;
					if (!pending && this.upstreamPending.size === 1) {
						const sole = this.upstreamPending.values().next().value;
						if (sole && sole.sock === sock && sole.expectedId === "unknown") {
							pending = sole;
						}
					}
					if (!pending || pending.sock !== sock) return;
					clearTimeout(pending.timer);
					this.upstreamPending.delete(pending.wireId);
					this.syncUpstreamRefAndIdleTimer();
					if (pending.wireId !== pending.expectedId) {
						msg.id = pending.expectedId;
					}
					pending.resolve(msg);
				} catch {
					// Ignore malformed upstream line
				}
			},
		});

		sock.on("error", (err) => {
			fail(new Error(`Upstream kernel socket error: ${err.message}`));
		});

		sock.on("close", () => {
			fail(new Error("Upstream kernel socket closed before responding"));
		});
	}

	private ensureUpstreamSocket(): Promise<net.Socket> {
		if (this.closed) {
			return Promise.reject(new Error("Upstream kernel socket closed before responding"));
		}
		if (this.upstreamSocket && !this.upstreamSocket.destroyed && this.upstreamSocket.writable) {
			return Promise.resolve(this.upstreamSocket);
		}
		if (this.upstreamConnecting) {
			return this.upstreamConnecting;
		}

		const epoch = this.upstreamConnectEpoch;
		let settled = false;
		const connectPromise = new Promise<net.Socket>((resolve, reject) => {
			let sock: net.Socket;
			try {
				const endpoint = this.resolveUpstream();
				this.totalUpstreamConnections += 1;
				sock = net.createConnection(endpoint);
			} catch (err) {
				settled = true;
				reject(err instanceof Error ? err : new Error(String(err)));
				return;
			}
			sock.setEncoding("utf8");
			this.upstreamSockets.add(sock);
			this.upstreamConnectingSocket = sock;

			const clearConnecting = () => {
				settled = true;
				if (this.upstreamConnectingSocket === sock) {
					this.upstreamConnectingSocket = null;
				}
				if (this.upstreamConnecting === connectPromise) {
					this.upstreamConnecting = null;
				}
			};

			const connectTimer = setTimeout(() => {
				sock.removeListener("connect", onConnect);
				sock.removeListener("error", onError);
				sock.removeListener("close", onClose);
				clearConnecting();
				this.upstreamSockets.delete(sock);
				try { sock.destroy(); } catch { /* ignore */ }
				reject(new Error(`Upstream kernel RPC timed out after ${this.upstreamTimeoutMs}ms`));
			}, this.upstreamTimeoutMs);
			connectTimer.unref?.();

			const onError = (err: Error) => {
				clearTimeout(connectTimer);
				sock.removeListener("connect", onConnect);
				sock.removeListener("close", onClose);
				clearConnecting();
				this.upstreamSockets.delete(sock);
				try { sock.destroy(); } catch { /* ignore */ }
				reject(new Error(`Upstream kernel socket error: ${err.message}`));
			};

			const onClose = () => {
				clearTimeout(connectTimer);
				sock.removeListener("connect", onConnect);
				sock.removeListener("error", onError);
				clearConnecting();
				this.upstreamSockets.delete(sock);
				reject(new Error("Upstream kernel socket closed before responding"));
			};

			const onConnect = () => {
				clearTimeout(connectTimer);
				sock.removeListener("error", onError);
				sock.removeListener("close", onClose);
				clearConnecting();
				if (this.closed || epoch !== this.upstreamConnectEpoch) {
					this.upstreamSockets.delete(sock);
					try { sock.destroy(); } catch { /* ignore */ }
					reject(new Error("Upstream kernel socket closed before responding"));
					return;
				}
				this.upstreamSocket = sock;
				this.attachPooledUpstreamSocket(sock);
				this.syncUpstreamRefAndIdleTimer();
				resolve(sock);
			};

			sock.once("error", onError);
			sock.once("close", onClose);
			sock.once("connect", onConnect);
		});

		if (!settled && !this.closed && epoch === this.upstreamConnectEpoch) {
			this.upstreamConnecting = connectPromise;
		}
		return connectPromise;
	}

	private async forwardToUpstream(
		expectedId: string,
		payload: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		if (!this.upstreamSocketPath) {
			throw new Error("Upstream kernel socket is not configured");
		}
		const sock = await this.ensureUpstreamSocket();
		if (this.closed || sock.destroyed || !sock.writable) {
			throw new Error("Upstream kernel socket closed before responding");
		}

		const wireId =
			expectedId !== "unknown" && !this.upstreamPending.has(expectedId)
				? expectedId
				: `pxy-${++this.nextWireSeq}`;
		const wirePayload: Record<string, unknown> =
			wireId === payload.id ? { ...payload } : { ...payload, id: wireId };
		delete wirePayload.authToken;
		if (this.upstreamAuthToken) {
			wirePayload.authToken = this.upstreamAuthToken;
		}

		return new Promise<Record<string, unknown>>((resolve, reject) => {
			const timer = setTimeout(() => {
				const cur = this.upstreamPending.get(wireId);
				if (!cur || cur.sock !== sock) return;
				this.upstreamPending.delete(wireId);
				this.syncUpstreamRefAndIdleTimer();
				reject(new Error(`Upstream kernel RPC timed out after ${this.upstreamTimeoutMs}ms`));
			}, this.upstreamTimeoutMs);
			timer.unref?.();

			this.upstreamPending.set(wireId, {
				expectedId,
				wireId,
				sock,
				resolve,
				reject,
				timer,
			});
			this.syncUpstreamRefAndIdleTimer();

			sock.write(`${JSON.stringify(wirePayload)}\n`, (err) => {
				if (err) {
					this.teardownUpstreamSocket(sock, new Error(`Upstream kernel socket error: ${err.message}`));
				}
			});
		});
	}
}

export function createWorkerCapabilityProxy(
	options: WorkerCapabilityProxyOptions,
): WorkerCapabilityProxy {
	return new WorkerCapabilityProxy(options);
}
