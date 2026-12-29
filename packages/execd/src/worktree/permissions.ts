import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { isSubpath } from "./scope.ts";

export const LEAF_PINNED_HEAD_FILENAME = "leaf-pinned-head";

const execFile = promisify(execFileCb);

export interface GroupWritableFsOps {
	stat?: (file: string) => Promise<fs.Stats>;
	chown?: typeof fsp.chown;
	chmod?: typeof fsp.chmod;
	execFile?: (command: string, args: string[], options: { timeout: number }) => Promise<unknown>;
}

const SETFACL_BATCH_SIZE = 256;
const SETFACL_ARGS = ["-d", "-m", "g::rwx", "--"];

async function applyDefaultGroupAcl(dirs: readonly string[], ops: GroupWritableFsOps): Promise<void> {
	const run = ops.execFile ?? execFile;
	for (let i = 0; i < dirs.length; i += SETFACL_BATCH_SIZE) {
		try {
			await run("setfacl", [...SETFACL_ARGS, ...dirs.slice(i, i + SETFACL_BATCH_SIZE)], { timeout: 5_000 });
		} catch {
			return; // Best-effort: setfacl absent or unsupported on filesystem.
		}
	}
}

async function applyGroupWritableEntry(
	file: string, gid: number, ops: GroupWritableFsOps,
): Promise<boolean> {
	const st = await fsp.lstat(file).catch(() => null);
	if (!st || (!st.isFile() && !st.isDirectory())) return false;
	if (st.gid !== gid) {
		// Non-root callers may lack chown permission. Still attempt group write.
		await (ops.chown ?? fsp.chown)(file, -1, gid).catch(() => {});
	}
	const chmod = ops.chmod ?? fsp.chmod;
	const dir = st.isDirectory();
	const mode = st.mode & 0o7777;
	const desired = mode | (dir ? 0o2070 : (mode & 0o111) ? 0o070 : 0o060);
	if (mode !== desired) {
		try {
			await chmod(file, desired);
		} catch {
			if (dir) await chmod(file, desired & ~0o2000).catch(() => {});
		}
	}
	return dir;
}

async function ensureGroupWritableTree(
	root: string, gid: number, ops: GroupWritableFsOps, aclDirs: string[],
): Promise<void> {
	const pending = [root];
	while (pending.length) {
		// Bound I/O even on flat repositories with thousands of files.
		await Promise.all(pending.splice(-64).map(async file => {
			if (path.basename(file) === LEAF_PINNED_HEAD_FILENAME || !(await applyGroupWritableEntry(file, gid, ops))) return;
			aclDirs.push(file);
			const entries = await fsp.readdir(file).catch(() => []);
			for (const name of entries) pending.push(path.join(file, name));
		}));
	}
}

// Only shared service roots need group ownership and inherited ACLs.
export function privateCopyGroup(base: fs.Stats): number | undefined {
	return (base.mode & 0o2020) !== 0 ? base.gid : undefined;
}

async function repairCopyMode(file: string, st: fs.Stats, gid: number | undefined): Promise<void> {
	const dir = st.isDirectory();
	if (!dir && !st.isFile()) return;
	const mode = st.mode & 0o7777;
	let desired = mode | (dir ? 0o700 : 0o600);
	if (gid !== undefined) {
		if (st.gid !== gid) await fsp.chown(file, -1, gid).catch(() => {});
		desired |= dir ? 0o2070 : (mode & 0o111) ? 0o070 : 0o060;
	}
	if (mode === desired) return;
	try {
		await fsp.chmod(file, desired);
	} catch (err) {
		if (!dir || !(desired & 0o2000)) throw err;
		await fsp.chmod(file, desired & ~0o2000);
	}
}

// Repair read-only directories before descent. Combine the permission pass
// with staging filters, without following links or buffering a recursive listing.
export async function preparePrivateCopy(root: string, options: {
	gid?: number;
	signal?: AbortSignal;
	filter?: (file: string, entry: fs.Dirent) => Promise<boolean>;
	directoriesOnly?: boolean;
} = {}): Promise<void> {
	const posix = process.platform !== "win32";
	const pending = [root];
	while (pending.length) {
		options.signal?.throwIfAborted();
		const dir = pending.pop()!;
		const st = await fsp.lstat(dir);
		if (!st.isDirectory()) continue;
		if (posix) await repairCopyMode(dir, st, options.gid);
		const entries = await fsp.readdir(dir, { withFileTypes: true });
		// Bound outstanding I/O and drain every batch before rollback or cleanup.
		const batchSize = 64;
		for (let i = 0; i < entries.length; i += batchSize) {
			options.signal?.throwIfAborted();
			const results = await Promise.allSettled(entries.slice(i, i + batchSize).map(async entry => {
				const file = path.join(dir, entry.name);
				if (options.filter && !(await options.filter(file, entry))) return;
				if (entry.isDirectory()) {
					pending.push(file);
				} else if (posix && !options.directoriesOnly && entry.isFile()) {
					await repairCopyMode(file, await fsp.lstat(file), options.gid);
				}
			}));
			for (const result of results) if (result.status === "rejected") throw result.reason;
		}
	}
}

async function applyGroupWritableRefPath(
	refsRoot: string,
	branch: string,
	targetGid: number,
	ops: GroupWritableFsOps,
): Promise<void> {
	const resolvedRoot = path.resolve(refsRoot);
	const refFile = path.resolve(resolvedRoot, branch);
	if (refFile === resolvedRoot || !isSubpath(resolvedRoot, refFile)) return;
	if (!(await fsp.lstat(refFile).catch(() => null))) return;
	const dirs: string[] = [];
	let cursor = path.dirname(refFile);
	while (cursor !== resolvedRoot && isSubpath(resolvedRoot, cursor)) {
		dirs.push(cursor);
		const parent = path.dirname(cursor);
		if (parent === cursor) break;
		cursor = parent;
	}
	for (let i = dirs.length - 1; i >= 0; i -= 1) {
		await applyGroupWritableEntry(dirs[i]!, targetGid, ops);
	}
	await applyGroupWritableEntry(refFile, targetGid, ops);
}

/**
 * Atomically writes `<gitAdminDir>/leaf-pinned-head` with mode `0o444` pinning the worktree's
 * authorized branch (`refs/heads/<branch>\n`, or `\n` for detached HEAD) so Linux `bwrap`
 * never trusts a sandbox-mutated `<gitDir>/HEAD` across calls.
 */
export function writePinnedHeadFile(
	pinnedPath: string,
	content: string,
	options: { required?: boolean; ignoreChmodError?: boolean } = {},
): boolean {
	let fd: number | null = null;
	try {
		fd = fs.openSync(
			pinnedPath,
			fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
			0o444,
		);
		fs.writeSync(fd, content, null, "utf8");
		fs.closeSync(fd);
		fd = null;
		if (options.ignoreChmodError) {
			try {
				fs.chmodSync(pinnedPath, 0o444);
			} catch {
				// Best-effort: preserve 0o444 under restrictive umask.
			}
		} else {
			fs.chmodSync(pinnedPath, 0o444);
		}
		return true;
	} catch (err) {
		if (options.required) throw err;
		return false;
	} finally {
		if (fd !== null) {
			try {
				fs.closeSync(fd);
			} catch {
				/* ignore */
			}
		}
	}
}

export function writeWorktreePinnedHead(
	gitAdminDir: string, branch?: string, options: { required?: boolean } = {},
): void {
	const pinnedPath = path.join(gitAdminDir, LEAF_PINNED_HEAD_FILENAME);
	const trimmedBranch = branch?.trim() || "";
	const content = `${trimmedBranch ? `refs/heads/${trimmedBranch}` : ""}\n`;
	writePinnedHeadFile(pinnedPath, content, options);
}

/** Keep the pin even on Windows and private roots. Only shared POSIX
 * roots need a permission pass over the checkout, admin files and refs. */
export async function ensureGroupWritableWorktree(
	worktreeDir: string,
	baseDir: string,
	options: { branch?: string; platform?: NodeJS.Platform; fsOps?: GroupWritableFsOps } = {},
): Promise<void> {
	const ops = options.fsOps ?? {};
	const posix = (options.platform ?? process.platform) !== "win32";
	const gid = posix ? await (ops.stat ?? fsp.stat)(baseDir).then(privateCopyGroup, () => undefined) : undefined;
	const aclDirs: string[] = [];
	if (gid !== undefined) await ensureGroupWritableTree(worktreeDir, gid, ops, aclDirs);

	const dotGitPath = path.join(worktreeDir, ".git");
	try {
		if ((await fsp.lstat(dotGitPath)).isFile()) {
			const content = await fsp.readFile(dotGitPath, "utf8");
			const match = /^gitdir:\s*(.+)$/m.exec(content);
			if (match) {
				const gitAdminDir = path.resolve(worktreeDir, match[1]!.trim());
				const worktreesParent = path.dirname(gitAdminDir);
				if (path.basename(worktreesParent) === "worktrees") {
					writeWorktreePinnedHead(gitAdminDir, options.branch);
					if (gid === undefined) return;
					await applyGroupWritableEntry(worktreesParent, gid, ops);
					await ensureGroupWritableTree(gitAdminDir, gid, ops, aclDirs);
					if (options.branch) {
						const rawCommon = (await fsp.readFile(path.join(gitAdminDir, "commondir"), "utf8")).trim();
						if (rawCommon) {
							const commonDir = path.resolve(gitAdminDir, rawCommon);
							await applyGroupWritableRefPath(path.join(commonDir, "refs", "heads"), options.branch, gid, ops);
							await applyGroupWritableRefPath(path.join(commonDir, "logs", "refs", "heads"), options.branch, gid, ops);
						}
					}
				}
			}
		}
	} catch {
		// Best-effort: non-git worktree or inaccessible metadata should not fail creation.
	}

	await applyDefaultGroupAcl(aclDirs, ops);
}
