// Persistent OAR session retention pool for execd DelegateAdapter.
// Keyed by actor, provider, runtime, worktree, cwd, security policy, args, seed home, auth digest, and proxy
// with an in-use checkout lock so concurrent same-key turns never collide on one live session.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { HarnessSessionKernel, SeededHomeHandle } from "../../../harness/src/index.ts";
import type { WorkerCapabilityProxy } from "../capability/ctx-proxy.ts";
import type { PersistentCtxProxyForwarder } from "./ctx-proxy-forwarder.ts";

export interface RetainedDelegateSession {
	readonly key: string;
	readonly actorId: string;
	readonly provider: string;
	readonly worktreeRoot?: string;
	readonly cwd?: string;
	readonly session: HarnessSessionKernel;
	readonly seededHome: SeededHomeHandle | null;
	/** Spawned child PID (from `onChildSpawn`) retained across warm turns for fallback teardown if seal stalls. */
	childPid?: number | null;
	ctxProxyForwarder?: PersistentCtxProxyForwarder | null;
	/** Daemon-owned capability proxy retained with this persistent session; rebound & cleared per turn (R6-P0-1). */
	retainedDaemonCtxProxy?: WorkerCapabilityProxy | null;
	/** Persisted SQLite session watermark last confirmed committed for this pooled process (R81 P0). */
	persistedSessionWatermark?: string | null;
	/** Run ID of the turn that last retained this pooled entry (guards stale post-commit watermark updates). */
	lastRetainedRunId?: string | null;
	lastUsedAt: number;
	inUse?: boolean;
	evictOnRelease?: boolean;
	onDispose?: Array<() => Promise<void> | void>;
}

interface PersistentDelegateKeyParams {
	readonly actorId: string;
	readonly provider: string;
	readonly runtimeId?: string;
	readonly worktreeRoot: string;
	readonly cwd?: string;
	readonly sandboxMode: string;
	readonly sandboxDriverMode?: string;
	readonly permissionMode?: string;
	readonly interactionMode: string;
	readonly bin: string;
	readonly model?: string;
	readonly effort?: string;
	readonly goals?: boolean;
	readonly subagents?: boolean;
	/** Logical capability-proxy scope identity (stable across turns; never an ephemeral per-turn socket path). */
	readonly ctxProxyKey?: string;
	/** Ephemeral per-turn proxy socket path; normalized to presence-only when `ctxProxyKey` is omitted. */
	readonly ctxProxySock?: string;
	readonly extraArgs?: readonly string[];
	readonly seedHomeDir?: string;
	readonly credentialHash?: string | null;
	readonly reauthEpoch?: number | null;
	readonly writeScope?: readonly string[];
	readonly rwBinds?: readonly string[];
	readonly roBinds?: readonly string[];
	readonly denyRead?: readonly string[];
	readonly denyWrite?: readonly string[];
	readonly allowGitConfig?: boolean;
	readonly allowNetwork?: boolean;
	readonly upstreamProxyUrl?: string;
	readonly noProxy?: string;
	readonly port?: string;
	readonly delegateAuthEnv?: Readonly<Record<string, string>>;
}

function normalizePersistentProxyKey(ctxProxyKey?: string, ctxProxySock?: string): string {
	const explicit = ctxProxyKey?.trim();
	if (explicit) return explicit;
	return ctxProxySock?.trim() ? "forwarded-ctx-proxy" : "";
}

function normalizeSortedPolicyPaths(paths?: readonly string[]): string[] {
	if (!paths || paths.length === 0) return [];
	return [...new Set(paths.map((entry) => entry.trim()).filter((entry) => entry.length > 0))].sort();
}

function digestDelegateAuthEnv(authEnv?: Readonly<Record<string, string>>): string {
	if (!authEnv) return "";
	const entries = Object.entries(authEnv)
		.filter(([, v]) => typeof v === "string" && v.length > 0)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	if (entries.length === 0) return "";
	return crypto.createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

export function buildPersistentDelegateKey(p: PersistentDelegateKeyParams): string {
	return JSON.stringify([
		p.actorId.trim(),
		p.provider.trim().toLowerCase(),
		p.runtimeId?.trim() ?? "",
		p.worktreeRoot,
		p.cwd ?? p.worktreeRoot,
		p.sandboxMode,
		p.sandboxDriverMode?.trim().toLowerCase() ?? "",
		p.permissionMode ?? "",
		p.interactionMode,
		p.bin,
		p.model?.trim() ?? "",
		p.effort?.trim() ?? "",
		p.goals === true ? "goals:1" : "",
		p.subagents === true ? "subagents:1" : p.subagents === false ? "subagents:0" : "",
		normalizePersistentProxyKey(p.ctxProxyKey, p.ctxProxySock),
		p.extraArgs ? [...p.extraArgs] : [],
		p.seedHomeDir?.trim() ?? "",
		p.writeScope !== undefined ? [...p.writeScope] : null,
		normalizeSortedPolicyPaths(p.rwBinds),
		normalizeSortedPolicyPaths(p.roBinds),
		normalizeSortedPolicyPaths(p.denyRead),
		normalizeSortedPolicyPaths(p.denyWrite),
		p.allowGitConfig === true,
		p.allowNetwork === true ? "net:1" : p.allowNetwork === false ? "net:0" : "",
		p.upstreamProxyUrl?.trim() ?? "",
		p.noProxy !== undefined ? p.noProxy.trim() : null,
		digestDelegateAuthEnv(p.delegateAuthEnv),
		p.credentialHash ?? null, p.reauthEpoch ?? null,
		...(p.port !== undefined ? [p.port] : []),
	]);
}

interface CheckoutReusableOptions {
	readonly conversationId?: string | null;
	readonly forceFreshSession?: boolean;
	readonly persistedSessionWatermark?: string | null;
}

function normPoolWatermark(v: string | null | undefined): string | null {
	if (typeof v !== "string") return null;
	const t = v.trim();
	return t.length > 0 ? t : null;
}

export const DEFAULT_IDLE_TTL_MS = 5 * 60_000;
export const DEFAULT_MAX_SESSIONS = 8;

interface PersistentDelegateSessionPoolOptions {
	readonly idleTtlMs?: number;
	readonly maxSessions?: number;
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
	/** Invoked after disposing a pooled session whose previously-existing worktree/cwd disappeared on disk. */
	readonly onOrphanWorkDirEvict?: (entry: RetainedDelegateSession) => Promise<void> | void;
}

export function resolvePersistentPoolIdleTtlMs(
	env: NodeJS.ProcessEnv = process.env,
	explicit?: number,
): number {
	if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
		return Math.max(1_000, Math.floor(explicit));
	}
	const raw = env.LEAF_EXECD_DELEGATE_POOL_IDLE_TTL_MS?.trim();
	if (raw) {
		const parsed = Number.parseInt(raw, 10);
		if (Number.isFinite(parsed) && parsed > 0) {
			return Math.max(1_000, parsed);
		}
	}
	return DEFAULT_IDLE_TTL_MS;
}

export function resolvePersistentPoolMaxSessions(
	env: NodeJS.ProcessEnv = process.env,
	explicit?: number,
): number {
	if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
		return Math.max(1, Math.floor(explicit));
	}
	const raw = env.LEAF_EXECD_DELEGATE_POOL_MAX_SESSIONS?.trim();
	if (raw) {
		const parsed = Number.parseInt(raw, 10);
		if (Number.isFinite(parsed) && parsed > 0) {
			return Math.max(1, parsed);
		}
	}
	return DEFAULT_MAX_SESSIONS;
}

function extractEntryWorkDirs(entry: RetainedDelegateSession): string[] {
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

export class PersistentDelegateSessionPool {
	private readonly sessions = new Map<string, RetainedDelegateSession>();
	private readonly pendingEvictions = new Set<RetainedDelegateSession>();
	private readonly disposedEntries = new WeakSet<RetainedDelegateSession>();
	private readonly verifiedWorkDirs = new WeakMap<RetainedDelegateSession, readonly VerifiedWorkDirRecord[]>();
	private readonly pendingActorDisposals = new Map<string, Set<Promise<void>>>();
	private readonly inFlightWorkDirDisposals = new Map<Promise<void>, readonly string[]>();
	private readonly idleTtlMsLimit: number;
	private readonly maxSessionsLimit: number;
	private readonly platform: NodeJS.Platform;
	private readonly onOrphanWorkDirEvict?: (entry: RetainedDelegateSession) => Promise<void> | void;
	private sweepTimer: ReturnType<typeof setInterval> | null = null;

	constructor(
		idleTtlMsOrOptions?: number | PersistentDelegateSessionPoolOptions,
		maxSessions?: number,
	) {
		if (typeof idleTtlMsOrOptions === "object" && idleTtlMsOrOptions !== null) {
			this.idleTtlMsLimit = resolvePersistentPoolIdleTtlMs(
				idleTtlMsOrOptions.env,
				idleTtlMsOrOptions.idleTtlMs,
			);
			this.maxSessionsLimit = resolvePersistentPoolMaxSessions(
				idleTtlMsOrOptions.env,
				idleTtlMsOrOptions.maxSessions ?? maxSessions,
			);
			this.platform = idleTtlMsOrOptions.platform ?? process.platform;
			this.onOrphanWorkDirEvict = idleTtlMsOrOptions.onOrphanWorkDirEvict;
		} else {
			this.idleTtlMsLimit = resolvePersistentPoolIdleTtlMs(process.env, idleTtlMsOrOptions);
			this.maxSessionsLimit = resolvePersistentPoolMaxSessions(process.env, maxSessions);
			this.platform = process.platform;
		}
	}

	get size(): number {
		return this.sessions.size;
	}

	get idleSize(): number {
		let count = 0;
		for (const candidate of this.sessions.values()) {
			if (candidate.inUse) continue;
			const status = candidate.session.status().value;
			if (
				candidate.session.isSealed ||
				status.state === "exited" ||
				status.state === "running" ||
				status.activeBackgroundTasks > 0 ||
				candidate.ctxProxyForwarder?.isClosed === true ||
				candidate.retainedDaemonCtxProxy?.isClosed === true
			) {
				continue;
			}
			count += 1;
		}
		return count;
	}

	get idleTtlMs(): number {
		return this.idleTtlMsLimit;
	}

	get maxSessions(): number {
		return this.maxSessionsLimit;
	}

	/**
	 * Returns all persistent HOME directories currently retained by warm pooled sessions
	 * so periodic HOME GC never evicts an active warm session's HOME directory.
	 */
	getRetainedPersistentHomeDirs(): string[] {
		const dirs: string[] = [];
		for (const entry of this.sessions.values()) {
			if (entry.seededHome?.mode === "persistent" && entry.seededHome.homeDir) {
				dirs.push(entry.seededHome.homeDir);
			}
		}
		return dirs;
	}

	/**
	 * Returns all worktree/cwd directories currently retained by warm pooled sessions
	 * so worktree GC never deletes an in-use warm OAR session's working directory.
	 */
	getRetainedWorkDirs(): string[] {
		const dirs = new Set<string>();
		for (const entry of this.sessions.values()) {
			for (const dir of extractEntryWorkDirs(entry)) {
				dirs.add(dir);
			}
		}
		return [...dirs];
	}

	private collectEntryDirsForMatch(entry: RetainedDelegateSession): string[] {
		const dirs = new Set<string>(extractEntryWorkDirs(entry));
		for (const rec of this.verifiedWorkDirs.get(entry) ?? []) {
			if (rec.dir) dirs.add(rec.dir);
		}
		return [...dirs];
	}

	private captureVerifiedWorkDirs(entry: RetainedDelegateSession): void {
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

	private hasDeletedWorkDir(entry: RetainedDelegateSession): boolean {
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

	private ensureSweepTimer(): void {
		if (this.sweepTimer || this.sessions.size === 0) return;
		const intervalMs = Math.min(60_000, Math.max(1_000, Math.floor(this.idleTtlMsLimit / 4)));
		this.sweepTimer = setInterval(() => {
			void this.sweepIdle();
		}, intervalMs);
		this.sweepTimer.unref?.();
	}

	private stopSweepTimerIfEmpty(): void {
		if (this.sessions.size === 0 && this.sweepTimer) {
			clearInterval(this.sweepTimer);
			this.sweepTimer = null;
		}
	}

	/** Atomically checks out an idle reusable session and marks `inUse = true` to prevent concurrent turn collisions. */
	checkoutReusable(key: string, opts?: CheckoutReusableOptions): RetainedDelegateSession | null {
		const entry = this.sessions.get(key);
		if (!entry || entry.inUse) return null;
		const workDirDeleted = this.hasDeletedWorkDir(entry);
		if (
			workDirDeleted ||
			entry.session.isSealed ||
			entry.session.status().value.state === "exited" ||
			entry.ctxProxyForwarder?.isClosed === true ||
			entry.retainedDaemonCtxProxy?.isClosed === true
		) {
			this.sessions.delete(key);
			void this.disposeEntry(entry, workDirDeleted ? { orphanWorkDir: true } : undefined);
			this.stopSweepTimerIfEmpty();
			return null;
		}
		if (opts?.forceFreshSession === true || opts?.conversationId === null) {
			this.sessions.delete(key);
			void this.disposeEntry(entry);
			this.stopSweepTimerIfEmpty();
			return null;
		}
		// R81 P0-R2: Fail-closed ALWAYS — missing, empty, or mismatched persistedSessionWatermark
		// MUST reject warm reuse and evict the pooled process.
		const reqWatermark = normPoolWatermark(opts?.persistedSessionWatermark);
		const entryWatermark = normPoolWatermark(entry.persistedSessionWatermark);
		if (reqWatermark === null || entryWatermark === null || entryWatermark !== reqWatermark) {
			this.sessions.delete(key);
			void this.disposeEntry(entry);
			this.stopSweepTimerIfEmpty();
			return null;
		}
		if (typeof opts?.conversationId === "string" && opts.conversationId.trim()) {
			const expected = opts.conversationId.trim();
			const actual = entry.session.externalSessionId?.trim() ?? "";
			if (actual !== expected) return null;
		}
		entry.inUse = true;
		entry.lastUsedAt = Date.now();
		this.sessions.delete(key);
		this.sessions.set(key, entry);
		return entry;
	}

	getReusable(key: string, opts?: CheckoutReusableOptions): RetainedDelegateSession | null {
		return this.checkoutReusable(key, opts);
	}

	/**
	 * Records the post-commit SQLite watermark on an idle retained session, or advances it via
	 * strict CAS (`expectedPreviousWatermark`) after a proven zero-CLI-touch empty claim/release.
	 *
	 * - Normal post-commit mode (`expectedPreviousWatermark === undefined`): MUST supply both
	 *   exact `retentionKey` AND `runId` matching the retained entry (rejects actor-only writes).
	 * - Empty-claim CAS mode (`expectedPreviousWatermark !== undefined`): MUST supply non-empty
	 *   `expectedPreviousWatermark` AND non-empty `watermark`, matching an idle entry's current watermark.
	 */
	commitSessionWatermark(params: {
		readonly actorId: string;
		readonly retentionKey?: string;
		readonly runId?: string;
		readonly expectedPreviousWatermark?: string | null;
		readonly watermark: string | null;
	}): boolean {
		const actorId = typeof params.actorId === "string" ? params.actorId.trim() : "";
		if (!actorId) return false;
		const retentionKey = typeof params.retentionKey === "string" && params.retentionKey.length > 0 ? params.retentionKey : null;
		const runId = typeof params.runId === "string" && params.runId.trim() ? params.runId.trim() : null;
		const hasCas = params.expectedPreviousWatermark !== undefined;

		if (hasCas) {
			// Reject mixed-mode calls (CAS empty-claim advance must not carry normal-mode runId).
			if (runId !== null) return false;
			const expectedPrev = normPoolWatermark(params.expectedPreviousWatermark);
			const nextWm = normPoolWatermark(params.watermark);
			if (expectedPrev === null || nextWm === null) return false;
			let entry: RetainedDelegateSession | undefined;
			if (retentionKey !== null) {
				const candidate = this.sessions.get(retentionKey);
				if (candidate && candidate.actorId === actorId && !candidate.inUse) {
					entry = candidate;
				}
			} else {
				for (const candidate of this.sessions.values()) {
					if (candidate.actorId !== actorId || candidate.inUse) continue;
					if (normPoolWatermark(candidate.persistedSessionWatermark) === expectedPrev) {
						entry = candidate;
						break;
					}
				}
			}
			if (!entry) return false;
			if (entry.session.isSealed || entry.session.status().value.state === "exited") return false;
			if (normPoolWatermark(entry.persistedSessionWatermark) !== expectedPrev) return false;
			entry.persistedSessionWatermark = nextWm;
			return true;
		}

		// Normal post-commit mode: require BOTH retentionKey and runId (no actor-only overwrite).
		if (retentionKey === null || runId === null) return false;
		const entry = this.sessions.get(retentionKey);
		if (!entry || entry.actorId !== actorId || entry.inUse) return false;
		if (entry.session.isSealed || entry.session.status().value.state === "exited") return false;
		if (!entry.lastRetainedRunId || entry.lastRetainedRunId !== runId) return false;
		entry.persistedSessionWatermark = normPoolWatermark(params.watermark);
		return true;
	}

	/**
	 * Precisely evicts idle pooled session(s) for `actorId` belonging to a stale generation
	 * (matched by `retentionKey + runId` OR `expectedPreviousWatermark`) without disturbing
	 * active turns or newer generations.
	 */
	async evictStaleSession(params: {
		readonly actorId: string;
		readonly retentionKey?: string;
		readonly runId?: string;
		readonly expectedPreviousWatermark?: string | null;
	}): Promise<number> {
		const actorId = typeof params.actorId === "string" ? params.actorId.trim() : "";
		if (!actorId) return 0;
		const retentionKey = typeof params.retentionKey === "string" && params.retentionKey.length > 0 ? params.retentionKey : null;
		const runId = typeof params.runId === "string" && params.runId.trim() ? params.runId.trim() : null;
		const expectedPrev = normPoolWatermark(params.expectedPreviousWatermark);

		const toDispose: RetainedDelegateSession[] = [];
		if (retentionKey !== null && runId !== null) {
			const candidate = this.sessions.get(retentionKey);
			if (candidate && candidate.actorId === actorId && !candidate.inUse && candidate.lastRetainedRunId === runId) {
				this.sessions.delete(retentionKey);
				this.pendingEvictions.delete(candidate);
				toDispose.push(candidate);
			}
		} else if (expectedPrev !== null) {
			for (const [k, candidate] of [...this.sessions.entries()]) {
				if (candidate.actorId !== actorId || candidate.inUse) continue;
				const wm = normPoolWatermark(candidate.persistedSessionWatermark);
				if (wm === expectedPrev) {
					this.sessions.delete(k);
					this.pendingEvictions.delete(candidate);
					toDispose.push(candidate);
				}
			}
		}
		if (toDispose.length > 0) {
			this.stopSweepTimerIfEmpty();
			await Promise.allSettled(toDispose.map((e) => this.disposeEntry(e)));
		}
		return toDispose.length;
	}

	private markEntryIdle(entry: RetainedDelegateSession): void {
		if (entry.retainedDaemonCtxProxy) {
			try { entry.retainedDaemonCtxProxy.setExecutionLease(null); } catch { /* ignore */ }
		}
		entry.inUse = false;
		entry.lastUsedAt = Date.now();
	}

	private detachPendingEviction(entry: RetainedDelegateSession): boolean {
		if (!entry.evictOnRelease && !this.pendingEvictions.has(entry)) return false;
		this.pendingEvictions.delete(entry);
		if (this.sessions.get(entry.key) === entry) {
			this.sessions.delete(entry.key);
			this.stopSweepTimerIfEmpty();
		}
		return true;
	}

	checkin(entry: RetainedDelegateSession): void {
		this.markEntryIdle(entry);
		if (this.detachPendingEviction(entry)) {
			void this.disposeEntry(entry);
			return;
		}
		if (this.sessions.get(entry.key) === entry) {
			this.sessions.delete(entry.key);
			this.sessions.set(entry.key, entry);
		}
		if (this.sessions.size > this.maxSessionsLimit) {
			void this.evictOverCapacity(entry);
		}
	}

	async retain(entry: RetainedDelegateSession): Promise<void> {
		if (this.detachPendingEviction(entry)) {
			await this.disposeEntry(entry);
			return;
		}
		const existing = this.sessions.get(entry.key);
		if (existing && existing.session !== entry.session) {
			if (!existing.inUse) {
				this.sessions.delete(entry.key);
				await this.disposeEntry(existing);
			} else {
				// Another turn holds the pooled slot for this key; seal this secondary session rather than colliding.
				await this.disposeEntry(entry);
				return;
			}
		}
		// Close any superseded idle session for the same actorId (including across providers) with a different key.
		for (const [k, other] of [...this.sessions.entries()]) {
			if (k !== entry.key && !other.inUse && other.actorId === entry.actorId) {
				this.sessions.delete(k);
				await this.disposeEntry(other);
			}
		}
		this.markEntryIdle(entry);
		this.captureVerifiedWorkDirs(entry);
		this.sessions.delete(entry.key);
		this.sessions.set(entry.key, entry);
		this.ensureSweepTimer();
		if (this.sessions.size > this.maxSessionsLimit) {
			await this.evictOverCapacity(entry);
		}
	}

	private async evictOverCapacity(protectEntry?: RetainedDelegateSession): Promise<number> {
		if (this.sessions.size <= this.maxSessionsLimit) return 0;
		const toEvict: Array<{ entry: RetainedDelegateSession; orphanWorkDir: boolean }> = [];
		const idleCandidates: Array<{ key: string; entry: RetainedDelegateSession; order: number }> = [];
		let protectedIdleCount = 0;
		let order = 0;
		for (const [k, candidate] of this.sessions.entries()) {
			order += 1;
			if (candidate.inUse) continue;
			const status = candidate.session.status().value;
			if (candidate === protectEntry) {
				if (
					!candidate.session.isSealed &&
					status.state !== "exited" &&
					status.state !== "running" &&
					status.activeBackgroundTasks === 0 &&
					candidate.ctxProxyForwarder?.isClosed !== true &&
					candidate.retainedDaemonCtxProxy?.isClosed !== true
				) {
					protectedIdleCount += 1;
				}
				continue;
			}
			if (
				candidate.session.isSealed ||
				status.state === "exited" ||
				candidate.ctxProxyForwarder?.isClosed === true ||
				candidate.retainedDaemonCtxProxy?.isClosed === true
			) {
				this.sessions.delete(k);
				this.pendingEvictions.delete(candidate);
				toEvict.push({ entry: candidate, orphanWorkDir: false });
				continue;
			}
			if (status.state === "running" || status.activeBackgroundTasks > 0) continue;
			if (this.hasDeletedWorkDir(candidate)) {
				this.sessions.delete(k);
				this.pendingEvictions.delete(candidate);
				toEvict.push({ entry: candidate, orphanWorkDir: true });
				continue;
			}
			idleCandidates.push({ key: k, entry: candidate, order });
		}
		let overflow = idleCandidates.length + protectedIdleCount - this.maxSessionsLimit;
		if (overflow > 0 && idleCandidates.length > 0) {
			idleCandidates.sort((a, b) => a.entry.lastUsedAt - b.entry.lastUsedAt || a.order - b.order);
			for (const item of idleCandidates) {
				if (overflow <= 0) break;
				if (this.sessions.get(item.key) !== item.entry || item.entry.inUse) continue;
				this.sessions.delete(item.key);
				this.pendingEvictions.delete(item.entry);
				toEvict.push({ entry: item.entry, orphanWorkDir: false });
				overflow -= 1;
			}
		}
		if (toEvict.length > 0) {
			await Promise.allSettled(
				toEvict.map(({ entry, orphanWorkDir }) => this.disposeEntry(entry, orphanWorkDir ? { orphanWorkDir: true } : undefined)),
			);
			this.stopSweepTimerIfEmpty();
		}
		return toEvict.length;
	}

	async waitPendingDisposalsForActor(actorId: string): Promise<void> {
		const set = this.pendingActorDisposals.get(actorId);
		if (!set || set.size === 0) return;
		await Promise.allSettled([...set]);
	}

	private async evictIdleForActorMatching(
		actorId: string,
		excludeKey?: string,
		provider?: string,
	): Promise<number> {
		let evicted = 0;
		for (const [k, other] of [...this.sessions.entries()]) {
			if (
				k !== excludeKey &&
				!other.inUse &&
				other.actorId === actorId &&
				(provider === undefined || other.provider === provider)
			) {
				this.sessions.delete(k);
				this.pendingEvictions.delete(other);
				await this.disposeEntry(other);
				evicted += 1;
			}
		}
		await this.waitPendingDisposalsForActor(actorId);
		if (evicted > 0) this.stopSweepTimerIfEmpty();
		return evicted;
	}

	/**
	 * Closes all idle retained sessions for `actorId` across ALL providers (optionally excluding `excludeKey`)
	 * and awaits any in-flight asynchronous disposals for that actor before a cold open.
	 */
	async evictIdleForActor(actorId: string, excludeKey?: string): Promise<number> {
		return this.evictIdleForActorMatching(actorId, excludeKey);
	}

	/**
	 * Closes all idle retained sessions for `(actorId, provider)` (optionally excluding `excludeKey`)
	 * BEFORE a cold `driver.open` so superseded `codex app-server` processes release their
	 * `<CODEX_HOME>/thread-writer-locks/<tid>.lock` before `thread/resume` runs.
	 */
	async evictIdleForActorProvider(actorId: string, provider: string, excludeKey?: string): Promise<number> {
		return this.evictIdleForActorMatching(actorId, excludeKey, provider);
	}

	/**
	 * Atomically detaches all idle retained sessions bound to a re-authenticated runtime slot (`runtimeId`)
	 * and marks in-use sessions `evictOnRelease = true` synchronously before awaiting disposal in parallel,
	 * so concurrent checkouts/retains can never slip past or be mistakenly deleted.
	 */
	async evictForRuntime(
		runtimeId: string,
		provider?: string,
	): Promise<{ readonly evictedImmediate: number; readonly markedInUse: number; readonly total: number }> {
		const targetRuntime = runtimeId.trim();
		if (!targetRuntime) return { evictedImmediate: 0, markedInUse: 0, total: 0 };
		const targetProvider = provider?.trim().toLowerCase() ?? null;
		const toDispose: RetainedDelegateSession[] = [];
		let markedInUse = 0;

		for (const [k, entry] of this.sessions.entries()) {
			const entryProvider = entry.provider.trim().toLowerCase();
			if (targetProvider && entryProvider !== targetProvider) continue;
			try {
				const parsed = JSON.parse(k) as unknown;
				if (!Array.isArray(parsed) || typeof parsed[2] !== "string") continue;
				// The empty key selects the host HOME. Only for eviction it denotes <provider>:default.
				const keyRuntime = parsed[2].trim() || `${entryProvider}:default`;
				if (keyRuntime !== targetRuntime) continue;
			} catch {
				continue;
			}
			if (entry.inUse) {
				entry.evictOnRelease = true;
				markedInUse += 1;
			} else {
				this.sessions.delete(k);
				this.pendingEvictions.delete(entry);
				toDispose.push(entry);
			}
		}

		if (toDispose.length > 0) {
			this.stopSweepTimerIfEmpty();
			await Promise.allSettled(toDispose.map((entry) => this.disposeEntry(entry)));
		}
		return {
			evictedImmediate: toDispose.length,
			markedInUse,
			total: toDispose.length + markedInUse,
		};
	}

	/**
	 * Atomically detaches all idle retained sessions whose `worktreeRoot` or `cwd` equals or is
	 * nested inside `workDir`, marks matching in-use sessions `evictOnRelease = true`, and awaits
	 * both newly triggered and already in-flight disposals for that directory so OS `cwd` handles
	 * (notably on Windows NTFS) are released before callers delete the worktree.
	 */
	async evictForWorkDir(
		workDir: string,
	): Promise<{ readonly evictedImmediate: number; readonly markedInUse: number; readonly total: number }> {
		const trimmed = workDir.trim();
		if (!trimmed) return { evictedImmediate: 0, markedInUse: 0, total: 0 };

		const toDispose: RetainedDelegateSession[] = [];
		let markedInUse = 0;

		for (const [k, entry] of this.sessions.entries()) {
			const dirs = this.collectEntryDirsForMatch(entry);
			if (!dirs.some((d) => isDirWithinOrEqual(d, trimmed, this.platform))) continue;
			if (entry.inUse) {
				entry.evictOnRelease = true;
				this.pendingEvictions.add(entry);
				markedInUse += 1;
			} else {
				this.sessions.delete(k);
				this.pendingEvictions.delete(entry);
				toDispose.push(entry);
			}
		}

		const matchingInFlight: Promise<void>[] = [];
		for (const [promise, dirs] of this.inFlightWorkDirDisposals.entries()) {
			if (dirs.some((d) => isDirWithinOrEqual(d, trimmed, this.platform))) {
				matchingInFlight.push(promise);
			}
		}

		if (toDispose.length > 0) {
			this.stopSweepTimerIfEmpty();
			await Promise.allSettled(toDispose.map((entry) => this.disposeEntry(entry)));
		}
		if (matchingInFlight.length > 0) {
			await Promise.allSettled(matchingInFlight);
		}
		return {
			evictedImmediate: toDispose.length,
			markedInUse,
			total: toDispose.length + markedInUse,
		};
	}

	async releaseKey(key: string, entryHint?: RetainedDelegateSession): Promise<void> {
		const entry = this.sessions.get(key);
		if (entry && (!entryHint || entry === entryHint)) {
			this.sessions.delete(key);
			this.pendingEvictions.delete(entry);
			await this.disposeEntry(entry);
			this.stopSweepTimerIfEmpty();
			return;
		}
		if (entryHint) {
			this.pendingEvictions.delete(entryHint);
			await this.disposeEntry(entryHint);
			this.stopSweepTimerIfEmpty();
			return;
		}
		for (const pending of [...this.pendingEvictions]) {
			if (pending.key === key && !pending.inUse) {
				this.pendingEvictions.delete(pending);
				await this.disposeEntry(pending);
			}
		}
		this.stopSweepTimerIfEmpty();
	}

	async closeActor(actorId: string): Promise<number> {
		const trimmed = actorId.trim();
		const toClose: RetainedDelegateSession[] = [];
		let deferredCount = 0;
		for (const [k, entry] of [...this.sessions.entries()]) {
			if (entry.actorId === trimmed) {
				this.sessions.delete(k);
				if (entry.inUse) {
					entry.evictOnRelease = true;
					// Fail-closed: revoke execution lease immediately without destroying seededHome/proxy mid-turn.
					if (entry.retainedDaemonCtxProxy) {
						try { entry.retainedDaemonCtxProxy.setExecutionLease(null); } catch { /* ignore */ }
					}
					this.pendingEvictions.add(entry);
					deferredCount += 1;
				} else {
					toClose.push(entry);
				}
			}
		}
		await Promise.allSettled(toClose.map((e) => this.disposeEntry(e)));
		await this.waitPendingDisposalsForActor(trimmed);
		this.stopSweepTimerIfEmpty();
		return toClose.length + deferredCount;
	}

	async sweepIdle(nowMs: number = Date.now()): Promise<number> {
		const expired: Array<{ entry: RetainedDelegateSession; orphanWorkDir: boolean }> = [];
		for (const [k, entry] of [...this.sessions.entries()]) {
			if (entry.inUse) continue;
			const status = entry.session.status().value;
			if (
				entry.session.isSealed ||
				status.state === "exited" ||
				entry.ctxProxyForwarder?.isClosed === true ||
				entry.retainedDaemonCtxProxy?.isClosed === true
			) {
				this.sessions.delete(k);
				expired.push({ entry, orphanWorkDir: false });
				continue;
			}
			if (status.state === "running" || status.activeBackgroundTasks > 0) continue;
			if (this.hasDeletedWorkDir(entry)) {
				this.sessions.delete(k);
				expired.push({ entry, orphanWorkDir: true });
				continue;
			}
			if (nowMs - entry.lastUsedAt >= this.idleTtlMsLimit) {
				this.sessions.delete(k);
				expired.push({ entry, orphanWorkDir: false });
			}
		}
		await Promise.allSettled(
			expired.map(({ entry, orphanWorkDir }) => this.disposeEntry(entry, orphanWorkDir ? { orphanWorkDir: true } : undefined)),
		);
		const evictedForCap = this.sessions.size > this.maxSessionsLimit ? await this.evictOverCapacity() : 0;
		this.stopSweepTimerIfEmpty();
		return expired.length + evictedForCap;
	}

	async disposeAll(): Promise<void> {
		const all = new Set<RetainedDelegateSession>([...this.sessions.values(), ...this.pendingEvictions]);
		this.sessions.clear();
		this.pendingEvictions.clear();
		this.stopSweepTimerIfEmpty();
		await Promise.allSettled([...all].map((e) => this.disposeEntry(e)));
	}

	private async disposeEntry(entry: RetainedDelegateSession, opts?: { orphanWorkDir?: boolean }): Promise<void> {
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
