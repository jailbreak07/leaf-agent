// OS-enforced strict (`bwrap` on Linux, `seatbelt` on macOS) and lightweight process/policy
// SandboxDriver implementations for @leaf/execd.
// Security invariant: `mode === "strict"` is STRICTLY FAIL-CLOSED — if the native OS sandbox is
// unavailable or fails setup, `SandboxUnavailableError` is thrown (ZERO silent downgrade).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	collectHostRuntimeDenyReadMasks,
	isolateWorkerInstanceEnv,
	extractOarTempFilePaths,
	extractOarRpcDirectoryPaths,
	hasPathTraversalSegment,
	HOST_HOME_CLI_CREDENTIAL_PATHS,
	lookPath,
	normalizeDarwinAliasPath,
	resolveInlineForegroundGroupsDir,
	resolveShellCommand,
	SEATBELT_PROFILE_DIR_PREFIX,
	validateExistingWritableMountDirSync,
	type ResolvedShellCommand,
	type ResolveShellCommandOptions,
} from "../../../platform/src/index.ts";
import { registerForegroundGroup } from "../tools/foreground-groups.ts";
import { assertNeutralizedGitDriverArgs, buildCleanGitEnv, buildGitArgs } from "../worktree/git-env.ts";
import { hasWritableScope } from "../worktree/scope.ts";
import {
	buildBwrapArgs, probeBwrapAvailable, resetBwrapProbeCacheForTest, resolveBwrapBin,
	SandboxUnavailableError, type BwrapExecSpec, type BuildBwrapArgsInput,
} from "./bwrap.ts";
import {
	createExplicitDenyReadMatcher,
	createPreBindHostRuntimeMaskGuard,
	isPosixSubpath,
	safeRealpath,
	validateExistingExtraWritableDirSync,
} from "./bwrap-masks.ts";
import {
	buildProxyEnv, containsGlobChars, DEFAULT_DENY_READ, DEFAULT_DENY_WRITE,
	DELEGATE_AUTH_KEYS, ensureAccessibleChildTmpEnv, globPatternToRegex, LINUX_SENSITIVE_REL_PATHS,
	parseSandboxAllowNetworkEnv, parseSandboxDenyReadEnv, parseSandboxModeEnv, resetStrictSandboxModeWarningForTest,
	removeExecdWorkerTmpDir, resolveExecdWorkerTmpDir, resolveStrictAllowNetwork, sanitizeSandboxChildEnv, warnStrictSandboxModeDeprecatedOnce,
	type SandboxMode, type SanitizeSandboxEnvOptions,
} from "./env-sanitize.ts";
import {
	BoundedOutputBuffer, DEFAULT_BG_MAX_STREAM_BYTES, prepareSandboxExecContext,
	spawnBackgroundableProcess, trimIncompleteUtf8Head, trimIncompleteUtf8Tail,
	type SandboxBackgroundWaitOutcome, type SandboxLiveOutputSnapshot, type SandboxLiveProcessHandle,
} from "./background-process.ts";
import {
	buildSeatbeltExecArgs, DEFAULT_SEATBELT_TEMP_DIR, generateSeatbeltProfile,
	SEATBELT_SANDBOX_EXEC_BIN, writeSeatbeltProfileFile,
} from "./seatbelt.ts";

export {
	BoundedOutputBuffer, buildBwrapArgs, buildProxyEnv, containsGlobChars,
	DEFAULT_BG_MAX_STREAM_BYTES, DEFAULT_DENY_READ, DEFAULT_DENY_WRITE, DELEGATE_AUTH_KEYS,
	ensureAccessibleChildTmpEnv, globPatternToRegex,
	LINUX_SENSITIVE_REL_PATHS, parseSandboxAllowNetworkEnv, parseSandboxDenyReadEnv, parseSandboxModeEnv, probeBwrapAvailable,
	resetBwrapProbeCacheForTest, resetStrictSandboxModeWarningForTest, removeExecdWorkerTmpDir, resolveBwrapBin, resolveExecdWorkerTmpDir,
	resolveShellCommand, resolveStrictAllowNetwork, SandboxUnavailableError, sanitizeSandboxChildEnv, trimIncompleteUtf8Head,
	trimIncompleteUtf8Tail, warnStrictSandboxModeDeprecatedOnce,
	type BuildBwrapArgsInput, type BwrapExecSpec, type ResolvedShellCommand,
	type ResolveShellCommandOptions, type SandboxBackgroundWaitOutcome,
	type SandboxLiveOutputSnapshot, type SandboxLiveProcessHandle, type SandboxMode,
	type SanitizeSandboxEnvOptions,
};

export type SandboxBackend = "lightweight" | "bwrap" | "seatbelt";

export interface SandboxPolicy {
	worktreeRoot: string;
	writeScope: readonly string[];
	roBinds?: readonly string[];
	/** Canonical subset of roBinds temporarily approved for project inspection. */
	readOnlyProjects?: readonly string[];
	/** Literal, read-only directories for file tools only. Never mounted for shell commands. */
	fileReadRoots?: readonly string[];
	/**
	 * Optional extra read-write directories outside `worktreeRoot` (e.g. an actor's issue-scoped
	 * persistent deliverables directory `<persistentWorkDir>/deliverables/<Ixxxx>`).
	 * Ignored whenever `writeScope` is empty (read-only mode); refuses symlinks, system roots,
	 * host `$HOME`, and paths blocked by `denyRead` / `denyWrite` / sensitive path policy.
	 */
	rwBinds?: readonly string[];
	denyRead?: readonly string[];
	denyWrite?: readonly string[];
	allowGitConfig?: boolean;
	/**
	 * Optional strict OS sandbox network egress toggle.
	 * Defaults to `false` (fail-closed: Linux `bwrap --unshare-net`, macOS Seatbelt `(deny network*)`).
	 * When omitted, host `LEAF_SANDBOX_ALLOW_NETWORK=1|true` may opt in explicitly; explicit `false`
	 * always blocks network regardless of host env.
	 */
	allowNetwork?: boolean;
	upstreamProxyUrl?: string;
	noProxy?: string;
	allocatePort?: boolean;
}

export interface SandboxExecRequest {
	command: string;
	cwd: string;
	policy: SandboxPolicy;
	env?: NodeJS.ProcessEnv;
	delegateAuthEnv?: Readonly<Record<string, string>>;
	allowDelegateAuthEnv?: boolean;
	allocatePort?: boolean;
	maxOutputBytes?: number;
	stdin?: string | Buffer;
	timeoutMs?: number;
	signal?: AbortSignal;
	onSpawn?: (pid: number) => void | Promise<void>;
	onStdout?: (chunk: Buffer) => void;
	onStderr?: (chunk: Buffer) => void;
}

export interface SandboxExecResult {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	aborted: boolean;
	durationMs: number;
	sandboxed: boolean;
	mode: SandboxMode;
	backend: SandboxBackend;
	allocatedPort?: number;
}

export interface SandboxDriver {
	readonly mode: SandboxMode;
	readonly backend?: SandboxBackend;
	exec(req: SandboxExecRequest): Promise<SandboxExecResult>;
	spawnBackgroundable?(req: SandboxExecRequest): Promise<SandboxBackgroundWaitOutcome>;
}

export interface CreateSandboxDriverOptions {
	env?: NodeJS.ProcessEnv;
	mode?: SandboxMode;
	shell?: string;
	/** Optional explicit `bwrap` binary path (Linux strict sandbox; also respects `LEAF_BWRAP_BIN`). */
	bwrapBin?: string;
	/** Optional explicit `sandbox-exec` binary path (macOS strict sandbox). */
	seatbeltBin?: string;
	/** Optional platform override (defaults to `process.platform`; for cross-platform fail-closed tests). */
	platform?: NodeJS.Platform;
	onDeprecationWarn?: (message: string) => void;
}

async function runSpawnedProcess(
	hostEnv: NodeJS.ProcessEnv,
	bin: string,
	args: readonly string[],
	opts: ReturnType<typeof buildSpawnOptions>,
): Promise<SandboxExecResult> {
	const dir = resolveInlineForegroundGroupsDir(hostEnv);
	const outcome = await spawnBackgroundableProcess(bin, args, {
		...opts,
		...(dir ? { registerForeground: (pid: number) => registerForegroundGroup(dir, pid) } : {}),
	});
	if (outcome.kind === "exited") {
		return outcome.result;
	}
	outcome.handle.kill();
	return { ...(await outcome.handle.exitPromise), timedOut: true };
}

function buildSpawnOptions(
	req: SandboxExecRequest,
	safeCwd: string,
	env: NodeJS.ProcessEnv,
	meta: {
		sandboxed: boolean;
		mode: SandboxMode;
		backend: SandboxBackend;
		allocatedPort?: number;
		windowsVerbatimArguments?: boolean;
		onCloseCleanup?: () => void;
		wrapSpawnError?: (err: Error) => Error;
	},
) {
	return {
		cwd: safeCwd,
		env: isolateWorkerInstanceEnv(env),
		stdin: req.stdin,
		timeoutMs: req.timeoutMs,
		maxOutputBytes: req.maxOutputBytes,
		signal: req.signal,
		onSpawn: req.onSpawn,
		onStdout: req.onStdout,
		onStderr: req.onStderr,
		...meta,
	};
}

export class LightweightSandboxDriver implements SandboxDriver {
	readonly mode: "lightweight" | "local";
	readonly backend = "lightweight" as const;
	readonly env: NodeJS.ProcessEnv;
	readonly shell: string;
	readonly platform: NodeJS.Platform;
	private readonly explicitShell?: string;

	constructor(options: CreateSandboxDriverOptions = {}) {
		this.env = options.env ?? process.env;
		this.platform = options.platform ?? process.platform;
		this.explicitShell = options.shell;
		const requestedMode = options.mode ?? parseSandboxModeEnv(this.env, options.onDeprecationWarn);
		if (requestedMode === "strict") {
			throw new SandboxUnavailableError(
				'LightweightSandboxDriver cannot satisfy mode="strict" (zero silent downgrade); use createSandboxDriver({ mode: "strict" }) or StrictSandboxDriver',
			);
		}
		this.mode = requestedMode;
		this.shell = resolveShellCommand("", {
			shell: this.explicitShell,
			platform: this.platform,
			env: this.env,
		}).bin;
	}

	private async prepareLaunch(req: SandboxExecRequest) {
		const { safeCwd, childEnv, allocatedPort, releasePort, externalProject } = await prepareSandboxExecContext(this.env, req, { strict: false });
		if (externalProject) {
			// Lightweight mode has no OS write barrier. Never run a shell in a
			// project on the strength of a read grant. Accept only Git status.
			const [git, verb, ...flags] = req.command.trim().split(/\s+/);
			const allowed = ["--short", "-s", "--branch", "-b", "-sb", "--porcelain", "--porcelain=v1", "--porcelain=v2"];
			if (git !== "git" || verb !== "status" || flags.some(flag => !allowed.includes(flag))) {
				throw new Error("Read-only project cwd supports only git status. Use read for project files.");
			}
			const gitDir = path.join(safeCwd, ".git");
			if (!fs.lstatSync(gitDir).isDirectory()) throw new Error("Expected a local .git directory");
			const extraConfigArgs = await assertNeutralizedGitDriverArgs(safeCwd, { timeoutMs: 2000 });
			if (validateExistingWritableMountDirSync(safeCwd) !== safeCwd || !fs.lstatSync(gitDir).isDirectory()) {
				throw new Error("Project changed during Git inspection");
			}
			return {
				bin: "git",
				args: buildGitArgs(safeCwd, ["status", "--ignore-submodules=all", ...flags], { noOptionalLocks: true, extraConfigArgs }),
				spawnOpts: buildSpawnOptions(req, safeCwd, buildCleanGitEnv(childEnv, {
					noOptionalLocks: true, overrides: { GIT_DIR: gitDir },
				}), { sandboxed: false, mode: this.mode, backend: "lightweight", allocatedPort }),
			};
		}
		try {
			const shellSpec = resolveShellCommand(req.command, {
				shell: this.explicitShell,
				platform: this.platform,
				env: childEnv,
			});
			return {
				bin: shellSpec.bin,
				args: shellSpec.args,
				spawnOpts: buildSpawnOptions(req, safeCwd, childEnv, {
					sandboxed: false,
					mode: this.mode,
					backend: "lightweight",
					allocatedPort,
					onCloseCleanup: releasePort,
					windowsVerbatimArguments: shellSpec.windowsVerbatimArguments,
				}),
			};
		} catch (err) {
			releasePort?.();
			throw err;
		}
	}

	async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
		const { bin, args, spawnOpts } = await this.prepareLaunch(req);
		return runSpawnedProcess(this.env, bin, args, spawnOpts);
	}

	async spawnBackgroundable(req: SandboxExecRequest): Promise<SandboxBackgroundWaitOutcome> {
		const { bin, args, spawnOpts } = await this.prepareLaunch(req);
		return spawnBackgroundableProcess(bin, args, spawnOpts);
	}
}

export interface PreparedStrictLaunch {
	readonly bin: string;
	readonly args: readonly string[];
	readonly env: NodeJS.ProcessEnv;
	readonly backend: "bwrap" | "seatbelt";
	readonly cleanup?: () => void;
}

/**
 * Prepares a strict OS-sandboxed command launch (`bwrap` on Linux, `seatbelt` on macOS).
 * Strictly fail-closed: throws `SandboxUnavailableError` whenever the native OS sandbox is
 * unavailable, misconfigured, or unsupported on the current platform.
 */
export function prepareStrictSandboxLaunch(input: {
	command: string;
	args: readonly string[];
	cwd: string;
	policy: SandboxPolicy;
	env: NodeJS.ProcessEnv;
	hostEnv?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	bwrapBin?: string;
	seatbeltBin?: string;
	seatbeltTempDir?: string;
	allowNetwork?: boolean;
	extraWritablePaths?: readonly string[];
	extraReadOnlyPaths?: readonly string[];
	providerSocket?: string;
}): PreparedStrictLaunch {
	const platform = input.platform ?? process.platform;
	const allowNetwork = resolveStrictAllowNetwork({
		allowNetwork: input.allowNetwork,
		policyAllowNetwork: input.policy.allowNetwork,
		hostEnv: input.hostEnv,
	});
	if (platform === "linux") {
		const resolvedBin = resolveBwrapBin(input.bwrapBin, input.hostEnv ?? input.env);
		probeBwrapAvailable(resolvedBin, platform, { allowNetwork });
		const spec = buildBwrapArgs({
			bwrapBin: resolvedBin,
			command: input.command,
			args: input.args,
			cwd: input.cwd,
			policy: input.policy,
			env: input.env,
			hostEnv: input.hostEnv,
			allowNetwork,
			extraWritablePaths: input.extraWritablePaths,
			extraReadOnlyPaths: input.extraReadOnlyPaths,
			providerSocket: input.providerSocket,
		});
		return { bin: spec.bin, args: spec.args, env: spec.env, backend: "bwrap" };
	}

	if (platform === "darwin") {
		const sbBin = input.seatbeltBin?.trim() || SEATBELT_SANDBOX_EXEC_BIN;
		try {
			fs.accessSync(sbBin, fs.constants.X_OK);
		} catch (err) {
			throw new SandboxUnavailableError(
				`Strict macOS Seatbelt sandbox unavailable: "${sbBin}" is missing or not executable`,
				{ cause: err },
			);
		}
		let ownedSbTempDir: string | null = null;
		let ownedProfileDir: string | null = null;
		const cleanupAllocatedDirs = (): void => {
			if (ownedProfileDir) {
				try {
					fs.rmSync(ownedProfileDir, { recursive: true, force: true });
				} catch {
					// Best-effort cleanup
				}
			}
			if (ownedSbTempDir) {
				try {
					fs.rmSync(ownedSbTempDir, { recursive: true, force: true });
				} catch {
					// Best-effort cleanup
				}
			}
		};
		try {
			const uid = typeof process.getuid === "function" ? process.getuid() : 0;
			const resolveSeatbeltHostTmpBase = (): string => {
				for (const candidate of ["/private/tmp", "/tmp"]) {
					try {
						if (fs.statSync(candidate).isDirectory()) return candidate;
					} catch {
						// Try next candidate
					}
				}
				return os.tmpdir();
			};
			const hostTmpBase = resolveSeatbeltHostTmpBase();

			let sbTempDir: string;
			if (input.seatbeltTempDir?.trim()) {
				sbTempDir = path.resolve(input.seatbeltTempDir.trim());
				fs.mkdirSync(sbTempDir, { recursive: true, mode: 0o700 });
			} else {
				// Allocate a per-launch isolated 0700 temp dir per worker instead of sharing
				// a single world/sibling-writable DEFAULT_SEATBELT_TEMP_DIR across concurrent workers.
				const perUidRoot =
					hostTmpBase === "/private/tmp"
						? path.posix.join(DEFAULT_SEATBELT_TEMP_DIR, `u-${uid}`)
						: path.join(hostTmpBase, `leaf-sandbox-u-${uid}`);
				fs.mkdirSync(perUidRoot, { recursive: true, mode: 0o700 });
				const rootLstat = fs.lstatSync(perUidRoot);
				if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
					throw new SandboxUnavailableError(
						`Strict macOS Seatbelt sandbox refused symlinked temp root: ${perUidRoot}`,
					);
				}
				ownedSbTempDir = fs.mkdtempSync(path.join(perUidRoot, "run-"));
				fs.chmodSync(ownedSbTempDir, 0o700);
				sbTempDir = ownedSbTempDir;
			}
			const realSbTempDir = fs.realpathSync(sbTempDir);

			// Write .sb policy files in an atomic per-launch 0700 host-only directory
			// COMPLETELY OUTSIDE sbTempDir and DEFAULT_SEATBELT_TEMP_DIR so no sandboxed worker
			// (nor any sibling worker) can observe or tamper with .sb files via TOCTOU.
			ownedProfileDir = fs.mkdtempSync(path.join(hostTmpBase, `${SEATBELT_PROFILE_DIR_PREFIX}${uid}-`));
			fs.chmodSync(ownedProfileDir, 0o700);
			const realProfileDir = fs.realpathSync(ownedProfileDir);
			const normSbTemp = normalizeDarwinAliasPath(realSbTempDir);
			const normProfileDir = normalizeDarwinAliasPath(realProfileDir);
			if (
				isPosixSubpath(normSbTemp, normProfileDir) ||
				isPosixSubpath(normProfileDir, normSbTemp) ||
				isPosixSubpath(DEFAULT_SEATBELT_TEMP_DIR, normProfileDir)
			) {
				throw new SandboxUnavailableError(
					`Strict macOS Seatbelt sandbox refused overlapping profileDir (${realProfileDir}) and tempDir (${realSbTempDir})`,
				);
			}

			const rawHomeDir = path.resolve(os.homedir());
			const homeDir = safeRealpath(rawHomeDir) ?? rawHomeDir;
			const realWorktree = fs.realpathSync(path.resolve(input.policy.worktreeRoot));
			if (hasWritableScope(input.policy.writeScope)) {
				try {
					if (fs.lstatSync(path.join(realWorktree, ".git")).isSymbolicLink()) {
						throw new SandboxUnavailableError(`Strict macOS Seatbelt sandbox refuses symlinked .git in writable worktree: ${realWorktree}`);
					}
				} catch (err) {
					if (err instanceof SandboxUnavailableError) throw err;
				}
			}
			const hostEnv = input.hostEnv ?? input.env;
			const envDenyRead = parseSandboxDenyReadEnv(hostEnv);
			const expandDarwinPath = (raw: string): string =>
				raw === "~" ? homeDir : raw.startsWith("~/") ? path.join(homeDir, raw.slice(2)) : raw;
			const { isExplicitlyDeniedRead } = createExplicitDenyReadMatcher(
				[...envDenyRead, ...(input.policy.denyRead ?? [])],
				realWorktree,
				homeDir,
			);
			const { isExplicitlyDeniedRead: isBlockedByDefaultDenyRead } = createExplicitDenyReadMatcher(
				[...DEFAULT_DENY_READ, ...HOST_HOME_CLI_CREDENTIAL_PATHS],
				realWorktree,
				homeDir,
			);
			// Global shared traces are directly readable only by root. Worker sandboxes
			// must use the capability proxy, matching the Linux bwrap F-02 guard.
			const actorKindEnv = input.env.LEAF_ACTOR_KIND?.trim().toLowerCase();
			const actorIdEnv = input.env.LEAF_ACTOR_ID?.trim().toLowerCase();
			const allowDirectTracesDirMount = actorKindEnv
				? actorKindEnv === "root"
				: Boolean(input.env.LEAF_ROOT_TOKEN?.trim()) ||
					(actorIdEnv === "root" && !input.env.LEAF_CTX_PROXY_SOCK?.trim());
			const effectivePreBindChildEnv: NodeJS.ProcessEnv = allowDirectTracesDirMount
				? input.env
				: { ...input.env, LEAF_TRACES_DIR: undefined };
			const {
				stateDbEnv,
				stateDbDenied,
				tracesDirEnv,
				tracesDirDenied,
				grantedStateDbReal,
				grantedTracesDirReal,
				isBlocked: isBlockedByPreBindHostMasks,
			} = createPreBindHostRuntimeMaskGuard({
				hostEnv,
				childEnv: effectivePreBindChildEnv,
				hostHomeDir: homeDir,
				realWorktreeRoot: realWorktree,
				protectAncestorsOf: [realWorktree, realSbTempDir],
				isExplicitlyDeniedRead,
				skipDevShmHomes: false,
			});
			for (const dir of input.policy.readOnlyProjects ?? []) {
				if (validateExistingWritableMountDirSync(dir) !== dir) throw new SandboxUnavailableError("Invalid read-only project");
			}
			const extraReads = [...(input.policy.roBinds ?? []), ...(input.extraReadOnlyPaths ?? [])];
			const extraReadLiterals: string[] = [];
			const extraSocketPaths: string[] = [];
			const addDarwinReadable = (rawPath: string | undefined): void => {
				const trimmed = rawPath?.trim();
				if (!trimmed || trimmed.includes("\0")) return;
				const abs = path.resolve(expandDarwinPath(trimmed));
				if (isExplicitlyDeniedRead(abs)) return;
				try {
					const real = fs.realpathSync(abs);
					if (isExplicitlyDeniedRead(real)) return;
					fs.statSync(real);
					extraReads.push(real);
				} catch {
					// Missing optional path
				}
			};
			const addDarwinProxySocket = (rawPath: string | undefined): boolean => {
				const trimmed = rawPath?.trim();
				if (!trimmed || trimmed.includes("\0")) return false;
				const abs = path.resolve(expandDarwinPath(trimmed));
				const real = safeRealpath(abs);
				if (
					isExplicitlyDeniedRead(abs) ||
					(real && isExplicitlyDeniedRead(real)) ||
					isBlockedByDefaultDenyRead(abs) ||
					(real && isBlockedByDefaultDenyRead(real)) ||
					isBlockedByPreBindHostMasks(abs, { allowChildOfDelegateHomeRoots: false }) ||
					(real && isBlockedByPreBindHostMasks(real, { allowChildOfDelegateHomeRoots: false }))
				) {
					return true;
				}
				if (real) {
					try {
						const st = fs.statSync(real);
						if (st.isSocket()) {
							// macOS Seatbelt requires both file-read* and file-write* literals on a Unix socket for connect(2).
							extraSocketPaths.push(real);
							if (abs !== real) extraSocketPaths.push(abs);
						} else {
							// Never grant file-write* to non-socket targets.
							extraReadLiterals.push(real);
						}
					} catch {
						// Missing optional path
					}
				}
				return false;
			};
			if (stateDbEnv && !stateDbDenied) {
				addDarwinReadable(stateDbEnv);
				addDarwinReadable(`${stateDbEnv}-wal`);
				addDarwinReadable(`${stateDbEnv}-shm`);
			}
			if (allowDirectTracesDirMount && tracesDirEnv && !tracesDirDenied) {
				addDarwinReadable(tracesDirEnv);
			}
			const ctxProxyDenied = addDarwinProxySocket(input.env.LEAF_CTX_PROXY_SOCK);
			const bgProxyDenied = addDarwinProxySocket(input.env.LEAF_BG_PROXY_SOCK);
			if (input.providerSocket && addDarwinProxySocket(input.providerSocket)) {
				throw new SandboxUnavailableError("Controlled Pi socket denied by sandbox policy");
			}

			// Also allow any OAR-managed `<hostTmpDir>/oar-*` temp files already present in argv/env
			// as strictly read-only literals (non-writable).
			const hostTmpForOar = hostEnv.TMPDIR?.trim() || os.tmpdir();
			const preExistingOarTempFiles = extractOarTempFilePaths(input.args, input.env, hostTmpForOar, true);
			const oarRpcDirectories = extractOarRpcDirectoryPaths(input.env, hostTmpForOar, true);
			const oarRoDenyWrites: string[] = [];
			for (const oarFile of preExistingOarTempFiles) {
				if (
					isExplicitlyDeniedRead(oarFile) ||
					isBlockedByDefaultDenyRead(oarFile) ||
					isBlockedByPreBindHostMasks(oarFile, { allowChildOfDelegateHomeRoots: false })
				) {
					continue;
				}
				extraReadLiterals.push(oarFile);
				oarRoDenyWrites.push(oarFile);
			}

			const roDenyWritePaths: string[] = [];
			const explicitDenyWriteSet = new Set<string>();
			const explicitDenyWriteGlobs: RegExp[] = [];
			for (const rawRo of [...(input.policy.roBinds ?? []), ...(input.extraReadOnlyPaths ?? [])]) {
				const trimmed = rawRo?.trim();
				if (!trimmed || trimmed.includes("\0") || hasPathTraversalSegment(trimmed)) continue;
				const expanded = expandDarwinPath(trimmed);
				const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(realWorktree, expanded);
				if (!roDenyWritePaths.includes(abs)) roDenyWritePaths.push(abs);
				explicitDenyWriteSet.add(abs);
				try {
					const real = fs.realpathSync(abs);
					if (!roDenyWritePaths.includes(real)) roDenyWritePaths.push(real);
					explicitDenyWriteSet.add(real);
				} catch {
					// Keep abs
				}
			}
			for (const rawDw of [
				".git",
				".git/hooks",
				...(input.policy.allowGitConfig ? [] : [".git/config", ".git/config.worktree"]),
				...DEFAULT_DENY_WRITE,
				...(input.policy.denyWrite ?? []),
			]) {
				const trimmed = rawDw?.trim();
				if (!trimmed || trimmed.includes("\0")) continue;
				const expanded = expandDarwinPath(trimmed);
				if (!containsGlobChars(expanded)) {
					const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(realWorktree, expanded);
					explicitDenyWriteSet.add(abs);
					try {
						explicitDenyWriteSet.add(fs.realpathSync(abs));
					} catch {
						// Ignore missing path
					}
				} else {
					explicitDenyWriteGlobs.push(globPatternToRegex(expanded.replace(/\\/g, "/"), { caseInsensitive: true }));
				}
			}
			const isBlockedByDenyWriteOrRoBind = (realTarget: string): boolean => {
				for (const denied of explicitDenyWriteSet) {
					if (isPosixSubpath(denied, realTarget)) return true;
				}
				if (explicitDenyWriteGlobs.length > 0) {
					const normReal = realTarget.replace(/\\/g, "/");
					const base = path.basename(realTarget);
					for (const re of explicitDenyWriteGlobs) {
						if (re.test(normReal) || re.test(base)) return true;
					}
				}
				return false;
			};

			const normWorktreeLower = normalizeDarwinAliasPath(realWorktree).toLowerCase();
			const extraWritables: string[] = [];
			for (const rpcDir of oarRpcDirectories) {
				if (!isExplicitlyDeniedRead(rpcDir) && !isBlockedByDefaultDenyRead(rpcDir) && !isBlockedByPreBindHostMasks(rpcDir, { allowChildOfDelegateHomeRoots: false }) && !isBlockedByDenyWriteOrRoBind(rpcDir)) {
					extraWritables.push(rpcDir);
				}
			}
			for (const rawExtraRw of input.extraWritablePaths ?? []) {
				const trimmed = rawExtraRw?.trim();
				if (!trimmed || trimmed.includes("\0") || hasPathTraversalSegment(trimmed)) continue;
				const expanded = expandDarwinPath(trimmed);
				const real = validateExistingExtraWritableDirSync(expanded, { hostHomeDir: homeDir });
				const normRealLower = real ? normalizeDarwinAliasPath(real).toLowerCase() : "";
				if (
					!real ||
					isPosixSubpath(normRealLower, normWorktreeLower) ||
					isPosixSubpath(normWorktreeLower, normRealLower) ||
					isExplicitlyDeniedRead(expanded) ||
					isExplicitlyDeniedRead(real) ||
					isBlockedByDefaultDenyRead(real) ||
					isBlockedByPreBindHostMasks(real, { allowChildOfDelegateHomeRoots: true }) ||
					isBlockedByDenyWriteOrRoBind(real)
				) {
					continue;
				}
				if (!extraWritables.includes(real)) extraWritables.push(real);
			}
			const policyRwBinds: string[] = [];
			if (hasWritableScope(input.policy.writeScope) && input.policy.rwBinds?.length) {
				for (const rawRw of input.policy.rwBinds) {
					const trimmed = rawRw?.trim();
					if (!trimmed || trimmed.includes("\0") || hasPathTraversalSegment(trimmed)) continue;
					const expanded = expandDarwinPath(trimmed);
					const real = validateExistingWritableMountDirSync(expanded, { hostHomeDir: homeDir });
					const normRealLower = real ? normalizeDarwinAliasPath(real).toLowerCase() : "";
					if (
						!real ||
						isPosixSubpath(normRealLower, normWorktreeLower) ||
						isExplicitlyDeniedRead(expanded) ||
						isExplicitlyDeniedRead(real) ||
						isBlockedByDefaultDenyRead(real) ||
						isBlockedByPreBindHostMasks(real, { allowChildOfDelegateHomeRoots: false }) ||
						isBlockedByDenyWriteOrRoBind(real)
					) {
						continue;
					}
					if (!policyRwBinds.includes(real)) policyRwBinds.push(real);
				}
			}

			const hostRuntimeMasks = collectHostRuntimeDenyReadMasks({
				hostEnv,
				childEnv: effectivePreBindChildEnv,
				hostHomeDir: homeDir,
				realWorktreeRoot: realWorktree,
				protectAncestorsOf: [realWorktree, realSbTempDir, ...extraWritables, ...policyRwBinds],
				grantedStateDbReal,
				grantedTracesDirReal,
				skipDevShmHomes: false,
			});
			const seatbeltPolicy = {
				allowedWorktreeRoots: [realWorktree],
				allowNetwork,
				denyReadPaths: [
					...HOST_HOME_CLI_CREDENTIAL_PATHS,
					...hostRuntimeMasks,
					...envDenyRead,
					...(input.policy.denyRead ?? []),
					realProfileDir,
				],
			};
			const extraDenyWrites = [
				"**/.git",
				".git/hooks",
				".git/hooks/**",
				".git/info",
				".git/objects/info",
				".git/leaf-pinned-head",
				".git/gitdir",
				".git/commondir",
				...(input.policy.allowGitConfig ? [] : [".git/config", ".git/config.worktree", "**/.git/config*"]),
				...(input.policy.denyWrite ?? []),
				...roDenyWritePaths,
				...oarRoDenyWrites,
				realProfileDir,
			];
			const resolvedDarwinCommand =
				!path.posix.isAbsolute(input.command) &&
				!input.command.includes("/") &&
				!input.command.includes("\\")
					? (lookPath(input.command, { platform, env: input.env }) ?? input.command)
					: input.command;
			const profileText = generateSeatbeltProfile({
				homeDir,
				worktreePath: realWorktree,
				policy: seatbeltPolicy,
				allowNetwork,
				tempDir: realSbTempDir,
				writeScope: input.policy.writeScope,
				extraReadPaths: extraReads,
				extraReadLiterals,
				extraSocketPaths,
				extraWritablePaths: extraWritables,
				rwBindPaths: policyRwBinds,
				extraDenyWritePaths: extraDenyWrites,
				env: input.env,
				hostEnv,
				targetBin: resolvedDarwinCommand,
				explicitDenyReadPaths: [...envDenyRead, ...(input.policy.denyRead ?? [])],
			});
			const profilePath = path.posix.join(realProfileDir, "profile.sb");
			const writtenPath = writeSeatbeltProfileFile(profilePath, profileText);
			const execSpec = buildSeatbeltExecArgs({
				profilePath: writtenPath,
				command: resolvedDarwinCommand,
				args: input.args,
				requireDarwin: true,
				platform,
			});
			const darwinEnv: NodeJS.ProcessEnv = {
				...input.env,
				TMPDIR: realSbTempDir,
				TEMP: realSbTempDir,
				TMP: realSbTempDir,
			};
			if (stateDbDenied) {
				delete darwinEnv.LEAF_STATE_DB;
			}
			if (tracesDirDenied || !allowDirectTracesDirMount) {
				delete darwinEnv.LEAF_TRACES_DIR;
			}
			if (ctxProxyDenied) {
				delete darwinEnv.LEAF_CTX_PROXY_SOCK;
			}
			if (bgProxyDenied) {
				delete darwinEnv.LEAF_BG_PROXY_SOCK;
			}
			return {
				bin: sbBin,
				args: execSpec.args,
				env: darwinEnv,
				backend: "seatbelt",
				cleanup: cleanupAllocatedDirs,
			};
		} catch (err) {
			cleanupAllocatedDirs();
			if (err instanceof SandboxUnavailableError) throw err;
			throw new SandboxUnavailableError(
				`Strict macOS Seatbelt sandbox setup failed: ${err instanceof Error ? err.message : String(err)}`,
				{ cause: err },
			);
		}
	}

	throw new SandboxUnavailableError(
		`Strict OS sandbox is unavailable on platform "${platform}" (supported: linux/bwrap, darwin/seatbelt)`,
	);
}

export class StrictSandboxDriver implements SandboxDriver {
	readonly mode = "strict" as const;
	readonly backend: "bwrap" | "seatbelt";
	readonly env: NodeJS.ProcessEnv;
	readonly shell: string;
	readonly bwrapBin?: string;
	readonly seatbeltBin?: string;
	readonly platform: NodeJS.Platform;
	private readonly explicitShell?: string;

	constructor(options: CreateSandboxDriverOptions = {}) {
		this.env = options.env ?? process.env;
		this.bwrapBin = options.bwrapBin;
		this.seatbeltBin = options.seatbeltBin;
		this.platform = options.platform ?? process.platform;
		this.explicitShell = options.shell;
		this.shell = resolveShellCommand("", {
			shell: this.explicitShell,
			platform: this.platform,
			env: this.env,
		}).bin;
		this.backend = this.platform === "darwin" ? "seatbelt" : "bwrap";
	}

	private prepareStrict(req: SandboxExecRequest, safeCwd: string, childEnv: NodeJS.ProcessEnv): PreparedStrictLaunch {
		const shellSpec = resolveShellCommand(req.command, {
			shell: this.explicitShell,
			platform: this.platform,
			env: childEnv,
		});
		return prepareStrictSandboxLaunch({
			command: shellSpec.bin,
			args: shellSpec.args,
			cwd: safeCwd,
			policy: req.policy,
			env: childEnv,
			hostEnv: this.env,
			platform: this.platform,
			bwrapBin: this.bwrapBin,
			seatbeltBin: this.seatbeltBin,
		});
	}

	private async prepareStrictLaunch(req: SandboxExecRequest, deferCleanup: boolean) {
		const { safeCwd, childEnv, allocatedPort, releasePort } = await prepareSandboxExecContext(this.env, req, { strict: true });
		let launch: PreparedStrictLaunch;
		try {
			launch = this.prepareStrict(req, safeCwd, childEnv);
		} catch (err) {
			releasePort?.();
			throw err;
		}
		return {
			launch,
			spawnOpts: buildSpawnOptions(req, safeCwd, launch.env, {
				sandboxed: true,
				mode: "strict",
				backend: launch.backend,
				allocatedPort,
				onCloseCleanup: () => {
					releasePort?.();
					if (deferCleanup) launch.cleanup?.();
				},
				wrapSpawnError: (err) =>
					new SandboxUnavailableError(
						`Strict OS sandbox (${launch.backend}) failed to spawn "${launch.bin}": ${err.message}`,
						{ cause: err },
					),
			}),
		};
	}

	async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
		const { launch, spawnOpts } = await this.prepareStrictLaunch(req, false);
		try {
			return await runSpawnedProcess(this.env, launch.bin, launch.args, spawnOpts);
		} finally {
			launch.cleanup?.();
		}
	}

	async spawnBackgroundable(req: SandboxExecRequest): Promise<SandboxBackgroundWaitOutcome> {
		const { launch, spawnOpts } = await this.prepareStrictLaunch(req, true);
		return spawnBackgroundableProcess(launch.bin, launch.args, spawnOpts);
	}
}

export function createSandboxDriver(options: CreateSandboxDriverOptions = {}): SandboxDriver {
	const env = options.env ?? process.env;
	const mode = options.mode ?? parseSandboxModeEnv(env, options.onDeprecationWarn);
	if (mode === "strict") {
		return new StrictSandboxDriver(options);
	}
	return new LightweightSandboxDriver({ ...options, mode });
}
