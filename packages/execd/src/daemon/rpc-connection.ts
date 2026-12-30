// NDJSON Unix-socket connection lifecycle, response frame-size enforcement, disconnect cleanup,
// and RPC request authentication/dispatch framing for `ExecdDaemon`.

import type net from "node:net";
import type { ActiveDelegateEntry } from "../delegate/rpc-runner.ts";
import { MAX_FRAME_BYTES, readRequestFrames } from "../ndjson.ts";
import { SandboxUnavailableError } from "../sandbox/driver.ts";
import { BashAdmissionError, verifyAuthTokenConstantTime } from "../tools/bash-admission.ts";
import {
	dispatchDaemonRpcMethod,
	type DaemonToolHandlerDeps,
	type InFlightToolMeta,
} from "../tools/daemon-tool-handler.ts";
import { BackgroundTaskError, type BackgroundTaskRegistry } from "../tools/index.ts";
import { RpcValidationError } from "../worktree/validation.ts";
import type { ExecdRequest, ExecdResponse } from "./config.ts";

export interface DaemonConnectionContext {
	readonly connections: Set<net.Socket>;
	readonly inFlightRpcs: Set<Promise<void>>;
	readonly inFlightControllers: Map<AbortController, InFlightToolMeta>;
	readonly activeDelegates: Map<string, ActiveDelegateEntry>;
	readonly backgroundTasks: BackgroundTaskRegistry;
	readonly authToken: string | null;
	readonly isClosing: () => boolean;
	readonly getToolHandlerDeps: () => DaemonToolHandlerDeps;
}

function isExplicitBackgroundToolArgs(args: unknown): boolean {
	if (!args || typeof args !== "object" || Array.isArray(args)) return false;
	const rec = args as Record<string, unknown>;
	return rec.run_in_background === true || rec.background === true;
}

export function attachDaemonSocketConnection(ctx: DaemonConnectionContext, socket: net.Socket): void {
	ctx.connections.add(socket);
	const unrespondedToolCalls = new Map<string, string>();
	let disconnected = false;

	const writeResponse = (resp: ExecdResponse) => {
		const pendingCallId = !resp.stream ? unrespondedToolCalls.get(resp.id) : undefined;
		const wasPromotedBg =
			Boolean(pendingCallId) &&
			resp.ok &&
			(resp.result as { backgrounded?: boolean } | undefined)?.backgrounded === true;
		let outbound = resp;
		let json = JSON.stringify(outbound);
		const frameBytes = Buffer.byteLength(json, "utf8");
		if (frameBytes > MAX_FRAME_BYTES && outbound.error?.code !== "FRAME_TOO_LARGE") {
			if (resp.stream) return;
			if (wasPromotedBg && pendingCallId) {
				void ctx.backgroundTasks.killByOriginCallId(pendingCallId, "response_frame_too_large").catch(() => {});
			}
			outbound = {
				id: resp.id,
				ok: false,
				error: {
					code: "FRAME_TOO_LARGE",
					message: `Execd response frame (${frameBytes} bytes) exceeds maximum allowed size (${MAX_FRAME_BYTES} bytes)`,
				},
			};
			json = JSON.stringify(outbound);
		}
		if (!disconnected && !socket.destroyed && !socket.writableEnded) {
			if (pendingCallId) {
				unrespondedToolCalls.delete(resp.id);
			}
			socket.write(`${json}\n`, (err) => {
				if (err && pendingCallId && outbound.ok && wasPromotedBg) {
					void ctx.backgroundTasks.killByOriginCallId(pendingCallId, "client_disconnected").catch(() => {});
				}
			});
		} else if (pendingCallId) {
			unrespondedToolCalls.delete(resp.id);
			void ctx.backgroundTasks.killByOriginCallId(pendingCallId, "client_disconnected").catch(() => {});
		}
	};

	readRequestFrames(socket, (line) => {
		const rpcPromise = handleDaemonRpcLine(ctx, line, writeResponse, socket, unrespondedToolCalls, () => disconnected)
			.catch(() => {})
			.finally(() => {
				ctx.inFlightRpcs.delete(rpcPromise);
			});
		ctx.inFlightRpcs.add(rpcPromise);
	});

	const onDisconnect = () => {
		if (disconnected) return;
		disconnected = true;
		ctx.connections.delete(socket);
		for (const entry of ctx.activeDelegates.values()) {
			if (entry.owner === socket && !entry.controller.signal.aborted) {
				entry.controller.abort("client_disconnected");
			}
		}
		const callIdsToReap = new Set<string>(unrespondedToolCalls.values());
		unrespondedToolCalls.clear();
		for (const [ac, meta] of ctx.inFlightControllers) {
			if (meta.owner === socket) {
				if (!ac.signal.aborted) ac.abort("client_disconnected");
			}
		}
		for (const callId of callIdsToReap) {
			void ctx.backgroundTasks.killByOriginCallId(callId, "client_disconnected").catch(() => {});
		}
	};
	socket.on("close", onDisconnect);
	socket.on("error", onDisconnect);
}

export async function handleDaemonRpcLine(
	ctx: DaemonConnectionContext,
	line: string,
	writeResponse: (resp: ExecdResponse) => void,
	socket?: net.Socket,
	unrespondedToolCalls?: Map<string, string>,
	isDisconnected?: () => boolean,
): Promise<void> {
	let req: ExecdRequest;
	try {
		req = JSON.parse(line) as ExecdRequest;
	} catch {
		writeResponse({ id: "unknown", ok: false, error: { code: "INVALID_JSON", message: "Malformed JSON request" } });
		return;
	}

	const id = typeof req.id === "string" && req.id.length > 0 ? req.id : "unknown";
	const method = typeof req.method === "string" ? req.method : typeof req.op === "string" ? req.op : "";

	if (ctx.isClosing()) {
		writeResponse({ id, ok: false, error: { code: "DAEMON_CLOSING", message: "execd daemon is shutting down" } });
		return;
	}

	if (ctx.authToken !== null && !verifyAuthTokenConstantTime(req.token, ctx.authToken)) {
		writeResponse({ id, ok: false, error: { code: "UNAUTHORIZED", message: "Invalid or missing execd auth token" } });
		return;
	}

	if (method === "executeTool" && unrespondedToolCalls && id !== "unknown") {
		const rawCall =
			req.params && typeof req.params === "object" && !Array.isArray(req.params)
				? (req.params as { call?: unknown }).call
				: undefined;
		if (rawCall && typeof rawCall === "object" && !Array.isArray(rawCall)) {
			const callObj = rawCall as { callId?: unknown; args?: unknown };
			const callId = typeof callObj.callId === "string" ? callObj.callId.trim() : "";
			if (callId && !isExplicitBackgroundToolArgs(callObj.args)) {
				if (isDisconnected?.()) {
					void ctx.backgroundTasks.killByOriginCallId(callId, "client_disconnected").catch(() => {});
					return;
				}
				unrespondedToolCalls.set(id, callId);
			}
		}
	}

	try {
		await dispatchDaemonRpcMethod(ctx.getToolHandlerDeps(), id, method, req.params, writeResponse, socket);
	} catch (err) {
		if (err instanceof RpcValidationError) {
			writeResponse({ id, ok: false, error: { code: err.code, message: err.message, data: err.data } });
			return;
		}
		if (
			err instanceof SandboxUnavailableError ||
			err instanceof BashAdmissionError ||
			err instanceof BackgroundTaskError
		) {
			writeResponse({ id, ok: false, error: { code: err.code, message: err.message } });
			return;
		}
		writeResponse({
			id,
			ok: false,
			error: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
		});
	} finally {
		unrespondedToolCalls?.delete(id);
	}
}
