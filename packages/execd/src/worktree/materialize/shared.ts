import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { spawnGit } from "../archive-inspect-git.ts";
import { preparePrivateCopy } from "../permissions.ts";
import { isContainedRelativePath } from "../scope.ts";

const execFile = promisify(execFileCb);

// Homebrew's GNU cp may lead PATH on macOS and doesn't support Apple's -c.
export const APFS_CP = "/bin/cp";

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

export type DependencyEcosystem = "js" | "python" | "rust";

export const ECOSYSTEM_SPECS: Record<
	DependencyEcosystem,
	{ readonly lockfiles: readonly string[]; readonly manifests: readonly string[] }
> = {
	js: { lockfiles: JS_LOCKFILES, manifests: ["package.json"] },
	python: { lockfiles: PYTHON_LOCKFILES, manifests: ["pyproject.toml", "Pipfile"] },
	rust: { lockfiles: RUST_LOCKFILES, manifests: ["Cargo.toml"] },
};

export const ALL_ECOSYSTEMS: readonly DependencyEcosystem[] = ["js", "python", "rust"];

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

export interface LockfileMatchResult {
	matched: boolean;
	checkedFiles: string[];
	mismatchedFile?: string;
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

export interface PublishedDirectory {
	identity: fs.Stats;
	links: string[];
}

export async function defaultExec(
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

export async function statEntry(file: string): Promise<fs.Stats | undefined> {
	try {
		return await fsp.lstat(file);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		return undefined;
	}
}

export async function isGitIgnoredInSource(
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

export async function removePrivateStage(dir: string): Promise<void> {
	try {
		await fsp.rm(dir, { recursive: true, force: true });
	} catch (err) {
		// An interrupted native copy may have left read-only directories.
		if (!["EACCES", "EPERM"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
		await preparePrivateCopy(dir, { directoriesOnly: true });
		await fsp.rm(dir, { recursive: true, force: true });
	}
}
