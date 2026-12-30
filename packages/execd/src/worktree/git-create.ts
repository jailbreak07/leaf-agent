import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isProcessAlive, stripWindowsLongPathPrefix, withFileLock } from "../../../platform/src/index.ts";
import { runGit, spawnGit } from "./archive-inspect-git.ts";
import { atomicTrashRemoveDir, pruneMissingWorktreeMetadata, resolveLinkedWorktree, withGitWorktreeLock, withTransientGitLockRetry } from "./git-lock.ts";
import { writeWorktreePinnedHead } from "./permissions.ts";
import { isSubpath } from "./scope.ts";

const STALE_MS = 120_000;
const MAX_SUBMODULE_DEPTH = 4;
const FULL_GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const MAX_GITFILE_BYTES = 4096;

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
		const handle = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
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

async function statNoFollow(filePath: string): Promise<fs.Stats | null> {
	try {
		return await fsp.lstat(filePath);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}
}

async function hasNoSymlinkChain(rootDir: string, relPath: string): Promise<boolean> {
	const parts = relPath.split("/");
	let cur = path.resolve(rootDir);
	for (const part of parts) {
		if (!part || part === "." || part === ".." || part.includes("\\") || /[\x00-\x1f\x7f]/.test(part)) {
			return false;
		}
		cur = path.join(cur, part);
		const st = await statNoFollow(cur);
		if (!st) return true;
		if (st.isSymbolicLink()) return false;
	}
	return true;
}

function isSafeSubmoduleName(name: string): boolean {
	if (!name || /[\x00-\x1f\x7f]/.test(name) || name.startsWith("/") || name.endsWith("/") || name.includes("\\")) {
		return false;
	}
	const parts = name.split("/");
	return parts.every((seg) => Boolean(seg) && seg !== "." && seg !== "..");
}

function normalizeGitRelPath(p: string, platform?: NodeJS.Platform): string {
	return (platform ?? process.platform) === "win32" ? p.replace(/\\/g, "/") : p;
}

/**
 * Formats an absolute Git object directory path for `objects/info/alternates`.
 * On Windows, Git expects forward slashes without extended-length `\\?\` prefixes
 * so MSYS/MinGW Git never misinterprets backslashes as escape sequences.
 */
export function formatGitAlternatesPath(objectsDir: string, platform: NodeJS.Platform = process.platform): string {
	const cleaned = stripWindowsLongPathPrefix(objectsDir);
	if (/[\r\n\x00]/.test(cleaned)) {
		throw new Error("Invalid Git alternates path");
	}
	if (platform === "win32") {
		return cleaned
			.replace(/^\\\\[?.]\\UNC\\/i, "//")
			.replace(/^\\\\[?.]\\/, "")
			.replace(/\\/g, "/");
	}
	return cleaned;
}

function sameResolvedPath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
	const cleanA = stripWindowsLongPathPrefix(a);
	const cleanB = stripWindowsLongPathPrefix(b);
	if (platform === "win32") {
		return cleanA.replace(/\\/g, "/").toLowerCase() === cleanB.replace(/\\/g, "/").toLowerCase();
	}
	if (platform === "darwin") {
		return cleanA.toLowerCase() === cleanB.toLowerCase();
	}
	return cleanA === cleanB;
}

async function resolveParentModuleRoots(parentWorktree: string, explicitParentGitDir?: string): Promise<string[]> {
	const roots = new Set<string>();
	const addModulesDir = async (gitDir: string): Promise<void> => {
		const modules = path.join(gitDir, "modules");
		const st = await statNoFollow(modules);
		if (st && st.isDirectory() && !st.isSymbolicLink()) {
			try {
				roots.add(await fsp.realpath(modules));
			} catch {
				roots.add(path.resolve(modules));
			}
		}
	};

	if (explicitParentGitDir) {
		await addModulesDir(explicitParentGitDir);
		return [...roots];
	}

	const dotGit = path.join(path.resolve(parentWorktree), ".git");
	const st = await statNoFollow(dotGit);
	if (!st || st.isSymbolicLink()) return [];
	if (st.isDirectory()) {
		await addModulesDir(dotGit);
		return [...roots];
	}
	if (st.isFile() && st.size <= MAX_GITFILE_BYTES) {
		const raw = (await fsp.readFile(dotGit, "utf8")).trim();
		const m = /^gitdir:\s*(.+)$/i.exec(raw);
		if (m?.[1] && !/[\x00-\x1f\x7f]/.test(m[1])) {
			const linkedGitDir = path.resolve(parentWorktree, m[1].trim());
			await addModulesDir(linkedGitDir);
			const commonFile = path.join(linkedGitDir, "commondir");
			const commonSt = await statNoFollow(commonFile);
			if (commonSt && commonSt.isFile() && !commonSt.isSymbolicLink() && commonSt.size <= MAX_GITFILE_BYTES) {
				const commonRel = (await fsp.readFile(commonFile, "utf8")).trim();
				if (commonRel && !/[\x00-\x1f\x7f]/.test(commonRel)) {
					await addModulesDir(path.resolve(linkedGitDir, commonRel));
				}
			}
		}
	}
	return [...roots];
}

async function resolveInitializedParentSubmoduleGitDir(
	parentWorktree: string,
	parentModuleRoots: readonly string[],
	relPath: string,
	platform: NodeJS.Platform = process.platform,
): Promise<{ parentSubDir: string; parentSubGitDir: string } | null> {
	if (!await hasNoSymlinkChain(parentWorktree, relPath)) return null;
	const parentReal = await fsp.realpath(parentWorktree);
	const parentSubDir = path.resolve(parentReal, relPath);
	if (!isSubpath(parentReal, parentSubDir)) return null;
	const dirSt = await statNoFollow(parentSubDir);
	if (!dirSt || !dirSt.isDirectory() || dirSt.isSymbolicLink()) return null;

	const dotGit = path.join(parentSubDir, ".git");
	const marker = await statNoFollow(dotGit);
	if (!marker || marker.isSymbolicLink()) return null;

	let subGitDir: string;
	if (marker.isDirectory()) {
		subGitDir = await fsp.realpath(dotGit);
		if (!isSubpath(parentReal, subGitDir)) return null;
	} else if (marker.isFile() && marker.size <= MAX_GITFILE_BYTES) {
		const raw = (await fsp.readFile(dotGit, "utf8")).trim();
		const m = /^gitdir:\s*(.+)$/i.exec(raw);
		const target = m?.[1]?.trim();
		if (!target || /[\x00-\x1f\x7f]/.test(target)) return null;
		const resolved = path.resolve(parentSubDir, target);
		let real: string;
		try {
			real = await fsp.realpath(resolved);
		} catch {
			return null;
		}
		if (!sameResolvedPath(real, resolved, platform)) return null;
		if (!parentModuleRoots.some((root) => isSubpath(root, real))) return null;
		subGitDir = real;
	} else {
		return null;
	}

	const headSt = await statNoFollow(path.join(subGitDir, "HEAD"));
	const objSt = await statNoFollow(path.join(subGitDir, "objects"));
	const commonSt = await statNoFollow(path.join(subGitDir, "commondir"));
	if (commonSt || !headSt?.isFile() || headSt.isSymbolicLink() || !objSt?.isDirectory() || objSt.isSymbolicLink()) {
		return null;
	}
	return { parentSubDir, parentSubGitDir: subGitDir };
}

/**
 * Safely materializes submodules in `targetWorktree` using ONLY already-initialized
 * local object stores from `parentWorktree` via `objects/info/alternates`.
 * Never invokes network transports or `file://` cloning from untrusted `.gitmodules` URLs
 * (blocking CVE-2022-39253 SSRF). Uninitialized or missing submodules remain empty cleanly.
 */
async function materializeLocalSubmodules(
	parentWorktree: string,
	targetWorktree: string,
	targetGitDir: string,
	opts: { platform?: NodeJS.Platform; signal?: AbortSignal; parentGitDir?: string },
	depth = 0,
): Promise<void> {
	if (depth >= MAX_SUBMODULE_DEPTH) return;
	opts.signal?.throwIfAborted();

	const gitmodulesPath = path.join(targetWorktree, ".gitmodules");
	const gmStat = await statNoFollow(gitmodulesPath);
	if (!gmStat || !gmStat.isFile() || gmStat.isSymbolicLink()) return;

	const { stdout: stageOut } = await runGit(
		targetWorktree,
		["ls-files", "--stage", "--full-name", "-z"],
		{ platform: opts.platform, safeDirectory: true, noOptionalLocks: true, signal: opts.signal },
	);
	const gitlinks: Array<{ relPath: string; oid: string }> = [];
	for (const record of stageOut.split("\0")) {
		if (!record.startsWith("160000 ")) continue;
		const tab = record.indexOf("\t");
		if (tab < 0) continue;
		const parts = record.slice(0, tab).split(" ");
		const oid = parts[1] ?? "";
		const stage = parts[2] ?? "";
		const relPath = record.slice(tab + 1);
		if (stage !== "0" || !FULL_GIT_OID_RE.test(oid) || !relPath) continue;
		gitlinks.push({ relPath, oid: oid.toLowerCase() });
	}
	if (gitlinks.length === 0) return;

	let gmConfigOut = "";
	try {
		const res = await runGit(
			targetWorktree,
			["config", "--no-includes", "--file", ".gitmodules", "--null", "--get-regexp", "^submodule\\..*\\.path$"],
			{ platform: opts.platform, safeDirectory: true, noOptionalLocks: true, signal: opts.signal },
		);
		gmConfigOut = res.stdout;
	} catch {
		return;
	}
	const pathToName = new Map<string, string>();
	for (const entry of gmConfigOut.split("\0")) {
		if (!entry) continue;
		const nl = entry.indexOf("\n");
		if (nl <= 0) continue;
		const key = entry.slice(0, nl);
		const val = entry.slice(nl + 1).replace(/\/+$/, "");
		if (!key.startsWith("submodule.") || !key.endsWith(".path")) continue;
		const name = key.slice("submodule.".length, -".path".length);
		if (!val || !isSafeSubmoduleName(name)) continue;
		pathToName.set(val, name);
	}
	if (pathToName.size === 0) return;

	const parentModuleRoots = await resolveParentModuleRoots(parentWorktree, opts.parentGitDir);
	const targetReal = await fsp.realpath(targetWorktree);
	const targetModulesRoot = path.join(targetGitDir, "modules");

	for (const { relPath, oid } of gitlinks) {
		opts.signal?.throwIfAborted();
		const subName = pathToName.get(relPath);
		if (!subName) continue;
		if (!await hasNoSymlinkChain(targetReal, relPath)) continue;
		const targetSubDir = path.resolve(targetReal, relPath);
		if (!isSubpath(targetReal, targetSubDir)) continue;

		const existingTargetSt = await statNoFollow(targetSubDir);
		if (existingTargetSt) {
			if (!existingTargetSt.isDirectory() || existingTargetSt.isSymbolicLink()) continue;
			const existingEntries = await fsp.readdir(targetSubDir);
			if (existingEntries.length > 0) continue;
		}

		const parentSub = await resolveInitializedParentSubmoduleGitDir(
			parentWorktree,
			parentModuleRoots,
			relPath,
			opts.platform ?? process.platform,
		);
		if (!parentSub) continue;

		// Require the exact gitlink commit to exist in the parent's local object store.
		try {
			const { stdout: objType } = await runGit(
				parentSub.parentSubDir,
				["cat-file", "-t", oid],
				{ platform: opts.platform, safeDirectory: true, noOptionalLocks: true, signal: opts.signal },
			);
			if (objType.trim() !== "commit") continue;
		} catch (err) {
			if (opts.signal?.aborted) throw err;
			continue;
		}

		const targetSubGitDir = path.resolve(targetModulesRoot, ...subName.split("/"));
		if (!isSubpath(targetModulesRoot, targetSubGitDir)) continue;
		if (await statNoFollow(targetSubGitDir)) continue;

		try {
			await fsp.mkdir(targetSubGitDir, { recursive: true });
			const format = oid.length === 64 ? "sha256" : "sha1";
			await runGit(
				targetSubGitDir,
				["init", "--bare", "--template=", `--object-format=${format}`, "."],
				{ platform: opts.platform, safeDirectory: true, signal: opts.signal },
			);

			const alternatesPath = path.join(targetSubGitDir, "objects", "info", "alternates");
			const parentObjectsDir = formatGitAlternatesPath(
				path.join(parentSub.parentSubGitDir, "objects"),
				opts.platform ?? process.platform,
			);
			await fsp.writeFile(alternatesPath, `${parentObjectsDir}\n`, "utf8");

			// Copy parent submodule's remote-tracking refs so archive/GC reachability checks
			// recognize clean published commits without fetching over any transport.
			try {
				const { stdout: remoteRefsOut } = await runGit(
					parentSub.parentSubDir,
					["for-each-ref", "--format=%(refname)%09%(objectname)%09%(symref)", "refs/remotes/"],
					{ platform: opts.platform, safeDirectory: true, noOptionalLocks: true, signal: opts.signal },
				);
				const refUpdates: string[] = [];
				for (const line of remoteRefsOut.split(/\r?\n/)) {
					if (!line) continue;
					const [refName, refOid, symref] = line.split("\t");
					if (!refName || !refOid || symref || !refName.startsWith("refs/remotes/") || !FULL_GIT_OID_RE.test(refOid)) {
						continue;
					}
					refUpdates.push(`create ${refName}\0${refOid}\0`);
				}
				if (refUpdates.length > 0) {
					await spawnGit(
						targetSubGitDir,
						["update-ref", "--no-deref", "--stdin", "-z"],
						{
							platform: opts.platform,
							safeDirectory: true,
							stdin: Buffer.from(refUpdates.join(""), "utf8"),
						},
					);
				}
			} catch (err) {
				if (opts.signal?.aborted) throw err;
			}

			// Preserve parent's verified origin URL metadata if present (never fetched here).
			try {
				const { stdout: originUrlOut } = await runGit(
					parentSub.parentSubDir,
					["config", "--local", "--no-includes", "--null", "--get", "remote.origin.url"],
					{ platform: opts.platform, safeDirectory: true, noOptionalLocks: true, signal: opts.signal },
				);
				const originUrl = originUrlOut.endsWith("\0") ? originUrlOut.slice(0, -1) : originUrlOut;
				if (originUrl && !/[\x00-\x1f\x7f]/.test(originUrl)) {
					await runGit(
						targetSubGitDir,
						["config", "--local", "remote.origin.url", originUrl],
						{ platform: opts.platform, safeDirectory: true, signal: opts.signal },
					);
					await runGit(
						targetSubGitDir,
						["config", "--local", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"],
						{ platform: opts.platform, safeDirectory: true, signal: opts.signal },
					);
				}
			} catch (err) {
				if (opts.signal?.aborted) throw err;
			}

			await fsp.mkdir(targetSubDir, { recursive: true });
			const relWorktree = normalizeGitRelPath(path.relative(targetSubGitDir, targetSubDir), opts.platform);
			const relGitDir = normalizeGitRelPath(path.relative(targetSubDir, targetSubGitDir), opts.platform);
			await runGit(
				targetSubGitDir,
				["config", "--local", "core.bare", "false"],
				{ platform: opts.platform, safeDirectory: true, signal: opts.signal },
			);
			await runGit(
				targetSubGitDir,
				["config", "--local", "core.worktree", relWorktree],
				{ platform: opts.platform, safeDirectory: true, signal: opts.signal },
			);
			await runGit(
				targetSubGitDir,
				["update-ref", "--no-deref", "HEAD", oid],
				{ platform: opts.platform, safeDirectory: true, signal: opts.signal },
			);
			await fsp.writeFile(path.join(targetSubDir, ".git"), `gitdir: ${relGitDir}\n`, "utf8");

			await withTransientGitLockRetry(() =>
				runGit(targetSubDir, ["read-tree", "--reset", "-u", oid], {
					platform: opts.platform,
					safeDirectory: true,
					signal: opts.signal,
					allowTrustedGitLfs: true,
					lfsSourceDir: parentSub.parentSubDir,
				}),
			);

			await materializeLocalSubmodules(
				parentSub.parentSubDir,
				targetSubDir,
				targetSubGitDir,
				{ platform: opts.platform, signal: opts.signal, parentGitDir: parentSub.parentSubGitDir },
				depth + 1,
			);
		} catch (err) {
			await fsp.rm(targetSubGitDir, { recursive: true, force: true }).catch(() => {});
			if (existingTargetSt) {
				for (const name of await fsp.readdir(targetSubDir).catch(() => [] as string[])) {
					await fsp.rm(path.join(targetSubDir, name), { recursive: true, force: true }).catch(() => {});
				}
			} else {
				await fsp.rm(targetSubDir, { recursive: true, force: true }).catch(() => {});
			}
			if (opts.signal?.aborted) throw err;
		}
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
				runGit(target, ["read-tree", "--reset", "-u", oid], {
					platform,
					safeDirectory: true,
					signal,
					allowTrustedGitLfs: true,
					lfsSourceDir: source,
				}),
			);
			if (createdGitDir) {
				await materializeLocalSubmodules(source, target, createdGitDir, { platform, signal });
			}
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
