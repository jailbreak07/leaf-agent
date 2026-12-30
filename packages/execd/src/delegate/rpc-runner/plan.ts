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
export function hasExplicitOarNativeCost(native: unknown): boolean {
	if (!native || typeof native !== "object" || Array.isArray(native)) return false;
	const isNonNeg = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v) && v >= 0;
	const asRec = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
	const obj = native as Record<string, unknown>;
	const usage = asRec(obj.usage);
	const result = asRec(obj.result);
	const tokenUsage = asRec(obj.tokenUsage);
	const tokenUsageTotal = asRec(tokenUsage?.total);
	return [
		obj.costCents, obj.cost_cents, obj.total_cost_usd, obj.cost_usd, obj.costUsd,
		usage?.total_cost_usd, usage?.cost_usd, result?.total_cost_usd, result?.cost_usd,
		tokenUsage?.costCents, tokenUsage?.cost_cents, tokenUsage?.total_cost_usd, tokenUsage?.totalCostUsd, tokenUsage?.cost_usd, tokenUsage?.costUsd,
		tokenUsageTotal?.costCents, tokenUsageTotal?.cost_cents, tokenUsageTotal?.total_cost_usd, tokenUsageTotal?.cost_usd,
	].some(isNonNeg);
}

export function mapUsage(
	u: UsageSnapshot,
	contextTokens?: number,
	present?: { cacheRead?: boolean; cacheWrite?: boolean; cost?: boolean },
): DelegateUsage {
	// Folded usage can carry a stale reading or one from a previous turn. Only project the caller's selection.
	return {
		inputTokens: u.inputTokens, outputTokens: u.outputTokens,
		...(u.thinkingTokens !== undefined && u.thinkingTokens > 0 ? { thinkingTokens: u.thinkingTokens } : {}),
		...(u.cacheReadTokens !== undefined && (present ? present.cacheRead : true) ? { cacheReadTokens: u.cacheReadTokens } : {}),
		...(u.cacheWriteTokens !== undefined && (present ? present.cacheWrite : true) ? { cacheWriteTokens: u.cacheWriteTokens } : {}),
		...(contextTokens !== undefined ? { contextTokens } : {}),
		...(u.totalTokens !== undefined ? { totalTokens: u.totalTokens } : {}),
		...(typeof u.inputTokensIncludesCache === "boolean" ? { inputTokensIncludesCache: u.inputTokensIncludesCache } : {}),
		...(u.costCents !== undefined && (present ? present.cost : true) ? { costUsd: Math.round((u.costCents / 100) * 1e8) / 1e8 } : {}),
		...(u.usageKind !== undefined ? { usageKind: u.usageKind } : {}),
	};
}

export function resolveDelegatePlan(
	spec: DelegateCliSpec, req: DelegateRunRequest, mergedEnv: NodeJS.ProcessEnv, cwd: string,
): { plan: HarnessExecutionPlan; usesCustomArgsTemplate: boolean } {
	const usesCustomArgsTemplate = Boolean(req.customSpec?.argsTemplate || mergedEnv[`${providerEnvPrefix(spec.provider)}_ARGS`] !== undefined);
	const effectiveEnv: NodeJS.ProcessEnv | undefined =
		req.env ||
		mergedEnv.LEAF_CODEX_DISABLE_WORKSPACE_NETWORK !== undefined ||
		mergedEnv.LEAF_HARNESS_DRIVER !== undefined
			? {
					...(mergedEnv.LEAF_CODEX_DISABLE_WORKSPACE_NETWORK !== undefined
						? { LEAF_CODEX_DISABLE_WORKSPACE_NETWORK: mergedEnv.LEAF_CODEX_DISABLE_WORKSPACE_NETWORK } : {}),
					...(mergedEnv.LEAF_HARNESS_DRIVER !== undefined
						? { LEAF_HARNESS_DRIVER: mergedEnv.LEAF_HARNESS_DRIVER } : {}),
					...(req.env ?? {}),
				}
			: undefined;
	const plan = resolveHarnessExecutionPlan({
		spec, prompt: req.prompt, cwd, model: req.model, conversationId: req.conversationId,
		forceFreshSession: req.forceFreshSession, effort: req.effort as HarnessEffort | undefined,
		mode: req.mode, sandboxMode: req.sandboxMode,
		readOnly: req.sandbox?.policy.writeScope !== undefined && !hasWritableScope(req.sandbox.policy.writeScope),
		subagents: req.subagents, vars: req.vars, extraArgs: req.extraArgs, env: effectiveEnv,
		hasCustomArgsTemplate: usesCustomArgsTemplate, hasCustomBinOverride: Boolean(req.customSpec?.bin),
	});
	return { plan, usesCustomArgsTemplate };
}

export function formatExpectedEffectiveModel(extracted: ExtractedEffectiveModel): string | null {
	if (!extracted.ambiguous) return extracted.model ?? null;
	const candidates = extracted.candidateModels?.length ? extracted.candidateModels : extracted.model ? [extracted.model] : [];
	return `__AMBIGUOUS__:${candidates.join(",")}`;
}

export const PROVIDER_CONFIG_ENV_SPECS = [
	{ provider: "codex", envKey: "CODEX_HOME", relPath: [".codex"] },
	{ provider: "claude", envKey: "CLAUDE_CONFIG_DIR", relPath: [".claude"] },
	{ provider: "kimi", envKey: "KIMI_CODE_HOME", relPath: [".kimi-code"] },
	{ provider: "opencode", envKey: "OPENCODE_CONFIG_DIR", relPath: [".config", "opencode"] },
] as const;

export function clearExecutionLeaseBestEffort(proxy: WorkerCapabilityProxy | null | undefined): void {
	if (!proxy) return;
	try { proxy.setExecutionLease(null); } catch { /* ignore */ }
}

