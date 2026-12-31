// Execd delegate RPC runner & thin DelegateAdapter routed through @leaf/harness
// (HarnessDriverRegistry + resolveHarnessExecutionPlan + createHarnessDriverForPlan)
// backed by SandboxProcessSpawner / LocalProcessSpawner and PersistentDelegateSessionPool.

import { prepareControlledPi } from "../controlled-pi.ts";
import { PROVIDER_CONFIG_ENV_SPECS } from "./plan.ts";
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
	isPathWithinOrEqual, isWindowsNamedPipe, killProcessGroupBestEffort, nativeTranscriptReader, validateExistingWritableMountDirSync,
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
export function buildDelegateSpawnerAndDriver(opts: {
	baseEnv: NodeJS.ProcessEnv; spec: DelegateCliSpec; req: DelegateRunRequest;
	plan: HarnessExecutionPlan; seededHome: SeededHomeHandle | null;
	localPorts?: WorktreePorts;
	turnForwarder: PersistentCtxProxyForwarder | null; killGraceMs: number;
}) {
	const { baseEnv, spec, req, plan, seededHome, turnForwarder, killGraceMs } = opts;
	const explicitChildEnv: NodeJS.ProcessEnv = { ...(req.env ?? {}), ...(spec.extraEnv ?? {}), ...(seededHome ? seededHome.env : {}) };
	if (turnForwarder) explicitChildEnv.LEAF_CTX_PROXY_SOCK = turnForwarder.socketPath;
	if (!explicitChildEnv.GIT_TERMINAL_PROMPT?.trim()) explicitChildEnv.GIT_TERMINAL_PROMPT = baseEnv.GIT_TERMINAL_PROMPT?.trim() || "0";
	for (const k of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "GIT_ASKPASS"] as const) {
		if (!explicitChildEnv[k]?.trim() && baseEnv[k]?.trim()) explicitChildEnv[k] = baseEnv[k]!.trim();
	}
	applyHeadlessPagerEnvInPlace(explicitChildEnv);
	// Local non-strict agy homes isolate only `.gemini` (`agyProfileDir`) while intentionally preserving
	// the host HOME, XDG dirs, and other CLI config dirs computed by `localAgyHomeIsolation`.
	const agyInheritsHostHome = Boolean(seededHome?.agyProfileDir);
	const resolvedHome = agyInheritsHostHome
		? (explicitChildEnv.HOME?.trim() || "")
		: (seededHome?.homeDir ?? (explicitChildEnv.HOME?.trim() || ""));
	const homeIsolated = !agyInheritsHostHome && (
		Boolean(seededHome && seededHome.mode !== "inherit") ||
		(Boolean(req.env?.HOME?.trim()) && req.env!.HOME!.trim() !== baseEnv.HOME?.trim())
	);
	const scrubbedBaseEnvKeys: string[] = [];
	if (resolvedHome) {
		if (homeIsolated) {
			for (const cfg of PROVIDER_CONFIG_ENV_SPECS) {
				explicitChildEnv[cfg.envKey] = req.env?.[cfg.envKey]?.trim() || path.join(resolvedHome, ...cfg.relPath);
			}
			if (req.env?.OAR_PI_AGENT_DIR?.trim()) {
				explicitChildEnv.OAR_PI_AGENT_DIR = req.env.OAR_PI_AGENT_DIR.trim();
				if (req.env?.PI_CODING_AGENT_DIR?.trim()) {
					explicitChildEnv.PI_CODING_AGENT_DIR = req.env.PI_CODING_AGENT_DIR.trim();
				} else {
					delete explicitChildEnv.PI_CODING_AGENT_DIR;
					scrubbedBaseEnvKeys.push("PI_CODING_AGENT_DIR");
				}
			} else {
				delete explicitChildEnv.OAR_PI_AGENT_DIR;
				scrubbedBaseEnvKeys.push("OAR_PI_AGENT_DIR");
				explicitChildEnv.PI_CODING_AGENT_DIR = req.env?.PI_CODING_AGENT_DIR?.trim() || path.join(resolvedHome, ".pi", "agent");
			}
		} else if (
			spec.provider === "pi" &&
			!explicitChildEnv.PI_CODING_AGENT_DIR?.trim() &&
			!explicitChildEnv.OAR_PI_AGENT_DIR?.trim() &&
			!baseEnv.PI_CODING_AGENT_DIR?.trim() &&
			!baseEnv.OAR_PI_AGENT_DIR?.trim()
		) {
			explicitChildEnv.PI_CODING_AGENT_DIR = path.join(resolvedHome, ".pi", "agent");
		} else {
			const cfg = PROVIDER_CONFIG_ENV_SPECS.find((c) => c.provider === spec.provider);
			if (cfg && !explicitChildEnv[cfg.envKey]?.trim() && !baseEnv[cfg.envKey]?.trim()) {
				explicitChildEnv[cfg.envKey] = path.join(resolvedHome, ...cfg.relPath);
			}
		}
	}
	const resolvedCodexHome = explicitChildEnv.CODEX_HOME?.trim() || (!homeIsolated ? baseEnv.CODEX_HOME?.trim() : "");
	if (spec.provider === "codex" && resolvedCodexHome) ensureProviderConfigDirBestEffort(resolvedCodexHome);

	let sandboxSpawner: SandboxProcessSpawner | null = null;
	let baseSpawner: ProcessSpawner;
	let driverEnv: NodeJS.ProcessEnv;
	let getLastHandle: () => SpawnedProcessHandle | null = () => null;
	const effectiveBaseEnv = scrubbedBaseEnvKeys.length > 0
		? Object.fromEntries(Object.entries(baseEnv).filter(([k]) => !scrubbedBaseEnvKeys.includes(k.toUpperCase())))
		: baseEnv;
	if (req.sandbox) {
		const p: SandboxPolicy = req.sandbox.policy;
		sandboxSpawner = createSandboxProcessSpawner({
			driver: req.sandbox.driver, policy: p, baseEnv: effectiveBaseEnv, extraEnv: explicitChildEnv,
			providerSocket: req.controlledPi?.socketPath,
			delegateAuthEnv: req.delegateAuthEnv, upstreamProxyUrl: p.upstreamProxyUrl,
			noProxy: p.noProxy, allocatePort: p.allocatePort, killGraceMs, onSpawn: req.onSpawn,
			...(seededHome && seededHome.mode !== "inherit" ? { seededHomeDir: seededHome.homeDir } : {}),
		});
		baseSpawner = sandboxSpawner;
		getLastHandle = () => sandboxSpawner!.lastHandle;
		driverEnv = {};
	} else {
		driverEnv = ensureAccessibleChildTmpEnv(
			sanitizeSandboxChildEnv(effectiveBaseEnv, { ...explicitChildEnv, ...opts.localPorts?.env }, {
				allowDelegateAuthEnv: true,
				delegateAuthEnv: req.delegateAuthEnv,
				strict: false,
				...(scrubbedBaseEnvKeys.length > 0 ? { scrubEnvKeys: scrubbedBaseEnvKeys } : {}),
			}),
			{ actorId: req.actorId ?? explicitChildEnv.LEAF_ACTOR_ID, baseEnv: effectiveBaseEnv },
		);
		const local = createTrackingLocalSpawner(driverEnv, killGraceMs, req.onSpawn);
		baseSpawner = local.spawner;
		getLastHandle = local.getLastHandle;
	}

	let actualSpawnedArgs: string[] | null = null;
	const spawner: ProcessSpawner = {
		kind: baseSpawner.kind,
		spawn: (sr) => { actualSpawnedArgs = [...sr.args]; return baseSpawner.spawn(sr); },
	};
	const driver = createHarnessDriverForPlan(plan, spec, {
		driverEnv, spawner, launchWrapper: sandboxSpawner?.createLaunchWrapper(), cancelGraceMs: killGraceMs, isolateTmpDir: false,
		// Execd closes agy stdin after dispatch. Keep its persistent-session shutdown
		// timer from racing our exit drain and signalling the child before seal().
		persistentStdin: false,
		explicitBin: Boolean(req.customSpec?.bin?.trim()),
	});
	let openEnv: Record<string, string> | undefined;
	if (!req.sandbox && plan.isPersistentOar && req.delegateAuthEnv) {
		const granted: Record<string, string> = {};
		for (const k of Object.keys(req.delegateAuthEnv)) {
			const v = driverEnv[k];
			if (typeof v === "string" && v.length > 0) granted[k] = v;
		}
		if (Object.keys(granted).length > 0) openEnv = granted;
	}
	return {
		spawner, sandboxSpawner, driver, getLastHandle,
		// In sandbox mode driverEnv stays empty. Resolve the provider's actual
		// directory here without handing the child environment to the driver.
		readTranscript: req.sandbox && !req.controlledPi
			? nativeTranscriptReader(spec.provider, explicitChildEnv, req.cwd, seededHome?.agyProfileDir)
			: undefined,
		getActualSpawnedArgs: () => actualSpawnedArgs,
		setActualSpawnedArgs: (spawned: readonly string[]) => { actualSpawnedArgs = [...spawned]; },
		...(openEnv ? { openEnv } : {}),
	};
}

const DEFAULT_MAX_DELEGATE_DELTA_CHARS = 4 * 1024 * 1024;
