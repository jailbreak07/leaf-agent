// Stable per-pooled-session IPC forwarder for persistent OAR sessions.
// Keeps a constant LEAF_CTX_PROXY_SOCK endpoint bound for the lifetime of a retained OAR child process
// (including across bwrap single-inode `--bind` mounts) while transparently retargeting upstream
// connections to each turn's live RunnerCtxProxy socket.

import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
	assertRuntimeResource,
	resolveIpcClientAddress,
	resolveShortPosixSocketPath,
	ensureShortPrivateSocketDir,
	isWindowsNamedPipe,
	resolveShortPrivateSocketDir,
} from "../../../platform/src/index.ts";

const FORWARDER_DIR_PREFIX = "leaf-fwd";

function allocateForwarderSocketPath(platform: NodeJS.Platform = process.platform): string {
	const token = crypto.randomBytes(12).toString("hex");
	if (platform === "win32") {
		return `\\\\.\\pipe\\leaf-ctx-fwd-${process.pid}-${token}`;
	}
	const basename = `f-${token}.sock`;
	const resolved = resolveShortPrivateSocketDir({
		platform,
		dirPrefix: FORWARDER_DIR_PREFIX,
		suffixBytes: Buffer.byteLength(basename, "utf8"),
		reserveSiblingTemp: true,
		ensure: true,
		dirMode: 0o700,
	});
	return path.join(resolved.dir, basename);
}

/**
 * Lightweight local Unix-socket / Windows-pipe byte-stream forwarder with hot-swappable upstream target.
 * Uses `allowHalfOpen: true` on both server and upstream sockets so half-closed client requests
 * (`sock.write(req); sock.end()`) receive full upstream replies before teardown.
 */
export class PersistentCtxProxyForwarder {
	readonly socketPath: string;
	private targetSocketPath: string | null;
	private server: net.Server | null = null;
	private readonly activeSockets = new Set<net.Socket>();
	private closed = false;

	constructor(initialTargetSocketPath: string | null = null, socketPath?: string) {
		const explicit = socketPath?.trim();
		this.socketPath = explicit && !isWindowsNamedPipe(explicit)
			? resolveShortPosixSocketPath({
				canonical: path.resolve(explicit), shortPrefix: "f", dirPrefix: FORWARDER_DIR_PREFIX,
				reserveSiblingTemp: false,
			}).address
			: explicit || allocateForwarderSocketPath();
		this.targetSocketPath = initialTargetSocketPath?.trim() || null;
	}

	get isClosed(): boolean {
		return this.closed;
	}

	get activeSocketCount(): number {
		return this.activeSockets.size;
	}

	getTarget(): string | null {
		return this.targetSocketPath;
	}

	setTarget(targetSocketPath: string | null): void {
		this.targetSocketPath = targetSocketPath?.trim() || null;
	}

	async start(): Promise<string> {
		assertRuntimeResource(this.socketPath, "socket", "server");
		if (this.server) return this.socketPath;
		this.closed = false;

		const isWinPipe = isWindowsNamedPipe(this.socketPath);
		if (!isWinPipe) {
			ensureShortPrivateSocketDir(path.dirname(this.socketPath), 0o700);
			try {
				fs.unlinkSync(this.socketPath);
			} catch {
				// Socket does not exist yet
			}
		}

		const server = net.createServer({ allowHalfOpen: true }, (clientSocket) =>
			this.handleClient(clientSocket),
		);
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(this.socketPath, () => {
				server.removeListener("error", reject);
				resolve();
			});
		});

		if (!isWinPipe) {
			try {
				fs.chmodSync(this.socketPath, 0o600);
			} catch {
				// Best-effort tightening on non-standard filesystems
			}
		}

		this.server = server;
		return this.socketPath;
	}

	private handleClient(client: net.Socket): void {
		const target = this.targetSocketPath;
		if (this.closed || !target) {
			client.destroy();
			return;
		}
		let endpoint: string;
		try { endpoint = resolveIpcClientAddress(target, "ctx-proxy"); }
		catch { client.destroy(); return; }
		this.activeSockets.add(client);
		const upstream = net.createConnection({ path: endpoint, allowHalfOpen: true });
		this.activeSockets.add(upstream);

		// Propagate errors, half-close FIN, and lifecycle cleanup symmetrically in each direction.
		const wireHalf = (src: net.Socket, dst: net.Socket): void => {
			src.on("error", () => {
				if (!dst.destroyed) dst.destroy();
			});
			src.once("end", () => {
				if (!dst.destroyed && !dst.writableEnded) dst.end();
			});
			src.once("close", (hadError) => {
				this.activeSockets.delete(src);
				if (hadError && !dst.destroyed) {
					dst.destroy();
				} else if (!dst.destroyed && !dst.writableEnded) {
					dst.end();
				}
			});
			src.pipe(dst, { end: false });
		};
		wireHalf(client, upstream);
		wireHalf(upstream, client);
	}

	async close(): Promise<void> {
		if (this.closed) return;
		assertRuntimeResource(this.socketPath, "socket", "server");
		this.closed = true;
		this.targetSocketPath = null;

		for (const sock of [...this.activeSockets]) {
			try {
				sock.destroy();
			} catch {
				// Ignore teardown errors
			}
		}
		this.activeSockets.clear();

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
}
