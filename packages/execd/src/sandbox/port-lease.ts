import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { isManagedWorktreePath, resolveDefaultLocalDataDir, safeRealpathOrResolve } from "../../../platform/src/index.ts";
import { resolveLinkedWorktree } from "../worktree/git-lock.ts";

const FIRST_PORT = 18_100;
const BLOCK_SIZE = 10;
const BLOCK_COUNT = (29_000 - FIRST_PORT) / BLOCK_SIZE;
const IDLE_TTL_MS = 30 * 60_000;

export function preferredPortBlock(root: string): number {
	return createHash("sha256").update(root).digest().readUInt32BE() % BLOCK_COUNT;
}

function probe(port: number, host: string): Promise<boolean> {
	return new Promise((resolve, reject) => {
		const server = net.createServer(socket => socket.destroy());
		server.once("error", (err: NodeJS.ErrnoException) => {
			if (err.code === "EADDRINUSE" || err.code === "EACCES") resolve(false);
			else if (host === "::1" && (err.code === "EAFNOSUPPORT" || err.code === "EADDRNOTAVAIL")) resolve(true);
			else reject(err);
		});
		server.listen({ port, host, exclusive: true }, () => server.close(err => err ? reject(err) : resolve(true)));
	});
}

async function blockAvailable(base: number): Promise<boolean> {
	for (let port = base; port < base + BLOCK_SIZE; port++) {
		if (!await probe(port, "127.0.0.1") || !await probe(port, "::1")) return false;
	}
	return true;
}

interface Entry {
	readonly ready: Promise<number>;
	basePort?: number;
	users: number;
	idleSince: number;
	evictOnRelease?: boolean;
}

export interface WorktreePorts {
	readonly basePort: number;
	readonly env: Record<string, string>;
	readonly release: () => void;
}

/**
 * One registry for all drivers and delegates in this execd. The probes detect
 * existing listeners. The registry protects the gap before a child binds,
 * including when a different worktree hashes to the same block.
 */
export class PortLeaseManager {
	private readonly roots = new Map<string, Entry>();
	private readonly owners = new Map<number, string>();
	private timer?: NodeJS.Timeout;

	async acquire(worktreeRoot: string, explicitPort?: string): Promise<WorktreePorts> {
		const root = fs.realpathSync.native(worktreeRoot);
		let entry = this.roots.get(root);
		if (!entry) {
			entry = { ready: this.reserve(root), users: 0, idleSince: 0 };
			this.roots.set(root, entry);
		}
		entry.users++;
		let basePort: number;
		try {
			basePort = await entry.ready;
			entry.basePort = basePort;
		} catch (err) {
			if (this.roots.get(root) === entry) this.drop(root);
			throw err;
		}
		this.timer ??= setInterval(() => this.sweep(), 60_000).unref();
		let released = false;
		return {
			basePort,
			env: {
				LEAF_PORT: String(basePort),
				LEAF_PORT_RANGE: `${basePort}-${basePort + BLOCK_SIZE - 1}`,
				PORT: explicitPort ?? String(basePort),
			},
			release: () => {
				if (released) return;
				released = true;
				if (--entry.users === 0) {
					entry.idleSince = Date.now();
					if (entry.evictOnRelease) this.drop(root, basePort);
				}
			},
		};
	}

	/** A teardown request can race a probe or a still-running background process. */
	evict(worktreeRoot: string): void {
		const root = safeRealpathOrResolve(worktreeRoot);
		const entry = this.roots.get(root);
		if (!entry) return;
		if (entry.users || entry.basePort === undefined) entry.evictOnRelease = true;
		else this.drop(root, entry.basePort);
	}

	private drop(root: string, base?: number): void {
		if (base !== undefined) this.owners.delete(base);
		this.roots.delete(root);
		if (!this.roots.size) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}

	private async reserve(root: string): Promise<number> {
		const start = preferredPortBlock(root);
		for (let i = 0; i < BLOCK_COUNT; i++) {
			const base = FIRST_PORT + ((start + i) % BLOCK_COUNT) * BLOCK_SIZE;
			const owner = this.owners.get(base);
			if (owner && !this.reclaim(base, owner)) continue;
			// Claim synchronously before the first await, including during retries.
			this.owners.set(base, root);
			let available = false;
			try {
				available = await blockAvailable(base);
				if (available) return base;
			} finally {
				if (!available) this.owners.delete(base);
			}
		}
		throw new Error("No available worktree TCP port range");
	}

	private reclaim(base: number, root: string): boolean {
		const entry = this.roots.get(root);
		if (!entry || entry.users > 0) return false;
		if (Date.now() - entry.idleSince < IDLE_TTL_MS) {
			try {
				if (fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return false;
			} catch {
				// Inaccessibility is not evidence of deletion.
				return false;
			}
		}
		this.drop(root, base);
		return true;
	}

	sweep(): void {
		for (const [base, root] of this.owners) this.reclaim(base, root);
	}
}

export const worktreePorts = new PortLeaseManager();

export async function prepareWorktreePorts(
	worktreeRoot: string, hostEnv: NodeJS.ProcessEnv, explicitPort?: string, allocatePort?: boolean,
): Promise<WorktreePorts | undefined> {
	const root = fs.realpathSync.native(worktreeRoot);
	if (!allocatePort) {
		// All sandboxes have a worktreeRoot, even for commands in a primary checkout.
		const git = fs.lstatSync(path.join(root, ".git"), { throwIfNoEntry: false });
		if (git?.isDirectory()) return;
		const env = hostEnv.LEAF_WORKTREE_BASE_DIR?.trim() ? hostEnv : {
			...hostEnv, LEAF_WORKTREE_BASE_DIR: path.join(resolveDefaultLocalDataDir({ env: hostEnv }), "worktrees"),
		};
		if (!isManagedWorktreePath(root, env) && !(git?.isFile() && await resolveLinkedWorktree(root))) return;
	}
	return worktreePorts.acquire(root, explicitPort);
}
