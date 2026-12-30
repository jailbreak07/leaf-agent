import { DEFAULT_WORKTREE_GC_INTERVAL_MS, DEFAULT_WORKTREE_GC_MAX_PRUNE, MAX_WORKTREE_GC_MAX_PRUNE } from "./types.ts";

export function resolveWorktreeGcIntervalMs(
	explicit?: number,
	env: NodeJS.ProcessEnv = process.env,
): number {
	if (typeof explicit === "number" && Number.isFinite(explicit)) {
		return Math.max(0, Math.floor(explicit));
	}
	const raw = env.LEAF_WORKTREE_GC_INTERVAL_MS?.trim();
	if (!raw) return DEFAULT_WORKTREE_GC_INTERVAL_MS;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_WORKTREE_GC_INTERVAL_MS;
}

export function resolveWorktreeGcMaxPrune(
	explicit?: number,
	env: NodeJS.ProcessEnv = process.env,
): number {
	if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
		return Math.min(MAX_WORKTREE_GC_MAX_PRUNE, Math.max(1, Math.floor(explicit)));
	}
	const raw = env.LEAF_WORKTREE_GC_MAX_PRUNE?.trim();
	if (raw) {
		const parsed = Number.parseInt(raw, 10);
		if (Number.isFinite(parsed) && parsed > 0) {
			return Math.min(MAX_WORKTREE_GC_MAX_PRUNE, Math.max(1, parsed));
		}
	}
	return DEFAULT_WORKTREE_GC_MAX_PRUNE;
}
