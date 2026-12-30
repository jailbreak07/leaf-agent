import type { AtomicTrashRemoveOptions } from "../safe-remove.ts";
import type { WorktreeGcSnapshot } from "../gc-scan.ts";
export const DEFAULT_WORKTREE_GC_GRACE_MS = 30 * 60 * 1000;
export const DEFAULT_WORKTREE_GC_MAX_PRUNE = 128;
export const MAX_WORKTREE_GC_MAX_PRUNE = 1024;
export const DEFAULT_WORKTREE_GC_INTERVAL_MS = 10 * 60 * 1000;

// Cover two default Runner push cycles even when the local fallback polls more frequently.
export const WORKTREE_GC_PUSH_WINDOW_MS = 2 * 30 * 60 * 1000;

export interface PruneOrphanWorktreesOptions {
	baseDir?: string;
	sourceDir?: string;
	sourceRepos?: readonly string[];
	extraBaseDirs?: readonly string[];
	env?: NodeJS.ProcessEnv;
	gracePeriodMs?: number;
	maxPrune?: number;
	/** In-process policy, checked before archival and again before removal. */
	canPrune?: (candidate: string) => Promise<boolean>;
	/** Local GC performs its own lease-aware, merged-only branch sweep. */
	deferBranchCleanup?: boolean;
	activeWorktrees?: ReadonlySet<string> | readonly string[];
	secondaryActiveWorktrees?: ReadonlySet<string> | readonly string[];
	activeBranches?: ReadonlySet<string> | readonly string[];
	activeActorIds?: ReadonlySet<string> | readonly string[];
	/**
	 * Live callback re-queried after slow async inspection/archival and right before deletion
	 * so worktrees claimed concurrently (including warm OAR pool sessions) are never deleted.
	 */
	getSecondaryActiveWorktrees?: () => readonly string[] | Promise<readonly string[]>;
	/** RPC passes require a live authority at both directory and branch deletion. */
	requireLiveCheck?: boolean;
	refreshSnapshot?: (candidate?: string) => Promise<WorktreeGcSnapshot | null>;
	kernelSockPath?: string | null;
	rpcTimeoutMs?: number;
	allowDeleteOversizeFiles?: boolean;
	dryRun?: boolean;
	signal?: AbortSignal;
	now?: number;
	/** Optional overrides forwarded to atomicTrashRemoveDir (primarily for deterministic drain tests). */
	trashRemoveOptions?: Pick<AtomicTrashRemoveOptions, "fsOps" | "maxDrainPasses" | "baseDelayMs">;
}

export interface OrphanWorktreeGcArchivedEntry {
	worktreeDir: string;
	archiveRef: string;
	commitSha: string;
}

export interface OrphanWorktreeGcReport {
	/** Intermediate worktree.gc reply. The serialized pass is waiting for a fresh snapshot. */
	recheck?: { id: string; candidate?: string };
	baseDir: string;
	scannedBaseDirs?: string[];
	scanned: number;
	pruned: string[];
	prunedDangling?: string[];
	prunedTrash?: string[];
	archived: OrphanWorktreeGcArchivedEntry[];
	prunedBranches?: string[];
	expiredArchiveRefs?: string[];
	skippedActive: string[];
	skippedRecent: string[];
	skippedUnsafe: string[];
	skippedReason?: string;
	errors: Array<{ path: string; error: string }>;
}

export interface WorktreeGcLoopHandle {
	stop(): void;
}

export interface DanglingDotGitCheck {
	dangling: boolean;
	reason?: string;
	target?: string;
	unreadableError?: string;
}

