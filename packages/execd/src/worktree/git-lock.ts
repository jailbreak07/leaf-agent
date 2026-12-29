import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
	DEFAULT_GIT_WORKTREE_LOCK_STALE_MS,
	DEFAULT_GIT_WORKTREE_LOCK_TIMEOUT_MS,
	GIT_WORKTREE_LOCK_FILENAME,
	resolveDefaultLocalDataDir,
	tempWorktreeDirName,
	withGitWorktreeLockOnCommonDir,
} from "../../../platform/src/index.ts";
import { isSubpath } from "./scope.ts";
import {
	assertNeutralizedGitDriverArgs,
	buildCleanGitEnv,
	buildGitArgs,
	collectNeutralizedGitDriverArgs,
	isTransientGitLockError,
	validateGitRefArg,
	withTemporaryGitIndex,
	withTransientGitLockRetry,
	type BuildCleanGitEnvOptions,
	type BuildGitArgsOptions,
	type GitDriverNeutralization,
	type TransientGitLockRetryOptions,
} from "./git-env.ts";
import {
	atomicTrashRemoveDir,
	unlinkSymlinksInWorktreeRoot,
	WORKTREE_TRASH_PREFIX,
	type AtomicTrashRemoveResult,
} from "./safe-remove.ts";

export {
	assertNeutralizedGitDriverArgs,
	atomicTrashRemoveDir,
	buildCleanGitEnv,
	buildGitArgs,
	collectNeutralizedGitDriverArgs,
	isTransientGitLockError,
	unlinkSymlinksInWorktreeRoot,
	validateGitRefArg,
	withTemporaryGitIndex,
	withTransientGitLockRetry,
	WORKTREE_TRASH_PREFIX,
	type AtomicTrashRemoveResult,
	type BuildCleanGitEnvOptions,
	type BuildGitArgsOptions,
	type GitDriverNeutralization,
	type TransientGitLockRetryOptions,
};

const execFile = promisify(execFileCb);

export {
	DEFAULT_GIT_WORKTREE_LOCK_STALE_MS,
	DEFAULT_GIT_WORKTREE_LOCK_TIMEOUT_MS,
	GIT_WORKTREE_LOCK_FILENAME,
};
export const DEFAULT_INITIALIZING_LOCK_STALE_MS = 5 * 60 * 1000;
export const DEFAULT_INITIALIZING_RECOVERY_COOLDOWN_MS = 10_000;
const LOCK_CONTENTION_RECOVERY_THRESHOLD_MS = 25;
const MIN_CONTENDED_RECOVERY_GAP_MS = 1_000;
const MAX_RECOVERY_COOLDOWN_ENTRIES = 256;
const JITTERED_LOCK_POLL_MIN_MS = 12;
const JITTERED_LOCK_POLL_MAX_BASE_MS = 18; // withFileLock adds [0, pollMs) jitter => 12..35ms

const lastInitializingRecoveryAtByCommonDir = new Map<string, number>();

function computeJitteredWorktreeLockPollMs(): number {
	return (
		JITTERED_LOCK_POLL_MIN_MS +
		Math.floor(Math.random() * (JITTERED_LOCK_POLL_MAX_BASE_MS - JITTERED_LOCK_POLL_MIN_MS + 1))
	);
}

function recordInitializingRecoveryTimestamp(commonDir: string, nowMs: number): void {
	if (
		lastInitializingRecoveryAtByCommonDir.size >= MAX_RECOVERY_COOLDOWN_ENTRIES &&
		!lastInitializingRecoveryAtByCommonDir.has(commonDir)
	) {
		const oldestKey = lastInitializingRecoveryAtByCommonDir.keys().next().value;
		if (oldestKey !== undefined) lastInitializingRecoveryAtByCommonDir.delete(oldestKey);
	}
	lastInitializingRecoveryAtByCommonDir.delete(commonDir);
	lastInitializingRecoveryAtByCommonDir.set(commonDir, nowMs);
}

/** Test helper to clear per-repo initializing-lock recovery cooldown state. */
export function resetGitWorktreeLockRecoveryCooldownForTests(): void {
	lastInitializingRecoveryAtByCommonDir.clear();
}

function isWorktreeLockFailure(err: unknown): boolean {
	if (isTransientGitLockError(err)) return true;
	const msg = err instanceof Error ? err.message : String(err ?? "");
	return /\b(?:initializing|locked worktree|is locked)\b/i.test(msg) || /worktrees[\\/][^\\/]+[\\/]locked\b/i.test(msg);
}

export interface ResolveWorktreeBaseDirOptions {
	/** Source repository directory (retained for call-site compatibility; default base uses `<dataDir>/worktrees`). */
	sourceDir?: string;
	platform?: NodeJS.Platform;
	/** Optional test hook to override directory writability checks. */
	isDirWritable?: (dirPath: string) => boolean;
}

export interface GitWorktreeLockOptions {
	timeoutMs?: number;
	staleMs?: number;
	heartbeatMs?: number;
	pollMs?: number;
	initializingLockStaleMs?: number;
	initializingRecoveryCooldownMs?: number;
	recoverInitializingLocks?: boolean;
	platform?: NodeJS.Platform;
}

export interface RecoverInitializingLocksResult {
	unlocked: string[];
	preserved: string[];
}

function isWritableDir(dirPath: string): boolean {
	try {
		const st = fs.statSync(dirPath);
		if (!st.isDirectory()) return false;
		fs.accessSync(dirPath, fs.constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

function isUsableDefaultWorktreeBase(
	dataDir: string,
	candidate: string,
	checkWritable: (dirPath: string) => boolean,
): boolean {
	try {
		const candidateSt = fs.lstatSync(candidate, { throwIfNoEntry: false });
		if (candidateSt) {
			return !candidateSt.isSymbolicLink() && candidateSt.isDirectory() && checkWritable(candidate);
		}
		const dataSt = fs.lstatSync(dataDir, { throwIfNoEntry: false });
		if (dataSt) {
			return !dataSt.isSymbolicLink() && dataSt.isDirectory() && checkWritable(dataDir);
		}
		let cursor = path.dirname(dataDir);
		while (cursor && cursor !== path.dirname(cursor)) {
			const st = fs.lstatSync(cursor, { throwIfNoEntry: false });
			if (st) {
				return !st.isSymbolicLink() && st.isDirectory() && checkWritable(cursor);
			}
			cursor = path.dirname(cursor);
		}
		return false;
	} catch {
		return false;
	}
}

/**
 * Resolves the base directory for managed worktrees:
 * 1. Explicit `explicit` argument;
 * 2. `LEAF_WORKTREE_BASE_DIR` environment variable;
 * 3. `<dataDir>/worktrees` (derived from `resolveDefaultLocalDataDir`) when non-symlinked and writable;
 * 4. Under `/var/tmp` (UID-specific on Linux) when `/var/tmp` is writable;
 * 5. Fallback: same directory name under `os.tmpdir()`.
 */
export function resolveWorktreeBaseDir(
	env: NodeJS.ProcessEnv = process.env,
	explicit?: string,
	options: ResolveWorktreeBaseDirOptions = {},
): string {
	if (explicit && explicit.trim() !== "") return path.resolve(explicit);
	const fromEnv = env.LEAF_WORKTREE_BASE_DIR;
	if (fromEnv && fromEnv.trim() !== "") return path.resolve(fromEnv);

	const platform = options.platform ?? process.platform;
	const checkWritable = options.isDirWritable ?? isWritableDir;
	const defaultDataDir = resolveDefaultLocalDataDir({ env, platform });
	const defaultWorktreesDir = path.join(defaultDataDir, "worktrees");
	if (isUsableDefaultWorktreeBase(defaultDataDir, defaultWorktreesDir, checkWritable)) {
		return defaultWorktreesDir;
	}

	const root = platform !== "win32" && checkWritable("/var/tmp") ? "/var/tmp" : os.tmpdir();
	return path.join(root, tempWorktreeDirName(platform));
}

export async function resolveGitCommonDir(
	dir: string,
	options: { platform?: NodeJS.Platform; safeDirectory?: boolean } = {},
): Promise<string | null> {
	const abs = path.resolve(dir);
	if (!fs.existsSync(abs)) return null;
	try {
		const { stdout } = await execFile(
			"git",
			buildGitArgs(abs, ["rev-parse", "--git-common-dir"], {
				platform: options.platform,
				noOptionalLocks: true,
				safeDirectory: options.safeDirectory ?? true,
			}),
			{
				maxBuffer: 1024 * 1024,
				timeout: 10_000,
				env: buildCleanGitEnv(process.env, { noOptionalLocks: true }),
			},
		);
		const raw = stdout.trim();
		if (!raw) return null;
		const resolved = path.resolve(abs, raw);
		try {
			return fs.realpathSync(resolved);
		} catch {
			return resolved;
		}
	} catch {
		// Fallback for already-gitdir paths or bare repositories
		if (fs.existsSync(path.join(abs, "HEAD")) && fs.existsSync(path.join(abs, "objects"))) {
			try {
				return fs.realpathSync(abs);
			} catch {
				return abs;
			}
		}
		return null;
	}
}

function isForbiddenSourceRepoRoot(realPath: string): boolean {
	const roots = new Set<string>([
		"/",
		"/etc",
		"/private/etc",
		"/proc",
		"/sys",
		"/dev",
		"/tmp",
		"/private/tmp",
		"/var",
		"/private/var",
		"/var/tmp",
		"/private/var/tmp",
		"/root",
	]);
	for (const candidate of [os.homedir(), os.tmpdir()]) {
		try {
			roots.add(fs.realpathSync(path.resolve(candidate)));
		} catch {
			roots.add(path.resolve(candidate));
		}
	}
	return roots.has(realPath);
}

async function readGitPointer(file: string): Promise<string> {
	const st = await fsp.lstat(file);
	if (!st.isFile() || st.nlink !== 1 || st.size > 4096) throw new Error("Unsafe Git pointer");
	const value = (await fsp.readFile(file, "utf8")).replace(/\r?\n$/, "");
	if (!value || value !== value.trim() || /[\x00-\x1f\x7f\uFFFD]/.test(value)) throw new Error("Invalid Git pointer");
	return value;
}

// Resolve before normalizing ".." so a symlink followed by ".." cannot change Git's interpretation.
function pointerTarget(base: string, raw: string): string {
	return fs.realpathSync.native(path.isAbsolute(raw) ? raw : base + path.sep + raw);
}

export async function listRegisteredWorktrees(repo: string, env = process.env) {
	const { stdout } = await execFile(
		"git", buildGitArgs(repo, ["worktree", "list", "--porcelain", "-z", "--expire", "now"], { safeDirectory: true }),
		{ env: buildCleanGitEnv(env), timeout: 10_000, maxBuffer: 16 * 1024 * 1024 },
	);
	return stdout.split("\0\0").filter(Boolean).map(record => {
		const [first, ...fields] = record.split("\0");
		if (!first?.startsWith("worktree ")) throw new Error("Invalid git worktree list record");
		const dir = first.slice("worktree ".length);
		if (!path.isAbsolute(dir) || dir.includes("\uFFFD")) throw new Error("Invalid registered worktree path");
		return {
			dir: path.resolve(dir),
			prunable: fields.some(field => field === "prunable" || field.startsWith("prunable ")),
		};
	});
}

/**
 * Git considers a missing .git pointer sufficient to prune the index too.
 * Temporarily lock those registrations so pruning a sibling cannot destroy
 * the staged files of an existing checkout. Call under the repo lock.
 */
export async function pruneMissingWorktreeMetadata(repo: string, env = process.env): Promise<void> {
	const git = (...args: string[]) => execFile("git", buildGitArgs(repo, ["worktree", ...args], { safeDirectory: true }), {
		env: buildCleanGitEnv(env), timeout: 10_000,
	});
	await withTransientGitLockRetry(async () => {
		const locked: string[] = [];
		try {
			for (const { dir, prunable } of await listRegisteredWorktrees(repo, env)) {
				if (!prunable) continue;
				try {
					await fsp.lstat(dir);
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
					throw err;
				}
				await git("lock", "--reason", "Leaf: preserve missing .git during prune", "--", dir);
				locked.push(dir);
			}
			await git("prune", "--expire", "now");
		} finally {
			for (const dir of locked) await git("unlock", "--", dir).catch(() => {});
		}
	});
}

export async function resolveGitFilePointer(worktreeDir: string): Promise<string> {
	const pointer = await readGitPointer(path.join(worktreeDir, ".git"));
	if (!pointer.startsWith("gitdir: ")) throw new Error("Invalid .git pointer");
	return pointerTarget(worktreeDir, pointer.slice(8));
}

export async function resolveLinkedWorktree(worktreeDir: string): Promise<{
	gitDir: string; commonDir: string; repoDir: string;
} | null> {
	try {
		const wt = fs.realpathSync.native(worktreeDir);
		const dotGit = path.join(wt, ".git");
		const gitDir = await resolveGitFilePointer(wt);
		const commonDir = pointerTarget(gitDir, await readGitPointer(path.join(gitDir, "commondir")));
		if (path.dirname(gitDir) !== path.join(commonDir, "worktrees")) return null;
		if (pointerTarget(gitDir, await readGitPointer(path.join(gitDir, "gitdir"))) !== dotGit) return null;
		const repoDir = path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir;
		if (isSubpath(wt, repoDir) || repoDir === wt || isForbiddenSourceRepoRoot(repoDir)) return null;
		if (!(await fsp.lstat(path.join(commonDir, "objects"))).isDirectory() ||
			!(await fsp.lstat(path.join(commonDir, "HEAD"))).isFile() ||
			(await fsp.readdir(commonDir)).includes("commondir")) return null;
		return { gitDir, commonDir, repoDir };
	} catch {
		return null;
	}
}

export async function resolveGitWorktreeSourceRepo(worktreeDir: string): Promise<string | null> {
	return (await resolveLinkedWorktree(worktreeDir))?.repoDir ?? null;
}

/** After atomic rename, only unlock the stale entry. Never delete a replacement at the old path. */
export async function unlockTrashedGitWorktree(
	sourceRepo: string,
	worktreePath: string,
	timeoutMs?: number,
): Promise<void> {
	const execOpts = { env: buildCleanGitEnv(), ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}) };
	await withTransientGitLockRetry(() =>
		execFile("git", buildGitArgs(sourceRepo, ["worktree", "unlock", "--", worktreePath]), execOpts),
	).catch(() => {});
}

async function computeInitializingActivityMs(adminDir: string, lockMtimeMs: number): Promise<number> {
	let latest = lockMtimeMs;
	try {
		const idxStat = await fsp.lstat(path.join(adminDir, "index"));
		if (!idxStat.isSymbolicLink() && idxStat.mtimeMs > latest) latest = idxStat.mtimeMs;
	} catch {
		// index may not exist yet
	}
	try {
		const gitdirFile = path.join(adminDir, "gitdir");
		const gdStat = await fsp.lstat(gitdirFile);
		if (gdStat.isFile() && !gdStat.isSymbolicLink()) {
			const raw = (await fsp.readFile(gitdirFile, "utf8")).trim();
			if (raw) {
				const dotGitTarget = path.resolve(adminDir, raw);
				const wtDir = path.dirname(dotGitTarget);
				for (const p of [dotGitTarget, wtDir]) {
					try {
						const pStat = await fsp.lstat(p);
						if (!pStat.isSymbolicLink() && pStat.mtimeMs > latest) latest = pStat.mtimeMs;
					} catch {
						// worktree dir may not exist
					}
				}
			}
		}
	} catch {
		// gitdir may not exist yet
	}
	return latest;
}

/**
 * Auto-detects and unlocks crashed `git worktree add` locks where
 * `<gitCommonDir>/worktrees/<name>/locked` still contains `"initializing"` past `staleMs`
 * AND no active checkout activity is observed in the worktree directory or index.
 * Never removes manual user locks (any other lock reason or empty lock file).
 */
export async function recoverStaleInitializingWorktreeLocks(
	gitCommonDir: string,
	options: { staleMs?: number; now?: number; force?: boolean } = {},
): Promise<RecoverInitializingLocksResult> {
	const result: RecoverInitializingLocksResult = { unlocked: [], preserved: [] };
	const worktreesAdminDir = path.join(gitCommonDir, "worktrees");
	let entries: fs.Dirent[];
	try {
		entries = await fsp.readdir(worktreesAdminDir, { withFileTypes: true });
	} catch {
		return result;
	}

	const staleMs =
		typeof options.staleMs === "number" && Number.isFinite(options.staleMs)
			? Math.max(0, options.staleMs)
			: DEFAULT_INITIALIZING_LOCK_STALE_MS;
	const now = options.now ?? Date.now();

	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const adminDir = path.join(worktreesAdminDir, entry.name);
		const lockFile = path.join(adminDir, "locked");
		let st: fs.Stats;
		try {
			st = await fsp.lstat(lockFile);
		} catch {
			continue;
		}
		if (!st.isFile() || st.isSymbolicLink()) continue;

		let content = "";
		try {
			content = (await fsp.readFile(lockFile, "utf8")).trim();
		} catch {
			continue;
		}

		if (content.toLowerCase() === "initializing") {
			const latestActivityMs = options.force
				? st.mtimeMs
				: await computeInitializingActivityMs(adminDir, st.mtimeMs);
			const ageMs = now - latestActivityMs;
			if (options.force === true || ageMs >= staleMs) {
				try {
					await fsp.unlink(lockFile);
					result.unlocked.push(entry.name);
				} catch {
					// Already removed concurrently.
				}
			} else {
				result.preserved.push(entry.name);
			}
		} else {
			result.preserved.push(entry.name);
		}
	}

	return result;
}

/**
 * Serializes `git worktree add/remove/prune` operations across processes via `@leaf/platform`
 * `withFileLock` on `<gitCommonDir>/leaf-worktree.lock` (`O_CREAT | O_EXCL | O_NOFOLLOW`),
 * with periodic mtime heartbeat, atomic `.reclaim.lock` + `(dev, ino)` stale reclamation,
 * Linux zombie-aware PID liveness protection, fail-closed commonDir resolution, and
 * crashed `initializing` worktree lock recovery.
 */
export async function withGitWorktreeLock<T>(
	repoOrCommonDir: string,
	op: string,
	fn: (gitCommonDir: string) => Promise<T>,
	options: GitWorktreeLockOptions = {},
): Promise<T> {
	const commonDir = await resolveGitCommonDir(repoOrCommonDir, {
		platform: options.platform,
		safeDirectory: true,
	});
	if (!commonDir) {
		throw new Error(
			`Failed to resolve git common dir for "${repoOrCommonDir}" (${op}); refusing unlocked git worktree operation`,
		);
	}

	const lockPath = path.join(commonDir, GIT_WORKTREE_LOCK_FILENAME);
	const cooldownMs =
		typeof options.initializingRecoveryCooldownMs === "number" &&
		Number.isFinite(options.initializingRecoveryCooldownMs)
			? Math.max(0, options.initializingRecoveryCooldownMs)
			: DEFAULT_INITIALIZING_RECOVERY_COOLDOWN_MS;
	const lockOptions = {
		...options,
		pollMs:
			typeof options.pollMs === "number" && Number.isFinite(options.pollMs)
				? Math.max(5, Math.trunc(options.pollMs))
				: computeJitteredWorktreeLockPollMs(),
	};
	const waitStartMs = Date.now();
	let entered = false;
	try {
		return await withGitWorktreeLockOnCommonDir(
			commonDir,
			op,
			async () => {
				entered = true;
				let ranRecovery = false;
				if (options.recoverInitializingLocks !== false) {
					const nowMs = Date.now();
					const waitedMs = nowMs - waitStartMs;
					const lastScanAt = lastInitializingRecoveryAtByCommonDir.get(commonDir);
					const cooldownElapsed = lastScanAt === undefined || nowMs - lastScanAt >= cooldownMs;
					const contendedStall =
						waitedMs >= LOCK_CONTENTION_RECOVERY_THRESHOLD_MS &&
						(lastScanAt === undefined ||
							nowMs - lastScanAt >= Math.min(cooldownMs, MIN_CONTENDED_RECOVERY_GAP_MS));
					if (cooldownElapsed || contendedStall) {
						ranRecovery = true;
						recordInitializingRecoveryTimestamp(commonDir, nowMs);
						await recoverStaleInitializingWorktreeLocks(commonDir, {
							staleMs: options.initializingLockStaleMs,
						}).catch(() => {});
					}
				}
				try {
					return await fn(commonDir);
				} catch (fnErr) {
					if (options.recoverInitializingLocks !== false && !ranRecovery && isWorktreeLockFailure(fnErr)) {
						// Clear cooldown and proactively sweep stale initializing locks after a lock error
						// so the next retry succeeds immediately without waiting for the cooldown window.
						lastInitializingRecoveryAtByCommonDir.delete(commonDir);
						await recoverStaleInitializingWorktreeLocks(commonDir, {
							staleMs: options.initializingLockStaleMs,
						}).catch(() => {});
					}
					throw fnErr;
				}
			},
			lockOptions,
		);
	} catch (err) {
		if (!entered && err instanceof Error && !err.message.startsWith("Timed out waiting for git worktree lock")) {
			throw new Error(`Failed to acquire git worktree lock "${lockPath}" for ${op}: ${err.message}`);
		}
		throw err;
	}
}
