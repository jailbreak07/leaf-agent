import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
	removeDirViaAtomicTrash,
	toWindowsExtendedPath,
	type AtomicTrashFsOps,
} from "../../../platform/src/index.ts";

const openRemovalDirectory = removeDirViaAtomicTrash.openDirectory;
type RemovalDirectory = Awaited<ReturnType<typeof openRemovalDirectory>>;

export const WORKTREE_TRASH_PREFIX = ".leaf-wt-trash-";
const DEFAULT_UNLINK_SCAN_CONCURRENCY = 16;
const FLAT_DIR_YIELD_EVERY = 2048;

type DirentLike = Pick<
	fs.Dirent,
	| "name"
	| "isFile"
	| "isDirectory"
	| "isSymbolicLink"
	| "isFIFO"
	| "isSocket"
	| "isCharacterDevice"
	| "isBlockDevice"
>;

function isDirentTypeKnown(entry: DirentLike): boolean {
	return (
		entry.isFile() ||
		entry.isDirectory() ||
		entry.isSymbolicLink() ||
		entry.isFIFO() ||
		entry.isSocket() ||
		entry.isCharacterDevice() ||
		entry.isBlockDevice()
	);
}

async function relaxDirectoryOwnerRwx(dir: RemovalDirectory): Promise<boolean> {
	try {
		await dir.check();
		const st = await fsp.stat(dir.path);
		const currentPerms = st.mode & 0o7777;
		if ((currentPerms & 0o700) !== 0o700) {
			await dir.check();
			await fsp.chmod(dir.path, currentPerms | 0o700);
		}
		return true;
	} catch {
		return false;
	}
}

export interface AtomicTrashRemoveOptions {
	unlinkSymlinks?: boolean;
	deferDrain?: boolean;
	beforeBackgroundDrain?: () => Promise<void>;
	platform?: NodeJS.Platform;
	onDrainError?: (err: unknown, trashedPath: string) => void;
	fsOps?: Partial<AtomicTrashFsOps>;
	maxDrainPasses?: number;
	baseDelayMs?: number;
}

export interface AtomicTrashRemoveResult {
	removed: boolean;
	trashedPath?: string;
	/** When deferDrain is set, the final list is available after drain() settles. */
	unlinkedSymlinks: string[];
	/** Optional async drain handle populated when `deferDrain: true` (must be awaited outside locks). */
	drain?: () => Promise<void>;
	/** Populated when draining the target or trashed directory failed. */
	drainError?: string;
}

async function unlinkSymlinkOrJunction(
	entryPath: string,
	platform: NodeJS.Platform = process.platform,
	parent?: RemovalDirectory,
): Promise<void> {
	try {
		await parent?.check();
		await fsp.unlink(entryPath);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT") return;
		// On Windows, NTFS directory junctions may reject unlink with EISDIR/EPERM; rmdir removes the reparse point safely.
		if (platform === "win32" && (code === "EISDIR" || code === "EPERM" || code === "EACCES")) {
			try {
				await parent?.check();
				await fsp.rmdir(entryPath);
				return;
			} catch (rmdirErr) {
				if ((rmdirErr as NodeJS.ErrnoException)?.code === "ENOENT") return;
				throw rmdirErr;
			}
		}
		// On POSIX, a symlink inside a read-only parent directory (e.g. 0o555) rejects unlink with EACCES.
		// Relax ONLY the parent directory permissions (preserving group/other bits; never chmod a symlink) and retry unlink once.
		if (code === "EACCES" || code === "EPERM") {
			if (parent && await relaxDirectoryOwnerRwx(parent)) {
				await parent.check();
				try {
					await fsp.unlink(entryPath);
					return;
				} catch (retryErr) {
					if ((retryErr as NodeJS.ErrnoException)?.code === "ENOENT") return;
					throw retryErr;
				}
			}
		}
		throw err;
	}
}

/**
 * Unlinks symlinks and NTFS junctions in a live worktree, excluding .git metadata.
 * Trash removal performs its own guarded traversal after rename.
 *
 * Uses `Dirent` type bits directly from `readdir({ withFileTypes: true })` with bounded
 * directory-level concurrency, falling back to `lstat` only when `Dirent` reports an
 * unknown type (`DT_UNKNOWN`).
 */
export async function unlinkSymlinksInWorktreeRoot(
	worktreeDir: string,
	options: {
		platform?: NodeJS.Platform;
		relaxPermissions?: boolean;
		bestEffortOnPermissionError?: boolean;
		concurrency?: number;
		readdirFn?: (dir: string) => Promise<DirentLike[]>;
		lstatFn?: (target: string) => Promise<fs.Stats>;
	} = {},
): Promise<string[]> {
	const platform = options.platform ?? process.platform;
	const relaxPermissions = options.relaxPermissions !== false;
	const bestEffortOnPerm = options.bestEffortOnPermissionError === true;
	const concurrency = Math.max(1, Math.min(64, Math.floor(options.concurrency ?? DEFAULT_UNLINK_SCAN_CONCURRENCY)));
	const readdirFn = options.readdirFn ?? ((dir: string) => fsp.readdir(dir, { withFileTypes: true }));
	const lstatFn = options.lstatFn ?? fsp.lstat;
	const unlinked: string[] = [];

	const handleUnlink = async (extPath: string, relPath: string, parent?: RemovalDirectory): Promise<void> => {
		try {
			await unlinkSymlinkOrJunction(extPath, platform, parent);
			unlinked.push(relPath);
		} catch (unlinkErr) {
			const code = (unlinkErr as NodeJS.ErrnoException)?.code;
			if (bestEffortOnPerm && (code === "EACCES" || code === "EPERM")) {
				return;
			}
			throw unlinkErr;
		}
	};

	if (!worktreeDir.trim()) throw new Error("Missing worktree path");
	const extRoot = toWindowsExtendedPath(path.resolve(worktreeDir), platform);
	let rootStat: fs.Stats;
	try {
		rootStat = await lstatFn(extRoot);
	} catch {
		return unlinked;
	}
	if (rootStat.isSymbolicLink()) {
		await handleUnlink(extRoot, path.basename(worktreeDir));
		return unlinked;
	}
	if (!rootStat.isDirectory()) {
		return unlinked;
	}

	const queue = [""];
	let active = 0;
	let fatalErr: unknown = null;

	await new Promise<void>((resolve, reject) => {
		const scanDirectory = async (prefix: string): Promise<void> => {
			// A queued prefix may be arbitrarily stale. Open every segment relative
			// to a pinned parent, never the concatenated path from readdir.
			let dir: RemovalDirectory | undefined;
			try {
				dir = await openRemovalDirectory(extRoot, undefined, platform);
				for (const name of prefix ? prefix.split("/") : []) {
					const parent = dir;
					dir = await openRemovalDirectory(path.join(parent.path, name), parent, platform);
					await parent.close();
				}
				await scanPinned(dir, prefix);
			} catch (err) {
				if (!["ENOENT", "ENOTDIR", "ELOOP"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
			} finally {
				await dir?.close();
			}
		};

		const scanPinned = async (dir: RemovalDirectory, prefix: string): Promise<void> => {
			const extDir = dir.path;
			let entries: DirentLike[];
			try {
				await dir.check();
				entries = await readdirFn(extDir);
			} catch (err) {
				const code = (err as NodeJS.ErrnoException)?.code;
				if (relaxPermissions && (code === "EACCES" || code === "EPERM")) {
					const relaxed = await relaxDirectoryOwnerRwx(dir);
					if (!relaxed) return;
					try {
						await dir.check();
						entries = await readdirFn(extDir);
					} catch {
						return;
					}
				} else {
					return;
				}
			}

			let scannedInDir = 0;
			let pushedChildDir = false;
			const slowEntries: Array<{ entry: DirentLike; isKnownLink: boolean }> = [];

			for (const entry of entries) {
				if (entry.isSymbolicLink()) {
					slowEntries.push({ entry, isKnownLink: true });
					continue;
				}
				if (entry.isDirectory()) {
					// Never descend inside .git metadata directory (a symlinked .git was caught above).
					if (entry.name === ".git") continue;
					const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
					queue.push(relPath);
					pushedChildDir = true;
					continue;
				}
				if (isDirentTypeKnown(entry)) {
					// Regular file, FIFO, socket, or device: zero lstat required.
					continue;
				}
				slowEntries.push({ entry, isKnownLink: false });
			}

			if (pushedChildDir) {
				pump();
			}

			for (const { entry, isKnownLink } of slowEntries) {
				if (fatalErr !== null) return;
				scannedInDir += 1;
				if (scannedInDir % FLAT_DIR_YIELD_EVERY === 0) {
					await new Promise<void>((r) => setImmediate(r));
				}
				const extPath = path.join(extDir, entry.name);
				const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
				if (isKnownLink) {
					await handleUnlink(extPath, relPath, dir);
					continue;
				}
				// DT_UNKNOWN fallback: inspect via lstat.
				let st: fs.Stats;
				try {
					await dir.check();
					st = await lstatFn(extPath);
				} catch {
					continue;
				}
				if (st.isSymbolicLink()) {
					await handleUnlink(extPath, relPath, dir);
					continue;
				}
				if (entry.name !== ".git" && st.isDirectory()) {
					queue.push(relPath);
					pump();
				}
			}
		};

		const pump = (): void => {
			if (fatalErr !== null) {
				if (active === 0) reject(fatalErr);
				return;
			}
			if (queue.length === 0 && active === 0) {
				resolve();
				return;
			}
			while (fatalErr === null && active < concurrency && queue.length > 0) {
				const next = queue.pop()!;
				active += 1;
				void scanDirectory(next).then(
					() => {
						active -= 1;
						pump();
					},
					(err: unknown) => {
						if (fatalErr === null) fatalErr = err;
						active -= 1;
						pump();
					},
				);
			}
		};

		pump();
	});

	return unlinked;
}

/**
 * Safely deletes a worktree directory:
 * 1. Never follows a top-level symlink (unlinks it without touching its target);
 * 2. Atomically renames to a sibling trash path before inspecting descendants;
 * 3. Unlinks links as leaves during the drain (or returns a deferred drain so
 *    callers can drain outside `withGitWorktreeLock`), surfacing any drain failure instead of
 *    silently swallowing it.
 */
export async function atomicTrashRemoveDir(
	targetDir: string,
	options: AtomicTrashRemoveOptions = {},
): Promise<AtomicTrashRemoveResult> {
	const platform = options.platform ?? process.platform;
	if (!targetDir.trim()) throw new Error("Missing worktree path");
	const extTarget = toWindowsExtendedPath(path.resolve(targetDir), platform);

	let st: fs.Stats;
	try {
		st = await fsp.lstat(extTarget);
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
			return { removed: true, unlinkedSymlinks: [] };
		}
		throw err;
	}

	if (st.isSymbolicLink()) {
		await unlinkSymlinkOrJunction(extTarget, platform);
		return { removed: true, unlinkedSymlinks: [path.basename(targetDir)] };
	}

	// No pre-rename walk. With deferDrain this list is final once drain() settles.
	const unlinkedSymlinks: string[] = [];
	const alreadyTrashed = path.basename(targetDir).startsWith(WORKTREE_TRASH_PREFIX);
	const sharedRemoveOpts = {
		platform,
		trashPrefix: WORKTREE_TRASH_PREFIX,
		...(options.unlinkSymlinks === false ? {} : {
			onSymlink: (relative: string) => { unlinkedSymlinks.push(relative); },
		}),
		...(options.fsOps ? { fsOps: options.fsOps } : {}),
		...(options.maxDrainPasses !== undefined ? { maxDrainPasses: options.maxDrainPasses } : {}),
		...(options.baseDelayMs !== undefined ? { baseDelayMs: options.baseDelayMs } : {}),
	};

	if (options.deferDrain) {
		let capturedDrainErr: unknown = null;
		const res = await removeDirViaAtomicTrash(extTarget, {
			...sharedRemoveOpts,
			backgroundDrain: true,
			lazyDrain: true,
			...(options.beforeBackgroundDrain ? { beforeBackgroundDrain: options.beforeBackgroundDrain } : {}),
			onDrainError: (err, trashedPath) => {
				capturedDrainErr = err;
				options.onDrainError?.(err, trashedPath);
			},
		});
		// Attach a passive settlement handler so callers that throw before draining never trigger
		// an unhandledRejection, while `drain()` itself still surfaces any failure.
		const settledDrain = res.drainPromise.then(
			(stats) => ({ ok: true as const, stats }),
			(err: unknown) => ({ ok: false as const, err }),
		);
		const drainedPath = res.renamed && res.trashedPath ? res.trashedPath : extTarget;
		const checkRemovedOnDisk = (): boolean =>
			options.fsOps ? false : !fs.existsSync(drainedPath);

		const result: AtomicTrashRemoveResult = {
			removed: checkRemovedOnDisk(),
			...(res.trashedPath ? { trashedPath: res.trashedPath } : {}),
			unlinkedSymlinks,
		};

		const finishDrain = async (): Promise<void> => {
			res.startDrain?.();
			const outcome = await settledDrain;
			const remainingPath = res.trashedPath ?? extTarget;
			if (!outcome.ok) {
				result.removed = false;
				result.drainError = outcome.err instanceof Error ? outcome.err.message : String(outcome.err);
				throw outcome.err;
			}
			const diskRemoved = options.fsOps
				? outcome.stats.completed && !capturedDrainErr
				: !fs.existsSync(drainedPath);
			result.removed = outcome.stats.completed && !capturedDrainErr && diskRemoved;
			if (!result.removed) {
				const err =
					capturedDrainErr ??
					new Error(
						`Failed to drain worktree trash directory "${remainingPath}" after ${outcome.stats.passes} pass(es)`,
					);
				result.drainError = err instanceof Error ? err.message : String(err);
				throw err;
			}
		};

		if (!res.renamed) {
			// If atomic rename failed (e.g. EXDEV/EBUSY), finish in-place drain synchronously so
			// live targetDir is never raced by callers.
			await finishDrain();
		}
		result.drain = finishDrain;
		return result;
	}

	const res = await removeDirViaAtomicTrash(extTarget, {
		...sharedRemoveOpts,
		backgroundDrain: false,
		skipRename: alreadyTrashed,
	});
	const drainedPath = res.renamed && res.trashedPath ? res.trashedPath : extTarget;
	const removed = options.fsOps ? true : !fs.existsSync(drainedPath);
	if (!removed) {
		throw new Error(`Worktree trash directory still exists after drain: "${drainedPath}"`);
	}
	return {
		removed,
		...(res.trashedPath ? { trashedPath: res.trashedPath } : {}),
		unlinkedSymlinks,
	};
}
