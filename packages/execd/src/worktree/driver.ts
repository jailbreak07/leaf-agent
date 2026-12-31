import { execFile as execFileCb } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { readFastGitHeadBasisSync, removeDirViaAtomicTrash } from "../../../platform/src/index.ts";
import {
	releaseExecdWorktreeSessionsBestEffort,
	type ReleaseExecdWorktreeSessionsOptions,
	type ReleaseExecdWorktreeSessionsResult,
} from "./execd-notify.ts";
import {
	atomicTrashRemoveDir, buildCleanGitEnv, buildGitArgs, pruneMissingWorktreeMetadata, resolveGitWorktreeSourceRepo,
	resolveWorktreeBaseDir, unlockTrashedGitWorktree, validateGitRefArg, withGitWorktreeLock, withTransientGitLockRetry,
	type AtomicTrashRemoveResult,
} from "./git-lock.ts";
import { archiveWorktreeBeforeDelete, removeArchivedWorktree, type WorktreeArchiveResult } from "./archive.ts";
import { branchSnapshot, deleteBranchAtSnapshot, deleteManagedBranchAfterWorktreeRemoval } from "./branch-cleanup.ts";
import { initializeGitWorktree } from "./git-create.ts";
import {
	materializeWorktreeDependencies, type CowExecFn, type CowProbeResult, type WorktreeMaterializationReport,
} from "./materialize.ts";
import { ensureGroupWritableWorktree } from "./permissions.ts";
import { assertWithinWriteScope, isSubpath, normalizeWriteScopes, resolveRealPathWithMissingLeaf } from "./scope.ts";

const execFile = promisify(execFileCb);
const FULL_COMMIT_OID_RE = /^[0-9a-f]{40}$/i;
const DEFAULT_CLEANUP_DRAIN_GRACE_MS = 25;
const FOREGROUND_CLEANUP_QUIET_CAP_MS = 500;

const pendingWorktreeCleanupDrains = new Set<Promise<void>>();
let activeForegroundCriticalCleanups = 0;
const foregroundCriticalIdleWaiters = new Set<() => void>();
let cleanupBeforeExitHookInstalled = false;

function waitForForegroundCleanupsQuiet(): Promise<void> {
	if (activeForegroundCriticalCleanups <= 0) {
		return Promise.resolve();
	}
	return new Promise<void>((resolve) => {
		const onIdle = (): void => {
			clearTimeout(capTimer);
			foregroundCriticalIdleWaiters.delete(onIdle);
			resolve();
		};
		const capTimer = setTimeout(onIdle, FOREGROUND_CLEANUP_QUIET_CAP_MS);
		capTimer.unref?.();
		foregroundCriticalIdleWaiters.add(onIdle);
	});
}

function leaveForegroundCleanupCriticalPhase(): void {
	activeForegroundCriticalCleanups = Math.max(0, activeForegroundCriticalCleanups - 1);
	if (activeForegroundCriticalCleanups === 0 && foregroundCriticalIdleWaiters.size > 0) {
		for (const waiter of [...foregroundCriticalIdleWaiters]) {
			waiter();
		}
	}
}

function ensureCleanupBeforeExitHook(): void {
	if (cleanupBeforeExitHookInstalled || pendingWorktreeCleanupDrains.size === 0) return;
	cleanupBeforeExitHookInstalled = true;
	process.once("beforeExit", () => {
		cleanupBeforeExitHookInstalled = false;
		if (pendingWorktreeCleanupDrains.size > 0 || removeDirViaAtomicTrash.getPendingCount() > 0) {
			void GitWorktreeDriver.flushPendingDrains();
		}
	});
}

async function settleOrDetachWorktreeDrain(
	drain: (() => Promise<void>) | undefined,
	options?: { awaitTrashDrain?: boolean; backgroundDrainGraceMs?: number },
): Promise<void> {
	if (!drain) return;
	const settledOutcome = Promise.resolve()
		.then(() => drain())
		.then(
			() => ({ ok: true as const }),
			(err: unknown) => ({ ok: false as const, err }),
		);
	const tracked = settledOutcome.then(() => undefined).finally(() => {
		pendingWorktreeCleanupDrains.delete(tracked);
	});
	pendingWorktreeCleanupDrains.add(tracked);
	ensureCleanupBeforeExitHook();

	if (options?.awaitTrashDrain === true) {
		const outcome = await settledOutcome;
		if (!outcome.ok) throw outcome.err;
		return;
	}
	if (options?.awaitTrashDrain === false) {
		return;
	}

	const graceMs = Math.max(0, options?.backgroundDrainGraceMs ?? DEFAULT_CLEANUP_DRAIN_GRACE_MS);
	if (graceMs <= 0) {
		return;
	}

	let timer: ReturnType<typeof setTimeout> | undefined;
	const raced = await Promise.race([
		settledOutcome,
		new Promise<{ timedOut: true }>((resolve) => {
			timer = setTimeout(() => resolve({ timedOut: true }), graceMs);
			timer.unref?.();
		}),
	]);
	if (timer !== undefined) {
		clearTimeout(timer);
	}
	if ("timedOut" in raced) {
		return;
	}
	if (!raced.ok) {
		throw raced.err;
	}
}

export interface WorktreeCreateRequest {
	/** Abort Git checkout and roll back registration. */
	signal?: AbortSignal;
	sourceDir: string;
	id?: string;
	ref?: string;
	/** When true, requires `ref` to be an exact 40-character hexadecimal commit OID inside `sourceDir`. */
	requireExactCommitOid?: boolean;
	branch?: string;
	baseDir?: string;
	sharedReadOnlyDirs?: readonly string[];
	writeScope?: readonly string[];
	envAllowlist?: readonly string[];
	materializeNodeModules?: boolean;
	probeCow?: (sourceDir: string, targetDir: string) => Promise<CowProbeResult>;
	cowExecFileFn?: CowExecFn;
}

export interface WorktreeHandle {
	id: string;
	driver: "git";
	sourceDir: string;
	worktreeDir: string;
	branch?: string;
	baseOid?: string;
	writeScope: readonly string[];
	symlinkedDirs: readonly string[];
	materialization?: WorktreeMaterializationReport;
	createdAt: number;
}

export interface WorktreeCleanupOptions {
	deleteBranch?: boolean;
	forceDeleteBranch?: boolean;
	targetBranch?: string;
	skipArchive?: boolean;
	allowDeleteOversizeFiles?: boolean;
	maxUntrackedBytes?: number;
	now?: number;
	onArchive?: (result: WorktreeArchiveResult) => void;
	execdEnv?: NodeJS.ProcessEnv;
	execdSocketPath?: string;
	execdAuthToken?: string;
	execdEvictTimeoutMs?: number;
	skipExecdSessionEvict?: boolean;
	awaitTrashDrain?: boolean;
	backgroundDrainGraceMs?: number;
}

export interface ResolveWorktreeBaseCommitOidOptions {
	/** When true, rejects symbolic/short refs and non-commit objects; requires a 40-char commit OID in `sourceDir`. */
	requireFullOid?: boolean;
	/** Label used in validation error messages (default: "ref"). */
	label?: string;
}

export function validateCommitOidArg(raw: string, label = "baseRef"): string {
	const safeRef = validateGitRefArg(raw, label);
	if (!FULL_COMMIT_OID_RE.test(safeRef)) {
		throw new Error(
			`Invalid ${label} ${JSON.stringify(raw)}: expected 40-character hexadecimal commit OID`,
		);
	}
	return safeRef.toLowerCase();
}

async function revParseCommitOid(dir: string, revSpec: string): Promise<string> {
	const { stdout } = await execFile(
		"git",
		buildGitArgs(dir, ["rev-parse", "--verify", "--quiet", revSpec], {
			noOptionalLocks: true,
			safeDirectory: true,
		}),
		{
			maxBuffer: 1024 * 1024,
			timeout: 10_000,
			env: buildCleanGitEnv(process.env, { noOptionalLocks: true }),
		},
	);
	return stdout.trim();
}

export async function resolveWorktreeBaseCommitOid(
	sourceDir: string,
	rawRef: string,
	options: ResolveWorktreeBaseCommitOidOptions = {},
): Promise<string> {
	const label = options.label ?? "ref";
	const safeRef = options.requireFullOid
		? validateCommitOidArg(rawRef, label)
		: validateGitRefArg(rawRef, label);

	let rawStdout: string;
	try {
		rawStdout = await revParseCommitOid(sourceDir, `${safeRef}^{commit}`);
	} catch {
		if (safeRef === "HEAD") {
			throw new Error(
				`Cannot resolve HEAD commit in repository "${sourceDir}" (repository may have no commits yet)`,
			);
		}
		throw new Error(
			`Invalid ${label} ${JSON.stringify(rawRef)}: commit not found in repository "${sourceDir}"`,
		);
	}

	const resolvedOid = rawStdout.toLowerCase();
	if (!FULL_COMMIT_OID_RE.test(resolvedOid)) {
		throw new Error(
			`Invalid ${label} ${JSON.stringify(rawRef)}: resolved to non-OID value ${JSON.stringify(rawStdout)} in "${sourceDir}"`,
		);
	}
	if (options.requireFullOid && resolvedOid !== safeRef) {
		throw new Error(
			`Invalid ${label} ${JSON.stringify(rawRef)}: object is not a commit OID in repository "${sourceDir}"`,
		);
	}
	return resolvedOid;
}

export async function verifyWorktreeHeadOid(
	worktreeDir: string,
	expectedBaseOid: string,
): Promise<string> {
	const expected = validateCommitOidArg(expectedBaseOid, "baseOid");
	const actual = (await revParseCommitOid(worktreeDir, "HEAD^{commit}").catch(() => "")).toLowerCase();
	if (actual !== expected) {
		throw new Error(
			`Worktree HEAD verification failed for "${worktreeDir}": expected ${expected}, got ${actual || "none"}`,
		);
	}
	return actual;
}

function makeWorktreeId(explicitId?: string): string {
	if (explicitId && explicitId.trim() !== "") {
		const trimmed = explicitId.trim();
		if (
			trimmed === "." || trimmed === ".." || trimmed.includes("..") ||
			trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")
		) {
			throw new Error(`Invalid worktree id: ${JSON.stringify(explicitId)}`);
		}
		const sanitized = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_");
		if (sanitized === "." || sanitized === ".." || sanitized.includes("..")) {
			throw new Error(`Invalid worktree id: ${JSON.stringify(explicitId)}`);
		}
		return sanitized;
	}
	return `wt-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
}

function validateSharedReadOnlyDirName(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.includes("\0")) {
		throw new Error(`Invalid sharedReadOnlyDirs entry: ${JSON.stringify(raw)}`);
	}
	if (path.isAbsolute(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[A-Za-z]:/.test(trimmed)) {
		throw new Error(`sharedReadOnlyDirs entry must be relative: ${JSON.stringify(raw)}`);
	}
	const segments = trimmed.split(/[\\/]+/);
	if (segments.some((s) => s === "" || s === "." || s === ".." || s === ".git")) {
		throw new Error(`sharedReadOnlyDirs entry contains forbidden path segment: ${JSON.stringify(raw)}`);
	}
	return segments.join(path.sep);
}

async function linkSharedReadOnlyDir(
	sourceDir: string,
	worktreeDir: string,
	rawDirName: string,
): Promise<string | null> {
	const safeRel = validateSharedReadOnlyDirName(rawDirName);
	const realSourceDir = fs.realpathSync(path.resolve(sourceDir));
	const realWorktreeDir = fs.realpathSync(path.resolve(worktreeDir));
	const srcShared = path.resolve(realSourceDir, safeRel);
	const dstShared = path.resolve(realWorktreeDir, safeRel);
	if (!isSubpath(realSourceDir, srcShared) || srcShared === realSourceDir) {
		throw new Error(`sharedReadOnlyDirs entry "${rawDirName}" escapes sourceDir`);
	}
	if (!isSubpath(realWorktreeDir, dstShared) || dstShared === realWorktreeDir) {
		throw new Error(`sharedReadOnlyDirs entry "${rawDirName}" escapes worktreeDir`);
	}

	let realDst: string;
	let realDstParent: string;
	try {
		realDst = resolveRealPathWithMissingLeaf(dstShared);
		realDstParent = resolveRealPathWithMissingLeaf(path.dirname(dstShared));
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ELOOP" || code === "ENOTDIR" || code === "EINVAL") {
			throw new Error(`sharedReadOnlyDirs entry "${rawDirName}" has invalid target path (${code})`);
		}
		throw err;
	}
	if (!isSubpath(realWorktreeDir, realDst) || realDst === realWorktreeDir) {
		throw new Error(`sharedReadOnlyDirs entry "${rawDirName}" resolves outside worktreeDir via symlink`);
	}
	if (!isSubpath(realWorktreeDir, realDstParent)) {
		throw new Error(`sharedReadOnlyDirs entry "${rawDirName}" parent escapes worktreeDir via symlink`);
	}

	let srcStat: fs.Stats;
	try { srcStat = await fsp.lstat(srcShared); } catch { return null; }

	// Use lstat on dstShared so an existing file/dir/dangling symlink is never clobbered.
	if (await fsp.lstat(dstShared).then(() => true, () => false)) return null;

	await fsp.mkdir(path.dirname(dstShared), { recursive: true });
	const postMkdirParent = fs.realpathSync(path.dirname(dstShared));
	if (!isSubpath(realWorktreeDir, postMkdirParent)) {
		throw new Error(`sharedReadOnlyDirs entry "${rawDirName}" parent escapes worktreeDir`);
	}
	if (process.platform === "win32") {
		await fsp.symlink(srcShared, dstShared, srcStat.isDirectory() ? "junction" : "file");
	} else {
		await fsp.symlink(srcShared, dstShared);
	}
	return rawDirName.trim();
}

async function archiveWorktreeBeforeCleanup(
	worktreeDir: string,
	sourceDir: string | undefined,
	worktreeName: string,
	options?: WorktreeCleanupOptions,
): Promise<WorktreeArchiveResult | undefined> {
	if (options?.skipArchive) return;
	const archiveRes = await archiveWorktreeBeforeDelete(worktreeDir, {
		repoDir: sourceDir,
		worktreeName,
		targetBranch: options?.targetBranch,
		maxUntrackedBytes: options?.maxUntrackedBytes,
		now: options?.now,
		reason: "driver_cleanup",
		requireGit: true,
	});
	options?.onArchive?.(archiveRes);
	if (archiveRes.inspection.skippedOversizeFiles.length > 0 && !options?.allowDeleteOversizeFiles) {
		const sample = archiveRes.inspection.skippedOversizeFiles.slice(0, 5).join(", ");
		throw new Error(
			`Refusing to delete worktree "${worktreeDir}": ${archiveRes.inspection.skippedOversizeFiles.length} oversize untracked file(s) exceeded archive size cap (${sample}). Pass allowDeleteOversizeFiles: true to force deletion.`,
		);
	}
	return archiveRes;
}

function resolveValidatedWorktreeDir(baseDir: string, id: string): string {
	let realBaseDir: string;
	let worktreeDir: string;
	try {
		realBaseDir = fs.realpathSync(baseDir);
		worktreeDir = resolveRealPathWithMissingLeaf(`${realBaseDir}${path.sep}${id}`);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOTDIR" || code === "ELOOP" || code === "EINVAL") {
			throw new Error(`Invalid worktree path for id "${id}" in baseDir "${baseDir}" (${code})`);
		}
		throw err;
	}
	if (worktreeDir === realBaseDir || !isSubpath(realBaseDir, worktreeDir)) {
		throw new Error(`Worktree path "${worktreeDir}" escapes baseDir "${realBaseDir}"`);
	}
	return worktreeDir;
}

// Share only simultaneous discovery. Never cache a mutable Git binding across calls.
const discoveringRoots = new Map<string, Promise<string | null>>();
export function resolveGitRepoRoot(dir: string): Promise<string | null> {
	const key = path.resolve(dir);
	const pending = discoveringRoots.get(key);
	if (pending) return pending;
	const discovery = discoverGitRepoRoot(key).finally(() => discoveringRoots.delete(key));
	discoveringRoots.set(key, discovery);
	return discovery;
}

async function discoverGitRepoRoot(dir: string): Promise<string | null> {
	try {
		const abs = path.resolve(dir);
		if (!fs.existsSync(abs)) return null;
		const { stdout } = await execFile(
			"git",
			buildGitArgs(abs, ["rev-parse", "--show-toplevel"], { noOptionalLocks: true, safeDirectory: true }),
			{ maxBuffer: 1024 * 1024, env: buildCleanGitEnv(process.env, { noOptionalLocks: true }) },
		);
		const top = stdout.trim();
		if (!top) return null;
		const real = fs.realpathSync(top);
		if (!isSubpath(real, fs.realpathSync(abs))) return null;
		const dotGit = path.join(real, ".git");
		const stat = await fsp.lstat(dotGit);
		if (stat.isFile()) return (await resolveGitWorktreeSourceRepo(real)) ? real : null;
		return stat.isDirectory() && !(await fsp.readdir(dotGit)).includes("commondir") ? real : null;
	} catch {
		return null;
	}
}

// Never retry Git discovery from an unverified subdirectory: Git would
// rediscover the same rejected ancestor. A bare root must identify itself.
async function isBareRepoRoot(dir: string): Promise<boolean> {
	try {
		const entries = await fsp.readdir(dir);
		if (entries.includes(".git") || entries.includes("commondir") ||
			!(await fsp.lstat(path.join(dir, "HEAD"))).isFile() ||
			!(await fsp.lstat(path.join(dir, "objects"))).isDirectory() ||
			!(await fsp.lstat(path.join(dir, "refs"))).isDirectory()) return false;
		const { stdout } = await execFile("git", buildGitArgs(dir,
			["rev-parse", "--absolute-git-dir", "--is-bare-repository"], { noOptionalLocks: true }),
			{ env: buildCleanGitEnv(process.env, { noOptionalLocks: true }), timeout: 10_000 });
		const [admin, bare] = stdout.trim().split(/\r?\n/);
		return bare === "true" && !!admin && fs.realpathSync(admin) === dir;
	} catch {
		return false;
	}
}

export class GitWorktreeDriver {
	readonly kind = "git" as const;
	readonly defaultBaseDir?: string;

	static async flushPendingDrains(): Promise<void> {
		while (pendingWorktreeCleanupDrains.size > 0 || removeDirViaAtomicTrash.getPendingCount() > 0) {
			if (pendingWorktreeCleanupDrains.size > 0) {
				await Promise.allSettled([...pendingWorktreeCleanupDrains]);
			}
			if (removeDirViaAtomicTrash.getPendingCount() > 0) {
				await removeDirViaAtomicTrash.flushPending();
			}
		}
	}

	static getPendingDrainCount(): number {
		return Math.max(pendingWorktreeCleanupDrains.size, removeDirViaAtomicTrash.getPendingCount());
	}

	constructor(defaultBaseDir?: string) {
		this.defaultBaseDir = defaultBaseDir;
	}

	async create(req: WorktreeCreateRequest): Promise<WorktreeHandle> {
		const requestedSource = path.resolve(req.sourceDir);
		const resolvedSource = fs.realpathSync(requestedSource);
		const sourceDir = (await resolveGitRepoRoot(resolvedSource)) ??
			(await isBareRepoRoot(resolvedSource) ? resolvedSource : null);
		if (!sourceDir) {
			throw new Error("Refusing invalid Git worktree source");
		}
		const baseDir = resolveWorktreeBaseDir(process.env, req.baseDir ?? this.defaultBaseDir, { sourceDir });
		await fsp.mkdir(baseDir, { recursive: true });

		const id = makeWorktreeId(req.id);
		const worktreeDir = resolveValidatedWorktreeDir(baseDir, id);
		const baseOid = await resolveWorktreeBaseCommitOid(
			sourceDir,
			req.requireExactCommitOid ? (req.ref ?? "") : (req.ref ?? "HEAD"),
			{ requireFullOid: req.requireExactCommitOid, label: "ref" },
		);
		const branch =
			req.branch !== undefined && req.branch.trim() !== ""
				? validateGitRefArg(req.branch, "branch")
				: undefined;
		const sharedDirs = req.sharedReadOnlyDirs ?? [];
		for (const d of sharedDirs) validateSharedReadOnlyDirName(d);
		const symlinkedDirs: string[] = [];
		return initializeGitWorktree<WorktreeHandle>({
			source: sourceDir, target: worktreeDir, oid: baseOid, branch, signal: req.signal, op: "worktree.add",
		}, async () => {
			// Git already resolved the commit before registration. For ordinary
			// loose refs verify the checkout locally, falling back for other layouts.
			if (readFastGitHeadBasisSync(worktreeDir)?.headSha !== baseOid) {
				await verifyWorktreeHeadOid(worktreeDir, baseOid);
			}
			await ensureGroupWritableWorktree(worktreeDir, baseDir, { branch });
			for (const dirName of sharedDirs) {
				const linked = await linkSharedReadOnlyDir(sourceDir, worktreeDir, dirName);
				if (linked) symlinkedDirs.push(linked);
			}

			const materialization = await materializeWorktreeDependencies({
				sourceDir, worktreeDir, baseOid, signal: req.signal, envAllowlist: req.envAllowlist,
				sourceDirAlias: resolvedSource === sourceDir ? requestedSource : undefined,
				materializeNodeModules: sharedDirs.includes("node_modules") ? false : req.materializeNodeModules,
				probeCow: req.probeCow, execFileFn: req.cowExecFileFn,
			});
			if (symlinkedDirs.includes("node_modules")) {
				materialization.nodeModulesStrategy = "explicit_symlink";
			}

			const writeScope = normalizeWriteScopes(worktreeDir, req.writeScope);
			return {
				id, driver: "git", sourceDir, worktreeDir: fs.realpathSync(worktreeDir),
				...(branch ? { branch } : {}),
				baseOid,
				writeScope, symlinkedDirs, materialization,
				createdAt: Date.now(),
			};
		});
	}

	async cleanup(
		handleOrPath: WorktreeHandle | string,
		options?: WorktreeCleanupOptions,
	): Promise<void> {
		const isHandle = typeof handleOrPath !== "string";
		const worktreeDir = isHandle ? handleOrPath.worktreeDir : handleOrPath;
		const worktreeName = isHandle ? handleOrPath.id : path.basename(worktreeDir);
		const branch = isHandle ? handleOrPath.branch : undefined;
		const rawSourceDir = isHandle ? handleOrPath.sourceDir : undefined;
		const sourceDir = (rawSourceDir && fs.existsSync(rawSourceDir) ? rawSourceDir : undefined)
			?? (await resolveGitWorktreeSourceRepo(worktreeDir))
			?? rawSourceDir;

		const archive = await archiveWorktreeBeforeCleanup(worktreeDir, sourceDir, worktreeName, options);

		const resolvedWt = path.resolve(worktreeDir);
		if (!options?.skipExecdSessionEvict) {
			await releaseExecdWorktreeSessionsBestEffort(resolvedWt, {
				env: options?.execdEnv,
				socketPath: options?.execdSocketPath,
				authToken: options?.execdAuthToken,
				timeoutMs: options?.execdEvictTimeoutMs,
			}).catch(() => {});
		}
		const removeOpts = {
			deferDrain: true,
			beforeBackgroundDrain: waitForForegroundCleanupsQuiet,
		};
		if (!sourceDir) {
			activeForegroundCriticalCleanups += 1;
			let trashRes: AtomicTrashRemoveResult | undefined;
			try {
				trashRes = await atomicTrashRemoveDir(worktreeDir, removeOpts);
			} finally {
				leaveForegroundCleanupCriticalPhase();
			}
			await settleOrDetachWorktreeDrain(trashRes?.drain, options);
			return;
		}

		// Move heavy trash drain OUTSIDE withGitWorktreeLock so lock is held only for fast git metadata ops.
		activeForegroundCriticalCleanups += 1;
		let trashRes: AtomicTrashRemoveResult | undefined;
		let primaryErr: unknown = null;
		try {
			trashRes = await removeArchivedWorktree(resolvedWt, archive, removeOpts, options);
			await withGitWorktreeLock(sourceDir, "worktree.remove", async () => {
				await unlockTrashedGitWorktree(sourceDir, resolvedWt);
				await pruneMissingWorktreeMetadata(sourceDir).catch(() => {});
				if (options?.deleteBranch && branch) {
					if (archive?.inspection.isGitWorktree) {
						if (!await deleteBranchAtSnapshot(sourceDir, branch, branchSnapshot(archive), !!options.forceDeleteBranch)) {
							throw new Error(`Refusing to delete changed or protected branch "${branch}"`);
						}
						return;
					}
					const safeBranch = validateGitRefArg(branch, "branch");
					// A missing checkout on retry carries no evidence that its
					// current branch tip was archived. Only an explicit archive
					// bypass can still request unconditional deletion here.
					const flag = options.skipArchive && options.forceDeleteBranch ? "-D" : "-d";
					if (flag === "-d") {
						if (!await deleteManagedBranchAfterWorktreeRemoval(sourceDir, safeBranch, { archived: false })) {
							throw new Error(`Refusing to delete unmerged or protected branch "${safeBranch}"`);
						}
					} else {
						await withTransientGitLockRetry(async () => {
							await execFile("git", buildGitArgs(sourceDir, ["branch", "-D", "--", safeBranch]), { env: buildCleanGitEnv() });
						});
					}
				}
			});
		} catch (err) {
			primaryErr = err;
			throw err;
		} finally {
			leaveForegroundCleanupCriticalPhase();
			try {
				await settleOrDetachWorktreeDrain(trashRes?.drain, options);
			} catch (drainErr) {
				if (!primaryErr) throw drainErr;
			}
		}
	}

	assertWithinWriteScope(worktreeRoot: string, targetPath: string, writeScope?: readonly string[]): string {
		return assertWithinWriteScope(worktreeRoot, targetPath, writeScope);
	}
}

export function createWorktreeDriver(kind: "git", baseDir?: string): GitWorktreeDriver {
	if (kind !== "git") throw new Error(`Unsupported worktree driver: ${kind}`);
	const explicitBase = baseDir && baseDir.trim() !== "" ? path.resolve(baseDir) : undefined;
	return new GitWorktreeDriver(explicitBase);
}

export {
	releaseExecdWorktreeSessionsBestEffort,
	type ReleaseExecdWorktreeSessionsOptions,
	type ReleaseExecdWorktreeSessionsResult,
};

export {
	archiveWorktreeBeforeDelete, DEFAULT_ARCHIVE_MAX_UNTRACKED_BYTES, DEFAULT_ARCHIVE_RETENTION_MS,
	expireArchivedWorktreeRefs, inspectWorktreeForArchive, listArchivedWorktrees,
	recoverOrphanedGitPseudoRefs, recoverOrphanedGitPseudoRefsSync,
	parseArchiveCommitMessage, restoreArchivedWorktree, WORKTREE_ARCHIVE_REF_PREFIX,
	type ArchivedWorktreeEntry, type ArchivedWorktreeMetadata, type ArchiveWorktreeOptions,
	type ExpireArchivedWorktreeRefsOptions, type ExpireArchivedWorktreeRefsResult,
	type RestoreArchivedWorktreeOptions, type RestoreArchivedWorktreeResult,
	type WorktreeArchiveInspection, type WorktreeArchiveResult,
} from "./archive.ts";

export { runGit } from "./archive-inspect-git.ts";
export { isWorktreeInitializing } from "./git-create.ts";

export {
	atomicTrashRemoveDir, buildCleanGitEnv, buildGitArgs, DEFAULT_GIT_WORKTREE_LOCK_STALE_MS,
	DEFAULT_GIT_WORKTREE_LOCK_TIMEOUT_MS, DEFAULT_INITIALIZING_LOCK_STALE_MS,
	GIT_WORKTREE_LOCK_FILENAME, isTransientGitLockError,
	recoverStaleInitializingWorktreeLocks, resolveGitCommonDir, resolveGitWorktreeSourceRepo, resolveLinkedWorktree,
	resolveWorktreeBaseDir, unlinkSymlinksInWorktreeRoot, validateGitRefArg,
	withGitWorktreeLock, withTemporaryGitIndex, withTransientGitLockRetry, WORKTREE_TRASH_PREFIX,
	type AtomicTrashRemoveResult, type BuildCleanGitEnvOptions, type BuildGitArgsOptions,
	type GitWorktreeLockOptions, type RecoverInitializingLocksResult,
	type ResolveWorktreeBaseDirOptions, type TransientGitLockRetryOptions,
} from "./git-lock.ts";

export {
	areLockfilesMatched, copyAllowlistedEnvFiles, DEFAULT_ENV_ALLOWLIST,
	detectOfflineInstallHint, isSensitiveWorktreeEntry,
	isSensitiveWorktreeSegment, LOCKFILE_CANDIDATES, materializeWorktreeDependencies,
	probeCowBetweenDirs,
	type CowExecFn, type CowKind, type CowProbeResult, type LockfileMatchResult,
	type MaterializeWorktreeDependenciesOptions, type NodeModulesMaterializationStrategy,
	type ProbeCowOptions, type WorktreeMaterializationReport,
} from "./materialize.ts";

export {
	ensureGroupWritableWorktree, LEAF_PINNED_HEAD_FILENAME, writeWorktreePinnedHead,
	type GroupWritableFsOps,
} from "./permissions.ts";

export {
	assertWithinWorktreeRoot, assertWithinWriteScope, assertWorkDirWithinWriteScope,
	isWithinWriteScope, resolveRealPathWithMissingLeaf, WriteScopeViolationError,
} from "./scope.ts";

export {
	pruneOrphanWorktrees, resolveWorktreeGcIntervalMs, startWorktreeGcLoop,
	type OrphanWorktreeGcArchivedEntry, type OrphanWorktreeGcReport,
	type PruneOrphanWorktreesOptions, type WorktreeGcLoopHandle,
} from "./gc.ts";
