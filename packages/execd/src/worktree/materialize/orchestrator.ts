import fsp from "node:fs/promises";
import path from "node:path";
import { runGit, spawnGit } from "../archive-inspect-git.ts";
import { probeCowBetweenDirs } from "./cow-probe.ts";
import {
	copyAllowlistedEnvFiles,
	copyWorktreeIncludeFiles,
	discoverEnvFiles,
	excludeMaterializedEnvFiles,
} from "./env-files.ts";
import {
	areEcosystemLockfilesMatched,
	detectEcosystemOfflineInstallHint,
	detectOfflineInstallHint,
	hasAnyEcosystemFiles,
} from "./lockfiles.ts";
import { isSensitiveWorktreeSegment } from "./sensitivity.ts";
import {
	ALL_ECOSYSTEMS,
	DEFAULT_ENV_ALLOWLIST,
	ECOSYSTEM_SPECS,
	statEntry,
	type CowProbeResult,
	type DependencyEcosystem,
	type MaterializeWorktreeDependenciesOptions,
	type PublishedDirectory,
	type WorktreeMaterializationReport,
} from "./shared.ts";
import { copyDirectory, linkInBatches, localizeLink } from "./tree-copy.ts";

const MAX_PACKAGE_ROOT_DEPTH = 3;
const SKIP_PACKAGE_SCAN_DIRS = new Set([
	"node_modules",
	"dist",
	"target",
	"venv",
	"build",
	"out",
	"coverage",
	"vendor",
	"__pycache__",
]);

// Inspect both directory listings in bounded batches instead of statting every
// absent manifest and install in a monorepo. Recheck real directories on both
// sides before descending so a checked-out symlink cannot redirect a copy.
async function packageRoots(source: string, target: string, signal?: AbortSignal) {
	const roots: Array<{ root: string; names: Set<string> }> = [];
	const queue = [{ rel: "", depth: 0 }];
	const manifests = ALL_ECOSYSTEMS.flatMap(eco => [
		...ECOSYSTEM_SPECS[eco].lockfiles, ...ECOSYSTEM_SPECS[eco].manifests,
	]);
	while (queue.length) {
		signal?.throwIfAborted();
		const batch = await Promise.all(queue.splice(0, 32).map(async ({ rel, depth }) => {
			const src = path.join(source, rel);
			const dst = path.join(target, rel);
			if (rel) {
				const [from, to] = await Promise.all([statEntry(src), statEntry(dst)]);
				if (!from?.isDirectory() || !to?.isDirectory()) return;
			}
			try {
				const [entries, names] = await Promise.all([fsp.readdir(src, { withFileTypes: true }), fsp.readdir(dst)]);
				return { rel, depth, entries, names };
			} catch {
				return;
			}
		}));
		for (const dir of batch) {
			if (!dir) continue;
			const { rel, depth, entries } = dir;
			const names = new Set([...dir.names, ...entries.map(e => e.name)].map(name => name.toLowerCase()));
			if (!depth || (depth === 2 && (rel.startsWith("apps/") || rel.startsWith("packages/"))) ||
				(manifests.some(file => names.has(file.toLowerCase())) &&
					ALL_ECOSYSTEMS.some(eco => hasAnyEcosystemFiles(path.join(source, rel), path.join(target, rel), eco))) ||
				entries.some(e => (e.name === ".venv" || e.name === "venv") && e.isDirectory())) {
				roots.push({ root: rel, names });
			}
			if (depth >= MAX_PACKAGE_ROOT_DEPTH) continue;
			entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
			for (const entry of entries) {
				if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
				if (SKIP_PACKAGE_SCAN_DIRS.has(entry.name) || isSensitiveWorktreeSegment(entry.name)) continue;
				queue.push({ rel: rel ? `${rel}/${entry.name}` : entry.name, depth: depth + 1 });
			}
		}
	}
	return roots;
}

async function ignoredDirectories(worktree: string, paths: string[]): Promise<Set<string>> {
	if (!paths.length || !(await statEntry(path.join(worktree, ".git")))) return new Set(paths);
	// Git must see a real directory without a trailing slash. Otherwise e.g.
	// node_modules/* matches "node_modules/" despite !node_modules/keep.js.
	// An excluded directory itself cannot have re-included descendants.
	const created: string[] = [];
	try {
		for (const name of paths) {
			await fsp.mkdir(path.join(worktree, name));
			created.push(name);
		}
		const { stdout } = await spawnGit(worktree, ["check-ignore", "-z", "--stdin"], {
			stdin: Buffer.from(paths.join("\0") + "\0"), safeDirectory: true, noOptionalLocks: true,
		});
		return new Set(stdout.toString().split("\0"));
	} catch {
		// Includes exit 1 (no matches). Never introduce visible untracked files on uncertainty.
		return new Set();
	} finally {
		for (let i = created.length - 1; i >= 0; i -= 1) {
			await fsp.rmdir(path.join(worktree, created[i]!));
		}
	}
}

async function sourceMatchesCheckout(source: string, oid: string, signal?: AbortSignal): Promise<boolean> {
	const opts = { noOptionalLocks: true, safeDirectory: true, signal };
	try {
		const diff = await runGit(source, ["diff", "--quiet", "--no-ext-diff", oid, "--"], opts);
		// Untracked files are intentionally ignored here. A dirty developer checkout
		// can contain local drafts while committed source changes still invalidate
		// build output copied from the checkout.
		return !diff.stderr;
	} catch {
		signal?.throwIfAborted();
		return false;
	}
}

/** Materialize ignored installs and private build products in a worktree. */
export async function materializeWorktreeDependencies(
	options: MaterializeWorktreeDependenciesOptions,
): Promise<WorktreeMaterializationReport> {
	const { signal } = options;
	signal?.throwIfAborted();
	const sourceDir = await fsp.realpath(options.sourceDir);
	const worktreeDir = await fsp.realpath(options.worktreeDir);
	const sourceDirAlias = options.sourceDirAlias ?? path.resolve(options.sourceDir);
	const envAllowlist = [
		...(options.envAllowlist ?? DEFAULT_ENV_ALLOWLIST),
		...(await discoverEnvFiles(sourceDir, signal)),
	];
	const envFilesCopied = await copyAllowlistedEnvFiles(sourceDir, worktreeDir, envAllowlist);
	await excludeMaterializedEnvFiles(worktreeDir, envFilesCopied);
	envFilesCopied.push(...await copyWorktreeIncludeFiles(sourceDir, worktreeDir, signal));
	const report: WorktreeMaterializationReport = {
		cowSupported: false, cowKind: "none", envFilesCopied, nodeModulesStrategy: "skipped_missing",
	};
	if (options.materializeNodeModules === false) {
		report.nodeModulesStrategy = "skipped_disabled";
		report.offlineInstallHint = detectOfflineInstallHint(worktreeDir);
		return report;
	}

	const directories: NonNullable<WorktreeMaterializationReport["directories"]> = [];
	const candidates: string[] = [];
	const gitRoot = (await statEntry(path.join(sourceDir, ".git"))) ? sourceDir : undefined;
	const rootEcoMatched: Record<DependencyEcosystem, boolean> = {
		js: (await areEcosystemLockfilesMatched(sourceDir, worktreeDir, "js", gitRoot)).matched,
		python: (await areEcosystemLockfilesMatched(sourceDir, worktreeDir, "python", gitRoot)).matched,
		rust: (await areEcosystemLockfilesMatched(sourceDir, worktreeDir, "rust", gitRoot)).matched,
	};
	const rootHasRust = hasAnyEcosystemFiles(sourceDir, worktreeDir, "rust");
	const rootHasAnyManifest = ALL_ECOSYSTEMS.some((eco) =>
		hasAnyEcosystemFiles(sourceDir, worktreeDir, eco),
	);
	const candidateLeaves: ReadonlyArray<{
		leaf: "node_modules" | "dist" | ".venv" | "venv" | "target";
		ecosystem: DependencyEcosystem;
	}> = [
		{ leaf: "node_modules", ecosystem: "js" },
		{ leaf: "dist", ecosystem: "js" },
		{ leaf: ".venv", ecosystem: "python" },
		{ leaf: "venv", ecosystem: "python" },
		{ leaf: "target", ecosystem: "rust" },
	];

	for (const { root, names } of await packageRoots(sourceDir, worktreeDir, signal)) {
		signal?.throwIfAborted();
		const src = path.join(sourceDir, root);
		const dst = path.join(worktreeDir, root);
		const ecoMatched: Partial<Record<DependencyEcosystem, boolean>> = {
			js: root && rootEcoMatched.js ? undefined : rootEcoMatched.js,
			python: root && rootEcoMatched.python ? undefined : rootEcoMatched.python,
			rust: root && rootEcoMatched.rust ? undefined : rootEcoMatched.rust,
		};
		for (const { leaf, ecosystem } of candidateLeaves) {
			if (root && !names.has(leaf)) continue;
			if (leaf === "target" && !rootHasRust && (root || rootHasAnyManifest) && !hasAnyEcosystemFiles(src, dst, "rust")) continue;
			const name = root ? `${root}/${leaf}` : leaf;
			const [st, dstSt] = await Promise.all([statEntry(path.join(src, leaf)), statEntry(path.join(dst, leaf))]);
			if (!st && !dstSt) {
				const reportRootMissing =
					root === "" &&
					(leaf === "node_modules" ||
						((leaf === ".venv" || leaf === "venv") && hasAnyEcosystemFiles(src, dst, "python")) ||
						(leaf === "target" && hasAnyEcosystemFiles(src, dst, "rust")));
				if (!reportRootMissing) continue;
			}
			if (dstSt) {
				directories.push({ path: name, strategy: "already_exists" });
			} else if (!st) {
				directories.push({ path: name, strategy: "skipped_missing" });
			} else if (!st.isDirectory()) {
				directories.push({ path: name, strategy: "skipped_source_symlink" });
			} else {
				ecoMatched[ecosystem] ??= (
					await areEcosystemLockfilesMatched(src, dst, ecosystem, gitRoot)
				).matched;
				if (ecoMatched[ecosystem]) candidates.push(name);
				else directories.push({ path: name, strategy: "skipped_lockfile_mismatch" });
			}
		}
	}
	const ignored = await ignoredDirectories(worktreeDir, candidates);
	let sourceMatches: boolean | undefined;
	let cow: CowProbeResult | undefined;
	const published = new Map<string, PublishedDirectory>();
	for (const name of candidates) {
		signal?.throwIfAborted();
		if (!ignored.has(name)) {
			directories.push({ path: name, strategy: "skipped_not_ignored" });
			continue;
		}
		if (options.baseOid && path.basename(name) === "dist") {
			// A pinned older commit must not inherit outputs from a different source tree.
			sourceMatches ??= await sourceMatchesCheckout(sourceDir, options.baseOid, signal);
			if (!sourceMatches) {
				directories.push({ path: name, strategy: "skipped_source_changed" });
				continue;
			}
		}
		cow ??= options.probeCow
			? await options.probeCow(sourceDir, worktreeDir)
			: await probeCowBetweenDirs(sourceDir, worktreeDir, options);
		report.cowSupported = cow.supported;
		report.cowKind = cow.supported ? cow.kind : "none";
		const requireCow = path.basename(name) === "target";
		if (requireCow && !cow.supported) {
			directories.push({ path: name, strategy: "skipped_cow_unsupported" });
			continue;
		}
		const strategy = await copyDirectory(
			{ ...options, sourceDir, worktreeDir, sourceDirAlias },
			name,
			report.cowKind,
			published,
			requireCow,
		);
		directories.push({ path: name, strategy });
	}
	// Recheck after the entire batch. A source edit between packages invalidates
	// every copied build, including earlier ones. Never remove checkout content.
	const builds = directories.filter(entry => published.has(entry.path) && path.basename(entry.path) === "dist");
	if (options.baseOid && builds.length && !(await sourceMatchesCheckout(sourceDir, options.baseOid, signal))) {
		for (const entry of builds) {
			const dst = path.join(worktreeDir, entry.path);
			const { identity } = published.get(entry.path)!;
			const current = await fsp.lstat(dst);
			if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino ||
				await fsp.realpath(dst) !== dst) {
				throw new Error(`Refusing to remove replaced build directory "${dst}"`);
			}
			await fsp.rm(dst, { recursive: true });
			published.delete(entry.path);
			entry.strategy = "skipped_source_changed";
		}
	}
	for (const [dirName, { links }] of published.entries()) {
		const localize = (link: string) => localizeLink(sourceDir, worktreeDir, dirName, link);
		if (path.basename(dirName) === "node_modules") {
			await linkInBatches(links, signal, localize);
		} else {
			for (const link of links) {
				signal?.throwIfAborted();
				await localize(link);
			}
		}
	}
	signal?.throwIfAborted();
	for (const entry of directories) {
		const base = path.basename(entry.path);
		const eco: DependencyEcosystem | undefined =
			base === "node_modules"
				? "js"
				: base === ".venv" || base === "venv"
					? "python"
					: base === "target"
						? "rust"
						: undefined;
		if (!eco) continue;
		if (entry.strategy.startsWith("skipped_") || entry.strategy === "copy_failed" || entry.strategy === "copy" || entry.strategy === "shallow") {
			entry.offlineInstallHint = detectEcosystemOfflineInstallHint(
				path.dirname(path.join(worktreeDir, entry.path)),
				eco,
				worktreeDir,
			);
		}
		if (entry.path === "node_modules") {
			report.nodeModulesStrategy = entry.strategy;
			if (entry.offlineInstallHint) report.offlineInstallHint = entry.offlineInstallHint;
		} else if (
			(entry.path === ".venv" || entry.path === "venv" || entry.path === "target") &&
			!report.offlineInstallHint &&
			entry.offlineInstallHint
		) {
			report.offlineInstallHint = entry.offlineInstallHint;
		}
	}
	report.directories = directories;
	return report;
}
