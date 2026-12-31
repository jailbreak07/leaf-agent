// Warm-pool checkout, deferred cold proxy / seeded home / spawner preparation,
// and cold HarnessDriver session open with Codex session-in-use retry and
// recoverable resume error handling.

import {
	createHarnessSession,
	type HarnessDriver,
	type HarnessEffort,
	type HarnessExecutionPlan,
	type HarnessSessionKernel,
} from "../../../../../harness/src/index.ts";
import { parseExecutionLeaseFromEnv } from "../../../capability/worker-proxy-policy.ts";
import { prepareWorktreePorts } from "../../../sandbox/port-lease.ts";
import { prepareControlledPi } from "../../controlled-pi.ts";
import { PersistentCtxProxyForwarder } from "../../ctx-proxy-forwarder.ts";
import type { DelegatePreDispatchAbortReason } from "../../dispatch-guard.ts";
import { isEphemeralHomeForcedByEnv } from "../../home-gc.ts";
import {
	buildPersistentDelegateKey,
	type RetainedDelegateSession,
} from "../../persistent-pool.ts";
import type {
	DelegateCliSpec,
	DelegateEvent,
	DelegateRunRequest,
	DelegateRunResult,
} from "../../provider-registry.ts";
import type { DelegateAdapter } from "../impl.ts";
import { isCodexSessionInUseErr, prepareDelegateSeededHome } from "../lifecycle.ts";
import { buildDelegateSpawnerAndDriver } from "../sandbox.ts";
import type { DelegateCredentialTurnManager, DelegateTurnResources } from "./turn-state.ts";

export type DelegateDispatchAuthorityResult =
	| { readonly ok: true }
	| { readonly ok: false; readonly reason: DelegatePreDispatchAbortReason };

export type DelegateSpawnerSetup = ReturnType<typeof buildDelegateSpawnerAndDriver>;

export type DelegateSessionPrepOutcome =
	| { readonly kind: "early_return"; readonly result: DelegateRunResult }
	| {
			readonly kind: "ready";
			readonly retentionKey: string | null;
			readonly existingRetained: RetainedDelegateSession | null;
			readonly spawnerSetup: DelegateSpawnerSetup | null;
		};

export type DelegateColdOpenOutcome =
	| { readonly kind: "early_return"; readonly result: DelegateRunResult }
	| { readonly kind: "opened"; readonly session: HarnessSessionKernel };

export async function prepareDelegateSessionResources(opts: {
	adapter: DelegateAdapter;
	req: DelegateRunRequest;
	spec: DelegateCliSpec;
	plan: HarnessExecutionPlan;
	mergedEnv: NodeJS.ProcessEnv;
	cwd: string;
	trimmedActorId: string;
	killGraceMs: number;
	resources: DelegateTurnResources;
	credentials: DelegateCredentialTurnManager;
	isAbortedOrTimedOut: () => boolean;
	buildCancelledResult: (ec?: number | null, sig?: NodeJS.Signals | null) => DelegateRunResult;
	checkDispatchAuthority: () => Promise<DelegateDispatchAuthorityResult>;
	abortPreDispatch: (
		reason: DelegatePreDispatchAbortReason,
		openedSession?: HarnessSessionKernel | null,
	) => Promise<DelegateRunResult>;
}): Promise<DelegateSessionPrepOutcome> {
	const {
		adapter, req, spec, plan, mergedEnv, cwd, trimmedActorId, killGraceMs,
		resources, credentials, isAbortedOrTimedOut, buildCancelledResult,
		checkDispatchAuthority, abortPreDispatch,
	} = opts;
	const { route, args, isPersistentOar, sandboxMode, permissionMode, interactionMode, forceFreshSession } = plan;

	let effectiveReqEnv: NodeJS.ProcessEnv | undefined = req.env;
	let incomingCtxProxySock = effectiveReqEnv?.LEAF_CTX_PROXY_SOCK?.trim() || "";
	const envForceEphemeral = isEphemeralHomeForcedByEnv(adapter.baseEnv) || isEphemeralHomeForcedByEnv(mergedEnv);
	const wantEphemeral = req.ephemeralHome === true || (req.ephemeralHome === undefined && envForceEphemeral);
	// A new provider capability is issued on each turn. Resume the native
	// session file in a fresh RPC process, never the previous process.
	const canPool = !req.controlledPi && isPersistentOar && trimmedActorId && !wantEphemeral && !req.sandbox?.policy.readOnlyProjects?.length;
	const proxyKeySocket = incomingCtxProxySock || undefined;
	const explicitPort = spec.extraEnv?.PORT ?? req.env?.PORT;
	const computeRetentionKey = () => buildPersistentDelegateKey({
		actorId: trimmedActorId, provider: spec.provider, runtimeId: req.runtimeId,
		worktreeRoot: req.sandbox?.policy.worktreeRoot ?? cwd, cwd,
		sandboxMode: sandboxMode ?? "native", sandboxDriverMode: req.sandbox?.driver.mode,
		permissionMode, interactionMode, bin: spec.bin,
		model: req.model, effort: req.effort,
		...(req.subagents !== undefined ? { subagents: req.subagents } : {}),
		ctxProxyKey: req.ctxProxyKey, ctxProxySock: proxyKeySocket,
		extraArgs: route === "oar" ? args : req.extraArgs, seedHomeDir: credentials.seedHomeDir,
		reauthEpoch: req.reauthEpoch,
		credentialHash: credentials.computeCombinedHash(),
		writeScope: req.sandbox?.policy.writeScope, rwBinds: req.sandbox?.policy.rwBinds,
		roBinds: req.sandbox?.policy.roBinds, denyRead: req.sandbox?.policy.denyRead,
		denyWrite: req.sandbox?.policy.denyWrite, allowGitConfig: req.sandbox?.policy.allowGitConfig,
		allowNetwork: req.sandbox?.policy.allowNetwork,
		upstreamProxyUrl: req.sandbox?.policy.upstreamProxyUrl, noProxy: req.sandbox?.policy.noProxy,
		port: explicitPort,
		delegateAuthEnv: req.delegateAuthEnv,
	});
	const checkout = canPool ? await credentials.withCredentials(() => {
		resources.activeRetentionKey = computeRetentionKey();
		resources.checkedOutPoolEntry = adapter.persistentPool.checkoutReusable(resources.activeRetentionKey, {
			conversationId: req.conversationId, forceFreshSession,
			persistedSessionWatermark: req.persistedSessionWatermark ?? null,
		});
		if (credentials.hasCredentials && resources.checkedOutPoolEntry?.seededHome) {
			credentials.captureForHome(resources.checkedOutPoolEntry.seededHome.homeDir);
		}
		return { key: resources.activeRetentionKey, entry: resources.checkedOutPoolEntry };
	}) : null;
	let retentionKey = checkout?.key ?? null;
	const existingRetained = checkout?.entry ?? null;
	if (existingRetained) {
		resources.retainedEntry = existingRetained;
		resources.trackedChildPid = existingRetained.childPid ?? null;
		if (resources.trackedChildPid !== null && resources.trackedChildPid > 1) req.onPidTracked?.(resources.trackedChildPid);
	}

	// R4: Only start a deferred daemon capability proxy on cold runs / warm-pool misses.
	if (req.prepareColdCtxProxy && (!existingRetained || !existingRetained.retainedDaemonCtxProxy || existingRetained.retainedDaemonCtxProxy.isClosed)) {
		if (isAbortedOrTimedOut()) return { kind: "early_return", result: buildCancelledResult() };
		const envPatch = await req.prepareColdCtxProxy();
		if (envPatch && Object.keys(envPatch).length > 0) {
			effectiveReqEnv = { ...(effectiveReqEnv ?? {}), ...envPatch };
			incomingCtxProxySock = effectiveReqEnv.LEAF_CTX_PROXY_SOCK?.trim() || "";
		}
		if (isAbortedOrTimedOut()) return { kind: "early_return", result: buildCancelledResult() };
	}

	if (existingRetained) {
		resources.seededHome = existingRetained.seededHome;
		if (existingRetained.retainedDaemonCtxProxy && !existingRetained.retainedDaemonCtxProxy.isClosed) {
			resources.activeRetainedDaemonProxy = existingRetained.retainedDaemonCtxProxy;
			resources.activeRetainedDaemonProxy.setExecutionLease(req.executionLease !== undefined ? req.executionLease : parseExecutionLeaseFromEnv(mergedEnv));
			if (existingRetained.ctxProxyForwarder) {
				resources.turnForwarder = existingRetained.ctxProxyForwarder;
				if (resources.turnForwarder.getTarget() !== resources.activeRetainedDaemonProxy.socketPath) {
					resources.turnForwarder.setTarget(resources.activeRetainedDaemonProxy.socketPath);
				}
			}
		} else if (existingRetained.ctxProxyForwarder) {
			resources.turnForwarder = existingRetained.ctxProxyForwarder;
			resources.prevForwarderTarget = resources.turnForwarder.getTarget();
			if (incomingCtxProxySock) {
				resources.turnForwarder.setTarget(incomingCtxProxySock);
				resources.retargetedExistingForwarder = true;
			}
		}
		if (resources.seededHome?.mode === "persistent") req.onHomePrepared?.(resources.seededHome.homeDir, "persistent");
	} else if (retentionKey && incomingCtxProxySock) {
		if (isAbortedOrTimedOut()) return { kind: "early_return", result: buildCancelledResult() };
		const fwd = new PersistentCtxProxyForwarder(incomingCtxProxySock);
		await fwd.start();
		resources.turnForwarder = fwd;
		resources.ownsNewForwarder = true;
		if (isAbortedOrTimedOut()) return { kind: "early_return", result: buildCancelledResult() };
	}

	if (!existingRetained) {
		if (isAbortedOrTimedOut()) return { kind: "early_return", result: buildCancelledResult() };
		await credentials.withCredentials(async () => {
			// A peer may have rotated the seed while the cold proxy started.
			if (credentials.hasCredentials && retentionKey) retentionKey = resources.activeRetentionKey = computeRetentionKey();
			resources.seededHome = await prepareDelegateSeededHome({
				baseEnv: adapter.baseEnv, spec, req, trimmedActorId, seedHomeDir: credentials.seedHomeDir, wantEphemeral,
			});
			if (credentials.hasCredentials && resources.seededHome) {
				credentials.captureForHome(resources.seededHome.homeDir);
			}
		});
		if (isAbortedOrTimedOut()) return { kind: "early_return", result: buildCancelledResult() };
	}

	if (req.controlledPi) {
		if (!resources.seededHome || !req.sandbox || spec.provider !== "pi" || route !== "oar" || req.delegateAuthEnv) {
			throw new Error("Controlled Pi requires an isolated sandboxed Pi delegate");
		}
		resources.piConfig = await prepareControlledPi(resources.seededHome.homeDir, req.controlledPi);
		effectiveReqEnv = {
			...effectiveReqEnv,
			OAR_PI_AGENT_DIR: resources.piConfig.agentDir,
			PI_CODING_AGENT_DIR: resources.piConfig.agentDir,
		};
	}

	// Direct adapter calls without a sandbox bypass SandboxProcessSpawner.
	// Keep their lease with the CLI session, including warm pool checkouts.
	if (!existingRetained && !req.sandbox) {
		resources.localPorts = await prepareWorktreePorts(cwd, adapter.baseEnv, explicitPort);
	}
	const spawnerSetup = existingRetained
		? null
		: buildDelegateSpawnerAndDriver({
				baseEnv: adapter.baseEnv, spec, req: effectiveReqEnv === req.env ? req : { ...req, env: effectiveReqEnv },
				plan, seededHome: resources.seededHome, turnForwarder: resources.turnForwarder, killGraceMs, localPorts: resources.localPorts,
			});
	if (spawnerSetup) resources.getLastHandle = spawnerSetup.getLastHandle;
	if (isAbortedOrTimedOut()) return { kind: "early_return", result: buildCancelledResult() };
	// Fence eviction when retained sessions exist. On an empty pool the
	// pre-open check below already covers proxy startup and HOME setup.
	if (existingRetained || (trimmedActorId && adapter.persistentPool.size > 0)) {
		const beforeReuse = await checkDispatchAuthority();
		if (!beforeReuse.ok) return { kind: "early_return", result: await abortPreDispatch(beforeReuse.reason) };
	}

	return { kind: "ready", retentionKey, existingRetained, spawnerSetup };
}

export async function openColdDelegateSession(opts: {
	adapter: DelegateAdapter;
	req: DelegateRunRequest;
	spec: DelegateCliSpec;
	plan: HarnessExecutionPlan;
	mergedEnv: NodeJS.ProcessEnv;
	cwd: string;
	trimmedActorId: string;
	startedAt: number;
	killGraceMs: number;
	retentionKey: string | null;
	spawnerSetup: DelegateSpawnerSetup;
	resources: DelegateTurnResources;
	turnAc: AbortController;
	events: readonly DelegateEvent[];
	emit: (ev: DelegateEvent) => void;
	isAbortedOrTimedOut: () => boolean;
	buildCancelledResult: (ec?: number | null, sig?: NodeJS.Signals | null) => DelegateRunResult;
	checkDispatchAuthority: () => Promise<DelegateDispatchAuthorityResult>;
	abortPreDispatch: (
		reason: DelegatePreDispatchAbortReason,
		openedSession?: HarnessSessionKernel | null,
	) => Promise<DelegateRunResult>;
}): Promise<DelegateColdOpenOutcome> {
	const {
		adapter, req, spec, plan, mergedEnv, cwd, trimmedActorId, startedAt, killGraceMs,
		retentionKey, spawnerSetup, resources, turnAc, events, emit,
		isAbortedOrTimedOut, buildCancelledResult, checkDispatchAuthority, abortPreDispatch,
	} = opts;
	const { route, args, sandboxMode, permissionMode, interactionMode, reqConversationId } = plan;

	// Evict superseded idle warm sessions & await in-flight disposals before cold open.
	if (trimmedActorId) await adapter.persistentPool.evictIdleForActor(trimmedActorId, retentionKey ?? undefined);
	const openAc = new AbortController();
	const onOpenAbort = () => { if (!openAc.signal.aborted) openAc.abort(turnAc.signal.reason); };
	turnAc.signal.addEventListener("abort", onOpenAbort, { once: true });
	if (turnAc.signal.aborted) onOpenAbort();
	const waitOpenRetryMs = (ms: number): Promise<void> =>
		ms <= 0 || openAc.signal.aborted ? Promise.resolve()
			: new Promise<void>((r) => {
					const onAb = () => { clearTimeout(t); r(); };
					const t = setTimeout(() => { openAc.signal.removeEventListener("abort", onAb); r(); }, ms);
					t.unref?.(); openAc.signal.addEventListener("abort", onAb, { once: true });
				});
	const forwardDriverOpts = route === "agy" || route === "oar";
	const forwardedExtraArgs = route === "oar" ? (args.length > 0 ? args : undefined) : req.extraArgs;
	const openDriverOnce = () => spawnerSetup.driver.open({
		cwd,
		...(reqConversationId ? { sessionId: reqConversationId } : {}),
		...(req.sandbox?.policy.roBinds?.length ? { additionalReadOnlyDirs: req.sandbox.policy.roBinds } : {}),
		...(sandboxMode !== "read_only" && req.sandbox?.policy.rwBinds?.length ? { additionalWritableDirs: req.sandbox.policy.rwBinds } : {}),
		...(forwardDriverOpts && req.model ? { model: req.model } : {}),
		...(forwardDriverOpts && req.effort ? { effort: req.effort as HarnessEffort } : {}),
		...(forwardDriverOpts && permissionMode ? { permissionMode } : {}),
		...(sandboxMode ? { sandboxMode } : {}),
		...(forwardDriverOpts && req.subagents !== undefined ? { subagents: req.subagents } : {}),
		...(forwardDriverOpts ? { interactionMode } : {}),
		...(forwardDriverOpts && forwardedExtraArgs ? { extraArgs: forwardedExtraArgs } : {}),
		...(resources.seededHome?.agyProfileDir ? { agyProfileDir: resources.seededHome.agyProfileDir } : {}),
		...(spawnerSetup.openEnv ? { env: spawnerSetup.openEnv } : {}),
		...(resources.piConfig ? {
			bundledPi: { socketPath: req.controlledPi?.socketPath },
			env: { OAR_PI_AGENT_DIR: resources.piConfig.agentDir, PI_CODING_AGENT_DIR: resources.piConfig.agentDir },
		} : {}),
		spawner: spawnerSetup.spawner, signal: openAc.signal,
		onChildSpawn: ({ pid, args: spawnedArgs }) => {
			spawnerSetup.setActualSpawnedArgs(spawnedArgs);
			if (typeof pid === "number" && Number.isInteger(pid) && pid > 1) {
				resources.trackedChildPid = pid;
				if (resources.retainedEntry) resources.retainedEntry.childPid = pid;
				req.onPidTracked?.(pid);
				void req.onSpawn?.(pid);
			}
		},
	});
	let spi: Awaited<ReturnType<HarnessDriver["open"]>>;
	try {
		try {
			const beforeFirstOpenAuth = await checkDispatchAuthority();
			if (!beforeFirstOpenAuth.ok) return { kind: "early_return", result: await abortPreDispatch(beforeFirstOpenAuth.reason) };
			spi = await openDriverOnce();
		} catch (firstOpenErr) {
			if (!isAbortedOrTimedOut() && reqConversationId && isCodexSessionInUseErr(firstOpenErr)) {
				if (trimmedActorId) await adapter.persistentPool.evictIdleForActorProvider(trimmedActorId, spec.provider, retentionKey ?? undefined);
				const parsedDelay = mergedEnv.LEAF_SESSION_IN_USE_RETRY_DELAY_MS?.trim() ? Number.parseInt(mergedEnv.LEAF_SESSION_IN_USE_RETRY_DELAY_MS.trim(), 10) : Number.NaN;
				await waitOpenRetryMs(Number.isFinite(parsedDelay) && parsedDelay >= 0 ? Math.min(10_000, parsedDelay) : 350);
				if (isAbortedOrTimedOut()) {
					await resources.getLastHandle()?.cleanup().catch(() => {});
					const c = resources.getLastHandle()?.child;
					return { kind: "early_return", result: buildCancelledResult(c?.exitCode ?? null, c?.signalCode ?? "SIGTERM") };
				}
				const beforeRetryOpenAuth = await checkDispatchAuthority();
				if (!beforeRetryOpenAuth.ok) {
					await resources.getLastHandle()?.cleanup().catch(() => {});
					return { kind: "early_return", result: await abortPreDispatch(beforeRetryOpenAuth.reason) };
				}
				spi = await openDriverOnce();
			} else throw firstOpenErr;
		}
	} catch (openErr) {
		if (isAbortedOrTimedOut()) {
			await resources.getLastHandle()?.cleanup().catch(() => {});
			const c = resources.getLastHandle()?.child;
			return { kind: "early_return", result: buildCancelledResult(c?.exitCode ?? null, c?.signalCode ?? "SIGTERM") };
		}
		const errRec = openErr && typeof openErr === "object" ? (openErr as { name?: unknown; code?: unknown; reason?: unknown }) : null;
		const unresumableReason = typeof errRec?.reason === "string" && (
			errRec.reason === "archived" ||
			errRec.reason === "not_listed" ||
			errRec.reason === "other_cwd" ||
			errRec.reason === "cwd_unreported" ||
			errRec.reason === "listing_unavailable"
		);
		const recoverable =
			isCodexSessionInUseErr(openErr) ||
			errRec?.name === "SessionNotFoundError" ||
			errRec?.code === "session_not_found" ||
			errRec?.code === "session_resume_unavailable" ||
			(errRec?.name === "SessionUnavailableError" && unresumableReason);
		if (reqConversationId && recoverable) {
			const msg = openErr instanceof Error ? openErr.message : String(openErr);
			const errCode = typeof errRec?.code === "string" ? errRec.code : undefined;
			const durationMs = Date.now() - startedAt;
			emit({ type: "error", message: msg, ...(errCode ? { code: errCode } : {}), ts: Date.now() });
			emit({ type: "exit", exitCode: 1, signal: null, timedOut: false, aborted: false, durationMs, ts: Date.now() });
			return {
				kind: "early_return",
				result: {
					provider: spec.provider, command: spec.bin, args: spawnerSetup.getActualSpawnedArgs() ?? args,
					exitCode: 1, signal: null, timedOut: false, aborted: false, durationMs, text: "",
					error: msg, stderr: msg, events: [...events], artifacts: [],
				},
			};
		}
		throw openErr;
	} finally {
		turnAc.signal.removeEventListener("abort", onOpenAbort);
	}
	return { kind: "opened", session: createHarnessSession(spi, { cwd, cancelGraceMs: killGraceMs, readTranscript: spawnerSetup.readTranscript }) };
}
