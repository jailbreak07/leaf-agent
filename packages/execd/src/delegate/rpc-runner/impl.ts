// Execd delegate RPC runner & thin DelegateAdapter routed through @leaf/harness
// (HarnessDriverRegistry + resolveHarnessExecutionPlan + createHarnessDriverForPlan)
// backed by SandboxProcessSpawner / LocalProcessSpawner and PersistentDelegateSessionPool.

import { prepareControlledPi } from "../controlled-pi.ts";
import { runDelegate } from "./run.ts";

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
export class DelegateAdapter {
	readonly baseEnv: NodeJS.ProcessEnv;
	readonly registry: DelegateProviderRegistry;
	readonly persistentPool: PersistentDelegateSessionPool;

	constructor(
		baseEnv: NodeJS.ProcessEnv = process.env,
		registry: DelegateProviderRegistry = defaultDelegateProviderRegistry,
		options?: DelegateAdapterOptions,
	) {
		this.baseEnv = baseEnv;
		this.registry = registry;
		this.persistentPool = new PersistentDelegateSessionPool({
			env: baseEnv,
			onOrphanWorkDirEvict:
				options?.onOrphanWorkDirEvict ??
				(async (entry) => {
					await evictExecdActorPersistentHomes(
						this.baseEnv,
						entry.actorId,
						new Map(),
						this.persistentPool,
					).catch(() => {});
				}),
		});
	}

	async closeSession(actorId: string): Promise<number> { return this.persistentPool.closeActor(actorId); }
	commitSessionWatermark(params: ExecdDelegateCommitWatermarkParams): boolean {
		return this.persistentPool.commitSessionWatermark(params);
	}
	async evictStaleSession(params: ExecdDelegateEvictStaleParams): Promise<number> {
		return this.persistentPool.evictStaleSession(params);
	}
	async evictRuntime(runtimeId: string, provider?: string): Promise<{ readonly evictedImmediate: number; readonly markedInUse: number; readonly total: number }> {
		return this.persistentPool.evictForRuntime(runtimeId, provider);
	}
	async evictWorkDir(worktreePath: string): Promise<{ readonly evictedImmediate: number; readonly markedInUse: number; readonly total: number }> {
		return this.persistentPool.evictForWorkDir(worktreePath);
	}
	async dispose(): Promise<void> { await this.persistentPool.disposeAll(); }
	resolveSpec(provider: DelegateProvider, override?: Partial<Omit<DelegateCliSpec, "provider">>, env?: NodeJS.ProcessEnv): DelegateCliSpec {
		return resolveDelegateSpec(provider, { ...this.baseEnv, ...(env ?? {}) }, override, this.registry);
	}

	resolvePlan(params: ExecdDelegateResolvePlanParams, env?: NodeJS.ProcessEnv): ExecdDelegateResolvePlanResult {
		const mergedEnv: NodeJS.ProcessEnv = { ...this.baseEnv, ...(env ?? {}) };
		const spec = resolveDelegateSpec(params.provider, mergedEnv, params.customSpec, this.registry);
		assertSupportedDelegateTransport(params.transport ?? spec.transport);
		const cwd = params.cwd?.trim() ? path.resolve(params.cwd) : process.cwd();
		const { plan, usesCustomArgsTemplate } = resolveDelegatePlan(spec, { ...params, prompt: "", cwd }, mergedEnv, cwd);
		const extracted = plan.effectiveModel;
		return {
			provider: spec.provider, effectiveModel: extracted.model ?? null, usesCustomArgsTemplate,
			...(extracted.ambiguous ? { ambiguousModel: true } : {}),
			...(extracted.candidateModels?.length ? { candidateModels: extracted.candidateModels } : {}),
		};
	}

	async run(req: DelegateRunRequest): Promise<DelegateRunResult> { return runDelegate(this, req); }
}

