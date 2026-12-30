import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { DanglingDotGitCheck } from "./types.ts";

/**
 * Checks whether an orphan directory's `.git` pointer (file or symlink) points to missing,
 * inaccessible, or malformed git metadata that makes git archival impossible.
 * Never classifies a standalone `.git` directory as dangling (it owns its own object store).
 */
export async function inspectDanglingDotGitPointer(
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
