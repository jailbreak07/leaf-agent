// Best-effort lightweight NDJSON RPC notifier to evict idle warm delegate sessions
// holding a worktree `cwd` handle in `leaf-execd` before removing the directory.
// Deliberately avoids importing `../client.ts` or `../daemon.ts` to keep zero circular dependencies.

import crypto from "node:crypto";
import net from "node:net";
import {
	assertRuntimeResource,
	isWindowsNamedPipe,
	normalizeWindowsNamedPipe,
} from "../../../platform/src/index.ts";

export interface ReleaseExecdWorktreeSessionsOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly socketPath?: string;
	readonly authToken?: string;
	readonly timeoutMs?: number;
}

export interface ReleaseExecdWorktreeSessionsResult {
	readonly attempted: boolean;
	readonly ok: boolean;
	readonly evictedImmediate: number;
	readonly markedInUse: number;
	readonly total: number;
}

const DEFAULT_NOTIFY_TIMEOUT_MS = 5_000;

export async function releaseExecdWorktreeSessionsBestEffort(
	worktreePath: string,
	options: ReleaseExecdWorktreeSessionsOptions = {},
): Promise<ReleaseExecdWorktreeSessionsResult> {
	const trimmedPath = worktreePath.trim();
	const env = options.env ?? process.env;
	const rawSock = options.socketPath?.trim() || env.LEAF_EXECD_SOCK?.trim() || "";
	if (!trimmedPath || !rawSock) {
		return { attempted: false, ok: false, evictedImmediate: 0, markedInUse: 0, total: 0 };
	}

	const socketPath = isWindowsNamedPipe(rawSock) ? normalizeWindowsNamedPipe(rawSock) : rawSock;
	try {
		assertRuntimeResource(socketPath, "socket", "client");
	} catch {
		return { attempted: false, ok: false, evictedImmediate: 0, markedInUse: 0, total: 0 };
	}

	const rawToken = options.authToken ?? env.LEAF_EXECD_AUTH_TOKEN;
	const authToken = typeof rawToken === "string" && rawToken.trim().length > 0 ? rawToken.trim() : undefined;
	const timeoutMs =
		typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
			? Math.floor(options.timeoutMs)
			: DEFAULT_NOTIFY_TIMEOUT_MS;
	const reqId = `wt-evict-${crypto.randomBytes(6).toString("hex")}`;

	return new Promise<ReleaseExecdWorktreeSessionsResult>((resolve) => {
		let settled = false;
		let sock: net.Socket | null = null;
		let buffer = "";
		let timer: NodeJS.Timeout | undefined;

		const finish = (result: ReleaseExecdWorktreeSessionsResult) => {
			if (settled) return;
			settled = true;
			if (timer) {
				clearTimeout(timer);
				timer = undefined;
			}
			if (sock && !sock.destroyed) {
				sock.destroy();
			}
			resolve(result);
		};

		timer = setTimeout(() => {
			finish({ attempted: true, ok: false, evictedImmediate: 0, markedInUse: 0, total: 0 });
		}, timeoutMs);
		timer.unref?.();

		try {
			sock = net.createConnection(socketPath);
		} catch {
			finish({ attempted: true, ok: false, evictedImmediate: 0, markedInUse: 0, total: 0 });
			return;
		}
		sock.setEncoding("utf8");

		sock.on("error", () => {
			finish({ attempted: true, ok: false, evictedImmediate: 0, markedInUse: 0, total: 0 });
		});

		sock.on("close", () => {
			finish({ attempted: true, ok: false, evictedImmediate: 0, markedInUse: 0, total: 0 });
		});

		sock.on("connect", () => {
			const payload = {
				id: reqId,
				method: "delegate.evict_worktree",
				...(authToken ? { token: authToken } : {}),
				params: { worktreePath: trimmedPath },
			};
			try {
				sock?.write(`${JSON.stringify(payload)}\n`);
			} catch {
				finish({ attempted: true, ok: false, evictedImmediate: 0, markedInUse: 0, total: 0 });
			}
		});

		sock.on("data", (chunk: string) => {
			buffer += chunk;
			let nlIdx = buffer.indexOf("\n");
			while (nlIdx !== -1) {
				const line = buffer.slice(0, nlIdx).trim();
				buffer = buffer.slice(nlIdx + 1);
				if (line.length > 0) {
					try {
						const parsed = JSON.parse(line) as {
							id?: string;
							ok?: boolean;
							result?: { evictedImmediate?: number; markedInUse?: number; total?: number };
						};
						if (parsed.id === reqId) {
							const evictedImmediate =
								typeof parsed.result?.evictedImmediate === "number" ? parsed.result.evictedImmediate : 0;
							const markedInUse =
								typeof parsed.result?.markedInUse === "number" ? parsed.result.markedInUse : 0;
							const total =
								typeof parsed.result?.total === "number" ? parsed.result.total : evictedImmediate + markedInUse;
							finish({
								attempted: true,
								ok: parsed.ok === true,
								evictedImmediate,
								markedInUse,
								total,
							});
							return;
						}
					} catch {
						// Ignore malformed line and keep waiting until timeout/close.
					}
				}
				nlIdx = buffer.indexOf("\n");
			}
		});
	});
}
