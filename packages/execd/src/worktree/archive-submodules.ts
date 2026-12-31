import fsp from "node:fs/promises";
import path from "node:path";
import { runGit, spawnGit, splitBufferByNul } from "./archive-inspect-git.ts";
import { resolveGitFilePointer } from "./git-lock.ts";
import { isSubpath } from "./scope.ts";

export class SubmoduleArchiveError extends Error {}

async function statIfPresent(file: string) {
	try {
		return await fsp.lstat(file);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw err;
	}
}

// A removed or deinitialized gitlink can leave its only object store under
// worktrees/<id>/modules. Git prunes that entire directory with the worktree.
async function assertNoUninspectedStores(dir: string, inspected: Set<string>): Promise<void> {
	for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
		const child = path.join(dir, entry.name);
		if (entry.isDirectory() && inspected.has(child)) continue;
		// A submodule name can contain directories (e.g. libs/child).
		if (entry.isDirectory() && [...inspected].some(store => isSubpath(child, store))) {
			await assertNoUninspectedStores(child, inspected);
			continue;
		}
		throw new Error(`unverified submodule metadata at "${child}"`);
	}
}

type ProbeOptions = { platform?: NodeJS.Platform; timeoutMs?: number };

async function inspectGitlinks(root: string, gitDir: string, options: ProbeOptions): Promise<void> {
	const modules = path.join(gitDir, "modules");
	const admin = await statIfPresent(modules);
	// No extra Git process or index walk for ordinary repositories. Check both
	// markers because .gitmodules can be deleted and old-form modules embed .git.
	if (!admin && !await statIfPresent(path.join(root, ".gitmodules"))) return;
	if (admin && !admin.isDirectory()) throw new Error(`invalid modules directory "${modules}"`);

	// Submodule core.worktree can still point to the pre-quarantine path.
	const probe = (dir: string) => ({
		...options, safeDirectory: true, noOptionalLocks: true, extraConfigArgs: [`--work-tree=${dir}`],
	});
	const inspected = new Set<string>();
	const { stdout } = await spawnGit(root, ["ls-files", "--stage", "--full-name", "-z"], probe(root));
	for (const record of splitBufferByNul(stdout)) {
		if (record.subarray(0, 7).toString() !== "160000 ") continue;
		const tab = record.indexOf(9);
		const [, expected, stage] = record.subarray(0, tab).toString().split(" ");
		const raw = record.subarray(tab + 1);
		const rel = raw.toString();
		const child = path.resolve(root, rel);
		if (tab < 0 || stage !== "0" || !Buffer.from(rel).equals(raw) || child === root || !isSubpath(root, child)) {
			throw new Error(`unsafe or unmerged gitlink "${rel}"`);
		}
		const dir = await statIfPresent(child);
		if (!dir) continue;
		if (!dir.isDirectory() || await fsp.realpath(child) !== child) {
			throw new Error(`unsafe submodule directory "${child}"`);
		}

		const dotGit = path.join(child, ".git");
		const marker = await statIfPresent(dotGit);
		if (!marker) {
			if ((await fsp.readdir(child)).length === 0) continue; // Not initialized.
			throw new Error(`nonempty submodule "${child}" has no .git`);
		}
		const childGit = marker.isDirectory() ? dotGit : await resolveGitFilePointer(child);
		if (childGit !== dotGit) {
			if (!admin || childGit === modules || !isSubpath(modules, childGit) || inspected.has(childGit)) {
				throw new Error(`unexpected submodule gitdir for "${child}"`);
			}
			inspected.add(childGit);
		}
		if (await statIfPresent(path.join(childGit, "commondir")) ||
			!(await fsp.lstat(path.join(childGit, "HEAD"))).isFile() ||
			!(await fsp.lstat(path.join(childGit, "objects"))).isDirectory()) {
			throw new Error(`invalid or redirected submodule gitdir for "${child}"`);
		}

		// Never let Git recurse into an unchecked repo. Probe each checkout with
		// its own driver neutralization, exact safe.directory and disabled transport.
		const childProbe = probe(child);
		const head = await runGit(child, ["rev-parse", "--verify", "HEAD^{commit}"], childProbe);
		if (head.stdout.trim() !== expected) {
			throw new Error(`submodule "${child}" HEAD commit differs from the parent gitlink`);
		}
		await inspectGitlinks(child, childGit, options);
		const status = await spawnGit(child, [
			"status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=dirty",
		], { ...childProbe, allowTrustedGitLfs: true });
		if (status.stdout.length || status.stderr.length) {
			throw new Error(`submodule "${child}" has changes, untracked files or unreadable paths`);
		}
		// A parent commit archives only the gitlink, never the linked objects.
		// Include detached HEAD, other local refs, stashes and reflog-only commits.
		const local = await runGit(child, [
			"rev-list", "-1", "HEAD", "--all", "--reflog", "--not", "--remotes", "--",
		], childProbe);
		if (local.stderr) throw new Error(`cannot verify submodule history in "${child}"`);
		if (local.stdout.trim()) {
			throw new Error(`submodule "${child}" commit ${local.stdout.trim()} is not reachable from any remote-tracking ref`);
		}
	}
	if (admin) await assertNoUninspectedStores(modules, inspected);
}

export async function assertSubmodulesSafeToRemove(root: string, gitDir: string | null, options: ProbeOptions = {}): Promise<void> {
	try {
		if (!gitDir) {
			// GC can otherwise remove a dangling parent checkout without any Git inspection.
			if (await statIfPresent(path.join(root, ".gitmodules"))) throw new Error("parent Git metadata is missing");
			return;
		}
		await inspectGitlinks(root, gitDir, { platform: options.platform, timeoutMs: options.timeoutMs });
	} catch (err) {
		throw new SubmoduleArchiveError(
			`Refusing to remove "${root}": cannot safely archive Git submodules: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}
