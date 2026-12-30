import { execFile as execFileCb, spawn } from "node:child_process";
import type fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
	buildTrustedGitLfsConfigArgs,
	repoUsesGitLfsSync,
} from "../../../platform/src/index.ts";
import {
	assertNeutralizedGitDriverArgs,
	buildCleanGitEnv,
	buildGitArgs,
	validateGitRefArg,
} from "./git-lock.ts";

const execFile = promisify(execFileCb);

// Pure ref/config plumbing commands that never invoke filter/diff/merge drivers;
// worktree registration below is also metadata-only. All commands that
// touch checkout contents still probe the effective config in their own cwd.
const GIT_SUBCOMMANDS_SKIP_DRIVER_NEUTRALIZATION = new Set<string>([
	"config",
	"rev-parse",
	"symbolic-ref",
	"for-each-ref",
	"merge-base",
	"rev-list",
	"update-ref",
	"patch-id",
	"cat-file",
]);

async function resolveDriverNeutralizationArgs(
	dir: string,
	subArgs: readonly string[],
	options: {
		platform?: NodeJS.Platform;
		safeDirectory?: boolean;
		extraConfigArgs?: readonly string[];
		allowTrustedGitLfs?: boolean;
		lfsSourceDir?: string;
		env?: NodeJS.ProcessEnv;
	},
): Promise<string[]> {
	const subcmd = subArgs[0]?.trim().toLowerCase() ?? "";
	const registerOnly = subcmd === "worktree" && subArgs[1] === "add" &&
		subArgs[2] === "--no-checkout" && (subArgs[3] === "--detach" ? subArgs[4] === "--" :
			subArgs[3] === "-b" && subArgs[5] === "--");
	const bareInit = subcmd === "init" && subArgs.includes("--bare") && subArgs.includes("--template=");
	const neutralized =
		subcmd && !registerOnly && !bareInit && !GIT_SUBCOMMANDS_SKIP_DRIVER_NEUTRALIZATION.has(subcmd)
			? await assertNeutralizedGitDriverArgs(dir, {
					platform: options.platform,
					safeDirectory: options.safeDirectory,
				})
			: [];
	const trustedLfs =
		options.allowTrustedGitLfs &&
		repoUsesGitLfsSync(dir, options.lfsSourceDir ? [options.lfsSourceDir] : undefined)
			? buildTrustedGitLfsConfigArgs(options.platform, options.env ?? process.env)
			: [];
	if (!trustedLfs.length && !options.extraConfigArgs?.length) return neutralized;
	return [...neutralized, ...trustedLfs, ...(options.extraConfigArgs ?? [])];
}

export interface UntrackedCandidate {
	relPath: string;
	rawPath: Buffer;
	size: number;
	isNestedSubrepo: boolean;
	isSymlink: boolean;
	executable: boolean;
}

interface ArchiveGitExecOptions {
	platform?: NodeJS.Platform;
	noOptionalLocks?: boolean;
	safeDirectory?: boolean;
	extraConfigArgs?: readonly string[];
	allowTrustedGitLfs?: boolean;
	lfsSourceDir?: string;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
}

async function prepareArchiveGitCommand(
	dir: string,
	subArgs: readonly string[],
	options: ArchiveGitExecOptions,
): Promise<{ args: string[]; env: NodeJS.ProcessEnv }> {
	const extraConfigArgs = await resolveDriverNeutralizationArgs(dir, subArgs, options);
	const args = buildGitArgs(dir, subArgs, {
		platform: options.platform,
		noOptionalLocks: options.noOptionalLocks,
		safeDirectory: options.safeDirectory,
		extraConfigArgs,
	});
	const env = options.env
		? options.noOptionalLocks
			? { ...options.env, GIT_OPTIONAL_LOCKS: "0" }
			: options.env
		: buildCleanGitEnv(process.env, { noOptionalLocks: options.noOptionalLocks });
	return { args, env };
}

export async function runGit(
	dir: string,
	subArgs: readonly string[],
	options: ArchiveGitExecOptions & { signal?: AbortSignal } = {},
): Promise<{ stdout: string; stderr: string }> {
	const { args, env } = await prepareArchiveGitCommand(dir, subArgs, options);
	options.signal?.throwIfAborted();
	const pending = execFile("git", args, {
		env,
		maxBuffer: 16 * 1024 * 1024,
		timeout: options.timeoutMs ?? 60_000,
	});
	// Wait for child exit before rollback, even on cancellation.
	const abort = () => pending.child.kill();
	options.signal?.addEventListener("abort", abort, { once: true });
	try {
		const res = await pending;
		return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
	} finally {
		options.signal?.removeEventListener("abort", abort);
		options.signal?.throwIfAborted();
	}
}

/**
 * Streams git stdout/stderr via `spawn` with no `maxBuffer` ceiling and optional stdin buffer.
 */
export async function spawnGit(
	dir: string,
	subArgs: readonly string[],
	options: ArchiveGitExecOptions & { stdin?: Buffer } = {},
): Promise<{ stdout: Buffer; stderr: Buffer }> {
	const { args, env } = await prepareArchiveGitCommand(dir, subArgs, options);
	const timeoutMs = options.timeoutMs ?? 120_000;

	return new Promise((resolve, reject) => {
		const child = spawn("git", args, {
			env,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});

		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let settled = false;
		let timedOut = false;

		const timer =
			timeoutMs > 0
				? setTimeout(() => {
						timedOut = true;
						try {
							child.kill("SIGKILL");
						} catch {
							// ignore
						}
					}, timeoutMs)
				: null;
		timer?.unref?.();

		const finish = (err: Error | null): void => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			if (err) reject(err);
			else resolve({ stdout: Buffer.concat(stdoutChunks), stderr: Buffer.concat(stderrChunks) });
		};

		child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
		child.stdin.on("error", () => {
			// Ignore EPIPE when git exits early; exit handler reports actual error.
		});

		child.once("error", (err) => finish(err));
		child.once("close", (code, signal) => {
			if (timedOut) {
				finish(new Error(`git ${subArgs[0] ?? ""} timed out after ${timeoutMs}ms in "${dir}"`));
				return;
			}
			if (code !== 0 || signal !== null) {
				const errText = Buffer.concat(stderrChunks).toString("utf8").trim();
				finish(
					new Error(
						`git ${subArgs[0] ?? ""} failed (code=${code}, signal=${signal ?? "none"}) in "${dir}"${errText ? `: ${errText}` : ""}`,
					),
				);
				return;
			}
			finish(null);
		});

		if (options.stdin !== undefined) {
			child.stdin.end(options.stdin);
		} else {
			child.stdin.end();
		}
	});
}

/** A detached review of a worker tip is not a branch retaining that commit. */
export async function resolveNamedHeadRef(
	repoDir: string,
	env: NodeJS.ProcessEnv = process.env,
	platform?: NodeJS.Platform,
): Promise<string | null> {
	try {
		const { stdout } = await runGit(repoDir, ["symbolic-ref", "--quiet", "HEAD"], {
			platform, safeDirectory: true, noOptionalLocks: true, timeoutMs: 10_000,
			env: buildCleanGitEnv(env),
		});
		const ref = stdout.trim();
		return ref.startsWith("refs/heads/") ? ref : null;
	} catch {
		return null;
	}
}

export async function tryRevParseCommit(
	dir: string,
	ref: string,
	platform?: NodeJS.Platform,
): Promise<string | null> {
	const safeRef = validateGitRefArg(ref, "git ref");
	try {
		const { stdout } = await runGit(dir, ["rev-parse", "--verify", "-q", `${safeRef}^{commit}`], {
			platform,
			noOptionalLocks: true,
			safeDirectory: true,
		});
		const sha = stdout.trim();
		return sha || null;
	} catch {
		return null;
	}
}

export function buildRawWorktreePath(
	worktreeDir: string,
	rawRelPath: Buffer,
	platform: NodeJS.Platform = process.platform,
): fs.PathLike {
	if (platform !== "win32") {
		const rootWithSep = worktreeDir.endsWith(path.sep) ? worktreeDir : `${worktreeDir}${path.sep}`;
		return Buffer.concat([Buffer.from(rootWithSep, "utf8"), rawRelPath]);
	}
	return path.join(worktreeDir, rawRelPath.toString("utf8"));
}

export function joinRawWorktreePath(base: fs.PathLike, suffix: string): fs.PathLike {
	if (Buffer.isBuffer(base)) {
		const needsSep = base.length > 0 && base[base.length - 1] !== 0x2f;
		return Buffer.concat([base, Buffer.from(needsSep ? `/${suffix}` : suffix, "utf8")]);
	}
	return path.join(String(base), suffix);
}

async function isAncestorInRepo(
	repoDir: string,
	ancestorSha: string,
	descendantRef: string,
	platform?: NodeJS.Platform,
	timeoutMs?: number,
): Promise<boolean> {
	try {
		const safeRef = validateGitRefArg(descendantRef, "targetRef");
		await runGit(repoDir, ["merge-base", "--is-ancestor", ancestorSha, safeRef], {
			platform,
			noOptionalLocks: true,
			safeDirectory: true,
			timeoutMs,
		});
		return true;
	} catch {
		return false;
	}
}

export async function resolveStandaloneExternalReachability(
	worktreeDir: string,
	realRepoDir: string,
	headSha: string,
	explicitTargetBranch: string | undefined,
	platform: NodeJS.Platform | undefined,
	timeoutMs: number | undefined,
): Promise<{ targetRef: string | null; commitsAhead: number }> {
	let existsInRepo = false;
	try {
		await runGit(realRepoDir, ["cat-file", "-e", `${headSha}^{commit}`], {
			platform,
			noOptionalLocks: true,
			safeDirectory: true,
			timeoutMs,
		});
		existsInRepo = true;
	} catch {
		existsInRepo = false;
	}

	const candidateRefs: string[] = [];
	if (explicitTargetBranch && explicitTargetBranch.trim() !== "") {
		const safeBranch = validateGitRefArg(explicitTargetBranch, "targetBranch");
		if (await tryRevParseCommit(realRepoDir, safeBranch, platform)) {
			candidateRefs.push(safeBranch);
		}
	}
	const target = await resolveNamedHeadRef(realRepoDir, process.env, platform);
	if (target && await tryRevParseCommit(realRepoDir, target, platform)) {
		candidateRefs.push(target);
	}
	if (!explicitTargetBranch || explicitTargetBranch.trim() === "") {
		for (const candidate of ["refs/heads/main", "refs/heads/master"]) {
			if (await tryRevParseCommit(realRepoDir, candidate, platform)) {
				candidateRefs.push(candidate);
			}
		}
	}

	if (existsInRepo) {
		for (const ref of candidateRefs) {
			if (await isAncestorInRepo(realRepoDir, headSha, ref, platform, timeoutMs)) {
				return { targetRef: ref, commitsAhead: 0 };
			}
		}
		try {
			const { stdout } = await runGit(
				realRepoDir,
				["for-each-ref", "--format=%(refname)", "--contains", headSha, "refs/leaf/archive/"],
				{ platform, noOptionalLocks: true, safeDirectory: true, timeoutMs },
			);
			for (const line of stdout.split(/\r?\n/)) {
				const archiveRef = line.trim();
				if (!archiveRef) continue;
				if (await isAncestorInRepo(realRepoDir, headSha, archiveRef, platform, timeoutMs)) {
					return { targetRef: archiveRef, commitsAhead: 0 };
				}
			}
		} catch {
			// Fail closed: fall through to commitsAhead >= 1.
		}
	}

	const primaryExtRef = candidateRefs[0] ?? null;
	const extBaseSha = primaryExtRef ? await tryRevParseCommit(realRepoDir, primaryExtRef, platform) : null;
	if (extBaseSha && (await tryRevParseCommit(worktreeDir, extBaseSha, platform))) {
		try {
			const { stdout } = await runGit(worktreeDir, ["rev-list", "--count", `${extBaseSha}..${headSha}`, "--"], {
				platform,
				noOptionalLocks: true,
				safeDirectory: true,
				timeoutMs,
			});
			const trimmed = stdout.trim();
			if (/^\d+$/.test(trimmed)) {
				return { targetRef: primaryExtRef, commitsAhead: Math.max(1, Number.parseInt(trimmed, 10)) };
			}
		} catch {
			// Fail closed: force commitsAhead = 1.
		}
	}
	return { targetRef: primaryExtRef, commitsAhead: 1 };
}

export async function resolveTargetRef(
	worktreeDir: string,
	repoDir: string | null,
	explicitTargetBranch?: string,
	platform?: NodeJS.Platform,
): Promise<string | null> {
	if (explicitTargetBranch && explicitTargetBranch.trim() !== "") {
		const safeBranch = validateGitRefArg(explicitTargetBranch, "targetBranch");
		const sha = await tryRevParseCommit(worktreeDir, safeBranch, platform);
		if (sha) return safeBranch;
	}

	if (repoDir && path.resolve(repoDir) !== path.resolve(worktreeDir)) {
		const target = await resolveNamedHeadRef(repoDir, process.env, platform);
		const repoHead = target && await tryRevParseCommit(repoDir, target, platform);
		if (repoHead && (await tryRevParseCommit(worktreeDir, repoHead, platform))) {
			return repoHead;
		}
	}

	for (const candidate of ["refs/heads/main", "refs/heads/master"]) {
		const sha = await tryRevParseCommit(worktreeDir, candidate, platform);
		if (sha) return candidate;
	}

	return null;
}

export async function collectNestedSubrepoFiles(
	worktreeDir: string,
	subrepoRelPath: string,
	candidates: UntrackedCandidate[],
): Promise<void> {
	const cleanPrefix = subrepoRelPath.replace(/\/+$/, "");
	const rootFull = path.join(worktreeDir, cleanPrefix);
	const stack: Array<{ dir: string; prefix: string }> = [{ dir: rootFull, prefix: cleanPrefix }];

	while (stack.length > 0) {
		const { dir, prefix } = stack.pop()!;
		let entries: fs.Dirent[];
		try {
			entries = await fsp.readdir(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.name === ".git" || entry.name === "node_modules") continue;
			const fullPath = path.join(dir, entry.name);
			const relPath = `${prefix}/${entry.name}`;
			let st: fs.Stats;
			try {
				st = await fsp.lstat(fullPath);
			} catch {
				continue;
			}
			if (st.isSymbolicLink()) {
				candidates.push({
					relPath,
					rawPath: Buffer.from(relPath, "utf8"),
					size: st.size,
					isNestedSubrepo: true,
					isSymlink: true,
					executable: false,
				});
			} else if (st.isFile()) {
				candidates.push({
					relPath,
					rawPath: Buffer.from(relPath, "utf8"),
					size: st.size,
					isNestedSubrepo: true,
					isSymlink: false,
					executable: (st.mode & 0o111) !== 0,
				});
			} else if (st.isDirectory()) {
				stack.push({ dir: fullPath, prefix: relPath });
			}
			// Skip FIFOs, sockets, block/char devices.
		}
	}
}

export function splitBufferByNul(buf: Buffer): Buffer[] {
	const parts: Buffer[] = [];
	let start = 0;
	for (let i = 0; i < buf.length; i += 1) {
		if (buf[i] === 0) {
			parts.push(buf.subarray(start, i));
			start = i + 1;
		}
	}
	if (start < buf.length) {
		parts.push(buf.subarray(start));
	}
	return parts;
}
