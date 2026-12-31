// Lightweight ProcessSpawner bridging @leaf/harness onto @leaf/execd:
// independent HOME (prepareSeededHome), proxy env forwarding, worktree port leases,
// secret-stripped env sanitization, optional WorkerCapabilityProxy, and process-tree cleanup.

import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	createLocalProcessSpawner, prepareSeededHome, type HomeIsolationOptions, type ProcessLaunchWrapper,
	type ProcessSpawner, type ProcessSpawnRequest, type SpawnedProcessHandle,
} from "../../../harness/src/index.ts";
import type { DelegateArtifact } from "./provider-registry.ts";
import {
	LEAF_ENVELOPE_ID_ENV, applyHeadlessPagerEnvInPlace, isolateWorkerInstanceEnv, lookPath,
	resolveWindowsDirectLaunch, withCliRuntimeOnPath, extractOarRpcDirectoryPaths,
} from "../../../platform/src/index.ts";
import { prepareWorkerProxySandboxPolicy } from "../capability/worker-proxy-policy.ts";
import {
	buildProxyEnv, ensureAccessibleChildTmpEnv, prepareStrictSandboxLaunch,
	sanitizeSandboxChildEnv, SandboxUnavailableError, StrictSandboxDriver,
	type SandboxBackend, type SandboxDriver, type SandboxPolicy,
} from "../sandbox/driver.ts";
import { validateExistingExtraWritableDirSync } from "../sandbox/bwrap-masks.ts";
import { prepareWorktreePorts } from "../sandbox/port-lease.ts";
import { resolveSeatbeltOarWrapperPath } from "../sandbox/seatbelt-oar-wrapper.ts";
import { assertWithinWorktreeRoot } from "../worktree/driver.ts";

const DEFAULT_KILL_GRACE_MS = 1_500;

interface SandboxWorkerProxyOptions {
	readonly actorId: string;
	readonly actorKind?: string | null;
	readonly parentId?: string | null;
}

export interface SandboxProcessSpawnerOptions {
	readonly driver: SandboxDriver;
	readonly policy: SandboxPolicy;
	readonly baseEnv?: NodeJS.ProcessEnv;
	readonly extraEnv?: NodeJS.ProcessEnv;
	readonly delegateAuthEnv?: Readonly<Record<string, string>>;
	readonly upstreamProxyUrl?: string;
	readonly noProxy?: string;
	readonly allocatePort?: boolean;
	readonly homeIsolation?: HomeIsolationOptions;
	/**
	 * Trusted execd-managed isolated seeded HOME directory (created by `prepareDelegateSeededHome`
	 * when `homeIsolation` is managed outside `SandboxProcessSpawner`). Never populated from
	 * caller-supplied `runtimeEnv.HOME` / `spawnEnv.HOME`.
	 */
	readonly seededHomeDir?: string;
	readonly providerSocket?: string;
	readonly workerProxy?: SandboxWorkerProxyOptions;
	readonly killGraceMs?: number;
	readonly onSpawn?: (pid: number) => void | Promise<void>;
}

interface PreparedLaunch {
	readonly bin: string;
	readonly args: readonly string[];
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly sandboxed: boolean;
	readonly backend: SandboxBackend;
	readonly cleanup: () => Promise<void>;
}

function createAbortError(reason?: unknown): Error {
	const msg = reason instanceof Error ? reason.message : typeof reason === "string" && reason.trim() ? reason : "Process spawn aborted";
	return Object.assign(new Error(msg), { name: "AbortError", code: "ABORT_ERR" });
}

export class SandboxProcessSpawner implements ProcessSpawner {
	readonly kind: ProcessSpawner["kind"] = "local";
	readonly driver: SandboxDriver;
	private readonly opts: SandboxProcessSpawnerOptions;
	private readonly killGraceMs: number;
	lastHandle: SpawnedProcessHandle | null = null;
	lastSpawnError: Error | null = null;
	lastSeededHomeDir: string | undefined;
	lastAllocatedPort: number | undefined;
	lastSandboxed = false;
	lastBackend: SandboxBackend = "lightweight";

	constructor(opts: SandboxProcessSpawnerOptions) {
		this.opts = opts;
		this.driver = opts.driver;
		this.killGraceMs = Math.max(50, opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
	}

	/** Returns an orthogonal ProcessLaunchWrapper hook for upstream @botiverse/oar sessions. */
	createLaunchWrapper(): ProcessLaunchWrapper {
		return async ({ targetBin, targetBaseArgs, cwd, env }) => {
			this.lastSpawnError = null;
			try {
				const prepared = await this.prepareLaunch({
					bin: targetBin,
					args: targetBaseArgs,
					cwd,
					env,
					stdio: "pipe-all",
				});
				this.lastSandboxed = prepared.sandboxed;
				this.lastBackend = prepared.backend;
				if (prepared.sandboxed && prepared.backend === "seatbelt") {
					const hostTmpDir =
						(this.opts.baseEnv ?? process.env).TMPDIR?.trim() || os.tmpdir();
					return {
						bin: process.execPath,
						prefixArgs: [
							resolveSeatbeltOarWrapperPath(),
							"--seatbelt-bin",
							prepared.bin,
							"--host-tmpdir",
							hostTmpDir,
							...prepared.args,
						],
						cwd: prepared.cwd,
						env: prepared.env,
						sandboxed: prepared.sandboxed,
						cleanup: prepared.cleanup,
					};
				}
				return {
					bin: prepared.bin,
					prefixArgs: prepared.args,
					cwd: prepared.cwd,
					env: prepared.env,
					sandboxed: prepared.sandboxed,
					cleanup: prepared.cleanup,
				};
			} catch (err) {
				if (err instanceof Error) this.lastSpawnError = err;
				throw err;
			}
		};
	}

	async spawn(req: ProcessSpawnRequest): Promise<SpawnedProcessHandle> {
		this.lastSpawnError = null;
		if (req.signal?.aborted) throw createAbortError(req.signal.reason);

		const envelopeId = `leaf-env-${crypto.randomUUID()}`;
		let prepared: PreparedLaunch;
		try { prepared = await this.prepareLaunch(req, envelopeId); }
		catch (err) { if (err instanceof Error) this.lastSpawnError = err; throw err; }

		if (req.signal?.aborted) {
			await prepared.cleanup().catch(() => {});
			throw createAbortError(req.signal.reason);
		}

		let processHandle: SpawnedProcessHandle;
		try {
			processHandle = await createLocalProcessSpawner({ defaultGraceMs: this.killGraceMs }).spawnPrepared({
				bin: prepared.bin, args: prepared.args, cwd: prepared.cwd,
				env: isolateWorkerInstanceEnv(prepared.env), stdio: req.stdio, signal: req.signal,
			}, {
				envelopeId,
				privatePidNamespace: process.platform === "linux" && prepared.backend === "bwrap",
				hostEnv: this.opts.baseEnv ?? process.env,
			});
		} catch (err) {
			await prepared.cleanup().catch(() => {});
			const error = prepared.sandboxed && err instanceof Error && err.name !== "AbortError"
				? new SandboxUnavailableError(
					`Strict OS sandbox (${prepared.backend}) failed to spawn "${prepared.bin}": ${err.message}`, { cause: err },
				)
				: err;
			if (error instanceof Error) this.lastSpawnError = error;
			throw error;
		}
		this.lastSandboxed = prepared.sandboxed;
		this.lastBackend = prepared.backend;

		// Every caller joins the same tree teardown AND release of the proxy and seeded home.
		let cleanupPromise: Promise<void> | undefined;
		const handle: SpawnedProcessHandle = {
			...processHandle,
			cleanup: () => cleanupPromise ??= processHandle.cleanup().finally(prepared.cleanup),
		};
		this.lastHandle = handle;
		if (handle.pid !== undefined) {
			try {
				if (req.onSpawn) await req.onSpawn(handle.pid);
				if (this.opts.onSpawn) await this.opts.onSpawn(handle.pid);
				if (req.signal?.aborted) throw createAbortError(req.signal.reason);
			} catch (err) {
				await handle.cleanup();
				throw err;
			}
		}
		return handle;
	}

	private async prepareLaunch(req: ProcessSpawnRequest, envelopeId?: string): Promise<PreparedLaunch> {
		const policy = this.opts.policy;
		const safeCwd = assertWithinWorktreeRoot(policy.worktreeRoot, req.cwd);

		const cleanups: Array<() => Promise<void>> = [];
		const runCleanups = async () => {
			for (let i = cleanups.length - 1; i >= 0; i -= 1) await cleanups[i]!().catch(() => {});
		};

		try {
			const baseEnv: NodeJS.ProcessEnv = { ...(this.opts.baseEnv ?? {}), ...(req.env ?? {}) };
			const extraEnv: Record<string, string> = {};
			for (const [k, v] of Object.entries(this.opts.extraEnv ?? {})) {
				if (v !== undefined) extraEnv[k] = v;
			}

			let activeSeededHomeDir: string | undefined;
			if (this.opts.homeIsolation) {
				const seeded = await prepareSeededHome({ ...this.opts.homeIsolation, baseEnv: {} });
				this.lastSeededHomeDir = seeded.homeDir;
				if (seeded.mode !== "inherit") activeSeededHomeDir = seeded.homeDir;
				cleanups.push(() => seeded.cleanup());
				for (const [k, v] of Object.entries(seeded.env)) { if (v !== undefined) extraEnv[k] = v; }
			}

			Object.assign(extraEnv, buildProxyEnv(
				this.opts.upstreamProxyUrl ?? policy.upstreamProxyUrl,
				this.opts.noProxy ?? policy.noProxy,
			));

			const ports = await prepareWorktreePorts(
				policy.worktreeRoot, this.opts.baseEnv ?? process.env, extraEnv.PORT ?? req.env?.PORT,
				this.opts.allocatePort ?? policy.allocatePort,
			);
			this.lastAllocatedPort = ports?.basePort;
			if (ports) {
				cleanups.push(async () => ports.release());
				Object.assign(extraEnv, ports.env);
			}

			let effectivePolicy: SandboxPolicy = policy;
			if (this.opts.workerProxy) {
				const wp = this.opts.workerProxy;
				const preparedProxy = await prepareWorkerProxySandboxPolicy(
					{
						worktreeRoot: policy.worktreeRoot, cwd: safeCwd, writeScope: policy.writeScope,
						sandbox: this.driver, sandboxPolicy: policy,
						actorId: wp.actorId, actorKind: wp.actorKind ?? null, parentId: wp.parentId ?? null,
						env: { ...baseEnv, ...extraEnv },
					},
					safeCwd,
					{ baseEnv: extraEnv, inheritBaseEnv: false },
				);
				effectivePolicy = preparedProxy.policy;
				if (preparedProxy.ctxProxy) cleanups.push(() => preparedProxy.ctxProxy!.close());
				delete extraEnv.LEAF_KERNEL_SOCK;
				delete baseEnv.LEAF_KERNEL_SOCK;
				delete extraEnv.LEAF_KERNEL_AUTH_TOKEN;
				delete baseEnv.LEAF_KERNEL_AUTH_TOKEN;
				Object.assign(extraEnv, preparedProxy.childEnv);
			}

			const spawnEnv = ensureAccessibleChildTmpEnv(
				sanitizeSandboxChildEnv(baseEnv, extraEnv, {
					allowDelegateAuthEnv: true,
					delegateAuthEnv: this.opts.delegateAuthEnv,
					strict: this.driver.mode === "strict",
				}),
				{ actorId: extraEnv.LEAF_ACTOR_ID ?? baseEnv.LEAF_ACTOR_ID, baseEnv: this.opts.baseEnv },
			);
			applyHeadlessPagerEnvInPlace(spawnEnv);
			if (envelopeId) {
				spawnEnv[LEAF_ENVELOPE_ID_ENV] = envelopeId;
			}
			const strictDriver = this.driver instanceof StrictSandboxDriver ? this.driver : null;
			const effectivePlatform = strictDriver?.platform ?? process.platform;
			const pairedSpawnEnv = withCliRuntimeOnPath(req.bin, spawnEnv, { platform: effectivePlatform });
			const launch = resolveWindowsDirectLaunch(req.bin, req.args, {
				platform: effectivePlatform,
				env: pairedSpawnEnv,
			});
			const resolvedLaunchBin =
				effectivePlatform !== "win32" &&
				!path.posix.isAbsolute(launch.bin) &&
				!launch.bin.includes("/") &&
				!launch.bin.includes("\\")
					? (lookPath(launch.bin, { platform: effectivePlatform, env: pairedSpawnEnv }) ?? launch.bin)
					: launch.bin;
			if (this.driver.mode === "strict") {
				const extraWritablePaths: string[] = [];
				const hostHome = (() => { try { return fs.realpathSync(os.homedir()); } catch { return path.resolve(os.homedir()); } })();
				// Security: ONLY promote an explicitly trusted execd-managed isolated seeded HOME
				// (`activeSeededHomeDir` from `homeIsolation` or `opts.seededHomeDir`). NEVER fall back to
				// `spawnEnv.HOME` / caller-supplied `runtimeEnv.HOME`, which would bypass `writeScope: []`
				// and `denyRead` / `denyWrite`.
				const candidateSeedHome = activeSeededHomeDir ?? this.opts.seededHomeDir?.trim();
				const seededHomeDir = validateExistingExtraWritableDirSync(candidateSeedHome, {
					hostHomeDir: hostHome, seededHomeDir: candidateSeedHome,
				}) ?? undefined;
				if (seededHomeDir) extraWritablePaths.push(seededHomeDir);
				for (const rpcDir of extractOarRpcDirectoryPaths(
					spawnEnv,
					(this.opts.baseEnv ?? process.env).TMPDIR?.trim() || os.tmpdir(),
					true,
				)) {
					const realRpcDir = validateExistingExtraWritableDirSync(rpcDir, { hostHomeDir: hostHome });
					if (realRpcDir && !extraWritablePaths.includes(realRpcDir)) extraWritablePaths.push(realRpcDir);
				}
				const extraReadOnlyPaths: string[] = [];
				if (path.isAbsolute(resolvedLaunchBin)) {
					try {
						if (fs.existsSync(resolvedLaunchBin)) extraReadOnlyPaths.push(resolvedLaunchBin);
					} catch { /* ignore */ }
				}
				const strictLaunch = prepareStrictSandboxLaunch({
					command: resolvedLaunchBin,
					args: launch.args,
					cwd: safeCwd,
					policy: effectivePolicy,
					env: pairedSpawnEnv,
					hostEnv: this.opts.baseEnv ?? process.env,
					platform: strictDriver?.platform,
					bwrapBin: strictDriver?.bwrapBin,
					seatbeltBin: strictDriver?.seatbeltBin,
					providerSocket: this.opts.providerSocket,
					seededHomeDir,
					extraWritablePaths,
					extraReadOnlyPaths,
				});
				if (strictLaunch.cleanup) {
					const cleanupStrict = strictLaunch.cleanup;
					cleanups.push(async () => cleanupStrict());
				}
				return {
					bin: strictLaunch.bin,
					args: strictLaunch.args,
					cwd: safeCwd,
					env: strictLaunch.env,
					sandboxed: true,
					backend: strictLaunch.backend,
					cleanup: runCleanups,
				};
			}
			return {
				bin: resolvedLaunchBin, args: launch.args, cwd: safeCwd, env: pairedSpawnEnv,
				sandboxed: false, backend: "lightweight", cleanup: runCleanups,
			};
		} catch (err) {
			await runCleanups();
			throw err;
		}
	}
}

export function createSandboxProcessSpawner(opts: SandboxProcessSpawnerOptions): SandboxProcessSpawner {
	return new SandboxProcessSpawner(opts);
}

export async function collectFileArtifacts(
	cwd: string,
	paths: readonly string[] | undefined,
): Promise<DelegateArtifact[]> {
	if (!paths?.length) return [];
	const out: DelegateArtifact[] = [];
	for (const raw of paths) {
		const resolved = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
		try {
			const st = await fsp.stat(resolved);
			if (st.isFile()) out.push({ path: resolved, sizeBytes: st.size });
		} catch {
			// Absent optional artifact file
		}
	}
	return out;
}

export function createTrackingLocalSpawner(
	childEnv: NodeJS.ProcessEnv,
	killGraceMs: number,
	onSpawn?: (pid: number) => void | Promise<void>,
): { spawner: ProcessSpawner; getLastHandle: () => SpawnedProcessHandle | null } {
	const inner = createLocalProcessSpawner({ defaultGraceMs: killGraceMs });
	let lastHandle: SpawnedProcessHandle | null = null;
	return {
		getLastHandle: () => lastHandle,
		spawner: {
			kind: "local",
			async spawn(req) {
				const handle = await inner.spawn({
					...req,
					env: childEnv,
					onSpawn: async (pid) => {
						if (req.onSpawn) await req.onSpawn(pid);
						if (onSpawn) await onSpawn(pid);
					},
				});
				lastHandle = handle;
				return handle;
			},
		},
	};
}
