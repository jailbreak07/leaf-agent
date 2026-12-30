// Execd delegate RPC runner & thin DelegateAdapter routed through @leaf/harness
// (HarnessDriverRegistry + resolveHarnessExecutionPlan + createHarnessDriverForPlan)
// backed by SandboxProcessSpawner / LocalProcessSpawner and PersistentDelegateSessionPool.

import { prepareControlledPi } from "./controlled-pi.ts";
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
} from "../../../harness/src/index.ts";
import {
	applyHeadlessPagerEnvInPlace, createDeliverablesTurnTracker, isDeliverablesDirOrDescendant, isDeliverablesWithinRoot,
	isPathWithinOrEqual, isWindowsNamedPipe, killProcessGroupBestEffort, validateExistingWritableMountDirSync,
} from "../../../platform/src/index.ts";
import type { AdmissionLease } from "../admission/psi-cgroup.ts";
import type { WorkerCapabilityProxy } from "../capability/ctx-proxy.ts";
import { isExistingUnixSocket } from "../capability/proxy-socket-perms.ts";
import { parseExecutionLeaseFromEnv, prepareWorkerProxySandboxPolicy } from "../capability/worker-proxy-policy.ts";
import { ensureAccessibleChildTmpEnv, SandboxUnavailableError, sanitizeSandboxChildEnv, type SandboxPolicy } from "../sandbox/driver.ts";
import { prepareWorktreePorts, type WorktreePorts } from "../sandbox/port-lease.ts";
import { prepareAllowedRwBinds } from "../tools/file-tools.ts";
import { isWithinWriteScope, WriteScopeViolationError } from "../worktree/driver.ts";
import { hasWritableScope, isNonBlankScopeEntry, parseWriteScopeEntry } from "../worktree/scope.ts";
import { monitorSilentTools } from "./tool-activity.ts";
import { PersistentCtxProxyForwarder } from "./ctx-proxy-forwarder.ts";
import {
	resolveDelegateTurnLease,
	verifyDelegateDispatchAuthority,
	watchDelegateLease,
	type DelegatePreDispatchAbortReason,
} from "./dispatch-guard.ts";
import { fenceDelegateTurn, waitForActiveDelegateDrain } from "./turn-fence.ts";
import {
	evictExecdActorPersistentHomes, isEphemeralHomeForcedByEnv, readHostDevinCredentialsFile,
	recordPersistentHomeWorkDir, resolveDelegatePersistentSlotId, resolveHostDevinCredentialsFile,
	resolvePreRegisteredPersistentHomeDir, seedSingleDevinCredentialsFile, sweepExecdDelegateHomes,
} from "./home-gc.ts";
import {
	buildPersistentDelegateKey, PersistentDelegateSessionPool, type RetainedDelegateSession,
} from "./persistent-pool.ts";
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
} from "./provider-registry.ts";
import {
	collectFileArtifacts, createSandboxProcessSpawner, createTrackingLocalSpawner,
	type SandboxProcessSpawner,
} from "./sandbox-spawner.ts";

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
} from "./provider-registry.ts";

function hasExplicitOarNativeCost(native: unknown): boolean {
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

function mapUsage(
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

function resolveDelegatePlan(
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

function formatExpectedEffectiveModel(extracted: ExtractedEffectiveModel): string | null {
	if (!extracted.ambiguous) return extracted.model ?? null;
	const candidates = extracted.candidateModels?.length ? extracted.candidateModels : extracted.model ? [extracted.model] : [];
	return `__AMBIGUOUS__:${candidates.join(",")}`;
}

const PROVIDER_CONFIG_ENV_SPECS = [
	{ provider: "codex", envKey: "CODEX_HOME", relPath: [".codex"] },
	{ provider: "claude", envKey: "CLAUDE_CONFIG_DIR", relPath: [".claude"] },
	{ provider: "kimi", envKey: "KIMI_CODE_HOME", relPath: [".kimi-code"] },
	{ provider: "opencode", envKey: "OPENCODE_CONFIG_DIR", relPath: [".config", "opencode"] },
] as const;

function clearExecutionLeaseBestEffort(proxy: WorkerCapabilityProxy | null | undefined): void {
	if (!proxy) return;
	try { proxy.setExecutionLease(null); } catch { /* ignore */ }
}

function buildDelegateSpawnerAndDriver(opts: {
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
		getActualSpawnedArgs: () => actualSpawnedArgs,
		setActualSpawnedArgs: (spawned: readonly string[]) => { actualSpawnedArgs = [...spawned]; },
		...(openEnv ? { openEnv } : {}),
	};
}

const DEFAULT_MAX_DELEGATE_DELTA_CHARS = 4 * 1024 * 1024;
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

function createTurnDeliverablesTracker(req: DelegateRunRequest, cwd: string, isReadOnlyTurn: boolean) {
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

function createDelegateStreamCollector(opts: {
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

async function prepareDelegateSeededHome(opts: {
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

function resetTurnForwarderTarget(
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

async function finalizeDelegateTurnCleanup(opts: {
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

function isCodexSessionInUseErr(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const rec = err as { code?: unknown; reason?: unknown; name?: unknown; message?: unknown };
	if (rec.code === "session_in_use" || (rec.name === "SessionUnavailableError" && rec.reason === "in_use")) return true;
	return /\balready\s+has\s+an?\s+active\s+writer\b|\bsession_in_use\b/i.test(typeof rec.message === "string" ? rec.message : String(err));
}

function assembleDelegateText(deltaBuffer: BoundedTextBuffer, finalText: string | undefined, maxDeltaChars: number): string {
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

function validateRpcPayload<T extends { provider?: unknown; transport?: unknown; customSpec?: { transport?: unknown } }>(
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

	async run(req: DelegateRunRequest): Promise<DelegateRunResult> {
		const mergedEnv: NodeJS.ProcessEnv = { ...this.baseEnv, ...(req.env ?? {}) };
		const spec = resolveDelegateSpec(req.provider, mergedEnv, req.customSpec, this.registry);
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
			dbPath: resolveSlotCredentialLockBase({ env: this.baseEnv, seedHomeDir }),
			agentType: spec.provider, env: this.baseEnv, credentialSyncPaths: req.credentialSyncPaths,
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
					env: this.baseEnv,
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
						await this.persistentPool.releaseKey(activeRetentionKey, checkedOutPoolEntry).catch(() => {});
					} else {
						this.persistentPool.checkin(checkedOutPoolEntry);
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
			const envForceEphemeral = isEphemeralHomeForcedByEnv(this.baseEnv) || isEphemeralHomeForcedByEnv(mergedEnv);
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
				checkedOutPoolEntry = this.persistentPool.checkoutReusable(activeRetentionKey, {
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
					seededHome = await prepareDelegateSeededHome({ baseEnv: this.baseEnv, spec, req, trimmedActorId, seedHomeDir, wantEphemeral });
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
				localPorts = await prepareWorktreePorts(cwd, this.baseEnv, explicitPort);
			}
			const spawnerSetup = existingRetained
				? null
				: buildDelegateSpawnerAndDriver({
						baseEnv: this.baseEnv, spec, req: effectiveReqEnv === req.env ? req : { ...req, env: effectiveReqEnv },
						plan, seededHome, turnForwarder, killGraceMs, localPorts,
					});
			if (spawnerSetup) getLastHandle = spawnerSetup.getLastHandle;
			if (isAbortedOrTimedOut()) return buildCancelledResult();
			// Fence eviction when retained sessions exist. On an empty pool the
			// pre-open check below already covers proxy startup and HOME setup.
			if (existingRetained || (trimmedActorId && this.persistentPool.size > 0)) {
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
				if (trimmedActorId) await this.persistentPool.evictIdleForActor(trimmedActorId, retentionKey ?? undefined);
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
							if (trimmedActorId) await this.persistentPool.evictIdleForActorProvider(trimmedActorId, spec.provider, retentionKey ?? undefined);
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
					await this.persistentPool.releaseKey(retentionKey, existingRetained).catch(() => {});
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
						await this.persistentPool.retain(entryToRetain);
						retainSessionAfterTurn = true; poolEntrySettled = true;
						activeRetainedDaemonProxy = null; newlyRetainedDaemonProxy = null;
						turnForwarder = null; ownsNewForwarder = false; retargetedExistingForwarder = false;
					} catch (retainErr) {
						if (existingRetained) { await this.persistentPool.releaseKey(retentionKey, existingRetained).catch(() => {}); poolEntrySettled = true; }
						else for (let i = addedCleanups.length - 1; i >= 0; i -= 1) await Promise.resolve().then(() => addedCleanups[i]!()).catch(() => {});
						throw retainErr;
					}
				} else if (retentionKey && existingRetained) {
					clearExecutionLeaseBestEffort(activeRetainedDaemonProxy);
					activeRetainedDaemonProxy = null;
					await this.persistentPool.releaseKey(retentionKey, existingRetained);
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
				req, persistentPool: this.persistentPool, ownsNewForwarder, turnForwarder,
				retargetedExistingForwarder, prevForwarderTarget, checkedOutPoolEntry, poolEntrySettled,
				alreadyCheckedBackIn: checkedBackIn,
				activeRetentionKey, seededHome, retainSessionAfterTurn, getLastHandle,
				trackedChildPid, sessionSealed: Boolean(activeSession?.isSealed), killGraceMs,
			});
		}
	}
}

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
			lease = await ctx.admission.acquire(runId, { limits: params.cgroupLimits, signal: controller.signal });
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
		const preparedProxy = await prepareWorkerProxySandboxPolicy({
			worktreeRoot: realWorktreeRoot, cwd: realWorkDir, writeScope, sandbox: ctx.sandbox,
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
				sandbox: { driver: ctx.sandbox, policy: preparedProxy.policy },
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
