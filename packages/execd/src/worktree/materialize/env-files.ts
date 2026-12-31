import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { globPatternToRegex } from "../../../../platform/src/index.ts";
import { spawnGit } from "../archive-inspect-git.ts";
import { buildCleanGitEnv } from "../git-lock.ts";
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

async function isCopyableRegularWorktreeFile(
	sourceDir: string,
	worktreeDir: string,
	relativePath: string,
): Promise<string | null> {
	const normalized = normalizeWorktreeRelativePath(relativePath);
	if (!normalized || !(await hasSafeParentChain(sourceDir, normalized))) return null;
	const sourcePath = path.join(sourceDir, ...normalized.split("/"));
	const destinationPath = path.join(worktreeDir, ...normalized.split("/"));
	const sourceStat = await statEntry(sourcePath);
	if (!sourceStat || !sourceStat.isFile() || sourceStat.isSymbolicLink() || sourceStat.size > MAX_WORKTREE_INCLUDE_FILE_BYTES) {
		return null;
	}
	if (await statEntry(destinationPath)) return null;
	return normalized;
}

/**
 * Evaluates Git ignore rules inside `worktreeDir` using the same effective ignore
 * sources as a developer shell (`.gitignore`, `$GIT_COMMON_DIR/info/exclude`,
 * repo/global `core.excludesFile`, and XDG `$HOME/.config/git/ignore`) without
 * mutating `.git/config` or overriding `core.excludesFile`.
 */
async function findIgnoredPathsInWorktree(
	worktreeDir: string,
	relativePaths: readonly string[],
): Promise<Set<string>> {
	if (relativePaths.length === 0) return new Set();
	try {
		const checkIgnoreEnv = buildCleanGitEnv(process.env, {
			noOptionalLocks: true,
			overrides: { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL },
		});
		const { stdout } = await spawnGit(worktreeDir, ["check-ignore", "-z", "--stdin"], {
			stdin: Buffer.from(`${relativePaths.join("\0")}\0`),
			safeDirectory: true,
			noOptionalLocks: true,
			env: checkIgnoreEnv,
		});
		return new Set(stdout.toString("utf8").split("\0").filter(Boolean));
	} catch {
		// Includes exit 1 (no matches). Fail closed so unignored files are never
		// introduced as visible untracked changes in a linked worktree.
		return new Set();
	}
}

export async function copyAllowlistedEnvFiles(
	sourceDir: string,
	worktreeDir: string,
	allowlist: readonly string[],
): Promise<string[]> {
	const candidates: string[] = [];
	const seen = new Set<string>();

	for (const rawName of allowlist) {
		if (!isSafeEnvEntryName(rawName)) continue;
		const name = rawName.trim().replace(/\\/g, "/");
		if (seen.has(name)) continue;
		seen.add(name);
		const normalized = await isCopyableRegularWorktreeFile(sourceDir, worktreeDir, name);
		if (normalized) candidates.push(normalized);
	}
	if (candidates.length === 0) return [];

	const isGitWorktree = Boolean(await statEntry(path.join(worktreeDir, ".git")));
	const allowed = isGitWorktree
		? await findIgnoredPathsInWorktree(worktreeDir, candidates)
		: new Set(candidates);

	const copied: string[] = [];
	for (const name of candidates) {
		if (!allowed.has(name)) continue;
		if (await copyRegularWorktreeFile(sourceDir, worktreeDir, name)) copied.push(name);
	}

	return copied;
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
