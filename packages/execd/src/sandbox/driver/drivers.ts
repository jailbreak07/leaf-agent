// Lightweight and strict SandboxDriver implementations and factory for @leaf/execd.

import fs from "node:fs";
import path from "node:path";
import {
	isolateWorkerInstanceEnv,
	resolveInlineForegroundGroupsDir,
	resolveShellCommand,
	validateExistingWritableMountDirSync,
} from "../../../../platform/src/index.ts";
import { registerForegroundGroup } from "../../tools/foreground-groups.ts";
import { assertNeutralizedGitDriverArgs, buildCleanGitEnv, buildGitArgs } from "../../worktree/git-env.ts";
import {
	prepareSandboxExecContext,
	spawnBackgroundableProcess,
	type SandboxBackgroundWaitOutcome,
} from "../background-process.ts";
import { SandboxUnavailableError } from "../bwrap.ts";
import { parseSandboxModeEnv, type SandboxMode } from "../env-sanitize.ts";
import { prepareStrictSandboxLaunch } from "./strict-launch.ts";
import type {
	CreateSandboxDriverOptions,
	PreparedStrictLaunch,
	SandboxBackend,
	SandboxDriver,
	SandboxExecRequest,
	SandboxExecResult,
} from "./types.ts";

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
