// Execd delegate RPC runner & thin DelegateAdapter routed through @leaf/harness
// (HarnessDriverRegistry + resolveHarnessExecutionPlan + createHarnessDriverForPlan)
// backed by SandboxProcessSpawner / LocalProcessSpawner and PersistentDelegateSessionPool.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
	oarUploadImages,
	type HarnessSessionKernel,
} from "../../../../harness/src/index.ts";
import {
	verifyDelegateDispatchAuthority,
	type DelegatePreDispatchAbortReason,
} from "../dispatch-guard.ts";
import { sweepExecdDelegateHomes } from "../home-gc.ts";
import type { RetainedDelegateSession } from "../persistent-pool.ts";
import {
	assertSupportedDelegateTransport,
	resolveDelegateSpec,
	type DelegateEvent,
	type DelegateRunRequest,
	type DelegateRunResult,
} from "../provider-registry.ts";
import { createSandboxProcessSpawner } from "../sandbox-spawner.ts";
import { monitorSilentTools } from "../tool-activity.ts";
import type { DelegateAdapter } from "./impl.ts";
import { finalizeDelegateTurnCleanup } from "./lifecycle.ts";
import {
	clearExecutionLeaseBestEffort,
	formatExpectedEffectiveModel,
	resolveDelegatePlan,
} from "./plan.ts";
import {
	openColdDelegateSession,
	prepareDelegateSessionResources,
	type DelegateDispatchAuthorityResult,
} from "./run/session-setup.ts";
import { executeAndFinalizeDelegateTurn } from "./run/turn-execution.ts";
import {
	createDelegateCredentialTurnManager,
	createDelegateTurnResources,
} from "./run/turn-state.ts";
import {
	createDelegateStreamCollector,
	createTurnDeliverablesTracker,
} from "./stream.ts";

export interface DelegateAdapterOptions {
	readonly onOrphanWorkDirEvict?: (entry: RetainedDelegateSession) => Promise<void> | void;
}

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
	const { args, sandboxMode, reqConversationId } = plan;

	const startedAt = Date.now();
	if (req.signal?.aborted) {
		const events: DelegateEvent[] = [
			{ type: "start", provider: spec.provider, command: spec.bin, args, ts: startedAt },
			{ type: "exit", exitCode: null, signal: "SIGTERM", timedOut: false, aborted: true, durationMs: 0, ts: Date.now() },
		];
		for (const ev of events) req.onEvent?.(ev);
		return { provider: spec.provider, command: spec.bin, args, exitCode: null, signal: "SIGTERM", timedOut: false, aborted: true, durationMs: 0, text: "", stderr: "", events, artifacts: [] };
	}

	const resources = createDelegateTurnResources();
	const credentials = createDelegateCredentialTurnManager({
		baseEnv: adapter.baseEnv, mergedEnv, spec, req,
	});
	// OAR reports onChildSpawn (or reuses a retained PID). Stream-JSON
	// drivers such as agy expose the child through the spawner handle.
	const activity = monitorSilentTools(
		() => resources.trackedChildPid ?? resources.getLastHandle()?.pid ?? null,
		ev => req.onEvent?.(ev),
		req.sandbox?.driver.mode === "strict" && process.platform === "linux",
		req.stalledToolTimeoutMs,
	);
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
		credentials.setEventEmitter((failure) => emit({ type: "credential_writeback", failure, ts: Date.now() }));
		const markCredentialWritebackFailureOnState = () => {
			if (!credentials.getFailure()) return;
			if (state.exitCode === null || state.exitCode === 0) {
				state.exitCode = 1;
				state.exitSignal = null;
			}
		};
		credentials.setFailureStateMarker(markCredentialWritebackFailureOnState);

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
				...(resources.seededHome?.mode === "ephemeral" ? { ephemeralHomeDir: resources.seededHome.homeDir } : {}),
				...(resources.seededHome?.mode === "persistent" ? { persistentHomeDir: resources.seededHome.homeDir } : {}),
				stderr: state.stderrBuffer.toString(), events: state.events, artifacts: [],
			};
		};

		const trimmedActorId = req.actorId?.trim() || "";
		const fallbackKernelSockPath = mergedEnv.LEAF_KERNEL_SOCK?.trim() || null;
		const checkDispatchAuthority = async (): Promise<DelegateDispatchAuthorityResult> => {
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
			clearExecutionLeaseBestEffort(resources.activeRetainedDaemonProxy);
			resources.activeRetainedDaemonProxy = null;
			if (resources.checkedOutPoolEntry && !resources.poolEntrySettled) {
				await credentials.finish(resources.seededHome);
				if (reason === "context_compacted_conflict" && resources.activeRetentionKey) {
					await adapter.persistentPool.releaseKey(resources.activeRetentionKey, resources.checkedOutPoolEntry).catch(() => {});
				} else {
					adapter.persistentPool.checkin(resources.checkedOutPoolEntry);
					resources.checkedBackIn = true;
				}
				resources.poolEntrySettled = true;
			} else if (openedSession && !openedSession.isSealed) {
				await openedSession.seal({ reason }).catch(() => {});
			}
			const cancelled = buildCancelledResult();
			return { ...cancelled, error: reason, preDispatchAbortReason: reason };
		};
		const initialAuth = await checkDispatchAuthority();
		if (!initialAuth.ok) return await abortPreDispatch(initialAuth.reason);

		const prep = await prepareDelegateSessionResources({
			adapter, req, spec, plan, mergedEnv, cwd, trimmedActorId, killGraceMs,
			resources, credentials, isAbortedOrTimedOut, buildCancelledResult,
			checkDispatchAuthority, abortPreDispatch,
		});
		if (prep.kind === "early_return") return prep.result;
		const { retentionKey, existingRetained, spawnerSetup } = prep;
		emitStartOnce();

		let session: HarnessSessionKernel;
		if (existingRetained) {
			session = existingRetained.session;
			state.conversationId = session.externalSessionId ?? state.conversationId;
		} else {
			const opened = await openColdDelegateSession({
				adapter, req, spec, plan, mergedEnv, cwd, trimmedActorId, startedAt, killGraceMs,
				retentionKey, spawnerSetup: spawnerSetup!, resources, turnAc, events: state.events, emit,
				isAbortedOrTimedOut, buildCancelledResult, checkDispatchAuthority, abortPreDispatch,
			});
			if (opened.kind === "early_return") return opened.result;
			session = opened.session;
		}
		resources.activeSession = session;
		using uploads = await oarUploadImages(session.driverId, req.imageUrls, mergedEnv, cwd, req.sandbox?.policy, turnAc.signal);

		if (isAbortedOrTimedOut()) {
			if (existingRetained && retentionKey) {
				clearExecutionLeaseBestEffort(resources.activeRetainedDaemonProxy);
				resources.activeRetainedDaemonProxy = null;
				await adapter.persistentPool.releaseKey(retentionKey, existingRetained).catch(() => {});
				resources.poolEntrySettled = true;
			} else await session.seal({ reason: aborted ? "abort" : "timeout" }).catch(() => {});
			return buildCancelledResult();
		}
		const prePromptAuth = await checkDispatchAuthority();
		if (!prePromptAuth.ok) {
			return await abortPreDispatch(prePromptAuth.reason, existingRetained ? null : session);
		}

		return await executeAndFinalizeDelegateTurn({
			adapter, req, spec, plan, mergedEnv, cwd, trimmedActorId, effectiveRunId, startedAt, killGraceMs,
			session, uploads, retentionKey, existingRetained, spawnerSetup, collector, deliverablesTracker,
			resources, credentials, turnAc,
			isAborted: () => aborted,
			isTimedOut: () => timedOut,
			isAbortedOrTimedOut,
			stopTurnTimers,
			markCredentialWritebackFailureOnState,
		});
	} finally {
		stopTurnTimers();
		if (!resources.retainSessionAfterTurn) resources.localPorts?.release();
		removeCallerAbortListener?.();
		clearExecutionLeaseBestEffort(resources.activeRetainedDaemonProxy);
		if (resources.newlyRetainedDaemonProxy !== resources.activeRetainedDaemonProxy) {
			clearExecutionLeaseBestEffort(resources.newlyRetainedDaemonProxy);
		}
		// Includes open/dispatch exceptions and cancellations before HOME deletion.
		await credentials.finish(resources.seededHome);
		await credentials.settleFailure(resources.seededHome);
		await resources.piConfig?.cleanup().catch(() => {});
		await finalizeDelegateTurnCleanup({
			req, persistentPool: adapter.persistentPool,
			ownsNewForwarder: resources.ownsNewForwarder, turnForwarder: resources.turnForwarder,
			retargetedExistingForwarder: resources.retargetedExistingForwarder, prevForwarderTarget: resources.prevForwarderTarget,
			checkedOutPoolEntry: resources.checkedOutPoolEntry, poolEntrySettled: resources.poolEntrySettled,
			alreadyCheckedBackIn: resources.checkedBackIn,
			activeRetentionKey: resources.activeRetentionKey, seededHome: resources.seededHome,
			retainSessionAfterTurn: resources.retainSessionAfterTurn, getLastHandle: resources.getLastHandle,
			trackedChildPid: resources.trackedChildPid, sessionSealed: Boolean(resources.activeSession?.isSealed), killGraceMs,
		});
	}
}
