// Execd-side pre-dispatch authority verifier (R81 P0-R2 Gap 1).
//
// Queries Kernel over UDS (`turn.verify_authority`) right before opening/prompting a
// delegate child process — keeping execd 100% free of direct SQLite access (Ratchet j) —
// so a superseded lease or externally compacted generation is fenced even after RPC
// handoff, admission wait, proxy startup, or session.open().
//
// Priority:
//   1. Lease ownership (`turn_attempts`) -> `'turn_not_owned'` (MUST NOT evict pool).
//   2. Compact drift (`context_generation` / `compact_boundary`) -> `'context_compacted_conflict'`.
// Fail-closed: if `dispatchGuard` is present and kernelSockPath is missing/unreachable or
// returns an unexpected response, returns `'turn_not_owned'`.

import crypto from "node:crypto";
import net from "node:net";
import { createNdjsonChunkHandler } from "../../../platform/src/stream-lines.ts";
import { assertRuntimeResource } from "../../../platform/src/test-guard.ts";

export type DelegatePreDispatchAbortReason = "turn_not_owned" | "context_compacted_conflict";

export type DelegateDispatchAuthorityResult =
	| { readonly ok: true }
	| { readonly ok: false; readonly reason: DelegatePreDispatchAbortReason };

export type DelegateDispatchAuthorityVerifier = () => DelegateDispatchAuthorityResult;

export interface DelegateDispatchGuard {
	readonly kernelSockPath?: string;
	readonly turnId?: string;
	readonly leaseEpoch?: number | null;
	readonly expectedContextGeneration?: number | null;
	readonly expectedCompactBoundary?: string | null;
}

const DEFAULT_VERIFY_TIMEOUT_MS = 2_000;
const MAX_VERIFY_FRAME_BYTES = 16 * 1024 * 1024;

const VERIFY_IDLE_MS = 1_000;
const denied = { ok: false, reason: "turn_not_owned" } as const;
type Verdict = (result: DelegateDispatchAuthorityResult) => void;
const connections = new Map<string, ReturnType<typeof openVerifyConnection>>();

// Only the transport is shared. The kernel checks the token, lease and
// generation on every frame, and concurrent responses can arrive out of order.
function openVerifyConnection(socketPath: string) {
	const socket = net.createConnection(socketPath);
	const pending = new Map<string, Verdict>();
	let idle: NodeJS.Timeout | undefined;
	const close = () => {
		if (connections.get(socketPath)?.socket === socket) connections.delete(socketPath);
		clearTimeout(idle);
		socket.destroy();
		for (const finish of pending.values()) finish(denied);
	};
	socket.setEncoding("utf8");
	socket.once("error", close);
	socket.once("end", close);
	socket.once("close", close);
	socket.on("data", createNdjsonChunkHandler({
		isStopped: () => socket.destroyed,
		limit: { maxFrameBytes: MAX_VERIFY_FRAME_BYTES, onOversized: close },
		onLine(line) {
			let frame;
			try {
				frame = JSON.parse(line);
			} catch {
				return close();
			}
			if (!frame || typeof frame !== "object" || Array.isArray(frame)) return close();
			if (frame.type === "notify" || frame.push === "live") return;
			const finish = pending.get(frame.id);
			if (!finish) return;
			const body = frame.data ?? frame.result;
			if (frame.ok !== true) return finish(denied);
			if (body?.ok === true) return finish({ ok: true });
			finish(body?.reason === "context_compacted_conflict" ? { ok: false, reason: body.reason } : denied);
		},
	}));
	function request(id: string, line: string): Promise<DelegateDispatchAuthorityResult> {
		clearTimeout(idle);
		socket.ref();
		return new Promise(resolve => {
			const timer = setTimeout(() => {
				// Drop a stalled transport. Never replay a failed authority check.
				close();
			}, DEFAULT_VERIFY_TIMEOUT_MS);
			pending.set(id, result => {
				clearTimeout(timer);
				pending.delete(id);
				if (!pending.size && !socket.destroyed) {
					socket.unref();
					idle = setTimeout(close, VERIFY_IDLE_MS).unref();
				}
				resolve(result);
			});
			// net.Socket queues writes issued before connect.
			try { socket.write(line); } catch { close(); }
		});
	}
	return { socket, request };
}

export async function verifyDelegateDispatchAuthority(opts: {
	readonly actorId: string;
	readonly guard?: DelegateDispatchGuard | null;
	readonly fallbackKernelSockPath?: string | null;
	readonly authToken?: string | null;
	readonly env?: NodeJS.ProcessEnv;
}): Promise<DelegateDispatchAuthorityResult> {
	const guard = opts.guard;
	if (guard === undefined || guard === null) return { ok: true };

	// Strict fail-closed: once `dispatchGuard` is explicitly supplied, missing/invalid
	// lease identity or unreachable kernel socket MUST abort with `turn_not_owned`.
	const actorId = opts.actorId.trim();
	const turnId = typeof guard.turnId === "string" ? guard.turnId.trim() : "";
	const leaseEpoch =
		typeof guard.leaseEpoch === "number" && Number.isFinite(guard.leaseEpoch) && guard.leaseEpoch > 0
			? Math.floor(guard.leaseEpoch)
			: null;
	if (!actorId || !turnId || leaseEpoch === null) {
		return { ok: false, reason: "turn_not_owned" };
	}

	const sockPath = guard.kernelSockPath?.trim() || opts.fallbackKernelSockPath?.trim() || "";
	if (!sockPath) {
		return { ok: false, reason: "turn_not_owned" };
	}

	const rawToken =
		opts.authToken !== undefined
			? opts.authToken
			: opts.env?.LEAF_KERNEL_AUTH_TOKEN?.trim() || process.env.LEAF_KERNEL_AUTH_TOKEN?.trim() || null;
	const authToken = typeof rawToken === "string" && rawToken.trim().length > 0 ? rawToken.trim() : null;

	assertRuntimeResource(sockPath, "socket", "client");
	const id = crypto.randomUUID();
	const line = JSON.stringify({
		id, op: "turn.verify_authority", actorId, turnId, leaseEpoch,
		expectedContextGeneration: guard.expectedContextGeneration,
		expectedCompactBoundary: guard.expectedCompactBoundary,
		...(authToken ? { authToken } : {}),
	});
	let connection = connections.get(sockPath);
	if (!connection || connection.socket.destroyed || !connection.socket.writable) {
		connection = openVerifyConnection(sockPath);
		connections.set(sockPath, connection);
	}
	return connection.request(id, line + "\n");
}
