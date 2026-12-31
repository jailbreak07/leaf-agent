import { initializeGitWorktree } from "./git-create.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	buildArchiveCommitMessage,
	deduplicateBuffers,
	DEFAULT_ARCHIVE_RETENTION_MS,
	formatCompactTimestamp,
	joinNulTerminated,
	parseArchiveCommitMessage,
	pinArchiveRefAtomic,
	sanitizeRefComponent,
	snapshotNestedSubrepoFiles,
	transferStandaloneCommitToRepo,
	WORKTREE_ARCHIVE_REF_PREFIX,
	type ArchivedWorktreeEntry,
	type ArchivedWorktreeMetadata,
	type ArchiveWorktreeOptions,
	type ExpireArchivedWorktreeRefsOptions,
	type ExpireArchivedWorktreeRefsResult,
	type RestoreArchivedWorktreeOptions,
	type RestoreArchivedWorktreeResult,
	type WorktreeArchiveResult,
} from "./archive-git.ts";
import {
	buildRawWorktreePath,
	DEFAULT_ARCHIVE_MAX_UNTRACKED_BYTES,
	inspectGitWorktree,
	inspectWorktreeForArchive,
	joinRawWorktreePath,
	recoverOrphanedGitPseudoRefs,
	recoverOrphanedGitPseudoRefsSync,
	runGit,
	spawnGit,
	tryRevParseCommit,
	type NestedSubrepoFileEntry,
	type WorktreeArchiveInspection,
} from "./archive-inspect.ts";
import {
	atomicTrashRemoveDir,
	buildCleanGitEnv,
	resolveGitCommonDir,
	resolveLinkedWorktree,
	validateGitRefArg,
	withTemporaryGitIndex,
	withTransientGitLockRetry,
} from "./git-lock.ts";
import { ensureGroupWritableWorktree } from "./permissions.ts";
import { isSubpath } from "./scope.ts";
import { isSensitiveWorktreeEntry } from "./materialize.ts";

export {
	DEFAULT_ARCHIVE_MAX_UNTRACKED_BYTES,
	DEFAULT_ARCHIVE_RETENTION_MS,
	inspectWorktreeForArchive,
	recoverOrphanedGitPseudoRefs,
	recoverOrphanedGitPseudoRefsSync,
	parseArchiveCommitMessage,
	WORKTREE_ARCHIVE_REF_PREFIX,
	type ArchivedWorktreeEntry,
	type ArchivedWorktreeMetadata,
	type ArchiveWorktreeOptions,
	type ExpireArchivedWorktreeRefsOptions,
	type ExpireArchivedWorktreeRefsResult,
	type NestedSubrepoFileEntry,
	type RestoreArchivedWorktreeOptions,
	type RestoreArchivedWorktreeResult,
	type WorktreeArchiveInspection,
	type WorktreeArchiveResult,
};

/**
 * Mandatory pre-deletion soft-archive: if `worktreeDir` has commits ahead of target/main
 * OR uncommitted tracked changes OR untracked non-ignored files, snapshots the
 * exact tree using a temporary private `GIT_INDEX_FILE` (`GIT_LITERAL_PATHSPECS=1` + NUL stdin)
 * into a commit pinned at `refs/leaf/archive/<worktreeName>-<timestamp>` via locked zero-OID CAS.
 *
 * FAIL-CLOSED:
 * - Preserves a distinct staged tree as parent two (parent one remains HEAD).
 *   Unmerged stages cannot form a tree and block removal.
 * - Refuses to archive a worktree into its own `.git` directory before deletion;
 * - Streams a local pack when archiving a standalone `.git` directory into `repoDir`;
 * - Never returns `"clean"` when `skippedOversizeFiles.length > 0`.
 */
export async function archiveWorktreeBeforeDelete(
	worktreeDir: string,
	options: ArchiveWorktreeOptions = {},
): Promise<WorktreeArchiveResult> {
	const inspection = await inspectWorktreeForArchive(worktreeDir, options);
	if (!inspection.isGitWorktree) {
		return { archived: false, reason: "not_git_worktree", inspection };
	}

	const realWtDir = fs.realpathSync(path.resolve(worktreeDir));
	const wtCommonDir = await resolveGitCommonDir(realWtDir, {
		platform: options.platform,
		safeDirectory: true,
	});
	const targetRepoDir = inspection.repoDir ?? worktreeDir;
	let realRepoDir: string | null = null;
	try {
		realRepoDir = fs.realpathSync(path.resolve(targetRepoDir));
	} catch {
		realRepoDir = null;
	}
	const repoCommonDir = realRepoDir
		? await resolveGitCommonDir(realRepoDir, {
				platform: options.platform,
				safeDirectory: true,
			})
		: null;

	// Fail closed BEFORE any 'clean' short-circuit if external source repo is missing or would be
	// deleted alongside worktreeDir (e.g. standalone .git where repoCommonDir === wtCommonDir / repoDir === worktreeDir).
	if (!repoCommonDir || !realRepoDir || realRepoDir === realWtDir || isSubpath(realWtDir, repoCommonDir)) {
		throw new Error(
			`Refusing to archive worktree "${realWtDir}" into itself (repoDir="${realRepoDir ?? targetRepoDir}"); external source repository is required before deletion`,
		);
	}

	if (!inspection.needsArchive) {
		return { archived: false, reason: "clean", inspection };
	}
	if (
		inspection.commitsAhead === 0 &&
		!inspection.hasTrackedChanges &&
		inspection.untrackedWithinCap.length === 0 &&
		inspection.skippedOversizeFiles.length > 0
	) {
		return { archived: false, reason: "oversize_files_not_archived", inspection };
	}

	const nowMs = options.now ?? Date.now();
	const retentionMs =
		typeof options.retentionMs === "number" && Number.isFinite(options.retentionMs)
			? Math.max(0, options.retentionMs)
			: DEFAULT_ARCHIVE_RETENTION_MS;
	const { treeSha, stagedTree } = await snapshotTrees(realWtDir, inspection, options);

	const metadata: ArchivedWorktreeMetadata = {
		version: 1,
		worktreeName: inspection.worktreeName,
		worktreePath: realWtDir,
		branch: inspection.branch,
		baseHead: inspection.headSha,
		targetRef: inspection.targetRef,
		commitsAhead: inspection.commitsAhead,
		trackedChanges: inspection.trackedChangeCount,
		untrackedCount: inspection.untrackedWithinCap.length,
		untrackedBytes: inspection.untrackedBytes,
		skippedOversizeCount: inspection.skippedOversizeFiles.length,
		reason: options.reason ?? "pre_delete",
		createdAt: new Date(nowMs).toISOString(),
		expiresAt: new Date(nowMs + retentionMs).toISOString(),
	};

	const commitMsg = buildArchiveCommitMessage(metadata);
	const isoDate = new Date(nowMs).toISOString();
	const commitEnv = buildCleanGitEnv(process.env, {
		GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || "Leaf Agent",
		GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || "noreply@leafagent.app",
		GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || "Leaf Agent",
		GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || "noreply@leafagent.app",
		GIT_AUTHOR_DATE: isoDate,
		GIT_COMMITTER_DATE: isoDate,
	});
	const parents = inspection.headSha ? ["-p", inspection.headSha] : [];
	const commitTree = async (tree: string, message: string) => {
		const { stdout } = await runGit(realWtDir, ["commit-tree", tree, ...parents, "-m", message], {
			platform: options.platform, safeDirectory: true, env: commitEnv,
		});
		return stdout.trim();
	};
	if (stagedTree !== null && stagedTree !== treeSha) {
		if (!inspection.headSha) throw new Error("Cannot archive a distinct index without a base HEAD");
		const indexCommit = await commitTree(stagedTree, "Leaf archive: staged index");
		parents.push("-p", indexCommit);
	}
	const commitSha = await commitTree(treeSha, commitMsg);

	// If archiving a standalone `.git` directory worktree into a separate source repo,
	// Transfer objects into `realRepoDir/.git` BEFORE creating the archive ref.
	if (wtCommonDir && wtCommonDir !== repoCommonDir) {
		await transferStandaloneCommitToRepo(realWtDir, realRepoDir, commitSha, options.platform);
	}

	const baseRef = `${WORKTREE_ARCHIVE_REF_PREFIX}${sanitizeRefComponent(inspection.worktreeName)}-${formatCompactTimestamp(nowMs)}`;
	const archiveRef = await pinArchiveRefAtomic(realRepoDir, baseRef, commitSha, options.platform);

	return {
		archived: true,
		reason: metadata.reason,
		archiveRef,
		commitSha,
		treeSha,
		stagedTree,
		repoDir: realRepoDir,
		metadata,
		inspection,
	};
}

async function snapshotTrees(
	realWtDir: string, inspection: WorktreeArchiveInspection, options: ArchiveWorktreeOptions,
) {
	const tmpIndexPath = path.join(
		os.tmpdir(),
		`leaf-archive-idx-${process.pid}-${crypto.randomUUID()}`,
	);

	const indexEnv = buildCleanGitEnv(
		process.env,
		{ GIT_LITERAL_PATHSPECS: "1" },
		{ gitIndexFile: tmpIndexPath, noOptionalLocks: true },
	);

	try {
		// A private copy avoids updating the live index cache. Never let a failed
		// copy silently become an empty tree, or flatten unmerged stages via add.
		const stagedTree = inspection.needsIndexSnapshot
			? await withTemporaryGitIndex(realWtDir, async gitIndexFile => {
					await fsp.access(gitIndexFile);
					const { stdout } = await runGit(realWtDir, ["write-tree"], {
						platform: options.platform, safeDirectory: true,
						env: buildCleanGitEnv(process.env, { gitIndexFile, noOptionalLocks: true }),
					});
					return stdout.trim();
				})
			: null;
		if (inspection.headSha) {
			await runGit(realWtDir, ["read-tree", inspection.headSha], {
				platform: options.platform,
				safeDirectory: true,
				env: indexEnv,
			});
		}

		// A tracked secret can still be present in HEAD even when it is absent
		// from the worktree status. Remove such paths from the private snapshot
		// index as well, otherwise read-tree would carry their blobs into the
		// archive commit before the add-path guard below runs.
		const tracked = await spawnGit(realWtDir, ["ls-files", "-z"], {
			platform: options.platform,
			safeDirectory: true,
			env: indexEnv,
			timeoutMs: options.timeoutMs,
		});
		const sensitiveTracked: Buffer[] = [];
		for (const raw of tracked.stdout.toString("utf8").split("\0")) {
			if (raw && isSensitiveWorktreeEntry(raw, realWtDir)) sensitiveTracked.push(Buffer.from(raw, "utf8"));
		}
		if (sensitiveTracked.length > 0) {
			await spawnGit(realWtDir, ["update-index", "--force-remove", "-z", "--stdin"], {
				platform: options.platform,
				safeDirectory: true,
				env: indexEnv,
				stdin: joinNulTerminated(sensitiveTracked),
				timeoutMs: options.timeoutMs,
			});
		}

		const deleteBuffers = deduplicateBuffers(inspection.rawDeletePathspecs ?? []);
		if (deleteBuffers.length > 0) {
			await spawnGit(realWtDir, ["update-index", "--force-remove", "-z", "--stdin"], {
				platform: options.platform,
				safeDirectory: true,
				env: indexEnv,
				stdin: joinNulTerminated(deleteBuffers),
				timeoutMs: options.timeoutMs,
			});
		}

		// Re-stat candidate add paths via POSIX raw byte Buffer to avoid U+FFFD ENOENT on non-UTF8 paths
		// and guard against concurrent disappearance or special files.
		const safeAddBuffers: Buffer[] = [];
		const gitlinks: Buffer[] = [];
		const statPlatform = options.platform ?? process.platform;
		for (const rawBuf of deduplicateBuffers(inspection.rawAddPathspecs ?? [])) {
			// Never hash local secrets into the archive object database. This guard
			// covers both untracked files and force-staged sensitive paths.
			if (isSensitiveWorktreeEntry(rawBuf.toString("utf8"), realWtDir)) continue;
			const fullPath = buildRawWorktreePath(realWtDir, rawBuf, statPlatform);
			let st: fs.Stats;
			try {
				st = await fsp.lstat(fullPath);
			} catch {
				continue;
			}
			if (st.isFile() || st.isSymbolicLink()) {
				safeAddBuffers.push(rawBuf);
			} else if (st.isDirectory() && fs.existsSync(joinRawWorktreePath(fullPath, ".git"))) {
				gitlinks.push(rawBuf);
			}
		}

		// Git 2.55 can skip submodules with ignore=all during add. Record the
		// inspected child HEADs directly in the private index, without parsing
		// .gitmodules names or changing the repository's ignore settings.
		if (gitlinks.length > 0) {
			await spawnGit(realWtDir, ["update-index", "--add", "-z", "--stdin"], {
				platform: options.platform,
				safeDirectory: true,
				env: indexEnv,
				stdin: joinNulTerminated(gitlinks),
				timeoutMs: options.timeoutMs,
			});
		}

		if (safeAddBuffers.length > 0) {
			await spawnGit(
				realWtDir,
				["add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"],
				{
					platform: options.platform,
					safeDirectory: true,
					env: indexEnv,
					stdin: joinNulTerminated(safeAddBuffers),
					timeoutMs: options.timeoutMs,
					allowTrustedGitLfs: true,
				},
			);
		}

		if (inspection.nestedSubrepoFiles && inspection.nestedSubrepoFiles.length > 0) {
			await snapshotNestedSubrepoFiles(
				realWtDir,
				inspection.nestedSubrepoFiles.filter(entry => !isSensitiveWorktreeEntry(entry.relPath, realWtDir)),
				indexEnv,
				options.platform,
			);
		}

		const treeSha = (
			await runGit(realWtDir, ["write-tree"], {
				platform: options.platform,
				safeDirectory: true,
				env: indexEnv,
			})
		).stdout.trim();
		return { treeSha, stagedTree };
	} finally {
		await fsp.rm(tmpIndexPath, { force: true }).catch(() => {});
		await fsp.rm(`${tmpIndexPath}.lock`, { force: true }).catch(() => {});
	}
}

export class WorktreeChangedError extends Error {}

/**
 * Fence new path-based writers before the final inspection. The normal trash
 * helper unlinks symlinks and starts draining immediately, even with deferDrain.
 * Until verified, use a hidden sibling that trash GC will never sweep.
 */
export async function removeArchivedWorktree(
	dir: string, archive: WorktreeArchiveResult | undefined,
	removeOptions?: Parameters<typeof atomicTrashRemoveDir>[1],
	options: Pick<ArchiveWorktreeOptions, "targetBranch" | "maxUntrackedBytes"> = {},
) {
	if (!archive?.inspection.isGitWorktree) return atomicTrashRemoveDir(dir, removeOptions);
	const before = archive.inspection;
	const changed = () => new WorktreeChangedError(`Worktree changed during archive: "${dir}"`);
	const original = await fsp.lstat(dir, { bigint: true });
	if (!original.isDirectory()) throw changed();
	const linked = await resolveLinkedWorktree(dir);
	if (!linked || !before.repoDir || linked.commonDir !== await resolveGitCommonDir(before.repoDir)) throw changed();
	const held = path.join(path.dirname(dir), `.leaf-wt-check-${crypto.randomUUID()}`);
	let registrationLock: string | undefined;
	const indexLock = path.join(linked.gitDir, "index.lock");
	// Serialize concurrent removers before touching the prune lock.
	// Never move a checkout out from under an in-progress add/commit.
	try {
		await fsp.writeFile(indexLock, "", { flag: "wx" });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") throw changed();
		throw err;
	}
	let moved = false;
	try {
		// Keep sibling Git prune away from the index while the checkout
		// appears missing. An existing manual worktree lock also suffices.
		const lock = path.join(linked.gitDir, "locked");
		try {
			await fsp.writeFile(lock, `Leaf archive verification: ${held}\n`, { flag: "wx" });
			registrationLock = lock;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
		await fsp.rename(dir, held);
		moved = true;
		const current = await fsp.lstat(held, { bigint: true });
		if (current.dev !== original.dev || current.ino !== original.ino || !current.isDirectory()) throw changed();

		const after = await inspectGitWorktree(held, {
			targetBranch: options.targetBranch, maxUntrackedBytes: options.maxUntrackedBytes,
			repoDir: before.repoDir ?? undefined,
		}, before.worktreeName, linked);
		if (after.headSha !== before.headSha || after.branch !== before.branch ||
			after.needsIndexSnapshot !== before.needsIndexSnapshot ||
			after.skippedOversizeFiles.length !== before.skippedOversizeFiles.length) throw changed();
		if (archive.archived) {
			const trees = await snapshotTrees(held, after, options);
			if (trees.treeSha !== archive.treeSha || trees.stagedTree !== archive.stagedTree ||
				!archive.repoDir || !archive.archiveRef ||
				await tryRevParseCommit(archive.repoDir, archive.archiveRef) !== archive.commitSha) throw changed();
		} else if (after.hasTrackedChanges || after.untrackedWithinCap.length || after.commitsAhead) {
			throw changed();
		}
		if (await tryRevParseCommit(held, "HEAD") !== before.headSha || fs.existsSync(dir)) throw changed();
	} catch (err) {
		// Restore the checkout before releasing its prune protection.
		// A replacement at the original path must never be drained.
		if (moved) {
			try {
				if (fs.existsSync(dir)) throw changed();
				await fsp.rename(held, dir);
			} catch (rollbackError) {
				throw new AggregateError([err, rollbackError], `Cannot restore "${dir}". Worktree preserved at "${held}"`);
			}
		}
		try {
			if (registrationLock) await fsp.unlink(registrationLock);
		} finally {
			await fsp.unlink(indexLock);
		}
		throw err;
	}
	// Keep index.lock until the caller unlocks and prunes the linked metadata.
	return atomicTrashRemoveDir(held, removeOptions);
}

/**
 * Restores a previously soft-archived worktree snapshot (`refs/leaf/archive/...`)
 * into `targetPath` in one call, preserving 100% of committed history and uncommitted files.
 */
export async function restoreArchivedWorktree(
	repoDir: string,
	archiveRef: string,
	targetPath: string,
	options: RestoreArchivedWorktreeOptions = {},
): Promise<RestoreArchivedWorktreeResult> {
	const resolvedRepo = fs.realpathSync(path.resolve(repoDir));
	const trimmedRef = validateGitRefArg(archiveRef, "archiveRef");

	let resolvedRef = trimmedRef;
	let commitSha = await tryRevParseCommit(resolvedRepo, resolvedRef, options.platform);
	if (!commitSha && !trimmedRef.startsWith("refs/")) {
		const prefixed = `${WORKTREE_ARCHIVE_REF_PREFIX}${trimmedRef}`;
		commitSha = await tryRevParseCommit(resolvedRepo, prefixed, options.platform);
		if (commitSha) resolvedRef = prefixed;
	}
	if (!commitSha) {
		throw new Error(`Archived worktree ref not found: "${archiveRef}" in "${resolvedRepo}"`);
	}

	const absTarget = path.resolve(targetPath);
	if (fs.existsSync(absTarget)) {
		throw new Error(`Restore targetPath already exists: "${absTarget}"`);
	}
	await fsp.mkdir(path.dirname(absTarget), { recursive: true });

	const branch =
		options.branch !== undefined && options.branch.trim() !== ""
			? validateGitRefArg(options.branch, "branch")
			: undefined;
	return initializeGitWorktree({
		source: resolvedRepo, target: absTarget, oid: commitSha, branch, platform: options.platform,
		signal: options.signal, op: "archive.restore",
	}, async () => {
		await ensureGroupWritableWorktree(absTarget, path.dirname(absTarget), {
			branch,
			platform: options.platform,
		});

		let metadata: ArchivedWorktreeMetadata | null = null;
		try {
			const { stdout } = await runGit(resolvedRepo, ["log", "-1", "--format=%B", commitSha], {
				platform: options.platform,
				noOptionalLocks: true,
				safeDirectory: true,
			});
			metadata = parseArchiveCommitMessage(stdout);
		} catch {
			metadata = null;
		}

		return {
			repoDir: resolvedRepo,
			archiveRef: resolvedRef,
			commitSha,
			worktreeDir: fs.realpathSync(absTarget),
			...(branch ? { branch } : {}),
			metadata,
		};
	});
}

export async function listArchivedWorktrees(
	repoDir: string,
	options: { platform?: NodeJS.Platform } = {},
): Promise<ArchivedWorktreeEntry[]> {
	if (!fs.existsSync(repoDir)) return [];
	let stdout: string;
	try {
		const res = await runGit(
			repoDir,
			[
				"for-each-ref",
				"--format=%(refname)%01%(objectname)%01%(committerdate:unix)%01%(contents)%00",
				WORKTREE_ARCHIVE_REF_PREFIX,
			],
			{ platform: options.platform, noOptionalLocks: true, safeDirectory: true },
		);
		stdout = res.stdout;
	} catch {
		return [];
	}

	const entries: ArchivedWorktreeEntry[] = [];
	for (const rawRecord of stdout.split("\0")) {
		const record = rawRecord.replace(/^\n+/, "");
		if (!record) continue;
		const parts = record.split("\x01");
		if (parts.length < 4) continue;
		const ref = parts[0]!.trim();
		const commitSha = parts[1]!.trim();
		const unixSec = Number.parseInt(parts[2]!.trim(), 10);
		const body = parts.slice(3).join("\x01");
		const metadata = parseArchiveCommitMessage(body);

		const parsedCreated = metadata?.createdAt ? Date.parse(metadata.createdAt) : Number.NaN;
		const createdAtMs = Number.isFinite(parsedCreated)
			? parsedCreated
			: Number.isFinite(unixSec)
				? unixSec * 1000
				: 0;
		const parsedExpires = metadata?.expiresAt ? Date.parse(metadata.expiresAt) : Number.NaN;
		const expiresAtMs = Number.isFinite(parsedExpires)
			? parsedExpires
			: createdAtMs + DEFAULT_ARCHIVE_RETENTION_MS;
		const worktreeName =
			metadata?.worktreeName ||
			ref.slice(WORKTREE_ARCHIVE_REF_PREFIX.length).replace(/-\d{8}T\d{6,9}Z(?:-[a-f0-9]+)?$/, "");

		entries.push({ ref, commitSha, worktreeName, createdAtMs, expiresAtMs, metadata });
	}

	entries.sort((a, b) => b.createdAtMs - a.createdAtMs);
	return entries;
}

/**
 * Expires and deletes `refs/leaf/archive/*` refs past their recorded `expiresAtMs`
 * (or explicit `retentionMs` override) using atomic compare-and-swap `git update-ref -d -- <ref> <sha>`.
 */
export async function expireArchivedWorktreeRefs(
	repoDir: string,
	options: ExpireArchivedWorktreeRefsOptions = {},
): Promise<ExpireArchivedWorktreeRefsResult> {
	const hasExplicitRetention =
		typeof options.retentionMs === "number" && Number.isFinite(options.retentionMs);
	const explicitRetentionMs = hasExplicitRetention ? Math.max(0, options.retentionMs!) : null;
	const now = options.now ?? Date.now();
	const entries = await listArchivedWorktrees(repoDir, { platform: options.platform });
	const result: ExpireArchivedWorktreeRefsResult = {
		scanned: entries.length,
		expired: [],
		kept: [],
		errors: [],
	};

	for (const entry of entries) {
		const isExpired =
			explicitRetentionMs !== null
				? now - entry.createdAtMs >= explicitRetentionMs
				: now >= entry.expiresAtMs;
		if (isExpired) {
			if (!options.dryRun) {
				try {
					if (!entry.ref.startsWith(WORKTREE_ARCHIVE_REF_PREFIX)) {
						throw new Error(`Refusing to delete non-archive ref: ${entry.ref}`);
					}
					const safeRef = validateGitRefArg(entry.ref, "archiveRef");
					await withTransientGitLockRetry(() =>
						runGit(repoDir, ["update-ref", "--no-deref", "-d", "--", safeRef, entry.commitSha], {
							platform: options.platform,
							safeDirectory: true,
						}),
					);
					result.expired.push(entry.ref);
				} catch (err) {
					result.errors.push({
						ref: entry.ref,
						error: err instanceof Error ? err.message : String(err),
					});
				}
			} else {
				result.expired.push(entry.ref);
			}
		} else {
			result.kept.push(entry.ref);
		}
	}

	return result;
}
