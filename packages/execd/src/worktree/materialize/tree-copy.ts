import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { preparePrivateCopy, privateCopyGroup } from "../permissions.ts";
import { isContainedRelativePath } from "../scope.ts";
import {
	isAllowedExternalVenvLinkLocation,
	isSensitiveExternalSymlinkTarget,
	isSensitiveSymlinkHop,
	isSensitiveWorktreeEntry,
	isSensitiveWorktreeSegment,
} from "./sensitivity.ts";
import {
	APFS_CP,
	defaultExec,
	removePrivateStage,
	statEntry,
	type CowKind,
	type MaterializeWorktreeDependenciesOptions,
	type NodeModulesMaterializationStrategy,
	type PublishedDirectory,
} from "./shared.ts";

// Only create internal links (and validated read-only external `.venv` toolchain links)
// after all directories have been published. Builds and package installs can be skipped
// independently of the links to them.
export async function localizeLink(
	source: string,
	target: string,
	dirName: string,
	relInDir: string,
): Promise<void> {
	const rel = path.join(dirName, relInDir);
	const srcLink = path.join(source, rel);
	const dstLink = path.join(target, rel);
	if (!(await statEntry(path.dirname(dstLink)))?.isDirectory()) return;
	const discard = async () => { await fsp.unlink(dstLink).catch(() => {}); };

	const isVenv = path.basename(dirName) === ".venv" || path.basename(dirName) === "venv";
	let cursor = srcLink;
	let resolvedChain = false;
	for (let hop = 0; hop < 40; hop += 1) {
		const st = await statEntry(cursor);
		if (!st) { await discard(); return; }
		if (!st.isSymbolicLink()) {
			resolvedChain = true;
			break;
		}
		const rawTarget = await fsp.readlink(cursor).catch(() => null);
		if (!rawTarget) { await discard(); return; }
		const nextPath = path.resolve(path.dirname(cursor), rawTarget);
		if (isVenv && isSensitiveSymlinkHop(nextPath, source)) { await discard(); return; }
		cursor = nextPath;
	}
	if (!resolvedChain) { await discard(); return; }

	const original = await fsp.realpath(srcLink).catch(() => null);
	if (!original) { await discard(); return; }
	const relative = path.relative(source, original);
	if (isContainedRelativePath(relative)) {
		if (isVenv && isSensitiveSymlinkHop(original, source)) { await discard(); return; }
		const candidate = path.join(target, relative);
		// The staging tree may contain a symlink at this path already. Remove that
		// staging link before checking the local target, otherwise `realpath` would
		// resolve through the source checkout and make us silently keep an external
		// link. The candidate itself must be inside the worktree and must already be
		// published by an earlier package root.
		const candidateStat = await statEntry(candidate);
		if (!candidateStat || !isContainedRelativePath(path.relative(target, candidate))) { await discard(); return; }
		if (await statEntry(dstLink)) await fsp.unlink(dstLink).catch(() => {});
		if (process.platform === "win32" && (await fsp.stat(candidate)).isDirectory()) {
			await fsp.symlink(candidate, dstLink, "junction");
		} else {
			await fsp.symlink(path.relative(path.dirname(dstLink), candidate) || ".", dstLink);
		}
		return;
	}

	if (!isVenv) { await discard(); return; }
	const relFromTarget = path.relative(target, original);
	if (relFromTarget === "" || isContainedRelativePath(relFromTarget)) { await discard(); return; }
	if (!isAllowedExternalVenvLinkLocation(relInDir)) { await discard(); return; }
	if (isSensitiveExternalSymlinkTarget(original)) { await discard(); return; }
	const origStat = await fsp.stat(original).catch(() => null);
	if (!origStat || !origStat.isFile()) { await discard(); return; }
	try {
		await fsp.symlink(original, dstLink);
	} catch (err) {
		if (process.platform === "win32" && (err as NodeJS.ErrnoException)?.code === "EPERM") {
			await fsp
				.copyFile(original, dstLink, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
				.catch(() => {});
			return;
		}
		throw err;
	}
}

async function copyPosixTree(
	src: string,
	staged: string,
	platform: NodeJS.Platform,
	signal?: AbortSignal,
): Promise<void> {
	if (platform === "linux") {
		try {
			await defaultExec("cp", ["-R", "-P", "--reflink=auto", "--", src, staged], {
				timeout: 120_000,
				signal,
			});
			return;
		} catch (err) {
			signal?.throwIfAborted();
			const stderr = String((err as { stderr?: unknown } | null)?.stderr ?? "");
			if (!/(?:reflink|unrecognized option|invalid option|illegal option)/i.test(stderr)) {
				throw err;
			}
			await removePrivateStage(staged);
		}
	}
	await defaultExec("cp", ["-R", "-P", "--", src, staged], { timeout: 120_000, signal });
}

async function rewriteVirtualEnvPaths(
	options: MaterializeWorktreeDependenciesOptions,
	name: string,
	stagedVenv: string,
): Promise<void> {
	// Python can embed the path passed to "venv" even when Git reports a
	// canonical checkout. Match both in one pass so replacements aren't rewritten.
	const { sourceDir, worktreeDir } = options;
	const roots = new Set([sourceDir]);
	if (options.sourceDirAlias) roots.add(options.sourceDirAlias);
	if ((options.platform ?? process.platform) === "darwin") {
		roots.add(sourceDir.replace(/^\/private(?=\/(?:tmp|var)\/)/, ""));
	}
	const replacements = new Map<string, string>();
	for (const root of roots) {
		for (const [source, target] of [[path.join(root, name), path.join(worktreeDir, name)], [root, worktreeDir]]) {
			replacements.set(source, target);
			replacements.set(source.replace(/\\/g, "/"), target);
			replacements.set(source.replace(/\//g, "\\"), target.replace(/\//g, "\\"));
		}
	}
	const variants = [...replacements.keys()].sort((a, b) => b.length - a.length)
		.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
	const pattern = new RegExp(String.raw`(^|file://|[!'"\s=:(;])(${variants.join("|")})(?=$|[/\\'"\s:;])`, "g");
	const rewriteFile = async (filePath: string, onlyFirstLine: boolean): Promise<void> => {
		const stat = await statEntry(filePath);
		if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.size > 1 * 1024 * 1024) return;
		const buffer = await fsp.readFile(filePath);
		if (buffer.includes(0)) return;
		const original = buffer.toString("utf8");
		const firstLineEnd = original.search(/\r?\n/);
		const firstLine = firstLineEnd < 0 ? original : original.slice(0, firstLineEnd);
		if (onlyFirstLine && !firstLine.startsWith("#!")) return;
		const updated = original.replace(pattern, (_, prefix: string, root: string) => prefix + replacements.get(root)!);
		if (updated !== original) await fsp.writeFile(filePath, updated, "utf8");
	};

	for (const binDirName of ["bin", "Scripts"]) {
		const binDir = path.join(stagedVenv, binDirName);
		let entries: fs.Dirent[];
		try { entries = await fsp.readdir(binDir, { withFileTypes: true }); } catch { continue; }
		for (const entry of entries) {
			if (!entry.isFile() || (!entry.name.startsWith("activate") && !entry.name.startsWith("python"))) {
				if (!entry.isFile()) continue;
			}
			const filePath = path.join(binDir, entry.name);
			if (entry.name.startsWith("activate")) await rewriteFile(filePath, false);
			else await rewriteFile(filePath, true);
		}
	}

	// PEP 660 has both a one-line .pth shim and a generated finder module. Older
	// setuptools/pip uses ordinary .pth or .egg-link files, while direct_url.json
	// records the editable source in dist-info metadata. Scan all layouts emitted
	// by POSIX and Windows virtualenvs, including a real (non-symlink) lib64 tree.
	for (const libName of ["lib", "lib64", "Lib"]) {
		const siteRoot = path.join(stagedVenv, libName);
		let pythonDirs: fs.Dirent[];
		try { pythonDirs = await fsp.readdir(siteRoot, { withFileTypes: true }); } catch { continue; }
		const sitePackagesDirs: string[] = [];
		const directSitePackages = path.join(siteRoot, "site-packages");
		const directStat = await statEntry(directSitePackages);
		if (directStat?.isDirectory() && !directStat.isSymbolicLink()) sitePackagesDirs.push(directSitePackages);
		for (const pythonDir of pythonDirs) {
			if (pythonDir.isSymbolicLink() || !pythonDir.isDirectory() ||
				!/^python\d+(?:\.\d+)*$/i.test(pythonDir.name)) continue;
			const sitePackages = path.join(siteRoot, pythonDir.name, "site-packages");
			const siteStat = await statEntry(sitePackages);
			if (siteStat?.isDirectory() && !siteStat.isSymbolicLink()) sitePackagesDirs.push(sitePackages);
		}
		for (const sitePackages of sitePackagesDirs) {
			let entries: fs.Dirent[];
			try { entries = await fsp.readdir(sitePackages, { withFileTypes: true }); } catch { continue; }
			for (const entry of entries) {
				if (entry.isSymbolicLink() || !entry.isFile()) continue;
				const editableFinder = entry.name.startsWith("__editable__") && entry.name.endsWith("_finder.py");
				const editableMetadata = entry.name.endsWith(".pth") || entry.name.endsWith(".egg-link") ||
					entry.name === "direct_url.json" || entry.name.endsWith(".dist-info/direct_url.json");
				if (editableFinder || editableMetadata) {
					await rewriteFile(path.join(sitePackages, entry.name), false);
				}
			}
			// `direct_url.json` is usually inside a *.dist-info directory, so scan one
			// level deeper without following symlinks.
			for (const entry of entries) {
				if (entry.isSymbolicLink() || !entry.isDirectory() || !entry.name.endsWith(".dist-info")) continue;
				const directUrl = path.join(sitePackages, entry.name, "direct_url.json");
				await rewriteFile(directUrl, false);
			}
		}
	}
}

// Limit concurrent filesystem requests and drain every batch before rollback.
export async function linkInBatches(links: string[], signal: AbortSignal | undefined, link: (rel: string) => Promise<void>) {
	for (let i = 0; i < links.length; i += 32) {
		signal?.throwIfAborted();
		const batch = await Promise.allSettled(links.slice(i, i + 32).map(link));
		for (const result of batch) if (result.status === "rejected") throw result.reason;
	}
}

// Keep the Node resolution root and every `@scope` directory local so package
// managers (`npm install`, `npm audit fix`, `npm uninstall`, etc.) unlink
// per-package symlinks inside the worktree instead of traversing a symlinked
// `@scope` directory and mutating the source checkout. Workspace links and
// binaries are rebuilt after publication by localizeLink. Never chmod shared
// package targets.
async function stageNodeModules(
	src: string, staged: string, dst: string, links: string[], signal?: AbortSignal,
): Promise<void> {
	await fsp.mkdir(staged);
	const packages: string[] = [];
	const scopes: string[] = [];
	const copyTree = async (parent: string, rel = ""): Promise<void> => {
		signal?.throwIfAborted();
		const entries = await fsp.readdir(path.join(parent, rel), { withFileTypes: true });
		for (const entry of entries) {
			signal?.throwIfAborted();
			const childRel = path.join(rel, entry.name);
			const sourcePath = path.join(parent, childRel);
			const targetPath = path.join(staged, childRel);
			if (entry.isSymbolicLink()) {
				links.push(childRel);
				continue;
			}
			if (entry.isDirectory()) {
				await fsp.mkdir(targetPath, { recursive: true });
				await copyTree(parent, childRel);
			} else if (entry.isFile()) {
				await fsp.mkdir(path.dirname(targetPath), { recursive: true });
				await fsp.copyFile(sourcePath, targetPath, fs.constants.COPYFILE_EXCL);
			}
		}
	};
	const copyHidden = new Set([".bin", ".pnpm", ".prisma", ".vite", ".modules.yaml"]);
	const visit = async (entries: fs.Dirent[], parent = "") => {
		for (const entry of entries) {
			signal?.throwIfAborted();
			const name = entry.name;
			const rel = path.join(parent, name);
			// Keep package-manager metadata and generated ORM/build directories local.
			// Other caches and hidden temp/retired entries (including under `@scope`)
			// are deliberately omitted so tools create local writable state.
			if (name.startsWith(".") && (parent || !copyHidden.has(name))) continue;
			if (entry.isSymbolicLink()) {
				links.push(rel);
			} else if (entry.isFile()) {
				// Includes Windows command shims. Do not share writable files.
				await fsp.copyFile(path.join(src, rel), path.join(staged, rel), fs.constants.COPYFILE_EXCL);
			} else if (!parent && entry.isDirectory() && (name === ".bin" || name === ".pnpm" || name === ".prisma" || name === ".vite")) {
				await fsp.mkdir(path.join(staged, rel), { recursive: true });
				await copyTree(src, rel);
			} else if (entry.isDirectory()) {
				if (!parent && name.startsWith("@")) {
					scopes.push(rel);
					continue;
				}
				packages.push(rel);
			}
		}
	};
	await visit(await fsp.readdir(src, { withFileTypes: true }));
	await linkInBatches(scopes, signal, async scope => {
		const children = await fsp.readdir(path.join(src, scope), { withFileTypes: true });
		await fsp.mkdir(path.join(staged, scope));
		await visit(children, scope);
	});
	await linkInBatches(packages, signal, rel => {
		const original = path.join(src, rel);
		const link = path.join(staged, rel);
		if (process.platform === "win32") return fsp.symlink(original, link, "junction");
		const relative = path.relative(path.dirname(path.join(dst, rel)), original);
		return fsp.symlink(relative.length < original.length ? relative : original, link);
	});
}

export async function copyDirectory(
	options: MaterializeWorktreeDependenciesOptions,
	name: string,
	kind: CowKind,
	published: Map<string, PublishedDirectory>,
	requireCow = false,
): Promise<NodeModulesMaterializationStrategy> {
	const { sourceDir, worktreeDir, signal } = options;
	signal?.throwIfAborted();
	if (requireCow && kind === "none") return "skipped_cow_unsupported";
	const platform = options.platform ?? process.platform;
	const src = path.join(sourceDir, name);
	const dst = path.join(worktreeDir, name);
	const stage = await fsp.mkdtemp(path.join(worktreeDir, ".leaf-deps-"));
	const staged = path.join(stage, "tree");
	let strategy: NodeModulesMaterializationStrategy = "copy";
	try {
		signal?.throwIfAborted();
		if (kind !== "none") {
			const flags = kind === "apfs" ? ["-c", "-R", "-p"] : ["-a", "--reflink=always"];
			try {
				const cp = kind === "apfs" ? APFS_CP : "cp";
				await (options.execFileFn ?? defaultExec)(cp, [...flags, "--", src, staged], { timeout: 60_000, signal });
				strategy = kind === "apfs" ? "cow_apfs" : "cow_reflink";
			} catch {
				// A successful probe doesn't guarantee every file supports reflinks.
				signal?.throwIfAborted();
				await removePrivateStage(staged);
				if (requireCow) return "skipped_cow_unsupported";
			}
		}
		const links: string[] = [];
		if (strategy === "copy" && path.basename(name) === "node_modules") {
			await stageNodeModules(src, staged, dst, links, signal);
			strategy = "shallow";
		} else if (strategy === "copy") {
			if (platform === "win32") {
				// Avoid creating privileged file symlinks for directory junctions.
				await fsp.cp(src, staged, {
					recursive: true,
					filter: async file => {
						signal?.throwIfAborted();
						if (!(await fsp.lstat(file)).isSymbolicLink()) return true;
						links.push(path.relative(src, file));
						return false;
					},
				});
			} else {
				// Native bulk copy avoids a JS callback per file on large installs and
				// still exploits per-file reflinks on Linux when supported.
				await copyPosixTree(src, staged, platform, signal);
			}
		}
		signal?.throwIfAborted();
		const identity = await fsp.lstat(staged);
		if (!identity.isDirectory()) return "copy_failed";
		const dist = path.basename(name) === "dist";
		const gid = privateCopyGroup(await fsp.stat(path.dirname(worktreeDir)));
		const useNativeOwnerChmod =
			strategy !== "shallow" && process.platform !== "win32" && platform !== "win32" && gid === undefined;
		await preparePrivateCopy(staged, {
			gid,
			signal,
			directoriesOnly: useNativeOwnerChmod,
			async filter(file, entry) {
				if (dist && (entry.name === ".git" || isSensitiveWorktreeSegment(entry.name))) {
					await removePrivateStage(file);
					return false;
				}
				if (entry.isSymbolicLink()) {
					if (strategy === "shallow") return false;
					await fsp.rm(file, { force: true });
					links.push(path.relative(staged, file));
					return false;
				}
				return true;
			},
		});
		if (useNativeOwnerChmod) {
			// All symlinks were stripped and directories made user-writable above; repair
			// any read-only regular files in one native pass instead of per-file JS lstat().
			try {
				// BSD chmod treats every argument after the mode as a filename.
				await defaultExec("chmod", ["-R", "--", "u+rw", staged], { timeout: 60_000, signal });
			} catch (err) {
				signal?.throwIfAborted();
				if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
				await preparePrivateCopy(staged, { signal });
			}
		}
		const localLinks: string[] = [];
		for (const link of links) {
			const stagedLink = path.join(staged, link);
			if (dist && (isSensitiveWorktreeEntry(stagedLink, staged) || !(await statEntry(path.dirname(stagedLink))))) continue;
			localLinks.push(link);
		}
		if (await statEntry(dst)) return "already_exists";
		if (path.basename(name) === ".venv" || path.basename(name) === "venv") {
			await rewriteVirtualEnvPaths(options, name, staged);
		}
		signal?.throwIfAborted();
		await fsp.rename(staged, dst);
		published.set(name, { identity, links: localLinks });
		return strategy;
	} catch {
		signal?.throwIfAborted();
		return "copy_failed";
	} finally {
		// Cleanup failures must escape the recoverable copy error path so the
		// driver rolls back instead of handing out an unfiltered staging tree.
		await removePrivateStage(stage);
	}
}
