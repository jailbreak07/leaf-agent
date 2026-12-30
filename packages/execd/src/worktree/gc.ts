// Worktree garbage collection facade. Domain logic is split into scan, prune, finalization, and loop modules.
export {
	DEFAULT_WORKTREE_GC_GRACE_MS, DEFAULT_WORKTREE_GC_MAX_PRUNE, MAX_WORKTREE_GC_MAX_PRUNE,
	DEFAULT_WORKTREE_GC_INTERVAL_MS,
	type PruneOrphanWorktreesOptions, type OrphanWorktreeGcArchivedEntry, type OrphanWorktreeGcReport,
	type WorktreeGcLoopHandle,
} from "./gc/types.ts";
export { inspectDanglingDotGitPointer } from "./gc/dangling.ts";
export { resolveWorktreeGcIntervalMs, resolveWorktreeGcMaxPrune } from "./gc/config.ts";
export { pruneOrphanWorktrees } from "./gc/prune.ts";
export { startWorktreeGcLoop } from "./gc/loop.ts";
