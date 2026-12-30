// Bounded output ring buffer + background-promotable child process spawning helper
// for LightweightSandboxDriver and StrictSandboxDriver (`bwrap` / `seatbelt`).

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import {
	applyHeadlessPagerEnvInPlace, isSubpath, LEAF_ENVELOPE_ID_ENV, reapExitedProcessGroup, reapProcessTree, validateExistingWritableMountDirSync,
} from "../../../platform/src/index.ts";
import { assertWithinWorktreeRoot } from "../worktree/driver.ts";
import { assertWorkDirWithinWriteScope, hasWritableScope } from "../worktree/scope.ts";
import type { SandboxBackend, SandboxExecRequest, SandboxExecResult, SandboxMode } from "./driver.ts";
import { prepareWorktreePorts } from "./port-lease.ts";
import { buildProxyEnv, ensureAccessibleChildTmpEnv, sanitizeSandboxChildEnv } from "./env-sanitize.ts";



import {
	DEFAULT_MAX_OUTPUT_BYTES,
	DEFAULT_BG_MAX_STREAM_BYTES,
	KILL_GRACE_MS,
	MAX_SAFE_TIMEOUT_MS,
	ProcessOutput,
	clampSafeGraceMs,
	parseBoundedTimeoutMs,
	type OutputTail,
	type SandboxLiveOutputSnapshot,
	type SandboxLiveProcessHandle,
	type SandboxBackgroundWaitOutcome,
} from "./background-process/output.ts";

export {
	DEFAULT_BG_MAX_STREAM_BYTES, MAX_SAFE_TIMEOUT_MS, parseBoundedTimeoutMs,
	BoundedOutputBuffer, ProcessOutput, trimIncompleteUtf8Head, trimIncompleteUtf8Tail,
} from "./background-process/output.ts";

export type { OutputTail, SandboxLiveOutputSnapshot, SandboxLiveProcessHandle, SandboxBackgroundWaitOutcome } from "./background-process/output.ts";


export async function prepareSandboxExecContext(
	baseEnv: NodeJS.ProcessEnv,
	req: SandboxExecRequest,
	opts?: { strict?: boolean },
): Promise<{ safeCwd: string; childEnv: NodeJS.ProcessEnv; allocatedPort?: number; releasePort?: () => void; externalProject?: boolean }> {
	// A read-only bind alone (uploads, skills, etc.) never authorizes a cwd.
	const externalProject = req.policy.readOnlyProjects?.includes(req.cwd) && req.policy.roBinds?.includes(req.cwd)
		&& !isSubpath(req.policy.worktreeRoot, req.cwd, { caseInsensitive: false });
	if (externalProject && validateExistingWritableMountDirSync(req.cwd) !== req.cwd) {
		throw new Error("Refusing redirected or invalid project cwd");
	}
	const safeCwd = externalProject ? req.cwd : !hasWritableScope(req.policy.writeScope)
		? assertWithinWorktreeRoot(req.policy.worktreeRoot, req.cwd)
		: assertWorkDirWithinWriteScope(req.policy.worktreeRoot, req.cwd, req.policy.writeScope);
	const proxyEnv = buildProxyEnv(req.policy.upstreamProxyUrl, req.policy.noProxy);
	const ports = externalProject ? undefined : await prepareWorktreePorts(
		req.policy.worktreeRoot, baseEnv, req.env?.PORT, req.allocatePort ?? req.policy.allocatePort,
	);
	try {
		const childEnv = ensureAccessibleChildTmpEnv(
			sanitizeSandboxChildEnv(
				baseEnv,
				{ ...(req.env ?? {}), ...proxyEnv, ...ports?.env },
				{
					allowDelegateAuthEnv: req.allowDelegateAuthEnv,
					delegateAuthEnv: req.delegateAuthEnv,
					strict: opts?.strict,
				},
			),
			{ actorId: req.env?.LEAF_ACTOR_ID ?? baseEnv.LEAF_ACTOR_ID, baseEnv },
		);
		applyHeadlessPagerEnvInPlace(childEnv);
		return { safeCwd, childEnv, allocatedPort: ports?.basePort, releasePort: ports?.release, externalProject };
	} catch (err) {
		ports?.release();
		throw err;
	}
}

export function spawnBackgroundableProcess(
	bin: string,
	args: readonly string[],
	opts: Pick<
		SandboxExecRequest,
		"cwd" | "stdin" | "timeoutMs" | "maxOutputBytes" | "signal" | "onSpawn" | "onStdout" | "onStderr"
	> & {
		env: NodeJS.ProcessEnv;
		sandboxed: boolean;
		mode: SandboxMode;
		backend: SandboxBackend;
		allocatedPort?: number;
		windowsVerbatimArguments?: boolean;
		wrapSpawnError?: (err: Error) => Error;
		onCloseCleanup?: () => void;
		registerForeground?: (pid: number) => () => void;
	},
): Promise<SandboxBackgroundWaitOutcome> {
	const startedAt = Date.now();
	let validatedTimeoutMs: number | undefined;
	if (opts.timeoutMs !== undefined) {
		try {
			validatedTimeoutMs = parseBoundedTimeoutMs(opts.timeoutMs, "timeoutMs");
		} catch (err) {
			opts.onCloseCleanup?.();
			return Promise.reject(err);
		}
	}
	const fgMaxBytes =
		opts.maxOutputBytes && opts.maxOutputBytes > 0 ? opts.maxOutputBytes : DEFAULT_MAX_OUTPUT_BYTES;
	const meta = {
		sandboxed: opts.sandboxed,
		mode: opts.mode,
		backend: opts.backend,
		...(opts.allocatedPort !== undefined ? { allocatedPort: opts.allocatedPort } : {}),
	};
	if (opts.signal?.aborted) {
		opts.onCloseCleanup?.();
		return Promise.resolve({
			kind: "exited",
			result: {
				exitCode: null,
				signal: "SIGTERM",
				stdout: "",
				stderr: "",
				timedOut: false,
				aborted: true,
				durationMs: 0,
				...meta,
			},
		});
	}

	const detached = process.platform !== "win32";
	const envelopeId = `leaf-env-${crypto.randomUUID()}`;
	const childEnv: NodeJS.ProcessEnv = { ...opts.env, [LEAF_ENVELOPE_ID_ENV]: envelopeId };
	return new Promise<SandboxBackgroundWaitOutcome>((resolveWait, rejectWait) => {
		let unregister: (() => void) | undefined;
		let closeCleanupRan = false;
		const runCloseCleanupOnce = () => {
			if (closeCleanupRan) return;
			closeCleanupRan = true;
			unregister?.();
			opts.onCloseCleanup?.();
		};
		let child;
		try {
			// Gate exec on fd 3 so a crash before registration only leaves a shell
			// reading EOF. exec preserves the verified PID, PGID and start time.
			const gated = Boolean(opts.registerForeground);
			const argv = gated
				? ["-c", 'read -r ready <&3 || exit 125; exec 3<&-; exec "$@"', "leaf", bin, ...args]
				: [...args];
			child = spawn(gated ? "/bin/sh" : bin, argv, {
				cwd: opts.cwd,
				env: childEnv,
				detached,
				stdio: [opts.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe", ...(gated ? ["pipe" as const] : [])],
				windowsHide: true,
				...(opts.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
			});
		} catch (err) {
			runCloseCleanupOnce();
			const wrapped = opts.wrapSpawnError ? opts.wrapSpawnError(err as Error) : (err as Error);
			rejectWait(wrapped);
			return;
		}
		const pid = child.pid;
		const stdout = new ProcessOutput(fgMaxBytes);
		const stderr = new ProcessOutput(fgMaxBytes);
		let promoted = false;
		let aborted = false;
		let orphanSwept = false;
		let closed = false;
		let waitSettled = false;
		let waitTimer: NodeJS.Timeout | undefined;
		let postExitPipeTimer: NodeJS.Timeout | undefined;
		let cancelReap: (() => void) | null = null;
		let sigkillDeadlineMs: number | null = null;

		const terminate = (graceMs = KILL_GRACE_MS) => {
			if (closed || orphanSwept) return;
			const effectiveGraceMs = clampSafeGraceMs(graceMs);
			const requestedDeadline = Date.now() + effectiveGraceMs;
			if (sigkillDeadlineMs !== null) {
				// Escalation already started: pin the initial SIGKILL deadline so repeated kill() calls
				// never push SIGKILL further out; only allow tightening to an earlier deadline.
				if (requestedDeadline >= sigkillDeadlineMs) return;
				sigkillDeadlineMs = requestedDeadline;
				if (cancelReap) cancelReap();
				cancelReap = reapProcessTree(pid, { graceMs: effectiveGraceMs, detached, envelopeId });
				return;
			}
			sigkillDeadlineMs = requestedDeadline;
			cancelReap = reapProcessTree(pid, { graceMs: effectiveGraceMs, detached, envelopeId });
		};

		const sweepOrphansOnce = () => {
			if (!orphanSwept && pid) {
				orphanSwept = true;
				// buildBwrapArgs always sets --unshare-pid and --die-with-parent.
				if (process.platform === "linux" && opts.sandboxed && opts.backend === "bwrap") {
					cancelReap?.();
				} else if (!cancelReap) {
					reapExitedProcessGroup(pid, { graceMs: 500, envelopeId });
				}
				// An explicit stop already tracks descendants that may lose their
				// parent link at exit. Let that sweep finish even if pipes close.
				cancelReap = null;
			}
			if (!closed && !postExitPipeTimer) {
				postExitPipeTimer = setTimeout(() => {
					if (!closed) {
						child.stdin?.destroy();
						child.stdout?.destroy();
						child.stderr?.destroy();
					}
				}, 750);
				postExitPipeTimer.unref();
			}
		};

		const onAbort = () => {
			if (promoted) return;
			aborted = true;
			terminate();
		};
		opts.signal?.addEventListener("abort", onAbort, { once: true });

		if (opts.stdin !== undefined && child.stdin) {
			child.stdin.on("error", () => {});
			child.stdin.end(opts.stdin);
		}

		child.stdout?.on("data", (chunk: Buffer) => {
			stdout.append(chunk);
			opts.onStdout?.(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr.append(chunk);
			opts.onStderr?.(chunk);
		});

		let resolveExit!: (res: SandboxExecResult) => void;
		const exitPromise = new Promise<SandboxExecResult>((res) => {
			resolveExit = res;
		});

		const readOutputTail = (maxTailBytes: number): OutputTail => ({
			stdoutTail: stdout.tail(maxTailBytes),
			stderrTail: stderr.tail(maxTailBytes),
			stdoutBytes: stdout.totalBytes,
			stderrBytes: stderr.totalBytes,
			truncated: stdout.truncated || stderr.truncated,
		});
		const handle: SandboxLiveProcessHandle = {
			pid,
			startedAt,
			detached,
			...meta,
			exitPromise,
			promoteToBackground(maxStreamBytes = DEFAULT_BG_MAX_STREAM_BYTES) {
				if (!promoted) {
					promoted = true;
					opts.signal?.removeEventListener("abort", onAbort);
					stdout.promote(maxStreamBytes);
					stderr.promote(maxStreamBytes);
				}
				return { stdout: stdout.read(), stderr: stderr.read() };
			},
			readOutputTail,
			readOutput(maxTailBytes = 8_192): SandboxLiveOutputSnapshot {
				return { stdout: stdout.read(), stderr: stderr.read(), ...readOutputTail(maxTailBytes) };
			},
			kill(graceMs = KILL_GRACE_MS) {
				terminate(graceMs);
			},
		};

		if (validatedTimeoutMs !== undefined) {
			waitTimer = setTimeout(() => {
				waitTimer = undefined;
				if (waitSettled || closed) return;
				if (opts.signal?.aborted) {
					aborted = true;
					terminate();
					return;
				}
				waitSettled = true;
				resolveWait({ kind: "wait_timeout", handle });
			}, validatedTimeoutMs);
			waitTimer.unref();
		}

		const cleanupTimers = () => {
			if (waitTimer) {
				clearTimeout(waitTimer);
				waitTimer = undefined;
			}
			if (postExitPipeTimer) {
				clearTimeout(postExitPipeTimer);
				postExitPipeTimer = undefined;
			}
			cancelReap?.();
			cancelReap = null;
			sigkillDeadlineMs = null;
			opts.signal?.removeEventListener("abort", onAbort);
			runCloseCleanupOnce();
		};

		child.once("exit", sweepOrphansOnce);
		child.on("error", (err) => {
			closed = true;
			cleanupTimers();
			const wrapped = opts.wrapSpawnError ? opts.wrapSpawnError(err) : err;
			const fallbackResult: SandboxExecResult = {
				exitCode: -1,
				signal: null,
				stdout: stdout.read(),
				stderr: stderr.read() || wrapped.message,
				timedOut: false,
				aborted,
				durationMs: Date.now() - startedAt,
				...meta,
			};
			resolveExit(fallbackResult);
			if (!waitSettled) {
				waitSettled = true;
				rejectWait(wrapped);
			}
		});
		child.on("close", (code, sig) => {
			closed = true;
			cleanupTimers();
			const finalResult: SandboxExecResult = {
				exitCode: code,
				signal: sig,
				stdout: stdout.read(),
				stderr: stderr.read(),
				timedOut: false,
				aborted,
				durationMs: Date.now() - startedAt,
				...meta,
			};
			resolveExit(finalResult);
			if (!waitSettled) {
				waitSettled = true;
				resolveWait({ kind: "exited", result: finalResult });
			}
		});

		// Install all lifecycle handlers first. A failed hook must never strand a child
		// without a handle. Keep the original hook error until close has run cleanup.
		if (pid !== undefined && (opts.onSpawn || opts.registerForeground)) {
			const failSpawn = (err: unknown) => {
				if (waitSettled) return; // Already exited or handed off to the caller.
				waitSettled = true;
				terminate();
				void exitPromise.then(() => rejectWait(err));
			};
			try {
				if (opts.registerForeground) {
					const gate = child.stdio[3] as import("node:stream").Writable;
					gate.on("error", failSpawn);
					unregister = opts.registerForeground(pid);
					gate.end("ready\n");
				}
				void Promise.resolve(opts.onSpawn?.(pid)).catch(failSpawn);
			} catch (err) {
				failSpawn(err);
			}
		}
	});
}
