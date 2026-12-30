import { pruneOrphanWorktrees } from "./prune.ts";
import { WORKTREE_GC_PUSH_WINDOW_MS, type OrphanWorktreeGcReport, type PruneOrphanWorktreesOptions, type WorktreeGcLoopHandle } from "./types.ts";

/**
 * Schedules an asynchronous initial fail-closed orphan worktree GC pass and optionally
 * schedules an unref'd periodic timer that stops cleanly via `handle.stop()`.
 */
export function startWorktreeGcLoop(params: {
	options: PruneOrphanWorktreesOptions | false;
	intervalMs: number;
	env: NodeJS.ProcessEnv;
	getSecondaryActiveWorktrees?: () => readonly string[];
	getLastAuthoritativeGcPushAt?: () => number;
	runExclusiveIfIdle?: (fn: () => Promise<void>) => Promise<boolean>;
	now?: () => number;
	onReport: (report: OrphanWorktreeGcReport) => void;
	log: (entry: Record<string, unknown>) => void;
}): WorktreeGcLoopHandle {
	if (params.options === false) return { stop() {} };
	const gcOpts = params.options;
	const abortController = new AbortController();
	const nowFn = params.now ?? (() => Date.now());
	// Allow the Runner's 30–60s startup jitter plus its 10s RPC budget.
	const fallbackAfter = params.getLastAuthoritativeGcPushAt && params.intervalMs > 0 ? nowFn() + 70_000 : 0;
	let running = false;
	let stopped = false;
	let consecutiveSkips = 0;

	const execLocalPass = async (): Promise<void> => {
		const secondaryActiveWorktrees = params.getSecondaryActiveWorktrees?.();
		const report = await pruneOrphanWorktrees({
			env: params.env, ...gcOpts, signal: abortController.signal,
			...(secondaryActiveWorktrees && secondaryActiveWorktrees.length > 0 ? { secondaryActiveWorktrees } : {}),
			...(params.getSecondaryActiveWorktrees ? { getSecondaryActiveWorktrees: params.getSecondaryActiveWorktrees } : {}),
		});
		if (stopped) return;
		params.onReport(report);
		const ts = nowFn();
		if (report.skippedReason) {
			consecutiveSkips += 1;
			params.log({
				level: "warn", event: "execd.worktree_gc_skipped", ts,
				skippedReason: report.skippedReason, consecutiveSkips, errors: report.errors.length,
			});
		} else {
			consecutiveSkips = 0;
		}
		params.log({
			...(report.errors.length > 0 ? { level: "warn" } : {}),
			event: "execd.worktree_gc", ts, scanned: report.scanned, pruned: report.pruned.length,
			...(report.prunedDangling?.length ? { prunedDangling: report.prunedDangling.length } : {}),
			...(report.prunedTrash?.length ? { prunedTrash: report.prunedTrash.length } : {}),
			skippedActive: report.skippedActive.length, skippedRecent: report.skippedRecent.length,
			...(report.skippedReason ? { skippedReason: report.skippedReason, consecutiveSkips } : {}),
			errors: report.errors.length,
			...(report.errors.length > 0 ? { errorSamples: report.errors.slice(0, 10) } : {}),
		});
	};

	const runPass = async (): Promise<void> => {
		if (stopped || running) return;
		const lastPushAt = params.getLastAuthoritativeGcPushAt?.() ?? 0;
		const now = nowFn();
		if (now < fallbackAfter || (lastPushAt > 0 && now - lastPushAt < Math.max(WORKTREE_GC_PUSH_WINDOW_MS, 2 * params.intervalMs))) {
			consecutiveSkips = 0;
			return;
		}
		running = true;
		try {
			if (params.runExclusiveIfIdle) await params.runExclusiveIfIdle(execLocalPass);
			else await execLocalPass();
		} catch (err) {
			params.log({
				level: "warn", event: "execd.worktree_gc_failed", ts: nowFn(),
				error: err instanceof Error ? err.message : String(err),
			});
		} finally {
			running = false;
		}
	};

	// Give the coordinator its startup push before polling. Keep explicit one-shot GC immediate.
	const initialTimer = fallbackAfter ? null : setTimeout(() => { void runPass(); }, 0);
	initialTimer?.unref?.();

	let timer: NodeJS.Timeout | null = null;
	if (!stopped && params.intervalMs > 0) {
		timer = setInterval(() => { void runPass(); }, params.intervalMs);
		timer.unref?.();
	}

	return {
		stop() {
			stopped = true;
			abortController.abort();
			if (initialTimer) clearTimeout(initialTimer);
			if (timer) { clearInterval(timer); timer = null; }
		},
	};
}
