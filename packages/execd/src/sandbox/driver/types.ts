// Core public types and interfaces for @leaf/execd sandbox drivers and strict OS launches.

import type { SandboxBackgroundWaitOutcome } from "../background-process.ts";
import type { SandboxMode } from "../env-sanitize.ts";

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
	 * persistent deliverables directory `<persistentWorkDir>/deliverables/<issueId>`).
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

export interface PreparedStrictLaunch {
	readonly bin: string;
	readonly args: readonly string[];
	readonly env: NodeJS.ProcessEnv;
	readonly backend: "bwrap" | "seatbelt";
	readonly cleanup?: () => void;
}

export interface PrepareStrictSandboxLaunchInput {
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
	/** Identifies the execd-managed HOME among extraWritablePaths. Never a grant by itself. */
	seededHomeDir?: string;
	extraWritablePaths?: readonly string[];
	extraReadOnlyPaths?: readonly string[];
	providerSocket?: string;
}
