import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
	MAX_NEUTRALIZED_GIT_DRIVERS,
	buildCleanGitEnv,
	buildNeutralizedGitDriverConfigArgs,
	collectExactSafeDirectories,
	resolveSafeNoopBinary,
	type BuildCleanGitEnvOptions,
} from "../../../platform/src/index.ts";

export { buildCleanGitEnv, type BuildCleanGitEnvOptions };

const execFile = promisify(execFileCb);

export interface BuildGitArgsOptions {
	platform?: NodeJS.Platform;
	/** Pass `--no-optional-locks` on read-only status/probe commands to avoid index.lock contention. */
	noOptionalLocks?: boolean;
	/**
	 * Trust ONLY the exact resolved `repoDir` via scoped
	 * `-c safe.directory=<exactPath>` — NEVER wildcard `-c safe.directory=*`.
	 */
	safeDirectory?: boolean;
	/** Additional `-c key=value` overrides (e.g. neutralized repo filter/diff/merge drivers). */
	extraConfigArgs?: readonly string[];
}

export interface GitDriverNeutralization {
	safeToRun: boolean;
	configArgs: string[];
	skipReason?: "unsafe-driver" | "config-error";
	errorDetail?: string;
}

export interface TransientGitLockRetryOptions {
	/** Maximum number of retries after the initial attempt (default: 5). */
	maxRetries?: number;
	/** Base delay in ms for jittered exponential backoff (default: 25). */
	baseDelayMs?: number;
	/** Upper bound delay in ms per retry (default: 400). */
	maxDelayMs?: number;
	/** Optional sleep hook for deterministic unit tests. */
	sleep?: (ms: number) => Promise<void>;
}

const TRANSIENT_GIT_LOCK_ERROR_PATTERNS: readonly RegExp[] = [
	/unable to create\s+['"]?[^'"]*\.lock['"]?:\s*file exists/i,
	/another git process seems to be running/i,
	/cannot lock ref\b.*(?:file exists|unable to create|\.lock)/i,
	/could not lock config file\b.*(?:file exists|\.lock)/i,
	/failed to lock\b.*\.lock/i,
	/(?:index|packed-refs|shallow)\.lock['"]?:\s*file exists/i,
];

/**
 * Rejects empty, NUL/control-char, or leading-dash git ref/branch arguments to prevent option injection.
 */
export function validateGitRefArg(raw: string, label: string): string {
	const trimmed = raw.trim();
	if (!trimmed) {
		throw new Error(`${label} must be a non-empty git ref`);
	}
	if (trimmed.startsWith("-")) {
		throw new Error(`Invalid ${label}: leading '-' is forbidden (${JSON.stringify(raw)})`);
	}
	if (/[\x00-\x1f\x7f]/.test(trimmed)) {
		throw new Error(`Invalid ${label}: control characters are forbidden (${JSON.stringify(raw)})`);
	}
	return trimmed;
}

/**
 * Builds hardened cross-platform `git` arguments for host-side `@leaf/execd` operations:
 * - Always disables executable repo-local Git config (`core.fsmonitor`, `core.hooksPath`,
 *   `core.askPass`, `core.alternateRefsCommand`, `core.sshCommand`, `diff.external`,
 *   `protocol.allow`, `protocol.ext.allow`, `submodule.recurse`, `uploadpack.allowFilter`,
 *   `credential.helper`, `commit.gpgSign`, `gpg.*`, `gc.auto=0`);
 * - Prepends `-c core.longpaths=true` on Windows (`win32`);
 * - Never emits wildcard `-c safe.directory=*`; when `safeDirectory` is true, scopes
 *   `safe.directory` strictly to exact resolved repository path(s);
 * - Appends any neutralized driver overrides (`extraConfigArgs`) and `--no-optional-locks`;
 * - Adds `-C <repoDir>` followed by `subArgs`.
 */
export function buildGitArgs(
	repoDir: string,
	subArgs: readonly string[],
	options: BuildGitArgsOptions = {},
): string[] {
	const platform = options.platform ?? process.platform;
	const nullDevice = platform === "win32" ? "NUL" : "/dev/null";
	const safeNoop = resolveSafeNoopBinary(platform);
	const args: string[] = [
		"-c", "gc.auto=0",
		"-c", "maintenance.auto=false",
		"-c", "uploadpack.allowFilter=false",
		"-c", "uploadpack.allowRefInWant=false",
		"-c", "core.fsmonitor=false",
		"-c", "core.untrackedCache=false",
		"-c", `core.hooksPath=${nullDevice}`,
		"-c", "core.pager=cat",
		"-c", "core.askPass=",
		"-c", "core.alternateRefsCommand=",
		"-c", `core.sshCommand=${safeNoop}`,
		"-c", "protocol.allow=never",
		"-c", "protocol.file.allow=never",
		"-c", "protocol.ext.allow=never",
		"-c", "diff.external=",
		"-c", "submodule.recurse=false",
		"-c", "diff.ignoreSubmodules=all",
		"-c", "credential.helper=",
		"-c", "commit.gpgSign=false",
		"-c", "log.showSignature=false",
		"-c", `gpg.program=${safeNoop}`,
		"-c", `gpg.openpgp.program=${safeNoop}`,
		"-c", `gpg.x509.program=${safeNoop}`,
		"-c", `gpg.ssh.program=${safeNoop}`,
	];
	if (platform === "win32") {
		args.push("-c", "core.longpaths=true");
	}
	if (options.safeDirectory) {
		for (const safeDir of collectExactSafeDirectories(repoDir, platform)) {
			args.push("-c", `safe.directory=${safeDir}`);
		}
	}
	if (options.extraConfigArgs && options.extraConfigArgs.length > 0) {
		args.push(...options.extraConfigArgs);
	}
	if (options.noOptionalLocks) {
		args.push("--no-optional-locks");
	}
	// Keep checkout/index operations rooted in the inspected worktree even
	// when a repository supplies core.worktree pointing elsewhere.
	if (["read-tree", "checkout", "status", "add", "update-index"].includes(subArgs[0] ?? "")) {
		args.push(`--work-tree=${path.resolve(repoDir)}`);
	}
	args.push("-C", repoDir, ...subArgs);
	return args;
}

function formatConfigProbeErrorDetail(err: unknown): string | undefined {
	if (!err) return undefined;
	const rec = err as { stderr?: unknown; message?: unknown; code?: unknown };
	const rawStderr =
		typeof rec.stderr === "string"
			? rec.stderr
			: Buffer.isBuffer(rec.stderr)
				? rec.stderr.toString("utf8")
				: "";
	const firstStderrLine = rawStderr
		.split(/\r?\n/)
		.map((l) => l.trim())
		.find(Boolean);
	const raw = firstStderrLine || (typeof rec.message === "string" ? rec.message.split(/\r?\n/, 1)[0]?.trim() : "");
	if (!raw) return typeof rec.code === "string" || typeof rec.code === "number" ? `code=${String(rec.code)}` : undefined;
	return raw.length > 240 ? `${raw.slice(0, 237)}...` : raw;
}

/**
 * Inspects effective repo-local git config (including `[include]`/`[includeIf]` and `config.worktree`)
 * and builds `-c` overrides neutralizing every `filter.<driver>.*`, `diff.<driver>.*`, and `merge.<driver>.*`.
 * Fails closed if config inspection fails, if a driver name contains `=`/control chars, or if too many drivers exist.
 */
export async function collectNeutralizedGitDriverArgs(
	repoDir: string,
	options: { platform?: NodeJS.Platform; safeDirectory?: boolean; timeoutMs?: number } = {},
): Promise<GitDriverNeutralization> {
	const resolvedRepoDir = path.resolve(repoDir);
	const args = buildGitArgs(
		repoDir,
		["config", "--includes", "--name-only", "--null", "--list"],
		{
			// A quarantined submodule may have a stale core.worktree.
			extraConfigArgs: [`--work-tree=${resolvedRepoDir}`],
			platform: options.platform,
			noOptionalLocks: true,
			safeDirectory: options.safeDirectory,
		},
	);
	let rawKeys = "";
	try {
		const res = await withTransientGitLockRetry(() =>
			execFile("git", args, {
				cwd: fs.existsSync(resolvedRepoDir) ? resolvedRepoDir : undefined,
				env: buildCleanGitEnv(process.env, { noOptionalLocks: true }),
				maxBuffer: 1024 * 1024,
				timeout: options.timeoutMs ?? 10_000,
			}),
		);
		rawKeys = String(res.stdout ?? "");
	} catch (err) {
		const errorDetail = formatConfigProbeErrorDetail(err);
		return {
			safeToRun: false,
			configArgs: [],
			skipReason: "config-error",
			...(errorDetail ? { errorDetail } : {}),
		};
	}

	const parsed = buildNeutralizedGitDriverConfigArgs(rawKeys, MAX_NEUTRALIZED_GIT_DRIVERS, {
		includeMerge: true,
		includeCacheTextconv: false,
	});
	if (!parsed.ok) {
		return { safeToRun: false, configArgs: [], skipReason: "unsafe-driver" };
	}
	return { safeToRun: true, configArgs: parsed.configArgs };
}

export async function assertNeutralizedGitDriverArgs(
	repoDir: string,
	options: { platform?: NodeJS.Platform; safeDirectory?: boolean; timeoutMs?: number } = {},
): Promise<string[]> {
	const res = await collectNeutralizedGitDriverArgs(repoDir, options);
	if (!res.safeToRun) {
		const detail = res.errorDetail ? `: ${res.errorDetail}` : "";
		throw new Error(
			`Refusing to execute git in "${repoDir}": failed to neutralize repo-local git drivers (${res.skipReason ?? "unknown"}${detail})`,
		);
	}
	return res.configArgs;
}

/**
 * Detects transient git `.lock` contention errors (e.g. `.git/index.lock` or `packed-refs.lock`
 * briefly held by another concurrent git process).
 */
export function isTransientGitLockError(err: unknown): boolean {
	if (!err) return false;
	const parts: string[] = [];
	const collect = (value: unknown): void => {
		if (!value) return;
		if (typeof value === "string") {
			parts.push(value);
			return;
		}
		if (Buffer.isBuffer(value)) {
			parts.push(value.toString("utf8"));
			return;
		}
		if (typeof value === "object") {
			const rec = value as { message?: unknown; stderr?: unknown; stdout?: unknown; cause?: unknown };
			if (typeof rec.message === "string") parts.push(rec.message);
			if (typeof rec.stderr === "string" || Buffer.isBuffer(rec.stderr)) collect(rec.stderr);
			if (typeof rec.stdout === "string" || Buffer.isBuffer(rec.stdout)) collect(rec.stdout);
			if (rec.cause && rec.cause !== value) collect(rec.cause);
		}
	};
	collect(err);
	const combined = parts.join("\n");
	if (!combined) return false;
	return TRANSIENT_GIT_LOCK_ERROR_PATTERNS.some((re) => re.test(combined));
}

/**
 * Retries a git operation on transient `.lock` contention errors with bounded jittered
 * exponential backoff (default 5 retries, 25ms..400ms), rethrowing non-lock errors immediately.
 */
export async function withTransientGitLockRetry<T>(
	op: () => Promise<T>,
	opts: TransientGitLockRetryOptions = {},
): Promise<T> {
	const maxRetries =
		typeof opts.maxRetries === "number" && Number.isFinite(opts.maxRetries)
			? Math.max(0, Math.floor(opts.maxRetries))
			: 5;
	const baseDelayMs =
		typeof opts.baseDelayMs === "number" && Number.isFinite(opts.baseDelayMs)
			? Math.max(0, opts.baseDelayMs)
			: 25;
	const maxDelayMs =
		typeof opts.maxDelayMs === "number" && Number.isFinite(opts.maxDelayMs)
			? Math.max(baseDelayMs, opts.maxDelayMs)
			: 400;
	const sleepFn =
		opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

	for (let attempt = 0; ; attempt += 1) {
		try {
			return await op();
		} catch (err) {
			if (attempt >= maxRetries || !isTransientGitLockError(err)) {
				throw err;
			}
			const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
			const delayMs =
				ceiling <= 0
					? 0
					: Math.max(1, Math.min(maxDelayMs, Math.round(ceiling * (0.5 + Math.random() * 0.5))));
			await sleepFn(delayMs);
		}
	}
}

async function resolveWorktreeGitDir(worktreeDir: string): Promise<string | null> {
	const abs = path.resolve(worktreeDir);
	const dotGitPath = path.join(abs, ".git");
	try {
		const st = await fsp.lstat(dotGitPath);
		if (st.isDirectory()) return dotGitPath;
		if (st.isFile()) {
			const content = await fsp.readFile(dotGitPath, "utf8");
			const match = content.match(/^gitdir:\s*(.+)$/m);
			if (match) return path.resolve(abs, match[1]!.trim());
		}
	} catch {
		// Fall back to rev-parse below for subdirectories or bare gitdirs.
	}
	try {
		const { stdout } = await execFile(
			"git",
			buildGitArgs(abs, ["rev-parse", "--git-dir"], {
				noOptionalLocks: true,
				safeDirectory: true,
			}),
			{
				maxBuffer: 1024 * 1024,
				timeout: 10_000,
				env: buildCleanGitEnv(process.env, { noOptionalLocks: true }),
			},
		);
		const raw = stdout.trim();
		return raw ? path.resolve(abs, raw) : null;
	} catch {
		return null;
	}
}

/**
 * Resolves `worktreeDir`'s current git index file (if present), copies it into an ephemeral
 * `0o600` temp file, passes `tempIndexPath` to `fn` for isolated `GIT_INDEX_FILE` probes or
 * tree-hashing without ever touching/locking the live worktree `index.lock`, and removes
 * the temporary index (and any temp `.lock`) in `finally`.
 */
export async function withTemporaryGitIndex<T>(
	worktreeDir: string,
	fn: (tempIndexPath: string) => Promise<T>,
): Promise<T> {
	const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "leaf-git-idx-"));
	const tempIndexPath = path.join(tmpDir, "index");
	try {
		const gitDir = await resolveWorktreeGitDir(worktreeDir);
		if (gitDir) {
			const srcIndexPath = path.join(gitDir, "index");
			let srcBytes: Buffer | null = null;
			try {
				const st = await fsp.lstat(srcIndexPath);
				if (st.isFile() && !st.isSymbolicLink()) {
					srcBytes = await fsp.readFile(srcIndexPath);
				}
			} catch {
				srcBytes = null;
			}
			if (srcBytes !== null) {
				const fh = await fsp.open(
					tempIndexPath,
					fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
					0o600,
				);
				try {
					await fh.writeFile(srcBytes);
					await fh.chmod(0o600).catch(() => {});
				} finally {
					await fh.close();
				}
			}
		}
		return await fn(tempIndexPath);
	} finally {
		await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
	}
}
