// Instance lockfile acquisition, stale-lock reclamation, socket probing, staged atomic Unix-socket bind,
// and inode-verified socket/lock teardown for `ExecdDaemon`.

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import {
	assertRuntimeResource,
	isProcessAlive,
	isWindowsNamedPipe,
	probeUnixSocket,
	readProcessIdentity,
} from "../../../platform/src/index.ts";

const EXECD_LOCK_EXCL_FLAGS =
	fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0);
const EXECD_LOCK_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
const CORRUPT_LOCK_GRACE_MS = 1_000;
const activeExecdSocketLocks = new Set<string>();

interface ExecdInstanceLockMeta {
	pid?: unknown;
	startTime?: unknown;
	token?: unknown;
	acquiredAt?: unknown;
}

export interface ExecdInstanceLock {
	lockPath: string;
	dev: bigint;
	ino: bigint;
}

export interface ExecdSocketIdentity {
	dev: bigint;
	ino: bigint;
}

export interface BoundDaemonSocket {
	server: net.Server;
	socketIdentity: ExecdSocketIdentity | null;
}

function makeExecdAddrInUseError(socketPath: string, detail: string): NodeJS.ErrnoException {
	const err = new Error(`Execd IPC endpoint already in use (${detail}): ${socketPath}`) as NodeJS.ErrnoException;
	err.code = "EADDRINUSE";
	return err;
}

function isExecdLockHolderAlive(pid: number, expectedStartTime: unknown): boolean {
	if (!isProcessAlive(pid)) return false;
	if (expectedStartTime !== undefined && expectedStartTime !== null && expectedStartTime !== "") {
		const ident = readProcessIdentity(pid);
		if (ident && ident.startTime !== undefined && ident.startTime !== null) {
			if (String(ident.startTime) !== String(expectedStartTime)) {
				return false;
			}
		}
	}
	return true;
}

export async function acquireExecdInstanceLockAndProbeSocket(
	socketPath: string,
): Promise<ExecdInstanceLock | null> {
	assertRuntimeResource(socketPath, "socket", "server");
	if (isWindowsNamedPipe(socketPath)) {
		const outcome = await probeUnixSocket(socketPath);
		if (outcome === "connected" || outcome === "inconclusive") {
			throw makeExecdAddrInUseError(socketPath, `probe=${outcome}`);
		}
		return null;
	}

	const dir = path.dirname(socketPath);
	await fsp.mkdir(dir, { recursive: true });
	let canonicalDir = dir;
	try {
		canonicalDir = fs.realpathSync(dir);
	} catch {
		canonicalDir = path.resolve(dir);
	}
	const lockPath = `${path.join(canonicalDir, path.basename(socketPath))}.lock`;
	if (activeExecdSocketLocks.has(lockPath)) {
		throw makeExecdAddrInUseError(socketPath, "active lock in current process");
	}

	let acquiredLock: ExecdInstanceLock | null = null;
	for (let attempt = 0; attempt < 6; attempt += 1) {
		if (activeExecdSocketLocks.has(lockPath)) {
			throw makeExecdAddrInUseError(socketPath, "active lock in current process");
		}
		try {
			const fd = fs.openSync(lockPath, EXECD_LOCK_EXCL_FLAGS, 0o600);
			try {
				const selfIdent = readProcessIdentity(process.pid);
				const payload = JSON.stringify({
					pid: process.pid,
					startTime: selfIdent?.startTime ?? null,
					token: crypto.randomBytes(8).toString("hex"),
					acquiredAt: Date.now(),
				});
				fs.writeFileSync(fd, `${payload}\n`, "utf8");
				const fstat = fs.fstatSync(fd, { bigint: true });
				acquiredLock = { lockPath, dev: fstat.dev, ino: fstat.ino };
				activeExecdSocketLocks.add(lockPath);
			} finally {
				try {
					fs.closeSync(fd);
				} catch {
					// ignore close error
				}
			}
			break;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code !== "EEXIST") throw err;
			if (activeExecdSocketLocks.has(lockPath)) {
				throw makeExecdAddrInUseError(socketPath, "active lock in current process");
			}
			let stat: fs.BigIntStats;
			try {
				stat = fs.lstatSync(lockPath, { bigint: true });
			} catch (statErr) {
				if ((statErr as NodeJS.ErrnoException)?.code === "ENOENT") continue;
				throw statErr;
			}
			if (stat.isSymbolicLink() || !stat.isFile()) {
				throw new Error(`Refusing to overwrite non-regular execd lock file: ${lockPath}`);
			}
			let raw = "";
			let readOk = false;
			try {
				const rfd = fs.openSync(lockPath, EXECD_LOCK_READ_FLAGS);
				try {
					const rfstat = fs.fstatSync(rfd, { bigint: true });
					if (rfstat.isFile() && rfstat.dev === stat.dev && rfstat.ino === stat.ino) {
						const buf = Buffer.allocUnsafe(2048);
						const bytesRead = fs.readSync(rfd, buf, 0, buf.length, 0);
						raw = buf.subarray(0, bytesRead).toString("utf8");
						readOk = true;
					}
				} finally {
					try {
						fs.closeSync(rfd);
					} catch {
						// ignore
					}
				}
			} catch (readErr) {
				if ((readErr as NodeJS.ErrnoException)?.code === "ENOENT") continue;
			}

			let meta: ExecdInstanceLockMeta | null = null;
			if (readOk && raw.trim().length > 0) {
				try {
					const parsed = JSON.parse(raw) as unknown;
					if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
						meta = parsed as ExecdInstanceLockMeta;
					}
				} catch {
					meta = null;
				}
			}

			const holderPid =
				typeof meta?.pid === "number" && Number.isInteger(meta.pid) && meta.pid > 0
					? meta.pid
					: null;
			if (holderPid !== null) {
				if (isExecdLockHolderAlive(holderPid, meta?.startTime)) {
					throw makeExecdAddrInUseError(socketPath, `lock held by live pid ${holderPid}`);
				}
			} else {
				const ageMs = Date.now() - Number(stat.mtimeMs);
				if (ageMs < CORRUPT_LOCK_GRACE_MS) {
					if (attempt < 5) {
						await new Promise((r) => setTimeout(r, 40));
						continue;
					}
					throw makeExecdAddrInUseError(socketPath, "lock file currently being initialized");
				}
			}

			// Stale lock from a dead process or expired corrupt lock: verify inode before unlinking.
			try {
				const cur = fs.lstatSync(lockPath, { bigint: true });
				if (cur.isFile() && !cur.isSymbolicLink() && cur.dev === stat.dev && cur.ino === stat.ino) {
					fs.unlinkSync(lockPath);
				}
			} catch (unlinkErr) {
				if ((unlinkErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
					throw unlinkErr;
				}
			}
		}
	}

	if (!acquiredLock) {
		throw makeExecdAddrInUseError(socketPath, "unable to acquire execd instance lock");
	}

	try {
		let existingStat: fs.Stats | null = null;
		try {
			existingStat = fs.lstatSync(socketPath);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code !== "ENOENT" && code !== "ENOTDIR") {
				throw err;
			}
		}
		if (existingStat) {
			if (existingStat.isDirectory() || existingStat.isSymbolicLink()) {
				throw new Error(`Refusing to overwrite directory or symlink at socket path: ${socketPath}`);
			}
			if (existingStat.isSocket()) {
				const outcome = await probeUnixSocket(socketPath);
				if (outcome === "connected" || outcome === "inconclusive") {
					throw makeExecdAddrInUseError(socketPath, `socket probe ${outcome}`);
				}
			}
		}
		return acquiredLock;
	} catch (err) {
		releaseExecdInstanceLock(acquiredLock);
		throw err;
	}
}

export function releaseExecdInstanceLock(owned: ExecdInstanceLock | null): void {
	if (!owned) return;
	activeExecdSocketLocks.delete(owned.lockPath);
	try {
		const cur = fs.lstatSync(owned.lockPath, { bigint: true });
		if (cur.isFile() && !cur.isSymbolicLink() && cur.dev === owned.dev && cur.ino === owned.ino) {
			fs.unlinkSync(owned.lockPath);
		}
	} catch {
		// Ignore ENOENT if already removed.
	}
}

export function unlinkOwnedExecdSocketIfMatching(
	socketPath: string,
	owned: ExecdSocketIdentity | null,
): void {
	if (!owned || isWindowsNamedPipe(socketPath)) return;
	try {
		const current = fs.lstatSync(socketPath, { bigint: true });
		if (current.dev === owned.dev && current.ino === owned.ino) {
			fs.unlinkSync(socketPath);
		}
	} catch {
		// Ignore ENOENT if already removed or replaced.
	}
}

export async function bindDaemonServerSocket(params: {
	socketPath: string;
	socketMode: number;
	onConnection: (socket: net.Socket) => void;
}): Promise<BoundDaemonSocket> {
	const { socketPath, socketMode, onConnection } = params;
	const isWinPipe = isWindowsNamedPipe(socketPath);
	let listenTarget = socketPath;
	let stagedBindPath: string | null = null;
	if (!isWinPipe) {
		const dir = path.dirname(socketPath);
		await fsp.mkdir(dir, { recursive: true });
		// Bind to a private sibling path first so Node's `net.Server.close()` can NEVER
		// unlink `socketPath` (which may belong to a replacement daemon by the time we close).
		for (let i = 0; i < 4; i += 1) {
			const candidate = path.join(dir, `.e${crypto.randomBytes(4).toString("hex")}`);
			if (candidate !== socketPath) {
				stagedBindPath = candidate;
				listenTarget = candidate;
				break;
			}
		}
	}

	const server = net.createServer(onConnection);
	let socketIdentity: ExecdSocketIdentity | null = null;

	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(listenTarget, () => {
				server.removeListener("error", reject);
				resolve();
			});
		});
		if (!isWinPipe) {
			fs.chmodSync(listenTarget, socketMode);
			const st = fs.lstatSync(listenTarget, { bigint: true });
			if (stagedBindPath) {
				fs.renameSync(stagedBindPath, socketPath);
				stagedBindPath = null;
			}
			socketIdentity = { dev: st.dev, ino: st.ino };
		}
		return { server, socketIdentity };
	} catch (err) {
		unlinkOwnedExecdSocketIfMatching(socketPath, socketIdentity);
		if (stagedBindPath) {
			try {
				fs.unlinkSync(stagedBindPath);
			} catch {
				// Ignore ENOENT
			}
		}
		try {
			server.close();
		} catch {
			// Ignore close error
		}
		throw err;
	}
}
