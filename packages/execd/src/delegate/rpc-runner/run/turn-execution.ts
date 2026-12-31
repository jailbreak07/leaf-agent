// Prompt dispatch, steer bridge, bounded post-abort drain & session sealing,
// warm-pool retention settlement, and final DelegateRunResult assembly.

import {
	activatesTurnContextOnPrompt,
	subtractUsageSnapshots,
	type HarnessExecutionPlan,
	type HarnessSessionKernel,
	type oarUploadImages,
	type SpawnedProcessHandle,
	type UsageSnapshot,
} from "../../../../../harness/src/index.ts";
import { killProcessGroupBestEffort } from "../../../../../platform/src/index.ts";
import { SandboxUnavailableError } from "../../../sandbox/driver.ts";
import { WriteScopeViolationError } from "../../../worktree/driver.ts";
import type { RetainedDelegateSession } from "../../persistent-pool.ts";
import {
	detectStderrAccountFatal,
	type DelegateCliSpec,
	type DelegateEvent,
	type DelegateRunRequest,
	type DelegateRunResult,
} from "../../provider-registry.ts";
import { collectFileArtifacts } from "../../sandbox-spawner.ts";
import { waitForActiveDelegateDrain } from "../../turn-fence.ts";
import type { DelegateAdapter } from "../impl.ts";
import {
	assembleDelegateText,
	computeDelegateForceSealWaitMs,
	resetTurnForwarderTarget,
} from "../lifecycle.ts";
import { clearExecutionLeaseBestEffort, mapUsage } from "../plan.ts";
import {
	DEFAULT_MAX_DELEGATE_DELTA_CHARS,
	type createDelegateStreamCollector,
	type createTurnDeliverablesTracker,
} from "../stream.ts";
import type { DelegateSpawnerSetup } from "./session-setup.ts";
import type { DelegateCredentialTurnManager, DelegateTurnResources } from "./turn-state.ts";

export async function executeAndFinalizeDelegateTurn(opts: {
	adapter: DelegateAdapter;
	req: DelegateRunRequest;
	spec: DelegateCliSpec;
	plan: HarnessExecutionPlan;
	mergedEnv: NodeJS.ProcessEnv;
	cwd: string;
	trimmedActorId: string;
	effectiveRunId: string;
	startedAt: number;
	killGraceMs: number;
	session: HarnessSessionKernel;
	uploads: Awaited<ReturnType<typeof oarUploadImages>>;
	retentionKey: string | null;
	existingRetained: RetainedDelegateSession | null;
	spawnerSetup: DelegateSpawnerSetup | null;
	collector: ReturnType<typeof createDelegateStreamCollector>;
	deliverablesTracker: ReturnType<typeof createTurnDeliverablesTracker>;
	resources: DelegateTurnResources;
	credentials: DelegateCredentialTurnManager;
	turnAc: AbortController;
	isAborted: () => boolean;
	isTimedOut: () => boolean;
	isAbortedOrTimedOut: () => boolean;
	stopTurnTimers: () => void;
	markCredentialWritebackFailureOnState: () => void;
}): Promise<DelegateRunResult> {
	const {
		adapter, req, spec, plan, mergedEnv, cwd, trimmedActorId, effectiveRunId, startedAt, killGraceMs,
		session, uploads, retentionKey, existingRetained, spawnerSetup, collector, deliverablesTracker,
		resources, credentials, turnAc, isAborted, isTimedOut, isAbortedOrTimedOut,
		stopTurnTimers, markCredentialWritebackFailureOnState,
	} = opts;
	const { route, args, isPersistentOar } = plan;
	const { state, emit } = collector;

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
			const handle = resources.getLastHandle();
			if (handle) {
				await handle.killTree(Math.min(250, killGraceMs)).catch(() => {});
			} else if (!session.isSealed && resources.trackedChildPid !== null && resources.trackedChildPid > 1) {
				killProcessGroupBestEffort(resources.trackedChildPid, "SIGKILL", process.platform !== "win32");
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
		void sealSession(isAborted() ? "abort" : isTimedOut() ? "timeout" : "stop", true).finally(() => {
			if (state.exitCode === null && state.exitSignal === null) state.exitSignal = "SIGTERM";
			resolveTurnEnded(); resolveForceDrainRaw();
		});
	};
	const onTurnAbort = () => {
		clearExecutionLeaseBestEffort(resources.activeRetainedDaemonProxy);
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
		const prompt = uploads.prompt(req.prompt);
		const rawPromptPromise = session.prompt({
			inputId: effectiveRunId, signal: turnAc.signal, ...prompt,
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
				const stdin = resources.getLastHandle()?.child.stdin;
				if (stdin && !stdin.writableEnded) stdin.end();
			}
			await Promise.race([turnEndedPromise, forceDrainPromise]);
		}
		promptAndTurnCompleted = true;
		clearAbortGraceTimer();

		const child = resources.getLastHandle()?.child;
		const sessionExited = session.status().value.state === "exited" || session.isSealed;
		if (!isPersistentOar && child && child.exitCode === null && child.signalCode === null) {
			await new Promise<void>((r) => { const t = setTimeout(r, 1_000); t.unref?.(); child.once("close", () => { clearTimeout(t); r(); }); });
		}
		if (child) {
			if (state.exitCode === null && child.exitCode !== null) state.exitCode = child.exitCode;
			if (state.exitSignal === null && child.signalCode !== null) state.exitSignal = child.signalCode;
		}
		if (isPersistentOar && state.exitCode === null && state.turnOutcome === "completed" && !isAborted() && !isTimedOut() && !forceAbortDrained) state.exitCode = 0;

		// R8-P1: Capture immutable usage snapshot and detach listeners BEFORE publishing back to persistentPool.
		stopTurnTimers();
		turnAc.signal.removeEventListener("abort", onTurnAbort);
		safeUnsub();
		if (state.sawUsage) {
			const usageWithChildren = session.usage().value.withChildren;
			capturedTerminalUsage = usageWithChildren ? { ...usageWithChildren } : undefined;
		}

		// Freeze the native file before an ephemeral HOME is removed or a
		// retained session is returned to the pool. Do not mix transcript
		// bytes into the bounded event log or a single delegate RPC result.
		const sessionId = session.externalSessionId ?? state.conversationId;
		if (req.captureTranscript && req.onEvent && sessionId && session.readTranscript) {
			try {
				const snapshot = await session.readTranscript(sessionId, prompt.text, req.captureTranscript.cursor);
				if (snapshot) {
					const json = JSON.stringify(snapshot);
					const chunkSize = 256 * 1024;
					for (let i = 0; i < json.length; i += chunkSize) {
						req.onEvent({ type: "native_transcript", chunk: json.slice(i, i + chunkSize), ts: snapshot.cutoff });
					}
				}
			} catch {
				// Diagnostics must never change the outcome of an executed turn.
			}
		}

		// Compute cancellation/failure/stderr account_fatal BEFORE deciding retention.
		if (route === "mock" && state.exitCode === null && state.turnOutcome === "completed" && !isAborted() && !isTimedOut()) state.exitCode = 0;
		const turnCancelled = isAborted() || (!isTimedOut() && state.turnOutcome === "cancelled") || isTimedOut() || forceAbortDrained;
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
		await credentials.finish(resources.seededHome);
		if (credentials.getFailure()) {
			turnSucceededCleanly = false;
			reclaimAgyChild = undefined;
		}
		if (retentionKey && !sessionExited && turnSucceededCleanly) {
			// No other turn may check out this HOME until the rotation is published.
			const entryToRetain: RetainedDelegateSession = resources.retainedEntry ?? {
				key: retentionKey, actorId: trimmedActorId, provider: spec.provider,
				worktreeRoot: req.sandbox?.policy.worktreeRoot ?? cwd, cwd,
				session, seededHome: resources.seededHome, ...(resources.trackedChildPid !== null ? { childPid: resources.trackedChildPid } : {}),
				ctxProxyForwarder: resources.turnForwarder, lastUsedAt: Date.now(), inUse: false,
				onDispose: resources.localPorts ? [resources.localPorts.release] : [],
			};
			if (resources.trackedChildPid !== null) entryToRetain.childPid = resources.trackedChildPid;
			if (resources.turnForwarder && !entryToRetain.ctxProxyForwarder) entryToRetain.ctxProxyForwarder = resources.turnForwarder;
			// R81 P0-R2: Always clear the retained handle's watermark until Runner confirms
			// `boundary.commit` via `delegate.commit_watermark` (fail-closed on uncommitted crash).
			entryToRetain.persistedSessionWatermark = null;
			entryToRetain.lastRetainedRunId = effectiveRunId;
			const addedCleanups: Array<() => Promise<void> | void> = [];
			try {
				await req.onSessionRetained?.(
					(fn) => { addedCleanups.push(fn); (entryToRetain.onDispose ??= []).push(fn); },
					!existingRetained,
					(proxy) => { entryToRetain.retainedDaemonCtxProxy = proxy; resources.newlyRetainedDaemonProxy = proxy; },
				);
				clearExecutionLeaseBestEffort(entryToRetain.retainedDaemonCtxProxy);
				if (resources.activeRetainedDaemonProxy !== entryToRetain.retainedDaemonCtxProxy) {
					clearExecutionLeaseBestEffort(resources.activeRetainedDaemonProxy);
				}
				resetTurnForwarderTarget(resources.turnForwarder, req.ctxProxyKey, resources.retargetedExistingForwarder, resources.prevForwarderTarget);
				await adapter.persistentPool.retain(entryToRetain);
				resources.retainSessionAfterTurn = true; resources.poolEntrySettled = true;
				resources.activeRetainedDaemonProxy = null; resources.newlyRetainedDaemonProxy = null;
				resources.turnForwarder = null; resources.ownsNewForwarder = false; resources.retargetedExistingForwarder = false;
			} catch (retainErr) {
				if (existingRetained) { await adapter.persistentPool.releaseKey(retentionKey, existingRetained).catch(() => {}); resources.poolEntrySettled = true; }
				else for (let i = addedCleanups.length - 1; i >= 0; i -= 1) await Promise.resolve().then(() => addedCleanups[i]!()).catch(() => {});
				throw retainErr;
			}
		} else if (retentionKey && existingRetained) {
			clearExecutionLeaseBestEffort(resources.activeRetainedDaemonProxy);
			resources.activeRetainedDaemonProxy = null;
			await adapter.persistentPool.releaseKey(retentionKey, existingRetained);
			resources.poolEntrySettled = true;
		}
	} finally {
		promptAndTurnCompleted = true; clearAbortGraceTimer();
		stopTurnTimers();
		turnAc.signal.removeEventListener("abort", onTurnAbort); safeUnsub();
		// isSealed includes an in-flight dispose. Join the same seal promise
		// before publishing completion to a waiting replacement run.
		if (forceAbortDrained) await forceDrainPromise;
		else if (!resources.retainSessionAfterTurn) await sealSession(isAborted() ? "abort" : isTimedOut() ? "timeout" : "completed");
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
	const finalAborted = isAborted() || (!isTimedOut() && state.turnOutcome === "cancelled");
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

	await credentials.finish(resources.seededHome);
	await credentials.settleFailure(resources.seededHome);
	markCredentialWritebackFailureOnState();
	const credentialWritebackResult = credentials.getResult();
	const credentialWritebackFailure = credentials.getFailure();
	const timedOut = isTimedOut();
	const durationMs = Date.now() - startedAt;
	emit({ type: "exit", exitCode: state.exitCode, signal: state.exitSignal, timedOut, aborted: finalAborted, durationMs, ts: Date.now() });
	return {
		...(credentials.getWritten() ? { credentialsWritten: true } : {}),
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
		...(resources.seededHome?.mode === "ephemeral" ? { ephemeralHomeDir: resources.seededHome.homeDir } : {}),
		...(resources.seededHome?.mode === "persistent" ? { persistentHomeDir: resources.seededHome.homeDir } : {}),
		...(resources.retainSessionAfterTurn && retentionKey ? { retainedSessionKey: retentionKey, sessionRetained: true } : {}),
		runId: effectiveRunId,
		stderr: fullStderr, events: state.events, artifacts,
	};
}
