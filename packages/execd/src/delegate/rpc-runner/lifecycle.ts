// Execd delegate RPC runner & thin DelegateAdapter routed through @leaf/harness
// (HarnessDriverRegistry + resolveHarnessExecutionPlan + createHarnessDriverForPlan)
// backed by SandboxProcessSpawner / LocalProcessSpawner and PersistentDelegateSessionPool.

import { prepareControlledPi } from "../controlled-pi.ts";
import { BoundedTextBuffer } from "./stream.ts";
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
export async function prepareDelegateSeededHome(opts: {
	baseEnv: NodeJS.ProcessEnv; spec: DelegateCliSpec; req: DelegateRunRequest;
	trimmedActorId: string; seedHomeDir: string | undefined; wantEphemeral: boolean;
}): Promise<SeededHomeHandle | null> {
	const { baseEnv, spec, req, trimmedActorId, seedHomeDir, wantEphemeral } = opts;
	const hasSeedHome = Boolean(seedHomeDir);
	const leafMode = baseEnv.LEAF_MODE?.trim().toLowerCase();
	const isLocalMode = leafMode === "local" || leafMode === "desktop";
	// Derive both source and destination from the local daemon, never from RPC env overrides.
	if (spec.provider === "agy" && !hasSeedHome && isLocalMode) {
		const local = localAgyHomeIsolation({
			env: baseEnv, actorId: trimmedActorId, runtimeId: req.runtimeId, ephemeral: wantEphemeral,
			sandboxed: req.sandbox?.driver.mode === "strict",
		});
		const handle = await prepareSeededHome({ ...local, baseEnv: {} });
		req.onHomePrepared?.(handle.homeDir, handle.mode === "persistent" ? "persistent" : "ephemeral");
		return handle;
	}
	const hasExplicitCallerHome = Boolean(req.env?.HOME?.trim());
	const hasExplicitWindsurfKey = Object.entries(req.delegateAuthEnv ?? {}).some(
		([k, v]) => k.toUpperCase() === "WINDSURF_API_KEY" && typeof v === "string" && v.trim().length > 0,
	);
	let hostDevinCredentialsBuf: Buffer | null = null;
	if (spec.provider === "devin" && !hasSeedHome && !hasExplicitCallerHome) {
		if (!req.sandbox) {
			if (!(wantEphemeral && hasExplicitWindsurfKey)) return null;
		} else if (!hasExplicitWindsurfKey) {
			const hostCred = await readHostDevinCredentialsFile(baseEnv);
			if (!hostCred) {
				throw new Error(
					`Devin delegate under sandbox requires credentials, but no host credentials file was found or it is empty (${resolveHostDevinCredentialsFile(baseEnv)}). ` +
					`Run \`devin auth login\`, set LEAF_DELEGATE_DEVIN_SEED_HOME, or supply WINDSURF_API_KEY via delegateAuthEnv.`,
				);
			}
			hostDevinCredentialsBuf = hostCred.content;
		}
	}

	let seeded: SeededHomeHandle | null = null;
	if (wantEphemeral || (!trimmedActorId && (hasSeedHome || req.ephemeralHome === false || hostDevinCredentialsBuf !== null))) {
		const actorSeg = sanitizeHomeSegment(req.actorId, "worker");
		const runSeg = sanitizeHomeSegment(req.runId, crypto.randomBytes(6).toString("hex"));
		seeded = await prepareSeededHome({
			mode: "ephemeral", seedHomeDir: seedHomeDir || undefined, actorId: trimmedActorId || "worker",
			ephemeralRootDir: resolveEphemeralHomeRoot(baseEnv, { avoidDevShm: spec.provider === "codex" }), ephemeralPrefix: `leaf-wh-${actorSeg}-${runSeg}`,
			baseEnv: {}, seedSkipFilePatterns: [/^last_conversations\.json$/i],
		});
		req.onHomePrepared?.(seeded.homeDir, "ephemeral");
	} else if (
		trimmedActorId &&
		(req.controlledPi || (!hasExplicitCallerHome &&
		!(isLocalMode && !hasSeedHome && req.sandbox?.driver.mode !== "strict" && hostDevinCredentialsBuf === null)))
	) {
		seeded = await prepareSeededHome({
			mode: "persistent", persistentRootDir: resolvePersistentDelegateHomeRoot(baseEnv),
			slotId: resolveDelegatePersistentSlotId(spec.provider, req.runtimeId, seedHomeDir),
			actorId: trimmedActorId, seedHomeDir: seedHomeDir || undefined, baseEnv: {},
			seedSkipFilePatterns: [/^last_conversations\.json$/i], refreshSeedCredentials: true, trackActiveLease: true,
		});
		req.onHomePrepared?.(seeded.homeDir, "persistent");
	}
	if (seeded && hostDevinCredentialsBuf !== null) {
		try { await seedSingleDevinCredentialsFile(seeded.homeDir, hostDevinCredentialsBuf); }
		catch (err) { await seeded.cleanup().catch(() => {}); throw err; }
	}
	return seeded;
}

export function resetTurnForwarderTarget(
	turnForwarder: PersistentCtxProxyForwarder | null, ctxProxyKey: string | undefined,
	retargetedExistingForwarder: boolean, prevForwarderTarget: string | null,
): void {
	if (!turnForwarder || turnForwarder.isClosed) return;
	const isDaemonRetained = Boolean(ctxProxyKey?.startsWith("daemon-proxy:"));
	if (retargetedExistingForwarder) {
		const keepPrev = Boolean(isDaemonRetained && prevForwarderTarget && (isWindowsNamedPipe(prevForwarderTarget) || isExistingUnixSocket(prevForwarderTarget)));
		turnForwarder.setTarget(keepPrev ? prevForwarderTarget : null);
	} else if (!isDaemonRetained) {
		turnForwarder.setTarget(null);
	}
}

/** Worst-case wait ceiling for `session.seal()` before force-draining or cleaning up HOME/lease. */
export function computeDelegateForceSealWaitMs(killGraceMs: number, isPersistentOar: boolean): number {
	const safeGrace = Number.isFinite(killGraceMs) && killGraceMs > 0 ? killGraceMs : 0;
	if (isPersistentOar) return computeExternalOarDisposeBudgetMs(safeGrace > 0 ? safeGrace : undefined);
	return Math.max(200, safeGrace * 2);
}

export async function finalizeDelegateTurnCleanup(opts: {
	req: DelegateRunRequest; persistentPool: PersistentDelegateSessionPool;
	ownsNewForwarder: boolean; turnForwarder: PersistentCtxProxyForwarder | null;
	retargetedExistingForwarder: boolean; prevForwarderTarget: string | null;
	checkedOutPoolEntry: RetainedDelegateSession | null; poolEntrySettled: boolean;
	alreadyCheckedBackIn?: boolean;
	activeRetentionKey: string | null; seededHome: SeededHomeHandle | null;
	retainSessionAfterTurn: boolean; getLastHandle: () => SpawnedProcessHandle | null;
	trackedChildPid: number | null; sessionSealed: boolean; killGraceMs: number;
}): Promise<void> {
	if (opts.ownsNewForwarder && opts.turnForwarder) await opts.turnForwarder.close().catch(() => {});
	else resetTurnForwarderTarget(opts.turnForwarder, opts.req.ctxProxyKey, opts.retargetedExistingForwarder, opts.prevForwarderTarget);
	let checkedBackIn = opts.alreadyCheckedBackIn === true;
	if (opts.checkedOutPoolEntry && !opts.poolEntrySettled) {
		if (opts.checkedOutPoolEntry.evictOnRelease || opts.checkedOutPoolEntry.session.isSealed || opts.checkedOutPoolEntry.session.status().value.state === "exited") {
			if (opts.activeRetentionKey) await opts.persistentPool.releaseKey(opts.activeRetentionKey, opts.checkedOutPoolEntry).catch(() => {});
		} else {
			opts.persistentPool.checkin(opts.checkedOutPoolEntry);
			checkedBackIn = true;
		}
	}
	if (opts.seededHome && !opts.retainSessionAfterTurn && !checkedBackIn) {
		const detached = process.platform !== "win32";
		const liveChild = opts.getLastHandle()?.child;
		if (liveChild && liveChild.pid && liveChild.exitCode === null && liveChild.signalCode === null) {
			opts.seededHome.attachProcess({ pid: liveChild.pid, ...(detached ? { pgid: liveChild.pid } : {}), detached, graceMs: opts.killGraceMs });
		} else if (!opts.sessionSealed && opts.trackedChildPid !== null && opts.trackedChildPid > 1) {
			opts.seededHome.attachProcess({ pid: opts.trackedChildPid, ...(detached ? { pgid: opts.trackedChildPid } : {}), detached, graceMs: opts.killGraceMs });
		}
		await opts.seededHome.cleanup().catch(() => {});
	}
}

export function isCodexSessionInUseErr(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const rec = err as { code?: unknown; reason?: unknown; name?: unknown; message?: unknown };
	if (rec.code === "session_in_use" || (rec.name === "SessionUnavailableError" && rec.reason === "in_use")) return true;
	return /\balready\s+has\s+an?\s+active\s+writer\b|\bsession_in_use\b/i.test(typeof rec.message === "string" ? rec.message : String(err));
}

export function assembleDelegateText(deltaBuffer: BoundedTextBuffer, finalText: string | undefined, maxDeltaChars: number): string {
	const deltaCombined = deltaBuffer.toString();
	// Codex repeats the last streamed message as finalText, even after multiple tools.
	if (!finalText?.trim() || deltaCombined.trimEnd().endsWith(finalText.trim())) return deltaCombined;
	const deltaCoveredByFinal = finalText.includes(deltaCombined) ||
		(deltaBuffer.truncated && (finalText.length >= deltaCombined.length ||
			(deltaBuffer.headText.length > 0 && finalText.includes(deltaBuffer.headText)) ||
			(deltaBuffer.tailText.length > 0 && finalText.includes(deltaBuffer.tailText))));
	if (!deltaCoveredByFinal) return `${deltaCombined}\n${finalText}`;
	if (!deltaBuffer.truncated || finalText.length <= maxDeltaChars) return finalText;
	const bounded = new BoundedTextBuffer(maxDeltaChars);
	bounded.append(finalText);
	return bounded.toString();
}

export function validateRpcPayload<T extends { provider?: unknown; transport?: unknown; customSpec?: { transport?: unknown } }>(
	rawParams: unknown, method: string, validationError: (code: string, message: string, data?: unknown) => Error,
): Partial<T> {
	if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
		throw validationError("INVALID_PARAMS", `${method} requires an object params payload`);
	}
	const params = rawParams as Partial<T>;
	if (typeof params.provider !== "string" || !getDelegateProvider(params.provider)) {
		throw validationError("INVALID_PARAMS", `${method} requires a registered provider (got ${JSON.stringify(params.provider)})`);
	}
	try {
		assertSupportedDelegateTransport(params.transport);
		assertSupportedDelegateTransport(params.customSpec?.transport);
	} catch (err) {
		throw validationError("INVALID_PARAMS", err instanceof Error ? err.message : String(err));
	}
	return params;
}

export interface DelegateAdapterOptions {
	readonly onOrphanWorkDirEvict?: (entry: RetainedDelegateSession) => Promise<void> | void;
}

