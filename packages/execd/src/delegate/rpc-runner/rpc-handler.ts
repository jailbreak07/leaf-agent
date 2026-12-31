// Execd delegate RPC runner & thin DelegateAdapter routed through @leaf/harness
// (HarnessDriverRegistry + resolveHarnessExecutionPlan + createHarnessDriverForPlan)
// backed by SandboxProcessSpawner / LocalProcessSpawner and PersistentDelegateSessionPool.

import { prepareControlledPi } from "../controlled-pi.ts";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
	captureSlotCredentialTurn, computeSlotCredentialCombinedHash, resolveSlotCredentialLockBase, withSlotCredentialLock,
	createCredentialWritebackFailure, hasFatalWritebackErrors,
	credentialWritebackResultFromError,
	computeExternalOarDisposeBudgetMs, createHarnessDriverForPlan, createHarnessSession, activatesTurnContextOnPrompt, createTurnContextTracker, ensureProviderConfigDirBestEffort,
	isDeterministicConfigRefusal, isManagedNonConfigFailureKind, localAgyHomeIsolation, oarUploadImages, prepareSeededHome, resolveEphemeralHomeRoot, resolveHarnessExecutionPlan,
	resolvePersistentDelegateHomeRoot, sanitizeHomeSegment, subtractUsageSnapshots, validContextWindow,
	type ClassifiedFailure, type ExtractedEffectiveModel, type HarnessDriver, type HarnessEffort,
	type HarnessExecutionPlan, type HarnessFailureKind, type HarnessSandboxMode, type HarnessSession,
	type HarnessSessionKernel, type ProcessSpawner, type RawRecord, type RuntimeEventBody,
	type SeededHomeHandle, type SpawnedProcessHandle, type UsageSnapshot,
	type CredentialWritebackFailure, type WritebackSlotCredentialsResult,
} from "../../../../harness/src/index.ts";
import {
	applyHeadlessPagerEnvInPlace, createDeliverablesTurnTracker, isDeliverablesDirOrDescendant, isDeliverablesWithinRoot,
	isPathWithinOrEqual, isWindowsNamedPipe, killProcessGroupBestEffort, validateExistingWritableMountDirSync,
} from "../../../../platform/src/index.ts";
import type { AdmissionLease } from "../../admission/psi-cgroup.ts";
import type { WorkerCapabilityProxy } from "../../capability/ctx-proxy.ts";
import { isExistingUnixSocket } from "../../capability/proxy-socket-perms.ts";
import { parseExecutionLeaseFromEnv, prepareWorkerProxySandboxPolicy } from "../../capability/worker-proxy-policy.ts";
import { createSandboxDriver, ensureAccessibleChildTmpEnv, SandboxUnavailableError, sanitizeSandboxChildEnv, type SandboxPolicy } from "../../sandbox/driver.ts";
import { prepareWorktreePorts, type WorktreePorts } from "../../sandbox/port-lease.ts";
import { prepareAllowedRwBinds } from "../../tools/file-tools.ts";
import { isWithinWriteScope, WriteScopeViolationError } from "../../worktree/driver.ts";
import { hasWritableScope, isNonBlankScopeEntry, parseWriteScopeEntry } from "../../worktree/scope.ts";
import { monitorSilentTools } from "../tool-activity.ts";
import { PersistentCtxProxyForwarder } from "../ctx-proxy-forwarder.ts";
import {
	resolveDelegateTurnLease,
	verifyDelegateDispatchAuthority,
	watchDelegateLease,
	type DelegatePreDispatchAbortReason,
} from "../dispatch-guard.ts";
import { fenceDelegateTurn, waitForActiveDelegateDrain } from "../turn-fence.ts";
import {
	evictExecdActorPersistentHomes, isEphemeralHomeForcedByEnv, readHostDevinCredentialsFile,
	recordPersistentHomeWorkDir, resolveDelegatePersistentSlotId, resolveHostDevinCredentialsFile,
	resolvePreRegisteredPersistentHomeDir, seedSingleDevinCredentialsFile, sweepExecdDelegateHomes,
} from "../home-gc.ts";
import {
	buildPersistentDelegateKey, PersistentDelegateSessionPool, type RetainedDelegateSession,
} from "../persistent-pool.ts";
import {
	assertSupportedDelegateTransport, defaultDelegateProviderRegistry, DelegateProviderRegistry,
	detectStderrAccountFatal, getDelegateProvider, providerEnvPrefix, resolveDelegateSpec,
	type AccountFatalInfo, type ActiveDelegateEntry, type DelegateArtifact, type DelegateCliSpec,
	type DelegateEvent, type DelegateProvider, type DelegateRunRequest, type DelegateRunResult,
	type DelegateUsage, type ExecdDelegateAdapterHandle, type ExecdDelegateCommitWatermarkParams,
	type ExecdDelegateCommitWatermarkResult, type ExecdDelegateEvictStaleParams,
	type ExecdDelegateEvictStaleResult, type ExecdDelegateResolvePlanParams,
	type ExecdDelegateResolvePlanResult, type ExecdDelegateRunParams, type ExecdDelegateSteerParams,
	type ExecdDelegateSteerResult, type RunExecdDelegateContext,
} from "../provider-registry.ts";
import {
	collectFileArtifacts, createSandboxProcessSpawner, createTrackingLocalSpawner,
	type SandboxProcessSpawner,
} from "../sandbox-spawner.ts";

export { createSandboxProcessSpawner, sweepExecdDelegateHomes };
export {
	DELEGATE_PROVIDERS, DelegateProviderRegistry, detectAccountFatal, detectStderrAccountFatal,
	getDelegateProvider, listDelegateProviders, registerDelegateProvider, renderArgsTemplate,
	resolveDelegateSpec, unregisterDelegateProvider,
	type ActiveDelegateEntry, type DelegateEvent, type DelegateRunResult,
	type ExecdDelegateAdapterHandle, type ExecdDelegateCancelParams, type ExecdDelegateCancelResult,
	type ExecdDelegateCommitWatermarkParams, type ExecdDelegateCommitWatermarkResult,
	type ExecdDelegateEvictStaleParams, type ExecdDelegateEvictStaleResult,
	type ExecdDelegateResolvePlanParams, type ExecdDelegateResolvePlanResult, type ExecdDelegateRunParams,
	type ExecdDelegateSteerParams, type ExecdDelegateSteerResult,
} from "../provider-registry.ts";
import { DelegateAdapter, type DelegateAdapterOptions } from "./impl.ts";
import { resolveDelegatePlan, formatExpectedEffectiveModel, clearExecutionLeaseBestEffort, mapUsage } from "./plan.ts";
import { buildDelegateSpawnerAndDriver } from "./sandbox.ts";
import { BoundedTextBuffer, createDelegateStreamCollector, resolveWritableDeliverablesRoots, createTurnDeliverablesTracker, DEFAULT_MAX_DELEGATE_DELTA_CHARS } from "./stream.ts";
import { prepareDelegateSeededHome, resetTurnForwarderTarget, computeDelegateForceSealWaitMs, finalizeDelegateTurnCleanup, isCodexSessionInUseErr, assembleDelegateText, validateRpcPayload } from "./lifecycle.ts";
export function createDelegateAdapter(
	env: NodeJS.ProcessEnv = process.env,
	registry: DelegateProviderRegistry = defaultDelegateProviderRegistry,
	options?: DelegateAdapterOptions,
): DelegateAdapter {
	return new DelegateAdapter(env, registry, options);
}

export function resolveExecdDelegatePlan(ctx: {
	rawParams: unknown; env: NodeJS.ProcessEnv; delegateAdapter?: ExecdDelegateAdapterHandle;
	filterEnv: (runtimeEnv: Record<string, unknown> | undefined) => Record<string, string>;
	validationError: (code: string, message: string, data?: unknown) => Error;
}): ExecdDelegateResolvePlanResult {
	const params = validateRpcPayload<ExecdDelegateResolvePlanParams>(ctx.rawParams, "delegate.resolve_plan", ctx.validationError);
	const runtimeEnv = ctx.filterEnv(params.runtimeEnv);
	const reqParams: ExecdDelegateResolvePlanParams = {
		provider: params.provider as DelegateProvider,
		...(typeof params.model === "string" ? { model: params.model } : {}),
		...(params.effort !== undefined ? { effort: params.effort } : {}),
		...(params.mode !== undefined ? { mode: params.mode } : {}),
		...(params.sandboxMode !== undefined ? { sandboxMode: params.sandboxMode } : {}),
		...(typeof params.subagents === "boolean" ? { subagents: params.subagents } : {}),
		...(params.transport !== undefined ? { transport: params.transport } : {}),
		...(typeof params.cwd === "string" && params.cwd.trim() ? { cwd: params.cwd } : {}),
		...(params.vars !== undefined ? { vars: params.vars } : {}),
		...(Array.isArray(params.extraArgs) ? { extraArgs: params.extraArgs } : {}),
		...(params.customSpec !== undefined ? { customSpec: params.customSpec } : {}),
	};
	try {
		return ctx.delegateAdapter?.resolvePlan
			? ctx.delegateAdapter.resolvePlan(reqParams, runtimeEnv)
			: createDelegateAdapter(ctx.env).resolvePlan(reqParams, runtimeEnv);
	} catch (err) {
		throw ctx.validationError("INVALID_PARAMS", err instanceof Error ? err.message : String(err));
	}
}

export async function runExecdDelegate(ctx: RunExecdDelegateContext): Promise<DelegateRunResult> {
	const params = validateRpcPayload<ExecdDelegateRunParams>(ctx.rawParams, "delegate.run", ctx.validationError);
	if (typeof params.prompt !== "string") throw ctx.validationError("INVALID_PARAMS", "delegate.run requires params.prompt string");

	const provider = params.provider as DelegateProvider;
	const worktreeRoot = typeof params.worktreeRoot === "string" && params.worktreeRoot.trim() ? params.worktreeRoot : typeof params.cwd === "string" ? params.cwd : "";
	const workDir = typeof params.workDir === "string" && params.workDir.trim() ? params.workDir : worktreeRoot;
	const conversationId = typeof params.conversationId === "string" && params.conversationId.trim() ? params.conversationId.trim()
		: typeof params.externalSessionId === "string" && params.externalSessionId.trim() ? params.externalSessionId.trim() : undefined;
	const writeScope = params.sandboxMode === "read_only" ? [] : Array.isArray(params.writeScope) ? params.writeScope.filter(isNonBlankScopeEntry) : ["."];
	const rawActorId = typeof params.actorId === "string" && params.actorId.trim() ? params.actorId.trim() : undefined;
	const actorId = rawActorId ?? "worker";
	if (params.controlledPi && (provider !== "pi" || !rawActorId || params.customSpec || params.delegateAuthEnv || params.seedHomeDir)) {
		throw ctx.validationError("INVALID_PARAMS", "Invalid controlled Pi delegate");
	}
	const runtimeId = params.controlledPi ? "builtin-api" : typeof params.runtimeId === "string" && params.runtimeId.trim() ? params.runtimeId.trim() : undefined;
	const parentId = typeof params.parentId === "string" && params.parentId.trim() ? params.parentId.trim() : null;
	const projectId = typeof params.projectId === "string" && params.projectId.trim() ? params.projectId.trim() : null;
	const runId = typeof params.runId === "string" && params.runId.trim() ? params.runId.trim() : `del-${crypto.randomBytes(6).toString("hex")}`;
	if (ctx.activeDelegates.has(runId)) throw ctx.validationError("DUPLICATE_RUN_ID", `Delegate run "${runId}" is already active`);

	const { realWorktreeRoot, realWorkDir } = ctx.validateWorktree(worktreeRoot, workDir, writeScope, "delegate");
	const runtimeEnv = ctx.filterEnv(params.runtimeEnv);
	if (!runtimeEnv.LEAF_ACTOR_ID) runtimeEnv.LEAF_ACTOR_ID = actorId;
	if (projectId && !runtimeEnv.LEAF_PROJECT_ID) runtimeEnv.LEAF_PROJECT_ID = projectId;
	if (!runtimeEnv.LEAF_WORKTREE_ROOT) runtimeEnv.LEAF_WORKTREE_ROOT = realWorktreeRoot;

	let preRegisteredHomeDir: string | undefined;
	try {
		preRegisteredHomeDir = resolvePreRegisteredPersistentHomeDir({
			env: ctx.env, provider, rawActorId, runtimeId, seedHomeDir: params.seedHomeDir,
			ephemeralHome: rawActorId ? params.ephemeralHome : true, explicitCallerHome: runtimeEnv.HOME, sandboxed: Boolean(ctx.sandbox),
		});
	} catch (err) {
		throw ctx.validationError("INVALID_PARAMS", err instanceof Error ? err.message : String(err));
	}

	const controller = new AbortController();
	let resolveDone!: () => void;
	const done = new Promise<void>((resolve) => { resolveDone = resolve; });
	const activeEntry: ActiveDelegateEntry = {
		actorId, controller, lease: null, owner: ctx.owner, worktreeRoot: realWorktreeRoot, workDir: realWorkDir,
		evictHomeOnExit: false, done, childPids: new Set<number>(), ...(preRegisteredHomeDir ? { persistentHomeDir: preRegisteredHomeDir } : {}),
	};
	const trackPid = (pid: number): void => {
		if (typeof pid === "number" && Number.isInteger(pid) && pid > 1) {
			activeEntry.childPid = pid;
			(activeEntry.childPids ??= new Set<number>()).add(pid);
		}
	};
	ctx.activeDelegates.set(runId, activeEntry);

	let stopLeaseWatch: (() => void) | undefined;
	let lease: AdmissionLease | null = null, ctxProxy: WorkerCapabilityProxy | null = null, retainedDaemonCtxProxy: WorkerCapabilityProxy | null = null;
	let retainedProxyHandedToAdapter = false;
	let detachedCgroupCleanup: (() => Promise<void>) | null = null;
	let slotDetachPromise: Promise<void> | null = null;
	// Remote LLM delegate turns spend 95%+ of their wall-clock time waiting on network I/O rather than
	// local CPU. Gate startup/spawn with CPU-core concurrency + PSI backpressure, then detach the CPU
	// admission slot as soon as the child process spawns (and attaches its PID) or the session is ready,
	// while keeping any cgroup alive until turn teardown or persistent-pool disposal.
	const detachAdmissionSlotOnce = (): Promise<void> => {
		if (slotDetachPromise) return slotDetachPromise;
		const activeLease = lease;
		if (!activeLease || typeof activeLease.detachSlot !== "function") return Promise.resolve();
		slotDetachPromise = activeLease.detachSlot().then((cleanup) => {
			if (lease === activeLease) {
				detachedCgroupCleanup = cleanup;
			} else {
				return cleanup();
			}
		}).catch(() => {
			slotDetachPromise = null;
		});
		return slotDetachPromise;
	};
	const releaseAdmissionLease = async (): Promise<void> => {
		if (slotDetachPromise) await slotDetachPromise.catch(() => {});
		if (detachedCgroupCleanup) {
			const cleanup = detachedCgroupCleanup;
			detachedCgroupCleanup = null;
			lease = null;
			activeEntry.lease = null;
			await cleanup().catch(() => {});
		} else if (lease) {
			const l = lease;
			lease = null;
			activeEntry.lease = null;
			await l.release().catch(() => {});
		}
	};
	activeEntry.forceCleanup = async () => {
		const pids = new Set<number>();
		if (typeof activeEntry.childPid === "number" && Number.isInteger(activeEntry.childPid) && activeEntry.childPid > 1) {
			pids.add(activeEntry.childPid);
		}
		if (activeEntry.childPids) {
			for (const pid of activeEntry.childPids) {
				if (Number.isInteger(pid) && pid > 1) pids.add(pid);
			}
		}
		const detached = process.platform !== "win32";
		for (const pid of pids) {
			killProcessGroupBestEffort(pid, "SIGKILL", detached);
		}
		if (ctxProxy) {
			const p = ctxProxy;
			ctxProxy = null;
			await p.close().catch(() => {});
		}
		if (retainedDaemonCtxProxy) {
			const p = retainedDaemonCtxProxy;
			retainedDaemonCtxProxy = null;
			clearExecutionLeaseBestEffort(p);
			await p.close().catch(() => {});
		}
		await releaseAdmissionLease();
	};
	try {
		const rawAdmissionHeartbeatMs = Number.parseInt(ctx.env.LEAF_ADMISSION_HEARTBEAT_MS?.trim() ?? "", 10);
		const admissionHeartbeatMs =
			Number.isFinite(rawAdmissionHeartbeatMs) && rawAdmissionHeartbeatMs >= 10
				? rawAdmissionHeartbeatMs
				: 5_000;
		const admissionStartedAtMs = Date.now();
		let emittedAdmissionQueued = false;
		const admissionHeartbeat = setInterval(() => {
			emittedAdmissionQueued = true;
			const st = typeof ctx.admission.status === "function" ? ctx.admission.status() : null;
			const now = Date.now();
			ctx.onEvent?.({
				type: "admission_queued",
				waitedMs: Math.max(0, now - admissionStartedAtMs),
				...(st ? { activeCount: st.activeCount, queuedCount: st.queuedCount, maxConcurrency: st.maxConcurrency } : {}),
				ts: now,
			});
		}, admissionHeartbeatMs);
		admissionHeartbeat.unref();
		try {
			lease = await ctx.admission.acquire(runId, {
					limits: params.cgroupLimits,
					signal: controller.signal,
					// A detached delegate frees its slot while its remote model call is
					// still running. Permit one fresh turn under CPU-only PSI so the
					// queue cannot remain empty-progress blocked indefinitely.
					allowForwardProgress: true,
				});
		} finally {
			clearInterval(admissionHeartbeat);
		}
		if (emittedAdmissionQueued) {
			const now = Date.now();
			ctx.onEvent?.({
				type: "admission_acquired",
				waitedMs: Math.max(0, now - admissionStartedAtMs),
				ts: now,
			});
		}
		activeEntry.lease = lease;

		const buildRpcPreDispatchAbort = (reason: DelegatePreDispatchAbortReason): DelegateRunResult => ({
			provider, command: "", args: [], exitCode: null, signal: "SIGTERM",
			timedOut: false, aborted: true, durationMs: 0, text: "",
			error: reason, preDispatchAbortReason: reason, stderr: "", events: [], artifacts: [],
		});
		const fallbackKernelSockPath = runtimeEnv.LEAF_KERNEL_SOCK?.trim() || ctx.env.LEAF_KERNEL_SOCK?.trim() || null;
		const verifyOptions = {
			actorId,
			guard: params.dispatchGuard,
			fallbackKernelSockPath,
			env: ctx.env,
		};
		const postAdmissionAuth = await verifyDelegateDispatchAuthority(verifyOptions);
		if (!postAdmissionAuth.ok) {
			return buildRpcPreDispatchAbort(postAdmissionAuth.reason);
		}
		const fence = await fenceDelegateTurn(activeEntry, ctx.activeDelegates.values(), resolveDelegateTurnLease(verifyOptions));
		if (fence === "drain_timeout") throw ctx.validationError("DELEGATE_DRAIN_TIMEOUT", "Previous delegate has not exited");
		if (fence !== "ready") return buildRpcPreDispatchAbort(fence);

		const upstreamProxyUrl = params.upstreamProxyUrl?.trim() || params.sandboxPolicy?.upstreamProxyUrl?.trim() || "";
		const noProxy = params.noProxy ?? params.sandboxPolicy?.noProxy;
		const existingDenyRead = params.sandboxPolicy?.denyRead ?? [];
		const mergedDenyRead = existingDenyRead.includes(ctx.socketPath) ? existingDenyRead : [...existingDenyRead, ctx.socketPath];
		const pathEnv: NodeJS.ProcessEnv = { ...ctx.env, ...runtimeEnv };
		if (ctx.env.TMPDIR?.trim()) pathEnv.TMPDIR = ctx.env.TMPDIR.trim();
		ensureAccessibleChildTmpEnv(runtimeEnv, { actorId, baseEnv: ctx.env, allocateWhenMissing: true });
		const adapter = ctx.delegateAdapter ?? createDelegateAdapter(ctx.env);
		const ownsAdapter = !ctx.delegateAdapter;
		const isReadOnly = !hasWritableScope(writeScope) || params.sandboxMode === "read_only";
		// Pi has no native workspace sandbox. A restricted turn must not inherit
		// a full-access sibling's local driver, even on a shared daemon.
		const sandbox = params.controlledPi && ctx.sandbox.mode !== "strict" &&
			(isReadOnly || params.sandboxMode === "workspace_write")
			? createSandboxDriver({ mode: "strict", env: ctx.env }) : ctx.sandbox;
		const preparedProxy = await prepareWorkerProxySandboxPolicy({
			worktreeRoot: realWorktreeRoot, cwd: realWorkDir, writeScope, sandbox,
			sandboxPolicy: {
				...(params.sandboxPolicy ?? {}), rwBinds: prepareAllowedRwBinds(params.sandboxPolicy?.rwBinds, isReadOnly), denyRead: mergedDenyRead,
				...(upstreamProxyUrl ? { upstreamProxyUrl } : {}), ...(noProxy !== undefined ? { noProxy } : {}),
				...(params.allocatePort !== undefined ? { allocatePort: params.allocatePort } : {}),
			},
			actorId, actorKind: typeof params.actorKind === "string" ? params.actorKind : null,
			parentId, projectId: projectId ?? runtimeEnv.LEAF_PROJECT_ID ?? null,
			...(ctx.bgProxyHandler ? { bgProxyHandler: ctx.bgProxyHandler } : {}),
			env: runtimeEnv, pathEnv,
		}, realWorkDir, { pathEnv, deferProxyStart: adapter instanceof DelegateAdapter });
		ctxProxy = preparedProxy.ctxProxy;
		const childEnv: Record<string, string> = preparedProxy.childEnv;
		const postProxyAuth = await verifyDelegateDispatchAuthority(verifyOptions);
		if (!postProxyAuth.ok) {
			return buildRpcPreDispatchAbort(postProxyAuth.reason);
		}
		stopLeaseWatch = watchDelegateLease(verifyOptions, controller, postProxyAuth.leaseExpiresAt);
		if (controller.signal.aborted) return buildRpcPreDispatchAbort("turn_not_owned");

		const effectiveSandboxMode: HarnessSandboxMode | undefined = isReadOnly ? "read_only" : params.sandboxMode;
		const forceFreshSession = params.externalSessionId === null || params.conversationId === null || params.forceFreshSession === true;
		const actorScopeSuffix = `${typeof params.actorKind === "string" ? params.actorKind : ""}:${parentId ?? ""}:${projectId ?? runtimeEnv.LEAF_PROJECT_ID ?? ""}`;
		const ctxProxyKey = (ctxProxy || preparedProxy.willStartDaemonProxy)
			? `daemon-proxy:${preparedProxy.upstreamKernelSock ?? ""}:${actorScopeSuffix}:${ctx.bgProxyHandler ? "bg" : ""}`
			: childEnv.LEAF_CTX_PROXY_SOCK ? `runner-proxy:${actorScopeSuffix}` : undefined;
		const prepareColdCtxProxy = preparedProxy.startDeferredProxy
			? async (): Promise<Record<string, string>> => {
					const started = await preparedProxy.startDeferredProxy!();
					ctxProxy = started.ctxProxy; Object.assign(childEnv, started.envPatch); return started.envPatch;
				}
			: undefined;
		try {
			return await adapter.run({
				provider, prompt: params.prompt, imageUrls: params.imageUrls, cwd: realWorkDir, model: params.model, conversationId,
				controlledPi: params.controlledPi,
				forceFreshSession, ctxProxyKey, effort: params.effort, mode: params.mode,
				...(params.captureTranscript ? { captureTranscript: params.captureTranscript } : {}),
				persistedSessionWatermark: typeof params.persistedSessionWatermark === "string" ? params.persistedSessionWatermark : null,
				...(params.dispatchGuard ? { dispatchGuard: params.dispatchGuard } : {}),
				...(effectiveSandboxMode !== undefined ? { sandboxMode: effectiveSandboxMode } : {}),
				...(typeof params.subagents === "boolean" ? { subagents: params.subagents } : {}),
				transport: params.transport, actorId: rawActorId, runId, runtimeId,
				credentialSyncPaths: params.credentialSyncPaths, reauthEpoch: params.reauthEpoch,
				seedHomeDir: params.seedHomeDir, ephemeralHome: rawActorId ? params.ephemeralHome : true,
				onHomePrepared: (homeDir, mode) => {
					if (mode === "persistent") {
						activeEntry.persistentHomeDir = homeDir;
						if (ctx.persistentHomeWorkDirs && rawActorId) {
							recordPersistentHomeWorkDir(ctx.persistentHomeWorkDirs, homeDir, rawActorId, realWorktreeRoot);
						}
					}
				},
				vars: params.vars, extraArgs: params.extraArgs, customSpec: params.customSpec, env: childEnv,
				delegateAuthEnv: params.delegateAuthEnv, timeoutMs: params.timeoutMs, stalledToolTimeoutMs: params.stalledToolTimeoutMs, killGraceMs: params.killGraceMs,
				signal: controller.signal, artifactPaths: params.artifactPaths,
				sandbox: { driver: sandbox, policy: preparedProxy.policy },
				onEvent: (event) => {
					if (event.type === "session_ready") void detachAdmissionSlotOnce();
					ctx.onEvent?.(event);
				},
				onSessionReady: (steer) => { activeEntry.steer = steer; },
				onSpawn: async (pid) => {
					trackPid(pid);
					try {
						await lease?.attachPid(pid);
					} finally {
						void detachAdmissionSlotOnce();
					}
				},
				onPidTracked: trackPid,
				executionLease: parseExecutionLeaseFromEnv(runtimeEnv),
				...(params.expectedEffectiveModel !== undefined ? { expectedEffectiveModel: params.expectedEffectiveModel } : {}),
				...(prepareColdCtxProxy ? { prepareColdCtxProxy } : {}),
				onSessionRetained: ownsAdapter ? undefined : async (attachCleanup, newlyRetained, bindRetainedCtxProxy) => {
					if (!newlyRetained) return;
					if (ctxProxy) {
						const p = ctxProxy; ctxProxy = null; retainedDaemonCtxProxy = p;
						if (bindRetainedCtxProxy) { bindRetainedCtxProxy(p); retainedProxyHandedToAdapter = true; }
						attachCleanup(() => p.close());
					}
					if (slotDetachPromise) await slotDetachPromise.catch(() => {});
					if (detachedCgroupCleanup) {
						const releaseCgroup = detachedCgroupCleanup;
						detachedCgroupCleanup = null;
						lease = null;
						activeEntry.lease = null;
						attachCleanup(releaseCgroup);
					} else if (lease) {
						if (typeof lease.detachSlot === "function") {
							const releaseCgroup = await lease.detachSlot();
							lease = null;
							activeEntry.lease = null;
							attachCleanup(releaseCgroup);
						} else {
							const l = lease;
							lease = null;
							activeEntry.lease = null;
							attachCleanup(() => l.release());
						}
					}
				},
			});
		} finally {
			if (ownsAdapter) await adapter.dispose().catch(() => {});
		}
	} finally {
		try {
			stopLeaseWatch?.();
			if (!retainedProxyHandedToAdapter) (retainedDaemonCtxProxy as WorkerCapabilityProxy | null)?.setExecutionLease(null);
			if (ctxProxy) await ctxProxy.close().catch(() => {});
			await releaseAdmissionLease();
		} finally {
			activeEntry.steer = undefined;
			ctx.activeDelegates.delete(runId);
			try {
				if (activeEntry.evictHomeOnExit && activeEntry.actorId) {
					const hasOtherActive = Array.from(ctx.activeDelegates.values()).some((e) => e.actorId === activeEntry.actorId);
					if (ctx.delegateAdapter && !hasOtherActive) await ctx.delegateAdapter.closeSession(activeEntry.actorId).catch(() => {});
					await evictExecdActorPersistentHomes(ctx.env, activeEntry.actorId, ctx.activeDelegates, ctx.delegateAdapter?.persistentPool, ctx.log).catch(() => {});
				}
			} finally {
				resolveDone();
			}
		}
	}
}
