import type { RetainedDelegateSession } from "./retention-policy.ts";
import type { SessionDisposal } from "./session-disposal.ts";

/** Detach idle entries before awaiting cleanup. In-use entries stay owned by their turn. */
export class SessionEvictions {
	private readonly sessions: Map<string, RetainedDelegateSession>;
	private readonly disposal: SessionDisposal;
	readonly idleTtlMs: number;
	readonly maxSessions: number;
	private sweepTimer: ReturnType<typeof setInterval> | null = null;

	constructor(
		sessions: Map<string, RetainedDelegateSession>,
		disposal: SessionDisposal,
		idleTtlMs: number,
		maxSessions: number,
	) {
		this.sessions = sessions;
		this.disposal = disposal;
		this.idleTtlMs = idleTtlMs;
		this.maxSessions = maxSessions;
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

	ensureSweepTimer(sweep: () => Promise<number>): void {
		if (this.sweepTimer || this.sessions.size === 0) return;
		const intervalMs = Math.min(60_000, Math.max(1_000, Math.floor(this.idleTtlMs / 4)));
		this.sweepTimer = setInterval(() => {
			void sweep();
		}, intervalMs);
		this.sweepTimer.unref?.();
	}

	stopSweepTimerIfEmpty(): void {
		if (this.sessions.size === 0 && this.sweepTimer) {
			clearInterval(this.sweepTimer);
			this.sweepTimer = null;
		}
	}

	async evictOverCapacity(protectEntry?: RetainedDelegateSession): Promise<number> {
		if (this.sessions.size <= this.maxSessions) return 0;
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
				this.disposal.pendingEvictions.delete(candidate);
				toEvict.push({ entry: candidate, orphanWorkDir: false });
				continue;
			}
			if (status.state === "running" || status.activeBackgroundTasks > 0) continue;
			if (this.disposal.hasDeletedWorkDir(candidate)) {
				this.sessions.delete(k);
				this.disposal.pendingEvictions.delete(candidate);
				toEvict.push({ entry: candidate, orphanWorkDir: true });
				continue;
			}
			idleCandidates.push({ key: k, entry: candidate, order });
		}
		let overflow = idleCandidates.length + protectedIdleCount - this.maxSessions;
		if (overflow > 0 && idleCandidates.length > 0) {
			idleCandidates.sort((a, b) => a.entry.lastUsedAt - b.entry.lastUsedAt || a.order - b.order);
			for (const item of idleCandidates) {
				if (overflow <= 0) break;
				if (this.sessions.get(item.key) !== item.entry || item.entry.inUse) continue;
				this.sessions.delete(item.key);
				this.disposal.pendingEvictions.delete(item.entry);
				toEvict.push({ entry: item.entry, orphanWorkDir: false });
				overflow -= 1;
			}
		}
		if (toEvict.length > 0) {
			await Promise.allSettled(
				toEvict.map(({ entry, orphanWorkDir }) => this.disposal.disposeEntry(entry, orphanWorkDir ? { orphanWorkDir: true } : undefined)),
			);
			this.stopSweepTimerIfEmpty();
		}
		return toEvict.length;
	}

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
				this.disposal.pendingEvictions.delete(entry);
				toDispose.push(entry);
			}
		}

		if (toDispose.length > 0) {
			this.stopSweepTimerIfEmpty();
			await Promise.allSettled(toDispose.map((entry) => this.disposal.disposeEntry(entry)));
		}
		return {
			evictedImmediate: toDispose.length,
			markedInUse,
			total: toDispose.length + markedInUse,
		};
	}

	async evictForWorkDir(
		workDir: string,
	): Promise<{ readonly evictedImmediate: number; readonly markedInUse: number; readonly total: number }> {
		const trimmed = workDir.trim();
		if (!trimmed) return { evictedImmediate: 0, markedInUse: 0, total: 0 };

		const toDispose: RetainedDelegateSession[] = [];
		let markedInUse = 0;

		for (const [k, entry] of this.sessions.entries()) {
			if (!this.disposal.matchesWorkDir(entry, trimmed)) continue;
			if (entry.inUse) {
				entry.evictOnRelease = true;
				this.disposal.pendingEvictions.add(entry);
				markedInUse += 1;
			} else {
				this.sessions.delete(k);
				this.disposal.pendingEvictions.delete(entry);
				toDispose.push(entry);
			}
		}

		const matchingInFlight = this.disposal.pendingForWorkDir(trimmed);

		if (toDispose.length > 0) {
			this.stopSweepTimerIfEmpty();
			await Promise.allSettled(toDispose.map((entry) => this.disposal.disposeEntry(entry)));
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

	async sweepIdle(nowMs: number): Promise<number> {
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
			if (this.disposal.hasDeletedWorkDir(entry)) {
				this.sessions.delete(k);
				expired.push({ entry, orphanWorkDir: true });
				continue;
			}
			if (nowMs - entry.lastUsedAt >= this.idleTtlMs) {
				this.sessions.delete(k);
				expired.push({ entry, orphanWorkDir: false });
			}
		}
		await Promise.allSettled(
			expired.map(({ entry, orphanWorkDir }) => this.disposal.disposeEntry(entry, orphanWorkDir ? { orphanWorkDir: true } : undefined)),
		);
		const evictedForCap = this.sessions.size > this.maxSessions ? await this.evictOverCapacity() : 0;
		this.stopSweepTimerIfEmpty();
		return expired.length + evictedForCap;
	}
}
