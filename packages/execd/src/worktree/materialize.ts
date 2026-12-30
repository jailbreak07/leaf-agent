import { execFile as execFileCb } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
	DEFAULT_SENSITIVE_READ_PATTERNS,
	globPatternToRegex,
	isForbiddenUploadRootPath,
} from "../../../platform/src/index.ts";
import { runGit, spawnGit } from "./archive-inspect-git.ts";
import { preparePrivateCopy, privateCopyGroup } from "./permissions.ts";
import { isContainedRelativePath } from "./scope.ts";

const execFile = promisify(execFileCb);
// Homebrew's GNU cp may lead PATH on macOS and doesn't support Apple's -c.
const APFS_CP = "/bin/cp";

export const DEFAULT_ENV_ALLOWLIST = Object.freeze([
	".env",
	".env.local",
	".env.development",
	".env.development.local",
	".env.test",
	".env.test.local",
] as const);

const JS_LOCKFILES = [
	"pnpm-lock.yaml",
	"package-lock.json",
	"npm-shrinkwrap.json",
	"yarn.lock",
	"bun.lock",
	"bun.lockb",
] as const;

const PYTHON_LOCKFILES = [
	"uv.lock",
	"poetry.lock",
	"Pipfile.lock",
	"requirements.txt",
] as const;

const RUST_LOCKFILES = [
	"Cargo.lock",
] as const;

export const LOCKFILE_CANDIDATES = Object.freeze([
	...JS_LOCKFILES,
	...PYTHON_LOCKFILES,
	...RUST_LOCKFILES,
] as const);

type DependencyEcosystem = "js" | "python" | "rust";

const ECOSYSTEM_SPECS: Record<
	DependencyEcosystem,
	{ readonly lockfiles: readonly string[]; readonly manifests: readonly string[] }
> = {
	js: { lockfiles: JS_LOCKFILES, manifests: ["package.json"] },
	python: { lockfiles: PYTHON_LOCKFILES, manifests: ["pyproject.toml", "Pipfile"] },
	rust: { lockfiles: RUST_LOCKFILES, manifests: ["Cargo.toml"] },
};

const ALL_ECOSYSTEMS: readonly DependencyEcosystem[] = ["js", "python", "rust"];

export type CowKind = "apfs" | "reflink" | "none";

export interface CowProbeResult {
	supported: boolean;
	kind: CowKind;
	sameDevice: boolean;
	reason?: string;
}

export type CowExecFn = (
	file: string,
	args: readonly string[],
	options?: { timeout?: number; maxBuffer?: number; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

export interface ProbeCowOptions {
	signal?: AbortSignal;
	platform?: NodeJS.Platform;
	execFileFn?: CowExecFn;
	timeoutMs?: number;
}

async function defaultExec(
	file: string,
	args: readonly string[],
	options?: { timeout?: number; maxBuffer?: number; signal?: AbortSignal },
): Promise<{ stdout: string; stderr: string }> {
	const signal = options?.signal;
	signal?.throwIfAborted();
	const pending = execFile(file, [...args], {
		timeout: options?.timeout ?? 5_000,
		maxBuffer: options?.maxBuffer ?? 8 * 1024 * 1024,
	});
	// Wait for close before removing a partially written tree. Passing signal
	// directly to execFile can reject while the child is still running.
	const abort = () => pending.child.kill("SIGKILL");
	signal?.addEventListener("abort", abort, { once: true });
	try {
		const res = await pending;
		return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
	} finally {
		signal?.removeEventListener("abort", abort);
		signal?.throwIfAborted();
	}
}

async function findExistingRegularFile(dir: string): Promise<string | null> {
	let entries: fs.Dirent[];
	try {
		entries = await fsp.readdir(dir, { withFileTypes: true });
	} catch {
		return null;
	}
	for (const entry of entries) {
		if (
			entry.name === ".git" ||
			entry.name === "node_modules" ||
			entry.name === ".venv" ||
			entry.name === "target"
		) {
			continue;
		}
		const candidate = path.join(dir, entry.name);
		if (isSensitiveWorktreeEntry(candidate, dir)) continue;
		try {
			const st = await fsp.lstat(candidate);
			if (st.isFile() && !st.isSymbolicLink()) return candidate;
		} catch {
			continue;
		}
	}
	return null;
}

const MAX_COW_PROBE_CACHE_ENTRIES = 64;
const cowProbeCache = new Map<string, CowProbeResult>();
const cowProbeInFlight = new Map<string, Promise<CowProbeResult>>();

/** @internal Clear cached `(platform, srcDev, dstDev)` CoW probe results (for tests). */
export function clearCowProbeCache(): void {
	cowProbeCache.clear();
	cowProbeInFlight.clear();
}

function cacheCowProbeResult(key: string, result: CowProbeResult): void {
	if (cowProbeCache.size >= MAX_COW_PROBE_CACHE_ENTRIES && !cowProbeCache.has(key)) {
		const oldest = cowProbeCache.keys().next().value;
		if (oldest !== undefined) cowProbeCache.delete(oldest);
	}
	cowProbeCache.set(key, { ...result });
}

async function runCowProbeOnce(
	sourceDir: string,
	targetDir: string,
	platform: "linux" | "darwin",
	run: CowExecFn,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<CowProbeResult> {
	const tag = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
	const tempSrc = path.join(sourceDir, `.leaf-cow-probe-src-${tag}`);
	const tempDst = path.join(targetDir, `.leaf-cow-probe-dst-${tag}`);
	let probeSrc: string | null = null;
	let createdTempSrc = false;

	try {
		// Prefer probing an existing regular file in sourceDir to avoid writing temp files into user's repo.
		probeSrc = await findExistingRegularFile(sourceDir);
		if (!probeSrc) {
			try {
				await fsp.writeFile(tempSrc, "leaf-cow-probe\n", { flag: "wx" });
				probeSrc = tempSrc;
				createdTempSrc = true;
			} catch {
				probeSrc = null;
			}
		}

		if (!probeSrc) {
			return { supported: false, kind: "none", sameDevice: true, reason: "no_probe_source_file" };
		}

		const resolvedSrc = path.resolve(probeSrc);
		const resolvedDst = path.resolve(tempDst);
		const args =
			platform === "darwin"
				? ["-c", "--", resolvedSrc, resolvedDst]
				: ["--reflink=always", "--", resolvedSrc, resolvedDst];
		await run(platform === "darwin" ? APFS_CP : "cp", args, { timeout: timeoutMs, signal });
		return {
			supported: true,
			kind: platform === "darwin" ? "apfs" : "reflink",
			sameDevice: true,
		};
	} catch {
		signal?.throwIfAborted();
		return { supported: false, kind: "none", sameDevice: true, reason: "cow_unsupported" };
	} finally {
		if (createdTempSrc) {
			await fsp.rm(tempSrc, { force: true }).catch(() => {});
		}
		await fsp.rm(tempDst, { force: true }).catch(() => {});
	}
}

/**
 * Probes actual Copy-on-Write (CoW) support FROM `sourceDir` TO `targetDir`.
 * Fast-fails on cross-device pairs (`st_dev` mismatch) to avoid EXDEV, and probes
 * APFS `cp -c` on macOS or `cp --reflink=always` on Linux (Btrfs/XFS).
 * Definitive per-device results are cached and deduplicated across concurrent spawns.
 */
export async function probeCowBetweenDirs(
	sourceDir: string,
	targetDir: string,
	options: ProbeCowOptions = {},
): Promise<CowProbeResult> {
	const platform = options.platform ?? process.platform;
	if (platform !== "linux" && platform !== "darwin") {
		return { supported: false, kind: "none", sameDevice: false, reason: "unsupported_platform" };
	}

	options.signal?.throwIfAborted();
	await fsp.mkdir(targetDir, { recursive: true });

	let srcStat: fs.Stats;
	let dstStat: fs.Stats;
	try {
		srcStat = await fsp.stat(sourceDir);
		dstStat = await fsp.stat(targetDir);
	} catch {
		return { supported: false, kind: "none", sameDevice: false, reason: "stat_failed" };
	}

	if (srcStat.dev !== dstStat.dev) {
		return { supported: false, kind: "none", sameDevice: false, reason: "cross_device_exdev" };
	}

	const timeoutMs = options.timeoutMs ?? 5_000;
	// Custom exec hooks (e.g. unit test mocks) bypass the shared device cache.
	if (options.execFileFn) {
		return runCowProbeOnce(sourceDir, targetDir, platform, options.execFileFn, timeoutMs, options.signal);
	}

	const cacheKey = `${platform}:${srcStat.dev}:${dstStat.dev}`;
	const cached = cowProbeCache.get(cacheKey);
	if (cached) {
		return { ...cached };
	}

	let inFlight = cowProbeInFlight.get(cacheKey);
	if (!inFlight) {
		inFlight = runCowProbeOnce(sourceDir, targetDir, platform, defaultExec, timeoutMs).then((res) => {
			if (res.supported || res.reason === "cow_unsupported") {
				cacheCowProbeResult(cacheKey, res);
			}
			return res;
		}).finally(() => {
			if (cowProbeInFlight.get(cacheKey) === inFlight) {
				cowProbeInFlight.delete(cacheKey);
			}
		});
		cowProbeInFlight.set(cacheKey, inFlight);
	}

	if (!options.signal) {
		return { ...(await inFlight) };
	}
	const signal = options.signal;
	const res = await new Promise<CowProbeResult>((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
			return;
		}
		const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
		signal.addEventListener("abort", onAbort, { once: true });
		inFlight!.then(
			(val) => {
				signal.removeEventListener("abort", onAbort);
				resolve(val);
			},
			(err) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
	return { ...res };
}

async function hashRegularFile(filePath: string): Promise<string | null> {
	try {
		const st = await fsp.lstat(filePath);
		if (!st.isFile() || st.isSymbolicLink()) return null;
		const data = await fsp.readFile(filePath);
		return crypto.createHash("sha256").update(data).digest("hex");
	} catch {
		return null;
	}
}

export interface LockfileMatchResult {
	matched: boolean;
	checkedFiles: string[];
	mismatchedFile?: string;
}

async function isGitIgnoredInSource(
	gitRoot: string | undefined,
	filePath: string,
): Promise<boolean> {
	if (!gitRoot) return false;
	const rel = path.relative(gitRoot, filePath);
	if (!rel || !isContainedRelativePath(rel)) return false;
	const posixRel = rel.split(path.sep).join("/");
	try {
		const { stdout } = await spawnGit(gitRoot, ["check-ignore", "-z", "--stdin"], {
			stdin: Buffer.from(`${posixRel}\0`),
			safeDirectory: true,
			noOptionalLocks: true,
		});
		return stdout.toString().split("\0").includes(posixRel);
	} catch {
		return false;
	}
}

async function areEcosystemLockfilesMatched(
	sourceDir: string,
	worktreeDir: string,
	ecosystem: DependencyEcosystem,
	gitRoot?: string,
): Promise<LockfileMatchResult> {
	const spec = ECOSYSTEM_SPECS[ecosystem];
	const checkedFiles: string[] = [];
	let foundAnyLockfile = false;

	for (const name of spec.lockfiles) {
		const srcFile = path.join(sourceDir, name);
		const [srcHash, dstHash] = await Promise.all([
			hashRegularFile(srcFile), hashRegularFile(path.join(worktreeDir, name)),
		]);
		if (srcHash !== null || dstHash !== null) {
			if (srcHash !== null && dstHash === null && (await isGitIgnoredInSource(gitRoot, srcFile))) {
				continue;
			}
			foundAnyLockfile = true;
			checkedFiles.push(name);
			if (srcHash !== dstHash) {
				return { matched: false, checkedFiles, mismatchedFile: name };
			}
		}
	}

	if (!foundAnyLockfile) {
		for (const manifest of spec.manifests) {
			const srcManifest = await hashRegularFile(path.join(sourceDir, manifest));
			const dstManifest = await hashRegularFile(path.join(worktreeDir, manifest));
			if (srcManifest !== null || dstManifest !== null) {
				checkedFiles.push(manifest);
				if (srcManifest !== dstManifest) {
					return { matched: false, checkedFiles, mismatchedFile: manifest };
				}
			}
		}
	}

	return { matched: true, checkedFiles };
}

/**
 * Verifies lockfiles (or fallback project manifests when no lockfile is present for an ecosystem)
 * match byte-for-byte between `sourceDir` and `worktreeDir` across JS, Python, and Rust.
 */
export async function areLockfilesMatched(
	sourceDir: string,
	worktreeDir: string,
): Promise<LockfileMatchResult> {
	const gitRoot = (await statEntry(path.join(sourceDir, ".git"))) ? sourceDir : undefined;
	const checkedFiles: string[] = [];
	for (const ecosystem of ALL_ECOSYSTEMS) {
		const res = await areEcosystemLockfilesMatched(sourceDir, worktreeDir, ecosystem, gitRoot);
		checkedFiles.push(...res.checkedFiles);
		if (!res.matched) {
			return { matched: false, checkedFiles, mismatchedFile: res.mismatchedFile };
		}
	}
	return { matched: true, checkedFiles };
}

function detectPyprojectToolHint(pyprojectPath: string, workspaceRoot?: string): string | undefined {
	try {
		const st = fs.lstatSync(pyprojectPath);
		if (!st.isFile() || st.isSymbolicLink() || st.size > 256 * 1024) return undefined;
		const raw = fs.readFileSync(pyprojectPath, "utf8");
		if (/^\s*\[tool\.uv(?:\]|\.)/m.test(raw)) return "uv sync --offline";
		if (/^\s*\[tool\.poetry(?:\]|\.)/m.test(raw)) return "poetry install --no-interaction";
	} catch {
		return undefined;
	}
	if (workspaceRoot && workspaceRoot !== path.dirname(pyprojectPath)) {
		if (fs.existsSync(path.join(workspaceRoot, "uv.lock"))) return "uv sync --offline --frozen";
		if (fs.existsSync(path.join(workspaceRoot, "poetry.lock"))) return "poetry install --no-interaction";
	}
	return "pip install --no-index --no-build-isolation -e .";
}

function detectEcosystemLockfileHint(dir: string, ecosystem: DependencyEcosystem): string | undefined {
	if (ecosystem === "js") {
		if (fs.existsSync(path.join(dir, "pnpm-lock.yaml"))) return "pnpm install --offline --frozen-lockfile";
		if (fs.existsSync(path.join(dir, "yarn.lock"))) return "yarn install --offline --frozen-lockfile";
		if (fs.existsSync(path.join(dir, "bun.lock")) || fs.existsSync(path.join(dir, "bun.lockb"))) {
			return "bun install --frozen-lockfile";
		}
		if (
			fs.existsSync(path.join(dir, "package-lock.json")) ||
			fs.existsSync(path.join(dir, "npm-shrinkwrap.json"))
		) {
			return "npm ci --prefer-offline --no-audit --no-fund";
		}
		return undefined;
	}
	if (ecosystem === "python") {
		if (fs.existsSync(path.join(dir, "uv.lock"))) return "uv sync --offline --frozen";
		if (fs.existsSync(path.join(dir, "poetry.lock"))) return "poetry install --no-interaction";
		if (fs.existsSync(path.join(dir, "Pipfile.lock"))) return "pipenv install --deploy";
		if (fs.existsSync(path.join(dir, "requirements.txt"))) return "pip install --no-index -r requirements.txt";
		return undefined;
	}
	return fs.existsSync(path.join(dir, "Cargo.lock")) ? "cargo build --offline" : undefined;
}

function detectEcosystemManifestHint(
	dir: string,
	ecosystem: DependencyEcosystem,
	workspaceRoot?: string,
): string | undefined {
	if (ecosystem === "js") {
		return fs.existsSync(path.join(dir, "package.json"))
			? "npm install --prefer-offline --no-audit --no-fund"
			: undefined;
	}
	if (ecosystem === "python") {
		if (fs.existsSync(path.join(dir, "Pipfile"))) return "pipenv install --deploy";
		const pyprojectPath = path.join(dir, "pyproject.toml");
		if (fs.existsSync(pyprojectPath)) {
			return detectPyprojectToolHint(pyprojectPath, workspaceRoot) ?? "pip install --no-index --no-build-isolation -e .";
		}
		return undefined;
	}
	return fs.existsSync(path.join(dir, "Cargo.toml")) ? "cargo build --offline" : undefined;
}

function detectEcosystemOfflineInstallHint(
	dir: string,
	ecosystem: DependencyEcosystem,
	workspaceRoot?: string,
): string | undefined {
	return (
		detectEcosystemLockfileHint(dir, ecosystem) ??
		detectEcosystemManifestHint(dir, ecosystem, workspaceRoot)
	);
}

export function detectOfflineInstallHint(worktreeDir: string): string | undefined {
	for (const eco of ALL_ECOSYSTEMS) {
		const hint = detectEcosystemLockfileHint(worktreeDir, eco);
		if (hint) return hint;
	}
	for (const eco of ALL_ECOSYSTEMS) {
		const hint = detectEcosystemManifestHint(worktreeDir, eco);
		if (hint) return hint;
	}
	return undefined;
}

export type NodeModulesMaterializationStrategy =
	| "cow_apfs"
	| "cow_reflink"
	| "shallow"
	| "copy"
	| "copy_failed"
	| "skipped_not_ignored"
	| "skipped_source_changed"
	| "skipped_lockfile_mismatch"
	| "skipped_cow_unsupported"
	| "skipped_missing"
	| "skipped_source_symlink"
	| "skipped_disabled"
	| "already_exists"
	| "explicit_symlink";

export interface WorktreeMaterializationReport {
	cowSupported: boolean;
	cowKind: CowKind;
	nodeModulesStrategy: NodeModulesMaterializationStrategy;
	envFilesCopied: string[];
	/** Per-directory outcomes, including independent subpackage installs and build outputs. */
	directories?: Array<{
		path: string;
		strategy: NodeModulesMaterializationStrategy;
		offlineInstallHint?: string;
	}>;
	offlineInstallHint?: string;
}

export interface MaterializeWorktreeDependenciesOptions {
	sourceDir: string;
	/** Original repository spelling for embedded venv paths only. Never used for filesystem access. */
	sourceDirAlias?: string;
	worktreeDir: string;
	baseOid?: string;
	signal?: AbortSignal;
	platform?: NodeJS.Platform;
	envAllowlist?: readonly string[];
	materializeNodeModules?: boolean;
	probeCow?: (sourceDir: string, targetDir: string) => Promise<CowProbeResult>;
	execFileFn?: CowExecFn;
}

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

const MAX_WORKTREE_INCLUDE_FILE_BYTES = 8 * 1024 * 1024;
const WORKTREE_INCLUDE_SKIP_DIRS = new Set([
	".git", "node_modules", "dist", "target", "build", "out", "coverage", "vendor", "__pycache__",
]);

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

const BENIGN_ENV_TEMPLATE_RE = /^\.env(?:\.[^/\\]+)?\.(?:example|sample|template|schema)$/i;
const EXTRA_WORKTREE_SECRET_PATTERNS = [
	"**/*.jks",
	"**/*.keystore",
	"**/id_rsa*",
	"**/id_ed25519*",
	"**/id_ecdsa*",
	"**/*service-account*.json",
	"**/*service_account*.json",
] as const;

const WORKTREE_SENSITIVE_REGEXES: readonly RegExp[] = [
	...DEFAULT_SENSITIVE_READ_PATTERNS.filter((p) => !p.startsWith("~/") && p !== "~"),
	...EXTRA_WORKTREE_SECRET_PATTERNS,
].map((pattern) => globPatternToRegex(pattern, { caseInsensitive: true }));

/**
 * Classifies a single path segment (file or directory basename) as a sensitive secret
 * using the canonical `@leaf/platform` sensitive-read patterns (`DEFAULT_SENSITIVE_READ_PATTERNS`)
 * plus keystore/SSH/service-account patterns, while preserving benign tracked dotfiles/dotdirs
 * (`.gitignore`, `.github`, `.eslintrc*`, `.prettierrc*`, `.editorconfig`, `.nvmrc`,
 * `.node-version`, `.vscode`, `.env.example`, `.env.sample`, `.env.template`, `.env.schema`).
 */
export function isSensitiveWorktreeSegment(name: string): boolean {
	if (!name || name === "." || name === ".." || name === ".git") return false;
	if (BENIGN_ENV_TEMPLATE_RE.test(name)) return false;
	// Match both as a leaf file (`name`) and as a directory prefix (`name/_`) so `**/secrets/**` and `**/.aws/**` exclude the directory itself.
	const asDirProbe = `${name}/_`;
	return WORKTREE_SENSITIVE_REGEXES.some((re) => re.test(name) || re.test(asDirProbe));
}

export function isSensitiveWorktreeEntry(entryPath: string, sourceDir: string): boolean {
	const rel = path.relative(path.resolve(sourceDir), path.resolve(entryPath));
	if (!rel || !isContainedRelativePath(rel)) {
		return isSensitiveWorktreeSegment(path.basename(entryPath));
	}
	const segments = rel.split(/[\\/]+/).filter(Boolean);
	return segments.some((seg) => isSensitiveWorktreeSegment(seg));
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
async function excludeMaterializedEnvFiles(worktreeDir: string, relativePaths: readonly string[]): Promise<void> {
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

async function discoverEnvFiles(sourceDir: string, signal?: AbortSignal): Promise<string[]> {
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

async function copyWorktreeIncludeFiles(sourceDir: string, worktreeDir: string, signal?: AbortSignal): Promise<string[]> {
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

async function statEntry(file: string): Promise<fs.Stats | undefined> {
	try {
		return await fsp.lstat(file);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		return undefined;
	}
}

const HOME_SENSITIVE_SUBPATHS: readonly string[] = DEFAULT_SENSITIVE_READ_PATTERNS
	.filter((p) => p.startsWith("~/"))
	.map((p) => p.slice(2).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase())
	.filter(Boolean);

const FORBIDDEN_EXTERNAL_SYMLINK_ROOTS = [
	"/etc",
	"/private/etc",
	"/proc",
	"/sys",
	"/run",
	"/var/run",
] as const;

const ROOT_HOME_SAFE_TOOLCHAIN_PREFIXES = [
	"/root/.local/",
	"/root/.pyenv/",
	"/root/.asdf/",
	"/root/.cargo/",
	"/root/.rustup/",
	"/root/.cache/",
] as const;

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

function hasEcosystemFilesSync(dir: string, ecosystem: DependencyEcosystem): boolean {
	const spec = ECOSYSTEM_SPECS[ecosystem];
	for (const file of spec.lockfiles) {
		if (fs.existsSync(path.join(dir, file))) return true;
	}
	for (const file of spec.manifests) {
		if (fs.existsSync(path.join(dir, file))) return true;
	}
	return false;
}

function hasAnyEcosystemFiles(srcDir: string, dstDir: string, ecosystem: DependencyEcosystem): boolean {
	return hasEcosystemFilesSync(srcDir, ecosystem) || hasEcosystemFilesSync(dstDir, ecosystem);
}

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

function isAllowedExternalVenvLinkLocation(relInDir: string): boolean {
	const normalized = relInDir.replace(/\\/g, "/");
	if (!normalized || normalized.startsWith("/") || normalized.includes("..")) return false;
	if (normalized === ".Python") return true;
	const firstSlash = normalized.indexOf("/");
	if (firstSlash <= 0) return false;
	const top = normalized.slice(0, firstSlash);
	return top === "bin" || top === "Scripts" || top === "lib" || top === "lib64" || top === "include";
}

function isSensitiveExternalSymlinkTarget(targetPath: string): boolean {
	const resolved = path.resolve(targetPath);
	const posix = resolved.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
	const lower = posix.toLowerCase();

	for (const root of FORBIDDEN_EXTERNAL_SYMLINK_ROOTS) {
		if (lower === root || lower.startsWith(`${root}/`)) return true;
	}
	if (lower === "/root" || lower.startsWith("/root/")) {
		const isRootUserHome = path.resolve(os.homedir()).replace(/\\/g, "/") === "/root";
		if (!isRootUserHome || !ROOT_HOME_SAFE_TOOLCHAIN_PREFIXES.some((p) => lower.startsWith(p))) {
			return true;
		}
	}
	if (!lower.startsWith("/dev/shm/") && isForbiddenUploadRootPath(resolved)) {
		return true;
	}

	const candidateHomes = new Set<string>();
	for (const rawHome of [os.homedir(), process.env.HOME, process.env.USERPROFILE]) {
		if (rawHome && rawHome.trim()) {
			candidateHomes.add(path.resolve(rawHome).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase());
		}
	}
	for (const home of candidateHomes) {
		if (!home || home === "/") continue;
		for (const sub of HOME_SENSITIVE_SUBPATHS) {
			const prefix = `${home}/${sub}`;
			if (lower === prefix || lower.startsWith(`${prefix}/`)) return true;
		}
	}

	const segments = posix.split("/").filter(Boolean);
	for (let i = 0; i < segments.length; i += 1) {
		const seg = segments[i]!;
		const segLower = seg.toLowerCase();
		if (segLower === ".git" || segLower === ".config") return true;
		if (isSensitiveWorktreeSegment(seg)) return true;
		if (i < segments.length - 1 && segLower === "library") {
			const nextLower = segments[i + 1]!.toLowerCase();
			if (nextLower === "keychains" || nextLower === "cookies") return true;
		}
	}
	return false;
}

function isSensitiveSymlinkHop(hopPath: string, sourceDir: string): boolean {
	const rel = path.relative(sourceDir, hopPath);
	if (rel === "") return false;
	if (isContainedRelativePath(rel)) {
		const segments = rel.split(/[\\/]+/).filter(Boolean);
		return segments.some((seg) => {
			const lower = seg.toLowerCase();
			return lower === ".git" || lower === ".config" || isSensitiveWorktreeSegment(seg);
		});
	}
	return isSensitiveExternalSymlinkTarget(hopPath);
}

// Only create internal links (and validated read-only external `.venv` toolchain links)
// after all directories have been published. Builds and package installs can be skipped
// independently of the links to them.
async function localizeLink(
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

async function removePrivateStage(dir: string): Promise<void> {
	try {
		await fsp.rm(dir, { recursive: true, force: true });
	} catch (err) {
		// An interrupted native copy may have left read-only directories.
		if (!["EACCES", "EPERM"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
		await preparePrivateCopy(dir, { directoriesOnly: true });
		await fsp.rm(dir, { recursive: true, force: true });
	}
}

interface PublishedDirectory {
	identity: fs.Stats;
	links: string[];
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
async function linkInBatches(links: string[], signal: AbortSignal | undefined, link: (rel: string) => Promise<void>) {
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

async function copyDirectory(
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
