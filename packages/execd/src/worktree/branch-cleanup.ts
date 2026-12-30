// Managed worktree branch detection and safe post-removal branch cleanup helpers.
// Shared cleanly by `gc.ts` and `rpc.ts` with zero circular dependencies and zero SQLite access.

import { execFile as execFileCb } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
	MANAGED_WORKTREE_BRANCH_PREFIX,
	checkCommitMergedIntoRepoTargets,
	listManagedLeafBranchRefs,
	listWorktreeCheckedOutBranches,
	type WorktreeGitRunner,
	type WorktreeGitStdinRunner,
} from "../../../platform/src/index.ts";
import type { WorktreeArchiveResult } from "./archive-git.ts";
import { resolveNamedHeadRef, runGit, spawnGit } from "./archive-inspect-git.ts";
import {
	buildCleanGitEnv,
	buildGitArgs,
	resolveLinkedWorktree,
	validateGitRefArg,
	withTransientGitLockRetry,
} from "./git-lock.ts";
import { LEAF_PINNED_HEAD_FILENAME } from "./permissions.ts";

const execFile = promisify(execFileCb);

export { MANAGED_WORKTREE_BRANCH_PREFIX };

export function isManagedWorktreeBranch(branch: string | null | undefined): boolean {
	if (typeof branch !== "string") return false;
	const trimmed = branch.trim();
	return trimmed.startsWith(MANAGED_WORKTREE_BRANCH_PREFIX) && trimmed.length > MANAGED_WORKTREE_BRANCH_PREFIX.length;
}

/**
 * Extracts the owning actor/worktree ID from a managed branch name (`leaf/<id>` or `leaf/<id>/head`).
 */
export function extractManagedBranchActorId(branch: string | null | undefined): string | null {
	if (typeof branch !== "string") return null;
	const normalized = branch.trim().replace(/^refs\/heads\//, "");
	if (!normalized.startsWith(MANAGED_WORKTREE_BRANCH_PREFIX)) return null;
	const rest = normalized.slice(MANAGED_WORKTREE_BRANCH_PREFIX.length);
	return /^([^/\s]+)(?:\/head)?$/.exec(rest)?.[1] ?? null;
}

export async function resolveWorktreeCheckedOutBranch(worktreeDir: string): Promise<string | null> {
	try {
		const linked = await resolveLinkedWorktree(worktreeDir);
		if (!linked) return null;
		const pin = path.join(linked.gitDir, LEAF_PINNED_HEAD_FILENAME);
		const head = path.join(linked.gitDir, "HEAD");
		const stat = await fsp.lstat(pin);
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096 || (stat.mode & 0o222)) return null;
		const headStat = await fsp.lstat(head);
		if (!headStat.isFile() || headStat.size > 4096) return null;
		const ref = (await fsp.readFile(pin, "utf8")).replace(/\r?\n$/, "");
		if (!/^refs\/heads\/[^\s\x00-\x1f]+$/.test(ref)) return null;
		const current = (await fsp.readFile(head, "utf8")).replace(/\r?\n$/, "");
		return current === `ref: ${ref}` ? ref.slice("refs/heads/".length) : null;
	} catch {
		return null;
	}
}

export function branchSnapshot(archive: WorktreeArchiveResult) {
	return {
		branch: archive.inspection.branch,
		headSha: archive.inspection.headSha,
		archived: archive.archived,
		archiveRef: archive.archiveRef,
		commitSha: archive.commitSha,
	};
}

export type BranchSnapshot = ReturnType<typeof branchSnapshot>;

export async function deleteBranchAtSnapshot(
	repo: string, branch: string, snapshot: BranchSnapshot, force: boolean, env?: NodeJS.ProcessEnv,
): Promise<boolean> {
	const ref = `refs/heads/${validateGitRefArg(branch, "branch")}`;
	const { headSha, archiveRef, commitSha } = snapshot;
	if (!headSha || snapshot.branch !== branch) return false;
	const opts = { env: buildCleanGitEnv(env), safeDirectory: true, timeoutMs: 10_000 };
	const git = async (...args: string[]) => (await runGit(repo, args, opts)).stdout.trimEnd();
	const gitRunner: WorktreeGitRunner = (cwd, args) => runGit(cwd, args, { ...opts, noOptionalLocks: true });
	const gitStdinRunner: WorktreeGitStdinRunner = async (cwd, args, stdin) => {
		const res = await spawnGit(cwd, args, {
			...opts,
			noOptionalLocks: true,
			stdin: typeof stdin === "string" ? Buffer.from(stdin, "utf8") : stdin,
		});
		return { stdout: res.stdout.toString("utf8"), stderr: res.stderr.toString("utf8") };
	};
	return withTransientGitLockRetry(async () => {
		const row = await git("for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)%00%(worktreepath)", ref);
		if (row !== [ref, headSha, "", ""].join("\0")) return false;
		const transaction: string[] = [];
		if (force && snapshot.archived) {
			const target = await resolveNamedHeadRef(repo, env);
			if (!target || target === ref) return false;
			const targetSha = await git("rev-parse", "--verify", `${target}^{commit}`);
			if (!archiveRef || !commitSha || await git("rev-parse", "--verify", `${commitSha}^1`) !== headSha) return false;
			transaction.push("verify " + target, targetSha, "verify " + archiveRef, commitSha);
		} else {
			const merged = await checkCommitMergedIntoRepoTargets(repo, headSha, gitRunner, {
				excludeRef: ref,
				runGitWithStdin: gitStdinRunner,
			});
			if (merged.status !== "merged") return false;
			transaction.push("verify " + merged.targetRef, merged.targetSha);
		}
		transaction.push("delete " + ref, headSha, "");
		await spawnGit(repo, ["update-ref", "--no-deref", "--stdin", "-z"], {
			...opts, stdin: Buffer.from(transaction.join("\0")),
		});
		return true;
	});
}

export async function deleteManagedBranchAfterWorktreeRemoval(
	sourceRepo: string,
	branch: string,
	options: ({ archived: boolean } | { snapshot: BranchSnapshot }) & { env?: NodeJS.ProcessEnv },
): Promise<boolean> {
	if (!isManagedWorktreeBranch(branch)) return false;
	try {
		if ("snapshot" in options) {
			return await deleteBranchAtSnapshot(sourceRepo, branch, options.snapshot, options.snapshot.archived, options.env);
		}
		if (options.archived) return false;
		const safeBranch = validateGitRefArg(branch, "branch");
		const ref = `refs/heads/${safeBranch}`;
		const opts = { env: buildCleanGitEnv(options.env), safeDirectory: true, timeoutMs: 10_000 };
		const gitRunner: WorktreeGitRunner = (cwd, args) => runGit(cwd, args, { ...opts, noOptionalLocks: true });
		const gitStdinRunner: WorktreeGitStdinRunner = async (cwd, args, stdin) => {
			const res = await spawnGit(cwd, args, {
				...opts,
				noOptionalLocks: true,
				stdin: typeof stdin === "string" ? Buffer.from(stdin, "utf8") : stdin,
			});
			return { stdout: res.stdout.toString("utf8"), stderr: res.stderr.toString("utf8") };
		};
		return await withTransientGitLockRetry(async () => {
			const row = (
				await runGit(
					sourceRepo,
					["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)%00%(worktreepath)", ref],
					{ ...opts, noOptionalLocks: true },
				)
			).stdout.trimEnd();
			const parts = row.split("\0");
			if (parts.length !== 4 || parts[0] !== ref || !parts[1] || parts[2] !== "" || parts[3] !== "") {
				return false;
			}
			const headSha = parts[1];
			const merged = await checkCommitMergedIntoRepoTargets(sourceRepo, headSha, gitRunner, {
				excludeRef: ref,
				runGitWithStdin: gitStdinRunner,
			});
			if (merged.status !== "merged") return false;
			const transaction = ["verify " + merged.targetRef, merged.targetSha, "delete " + ref, headSha, ""];
			await spawnGit(sourceRepo, ["update-ref", "--no-deref", "--stdin", "-z"], {
				...opts,
				stdin: Buffer.from(transaction.join("\0")),
			});
			return true;
		});
	} catch {
		return false;
	}
}

export interface PruneOrphanManagedBranchesOptions {
	protectedBranches: ReadonlySet<string>;
	protectedActorIds: ReadonlySet<string>;
	recheckProtected?: () => Promise<{
		ok: boolean;
		protectedBranches: ReadonlySet<string>;
		protectedActorIds: ReadonlySet<string>;
		error?: string;
	}>;
}

/**
 * Safely sweeps directory-less orphan managed `leaf/*` branches inside `repoDir`.
 * Must be called while holding `withGitWorktreeLock(repoDir, ...)`.
 */
export async function pruneOrphanManagedBranchesInRepo(
	repoDir: string,
	options: PruneOrphanManagedBranchesOptions,
): Promise<{ prunedBranches: string[]; errors: Array<{ path: string; error: string }> }> {
	const prunedBranches: string[] = [];
	const errors: Array<{ path: string; error: string }> = [];
	const gitEnv = buildCleanGitEnv();
	const execGit: WorktreeGitRunner = (cwd, args) =>
		execFile("git", buildGitArgs(cwd, [...args]), { env: gitEnv, timeout: 10_000 });

	let checkedOutBranches: Set<string>;
	try {
		checkedOutBranches = await listWorktreeCheckedOutBranches(repoDir, execGit);
	} catch (err) {
		errors.push({
			path: repoDir,
			error: `Fail-closed orphan branch GC: git worktree list failed: ${err instanceof Error ? err.message : String(err)}`,
		});
		return { prunedBranches, errors };
	}

	const isProtected = (
		branch: string,
		protectedBranches: ReadonlySet<string>,
		protectedActorIds: ReadonlySet<string>,
	): boolean => {
		if (checkedOutBranches.has(branch) || protectedBranches.has(branch)) return true;
		const actorId = extractManagedBranchActorId(branch);
		return Boolean(actorId && protectedActorIds.has(actorId));
	};

	const rawRefs = await listManagedLeafBranchRefs(repoDir, execGit);
	const initialCandidates: string[] = [];
	for (const { branch } of rawRefs) {
		let safeBranch: string;
		try {
			safeBranch = validateGitRefArg(branch, "branch");
		} catch {
			continue;
		}
		if (!isProtected(safeBranch, options.protectedBranches, options.protectedActorIds)) {
			initialCandidates.push(safeBranch);
		}
	}
	if (initialCandidates.length === 0) return { prunedBranches, errors };

	let finalCandidates = initialCandidates;
	if (options.recheckProtected) {
		const recheck = await options.recheckProtected();
		if (!recheck.ok) {
			if (recheck.error) errors.push({ path: repoDir, error: recheck.error });
			return { prunedBranches, errors };
		}
		finalCandidates = initialCandidates.filter(
			(branch) => !isProtected(branch, recheck.protectedBranches, recheck.protectedActorIds),
		);
		if (finalCandidates.length === 0) return { prunedBranches, errors };
	}

	for (const branch of finalCandidates) {
		if (await deleteManagedBranchAfterWorktreeRemoval(repoDir, branch, { archived: false })) {
			prunedBranches.push(branch);
		}
	}
	return { prunedBranches, errors };
}
