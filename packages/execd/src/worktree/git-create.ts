import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isProcessAlive, withFileLock } from "../../../platform/src/index.ts";
import { runGit } from "./archive-inspect-git.ts";
import { atomicTrashRemoveDir, pruneMissingWorktreeMetadata, resolveLinkedWorktree, withGitWorktreeLock, withTransientGitLockRetry } from "./git-lock.ts";
import { writeWorktreePinnedHead } from "./permissions.ts";

const STALE_MS = 120_000;

// Protect even the interval before Git writes .git. A sibling survives checkout,
// cannot collide with tracked files, and is visible to GC in other processes.
function leasePath(target: string): string {
	const key = createHash("sha256").update(path.basename(target)).digest("hex");
	return path.join(path.dirname(target), `.leaf-init-${key}.lock`);
}

// The platform lock and its reclaim guard both carry { pid, host }. Only
// remove a known dead local owner's stale file. Remote owners rely on mtime
// for checkout protection, but we cannot establish their death to unlink.
async function inspectLease(file: string, now: number, sweep: boolean): Promise<boolean> {
	try {
		const stat = await fsp.lstat(file);
		if (!stat.isFile() || stat.nlink !== 1) return false;
		if (!Number.isFinite(now) || now - stat.mtimeMs < STALE_MS) return true;
		if (stat.size > 4096) return false;
		const handle = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | fs.constants.O_NONBLOCK);
		try {
			const opened = await handle.stat();
			if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.mtimeMs !== stat.mtimeMs) return true;
			const buffer = Buffer.alloc(4096);
			const { bytesRead } = await handle.read(buffer);
			let owner;
			try {
				owner = JSON.parse(buffer.toString("utf8", 0, bytesRead));
			} catch {
				return false;
			}
			if (owner?.host !== os.hostname() || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
			if (isProcessAlive(owner.pid)) return true;
			if (sweep) {
				const current = await fsp.lstat(file);
				if (current.isFile() && current.nlink === 1 && current.dev === opened.dev &&
					current.ino === opened.ino && current.mtimeMs === opened.mtimeMs) await fsp.unlink(file);
			}
			return false;
		} finally {
			await handle.close();
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw err;
	}
}

export function isWorktreeInitializing(target: string, now = Date.now()): Promise<boolean> {
	return inspectLease(leasePath(target), now, false);
}

export async function sweepInitializationLeases(
	base: string, entries: fs.Dirent[], now: number, errors: Array<{ path: string; error: string }>,
): Promise<void> {
	for (const entry of entries) {
		if (entry.isFile() && /^\.leaf-init-[a-f0-9]{64}\.lock(?:\.reclaim\.lock)?$/.test(entry.name)) {
			const file = path.join(base, entry.name);
			try {
				await inspectLease(file, now, true);
			} catch (err) {
				errors.push({ path: file, error: err instanceof Error ? err.message : String(err) });
			}
		}
	}
}

async function rollbackGitWorktree(
	source: string, target: string, createdGitDir: string, oid: string, branch?: string, platform?: NodeJS.Platform,
): Promise<void> {
	// A failed checkout must never authorize deletion of a replacement directory.
	const linked = await resolveLinkedWorktree(target);
	if (linked?.gitDir !== createdGitDir || !(await fsp.lstat(target)).isDirectory()) {
		throw new Error(`Refusing rollback of unverified worktree "${target}"`);
	}
	const trash = await atomicTrashRemoveDir(target, { deferDrain: true });
	try {
		await withGitWorktreeLock(source, "worktree.rollback", async () => {
			await pruneMissingWorktreeMetadata(source);
			if (branch) {
				await withTransientGitLockRetry(() =>
					runGit(source, ["update-ref", "--no-deref", "-d", "--", `refs/heads/${branch}`, oid], { platform }),
				);
			}
		}, { platform });
	} finally {
		await trash.drain?.();
	}
}

export async function initializeGitWorktree<T>(
	options: {
		source: string;
		target: string;
		oid: string;
		branch?: string;
		platform?: NodeJS.Platform;
		signal?: AbortSignal;
		op: "worktree.add" | "archive.restore";
	},
	finish: () => Promise<T>,
): Promise<T> {
	const { source, target, oid, branch, platform, signal, op } = options;
	signal?.throwIfAborted();
	return withFileLock(leasePath(target), async () => {
		const mode = branch ? ["-b", branch] : ["--detach"];
		let createdGitDir: string | undefined;
		try {
			await withGitWorktreeLock(source, op, async commonDir => {
				await withTransientGitLockRetry(() => {
					signal?.throwIfAborted();
					return runGit(source, ["worktree", "add", "--no-checkout", ...mode, "--", target, oid], { platform });
				});
				const linked = await resolveLinkedWorktree(target);
				if (linked?.commonDir !== commonDir) throw new Error(`Unverified new worktree "${target}"`);
				createdGitDir = linked.gitDir;
				// GC needs the authorized branch even if the creator dies during checkout.
				writeWorktreePinnedHead(linked.gitDir, branch, { required: true });
			}, { platform, pollMs: 5 });

			// The per-target lease protects checkout outside the repository lock.
			// Use the resolved OID so concurrent ref updates cannot redirect it.
			// includeIf.gitdir/onbranch can enable different drivers here. Probe
			// the target's effective config through runGit before writing files.
			await withTransientGitLockRetry(() =>
				runGit(target, ["read-tree", "--reset", "-u", oid], { platform, safeDirectory: true, signal }),
			);
			signal?.throwIfAborted();
			const result = await finish();
			signal?.throwIfAborted();
			return result;
		} catch (err) {
			if (!createdGitDir) throw err;
			try {
				await rollbackGitWorktree(source, target, createdGitDir, oid, branch, platform);
			} catch (rollbackError) {
				throw new AggregateError([err, rollbackError], `Worktree initialization failed: ${err}. Rollback failed: ${rollbackError}`);
			}
			throw err;
		}
	}, { heartbeatMs: 10_000, staleMs: STALE_MS });
}
