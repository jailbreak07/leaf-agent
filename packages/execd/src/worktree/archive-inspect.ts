import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
	buildTrustedGitLfsConfigArgs,
	checkCommitMergedIntoRepoTargets,
	repoUsesGitLfsSync,
	type WorktreeGitRunner,
	type WorktreeGitStdinRunner,
} from "../../../platform/src/index.ts";
import {
	buildRawWorktreePath,
	collectNestedSubrepoFiles,
	joinRawWorktreePath,
	resolveStandaloneExternalReachability,
	resolveTargetRef,
	runGit,
	spawnGit,
	splitBufferByNul,
	tryRevParseCommit,
	type UntrackedCandidate,
} from "./archive-inspect-git.ts";
import {
	buildCleanGitEnv,
	buildGitArgs,
	resolveGitCommonDir,
	resolveGitFilePointer,
	resolveLinkedWorktree,
	validateGitRefArg,
} from "./git-lock.ts";
import { assertSubmodulesSafeToRemove } from "./archive-submodules.ts";
import { isSubpath } from "./scope.ts";

export {
	buildRawWorktreePath,
	joinRawWorktreePath,
	runGit,
	spawnGit,
	tryRevParseCommit,
} from "./archive-inspect-git.ts";

export const DEFAULT_ARCHIVE_MAX_UNTRACKED_BYTES = 50 * 1024 * 1024;
const UNMERGED_XY_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
// CHERRY_PICK_HEAD and REBASE_HEAD are operation markers that Git can strand
// in a private worktree gitDir. ORIG_HEAD is a user-visible recovery anchor,
// so its presence is meaningful even when the worktree is clean.
const ORPHANED_GIT_PSEUDO_REFS = ["CHERRY_PICK_HEAD", "REBASE_HEAD"] as const;
const ACTIVE_GIT_OPERATION_DIRS = ["rebase-merge", "rebase-apply", "sequencer"] as const;
const FULL_GIT_OBJECT_ID_RE = /^[0-9a-f]{40,64}$/i;

type PseudoRefRecoveryResult = readonly string[];

function isActiveGitOperationSync(gitDir: string): boolean {
	return ACTIVE_GIT_OPERATION_DIRS.some(name => {
		try {
			return fs.lstatSync(path.join(gitDir, name)).isDirectory();
		} catch {
			return false;
		}
	});
}

function readOrphanedPseudoRefSync(filePath: string): boolean {
	try {
		const stat = fs.lstatSync(filePath);
		if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 128) return false;
		const value = fs.readFileSync(filePath, "utf8").trim();
		return FULL_GIT_OBJECT_ID_RE.test(value);
	} catch {
		return false;
	}
}

function hasPendingTrackedChangesSync(worktreeDir: string): boolean {
	try {
		const extraConfigArgs = repoUsesGitLfsSync(worktreeDir)
			? buildTrustedGitLfsConfigArgs(process.platform, process.env)
			: [];
		const stdout = execFileSync(
			"git",
			[
				...buildGitArgs(worktreeDir, [
					"status", "--porcelain=v1", "-z", "--untracked-files=no", "--ignore-submodules=dirty",
				], {
					noOptionalLocks: true,
					safeDirectory: true,
					extraConfigArgs,
				}),
			],
			{
				encoding: "buffer",
				maxBuffer: 16 * 1024 * 1024,
				env: {
					...buildCleanGitEnv(process.env, { noOptionalLocks: true }),
				},
			},
		);
		const status = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout));
		for (const entry of splitBufferByNul(status)) {
			if (entry.length >= 3 && entry.subarray(0, 2).toString("ascii") !== "  ") return true;
		}
		return false;
	} catch {
		// Cleanup is best-effort and fail-closed. Archive inspection will run its own
		// status probe and refuse deletion if the index cannot be inspected.
		return true;
	}
}

/**
 * Removes only stale, worktree-private sequencer markers left behind by Git 2.43 when
 * the shared common directory is read-only. Active rebase/sequencer metadata or
 * any pending tracked/index change always preserves every marker. ORIG_HEAD is
 * intentionally preserved because it can be a deliberate recovery anchor. The sync form is used
 * before launching a bwrap command, while the async form is used by archive and
 * cleanup inspection paths.
 */
export function recoverOrphanedGitPseudoRefsSync(
	worktreeDir: string,
	gitDir: string,
): PseudoRefRecoveryResult {
	if (isActiveGitOperationSync(gitDir) || hasPendingTrackedChangesSync(worktreeDir)) return [];
	const candidates = ORPHANED_GIT_PSEUDO_REFS.filter(name =>
		readOrphanedPseudoRefSync(path.join(gitDir, name)),
	);
	if (candidates.length === 0 || isActiveGitOperationSync(gitDir) || hasPendingTrackedChangesSync(worktreeDir)) return [];
	const removed: string[] = [];
	for (const name of candidates) {
		const filePath = path.join(gitDir, name);
		if (!readOrphanedPseudoRefSync(filePath)) continue;
		try {
			fs.unlinkSync(filePath);
			removed.push(name);
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
				// Keep the launch path fail-closed. A later archive inspection can retry.
				continue;
			}
		}
	}
	return removed;
}

export async function recoverOrphanedGitPseudoRefs(
	worktreeDir: string,
	gitDir: string,
	options: Pick<ArchiveInspectOptions, "platform" | "timeoutMs"> = {},
): Promise<PseudoRefRecoveryResult> {
	for (const name of ACTIVE_GIT_OPERATION_DIRS) {
		try {
			if ((await fsp.lstat(path.join(gitDir, name))).isDirectory()) return [];
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return [];
		}
	}
	try {
		const { stdout } = await spawnGit(worktreeDir, [
			"status", "--porcelain=v1", "-z", "--untracked-files=no", "--ignore-submodules=dirty",
		], {
			platform: options.platform,
			noOptionalLocks: true,
			safeDirectory: true,
			timeoutMs: options.timeoutMs,
			allowTrustedGitLfs: true,
		});
		if (splitBufferByNul(stdout).some(entry => entry.length >= 3 && entry.subarray(0, 2).toString("ascii") !== "  ")) return [];
	} catch {
		return [];
	}

	const candidates: string[] = [];
	for (const name of ORPHANED_GIT_PSEUDO_REFS) {
		try {
			const stat = await fsp.lstat(path.join(gitDir, name));
			if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 128) continue;
			const value = (await fsp.readFile(path.join(gitDir, name), "utf8")).trim();
			if (FULL_GIT_OBJECT_ID_RE.test(value)) candidates.push(name);
		} catch {
			// A concurrently removed marker is already healed. Other read failures
			// stay untouched and do not weaken the archive fail-closed path.
		}
	}
	if (candidates.length === 0) return [];

	// Re-check immediately before unlinking so a newly-started operation or
	// staged conflict resolution cannot be mistaken for an orphan.
	for (const name of ACTIVE_GIT_OPERATION_DIRS) {
		try {
			if ((await fsp.lstat(path.join(gitDir, name))).isDirectory()) return [];
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return [];
		}
	}
	try {
		const { stdout } = await spawnGit(worktreeDir, [
			"status", "--porcelain=v1", "-z", "--untracked-files=no", "--ignore-submodules=dirty",
		], {
			platform: options.platform,
			noOptionalLocks: true,
			safeDirectory: true,
			timeoutMs: options.timeoutMs,
			allowTrustedGitLfs: true,
		});
		if (splitBufferByNul(stdout).some(entry => entry.length >= 3 && entry.subarray(0, 2).toString("ascii") !== "  ")) return [];
	} catch {
		return [];
	}

	const removed: string[] = [];
	for (const name of candidates) {
		try {
			await fsp.unlink(path.join(gitDir, name));
			removed.push(name);
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return removed;
		}
	}
	return removed;
}

export interface NestedSubrepoFileEntry {
	relPath: string;
	isSymlink: boolean;
	executable: boolean;
}

export interface WorktreeArchiveInspection {
	isGitWorktree: boolean;
	needsArchive: boolean;
	repoDir: string | null;
	worktreeName: string;
	headSha: string | null;
	branch: string | null;
	targetRef: string | null;
	commitsAhead: number;
	hasTrackedChanges: boolean;
	needsIndexSnapshot: boolean;
	trackedChangeCount: number;
	stagedNewPaths: string[];
	untrackedWithinCap: string[];
	untrackedBytes: number;
	skippedOversizeFiles: string[];
	/** Raw pathspec buffers (tracked modified/added/unmerged + normal untracked) for NUL stdin git add. */
	rawAddPathspecs?: Buffer[];
	/** Raw pathspec buffers for tracked deletions/rename sources to remove from temp index. */
	rawDeletePathspecs?: Buffer[];
	/** Files discovered inside untracked nested `.git` subrepos within the byte cap. */
	nestedSubrepoFiles?: NestedSubrepoFileEntry[];
}

interface ArchiveInspectOptions {
	requireGit?: boolean;
	repoDir?: string;
	worktreeName?: string;
	targetBranch?: string;
	maxUntrackedBytes?: number;
	platform?: NodeJS.Platform;
	timeoutMs?: number;
}

/**
 * Inspects a worktree fail-closed using `--no-optional-locks` and `-c safe.directory=*`
 * via streaming `spawn` (no 16MB maxBuffer ceiling) to detect:
 * (a) commits ahead of target/main branch; OR
 * (b) uncommitted tracked modifications, staged/unmerged conflicts, or untracked non-ignored files.
 *
 * FAIL-CLOSED: if `.git` exists in `worktreeDir` and any git inspection step fails, throws
 * so callers abort physical deletion rather than falsely treating the worktree as clean.
 */
export async function inspectWorktreeForArchive(
	worktreeDir: string,
	options: ArchiveInspectOptions = {},
): Promise<WorktreeArchiveInspection> {
	const worktreeName = options.worktreeName?.trim() || path.basename(worktreeDir) || "worktree";
	const empty: WorktreeArchiveInspection = {
		isGitWorktree: false,
		needsArchive: false,
		repoDir: null,
		worktreeName,
		headSha: null,
		branch: null,
		targetRef: null,
		commitsAhead: 0,
		hasTrackedChanges: false,
		needsIndexSnapshot: false,
		trackedChangeCount: 0,
		stagedNewPaths: [],
		untrackedWithinCap: [],
		untrackedBytes: 0,
		skippedOversizeFiles: [],
	};

	try {
		await fsp.lstat(worktreeDir);
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return empty;
		throw err;
	}

	let linked: Awaited<ReturnType<typeof resolveLinkedWorktree>> = null;
	let hasDotGit = false;
	const dotGitPath = path.join(worktreeDir, ".git");
	try {
		const dotGitStat = await fsp.lstat(dotGitPath);
		if (dotGitStat.isFile() || dotGitStat.isSymbolicLink()) {
			linked = await resolveLinkedWorktree(worktreeDir);
			if (!linked) throw new Error("Fail-closed archive inspection: invalid .git worktree pointers");
			hasDotGit = true;
		} else if (dotGitStat.isDirectory()) {
			// Verify `.git` directory has real git repo markers (or is unreadable -> fail closed);
			// avoids failing on non-git synthetic fixture dirs that only stub `.git/HEAD` without `objects`/`refs`/`config`.
			const entries = await fsp.readdir(dotGitPath);
			if (entries.includes("commondir")) throw new Error("Fail-closed archive inspection: redirected .git directory");
			hasDotGit =
				entries.includes("objects") ||
				entries.includes("refs") ||
				entries.includes("config");
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
			throw err;
		}
	}

	if (!hasDotGit) {
		if (options.requireGit) {
			throw new Error(`Refusing to delete worktree "${worktreeDir}": missing or invalid .git metadata`);
		}
		return empty;
	}
	return inspectGitWorktree(worktreeDir, options, worktreeName, linked);
}

// A quarantine rename leaves Git's backlink pointing at the original path.
// Only reuse a registration validated there if the moved pointer still matches.
export async function inspectGitWorktree(
	worktreeDir: string, options: ArchiveInspectOptions, worktreeName: string,
	linked: Awaited<ReturnType<typeof resolveLinkedWorktree>>,
): Promise<WorktreeArchiveInspection> {
	if (linked && await resolveGitFilePointer(worktreeDir) !== linked.gitDir) {
		throw new Error("Git worktree pointer changed during removal");
	}
	const commonDir = await resolveGitCommonDir(worktreeDir, {
		platform: options.platform,
		safeDirectory: true,
	});
	if (!commonDir) {
		throw new Error(`Fail-closed archive inspection: "${worktreeDir}" contains .git but git common-dir resolution failed`);
	}

	const realWtDir = fs.realpathSync(path.resolve(worktreeDir));
	if (!linked && commonDir !== path.join(realWtDir, ".git")) {
		throw new Error("Fail-closed archive inspection: unexpected standalone common directory");
	}
	// Git 2.43 can leave worktree-private pseudo refs behind after a successful
	// rebase/cherry-pick when the shared common directory is read-only. Heal only
	// when no rebase/sequencer metadata or pending tracked/index changes remain.
	await recoverOrphanedGitPseudoRefs(
		worktreeDir,
		linked?.gitDir ?? path.join(realWtDir, ".git"),
		{ platform: options.platform, timeoutMs: options.timeoutMs },
	);
	const explicitRepoDir = options.repoDir?.trim() || undefined;
	let detectedSourceRepo = explicitRepoDir || linked?.repoDir || realWtDir;

	let realRepoDir: string | null = null;
	if (detectedSourceRepo) {
		try {
			realRepoDir = fs.realpathSync(path.resolve(detectedSourceRepo));
		} catch {
			if (explicitRepoDir && linked?.repoDir) {
				detectedSourceRepo = linked.repoDir;
				try {
					realRepoDir = fs.realpathSync(path.resolve(linked.repoDir));
				} catch {
					realRepoDir = null;
				}
			} else {
				realRepoDir = null;
			}
		}
	}
	const repoCommonDir = realRepoDir
		? await resolveGitCommonDir(realRepoDir, {
				platform: options.platform,
				safeDirectory: true,
			})
		: null;
	if (linked && (commonDir !== linked.commonDir || repoCommonDir !== linked.commonDir)) {
		throw new Error("Fail-closed archive inspection: mismatched source repository");
	}
	const isSelfRepo =
		!repoCommonDir || !realRepoDir || realRepoDir === realWtDir || isSubpath(realWtDir, repoCommonDir);
	const isStandaloneGit =
		isSubpath(realWtDir, commonDir) || (repoCommonDir !== null && commonDir !== repoCommonDir);

	const headSha = await tryRevParseCommit(worktreeDir, "HEAD", options.platform);
	let branch: string | null = null;
	try {
		const { stdout } = await runGit(worktreeDir, ["symbolic-ref", "--short", "-q", "HEAD"], {
			platform: options.platform,
			noOptionalLocks: true,
			safeDirectory: true,
		});
		branch = stdout.trim() || null;
	} catch {
		branch = null;
	}

	let targetRef: string | null = null;
	let commitsAhead = 0;
	if (isStandaloneGit) {
		// For standalone repositories, never resolve main/master/targetBranch
		// inside worktreeDir itself! Verify reachability against external repoDir or fail closed.
		if (headSha) {
			if (isSelfRepo || !realRepoDir) {
				targetRef = null;
				commitsAhead = 1;
			} else {
				const reach = await resolveStandaloneExternalReachability(
					worktreeDir,
					realRepoDir,
					headSha,
					options.targetBranch,
					options.platform,
					options.timeoutMs,
				);
				targetRef = reach.targetRef;
				commitsAhead = reach.commitsAhead;
			}
		}
	} else {
		targetRef = await resolveTargetRef(
			worktreeDir,
			detectedSourceRepo,
			options.targetBranch,
			options.platform,
		);
		if (headSha) {
			if (targetRef) {
				const safeTarget = validateGitRefArg(targetRef, "targetRef");
				// Fail-closed: never swallow rev-list errors as commitsAhead = 0.
				const { stdout } = await runGit(
					worktreeDir,
					["rev-list", "--count", `${safeTarget}..${headSha}`, "--"],
					{
						platform: options.platform,
						noOptionalLocks: true,
						safeDirectory: true,
						timeoutMs: options.timeoutMs,
					},
				);
				const trimmed = stdout.trim();
				if (!/^\d+$/.test(trimmed)) {
					throw new Error(
						`Fail-closed archive inspection: unexpected git rev-list --count output ${JSON.stringify(trimmed)} in "${worktreeDir}"`,
					);
				}
				commitsAhead = Number.parseInt(trimmed, 10);
			} else {
				commitsAhead = 1;
			}
			if (commitsAhead > 0 && realRepoDir && !isSelfRepo) {
				const probeGit: WorktreeGitRunner = (cwd, args) =>
					runGit(cwd, args, {
						platform: options.platform,
						noOptionalLocks: true,
						safeDirectory: true,
						timeoutMs: options.timeoutMs,
					});
				const probeGitStdin: WorktreeGitStdinRunner = async (cwd, args, stdin) => {
					const res = await spawnGit(cwd, args, {
						platform: options.platform,
						noOptionalLocks: true,
						safeDirectory: true,
						timeoutMs: options.timeoutMs,
						stdin: typeof stdin === "string" ? Buffer.from(stdin, "utf8") : stdin,
					});
					return { stdout: res.stdout.toString("utf8"), stderr: res.stderr.toString("utf8") };
				};
				const merged = await checkCommitMergedIntoRepoTargets(realRepoDir, headSha, probeGit, {
					excludeRef: branch ? `refs/heads/${branch}` : undefined,
					explicitTargetBranch: options.targetBranch,
					runGitWithStdin: probeGitStdin,
				});
				if (merged.status === "merged") {
					targetRef = merged.targetRef;
					commitsAhead = 0;
				}
			}
		}
	}

	const maxUntrackedBytes =
		typeof options.maxUntrackedBytes === "number" && Number.isFinite(options.maxUntrackedBytes)
			? Math.max(0, options.maxUntrackedBytes)
			: DEFAULT_ARCHIVE_MAX_UNTRACKED_BYTES;

	// Inspect child repositories separately with their own driver overrides.
	// "dirty" below still reports staged gitlinks even with submodule.*.ignore=all.
	await assertSubmodulesSafeToRemove(realWtDir, linked?.gitDir ?? commonDir, {
		...options,
		repoDir: realRepoDir ?? undefined,
		parentCommonDir: linked?.commonDir,
	});

	// Stream `git status -z` via spawn (no 16MB maxBuffer cap) and fail closed on any error.
	const { stdout: statusBuf } = await spawnGit(
		worktreeDir,
		["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=dirty"],
		{
			platform: options.platform,
			noOptionalLocks: true,
			safeDirectory: true,
			timeoutMs: options.timeoutMs,
			allowTrustedGitLfs: true,
		},
	);

	let hasTrackedChanges = false;
	let needsIndexSnapshot = false;
	let trackedChangeCount = 0;
	const stagedNewPaths: string[] = [];
	const rawAddPathspecs: Buffer[] = [];
	const rawDeletePathspecs: Buffer[] = [];
	const untrackedCandidates: UntrackedCandidate[] = [];

	const platform = options.platform ?? process.platform;
	const tokens = splitBufferByNul(statusBuf);
	for (let i = 0; i < tokens.length; i += 1) {
		const entryBuf = tokens[i]!;
		if (entryBuf.length < 4) continue;
		const xy = entryBuf.subarray(0, 2).toString("ascii");
		const rawRelPath = entryBuf.subarray(3);

		let origRawPath: Buffer | null = null;
		if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
			i += 1;
			origRawPath = tokens[i] ?? null;
		}
		if (rawRelPath.length === 0) continue;

		// Build POSIX raw byte Buffer path BEFORE converting rawRelPath to UTF-8 display string
		// so invalid UTF-8 bytes are never mangled to U+FFFD before fsp.lstat().
		const rawFullPath = buildRawWorktreePath(worktreeDir, rawRelPath, platform);
		const relPath = rawRelPath.toString("utf8");
		if (relPath === ".git" || relPath.startsWith(".git/")) continue;

		if (xy === "??") {
			let st: fs.Stats;
			try {
				st = await fsp.lstat(rawFullPath);
			} catch {
				continue;
			}
			if (st.isFile() || st.isSymbolicLink()) {
				untrackedCandidates.push({
					relPath,
					rawPath: rawRelPath,
					size: st.size,
					isNestedSubrepo: false,
					isSymlink: st.isSymbolicLink(),
					executable: !st.isSymbolicLink() && (st.mode & 0o111) !== 0,
				});
			} else if (st.isDirectory()) {
				// Untracked directory in `--untracked-files=all` indicates an embedded/nested .git subrepo.
				if (fs.existsSync(joinRawWorktreePath(rawFullPath, ".git"))) {
					await collectNestedSubrepoFiles(worktreeDir, relPath, untrackedCandidates);
				}
			}
			// Skip FIFOs, sockets, block/char devices so git add never hangs or crashes.
			continue;
		}

		hasTrackedChanges = true;
		trackedChangeCount += 1;

		const isUnmerged = UNMERGED_XY_CODES.has(xy);
		if (xy[0] === "A" || xy[0] === "R" || xy[0] === "C" || isUnmerged) {
			stagedNewPaths.push(relPath);
		}

		if (origRawPath && (xy[0] === "R" || xy[1] === "R")) {
			const origFullPath = buildRawWorktreePath(worktreeDir, origRawPath, platform);
			const origExists = await fsp.lstat(origFullPath).then(() => true, () => false);
			if (!origExists) {
				rawDeletePathspecs.push(origRawPath);
			}
		}

		let st: fs.Stats | null = null;
		try {
			st = await fsp.lstat(rawFullPath);
		} catch {
			st = null;
		}
		// A pure deletion with no file on disk has no staged blob to preserve.
		// This is also how a crashed --no-checkout worktree with no index appears.
		if (xy[0] !== " " && (xy !== "D " || st)) needsIndexSnapshot = true;
		if (!st) {
			rawDeletePathspecs.push(rawRelPath);
		} else if (st.isFile() || st.isSymbolicLink()) {
			rawAddPathspecs.push(rawRelPath);
		} else if (st.isDirectory() && fs.existsSync(joinRawWorktreePath(rawFullPath, ".git"))) {
			// Tracked submodule gitlink update
			rawAddPathspecs.push(rawRelPath);
		}
		// If a tracked file was replaced by a FIFO/socket/device, skip adding it so git add cannot hang.
	}

	// Sort untracked files ascending by byte size so an early large binary never starves small source files.
	untrackedCandidates.sort((a, b) => a.size - b.size || a.relPath.localeCompare(b.relPath));

	const untrackedWithinCap: string[] = [];
	const skippedOversizeFiles: string[] = [];
	const nestedSubrepoFiles: NestedSubrepoFileEntry[] = [];
	let untrackedBytes = 0;

	for (const candidate of untrackedCandidates) {
		if (candidate.size <= maxUntrackedBytes && untrackedBytes + candidate.size <= maxUntrackedBytes) {
			untrackedWithinCap.push(candidate.relPath);
			untrackedBytes += candidate.size;
			if (candidate.isNestedSubrepo) {
				nestedSubrepoFiles.push({
					relPath: candidate.relPath,
					isSymlink: candidate.isSymlink,
					executable: candidate.executable,
				});
			} else {
				rawAddPathspecs.push(candidate.rawPath);
			}
		} else {
			skippedOversizeFiles.push(candidate.relPath);
		}
	}

	// NEVER report a worktree as clean when oversize untracked files were skipped!
	const needsArchive =
		commitsAhead > 0 ||
		hasTrackedChanges ||
		untrackedWithinCap.length > 0 ||
		skippedOversizeFiles.length > 0;

	return {
		isGitWorktree: true,
		needsArchive,
		repoDir: detectedSourceRepo,
		worktreeName,
		headSha,
		branch,
		targetRef,
		commitsAhead,
		hasTrackedChanges,
		needsIndexSnapshot,
		trackedChangeCount,
		stagedNewPaths,
		untrackedWithinCap,
		untrackedBytes,
		skippedOversizeFiles,
		rawAddPathspecs,
		rawDeletePathspecs,
		nestedSubrepoFiles,
	};
}
