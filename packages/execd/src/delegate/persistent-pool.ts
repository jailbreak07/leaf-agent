// Persistent OAR session retention pool for execd DelegateAdapter.
// Keyed by actor, provider, runtime, worktree, cwd, security policy, args, seed home, auth digest, and proxy
// with an in-use checkout lock so concurrent same-key turns never collide on one live session.

import { SessionEvictions } from "./persistent-pool/eviction.ts";
import { extractEntryWorkDirs, SessionDisposal } from "./persistent-pool/session-disposal.ts";
import {
	normPoolWatermark,
	resolvePersistentPoolIdleTtlMs,
	resolvePersistentPoolMaxSessions,
	type CheckoutReusableOptions,
	type PersistentDelegateSessionPoolOptions,
	type RetainedDelegateSession,
} from "./persistent-pool/retention-policy.ts";

export {
	buildPersistentDelegateKey,
	DEFAULT_IDLE_TTL_MS,
	DEFAULT_MAX_SESSIONS,
	resolvePersistentPoolIdleTtlMs,
	resolvePersistentPoolMaxSessions,
	type RetainedDelegateSession,
} from "./persistent-pool/retention-policy.ts";

export class PersistentDelegateSessionPool {
	private readonly sessions = new Map<string, RetainedDelegateSession>();
	private readonly disposal: SessionDisposal;
	private readonly evictions: SessionEvictions;

	constructor(
		idleTtlMsOrOptions?: number | PersistentDelegateSessionPoolOptions,
		maxSessions?: number,
	) {
		const options: PersistentDelegateSessionPoolOptions =
			typeof idleTtlMsOrOptions === "object" && idleTtlMsOrOptions !== null
				? idleTtlMsOrOptions
				: { idleTtlMs: idleTtlMsOrOptions };
		const idleTtl = resolvePersistentPoolIdleTtlMs(options.env, options.idleTtlMs);
		const capacity = resolvePersistentPoolMaxSessions(options.env, options.maxSessions ?? maxSessions);
		const platform = options.platform ?? process.platform;
		const onOrphan = options.onOrphanWorkDirEvict;
		this.disposal = new SessionDisposal(platform, onOrphan?.bind(this));
		this.evictions = new SessionEvictions(this.sessions, this.disposal, idleTtl, capacity);
	}

	get size(): number {
		return this.sessions.size;
	}

	get idleSize(): number {
		return this.evictions.idleSize;
	}

	get idleTtlMs(): number {
		return this.evictions.idleTtlMs;
	}

	get maxSessions(): number {
		return this.evictions.maxSessions;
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

	/** Atomically checks out an idle reusable session and marks `inUse = true` to prevent concurrent turn collisions. */
	checkoutReusable(key: string, opts?: CheckoutReusableOptions): RetainedDelegateSession | null {
		const entry = this.sessions.get(key);
		if (!entry || entry.inUse) return null;
		const workDirDeleted = this.disposal.hasDeletedWorkDir(entry);
		if (
			workDirDeleted ||
			entry.session.isSealed ||
			entry.session.status().value.state === "exited" ||
			entry.ctxProxyForwarder?.isClosed === true ||
			entry.retainedDaemonCtxProxy?.isClosed === true
		) {
			this.sessions.delete(key);
			void this.disposal.disposeEntry(entry, workDirDeleted ? { orphanWorkDir: true } : undefined);
			this.evictions.stopSweepTimerIfEmpty();
			return null;
		}
		if (opts?.forceFreshSession === true || opts?.conversationId === null) {
			this.sessions.delete(key);
			void this.disposal.disposeEntry(entry);
			this.evictions.stopSweepTimerIfEmpty();
			return null;
		}
		// R81 P0-R2: Fail-closed ALWAYS — missing, empty, or mismatched persistedSessionWatermark
		// MUST reject warm reuse and evict the pooled process.
		const reqWatermark = normPoolWatermark(opts?.persistedSessionWatermark);
		const entryWatermark = normPoolWatermark(entry.persistedSessionWatermark);
		if (reqWatermark === null || entryWatermark === null || entryWatermark !== reqWatermark) {
			this.sessions.delete(key);
			void this.disposal.disposeEntry(entry);
			this.evictions.stopSweepTimerIfEmpty();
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
				this.disposal.pendingEvictions.delete(candidate);
				toDispose.push(candidate);
			}
		} else if (expectedPrev !== null) {
			for (const [k, candidate] of [...this.sessions.entries()]) {
				if (candidate.actorId !== actorId || candidate.inUse) continue;
				const wm = normPoolWatermark(candidate.persistedSessionWatermark);
				if (wm === expectedPrev) {
					this.sessions.delete(k);
					this.disposal.pendingEvictions.delete(candidate);
					toDispose.push(candidate);
				}
			}
		}
		if (toDispose.length > 0) {
			this.evictions.stopSweepTimerIfEmpty();
			await Promise.allSettled(toDispose.map((e) => this.disposal.disposeEntry(e)));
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
		if (!entry.evictOnRelease && !this.disposal.pendingEvictions.has(entry)) return false;
		this.disposal.pendingEvictions.delete(entry);
		if (this.sessions.get(entry.key) === entry) {
			this.sessions.delete(entry.key);
			this.evictions.stopSweepTimerIfEmpty();
		}
		return true;
	}

	checkin(entry: RetainedDelegateSession): void {
		this.markEntryIdle(entry);
		if (this.detachPendingEviction(entry)) {
			void this.disposal.disposeEntry(entry);
			return;
		}
		if (this.sessions.get(entry.key) === entry) {
			this.sessions.delete(entry.key);
			this.sessions.set(entry.key, entry);
		}
		if (this.sessions.size > this.evictions.maxSessions) {
			void this.evictions.evictOverCapacity(entry);
		}
	}

	async retain(entry: RetainedDelegateSession): Promise<void> {
		if (this.detachPendingEviction(entry)) {
			await this.disposal.disposeEntry(entry);
			return;
		}
		const existing = this.sessions.get(entry.key);
		if (existing && existing.session !== entry.session) {
			if (!existing.inUse) {
				this.sessions.delete(entry.key);
				await this.disposal.disposeEntry(existing);
			} else {
				// Another turn holds the pooled slot for this key; seal this secondary session rather than colliding.
				await this.disposal.disposeEntry(entry);
				return;
			}
		}
		// Close any superseded idle session for the same actorId (including across providers) with a different key.
		for (const [k, other] of [...this.sessions.entries()]) {
			if (k !== entry.key && !other.inUse && other.actorId === entry.actorId) {
				this.sessions.delete(k);
				await this.disposal.disposeEntry(other);
			}
		}
		this.markEntryIdle(entry);
		this.disposal.captureVerifiedWorkDirs(entry);
		this.sessions.delete(entry.key);
		this.sessions.set(entry.key, entry);
		this.evictions.ensureSweepTimer(() => this.sweepIdle());
		if (this.sessions.size > this.evictions.maxSessions) {
			await this.evictions.evictOverCapacity(entry);
		}
	}

	waitPendingDisposalsForActor(actorId: string): Promise<void> {
		return this.disposal.waitPendingDisposalsForActor(actorId);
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
				this.disposal.pendingEvictions.delete(other);
				await this.disposal.disposeEntry(other);
				evicted += 1;
			}
		}
		await this.waitPendingDisposalsForActor(actorId);
		if (evicted > 0) this.evictions.stopSweepTimerIfEmpty();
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
	evictForRuntime(
		runtimeId: string,
		provider?: string,
	): Promise<{ readonly evictedImmediate: number; readonly markedInUse: number; readonly total: number }> {
		return this.evictions.evictForRuntime(runtimeId, provider);
	}

	/**
	 * Atomically detaches all idle retained sessions whose `worktreeRoot` or `cwd` equals or is
	 * nested inside `workDir`, marks matching in-use sessions `evictOnRelease = true`, and awaits
	 * both newly triggered and already in-flight disposals for that directory so OS `cwd` handles
	 * (notably on Windows NTFS) are released before callers delete the worktree.
	 */
	evictForWorkDir(
		workDir: string,
	): Promise<{ readonly evictedImmediate: number; readonly markedInUse: number; readonly total: number }> {
		return this.evictions.evictForWorkDir(workDir);
	}

	async releaseKey(key: string, entryHint?: RetainedDelegateSession): Promise<void> {
		const entry = this.sessions.get(key);
		if (entry && (!entryHint || entry === entryHint)) {
			this.sessions.delete(key);
			this.disposal.pendingEvictions.delete(entry);
			await this.disposal.disposeEntry(entry);
			this.evictions.stopSweepTimerIfEmpty();
			return;
		}
		if (entryHint) {
			this.disposal.pendingEvictions.delete(entryHint);
			await this.disposal.disposeEntry(entryHint);
			this.evictions.stopSweepTimerIfEmpty();
			return;
		}
		for (const pending of [...this.disposal.pendingEvictions]) {
			if (pending.key === key && !pending.inUse) {
				this.disposal.pendingEvictions.delete(pending);
				await this.disposal.disposeEntry(pending);
			}
		}
		this.evictions.stopSweepTimerIfEmpty();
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
					this.disposal.pendingEvictions.add(entry);
					deferredCount += 1;
				} else {
					toClose.push(entry);
				}
			}
		}
		await Promise.allSettled(toClose.map((e) => this.disposal.disposeEntry(e)));
		await this.waitPendingDisposalsForActor(trimmed);
		this.evictions.stopSweepTimerIfEmpty();
		return toClose.length + deferredCount;
	}

	sweepIdle(nowMs: number = Date.now()): Promise<number> {
		return this.evictions.sweepIdle(nowMs);
	}

	async disposeAll(): Promise<void> {
		const all = new Set<RetainedDelegateSession>([...this.sessions.values(), ...this.disposal.pendingEvictions]);
		this.sessions.clear();
		this.disposal.pendingEvictions.clear();
		this.evictions.stopSweepTimerIfEmpty();
		await Promise.allSettled([...all].map((e) => this.disposal.disposeEntry(e)));
	}
}
