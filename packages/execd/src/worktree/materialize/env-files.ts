import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { globPatternToRegex } from "../../../../platform/src/index.ts";
import { runGit } from "../archive-inspect-git.ts";
import { isSensitiveWorktreeSegment } from "./sensitivity.ts";
import { isGitIgnoredInSource, statEntry } from "./shared.ts";

const MAX_WORKTREE_INCLUDE_FILE_BYTES = 8 * 1024 * 1024;
const WORKTREE_INCLUDE_SKIP_DIRS = new Set([
	".git", "node_modules", "dist", "target", "build", "out", "coverage", "vendor", "__pycache__",
]);

function isSafeEnvEntryName(entry: string): boolean {
	const trimmed = entry.trim().replace(/\\/g, "/");
	if (!trimmed || trimmed.includes("\0") || path.isAbsolute(trimmed)) return false;
	const segments = trimmed.split("/");
	if (segments.length > 4 || segments.some((segment) => !segment || segment === "." || segment === ".." || segment.includes(".."))) {
		return false;
	}
	if (segments.some((segment) => segment === ".git")) return false;
	return /^\.env(?:\..+)?$/i.test(segments.at(-1) ?? "");
}

function normalizeWorktreeRelativePath(raw: string): string | null {
	const normalized = raw.trim().replace(/\\/g, "/");
	if (!normalized || normalized.includes("\0") || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) return null;
	const segments = normalized.split("/");
	if (segments.length > 4 || segments.some((segment) => !segment || segment === "." || segment === "..")) return null;
	if (segments.some((segment) => segment === ".git")) return null;
	return segments.join("/");
}

function isWorktreeIncludeRuleMatch(rule: string, relativePath: string): boolean {
	const normalized = relativePath.replace(/\\/g, "/");
	const regex = globPatternToRegex(rule, { caseInsensitive: true });
	return regex.test(normalized) || (!rule.includes("/") && regex.test(path.posix.basename(normalized)));
}

async function hasSafeParentChain(root: string, relativePath: string): Promise<boolean> {
	const segments = relativePath.replace(/\\/g, "/").split("/");
	let cursor = root;
	for (const segment of segments.slice(0, -1)) {
		cursor = path.join(cursor, segment);
		const st = await statEntry(cursor);
		if (!st || !st.isDirectory() || st.isSymbolicLink()) return false;
	}
	return true;
}

async function ensureSafeDestinationParent(root: string, relativePath: string): Promise<boolean> {
	let cursor = root;
	for (const segment of relativePath.replace(/\\/g, "/").split("/").slice(0, -1)) {
		cursor = path.join(cursor, segment);
		let st = await statEntry(cursor);
		if (!st) {
			await fsp.mkdir(cursor);
			st = await statEntry(cursor);
		}
		if (!st || !st.isDirectory() || st.isSymbolicLink()) return false;
	}
	return true;
}

async function copyRegularWorktreeFile(sourceDir: string, worktreeDir: string, relativePath: string): Promise<boolean> {
	const normalized = normalizeWorktreeRelativePath(relativePath);
	if (!normalized || !(await hasSafeParentChain(sourceDir, normalized))) return false;
	const sourcePath = path.join(sourceDir, ...normalized.split("/"));
	const destinationPath = path.join(worktreeDir, ...normalized.split("/"));
	const sourceStat = await statEntry(sourcePath);
	if (!sourceStat || !sourceStat.isFile() || sourceStat.isSymbolicLink() || sourceStat.size > MAX_WORKTREE_INCLUDE_FILE_BYTES) return false;
	if (await statEntry(destinationPath)) return false;
	if (!(await ensureSafeDestinationParent(worktreeDir, normalized))) return false;
	try {
		await fsp.copyFile(sourcePath, destinationPath, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
		return true;
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "EEXIST") return false;
		throw err;
	}
}

export async function copyAllowlistedEnvFiles(
	sourceDir: string,
	worktreeDir: string,
	allowlist: readonly string[],
): Promise<string[]> {
	const copied: string[] = [];
	const seen = new Set<string>();

	for (const rawName of allowlist) {
		if (!isSafeEnvEntryName(rawName)) continue;
		const name = rawName.trim().replace(/\\/g, "/");
		if (seen.has(name)) continue;
		seen.add(name);
		if (await copyRegularWorktreeFile(sourceDir, worktreeDir, name)) copied.push(name);
	}

	return copied;
}

/**
 * Keep materialized local configuration out of the linked worktree's status
 * without touching the source checkout's shared info/exclude. Linked
 * worktrees have a private gitdir, so its info/exclude is the only safe place
 * to record these paths.
 */
export async function excludeMaterializedEnvFiles(worktreeDir: string, relativePaths: readonly string[]): Promise<void> {
	if (relativePaths.length === 0 || !(await statEntry(path.join(worktreeDir, ".git")))) return;
	let gitDir: string;
	try {
		const result = await runGit(worktreeDir, ["rev-parse", "--git-dir"], {
			safeDirectory: true,
			noOptionalLocks: true,
		});
		gitDir = result.stdout.trim();
		if (!gitDir) return;
		if (!path.isAbsolute(gitDir)) gitDir = path.resolve(worktreeDir, gitDir);
	} catch {
		return;
	}
	const infoDir = path.join(gitDir, "info");
	const excludePath = path.join(infoDir, "leaf-materialized-exclude");
	await fsp.mkdir(infoDir, { recursive: true });
	let existing = "";
	try {
		const st = await fsp.lstat(excludePath);
		if (!st.isFile() || st.isSymbolicLink()) return;
		existing = await fsp.readFile(excludePath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
	}
	const known = new Set(existing.split(/\r?\n/).map(line => line.trim()).filter(Boolean));
	const additions = relativePaths
		.map(value => `/${value.replace(/\\/g, "/").replace(/^\/+/, "")}`)
		.filter(value => !known.has(value));
	if (additions.length === 0) return;
	const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
	await fsp.appendFile(excludePath, `${prefix}# Leaf materialized local environment files\n${additions.join("\n")}\n`, "utf8");
	// Git resolves info/exclude through the common directory for linked
	// worktrees. Point this worktree's config at the private file instead of
	// appending to the shared exclude.
	await runGit(worktreeDir, ["config", "extensions.worktreeConfig", "true"], {
		safeDirectory: true,
		noOptionalLocks: true,
	});
	await runGit(worktreeDir, ["config", "--worktree", "core.excludesFile", excludePath], {
		safeDirectory: true,
		noOptionalLocks: true,
	});
}

export async function discoverEnvFiles(sourceDir: string, signal?: AbortSignal): Promise<string[]> {
	const found: string[] = [];
	const queue: Array<{ dir: string; rel: string; depth: number }> = [{ dir: sourceDir, rel: "", depth: 0 }];
	while (queue.length) {
		signal?.throwIfAborted();
		const current = queue.shift()!;
		let entries: fs.Dirent[];
		try {
			entries = await fsp.readdir(current.dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			signal?.throwIfAborted();
			if (entry.name === ".git") continue;
			const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
			if (entry.isFile() && /^\.env(?:\..+)?$/i.test(entry.name) && isSafeEnvEntryName(rel)) {
				found.push(rel);
				continue;
			}
			if (isSensitiveWorktreeSegment(entry.name)) continue;
			if (!entry.isDirectory() || current.depth >= 3 || WORKTREE_INCLUDE_SKIP_DIRS.has(entry.name)) continue;
			queue.push({ dir: path.join(current.dir, entry.name), rel, depth: current.depth + 1 });
		}
	}
	return found;
}

export async function copyWorktreeIncludeFiles(sourceDir: string, worktreeDir: string, signal?: AbortSignal): Promise<string[]> {
	const includePath = path.join(sourceDir, ".worktreeinclude");
	const includeStat = await statEntry(includePath);
	if (!includeStat || !includeStat.isFile() || includeStat.isSymbolicLink() || includeStat.size > 64 * 1024) return [];
	let raw: string;
	try {
		raw = await fsp.readFile(includePath, "utf8");
	} catch {
		return [];
	}
	const includes: string[] = [];
	const excludes: string[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const negated = trimmed.startsWith("!");
		const rule = normalizeWorktreeRelativePath(negated ? trimmed.slice(1) : trimmed);
		if (!rule) continue;
		(negated ? excludes : includes).push(rule.replace(/\/$/, ""));
	}
	if (!includes.length) return [];

	const candidates: string[] = [];
	const queue: Array<{ dir: string; rel: string; depth: number }> = [{ dir: sourceDir, rel: "", depth: 0 }];
	while (queue.length) {
		signal?.throwIfAborted();
		const current = queue.shift()!;
		let entries: fs.Dirent[];
		try {
			entries = await fsp.readdir(current.dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			signal?.throwIfAborted();
			if (entry.name === ".git" || entry.name === ".worktreeinclude") continue;
			const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
			if (entry.isFile()) {
				if (includes.some((rule) => isWorktreeIncludeRuleMatch(rule, rel)) &&
					!excludes.some((rule) => isWorktreeIncludeRuleMatch(rule, rel)) &&
					(await isGitIgnoredInSource(sourceDir, path.join(sourceDir, rel))) &&
					(!isSensitiveWorktreeSegment(entry.name) || /^\.env(?:\..+)?$/i.test(entry.name))) {
					candidates.push(rel);
				}
				continue;
			}
			if (isSensitiveWorktreeSegment(entry.name)) continue;
			if (!entry.isDirectory() || current.depth >= 3 || WORKTREE_INCLUDE_SKIP_DIRS.has(entry.name)) continue;
			queue.push({ dir: path.join(current.dir, entry.name), rel, depth: current.depth + 1 });
		}
	}
	const copied: string[] = [];
	for (const relativePath of candidates) {
		signal?.throwIfAborted();
		if (await copyRegularWorktreeFile(sourceDir, worktreeDir, relativePath)) copied.push(relativePath);
	}
	return copied;
}
