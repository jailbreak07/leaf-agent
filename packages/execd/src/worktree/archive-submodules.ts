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

const FULL_COMMIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const MAX_ALTERNATES_BYTES = 8192;

type ProbeOptions = {
	platform?: NodeJS.Platform;
	timeoutMs?: number;
	repoDir?: string;
	parentCommonDir?: string;
};

interface ExternalSubmoduleStoreContext {
	forbiddenRoots: readonly string[];
	parentRepoDir?: string;
	parentModuleRoots: readonly string[];
}

function isWithinAnyRoot(candidate: string, roots: readonly string[]): boolean {
	return roots.some((root) => candidate === root || isSubpath(root, candidate));
}

async function isValidExternalGitDir(candidate: string, forbiddenRoots: readonly string[]): Promise<string | null> {
	let real: string;
	try {
		real = await fsp.realpath(candidate);
	} catch {
		return null;
	}
	if (isWithinAnyRoot(real, forbiddenRoots)) return null;
	const headSt = await statIfPresent(path.join(real, "HEAD"));
	const objSt = await statIfPresent(path.join(real, "objects"));
	const commonSt = await statIfPresent(path.join(real, "commondir"));
	if (commonSt || !headSt?.isFile() || headSt.isSymbolicLink() || !objSt?.isDirectory() || objSt.isSymbolicLink()) {
		return null;
	}
	// Reject any external store whose own alternates point back into the worktree being deleted.
	const extAltFile = path.join(real, "objects", "info", "alternates");
	const extAltSt = await statIfPresent(extAltFile);
	if (extAltSt) {
		if (!extAltSt.isFile() || extAltSt.isSymbolicLink() || extAltSt.size > MAX_ALTERNATES_BYTES) return null;
		const raw = await fsp.readFile(extAltFile, "utf8");
		const extObjectsDir = path.join(real, "objects");
		for (const line of raw.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const resolved = path.resolve(extObjectsDir, trimmed);
			const altReal = await fsp.realpath(resolved).catch(() => resolved);
			if (isWithinAnyRoot(altReal, forbiddenRoots)) return null;
		}
	}
	return real;
}

async function resolveExternalSubmoduleStores(
	childGit: string,
	modulesRoot: string,
	relPath: string,
	context: ExternalSubmoduleStoreContext,
): Promise<string[]> {
	const stores = new Set<string>();
	const addStore = async (candidate: string | null): Promise<void> => {
		if (!candidate) return;
		const valid = await isValidExternalGitDir(candidate, context.forbiddenRoots);
		if (valid) stores.add(valid);
	};

	// 1. Alternates configured on the worktree's submodule object store (standard for materialized submodules).
	const altFile = path.join(childGit, "objects", "info", "alternates");
	const altSt = await statIfPresent(altFile);
	if (altSt && altSt.isFile() && !altSt.isSymbolicLink() && altSt.size <= MAX_ALTERNATES_BYTES) {
		const raw = await fsp.readFile(altFile, "utf8").catch(() => "");
		const childObjectsDir = path.join(childGit, "objects");
		for (const line of raw.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) continue;
			const resolvedObjects = path.resolve(childObjectsDir, trimmed);
			const realObjects = await fsp.realpath(resolvedObjects).catch(() => null);
			if (realObjects && path.basename(realObjects) === "objects") {
				await addStore(path.dirname(realObjects));
			}
		}
	}

	// 2. Corresponding module store under the parent repository's gitdir/common-dir `modules/`.
	if (isSubpath(modulesRoot, childGit)) {
		const relModule = path.relative(modulesRoot, childGit);
		if (relModule && !path.isAbsolute(relModule) && relModule !== ".." && !relModule.startsWith(`..${path.sep}`)) {
			for (const parentModRoot of context.parentModuleRoots) {
				await addStore(path.join(parentModRoot, relModule));
			}
		}
	}

	// 3. Initialized submodule checkout at the same relative path inside the parent repo checkout.
	if (context.parentRepoDir) {
		const parentChild = path.resolve(context.parentRepoDir, relPath);
		if (isSubpath(context.parentRepoDir, parentChild)) {
			const parentDotGit = path.join(parentChild, ".git");
			const marker = await statIfPresent(parentDotGit);
			if (marker && !marker.isSymbolicLink()) {
				if (marker.isDirectory()) {
					await addStore(parentDotGit);
				} else if (marker.isFile()) {
					const pointed = await resolveGitFilePointer(parentChild).catch(() => null);
					await addStore(pointed);
				}
			}
		}
	}

	return [...stores];
}

async function resolveExternalPreservedTips(
	child: string,
	childProbe: ProbeOptions & { safeDirectory: true; noOptionalLocks: true; extraConfigArgs: string[] },
	externalStores: readonly string[],
	options: ProbeOptions,
): Promise<string[]> {
	if (externalStores.length === 0) return [];
	const tipsRes = await spawnGit(child, ["rev-list", "--no-walk=unsorted", "HEAD", "--all", "--reflog", "--"], childProbe);
	if (tipsRes.stderr.length > 0) return [];
	const tips = [...new Set(
		tipsRes.stdout
			.toString("utf8")
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter((oid) => FULL_COMMIT_OID_RE.test(oid)),
	)];
	if (tips.length === 0) return [];

	const preserved = new Set<string>();
	const remaining = new Set<string>(tips);
	for (const store of externalStores) {
		if (remaining.size === 0) break;
		const batchInput = [...remaining];
		try {
			const batch = await spawnGit(store, ["cat-file", "--batch-check=%(objecttype)"], {
				platform: options.platform,
				timeoutMs: options.timeoutMs,
				safeDirectory: true,
				noOptionalLocks: true,
				extraConfigArgs: [`--git-dir=${store}`],
				stdin: Buffer.from(batchInput.join("\n") + "\n", "utf8"),
			});
			const lines = batch.stdout.toString("utf8").split(/\r?\n/);
			for (let i = 0; i < batchInput.length; i += 1) {
				if (lines[i]?.trim() === "commit") {
					const oid = batchInput[i]!;
					preserved.add(oid);
					remaining.delete(oid);
				}
			}
		} catch {
			// Fail closed on any unreadable external store.
		}
	}
	return [...preserved];
}

async function collectParentModuleRoots(
	repoDir: string | undefined,
	parentCommonDir: string | undefined,
	forbiddenRoots: readonly string[],
): Promise<string[]> {
	const roots = new Set<string>();
	const addModules = async (dir: string | undefined): Promise<void> => {
		if (!dir) return;
		const mod = path.join(dir, "modules");
		const st = await statIfPresent(mod);
		if (st && st.isDirectory() && !st.isSymbolicLink()) {
			const real = await fsp.realpath(mod).catch(() => null);
			if (real && !isWithinAnyRoot(real, forbiddenRoots)) roots.add(real);
		}
	};
	await addModules(parentCommonDir);
	if (repoDir) {
		const dotGit = path.join(repoDir, ".git");
		const st = await statIfPresent(dotGit);
		if (st && !st.isSymbolicLink()) {
			if (st.isDirectory()) {
				await addModules(dotGit);
			} else if (st.isFile()) {
				const pointed = await resolveGitFilePointer(repoDir).catch(() => null);
				if (pointed) await addModules(pointed);
			}
		}
	}
	return [...roots];
}

async function inspectGitlinks(
	root: string,
	gitDir: string,
	options: ProbeOptions,
	externalCtx: ExternalSubmoduleStoreContext,
): Promise<void> {
	const modules = path.join(gitDir, "modules");
	const admin = await statIfPresent(modules);
	// No extra Git process or index walk for ordinary repositories. Check both
	// markers because .gitmodules can be deleted and old-form modules embed .git.
	if (!admin && !await statIfPresent(path.join(root, ".gitmodules"))) return;
	if (admin && !admin.isDirectory()) throw new Error(`invalid modules directory "${modules}"`);

	// Submodule core.worktree can still point to the pre-quarantine path.
	const probe = (dir: string) => ({
		...options, safeDirectory: true as const, noOptionalLocks: true as const, extraConfigArgs: [`--work-tree=${dir}`],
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
		const externalStores = await resolveExternalSubmoduleStores(childGit, modules, rel, externalCtx);
		const nestedParentModRoots: string[] = [];
		for (const store of externalStores) {
			const nestedMod = path.join(store, "modules");
			const st = await statIfPresent(nestedMod);
			if (st && st.isDirectory() && !st.isSymbolicLink()) {
				const real = await fsp.realpath(nestedMod).catch(() => null);
				if (real && !isWithinAnyRoot(real, externalCtx.forbiddenRoots)) nestedParentModRoots.push(real);
			}
		}
		const nestedParentRepoDir =
			externalCtx.parentRepoDir && isSubpath(externalCtx.parentRepoDir, path.resolve(externalCtx.parentRepoDir, rel))
				? path.resolve(externalCtx.parentRepoDir, rel)
				: undefined;
		await inspectGitlinks(child, childGit, options, {
			forbiddenRoots: externalCtx.forbiddenRoots,
			parentRepoDir: nestedParentRepoDir,
			parentModuleRoots: nestedParentModRoots,
		});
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
		let unreached = local.stdout.trim();
		if (unreached && externalStores.length > 0) {
			// A clean submodule without remote-tracking refs (e.g. local path or tag checkout)
			// is still safe to delete when every non-remote commit already exists in a verified
			// external parent submodule object store outside the worktree being removed.
			const preservedTips = await resolveExternalPreservedTips(child, childProbe, externalStores, options);
			if (preservedTips.length > 0) {
				const recheck = await spawnGit(
					child,
					["rev-list", "-1", "HEAD", "--all", "--reflog", "--not", "--remotes", "--stdin"],
					{
						...childProbe,
						stdin: Buffer.from(preservedTips.map((oid) => `^${oid}\n`).join(""), "utf8"),
					},
				);
				if (recheck.stderr.length > 0) throw new Error(`cannot verify submodule history in "${child}"`);
				unreached = recheck.stdout.toString("utf8").trim();
			}
		}
		if (unreached) {
			throw new Error(`submodule "${child}" commit ${unreached} is not reachable from any remote-tracking ref`);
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
		const realRoot = await fsp.realpath(root).catch(() => path.resolve(root));
		const realGitDir = await fsp.realpath(gitDir).catch(() => path.resolve(gitDir));
		const forbiddenRoots = [realRoot, realGitDir];
		const parentRepoDir = options.repoDir
			? await fsp.realpath(options.repoDir).catch(() => undefined)
			: undefined;
		const safeParentRepoDir = parentRepoDir && !isWithinAnyRoot(parentRepoDir, forbiddenRoots) ? parentRepoDir : undefined;
		const parentCommonDir = options.parentCommonDir
			? await fsp.realpath(options.parentCommonDir).catch(() => undefined)
			: undefined;
		const safeParentCommonDir = parentCommonDir && !isWithinAnyRoot(parentCommonDir, forbiddenRoots) ? parentCommonDir : undefined;
		const parentModuleRoots = await collectParentModuleRoots(safeParentRepoDir, safeParentCommonDir, forbiddenRoots);
		await inspectGitlinks(
			root,
			gitDir,
			{ platform: options.platform, timeoutMs: options.timeoutMs },
			{ forbiddenRoots, parentRepoDir: safeParentRepoDir, parentModuleRoots },
		);
	} catch (err) {
		throw new SubmoduleArchiveError(
			`Refusing to remove "${root}": cannot safely archive Git submodules: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}
