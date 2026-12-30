// Execd delegate RPC runner & thin DelegateAdapter routed through @leaf/harness
// (HarnessDriverRegistry + resolveHarnessExecutionPlan + createHarnessDriverForPlan)
// backed by SandboxProcessSpawner / LocalProcessSpawner and PersistentDelegateSessionPool.

import { prepareControlledPi } from "../controlled-pi.ts";
import { hasExplicitOarNativeCost, mapUsage } from "./plan.ts";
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
export const DEFAULT_MAX_DELEGATE_DELTA_CHARS = 4 * 1024 * 1024;
const DEFAULT_MAX_DELEGATE_STDERR_CHARS = 1 * 1024 * 1024;

/** Bounded head + rolling-tail text accumulator capping memory while preserving initial context & trailing errors. */
export class BoundedTextBuffer {
	private readonly headMaxChars: number;
	private readonly tailMaxChars: number;
	private readonly headParts: string[] = [];
	private tailParts: string[] = [];
	private headChars = 0;
	private tailChars = 0;
	private droppedChars = 0;

	constructor(maxChars: number) {
		const clampedMax = Math.max(64, Math.floor(maxChars));
		this.headMaxChars = Math.min(256 * 1024, Math.floor(clampedMax / 4));
		this.tailMaxChars = Math.max(32, clampedMax - this.headMaxChars);
	}

	get retainedChars(): number { return this.headChars + this.tailChars; }
	get truncated(): boolean { return this.droppedChars > 0; }
	get headText(): string { return this.headParts.join(""); }
	get tailText(): string { return this.tailParts.join(""); }

	append(chunk: string): void {
		if (!chunk) return;
		let rest = chunk;
		if (this.headChars < this.headMaxChars) {
			const take = Math.min(rest.length, this.headMaxChars - this.headChars);
			this.headParts.push(take === rest.length ? rest : rest.slice(0, take));
			this.headChars += take;
			if (take === rest.length) return;
			rest = rest.slice(take);
		}
		if (rest.length >= this.tailMaxChars) {
			this.droppedChars += this.tailChars + (rest.length - this.tailMaxChars);
			this.tailParts = [rest.slice(rest.length - this.tailMaxChars)];
			this.tailChars = this.tailMaxChars;
			return;
		}
		this.tailParts.push(rest);
		this.tailChars += rest.length;
		while (this.tailChars > this.tailMaxChars && this.tailParts.length > 0) {
			const excess = this.tailChars - this.tailMaxChars;
			const first = this.tailParts[0]!;
			if (first.length <= excess) {
				this.tailParts.shift(); this.tailChars -= first.length; this.droppedChars += first.length;
			} else {
				this.tailParts[0] = first.slice(excess); this.tailChars -= excess; this.droppedChars += excess;
			}
		}
	}

	toString(): string {
		if (this.headChars === 0 && this.tailChars === 0) return "";
		if (this.droppedChars === 0) return this.headParts.join("") + this.tailParts.join("");
		return `${this.headParts.join("")}\n...[omitted ${this.droppedChars} chars]...\n${this.tailParts.join("")}`;
	}
}

function collectScopeBasePrefixes(worktreeRoot: string, writeScope: readonly string[]): string[] {
	const prefixes: string[] = [];
	for (const rawEntry of writeScope) {
		if (!isNonBlankScopeEntry(rawEntry) || rawEntry.includes("\0")) continue;
		try {
			for (const parsed of parseWriteScopeEntry(worktreeRoot, rawEntry)) {
				if (parsed.negated) continue;
				if (!prefixes.includes(parsed.basePrefix)) prefixes.push(parsed.basePrefix);
			}
		} catch {
			// Skip malformed or root-targeting entries fail-closed.
		}
	}
	return prefixes;
}

export function resolveWritableDeliverablesRoots(worktreeRoot: string, cwd: string, writeScope: readonly string[]): string[] {
	const resolvedWorktreeRoot = path.resolve(worktreeRoot);
	const normalizedScope = collectScopeBasePrefixes(resolvedWorktreeRoot, writeScope);
	if (normalizedScope.length === 0) return [];
	const resolvedCwd = path.resolve(cwd);
	const candidates = new Set<string>();
	const add = (dir: string) => {
		const resolved = path.resolve(dir);
		if (isDeliverablesWithinRoot(resolved, resolvedWorktreeRoot) && isWithinWriteScope(resolvedWorktreeRoot, resolved, normalizedScope)) {
			candidates.add(resolved);
		}
	};
	add(path.basename(resolvedWorktreeRoot) === "deliverables" ? resolvedWorktreeRoot : path.join(resolvedWorktreeRoot, "deliverables"));
	if (resolvedCwd !== resolvedWorktreeRoot) add(path.basename(resolvedCwd) === "deliverables" ? resolvedCwd : path.join(resolvedCwd, "deliverables"));
	for (const entry of normalizedScope) if (entry !== ".") add(path.isAbsolute(entry) ? path.resolve(entry) : path.resolve(resolvedWorktreeRoot, entry));
	const roots: string[] = [];
	for (const dir of [...candidates].sort((a, b) => a.length - b.length)) {
		if (!roots.some((existing) => isPathWithinOrEqual(dir, existing))) roots.push(dir);
	}
	return roots;
}

export function createTurnDeliverablesTracker(req: DelegateRunRequest, cwd: string, isReadOnlyTurn: boolean) {
	const allowedRoot = req.sandbox?.policy.worktreeRoot ? path.resolve(req.sandbox.policy.worktreeRoot) : cwd;
	const effectiveWriteScope = isReadOnlyTurn ? [] : (req.sandbox?.policy.writeScope ?? ["."]);
	const hasNormalizedScope = collectScopeBasePrefixes(allowedRoot, effectiveWriteScope).length > 0;
	const extraRwBinds = isReadOnlyTurn || !hasNormalizedScope
		? []
		: (req.sandbox?.policy.rwBinds ?? []).map((p) => validateExistingWritableMountDirSync(p)).filter((p): p is string => p !== null);
	const extraDeliverablesRwRoots = extraRwBinds.filter((p) => isDeliverablesDirOrDescendant(p));
	const baseRoots = isReadOnlyTurn ? [] : resolveWritableDeliverablesRoots(allowedRoot, cwd, effectiveWriteScope);
	return createDeliverablesTurnTracker({
		cwd, allowedRoot,
		...(extraDeliverablesRwRoots.length > 0 ? { extraAllowedRoots: extraDeliverablesRwRoots } : {}),
		writableDeliverablesRoots: [...baseRoots, ...extraDeliverablesRwRoots.filter((rw) => !baseRoots.some((b) => isPathWithinOrEqual(rw, b)))],
		readOnly: isReadOnlyTurn,
		isPathAllowed: (targetPath) =>
			!isReadOnlyTurn && hasNormalizedScope &&
			(isWithinWriteScope(allowedRoot, targetPath, effectiveWriteScope) || extraRwBinds.some((rw) => isPathWithinOrEqual(path.resolve(targetPath), rw))),
	});
}

function isRootAgentRecord(rec: Pick<RawRecord, "agentPath">): boolean {
	return !Array.isArray(rec.agentPath) || rec.agentPath.length === 0;
}

function cloneClassifiedFailure(failure: ClassifiedFailure): ClassifiedFailure {
	const out: Record<string, unknown> = { kind: failure.kind, message: failure.message, retryable: failure.retryable };
	for (const [k, v] of Object.entries(failure)) {
		if (v !== undefined) out[k] = v;
	}
	return out as unknown as ClassifiedFailure;
}

function classifiedFailurePriority(failure: ClassifiedFailure): number {
	if (failure.kind === "account_fatal") return 40;
	if (failure.kind === "rate_limited" || failure.kind === "quota" || failure.httpStatus === 429) return 30;
	if (failure.kind === "auth" || failure.httpStatus === 401) return 20;
	if (
		failure.kind === "model_unavailable" ||
		failure.configRefused === true ||
		(!isManagedNonConfigFailureKind(failure.kind) &&
			(failure.invalidRequest === true || (failure.httpStatus === 400 && failure.retryable === false)))
	) return 15;
	if (failure.httpStatus !== undefined) return 10;
	if (failure.code || failure.retryAfterMs !== undefined || failure.resetsAtMs !== undefined) return 5;
	if (failure.kind !== "unknown" && failure.kind !== "runtime_exited") return 3;
	return 1;
}

export function createDelegateStreamCollector(opts: {
	inputId: string;
	provider?: string;
	initialConversationId?: string;
	mergedEnv: NodeJS.ProcessEnv;
	onEvent?: (ev: DelegateEvent) => void;
	onToolStarted?: (ev: Extract<RuntimeEventBody, { type: "tool_started" }>) => void;
	onToolUpdated?: (ev: Extract<RuntimeEventBody, { type: "tool_updated" }>) => void;
	onToolEnded?: (ev: Extract<RuntimeEventBody, { type: "tool_ended" }>) => void;
	maxDeltaChars?: number;
	maxStderrChars?: number;
}) {
	const state = {
		events: [] as DelegateEvent[],
		deltaBuffer: new BoundedTextBuffer(opts.maxDeltaChars ?? DEFAULT_MAX_DELEGATE_DELTA_CHARS),
		stderrBuffer: new BoundedTextBuffer(opts.maxStderrChars ?? DEFAULT_MAX_DELEGATE_STDERR_CHARS),
		streamArtifacts: [] as DelegateArtifact[],
		finalText: undefined as string | undefined,
		conversationId: opts.initialConversationId as string | undefined,
		sawUsage: false, sawStepUsage: false, latestContextWindow: undefined as number | undefined,
		latestStepContextTokens: undefined as number | undefined, latestContextTokens: undefined as number | undefined,
		sawCacheRead: false, sawCacheWrite: false, sawCost: false, sawNonOarCost: false, sawExplicitOarCost: false,
		accountFatal: undefined as AccountFatalInfo | undefined,
		structuredFailure: undefined as ClassifiedFailure | undefined,
		errorMessage: undefined as string | undefined,
		exitCode: null as number | null, exitSignal: null as NodeJS.Signals | null,
		turnOutcome: null as "completed" | "cancelled" | "failed" | null, sawTurnFailed: false,
		hasCleanAgyResult: false,
	};
	const recordStructuredFailure = (failure: ClassifiedFailure) => {
		const candidate = cloneClassifiedFailure(failure);
		if (state.structuredFailure && classifiedFailurePriority(candidate) < classifiedFailurePriority(state.structuredFailure)) {
			return;
		}
		state.structuredFailure = candidate;
	};
	const emit = (ev: DelegateEvent) => {
		if (state.events.length < 256 || ev.type === "exit" || ev.type === "compaction_updated" || ev.type === "account_fatal" || ev.type === "error" || ev.type === "final_text" || ev.type === "credential_writeback") {
			state.events.push(ev);
		}
		opts.onEvent?.(ev);
	};
	let paragraphBreakPending = false;
	const recordUsage = (ev: Extract<RuntimeEventBody, { type: "usage_updated" }>, rec: RawRecord) => {
		state.sawUsage = true;
		if (ev.usage.cacheReadTokens !== undefined) state.sawCacheRead = true;
		if (ev.usage.cacheWriteTokens !== undefined) state.sawCacheWrite = true;
		if (ev.usage.costCents !== undefined) {
			state.sawCost = true;
			if (rec.kind === "frame" && rec.frameType.startsWith("oar/")) {
				if (hasExplicitOarNativeCost(rec.native)) state.sawExplicitOarCost = true;
			} else {
				state.sawNonOarCost = true;
			}
		}
	};
	const trackContext = createTurnContextTracker(opts.inputId, { allowImplicitClaudeTurn: opts.provider === "claude" });
	const projectBody = (
		ev: RuntimeEventBody,
		rec: Extract<RawRecord, { kind: "frame" }>,
		onTurnEnded: (phase: "turn_ended" | "process_exited") => void,
		context = trackContext(rec, ev),
	) => {
		if (!isRootAgentRecord(rec)) return;
		const ts = rec.receivedAt;
		if (ev.type === "turn_ended" && context.mismatched) return;
		if (ev.type === "turn_ended" && context.stale && context.active && state.turnOutcome !== null) return;
		switch (ev.type) {
			case "session_opened":
				state.conversationId = ev.externalSessionId;
				emit({ type: "session", conversationId: ev.externalSessionId, sessionId: ev.externalSessionId, ts });
				return;
			case "thinking_delta": emit({ type: "thinking", text: ev.text, ts }); return;
			case "text_delta":
				if (!ev.provisional && ev.text) {
					if (paragraphBreakPending) state.deltaBuffer.append("\n\n");
					paragraphBreakPending = false;
					state.deltaBuffer.append(ev.text);
					emit({ type: "text_delta", text: ev.text, ts });
				}
				return;
			case "tool_started":
				paragraphBreakPending = state.deltaBuffer.retainedChars > 0;
				opts.onToolStarted?.(ev);
				emit({ type: "tool_use", name: ev.toolName, callId: ev.callId, input: ev.input?.raw ?? ev.input, ts });
				return;
			case "tool_updated":
				opts.onToolUpdated?.(ev);
				emit({
					type: "tool_updated",
					callId: ev.callId,
					...(ev.progress !== undefined ? { progress: ev.progress } : {}),
					...(ev.input !== undefined ? { input: ev.input.raw ?? ev.input } : {}),
					...(ev.keepsSavedCall !== undefined ? { keepsSavedCall: ev.keepsSavedCall } : {}),
					ts,
				});
				return;
			case "tool_ended":
				paragraphBreakPending = state.deltaBuffer.retainedChars > 0;
				opts.onToolEnded?.(ev);
				emit({ type: "tool_result", name: ev.toolName, callId: ev.callId, output: ev.output?.stdout ?? ev.output?.raw ?? ev.output, isError: Boolean(ev.output?.isError), ts });
				return;
			case "artifact_produced": {
				const artifact: DelegateArtifact = { path: ev.artifact.path ?? ev.artifact.id, sizeBytes: ev.artifact.sizeBytes, mimeType: ev.artifact.mimeType, summary: ev.artifact.summary };
				state.streamArtifacts.push(artifact); emit({ type: "artifact", artifact, ts }); return;
			}
			case "compaction_updated":
				if (context.stale) return;
				emit({ ...ev, ts });
				return;
			case "usage_updated": {
				recordUsage(ev, rec);
				const kind = ev.usageKind ?? ev.usage.usageKind;
				const stale = ev.stale || context.stale;
				// Keep an explicitly supplied stale reading in the streamed telemetry so
				// callers can diagnose it. Only exclude stale values from the trusted
				// final-turn watermark below.
				const ctxTok = ev.contextTokens ?? ev.usage.contextTokens;
				const isResultFrame = rec.kind === "frame" && (rec.frameType === "agy/result" || rec.frameType === "claude/result");
				const contextWindow = validContextWindow(ev.contextWindow);
				if (!stale) {
					if (contextWindow !== undefined) state.latestContextWindow = contextWindow;
					if (ctxTok !== undefined && Number.isSafeInteger(ctxTok) && ctxTok > 0) {
						if ((kind === "step" || kind === undefined) && !isResultFrame) {
							state.sawStepUsage = true;
							state.latestStepContextTokens = ctxTok;
						} else if (!state.sawStepUsage) state.latestContextTokens = ctxTok;
					}
				}
				emit({
					type: "usage", usage: mapUsage(kind ? { ...ev.usage, usageKind: kind } : ev.usage, ctxTok),
					...(contextWindow !== undefined ? { contextWindow } : {}),
					...(stale ? { stale: true } : {}),
					...(context.messageId ? { messageId: context.messageId } : {}),
					...(context.nativeTurnId ? { nativeTurnId: context.nativeTurnId } : {}),
					...(isResultFrame ? { scope: "result" as const } : {}), ts,
				});
				return;
			}
			case "stderr_chunk": state.stderrBuffer.append(ev.text); emit({ type: "stderr", text: ev.text, ts }); return;
			case "turn_ended": {
				state.turnOutcome = ev.outcome;
				const n = rec.kind === "frame" && rec.native && typeof rec.native === "object" && !Array.isArray(rec.native) ? (rec.native as Record<string, unknown>) : null;
				const nr = n?.result && typeof n.result === "object" && !Array.isArray(n.result) ? (n.result as Record<string, unknown>) : null;
				// The parser also accepts status-less results as completed. Only explicit
				// success can stand in for a natural zero exit when we reclaim the child.
				state.hasCleanAgyResult = rec.kind === "frame" && rec.frameType === "agy/result" &&
					ev.outcome === "completed" && (nr ?? n)?.status === "SUCCESS" &&
					!n?.error && !(Array.isArray(n?.errors) && n.errors.length > 0) && n?.cancelled !== true;
				if (ev.outcome === "failed" || (ev.outcome !== "cancelled" && (n?.is_error === true || n?.isError === true || nr?.is_error === true || nr?.isError === true))) state.sawTurnFailed = true;
				if (ev.finalText !== undefined) { state.finalText = ev.finalText; emit({ type: "final_text", text: ev.finalText, ts }); }
				if (ev.failure) {
					recordStructuredFailure(ev.failure);
					const synthesizedFromExit = rec.kind === "frame" && rec.frameType === "stream-json/turn_ended";
					if (ev.failure.kind === "account_fatal" && (!synthesizedFromExit || detectStderrAccountFatal(ev.failure.message, { env: opts.mergedEnv }) !== null)) {
						const sc = ev.failure.httpStatus ?? (/\b403\b/.test(ev.failure.message) ? 403 : undefined);
						state.accountFatal = { ...(sc !== undefined ? { statusCode: sc } : {}), ...(ev.failure.code ? { code: ev.failure.code } : sc === 403 ? { code: "http_403" } : {}), message: ev.failure.message };
						emit({ type: "account_fatal", ...state.accountFatal, ts });
					} else if (ev.outcome === "failed") {
						state.errorMessage = ev.failure.message;
						if (ev.failure.kind !== "runtime_exited" && !(synthesizedFromExit && ev.failure.kind === "account_fatal")) {
							emit({
								type: "error",
								message: ev.failure.message,
								...(ev.failure.code ? { code: ev.failure.code } : {}),
								...(ev.failure.httpStatus !== undefined ? { httpStatus: ev.failure.httpStatus } : {}),
								failure: cloneClassifiedFailure(ev.failure),
								ts,
							});
						}
					}
				}
				onTurnEnded("turn_ended");
				return;
			}
		}
	};
	const attachSession = (session: HarnessSession, afterSeq: number, onTurnEnded: (phase: "turn_ended" | "process_exited") => void): (() => void) =>
		session.subscribeRaw((rec) => {
			if (!isRootAgentRecord(rec) || (session.rootSessionId && session.rootSessionId !== session.driverId &&
				rec.sessionId !== session.rootSessionId && rec.kind === "frame" && rec.frameType.startsWith("oar/"))) {
				// Bill child usage, but never forward its context watermark to the root.
				if (rec.kind === "frame") {
					for (const ev of rec.events) if (ev.type === "usage_updated") recordUsage(ev, rec);
				}
				if (rec.kind === "frame" || (rec.kind === "response" && rec.body.status === "exited")) {
					opts.onEvent?.({
						type: "step_update",
						stepType: "subagent_activity",
						...(rec.kind === "response" && rec.body.status === "exited" ? { state: "exited" } : {}),
						ts: rec.receivedAt,
					});
				}
				return;
			}
			if (rec.kind === "frame") {
				const eventContexts = rec.events.map((ev) => ({ ev, context: trackContext(rec, ev) }));
				const hasStaleTerminal = eventContexts.some(({ ev, context }) =>
					ev.type === "turn_ended" && (context.mismatched || (context.stale && context.active && state.turnOutcome !== null)));
				// Stream-JSON suppresses duplicate turn_ended events. A conflicting terminal
				// frame during the drain still invalidates the earlier success.
				if (state.hasCleanAgyResult && ["agy/error", "agy/account_fatal", "agy/result", "agy/final_text"].includes(rec.frameType)) {
					state.hasCleanAgyResult = false;
				}
				if (!hasStaleTerminal && rec.frameType === "stream-json/turn_ended" && rec.native && typeof rec.native === "object") {
					const n = rec.native as { exitCode?: number | null; signal?: NodeJS.Signals | null };
					if (n.exitCode !== undefined) state.exitCode = n.exitCode;
					if (n.signal !== undefined) state.exitSignal = n.signal;
				}
				if (rec.frameType === "stream-json/session_ready" && rec.native && typeof rec.native === "object") {
					const n = rec.native as { readyAtMs?: unknown; measured?: unknown; reason?: unknown };
					emit({
						type: "session_ready",
						...(typeof n.readyAtMs === "number" && Number.isFinite(n.readyAtMs) ? { readyAtMs: n.readyAtMs } : {}),
						...(typeof n.measured === "boolean" ? { measured: n.measured } : {}),
						...(typeof n.reason === "string" && n.reason ? { reason: n.reason } : {}),
						ts: rec.receivedAt,
					});
				} else if (rec.frameType === "stream-json/prompt_accepted" && rec.native && typeof rec.native === "object") {
					const n = rec.native as { acceptedAtMs?: unknown };
					emit({
						type: "prompt_accepted",
						...(typeof n.acceptedAtMs === "number" && Number.isFinite(n.acceptedAtMs) ? { acceptedAtMs: n.acceptedAtMs } : {}),
						ts: rec.receivedAt,
					});
				}
				if (rec.frameType.startsWith("agy/step_update") && (rec.events.length === 0 || rec.events.every((e) => e.type === "thinking_delta" && e.text === ""))) {
					const native = rec.native && typeof rec.native === "object" && !Array.isArray(rec.native) ? (rec.native as Record<string, unknown>) : null;
					const su = native?.step_update && typeof native.step_update === "object" && !Array.isArray(native.step_update) ? (native.step_update as Record<string, unknown>) : native;
					emit({ type: "step_update", ...(typeof su?.step_type === "string" && su.step_type ? { stepType: su.step_type } : {}), ...(typeof su?.state === "string" && su.state ? { state: su.state } : {}), ts: rec.receivedAt });
				}
				for (const { ev, context } of eventContexts) projectBody(ev, rec, onTurnEnded, context);
			} else if (rec.kind === "response" && rec.body.status === "exited") {
				if (rec.body.failure) recordStructuredFailure(rec.body.failure);
				state.exitCode = rec.body.exitCode; state.exitSignal = rec.body.signal; onTurnEnded("process_exited");
			} else if (rec.kind === "response" && rec.body.status === "rejected" && rec.body.failure) {
				recordStructuredFailure(rec.body.failure);
			}
		}, { afterSeq });
	return { state, emit, attachSession, recordStructuredFailure, activateContext: trackContext.activate };
}

