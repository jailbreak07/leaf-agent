// Lightweight worker capability proxy setup: derives upstream kernel.sock & state.db paths,
// starts a scoped WorkerCapabilityProxy, strips LEAF_KERNEL_SOCK, and injects LEAF_CTX_PROXY_SOCK.

import fs from "node:fs";
import path from "node:path";
import {
	isWindowsNamedPipe,
	normalizeWindowsNamedPipe,
	resolveIpcClientAddress,
	resolvePolicyFilePath,
} from "../../../platform/src/index.ts";
import type { SandboxPolicy } from "../sandbox/driver.ts";
import type { SharedToolRuntimeContext } from "../tools/file-tools.ts";
import { resolveRealPathWithMissingLeaf } from "../worktree/driver.ts";
import {
	createWorkerCapabilityProxy, ROOT_ALLOWED_KERNEL_OPS,
	WORKER_ALLOWED_KERNEL_OPS, type WorkerCapabilityProxy,
} from "./ctx-proxy.ts";
import { resolveTrustedPreconfiguredProxySocket } from "./proxy-socket-perms.ts";

/**
 * Resolves the kernel RPC allowlist for a given actor kind (`root` | `worker`).
 * Only `root` receives platform privileges; legacy `project` rows fail closed as `worker`.
 */
export function resolveAllowedKernelOps(actorKind?: string | null): ReadonlySet<string> {
	const normalized = (actorKind ?? "").trim().toLowerCase();
	if (normalized === "root") return ROOT_ALLOWED_KERNEL_OPS;
	return WORKER_ALLOWED_KERNEL_OPS;
}

function addRawAndCanonical(target: Set<string>, rawPath: string): void {
	const abs = path.resolve(rawPath);
	target.add(abs);
	try { target.add(fs.realpathSync(abs)); }
	catch { try { target.add(resolveRealPathWithMissingLeaf(abs)); } catch { /* ignore */ } }
}

export interface DerivedKernelPaths {
	upstreamKernelSock: string | null;
	stateDbPath: string | null;
	allStateDbPaths: Set<string>;
}

/** Appends `${dbFile}`, `${dbFile}-wal`, and `${dbFile}-shm` to a denyWrite list without duplicates. */
export function appendStateDbDenyWrite(
	existing: readonly string[] | undefined,
	allStateDbPaths: ReadonlySet<string>,
): string[] {
	const denyWrite = [...(existing ?? [])];
	for (const dbFile of allStateDbPaths) {
		for (const suffix of ["", "-wal", "-shm"]) {
			const candidate = `${dbFile}${suffix}`;
			if (!denyWrite.includes(candidate)) denyWrite.push(candidate);
		}
	}
	return denyWrite;
}

/** Mirrors `packages/cli/src/ctx/env.ts` socket/DB derivation for WorkerCapabilityProxy setup. */
export function deriveKernelAndDbPaths(env: NodeJS.ProcessEnv | undefined, cwd: string): DerivedKernelPaths {
	const allStateDbPaths = new Set<string>();
	const orderedKernelCandidates: string[] = [];
	const pushKernel = (p: string): void => {
		const abs = isWindowsNamedPipe(p) ? normalizeWindowsNamedPipe(p) : path.resolve(cwd, p);
		if (!orderedKernelCandidates.includes(abs)) orderedKernelCandidates.push(abs);
	};

	const explicitKernelSock = env?.LEAF_KERNEL_SOCK?.trim() || "";
	const rawStateDb = env?.LEAF_STATE_DB?.trim() || "";
	const rawDataDir = env?.LEAF_DATA_DIR?.trim() || "";
	if (explicitKernelSock) pushKernel(explicitKernelSock);

	let stateDbPath: string | null = null;
	if (rawStateDb) {
		stateDbPath = path.resolve(cwd, rawStateDb);
		addRawAndCanonical(allStateDbPaths, stateDbPath);
		pushKernel(path.join(path.dirname(stateDbPath), "kernel.sock"));
	}
	if (rawDataDir) {
		const dataDir = path.resolve(cwd, rawDataDir);
		const derivedDb = path.join(dataDir, "state.db");
		if (!stateDbPath) stateDbPath = derivedDb;
		addRawAndCanonical(allStateDbPaths, derivedDb);
		pushKernel(path.join(dataDir, "kernel.sock"));
	}

	const defaultDataDir = path.resolve(cwd, "data");
	const defaultKernelSock = path.join(defaultDataDir, "kernel.sock");
	pushKernel(defaultKernelSock);
	const defaultStateDb = path.join(defaultDataDir, "state.db");
	if (!stateDbPath && fs.existsSync(defaultStateDb)) {
		stateDbPath = defaultStateDb;
		addRawAndCanonical(allStateDbPaths, defaultStateDb);
	}

	// Keep the original path for sibling state.db discovery, but check the actual listener.
	const upstreamKernelSock = explicitKernelSock
		? orderedKernelCandidates[0]!
		: (orderedKernelCandidates.find((candidate) =>
			!isWindowsNamedPipe(candidate) &&
			fs.existsSync(resolveIpcClientAddress(candidate, "kernel", { tmpDir: env?.TMPDIR }))) ?? null);

	if (!stateDbPath && upstreamKernelSock && !isWindowsNamedPipe(upstreamKernelSock)) {
		const siblingDb = path.join(path.dirname(upstreamKernelSock), "state.db");
		if (fs.existsSync(siblingDb)) {
			stateDbPath = siblingDb;
			addRawAndCanonical(allStateDbPaths, siblingDb);
		}
	}

	return { upstreamKernelSock, stateDbPath, allStateDbPaths };
}

export interface PreparedWorkerProxyPolicy {
	policy: SandboxPolicy;
	childEnv: Record<string, string>;
	ctxProxy: WorkerCapabilityProxy | null;
	upstreamKernelSock: string | null;
	willStartDaemonProxy?: boolean;
	startDeferredProxy?: () => Promise<{ ctxProxy: WorkerCapabilityProxy; envPatch: Record<string, string> }>;
}

export function parseExecutionLeaseFromEnv(env?: NodeJS.ProcessEnv): { turnId: string; leaseEpoch: number } | null {
	const turnId = env?.LEAF_TURN_ID?.trim() || "";
	const rawEpoch = env?.LEAF_LEASE_EPOCH?.trim() || "";
	const leaseEpoch = rawEpoch && /^\d+$/.test(rawEpoch) ? Number.parseInt(rawEpoch, 10) : undefined;
	if (turnId && leaseEpoch !== undefined && Number.isInteger(leaseEpoch) && leaseEpoch > 0) {
		return { turnId, leaseEpoch };
	}
	return null;
}

/** Starts a scoped WorkerCapabilityProxy, strips LEAF_KERNEL_SOCK, and injects LEAF_CTX_PROXY_SOCK. */
export async function prepareWorkerProxySandboxPolicy(
	ctx: SharedToolRuntimeContext,
	cwd: string,
	options: {
		baseEnv?: NodeJS.ProcessEnv;
		inheritBaseEnv?: boolean;
		pathEnv?: NodeJS.ProcessEnv;
		deferProxyStart?: boolean;
	} = {},
): Promise<PreparedWorkerProxyPolicy> {
	// The worker may have its own private TMPDIR. Resolve host sockets with the daemon's TMPDIR.
	const pathEnv = options.pathEnv
		?? (ctx.pathEnv
			? { ...ctx.pathEnv, ...(options.baseEnv ?? ctx.env ?? {}), TMPDIR: ctx.pathEnv.TMPDIR }
			: (options.baseEnv && ctx.env ? { ...ctx.env, ...options.baseEnv } : (options.baseEnv ?? ctx.env)));
	const derived = deriveKernelAndDbPaths(pathEnv, cwd);
	const childEnvSource = (options.inheritBaseEnv ?? true) ? (options.baseEnv ?? ctx.env) : options.baseEnv;
	const proxyEnv: Record<string, string> = {};
	for (const [k, v] of Object.entries(childEnvSource ?? {})) {
		if (v !== undefined) proxyEnv[k] = v;
	}
	delete proxyEnv.LEAF_KERNEL_SOCK;
	delete proxyEnv.LEAF_KERNEL_AUTH_TOKEN;
	delete proxyEnv.LEAF_BG_PROXY_SOCK;

	const actorKind = (ctx.actorKind ?? "").trim().toLowerCase();
	const allowedOps = resolveAllowedKernelOps(actorKind);

	let ctxProxy: WorkerCapabilityProxy | null = null;
	let willStartDaemonProxy = false;
	let startDeferredProxy:
		| (() => Promise<{ ctxProxy: WorkerCapabilityProxy; envPatch: Record<string, string> }>)
		| undefined;
	const preconfiguredRaw = proxyEnv.LEAF_CTX_PROXY_SOCK?.trim() || "";
	const forbiddenPaths: string[] = [];
	const upstream = derived.upstreamKernelSock
		? resolveIpcClientAddress(derived.upstreamKernelSock, "kernel", { tmpDir: pathEnv?.TMPDIR })
		: null;
	if (derived.upstreamKernelSock && upstream) forbiddenPaths.push(derived.upstreamKernelSock, upstream);
	if (pathEnv?.LEAF_KERNEL_SOCK?.trim()) forbiddenPaths.push(pathEnv.LEAF_KERNEL_SOCK.trim());
	const expectedDir = (pathEnv ?? process.env).LEAF_CTX_PROXY_DIR?.trim() || undefined;
	const trustedPreconfigured = preconfiguredRaw
		? resolveTrustedPreconfiguredProxySocket(preconfiguredRaw, { expectedDir, forbiddenPaths, env: pathEnv })
		: null;
	if (trustedPreconfigured) {
		// Reuse canonical runner-owned capability proxy directly without touching kernel.sock from execd.
		proxyEnv.LEAF_CTX_PROXY_SOCK = trustedPreconfigured;
	} else {
		if (preconfiguredRaw) {
			delete proxyEnv.LEAF_CTX_PROXY_SOCK;
		}
		if (derived.upstreamKernelSock || ctx.bgProxyHandler) {
			willStartDaemonProxy = true;
			const proxyExecutionLease = parseExecutionLeaseFromEnv(proxyEnv) ?? undefined;
			const upstreamAuthToken = pathEnv?.LEAF_KERNEL_AUTH_TOKEN?.trim() || undefined;
			const buildAndStartProxy = async (): Promise<{
				ctxProxy: WorkerCapabilityProxy;
				envPatch: Record<string, string>;
			}> => {
				const startedProxy = createWorkerCapabilityProxy({
					upstreamSocketPath: derived.upstreamKernelSock,
					tmpDir: pathEnv?.TMPDIR,
					...(upstreamAuthToken ? { upstreamAuthToken } : {}),
					actorId: ctx.actorId,
					parentId: ctx.parentId ?? null,
					projectId: ctx.projectId ?? pathEnv?.LEAF_PROJECT_ID ?? null,
					actorKind: actorKind || undefined,
					...(ctx.bgProxyHandler ? { bgHandler: ctx.bgProxyHandler } : {}),
					...(proxyExecutionLease ? { executionLease: proxyExecutionLease } : {}),
					allowedOps,
				});
				const startedSock = await startedProxy.start();
				const envPatch: Record<string, string> = derived.upstreamKernelSock
					? { LEAF_CTX_PROXY_SOCK: startedSock }
					: { LEAF_BG_PROXY_SOCK: startedSock };
				return { ctxProxy: startedProxy, envPatch };
			};
			if (options.deferProxyStart) {
				startDeferredProxy = buildAndStartProxy;
			} else {
				const started = await buildAndStartProxy();
				ctxProxy = started.ctxProxy;
				Object.assign(proxyEnv, started.envPatch);
			}
		}
	}

	const denyWrite = appendStateDbDenyWrite(ctx.sandboxPolicy?.denyWrite, derived.allStateDbPaths);
	const denyRead = [...(ctx.sandboxPolicy?.denyRead ?? [])];
	const pushUnique = (list: string[], value: string): void => {
		if (value && !list.includes(value)) list.push(value);
	};
	const policyPaths = new Set<string>();
	addRawAndCanonical(
		policyPaths,
		resolvePolicyFilePath({ env: pathEnv, dbPath: derived.stateDbPath ?? undefined, cwd }),
	);
	for (const p of policyPaths) {
		pushUnique(denyWrite, p);
		pushUnique(denyRead, p);
	}
	if (derived.upstreamKernelSock && !isWindowsNamedPipe(derived.upstreamKernelSock)) {
		const kernelSockPaths = new Set<string>();
		addRawAndCanonical(kernelSockPaths, derived.upstreamKernelSock);
		if (upstream && upstream !== derived.upstreamKernelSock) addRawAndCanonical(kernelSockPaths, upstream);
		for (const p of kernelSockPaths) pushUnique(denyRead, p);
	}
	const policy: SandboxPolicy = {
		worktreeRoot: ctx.worktreeRoot,
		writeScope: ctx.writeScope,
		...(ctx.sandboxPolicy ?? {}),
		...(denyRead.length > 0 ? { denyRead } : {}),
		...(denyWrite.length > 0 ? { denyWrite } : {}),
	};
	return {
		policy,
		childEnv: proxyEnv,
		ctxProxy,
		upstreamKernelSock: upstream,
		willStartDaemonProxy,
		...(startDeferredProxy ? { startDeferredProxy } : {}),
	};
}
