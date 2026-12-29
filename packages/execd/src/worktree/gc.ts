import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { safeRealpathOrResolve } from "../../../platform/src/index.ts";
import { assertSubmodulesSafeToRemove, SubmoduleArchiveError } from "./archive-submodules.ts";
import { archiveWorktreeBeforeDelete, removeArchivedWorktree, WorktreeChangedError, type WorktreeArchiveResult } from "./archive.ts";
import { branchSnapshot, type BranchSnapshot, extractManagedBranchActorId, isManagedWorktreeBranch, resolveWorktreeCheckedOutBranch } from "./branch-cleanup.ts";
import {
	buildForbiddenBaseDirs, collectCandidateBaseDirs, computeLatestWorktreeMtimeMs,
	finalizeGcRepoCleanup, resolveActiveWorktreeSet, resolveSafeCandidateBaseDirs, type WorktreeGcSnapshot,
} from "./gc-scan.ts";
import {
	atomicTrashRemoveDir, listRegisteredWorktrees, resolveGitWorktreeSourceRepo, resolveLinkedWorktree,
	resolveWorktreeBaseDir, unlockTrashedGitWorktree, withGitWorktreeLock, WORKTREE_TRASH_PREFIX,
} from "./git-lock.ts";
import { isWorktreeInitializing, sweepInitializationLeases } from "./git-create.ts";
import type { AtomicTrashRemoveOptions } from "./safe-remove.ts";
import { isSubpath } from "./scope.ts";

const DEFAULT_WORKTREE_GC_GRACE_MS = 30 * 60 * 1000;
export const DEFAULT_WORKTREE_GC_MAX_PRUNE = 128;
export const MAX_WORKTREE_GC_MAX_PRUNE = 1024;
export const DEFAULT_WORKTREE_GC_INTERVAL_MS = 10 * 60 * 1000;

// Cover two default Runner push cycles even when the local fallback polls more frequently.
const WORKTREE_GC_PUSH_WINDOW_MS = 2 * 30 * 60 * 1000;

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

interface DanglingDotGitCheck {
	dangling: boolean;
	reason?: string;
	target?: string;
	unreadableError?: string;
}

/**
 * Checks whether an orphan directory's `.git` pointer (file or symlink) points to missing,
 * inaccessible, or malformed git metadata that makes git archival impossible.
 * Never classifies a standalone `.git` directory as dangling (it owns its own object store).
 */
async function inspectDanglingDotGitPointer(
	worktreeDir: string,
	dotGitStat: fs.Stats,
): Promise<DanglingDotGitCheck> {
	const dotGitPath = path.join(worktreeDir, ".git");
	if (dotGitStat.isDirectory()) {
		return { dangling: false };
	}

	if (dotGitStat.isSymbolicLink()) {
		try {
			await fsp.stat(dotGitPath);
			return { dangling: false };
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "ELOOP") {
				return { dangling: true, reason: `dangling .git symlink (${code})`, target: dotGitPath };
			}
			return {
				dangling: false,
				unreadableError: `Fail-closed GC: cannot stat .git symlink "${dotGitPath}" (${code ?? "unknown"}): ${err instanceof Error ? err.message : String(err)}`,
			};
		}
	}

	if (!dotGitStat.isFile()) {
		return { dangling: false };
	}

	if (dotGitStat.size > 4096 || dotGitStat.nlink !== 1) {
		return { dangling: false, unreadableError: "Unsafe .git pointer file" };
	}
	let content: string;
	try {
		content = await fsp.readFile(dotGitPath, "utf8");
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		return {
			dangling: false,
			unreadableError: `Fail-closed GC: cannot read .git file "${dotGitPath}" (${code ?? "unknown"}): ${err instanceof Error ? err.message : String(err)}`,
		};
	}

	const match = content.match(/^gitdir: ([^\r\n]+)\r?\n?$/);
	if (!match || !match[1]?.trim()) {
		return {
			dangling: false,
			unreadableError: "malformed .git pointer file (missing gitdir target)",
			target: dotGitPath,
		};
	}

	const gitDir = path.resolve(worktreeDir, match[1].trim());
	let gitDirStat: fs.Stats;
	try {
		gitDirStat = await fsp.stat(gitDir);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES") {
			return { dangling: true, reason: `dangling .git gitdir target (${code})`, target: gitDir };
		}
		return {
			dangling: false,
			unreadableError: `Fail-closed GC: cannot stat gitdir "${gitDir}" (${code ?? "unknown"}): ${err instanceof Error ? err.message : String(err)}`,
		};
	}
	if (!gitDirStat.isDirectory()) {
		return { dangling: true, reason: "dangling .git gitdir target is not a directory", target: gitDir };
	}

	// A live target with an invalid or missing backlink is unsafe, never a
	// dangling orphan. Only resolveGitWorktreeSourceRepo authorizes its use.

	return { dangling: false };
}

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

/**
 * Scans managed worktree root(s) for stale, untracked orphan worktree directories,
 * soft-archives any unmerged/dirty git work to `refs/leaf/archive/*` before deletion,
 * expires stale archive refs across all observed repos, and removes orphans safely.
 */
export async function pruneOrphanWorktrees(
	options: PruneOrphanWorktreesOptions = {},
): Promise<OrphanWorktreeGcReport> {
	const env = options.env ?? process.env;
	const primaryBaseDir = resolveWorktreeBaseDir(env, options.baseDir, { sourceDir: options.sourceDir });
	const gracePeriodMs =
		typeof options.gracePeriodMs === "number" && Number.isFinite(options.gracePeriodMs)
			? Math.max(0, options.gracePeriodMs)
			: DEFAULT_WORKTREE_GC_GRACE_MS;
	const maxPrune = resolveWorktreeGcMaxPrune(options.maxPrune, env);
	const now = options.now ?? Date.now();

	const report: OrphanWorktreeGcReport = {
		baseDir: primaryBaseDir, scanned: 0, pruned: [], archived: [],
		skippedActive: [], skippedRecent: [], skippedUnsafe: [], errors: [],
	};

	const forbiddenRoots = buildForbiddenBaseDirs(env);
	const isUnsafeBaseDir = (realDir: string): boolean =>
		forbiddenRoots.has(realDir) || fs.existsSync(path.join(realDir, ".git"));

	if (options.baseDir) {
		try {
			const st = await fsp.stat(primaryBaseDir);
			if (!st.isDirectory()) return report;
			const realPrimary = fs.realpathSync(primaryBaseDir);
			report.baseDir = realPrimary;
			if (isUnsafeBaseDir(realPrimary)) {
				report.skippedUnsafe.push(realPrimary);
				return report;
			}
		} catch {
			return report;
		}
	}

	const activeRes = await resolveActiveWorktreeSet(options, env);
	if (!activeRes.ok) {
		report.skippedReason = activeRes.skippedReason;
		if (activeRes.error) report.errors.push(activeRes.error);
		return report;
	}
	const { activeNames, activePaths, activeBranches, activeActorIds, observedRepos } = activeRes;
	const mergeLiveSecondaryInto = (
		entries: readonly string[],
		namesOut: Set<string>,
		pathsOut: string[],
		actorIdsOut?: Set<string>,
	): void => {
		for (const raw of entries) {
			const trimmed = typeof raw === "string" ? raw.trim() : "";
			if (!trimmed) continue;
			if (path.isAbsolute(trimmed) || trimmed.includes(path.sep) || trimmed.includes("/")) {
				const resolved = safeRealpathOrResolve(trimmed);
				pathsOut.push(resolved);
				const base = path.basename(resolved);
				if (actorIdsOut && base && base !== "." && base !== "..") actorIdsOut.add(base);
			} else {
				namesOut.add(trimmed);
				actorIdsOut?.add(trimmed);
			}
		}
	};
	if (options.getSecondaryActiveWorktrees) {
		const liveSecondary = await options.getSecondaryActiveWorktrees();
		mergeLiveSecondaryInto(liveSecondary, activeNames, activePaths, activeActorIds);
	}

	const isProtectedBranch = (branch: string | null, snapshot: { activeBranches: Set<string>; activeActorIds: Set<string> }): boolean =>
		!!branch && (snapshot.activeBranches.has(branch) || snapshot.activeActorIds.has(extractManagedBranchActorId(branch) ?? ""));
	const recheckCandidateActiveBeforeDelete = async (
		entryName: string,
		realCandidate: string, branch: string | null,
	): Promise<{ active: boolean; error?: string }> => {
		if (activeRes.hasLiveSource) {
			const freshRes = await resolveActiveWorktreeSet(options, env, { candidate: realCandidate });
			if (!freshRes.ok) {
				if (options.refreshSnapshot) report.skippedReason = freshRes.skippedReason;
				return {
					active: true,
					error: freshRes.error?.error ?? `Fail-closed GC post-archive Kernel recheck skipped (${freshRes.skippedReason})`,
				};
			}
			if (
				freshRes.activeNames.has(entryName) || isProtectedBranch(branch, freshRes) ||
				freshRes.activePaths.some((ap) => ap === realCandidate || isSubpath(realCandidate, ap))
			) {
				return { active: true };
			}
		}
		// A local session can claim the worktree during the Kernel round trip.
		if (options.getSecondaryActiveWorktrees) {
			const liveNames = new Set<string>();
			const livePaths: string[] = [];
			try {
				const liveSecondary = await options.getSecondaryActiveWorktrees();
				mergeLiveSecondaryInto(liveSecondary, liveNames, livePaths);
			} catch (err) {
				return {
					active: true,
					error: `Fail-closed GC post-archive active recheck failed: ${err instanceof Error ? err.message : String(err)}`,
				};
			}
			if (
				liveNames.has(entryName) ||
				livePaths.some((ap) => ap === realCandidate || isSubpath(realCandidate, ap))
			) {
				return { active: true };
			}
		}
		return { active: false };
	};

	const rawCandidates = collectCandidateBaseDirs(
		primaryBaseDir,
		{ ...options, explicitEnvProvided: options.env !== undefined },
		env,
		activePaths,
	);
	const { realBaseDirs, skippedUnsafe } = await resolveSafeCandidateBaseDirs(rawCandidates, isUnsafeBaseDir);
	if (skippedUnsafe.length > 0) report.skippedUnsafe.push(...skippedUnsafe);
	if (realBaseDirs.length > 0) {
		report.baseDir = realBaseDirs[0]!;
		if (realBaseDirs.length > 1) report.scannedBaseDirs = [...realBaseDirs];
	}

	const dryRun = options.dryRun === true;
	const reposToPrune = new Set<string>();
	const reposToExpireArchives = new Set<string>();
	const branchesToDeleteByRepo = new Map<string, Array<{ branch: string; snapshot: BranchSnapshot }>>();
	const prunedDangling: string[] = [];
	const prunedTrash: string[] = [];
	const registerObservedRepo = async (candidate: string | undefined): Promise<void> => {
		const trimmed = candidate?.trim();
		if (!trimmed) return;
		const dotGit = path.join(trimmed, ".git");
		const stat = await fsp.lstat(dotGit).catch(() => null);
		if (stat?.isDirectory()) {
			const entries = await fsp.readdir(dotGit).catch(() => null);
			if (entries && !entries.includes("commondir")) {
				reposToExpireArchives.add(safeRealpathOrResolve(trimmed));
			}
		} else if (stat?.isFile()) {
			const repo = await resolveGitWorktreeSourceRepo(trimmed);
			if (repo) reposToExpireArchives.add(repo);
		}
	};
	await registerObservedRepo(options.sourceDir);
	if (options.sourceRepos) {
		for (const repo of options.sourceRepos) await registerObservedRepo(repo);
	}
	for (const repo of observedRepos) await registerObservedRepo(repo);
	await registerObservedRepo(env.LEAF_REPO_DIR);
	await registerObservedRepo(env.LEAF_WORKSPACE_DIR);
	for (const activePath of activePaths) await registerObservedRepo(activePath);
	if (realBaseDirs.length === 0 && (reposToExpireArchives.size === 0 || dryRun)) return report;
	// A checkout with a lost .git pointer looks like an ordinary directory.
	// Consult the source registrations before removing it.
	const checkedRepos = new Set<string>();
	const registeredPaths = new Set<string>();
	const isRegistered = async (candidate: string) => {
		for (const repo of reposToExpireArchives) {
			if (checkedRepos.has(repo)) continue;
			for (const { dir } of await listRegisteredWorktrees(repo)) registeredPaths.add(dir);
			checkedRepos.add(repo);
		}
		return registeredPaths.has(candidate);
	};
	const trashGraceMs = Math.min(gracePeriodMs, 5 * 60 * 1000);

	for (const realBaseDir of realBaseDirs) {
		if (report.pruned.length >= maxPrune) break;
		if (!dryRun && process.platform !== "win32") {
			try {
				await fsp.access(realBaseDir, fs.constants.W_OK);
			} catch (err) {
				const code = (err as NodeJS.ErrnoException)?.code;
				if (code === "EACCES" || code === "EPERM") {
					report.errors.push({
						path: realBaseDir,
						error: `Worktree GC baseDir is not writable (${code}): "${realBaseDir}"`,
					});
					continue;
				}
			}
		}
		let entries: fs.Dirent[];
		try {
			entries = await fsp.readdir(realBaseDir, { withFileTypes: true });
			if (!dryRun) await sweepInitializationLeases(realBaseDir, entries, now, report.errors);
		} catch (err) {
			report.errors.push({ path: realBaseDir, error: err instanceof Error ? err.message : String(err) });
			continue;
		}

		let checkedSiblings = false;
		for (const entry of entries) {
			if (entry.name.startsWith(WORKTREE_TRASH_PREFIX)) {
				if (dryRun) continue;
				const trashCandidate = path.join(realBaseDir, entry.name);
				try {
					const st = await fsp.lstat(trashCandidate);
					if (!st.isSymbolicLink() && st.isDirectory() && (trashGraceMs <= 0 || now - st.mtimeMs >= trashGraceMs)) {
						const res = await atomicTrashRemoveDir(trashCandidate, options.trashRemoveOptions);
						if (res.removed) {
							prunedTrash.push(trashCandidate);
						} else {
							report.errors.push({
								path: trashCandidate,
								error: `Leftover worktree trash directory still exists after drain: "${trashCandidate}"${res.drainError ? ` (${res.drainError})` : ""}`,
							});
						}
					}
				} catch (err) {
					if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
						report.errors.push({
							path: trashCandidate,
							error: `Failed to drain leftover worktree trash "${trashCandidate}": ${err instanceof Error ? err.message : String(err)}`,
						});
					}
				}
				continue;
			}
			if (entry.name.startsWith(".")) continue;
			const candidatePath = path.join(realBaseDir, entry.name);
			report.scanned += 1;

			try {
				const lstat = await fsp.lstat(candidatePath);
				if (lstat.isSymbolicLink()) {
					report.skippedUnsafe.push(candidatePath);
					continue;
				}
				if (!lstat.isDirectory()) continue;

				const realCandidate = fs.realpathSync(candidatePath);
				if (
					realCandidate === realBaseDir ||
					!isSubpath(realBaseDir, realCandidate) ||
					path.dirname(realCandidate) !== realBaseDir
				) {
					report.skippedUnsafe.push(candidatePath);
					continue;
				}

				const sourceRepo = await resolveGitWorktreeSourceRepo(realCandidate);
				if (sourceRepo) reposToExpireArchives.add(sourceRepo);

				const checkedOutBranch = sourceRepo ? await resolveWorktreeCheckedOutBranch(realCandidate) : null;
				const isTrackedActive = isProtectedBranch(checkedOutBranch, activeRes) ||
					activeNames.has(entry.name) || await isWorktreeInitializing(realCandidate, now) ||
					activePaths.some((ap) => ap === realCandidate || isSubpath(realCandidate, ap));
				if (isTrackedActive) {
					report.skippedActive.push(realCandidate);
					continue;
				}

				if (gracePeriodMs > 0) {
					const latestMtimeMs = await computeLatestWorktreeMtimeMs(realCandidate, lstat.mtimeMs, now - gracePeriodMs);
					if (now - latestMtimeMs < gracePeriodMs) {
						report.skippedRecent.push(realCandidate);
						continue;
					}
				}
				if (report.pruned.length >= maxPrune) break;
				if (options.canPrune && !await options.canPrune(realCandidate)) {
					report.skippedUnsafe.push(realCandidate);
					continue;
				}

				let dotGitStat: fs.Stats | null = null;
				try {
					dotGitStat = await fsp.lstat(path.join(realCandidate, ".git"));
				} catch (statErr) {
					const code = (statErr as NodeJS.ErrnoException)?.code;
					if (code !== "ENOENT" && code !== "ENOTDIR") {
						report.skippedUnsafe.push(realCandidate);
						report.errors.push({
							path: realCandidate,
							error: `Fail-closed GC: cannot lstat .git in "${realCandidate}" (${code ?? "unknown"}): ${statErr instanceof Error ? statErr.message : String(statErr)}`,
						});
						continue;
					}
				}
				if (!dotGitStat) {
					// A later sibling may be the only clue to the source repo.
					if (!checkedSiblings) {
						for (const sibling of entries) {
							if (!sibling.isDirectory() || sibling.name.startsWith(".")) continue;
							const linked = await resolveLinkedWorktree(path.join(realBaseDir, sibling.name));
							if (linked) reposToExpireArchives.add(linked.repoDir);
						}
						checkedSiblings = true;
					}
					if (sourceRepo || await isRegistered(realCandidate)) {
						report.skippedUnsafe.push(realCandidate);
						report.errors.push({ path: realCandidate, error: "Registered Git worktree is missing .git" });
						continue;
					}
				}
				if (dryRun) {
					report.pruned.push(realCandidate);
					continue;
				}
				const danglingCheck: DanglingDotGitCheck = dotGitStat
					? await inspectDanglingDotGitPointer(realCandidate, dotGitStat)
					: { dangling: false };
				if (danglingCheck.unreadableError) {
					report.skippedUnsafe.push(realCandidate);
					report.errors.push({
						path: realCandidate,
						error: danglingCheck.unreadableError,
					});
					continue;
				}

				if (dotGitStat && !dotGitStat.isDirectory() && !danglingCheck.dangling && !sourceRepo) {
					report.skippedUnsafe.push(realCandidate);
					continue;
				}
				let archiveResult: WorktreeArchiveResult | undefined;
				if (!danglingCheck.dangling && (sourceRepo || dotGitStat)) {
					archiveResult = await archiveWorktreeBeforeDelete(realCandidate, {
						requireGit: Boolean(sourceRepo),
						repoDir: sourceRepo ?? undefined, worktreeName: entry.name, reason: "orphan_gc", now,
					});
					if (archiveResult.archived && archiveResult.archiveRef && archiveResult.commitSha) {
						report.archived.push({
							worktreeDir: realCandidate, archiveRef: archiveResult.archiveRef, commitSha: archiveResult.commitSha,
						});
					}
					if (archiveResult.inspection.skippedOversizeFiles.length > 0 && !options.allowDeleteOversizeFiles) {
						report.skippedUnsafe.push(realCandidate);
						report.errors.push({
							path: realCandidate,
							error: `Preserved orphan worktree with ${archiveResult.inspection.skippedOversizeFiles.length} unarchived oversize file(s)`,
						});
						continue;
					}
				} else {
					await assertSubmodulesSafeToRemove(realCandidate, null);
				}

				// Re-check active worktrees AFTER async inspection/archival and BEFORE deletion (eliminates TOCTOU race).
				if (options.signal?.aborted) break;
				if (options.canPrune && !await options.canPrune(realCandidate)) {
					report.skippedUnsafe.push(realCandidate);
					continue;
				}
				const postArchiveCheck = await recheckCandidateActiveBeforeDelete(entry.name, realCandidate, checkedOutBranch);
				if (postArchiveCheck.active || await isWorktreeInitializing(realCandidate, now)) {
					report.skippedActive.push(realCandidate);
					if (postArchiveCheck.error) {
						report.errors.push({ path: realCandidate, error: postArchiveCheck.error });
					}
					if (report.skippedReason) return report;
					continue;
				}

				if (sourceRepo && !danglingCheck.dangling) {
					// Move slow trash drain OUTSIDE withGitWorktreeLock so lock is only held for fast git metadata ops.
					const trashRes = await removeArchivedWorktree(realCandidate, archiveResult, {
						...options.trashRemoveOptions,
						deferDrain: true,
					});
					let gitErr: unknown = null;
					try {
						await withGitWorktreeLock(sourceRepo, "gc.remove", () =>
							unlockTrashedGitWorktree(sourceRepo, realCandidate, 10_000),
						);
						reposToPrune.add(sourceRepo);
						if (archiveResult && !options.deferBranchCleanup && checkedOutBranch && isManagedWorktreeBranch(checkedOutBranch)) {
							const list = branchesToDeleteByRepo.get(sourceRepo) ?? [];
							list.push({ branch: checkedOutBranch, snapshot: branchSnapshot(archiveResult) });
							branchesToDeleteByRepo.set(sourceRepo, list);
						}
					} catch (err) {
						gitErr = err;
					}
					let drainErr: unknown = null;
					try {
						await trashRes.drain?.();
					} catch (err) {
						drainErr = err;
					}
					if (gitErr) {
						report.errors.push({
							path: candidatePath,
							error: gitErr instanceof Error ? gitErr.message : String(gitErr),
						});
					}
					if (drainErr) {
						const failedPath = trashRes.trashedPath ?? realCandidate;
						report.errors.push({
							path: failedPath,
							error: `Failed to drain worktree trash "${failedPath}" (from "${realCandidate}"): ${drainErr instanceof Error ? drainErr.message : String(drainErr)}`,
						});
					}
					if (gitErr || drainErr) continue;
				} else {
					await atomicTrashRemoveDir(realCandidate, options.trashRemoveOptions);
					if (danglingCheck.dangling) {
						prunedDangling.push(realCandidate);
					}
				}
				report.pruned.push(realCandidate);
			} catch (err) {
				if (err instanceof SubmoduleArchiveError || err instanceof WorktreeChangedError) report.skippedUnsafe.push(candidatePath);
				report.errors.push({
					path: candidatePath,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}

	if (prunedDangling.length > 0) report.prunedDangling = prunedDangling;
	if (prunedTrash.length > 0) report.prunedTrash = prunedTrash;

	if (dryRun) return report;

	const protectedBranches = new Set<string>(activeBranches);
	const protectedActorIds = new Set<string>(activeActorIds);
	for (const p of [...report.skippedActive, ...report.skippedRecent, ...report.skippedUnsafe]) {
		const base = path.basename(p);
		if (base && base !== "." && base !== "..") protectedActorIds.add(base);
	}
	const recheckProtectedBranches = async (): Promise<{
		ok: boolean;
		protectedBranches: ReadonlySet<string>;
		protectedActorIds: ReadonlySet<string>;
		error?: string;
	}> => {
		const freshBranches = new Set<string>(protectedBranches);
		const freshActorIds = new Set<string>(protectedActorIds);
		if (activeRes.hasLiveSource) {
			const freshRes = await resolveActiveWorktreeSet(options, env, {});
			if (!freshRes.ok) {
				if (options.refreshSnapshot) report.skippedReason = freshRes.skippedReason;
				return {
					ok: false,
					protectedBranches: freshBranches,
					protectedActorIds: freshActorIds,
					error: freshRes.error?.error ?? `Fail-closed GC orphan-branch Kernel recheck skipped (${freshRes.skippedReason})`,
				};
			}
			for (const b of freshRes.activeBranches) freshBranches.add(b);
			for (const id of freshRes.activeActorIds) freshActorIds.add(id);
		}
		// A local session can claim the worktree during the Kernel round trip.
		if (options.getSecondaryActiveWorktrees) {
			const liveNames = new Set<string>();
			const livePaths: string[] = [];
			try {
				const liveSecondary = await options.getSecondaryActiveWorktrees();
				mergeLiveSecondaryInto(liveSecondary, liveNames, livePaths, freshActorIds);
			} catch (err) {
				return {
					ok: false,
					protectedBranches: freshBranches,
					protectedActorIds: freshActorIds,
					error: `Fail-closed GC orphan-branch active recheck failed: ${err instanceof Error ? err.message : String(err)}`,
				};
			}
		}
		return { ok: true, protectedBranches: freshBranches, protectedActorIds: freshActorIds };
	};

	const finalized = await finalizeGcRepoCleanup({
		reposToPrune,
		reposToExpireArchives,
		branchesToDeleteByRepo,
		deferBranchCleanup: options.deferBranchCleanup,
		protectedBranches,
		protectedActorIds,
		recheckProtectedBranches,
		now,
	});
	if (finalized.prunedBranches.length > 0) report.prunedBranches = finalized.prunedBranches;
	if (finalized.expiredArchiveRefs.length > 0) report.expiredArchiveRefs = finalized.expiredArchiveRefs;
	if (finalized.errors.length > 0) report.errors.push(...finalized.errors);
	return report;
}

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
