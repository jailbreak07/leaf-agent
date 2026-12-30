// Execd delegate RPC runner & thin DelegateAdapter routed through @leaf/harness
// (HarnessDriverRegistry + resolveHarnessExecutionPlan + createHarnessDriverForPlan)
// backed by SandboxProcessSpawner / LocalProcessSpawner and PersistentDelegateSessionPool.

import { prepareControlledPi } from "../controlled-pi.ts";
import { resolveDelegatePlan, formatExpectedEffectiveModel, clearExecutionLeaseBestEffort, mapUsage } from "./plan.ts";
import { buildDelegateSpawnerAndDriver } from "./sandbox.ts";
import { BoundedTextBuffer, createDelegateStreamCollector, resolveWritableDeliverablesRoots, createTurnDeliverablesTracker, DEFAULT_MAX_DELEGATE_DELTA_CHARS } from "./stream.ts";
export interface DelegateAdapterOptions {
	readonly onOrphanWorkDirEvict?: (entry: RetainedDelegateSession) => Promise<void> | void;
}

import { prepareDelegateSeededHome, resetTurnForwarderTarget, computeDelegateForceSealWaitMs, finalizeDelegateTurnCleanup, isCodexSessionInUseErr, assembleDelegateText, validateRpcPayload } from "./lifecycle.ts";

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
import { ensureAccessibleChildTmpEnv, SandboxUnavailableError, sanitizeSandboxChildEnv, type SandboxPolicy } from "../../sandbox/driver.ts";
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
import type { DelegateAdapter } from "./impl.ts";

export async function runDelegate(adapter: DelegateAdapter, req: DelegateRunRequest): Promise<DelegateRunResult> {
		const mergedEnv: NodeJS.ProcessEnv = { ...adapter.baseEnv, ...(req.env ?? {}) };
		const spec = resolveDelegateSpec(req.provider, mergedEnv, req.customSpec, adapter.registry);
		assertSupportedDelegateTransport(req.transport ?? spec.transport);
		const cwd = path.resolve(req.cwd);
		if (!fs.existsSync(cwd)) throw new Error(`Delegate working directory does not exist: ${cwd}`);

		const { plan } = resolveDelegatePlan(spec, req, mergedEnv, cwd);
		if (req.expectedEffectiveModel !== undefined) {
			const actualModel = formatExpectedEffectiveModel(plan.effectiveModel);
			if (actualModel !== req.expectedEffectiveModel) {
				throw new Error(`MODEL_PLAN_MISMATCH: delegate "${spec.provider}" resolved effective model ${JSON.stringify(actualModel)} which disagrees with admitted expectedEffectiveModel ${JSON.stringify(req.expectedEffectiveModel)}`);
			}
		}
		const { route, args, isPersistentOar, sandboxMode, permissionMode, interactionMode, reqConversationId, forceFreshSession } = plan;

		const startedAt = Date.now();
		if (req.signal?.aborted) {
			const events: DelegateEvent[] = [
				{ type: "start", provider: spec.provider, command: spec.bin, args, ts: startedAt },
				{ type: "exit", exitCode: null, signal: "SIGTERM", timedOut: false, aborted: true, durationMs: 0, ts: Date.now() },
			];
			for (const ev of events) req.onEvent?.(ev);
			return { provider: spec.provider, command: spec.bin, args, exitCode: null, signal: "SIGTERM", timedOut: false, aborted: true, durationMs: 0, text: "", stderr: "", events, artifacts: [] };
		}

		const seedHomeDir = req.controlledPi ? undefined : req.seedHomeDir?.trim() || mergedEnv[`${providerEnvPrefix(req.provider)}_SEED_HOME`]?.trim();
		const credentials = seedHomeDir ? {
			seedHomeDir, slotId: req.runtimeId?.trim() || spec.provider,
			dbPath: resolveSlotCredentialLockBase({ env: adapter.baseEnv, seedHomeDir }),
			agentType: spec.provider, env: adapter.baseEnv, credentialSyncPaths: req.credentialSyncPaths,
		} : null;
		const withCredentials = async <T>(run: () => T | Promise<T>): Promise<T> =>
			credentials ? withSlotCredentialLock(credentials.dbPath, credentials.slotId, run) : run();
		let writeback: ReturnType<typeof captureSlotCredentialTurn> | undefined;
		let credentialsWritten = false;
		let credentialWritebackResult: WritebackSlotCredentialsResult | undefined;
		let credentialWritebackFailure: CredentialWritebackFailure | undefined;
		let seededHome: SeededHomeHandle | null = null;
		let piConfig: Awaited<ReturnType<typeof prepareControlledPi>> | undefined;
		let emitCredentialWritebackEvent: ((failure: CredentialWritebackFailure) => void) | null = null;
		let credentialWritebackEventEmitted = false;
		let markCredentialWritebackFailureOnState: () => void = () => {};
		const runCredentialWriteback = async (
			publish: ReturnType<typeof captureSlotCredentialTurn>,
		): Promise<WritebackSlotCredentialsResult> => {
			return await publish().catch(credentialWritebackResultFromError);
		};
		const finishCredentials = async () => {
			if (!writeback) return;
			const publish = writeback;
			writeback = undefined;
			const results = [await runCredentialWriteback(publish)];
			if (hasFatalWritebackErrors(results[0])) results.push(await runCredentialWriteback(publish));
			const last = results[results.length - 1]!;
			const writtenFiles = [...new Set(results.flatMap((result) => result.writtenFiles))];
			credentialWritebackResult = {
				writtenFiles,
				skippedFiles: last.skippedFiles,
				errors: last.errors,
			};
			credentialsWritten ||= writtenFiles.length > 0;
			if (hasFatalWritebackErrors(credentialWritebackResult)) {
				credentialWritebackFailure = createCredentialWritebackFailure(credentialWritebackResult, results.length);
				seededHome?.retainCredentialWritebackFailure?.(credentialWritebackResult, results.length);
				markCredentialWritebackFailureOnState();
			}
		};
		const settleCredentialWritebackFailure = async (): Promise<void> => {
			if (!credentialWritebackFailure) return;
			if (seededHome) {
				// Quarantine the HOME before returning the RPC result so the returned metadata and
				// stream event contain the durable path. Cleanup is idempotent afterwards.
				await seededHome.cleanup().catch(() => {});
				if (seededHome.credentialWritebackFailure) {
					credentialWritebackFailure = seededHome.credentialWritebackFailure;
				}
			}
			if (!credentialWritebackEventEmitted) {
				credentialWritebackEventEmitted = true;
				if (emitCredentialWritebackEvent) emitCredentialWritebackEvent(credentialWritebackFailure);
				else req.onEvent?.({ type: "credential_writeback", failure: credentialWritebackFailure, ts: Date.now() });
			}
		};
		let retainedEntry: RetainedDelegateSession | null = null;
		let localPorts: WorktreePorts | undefined;
		let retainSessionAfterTurn = false;
		let checkedOutPoolEntry: RetainedDelegateSession | null = null;
		let poolEntrySettled = false;
		let checkedBackIn = false;
		let activeRetentionKey: string | null = null;
		let turnForwarder: PersistentCtxProxyForwarder | null = null;
		let ownsNewForwarder = false;
		let prevForwarderTarget: string | null = null;
		let retargetedExistingForwarder = false;
		let activeRetainedDaemonProxy: WorkerCapabilityProxy | null = null;
		let newlyRetainedDaemonProxy: WorkerCapabilityProxy | null = null;
		let getLastHandle: () => SpawnedProcessHandle | null = () => null;
		let trackedChildPid: number | null = null;
		// OAR reports onChildSpawn (or reuses a retained PID). Stream-JSON
		// drivers such as agy expose the child through the spawner handle.
		const activity = monitorSilentTools(
			() => trackedChildPid ?? getLastHandle()?.pid ?? null,
			ev => req.onEvent?.(ev),
			req.sandbox?.driver.mode === "strict" && process.platform === "linux",
			req.stalledToolTimeoutMs,
		);
		let activeSession: HarnessSessionKernel | null = null;
		let timeoutHandle: NodeJS.Timeout | undefined;
		const stopTurnTimers = () => {
			activity.dispose();
			if (timeoutHandle) { clearTimeout(timeoutHandle); timeoutHandle = undefined; }
		};
		let removeCallerAbortListener: (() => void) | null = null;
		const killGraceMs = req.killGraceMs ?? 1_000;

		try {
			const deliverablesTracker = createTurnDeliverablesTracker(req, cwd, sandboxMode === "read_only");
			const effectiveRunId = req.runId?.trim() || `delrun-${crypto.randomUUID().slice(0, 12)}`;
			const collector = createDelegateStreamCollector({
				inputId: effectiveRunId,
				provider: spec.provider,
				initialConversationId: reqConversationId, mergedEnv, onEvent: req.onEvent,
				onToolStarted: (ev) => { activity.start(ev.callId, ev.toolName, ev.input); deliverablesTracker.onToolStarted(ev); },
				onToolUpdated: (ev) => { activity.update(ev.callId); deliverablesTracker.onToolUpdated(ev); },
				onToolEnded: (ev) => { activity.end(ev.callId); deliverablesTracker.onToolEnded(ev); },
				maxDeltaChars: req.maxDeltaChars, maxStderrChars: req.maxStderrChars,
			});
			const { state, emit } = collector;
			emitCredentialWritebackEvent = (failure) => emit({ type: "credential_writeback", failure, ts: Date.now() });
			markCredentialWritebackFailureOnState = () => {
				if (!credentialWritebackFailure) return;
				if (state.exitCode === null || state.exitCode === 0) {
					state.exitCode = 1;
					state.exitSignal = null;
				}
			};
			let timedOut = false, aborted = false, emittedStart = false;
			const emitStartOnce = () => { if (!emittedStart) { emittedStart = true; emit({ type: "start", provider: spec.provider, command: spec.bin, args, ts: startedAt }); } };

			// R1: Attach abort & timeout listeners BEFORE async prep.
			const turnAc = new AbortController();
			const onCallerAbort = () => { aborted = true; if (!turnAc.signal.aborted) turnAc.abort(req.signal?.reason ?? "aborted"); };
			if (req.signal) {
				if (req.signal.aborted) onCallerAbort();
				else { req.signal.addEventListener("abort", onCallerAbort, { once: true }); removeCallerAbortListener = () => req.signal?.removeEventListener("abort", onCallerAbort); }
			}
			if (req.timeoutMs !== undefined && req.timeoutMs > 0) {
				timeoutHandle = setTimeout(() => { timedOut = true; if (!turnAc.signal.aborted) turnAc.abort("timeout"); }, req.timeoutMs);
				timeoutHandle.unref?.();
			}
			const isAbortedOrTimedOut = (): boolean => aborted || timedOut || Boolean(req.signal?.aborted) || turnAc.signal.aborted;
			const buildCancelledResult = (ec: number | null = null, sig: NodeJS.Signals | null = "SIGTERM"): DelegateRunResult => {
				emitStartOnce();
				const durationMs = Date.now() - startedAt;
				const effectiveAborted = aborted || Boolean(req.signal?.aborted) || !timedOut;
				emit({ type: "exit", exitCode: ec, signal: sig, timedOut, aborted: effectiveAborted, durationMs, ts: Date.now() });
				return {
					provider: spec.provider, command: spec.bin, args, exitCode: ec, signal: sig, timedOut, aborted: effectiveAborted, durationMs, text: "",
					...(state.conversationId !== undefined ? { conversationId: state.conversationId, sessionId: state.conversationId } : {}),
					...(seededHome?.mode === "ephemeral" ? { ephemeralHomeDir: seededHome.homeDir } : {}),
					...(seededHome?.mode === "persistent" ? { persistentHomeDir: seededHome.homeDir } : {}),
					stderr: state.stderrBuffer.toString(), events: state.events, artifacts: [],
				};
			};

			const trimmedActorId = req.actorId?.trim() || "";
			const fallbackKernelSockPath = mergedEnv.LEAF_KERNEL_SOCK?.trim() || null;
			const checkDispatchAuthority = async (): Promise<
				{ readonly ok: true } | { readonly ok: false; readonly reason: DelegatePreDispatchAbortReason }
			> => {
				if (req.verifyDispatchAuthority) {
					const cbRes = req.verifyDispatchAuthority();
					if (!cbRes.ok) return cbRes;
				}
				return await verifyDelegateDispatchAuthority({
					actorId: trimmedActorId,
					guard: req.dispatchGuard,
					fallbackKernelSockPath,
					env: adapter.baseEnv,
				});
			};
			const abortPreDispatch = async (
				reason: DelegatePreDispatchAbortReason,
				openedSession?: HarnessSessionKernel | null,
			): Promise<DelegateRunResult> => {
				clearExecutionLeaseBestEffort(activeRetainedDaemonProxy);
				activeRetainedDaemonProxy = null;
				if (checkedOutPoolEntry && !poolEntrySettled) {
					await finishCredentials();
					if (reason === "context_compacted_conflict" && activeRetentionKey) {
						await adapter.persistentPool.releaseKey(activeRetentionKey, checkedOutPoolEntry).catch(() => {});
					} else {
						adapter.persistentPool.checkin(checkedOutPoolEntry);
						checkedBackIn = true;
					}
					poolEntrySettled = true;
				} else if (openedSession && !openedSession.isSealed) {
					await openedSession.seal({ reason }).catch(() => {});
				}
				const cancelled = buildCancelledResult();
				return { ...cancelled, error: reason, preDispatchAbortReason: reason };
			};
			const initialAuth = await checkDispatchAuthority();
			if (!initialAuth.ok) return await abortPreDispatch(initialAuth.reason);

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
				extraArgs: route === "oar" ? args : req.extraArgs, seedHomeDir,
				reauthEpoch: req.reauthEpoch,
				credentialHash: credentials ? computeSlotCredentialCombinedHash(credentials.seedHomeDir, credentials) : null,
				writeScope: req.sandbox?.policy.writeScope, rwBinds: req.sandbox?.policy.rwBinds,
				roBinds: req.sandbox?.policy.roBinds, denyRead: req.sandbox?.policy.denyRead,
				denyWrite: req.sandbox?.policy.denyWrite, allowGitConfig: req.sandbox?.policy.allowGitConfig,
				allowNetwork: req.sandbox?.policy.allowNetwork,
				upstreamProxyUrl: req.sandbox?.policy.upstreamProxyUrl, noProxy: req.sandbox?.policy.noProxy,
				port: explicitPort,
				delegateAuthEnv: req.delegateAuthEnv,
			});
			const checkout = canPool ? await withCredentials(() => {
				activeRetentionKey = computeRetentionKey();
				checkedOutPoolEntry = adapter.persistentPool.checkoutReusable(activeRetentionKey, {
					conversationId: req.conversationId, forceFreshSession,
					persistedSessionWatermark: req.persistedSessionWatermark ?? null,
				});
				if (credentials && checkedOutPoolEntry?.seededHome) {
					writeback = captureSlotCredentialTurn({ ...credentials, actorHomeDir: checkedOutPoolEntry.seededHome.homeDir });
				}
				return { key: activeRetentionKey, entry: checkedOutPoolEntry };
			}) : null;
			let retentionKey = checkout?.key ?? null;
			const existingRetained = checkout?.entry ?? null;
			if (existingRetained) {
				retainedEntry = existingRetained; trackedChildPid = existingRetained.childPid ?? null;
				if (trackedChildPid !== null && trackedChildPid > 1) req.onPidTracked?.(trackedChildPid);
			}

			// R4: Only start a deferred daemon capability proxy on cold runs / warm-pool misses.
			if (req.prepareColdCtxProxy && (!existingRetained || !existingRetained.retainedDaemonCtxProxy || existingRetained.retainedDaemonCtxProxy.isClosed)) {
				if (isAbortedOrTimedOut()) return buildCancelledResult();
				const envPatch = await req.prepareColdCtxProxy();
				if (envPatch && Object.keys(envPatch).length > 0) {
					effectiveReqEnv = { ...(effectiveReqEnv ?? {}), ...envPatch };
					incomingCtxProxySock = effectiveReqEnv.LEAF_CTX_PROXY_SOCK?.trim() || "";
				}
				if (isAbortedOrTimedOut()) return buildCancelledResult();
			}

			if (existingRetained) {
				seededHome = existingRetained.seededHome;
				if (existingRetained.retainedDaemonCtxProxy && !existingRetained.retainedDaemonCtxProxy.isClosed) {
					activeRetainedDaemonProxy = existingRetained.retainedDaemonCtxProxy;
					activeRetainedDaemonProxy.setExecutionLease(req.executionLease !== undefined ? req.executionLease : parseExecutionLeaseFromEnv(mergedEnv));
					if (existingRetained.ctxProxyForwarder) {
						turnForwarder = existingRetained.ctxProxyForwarder;
						if (turnForwarder.getTarget() !== activeRetainedDaemonProxy.socketPath) turnForwarder.setTarget(activeRetainedDaemonProxy.socketPath);
					}
				} else if (existingRetained.ctxProxyForwarder) {
					turnForwarder = existingRetained.ctxProxyForwarder;
					prevForwarderTarget = turnForwarder.getTarget();
					if (incomingCtxProxySock) { turnForwarder.setTarget(incomingCtxProxySock); retargetedExistingForwarder = true; }
				}
				if (seededHome?.mode === "persistent") req.onHomePrepared?.(seededHome.homeDir, "persistent");
			} else if (retentionKey && incomingCtxProxySock) {
				if (isAbortedOrTimedOut()) return buildCancelledResult();
				const fwd = new PersistentCtxProxyForwarder(incomingCtxProxySock);
				await fwd.start(); turnForwarder = fwd; ownsNewForwarder = true;
				if (isAbortedOrTimedOut()) return buildCancelledResult();
			}

			if (!existingRetained) {
				if (isAbortedOrTimedOut()) return buildCancelledResult();
				await withCredentials(async () => {
					// A peer may have rotated the seed while the cold proxy started.
					if (credentials && retentionKey) retentionKey = activeRetentionKey = computeRetentionKey();
					seededHome = await prepareDelegateSeededHome({ baseEnv: adapter.baseEnv, spec, req, trimmedActorId, seedHomeDir, wantEphemeral });
					if (credentials && seededHome) {
						writeback = captureSlotCredentialTurn({ ...credentials, actorHomeDir: seededHome.homeDir });
					}
				});
				if (isAbortedOrTimedOut()) return buildCancelledResult();
			}

			if (req.controlledPi) {
				if (!seededHome || !req.sandbox || spec.provider !== "pi" || route !== "oar" || req.delegateAuthEnv) {
					throw new Error("Controlled Pi requires an isolated sandboxed Pi delegate");
				}
				piConfig = await prepareControlledPi(seededHome.homeDir, req.controlledPi);
				effectiveReqEnv = { ...effectiveReqEnv, OAR_PI_AGENT_DIR: piConfig.agentDir, PI_CODING_AGENT_DIR: piConfig.agentDir };
			}

			// Direct adapter calls without a sandbox bypass SandboxProcessSpawner.
			// Keep their lease with the CLI session, including warm pool checkouts.
			if (!existingRetained && !req.sandbox) {
				localPorts = await prepareWorktreePorts(cwd, adapter.baseEnv, explicitPort);
			}
			const spawnerSetup = existingRetained
				? null
				: buildDelegateSpawnerAndDriver({
						baseEnv: adapter.baseEnv, spec, req: effectiveReqEnv === req.env ? req : { ...req, env: effectiveReqEnv },
						plan, seededHome, turnForwarder, killGraceMs, localPorts,
					});
			if (spawnerSetup) getLastHandle = spawnerSetup.getLastHandle;
			if (isAbortedOrTimedOut()) return buildCancelledResult();
			// Fence eviction when retained sessions exist. On an empty pool the
			// pre-open check below already covers proxy startup and HOME setup.
			if (existingRetained || (trimmedActorId && adapter.persistentPool.size > 0)) {
				const beforeReuse = await checkDispatchAuthority();
				if (!beforeReuse.ok) return await abortPreDispatch(beforeReuse.reason);
			}
			emitStartOnce();

			let session: HarnessSessionKernel;
			if (existingRetained) {
				session = existingRetained.session;
				state.conversationId = session.externalSessionId ?? state.conversationId;
			} else {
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
				const openDriverOnce = () => spawnerSetup!.driver.open({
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
					...(seededHome?.agyProfileDir ? { agyProfileDir: seededHome.agyProfileDir } : {}),
					...(spawnerSetup!.openEnv ? { env: spawnerSetup!.openEnv } : {}),
					...(piConfig ? {
						bundledPi: { socketPath: req.controlledPi?.socketPath },
						env: { OAR_PI_AGENT_DIR: piConfig.agentDir, PI_CODING_AGENT_DIR: piConfig.agentDir },
					} : {}),
					spawner: spawnerSetup!.spawner, signal: openAc.signal,
					onChildSpawn: ({ pid, args: spawnedArgs }) => {
						spawnerSetup!.setActualSpawnedArgs(spawnedArgs);
						if (typeof pid === "number" && Number.isInteger(pid) && pid > 1) {
							trackedChildPid = pid;
							if (retainedEntry) retainedEntry.childPid = pid;
							req.onPidTracked?.(pid);
							void req.onSpawn?.(pid);
						}
					},
				});
				let spi: Awaited<ReturnType<HarnessDriver["open"]>>;
				try {
					try {
						const beforeFirstOpenAuth = await checkDispatchAuthority();
						if (!beforeFirstOpenAuth.ok) return await abortPreDispatch(beforeFirstOpenAuth.reason);
						spi = await openDriverOnce();
					} catch (firstOpenErr) {
						if (!isAbortedOrTimedOut() && reqConversationId && isCodexSessionInUseErr(firstOpenErr)) {
							if (trimmedActorId) await adapter.persistentPool.evictIdleForActorProvider(trimmedActorId, spec.provider, retentionKey ?? undefined);
							const parsedDelay = mergedEnv.LEAF_SESSION_IN_USE_RETRY_DELAY_MS?.trim() ? Number.parseInt(mergedEnv.LEAF_SESSION_IN_USE_RETRY_DELAY_MS.trim(), 10) : Number.NaN;
							await waitOpenRetryMs(Number.isFinite(parsedDelay) && parsedDelay >= 0 ? Math.min(10_000, parsedDelay) : 350);
							if (isAbortedOrTimedOut()) {
								await getLastHandle()?.cleanup().catch(() => {});
								const c = getLastHandle()?.child;
								return buildCancelledResult(c?.exitCode ?? null, c?.signalCode ?? "SIGTERM");
							}
							const beforeRetryOpenAuth = await checkDispatchAuthority();
							if (!beforeRetryOpenAuth.ok) {
								await getLastHandle()?.cleanup().catch(() => {});
								return await abortPreDispatch(beforeRetryOpenAuth.reason);
							}
							spi = await openDriverOnce();
						} else throw firstOpenErr;
					}
				} catch (openErr) {
					if (isAbortedOrTimedOut()) {
						await getLastHandle()?.cleanup().catch(() => {});
						const c = getLastHandle()?.child;
						return buildCancelledResult(c?.exitCode ?? null, c?.signalCode ?? "SIGTERM");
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
						return { provider: spec.provider, command: spec.bin, args: spawnerSetup?.getActualSpawnedArgs() ?? args, exitCode: 1, signal: null, timedOut: false, aborted: false, durationMs, text: "", error: msg, stderr: msg, events: [...state.events], artifacts: [] };
					}
					throw openErr;
				} finally {
					turnAc.signal.removeEventListener("abort", onOpenAbort);
				}
				session = createHarnessSession(spi, { cwd, cancelGraceMs: killGraceMs });
			}
			activeSession = session;
			using uploads = await oarUploadImages(session.driverId, req.imageUrls, mergedEnv, cwd, req.sandbox?.policy, turnAc.signal);

			if (isAbortedOrTimedOut()) {
				if (existingRetained && retentionKey) {
					clearExecutionLeaseBestEffort(activeRetainedDaemonProxy);
					activeRetainedDaemonProxy = null;
					await adapter.persistentPool.releaseKey(retentionKey, existingRetained).catch(() => {});
					poolEntrySettled = true;
				} else await session.seal({ reason: aborted ? "abort" : "timeout" }).catch(() => {});
				return buildCancelledResult();
			}
			const prePromptAuth = await checkDispatchAuthority();
			if (!prePromptAuth.ok) {
				return await abortPreDispatch(prePromptAuth.reason, existingRetained ? null : session);
			}

			if (!session.capabilities?.spawnsPerTurn && !session.capabilities?.spawnsLazilyOnPrompt) {
				const readyAtMs = Date.now();
				emit({ type: "session_ready", readyAtMs, measured: true, ts: readyAtMs });
			}
			const subscribeAfterSeq = existingRetained ? session.status().seq : 0;
			const rawPreTurnUsage = existingRetained ? session.usage().value.withChildren : null;
			const preTurnUsage = rawPreTurnUsage ? { ...rawPreTurnUsage } : null;
			let capturedTerminalUsage: UsageSnapshot | undefined;
			let turnEnded = false;
			let resolveTurnEndedRaw!: () => void;
			const turnEndedPromise = new Promise<void>((r) => { resolveTurnEndedRaw = r; });
			const resolveTurnEnded = () => { if (!turnEnded) { turnEnded = true; resolveTurnEndedRaw(); } };
			// Stream only. A terminal frame can arrive while prompt() is still pending.
			// Synthetic drain/abort resolutions must never look like actual terminal frames.
			const reportPhase = (phase: Extract<DelegateEvent, { type: "runtime_phase" }>["phase"]) => {
				if (!isPersistentOar) return;
				try {
					req.onEvent?.({ type: "runtime_phase", phase, driver: session.driverId, ts: Date.now() });
				} catch { /* Diagnostics cannot prevent prompt dispatch or teardown. */ }
			};
			const unsub = collector.attachSession(session, subscribeAfterSeq, phase => {
				resolveTurnEnded();
				reportPhase(phase);
			});
			let unsubbed = false;
			const safeUnsub = () => { if (!unsubbed) { unsubbed = true; unsub(); } };

			// Bounded post-abort drain aligned with OAR disposeTimeoutMs + launcher kill grace so child trees die before HOME/lease cleanup.
			let abortGraceTimer: NodeJS.Timeout | undefined;
			let forceAbortDrained = false, promptAndTurnCompleted = false;
			const forceSealWaitMs = computeDelegateForceSealWaitMs(killGraceMs, isPersistentOar);
			const sealSession = async (reason: string, force = false) => {
				const closing = session.seal({ reason }).catch(() => {});
				const drained = await waitForActiveDelegateDrain([closing], forceSealWaitMs);
				if (force || !drained) {
					const handle = getLastHandle();
					if (handle) {
						await handle.killTree(Math.min(250, killGraceMs)).catch(() => {});
					} else if (!session.isSealed && trackedChildPid !== null && trackedChildPid > 1) {
						killProcessGroupBestEffort(trackedChildPid, "SIGKILL", process.platform !== "win32");
					}
				}
				// OAR has its own bounded disposal and verified launcher sweep. An
				// outer timeout cannot release the workspace while that is in flight.
				if (!drained && req.dispatchGuard) await closing;
			};
			let resolveForceDrainRaw!: () => void;
			const forceDrainPromise = new Promise<void>((r) => { resolveForceDrainRaw = r; });
			const clearAbortGraceTimer = () => { if (abortGraceTimer) { clearTimeout(abortGraceTimer); abortGraceTimer = undefined; } };
			const triggerForceTeardown = () => {
				if (promptAndTurnCompleted || forceAbortDrained) return;
				forceAbortDrained = true;
				void sealSession(aborted ? "abort" : timedOut ? "timeout" : "stop", true).finally(() => {
					if (state.exitCode === null && state.exitSignal === null) state.exitSignal = "SIGTERM";
					resolveTurnEnded(); resolveForceDrainRaw();
				});
			};
			const onTurnAbort = () => {
				clearExecutionLeaseBestEffort(activeRetainedDaemonProxy);
				void Promise.resolve().then(() => session.abort("stop")).catch(() => {});
				if (!abortGraceTimer && !promptAndTurnCompleted) {
					abortGraceTimer = setTimeout(() => { abortGraceTimer = undefined; triggerForceTeardown(); }, Math.max(100, killGraceMs));
					abortGraceTimer.unref?.();
				}
			};
			turnAc.signal.addEventListener("abort", onTurnAbort, { once: true });
			if (turnAc.signal.aborted) onTurnAbort();

			let fullStderr = "";
			let turnSucceededCleanly = false;
			let reclaimAgyChild: SpawnedProcessHandle["child"] | undefined;
			try {
				reportPhase("prompt_pending");
				if (activatesTurnContextOnPrompt(session.driverId)) {
					collector.activateContext();
				}
				req.onSessionReady?.(async (inputId, text) => {
					const runId = effectiveRunId;
					if (turnEnded || turnAc.signal.aborted || promptAndTurnCompleted || unsubbed) {
						return { runId, ok: false, code: "no_active_turn" };
					}
					const { ok, code, requestId } = await session.steer({ inputId, text });
					return { runId, ok, code, requestId };
				});
				const rawPromptPromise = session.prompt({
					inputId: effectiveRunId, signal: turnAc.signal, ...uploads.prompt(req.prompt),
				});
				void rawPromptPromise.catch(() => {});
				const promptOutcome = await Promise.race([
					rawPromptPromise.then((res) => ({ kind: "prompt" as const, res })),
					forceDrainPromise.then(() => ({ kind: "forced" as const })),
				]);
				if (promptOutcome.kind === "prompt") {
					reportPhase("prompt_settled");
					if (!promptOutcome.res.ok) {
						if (promptOutcome.res.failure) collector.recordStructuredFailure(promptOutcome.res.failure);
						const fatalErr = spawnerSetup?.sandboxSpawner?.lastSpawnError;
						if (fatalErr instanceof WriteScopeViolationError || fatalErr instanceof SandboxUnavailableError) throw fatalErr;
						resolveTurnEnded();
					} else if (route === "agy") {
						const stdin = getLastHandle()?.child.stdin;
						if (stdin && !stdin.writableEnded) stdin.end();
					}
					await Promise.race([turnEndedPromise, forceDrainPromise]);
				}
				promptAndTurnCompleted = true;
				clearAbortGraceTimer();

				const child = getLastHandle()?.child;
				const sessionExited = session.status().value.state === "exited" || session.isSealed;
				if (!isPersistentOar && child && child.exitCode === null && child.signalCode === null) {
					await new Promise<void>((r) => { const t = setTimeout(r, 1_000); t.unref?.(); child.once("close", () => { clearTimeout(t); r(); }); });
				}
				if (child) {
					if (state.exitCode === null && child.exitCode !== null) state.exitCode = child.exitCode;
					if (state.exitSignal === null && child.signalCode !== null) state.exitSignal = child.signalCode;
				}
				if (isPersistentOar && state.exitCode === null && state.turnOutcome === "completed" && !aborted && !timedOut && !forceAbortDrained) state.exitCode = 0;

				// R8-P1: Capture immutable usage snapshot and detach listeners BEFORE publishing back to persistentPool.
				stopTurnTimers();
				turnAc.signal.removeEventListener("abort", onTurnAbort);
				safeUnsub();
				if (state.sawUsage) {
					const usageWithChildren = session.usage().value.withChildren;
					capturedTerminalUsage = usageWithChildren ? { ...usageWithChildren } : undefined;
				}

				// Compute cancellation/failure/stderr account_fatal BEFORE deciding retention.
				if (route === "mock" && state.exitCode === null && state.turnOutcome === "completed" && !aborted && !timedOut) state.exitCode = 0;
				const turnCancelled = aborted || (!timedOut && state.turnOutcome === "cancelled") || timedOut || forceAbortDrained;
				const turnFailed = state.accountFatal !== undefined || (!turnCancelled && (state.sawTurnFailed || state.turnOutcome === "failed" || Boolean(state.errorMessage?.trim())));
				if (turnFailed && (state.exitCode === 0 || (state.exitCode === null && state.exitSignal === null))) state.exitCode = 1;
				fullStderr = state.stderrBuffer.toString();
				if (!turnCancelled && (state.exitCode !== 0 || (isPersistentOar && fullStderr.length > 0)) && !state.accountFatal) {
					const sf = detectStderrAccountFatal(fullStderr, { env: mergedEnv });
					if (sf) {
						state.accountFatal = sf; emit({ type: "account_fatal", ...sf, ts: Date.now() });
						if (state.exitCode === 0 || (state.exitCode === null && state.exitSignal === null)) state.exitCode = 1;
					}
				}

				const cleanTurn = !turnCancelled && !turnFailed && !state.accountFatal && state.exitSignal === null;
				if (route === "agy" && cleanTurn && state.hasCleanAgyResult && !state.structuredFailure &&
					promptOutcome.kind === "prompt" && promptOutcome.res.ok && state.exitCode === null &&
					child && !child.killed && !sessionExited) {
					reclaimAgyChild = child;
				}
				turnSucceededCleanly = cleanTurn && state.exitCode === 0;
				// Publish refreshed credentials before deciding whether a persistent session can be
				// retained. A failed writeback makes the turn failed and the HOME must be cleaned up
				// through the quarantine path instead of being handed back to the pool.
				await finishCredentials();
				if (credentialWritebackFailure) {
					turnSucceededCleanly = false;
					reclaimAgyChild = undefined;
				}
				if (retentionKey && !sessionExited && turnSucceededCleanly) {
					// No other turn may check out this HOME until the rotation is published.
					const entryToRetain: RetainedDelegateSession = retainedEntry ?? {
						key: retentionKey, actorId: trimmedActorId, provider: spec.provider,
						worktreeRoot: req.sandbox?.policy.worktreeRoot ?? cwd, cwd,
						session, seededHome, ...(trackedChildPid !== null ? { childPid: trackedChildPid } : {}),
						ctxProxyForwarder: turnForwarder, lastUsedAt: Date.now(), inUse: false,
						onDispose: localPorts ? [localPorts.release] : [],
					};
					if (trackedChildPid !== null) entryToRetain.childPid = trackedChildPid;
					if (turnForwarder && !entryToRetain.ctxProxyForwarder) entryToRetain.ctxProxyForwarder = turnForwarder;
					// R81 P0-R2: Always clear the retained handle's watermark until Runner confirms
					// `boundary.commit` via `delegate.commit_watermark` (fail-closed on uncommitted crash).
					entryToRetain.persistedSessionWatermark = null;
					entryToRetain.lastRetainedRunId = effectiveRunId;
					const addedCleanups: Array<() => Promise<void> | void> = [];
					try {
						await req.onSessionRetained?.(
							(fn) => { addedCleanups.push(fn); (entryToRetain.onDispose ??= []).push(fn); },
							!existingRetained,
							(proxy) => { entryToRetain.retainedDaemonCtxProxy = proxy; newlyRetainedDaemonProxy = proxy; },
						);
						clearExecutionLeaseBestEffort(entryToRetain.retainedDaemonCtxProxy);
						if (activeRetainedDaemonProxy !== entryToRetain.retainedDaemonCtxProxy) {
							clearExecutionLeaseBestEffort(activeRetainedDaemonProxy);
						}
						resetTurnForwarderTarget(turnForwarder, req.ctxProxyKey, retargetedExistingForwarder, prevForwarderTarget);
						await adapter.persistentPool.retain(entryToRetain);
						retainSessionAfterTurn = true; poolEntrySettled = true;
						activeRetainedDaemonProxy = null; newlyRetainedDaemonProxy = null;
						turnForwarder = null; ownsNewForwarder = false; retargetedExistingForwarder = false;
					} catch (retainErr) {
						if (existingRetained) { await adapter.persistentPool.releaseKey(retentionKey, existingRetained).catch(() => {}); poolEntrySettled = true; }
						else for (let i = addedCleanups.length - 1; i >= 0; i -= 1) await Promise.resolve().then(() => addedCleanups[i]!()).catch(() => {});
						throw retainErr;
					}
				} else if (retentionKey && existingRetained) {
					clearExecutionLeaseBestEffort(activeRetainedDaemonProxy);
					activeRetainedDaemonProxy = null;
					await adapter.persistentPool.releaseKey(retentionKey, existingRetained);
					poolEntrySettled = true;
				}
			} finally {
				promptAndTurnCompleted = true; clearAbortGraceTimer();
				stopTurnTimers();
				turnAc.signal.removeEventListener("abort", onTurnAbort); safeUnsub();
				// isSealed includes an in-flight dispose. Join the same seal promise
				// before publishing completion to a waiting replacement run.
				if (forceAbortDrained) await forceDrainPromise;
				else if (!retainSessionAfterTurn) await sealSession(aborted ? "abort" : timedOut ? "timeout" : "completed");
				await deliverablesTracker.flush({ forceTreePass: !deliverablesTracker.sawAnyTool() && route === "cli-template" });
			}

			if (reclaimAgyChild) {
				// seal() stops the still-running process tree with TERM then KILL. Preserve
				// any actual exit code (including one from a TERM handler) or other signal.
				const { exitCode, signalCode } = reclaimAgyChild;
				const reclaimed = !isAbortedOrTimedOut() && exitCode === null && (signalCode === "SIGTERM" || signalCode === "SIGKILL");
				state.exitCode = reclaimed ? 0 : exitCode;
				state.exitSignal = reclaimed ? null : signalCode;
				turnSucceededCleanly = !isAbortedOrTimedOut() && state.exitCode === 0 && state.exitSignal === null;
			}
			const finalAborted = aborted || (!timedOut && state.turnOutcome === "cancelled");
			const artifacts = [...state.streamArtifacts, ...(await collectFileArtifacts(cwd, req.artifactPaths))];
			const resolvedContextTokens = state.sawStepUsage ? state.latestStepContextTokens : state.latestContextTokens;
			const foldedUsage = capturedTerminalUsage
				? subtractUsageSnapshots(
						(isPersistentOar || (existingRetained && preTurnUsage)) && capturedTerminalUsage.usageKind === "cumulative_session"
							? { ...capturedTerminalUsage, usageKind: "turn_total" } : capturedTerminalUsage,
						preTurnUsage,
						{ ...(resolvedContextTokens !== undefined ? { contextTokens: resolvedContextTokens } : {}), preserveUnchangedContext: !existingRetained },
					)
				: undefined;
			const costReportedThisTurn =
				state.sawNonOarCost ||
				state.sawExplicitOarCost ||
				(state.sawCost &&
					(preTurnUsage?.costCents === undefined ||
						(capturedTerminalUsage?.costCents !== undefined && capturedTerminalUsage.costCents !== preTurnUsage.costCents)));
			const usage = foldedUsage ? mapUsage(foldedUsage, resolvedContextTokens, { cacheRead: state.sawCacheRead, cacheWrite: state.sawCacheWrite, cost: costReportedThisTurn }) : undefined;
			if (usage && state.latestContextWindow !== undefined) usage.contextWindow = state.latestContextWindow;

			await finishCredentials();
			await settleCredentialWritebackFailure();
			markCredentialWritebackFailureOnState();
			const durationMs = Date.now() - startedAt;
			emit({ type: "exit", exitCode: state.exitCode, signal: state.exitSignal, timedOut, aborted: finalAborted, durationMs, ts: Date.now() });
			return {
				...(credentialsWritten ? { credentialsWritten: true } : {}),
				...(credentialWritebackResult ? { credentialWritebackResult } : {}),
				...(credentialWritebackFailure ? { credentialWritebackFailure } : {}),
				provider: spec.provider, command: spec.bin, args: spawnerSetup?.getActualSpawnedArgs() ?? args,
				exitCode: state.exitCode, signal: state.exitSignal, timedOut, aborted: finalAborted, durationMs,
				text: assembleDelegateText(state.deltaBuffer, state.finalText, req.maxDeltaChars ?? DEFAULT_MAX_DELEGATE_DELTA_CHARS),
				...(state.finalText !== undefined ? { finalText: state.finalText } : {}),
				...(state.conversationId !== undefined ? { conversationId: state.conversationId, sessionId: state.conversationId } : {}),
				...(usage !== undefined ? { usage } : {}),
				...(state.accountFatal !== undefined ? { accountFatal: state.accountFatal } : {}),
				...(state.structuredFailure !== undefined && !turnSucceededCleanly ? { structuredFailure: state.structuredFailure } : {}),
				...(state.errorMessage !== undefined
					? { error: state.errorMessage }
					: credentialWritebackFailure ? { error: credentialWritebackFailure.message } : {}),
				...(seededHome?.mode === "ephemeral" ? { ephemeralHomeDir: seededHome.homeDir } : {}),
				...(seededHome?.mode === "persistent" ? { persistentHomeDir: seededHome.homeDir } : {}),
				...(retainSessionAfterTurn && retentionKey ? { retainedSessionKey: retentionKey, sessionRetained: true } : {}),
				runId: effectiveRunId,
				stderr: fullStderr, events: state.events, artifacts,
			};
		} finally {
			stopTurnTimers();
			if (!retainSessionAfterTurn) localPorts?.release();
			removeCallerAbortListener?.();
			clearExecutionLeaseBestEffort(activeRetainedDaemonProxy);
			const newlyRetained = newlyRetainedDaemonProxy as WorkerCapabilityProxy | null;
			if (newlyRetained !== activeRetainedDaemonProxy) clearExecutionLeaseBestEffort(newlyRetained);
			// Includes open/dispatch exceptions and cancellations before HOME deletion.
			await finishCredentials();
			await settleCredentialWritebackFailure();
			await piConfig?.cleanup().catch(() => {});
			await finalizeDelegateTurnCleanup({
				req, persistentPool: adapter.persistentPool, ownsNewForwarder, turnForwarder,
				retargetedExistingForwarder, prevForwarderTarget, checkedOutPoolEntry, poolEntrySettled,
				alreadyCheckedBackIn: checkedBackIn,
				activeRetentionKey, seededHome, retainSessionAfterTurn, getLastHandle,
				trackedChildPid, sessionSealed: Boolean(activeSession?.isSealed), killGraceMs,
			});
		}
	
}
