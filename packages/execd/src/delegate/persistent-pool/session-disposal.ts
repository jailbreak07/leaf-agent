import fs from "node:fs";
import path from "node:path";
import type { RetainedDelegateSession } from "./retention-policy.ts";

export function extractEntryWorkDirs(entry: RetainedDelegateSession): string[] {
	const dirs = new Set<string>();
	let added = false;
	for (const raw of [entry.worktreeRoot, entry.cwd]) {
		const trimmed = typeof raw === "string" ? raw.trim() : "";
		if (trimmed) {
			dirs.add(trimmed);
			added = true;
		}
	}
	if (!added) {
		try {
			const parsed = JSON.parse(entry.key) as unknown;
			if (Array.isArray(parsed)) {
				for (const idx of [3, 4] as const) {
					const raw = typeof parsed[idx] === "string" ? parsed[idx].trim() : "";
					if (raw) dirs.add(raw);
				}
			}
		} catch {
			// Non-JSON custom test key without explicit worktreeRoot/cwd.
		}
	}
	return [...dirs];
}

interface VerifiedWorkDirRecord {
	readonly dir: string;
	readonly hadGitMarker: boolean;
}

function normalizeDirForMatch(rawDir: string, platform: NodeJS.Platform): string {
	const trimmed = rawDir.trim();
	if (!trimmed) return "";
	if (platform === "win32") {
		let normalized = path.win32.normalize(trimmed);
		if (normalized.startsWith("\\\\?\\UNC\\")) {
			normalized = `\\\\${normalized.slice("\\\\?\\UNC\\".length)}`;
		} else if (normalized.startsWith("\\\\?\\")) {
			normalized = normalized.slice("\\\\?\\".length);
		}
		if (process.platform === "win32") {
			try {
				normalized = fs.realpathSync(normalized);
			} catch {
				normalized = path.win32.resolve(normalized);
			}
		} else {
			normalized = path.win32.resolve(normalized);
		}
		return normalized.toLowerCase();
	}
	const resolved = path.posix.resolve(trimmed);
	try {
		return fs.realpathSync(resolved);
	} catch {
		return resolved;
	}
}

function isDirWithinOrEqual(candidateDir: string, targetRoot: string, platform: NodeJS.Platform): boolean {
	const cand = normalizeDirForMatch(candidateDir, platform);
	const root = normalizeDirForMatch(targetRoot, platform);
	if (!cand || !root) return false;
	const pathApi = platform === "win32" ? path.win32 : path.posix;
	const rel = pathApi.relative(root, cand);
	return rel === "" || (!rel.startsWith(`..${pathApi.sep}`) && rel !== ".." && !pathApi.isAbsolute(rel));
}

/** Tracks worktree identity and resource cleanup even after an entry leaves the pool. */
export class SessionDisposal {
	readonly pendingEvictions = new Set<RetainedDelegateSession>();
	private readonly disposedEntries = new WeakSet<RetainedDelegateSession>();
	private readonly verifiedWorkDirs = new WeakMap<RetainedDelegateSession, readonly VerifiedWorkDirRecord[]>();
	private readonly pendingActorDisposals = new Map<string, Set<Promise<void>>>();
	private readonly inFlightWorkDirDisposals = new Map<Promise<void>, readonly string[]>();
	private readonly platform: NodeJS.Platform;
	private readonly onOrphanWorkDirEvict?: (entry: RetainedDelegateSession) => Promise<void> | void;

	constructor(
		platform: NodeJS.Platform,
		onOrphanWorkDirEvict?: (entry: RetainedDelegateSession) => Promise<void> | void,
	) {
		this.platform = platform;
		this.onOrphanWorkDirEvict = onOrphanWorkDirEvict;
	}

	private collectEntryDirsForMatch(entry: RetainedDelegateSession): string[] {
		const dirs = new Set<string>(extractEntryWorkDirs(entry));
		for (const rec of this.verifiedWorkDirs.get(entry) ?? []) {
			if (rec.dir) dirs.add(rec.dir);
		}
		return [...dirs];
	}

	captureVerifiedWorkDirs(entry: RetainedDelegateSession): void {
		if (this.verifiedWorkDirs.has(entry)) return;
		const existing: VerifiedWorkDirRecord[] = [];
		for (const dir of extractEntryWorkDirs(entry)) {
			try {
				if (!fs.existsSync(dir)) continue;
				let hadGitMarker = false;
				try {
					hadGitMarker = fs.existsSync(path.join(dir, ".git"));
				} catch {
					hadGitMarker = false;
				}
				existing.push({ dir, hadGitMarker });
			} catch {
				// Ignore inaccessible path.
			}
		}
		this.verifiedWorkDirs.set(entry, existing);
	}

	hasDeletedWorkDir(entry: RetainedDelegateSession): boolean {
		const records = this.verifiedWorkDirs.get(entry);
		if (!records || records.length === 0) return false;
		return records.some(({ dir, hadGitMarker }) => {
			try {
				if (!fs.existsSync(dir)) return true;
				// On Windows, a held cwd handle can leave an empty top-level worktree shell behind
				// after in-place drain deletes `.git` and internal files; treat the missing `.git`
				// marker as a deleted/invalidated worktree so orphan eviction does not stall for TTL.
				if (hadGitMarker && !fs.existsSync(path.join(dir, ".git"))) return true;
				return false;
			} catch {
				return false;
			}
		});
	}

	matchesWorkDir(entry: RetainedDelegateSession, workDir: string): boolean {
		return this.collectEntryDirsForMatch(entry).some((d) => isDirWithinOrEqual(d, workDir, this.platform));
	}

	pendingForWorkDir(workDir: string): Promise<void>[] {
		const matchingInFlight: Promise<void>[] = [];
		for (const [promise, dirs] of this.inFlightWorkDirDisposals.entries()) {
			if (dirs.some((d) => isDirWithinOrEqual(d, workDir, this.platform))) {
				matchingInFlight.push(promise);
			}
		}
		return matchingInFlight;
	}

	async waitPendingDisposalsForActor(actorId: string): Promise<void> {
		const set = this.pendingActorDisposals.get(actorId);
		if (!set || set.size === 0) return;
		await Promise.allSettled([...set]);
	}

	async disposeEntry(entry: RetainedDelegateSession, opts?: { orphanWorkDir?: boolean }): Promise<void> {
		if (this.disposedEntries.has(entry)) return;
		this.disposedEntries.add(entry);
		this.pendingEvictions.delete(entry);
		entry.inUse = false;
		const actorKey = entry.actorId;
		const runDispose = (async () => {
			await entry.session.seal({ reason: "delegate_pool_evict" }).catch(() => {});
			if (entry.ctxProxyForwarder) {
				const fwd = entry.ctxProxyForwarder;
				entry.ctxProxyForwarder = null;
				await fwd.close().catch(() => {});
			}
			if (entry.retainedDaemonCtxProxy) {
				const proxy = entry.retainedDaemonCtxProxy;
				entry.retainedDaemonCtxProxy = null;
				try { proxy.setExecutionLease(null); } catch { /* ignore */ }
				await proxy.close().catch(() => {});
			}
			if (entry.seededHome) {
				await entry.seededHome.cleanup().catch(() => {});
			}
			const cleanups = entry.onDispose?.splice(0) ?? [];
			for (let i = cleanups.length - 1; i >= 0; i -= 1) {
				await Promise.resolve().then(() => cleanups[i]!()).catch(() => {});
			}
			if (opts?.orphanWorkDir === true && this.onOrphanWorkDirEvict) {
				await Promise.resolve().then(() => this.onOrphanWorkDirEvict!(entry)).catch(() => {});
			}
		})();
		const entryDirs = this.collectEntryDirsForMatch(entry);
		if (entryDirs.length > 0) {
			this.inFlightWorkDirDisposals.set(runDispose, entryDirs);
		}
		let tracked = this.pendingActorDisposals.get(actorKey);
		if (!tracked) {
			tracked = new Set();
			this.pendingActorDisposals.set(actorKey, tracked);
		}
		tracked.add(runDispose);
		try {
			await runDispose;
		} finally {
			this.inFlightWorkDirDisposals.delete(runDispose);
			tracked.delete(runDispose);
			if (tracked.size === 0 && this.pendingActorDisposals.get(actorKey) === tracked) {
				this.pendingActorDisposals.delete(actorKey);
			}
		}
	}
}
