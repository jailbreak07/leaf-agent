// Thin execd delegate RPC types, operator LEAF_DELEGATE_<P>_* override shell,
// and thin account-fatal compatibility wrappers delegating to @leaf/harness SSOT.

import {
	AGY_ARG_PROMPT_CLI_ARGS,
	BUILTIN_CLI_PROVIDER_SPECS,
	detectAccountFatal as detectHarnessAccountFatal,
	extractEffectiveModelFromArgs,
	parseFatalPatterns as parseDelegateFatalPatterns,
	renderCliArgsTemplate as renderArgsTemplate,
	resolveCliProviderBinEnvKeys,
	resolveCliProviderBinFromEnv,
	type ClassifiedFailure,
	type CliOutputFormat,
	type CliPromptMode,
	type CliProviderSpec,
	type DetectAccountFatalOptions,
	type HarnessEffort,
	type HarnessSandboxMode,
	type RuntimeEventBody,
	type UsageKind,
	type CredentialWritebackFailure,
	type WritebackSlotCredentialsResult,
} from "../../../harness/src/index.ts";
import type { AdmissionController, AdmissionLease, CgroupLimits } from "../admission/psi-cgroup.ts";
import type { WorkerCapabilityProxy, WorkerExecutionLease, WorkerProxyBgHandler } from "../capability/ctx-proxy.ts";
import type { SandboxDriver, SandboxPolicy } from "../sandbox/driver.ts";
import type {
	DelegateDispatchAuthorityResult,
	DelegateDispatchAuthorityVerifier,
	DelegateDispatchGuard,
	DelegatePreDispatchAbortReason,
	DelegateTurnLease,
} from "./dispatch-guard.ts";

export type {
	DelegateDispatchAuthorityResult,
	DelegateDispatchAuthorityVerifier,
	DelegateDispatchGuard,
	DelegatePreDispatchAbortReason,
};

export {
	extractEffectiveModelFromArgs,
	parseDelegateFatalPatterns,
	renderArgsTemplate,
	resolveCliProviderBinEnvKeys,
	type ClassifiedFailure,
	type DetectAccountFatalOptions,
};

export type BuiltinDelegateProvider = "agy" | "claude" | "codex" | "opencode" | "devin" | "kimi" | "pi" | "custom" | "mock";
export type DelegateProvider = BuiltinDelegateProvider | (string & {});
export const DELEGATE_PROVIDERS: readonly BuiltinDelegateProvider[] = [
	"agy", "claude", "codex", "opencode", "devin", "kimi", "pi", "custom", "mock",
];

export type DelegateOutputFormat = CliOutputFormat;
export type DelegatePromptMode = CliPromptMode;
export type DelegateEffort = HarnessEffort;
export type DelegateAgyMode = "auto" | "accept-edits" | "plan";
export type DelegateTransportKind = "cli-jsonl";

export function assertSupportedDelegateTransport(raw: unknown): DelegateTransportKind {
	if (raw === undefined || raw === null || raw === "") return "cli-jsonl";
	const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : String(raw);
	if (normalized === "" || normalized === "cli-jsonl") return "cli-jsonl";
	if (normalized === "acp-stdio") {
		throw new Error('Unsupported delegate transport "acp-stdio": ACP driver was removed; use "cli-jsonl"');
	}
	throw new Error(`Unsupported delegate transport "${String(raw)}": use "cli-jsonl"`);
}

export interface DelegateCliSpec extends CliProviderSpec {
	provider: DelegateProvider;
	transport?: DelegateTransportKind;
}

export interface DelegateArtifact { path: string; sizeBytes?: number; mimeType?: string; summary?: string; }
export interface AccountFatalInfo { statusCode?: number; code?: string; message: string; }

export interface DelegateUsage {
	inputTokens?: number; outputTokens?: number; thinkingTokens?: number;
	cacheReadTokens?: number; cacheWriteTokens?: number; contextTokens?: number; contextWindow?: number;
	totalTokens?: number; inputTokensIncludesCache?: boolean; costUsd?: number; usageKind?: UsageKind;
}

export type DelegateEvent =
	| { type: "native_transcript"; chunk: string; ts: number }
	| { type: "runtime_phase"; phase: "prompt_pending" | "prompt_settled" | "turn_ended" | "process_exited"; driver: string; ts: number }
	| { type: "start"; provider: DelegateProvider; command: string; args: readonly string[]; ts: number }
	| { type: "text"; text: string; ts: number; raw?: unknown }
	| { type: "text_delta"; text: string; ts: number; raw?: unknown }
	| { type: "thinking"; text: string; ts: number; raw?: unknown }
	| { type: "thinking_delta"; text: string; ts: number; raw?: unknown }
	| { type: "final_text"; text: string; ts: number; raw?: unknown }
	| { type: "session"; conversationId: string; sessionId?: string; ts: number; raw?: unknown }
	| { type: "admission_queued"; waitedMs: number; activeCount?: number; queuedCount?: number; maxConcurrency?: number; ts: number }
	| { type: "admission_acquired"; waitedMs: number; ts: number }
	| { type: "session_ready"; readyAtMs?: number; measured?: boolean; reason?: string; ts: number }
	| { type: "prompt_accepted"; acceptedAtMs?: number; ts: number }
	| { type: "step_update"; stepType?: string; state?: string; ts: number; raw?: unknown }
	| { type: "usage"; usage: DelegateUsage; messageId?: string; nativeTurnId?: string; contextWindow?: number; stale?: boolean; scope?: "step" | "result"; ts: number; raw?: unknown }
	| (Extract<RuntimeEventBody, { type: "compaction_updated" }> & { ts: number })
	| { type: "account_fatal"; statusCode?: number; code?: string; message: string; ts: number; raw?: unknown }
	| { type: "tool_use"; name: string; callId?: string; input?: unknown; ts: number; raw?: unknown }
	| { type: "tool_activity"; descendants: number | null; cpuAdvanced: boolean; cpuIdleMs?: number; quietMs: number; ts: number }
	| { type: "tool_updated"; callId: string; progress?: string; input?: unknown; keepsSavedCall?: boolean; ts: number; raw?: unknown }
	| { type: "tool_result"; name?: string; callId?: string; output?: unknown; isError?: boolean; ts: number; raw?: unknown }
	| { type: "tool_stdout"; text: string; callId?: string; ts: number; raw?: unknown }
	| { type: "artifact"; artifact: DelegateArtifact; ts: number; raw?: unknown }
	| { type: "json"; data: Record<string, unknown>; ts: number }
	| { type: "credential_writeback"; failure: CredentialWritebackFailure; ts: number }
	| { type: "stderr"; text: string; ts: number }
	| { type: "error"; message: string; code?: string; httpStatus?: number; failure?: ClassifiedFailure; ts: number; raw?: unknown }
	| { type: "exit"; exitCode: number | null; signal: NodeJS.Signals | null; timedOut: boolean; aborted: boolean; durationMs: number; ts: number };

export interface DelegateRunRequest {
	captureTranscript?: { cursor?: import("../../../platform/src/index.ts").NativeTranscriptCursor };
	controlledPi?: import("./controlled-pi.ts").ControlledPiConfig;
	provider: DelegateProvider; prompt: string; imageUrls?: readonly string[]; cwd: string;
	model?: string; conversationId?: string | null; forceFreshSession?: boolean; ctxProxyKey?: string;
	persistedSessionWatermark?: string | null;
	dispatchGuard?: DelegateDispatchGuard;
	verifyDispatchAuthority?: DelegateDispatchAuthorityVerifier;
	effort?: DelegateEffort; mode?: DelegateAgyMode; sandboxMode?: HarnessSandboxMode;
	subagents?: boolean; transport?: DelegateTransportKind;
	actorId?: string; runId?: string; runtimeId?: string; seedHomeDir?: string; ephemeralHome?: boolean;
	credentialSyncPaths?: readonly string[]; reauthEpoch?: number | null;
	onHomePrepared?: (homeDir: string, mode: "persistent" | "ephemeral") => void;
	vars?: Readonly<Record<string, string>>; extraArgs?: readonly string[];
	customSpec?: Partial<Omit<DelegateCliSpec, "provider">>;
	env?: NodeJS.ProcessEnv; delegateAuthEnv?: Readonly<Record<string, string>>;
	timeoutMs?: number; stalledToolTimeoutMs?: number; killGraceMs?: number; signal?: AbortSignal; artifactPaths?: readonly string[];
	sandbox?: { driver: SandboxDriver; policy: SandboxPolicy };
	onEvent?: (event: DelegateEvent) => void;
	onSpawn?: (pid: number) => void | Promise<void>;
	onPidTracked?: (pid: number) => void;
	executionLease?: WorkerExecutionLease | null;
	prepareColdCtxProxy?: () => Promise<Record<string, string> | void>;
	maxDeltaChars?: number; maxStderrChars?: number; expectedEffectiveModel?: string | null;
	onSessionRetained?: (
		attachCleanup: (fn: () => Promise<void> | void) => void,
		newlyRetained: boolean,
		bindRetainedCtxProxy?: (proxy: WorkerCapabilityProxy) => void,
	) => Promise<void> | void;
	onSessionReady?: (steer: NonNullable<ActiveDelegateEntry["steer"]>) => void;
}

export interface DelegateRunResult {
	provider: DelegateProvider; command: string; args: readonly string[];
	exitCode: number | null; signal: NodeJS.Signals | null; timedOut: boolean; aborted: boolean; durationMs: number;
	text: string; finalText?: string; conversationId?: string; sessionId?: string;
	usage?: DelegateUsage; accountFatal?: AccountFatalInfo; error?: string;
	structuredFailure?: ClassifiedFailure;
	ephemeralHomeDir?: string; persistentHomeDir?: string; credentialsWritten?: boolean;
	credentialWritebackResult?: WritebackSlotCredentialsResult;
	credentialWritebackFailure?: CredentialWritebackFailure;
	retainedSessionKey?: string; sessionRetained?: boolean; runId?: string;
	preDispatchAbortReason?: DelegatePreDispatchAbortReason;
	stderr: string; events: readonly DelegateEvent[]; artifacts: readonly DelegateArtifact[];
}

export interface ExecdDelegateRunParams {
	captureTranscript?: { cursor?: import("../../../platform/src/index.ts").NativeTranscriptCursor };
	controlledPi?: import("./controlled-pi.ts").ControlledPiConfig;
	runId?: string; provider: DelegateProvider; prompt: string; imageUrls?: readonly string[];
	workDir?: string; worktreeRoot: string; cwd?: string; writeScope?: readonly string[];
	actorId: string; actorKind?: string | null; parentId?: string | null; projectId?: string | null;
	model?: string; conversationId?: string | null; externalSessionId?: string | null; forceFreshSession?: boolean;
	persistedSessionWatermark?: string | null;
	dispatchGuard?: DelegateDispatchGuard;
	effort?: DelegateEffort; mode?: DelegateAgyMode; sandboxMode?: HarnessSandboxMode;
	subagents?: boolean; transport?: DelegateTransportKind;
	runtimeId?: string; seedHomeDir?: string; ephemeralHome?: boolean;
	credentialSyncPaths?: readonly string[]; reauthEpoch?: number | null;
	vars?: Readonly<Record<string, string>>; extraArgs?: readonly string[];
	customSpec?: Partial<Omit<DelegateCliSpec, "provider">>;
	runtimeEnv?: Record<string, string>; delegateAuthEnv?: Record<string, string>;
	timeoutMs?: number; stalledToolTimeoutMs?: number; killGraceMs?: number; artifactPaths?: readonly string[];
	sandboxPolicy?: Partial<Omit<SandboxPolicy, "worktreeRoot" | "writeScope">>;
	upstreamProxyUrl?: string; noProxy?: string; allocatePort?: boolean; cgroupLimits?: CgroupLimits;
	expectedEffectiveModel?: string | null;
}

export interface ExecdDelegateResolvePlanParams {
	provider: DelegateProvider; model?: string; effort?: DelegateEffort; mode?: DelegateAgyMode;
	sandboxMode?: HarnessSandboxMode; subagents?: boolean; transport?: DelegateTransportKind;
	cwd?: string; vars?: Readonly<Record<string, string>>; extraArgs?: readonly string[];
	customSpec?: Partial<Omit<DelegateCliSpec, "provider">>; runtimeEnv?: Record<string, string>;
}

export interface ExecdDelegateResolvePlanResult {
	provider: DelegateProvider; effectiveModel: string | null; usesCustomArgsTemplate: boolean;
	ambiguousModel?: boolean; candidateModels?: readonly string[];
}

export interface ExecdDelegateCancelParams { runId?: string; actorId?: string; reason?: string; terminal?: boolean; }
export interface ExecdDelegateCancelResult { runId: string; cancelled: boolean; }
export interface ExecdDelegateSteerParams { runId: string; actorId: string; inputId: string; text: string; }
export interface ExecdDelegateSteerResult { runId: string; ok: boolean; requestId?: string; code?: string; message?: string; }
export interface ExecdDelegateCommitWatermarkParams {
	actorId: string;
	retentionKey?: string;
	runId?: string;
	expectedPreviousWatermark?: string | null;
	watermark: string | null;
}
export interface ExecdDelegateCommitWatermarkResult {
	updated: boolean;
}
export interface ExecdDelegateEvictStaleParams {
	actorId: string;
	retentionKey?: string;
	runId?: string;
	expectedPreviousWatermark?: string | null;
}
export interface ExecdDelegateEvictStaleResult {
	evicted: number;
}

export interface ActiveDelegateEntry {
	actorId: string; controller: AbortController; lease: AdmissionLease | null; owner?: unknown;
	/** Published only after the Kernel has authorized this execution. */
	turnLease?: DelegateTurnLease;
	worktreeRoot?: string; workDir?: string; persistentHomeDir?: string; evictHomeOnExit?: boolean; done?: Promise<void>;
	childPid?: number; childPids?: Set<number>; forceCleanup?: () => Promise<void>;
	steer?: (inputId: string, text: string) => Promise<ExecdDelegateSteerResult>;
}

export interface ExecdDelegateAdapterHandle {
	run(req: DelegateRunRequest): Promise<DelegateRunResult>;
	resolvePlan?(params: ExecdDelegateResolvePlanParams, env?: NodeJS.ProcessEnv): ExecdDelegateResolvePlanResult;
	commitSessionWatermark?(params: ExecdDelegateCommitWatermarkParams): boolean;
	evictStaleSession?(params: ExecdDelegateEvictStaleParams): Promise<number>;
	closeSession(actorId: string): Promise<number | void>;
	evictRuntime?(
		runtimeId: string,
		provider?: string,
	): Promise<{ readonly evictedImmediate: number; readonly markedInUse: number; readonly total: number }>;
	evictWorkDir?(
		worktreePath: string,
	): Promise<{ readonly evictedImmediate: number; readonly markedInUse: number; readonly total: number }>;
	dispose(): Promise<void>;
	readonly persistentPool?: {
		getRetainedPersistentHomeDirs(): readonly string[];
		getRetainedWorkDirs?(): readonly string[];
		evictForWorkDir?(
			workDir: string,
		): Promise<{ readonly evictedImmediate: number; readonly markedInUse: number; readonly total: number }>;
		sweepIdle?(nowMs?: number): Promise<number>;
		waitPendingDisposalsForActor?(actorId: string): Promise<void>;
	};
}

export interface RunExecdDelegateContext {
	rawParams: unknown; env: NodeJS.ProcessEnv; socketPath: string; sandbox: SandboxDriver;
	admission: AdmissionController; activeDelegates: Map<string, ActiveDelegateEntry>;
	persistentHomeWorkDirs?: Map<string, { readonly actorId: string; readonly workDir: string }>;
	delegateAdapter?: ExecdDelegateAdapterHandle; owner?: unknown; bgProxyHandler?: WorkerProxyBgHandler;
	validateWorktree: (worktreeRoot: string, workDir: string, writeScope: readonly string[], tool: string) => { realWorktreeRoot: string; realWorkDir: string };
	filterEnv: (runtimeEnv: Record<string, unknown> | undefined) => Record<string, string>;
	onEvent: (event: DelegateEvent) => void;
	validationError: (code: string, message: string, data?: unknown) => Error;
	log?: (entry: Record<string, unknown>) => void;
}

/** Thin vendor-neutral compatibility wrapper over `@leaf/harness` `detectAccountFatal`. */
export function detectAccountFatal(
	message: string, statusCode?: number, code?: string, options?: DetectAccountFatalOptions,
): AccountFatalInfo | null {
	const fatal = detectHarnessAccountFatal(message, statusCode, code, { ...options, includeSupplementaryPermissionPatterns: true });
	if (!fatal) return null;
	const sc = fatal.httpStatus;
	const resolvedCode = code ?? (fatal.code && fatal.code !== "account_fatal" ? fatal.code : undefined) ?? (sc === 403 ? "http_403" : fatal.code);
	return { ...(sc !== undefined ? { statusCode: sc } : {}), ...(resolvedCode ? { code: resolvedCode } : {}), message };
}

/** Narrow stderr-only fatal detector delegating to `@leaf/harness` `detectAccountFatal`. */
export function detectStderrAccountFatal(stderr: string, options?: DetectAccountFatalOptions): AccountFatalInfo | null {
	const trimmed = stderr.trim();
	if (!trimmed) return null;
	const fatal = detectHarnessAccountFatal(trimmed, undefined, undefined, { ...options, includeSupplementaryPermissionPatterns: true });
	if (!fatal) return null;
	const sc = fatal.httpStatus;
	return { ...(sc !== undefined ? { statusCode: sc } : {}), code: sc === 403 ? "http_403" : "account_fatal", message: trimmed.slice(0, 512) };
}

const cloneSpec = (s: DelegateCliSpec): DelegateCliSpec => ({
	...s, argsTemplate: [...s.argsTemplate], ...(s.extraEnv ? { extraEnv: { ...s.extraEnv } } : {}),
});

export class DelegateProviderRegistry {
	private readonly specs = new Map<string, DelegateCliSpec>();
	constructor(initial: readonly DelegateCliSpec[] = BUILTIN_CLI_PROVIDER_SPECS.map((s) => cloneSpec({ ...s, transport: "cli-jsonl" }))) {
		for (const s of initial) this.register(s);
	}
	register(spec: DelegateCliSpec): void {
		const key = spec.provider.trim();
		if (!key) throw new Error("Delegate provider name must be non-empty");
		this.specs.set(key, cloneSpec({ ...spec, provider: key }));
	}
	unregister(provider: DelegateProvider): boolean { return this.specs.delete(provider); }
	get(provider: DelegateProvider): DelegateCliSpec | undefined { const s = this.specs.get(provider); return s ? cloneSpec(s) : undefined; }
	has(provider: DelegateProvider): boolean { return this.specs.has(provider); }
	list(): DelegateCliSpec[] { return [...this.specs.values()].map(cloneSpec); }
}

export const defaultDelegateProviderRegistry = new DelegateProviderRegistry();
export const registerDelegateProvider = (spec: DelegateCliSpec): void => defaultDelegateProviderRegistry.register(spec);
export const unregisterDelegateProvider = (provider: DelegateProvider): boolean => defaultDelegateProviderRegistry.unregister(provider);
export const getDelegateProvider = (provider: DelegateProvider): DelegateCliSpec | undefined => defaultDelegateProviderRegistry.get(provider);
export const listDelegateProviders = (): DelegateCliSpec[] => defaultDelegateProviderRegistry.list();
export const providerEnvPrefix = (p: DelegateProvider): string => `LEAF_DELEGATE_${p.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;

function parseArgsEnv(raw: string): string[] {
	const trimmed = raw.trim();
	if (trimmed.startsWith("[")) {
		const parsed = JSON.parse(trimmed);
		if (!Array.isArray(parsed) || !parsed.every((i) => typeof i === "string")) throw new Error(`Invalid JSON args array: ${raw}`);
		return parsed;
	}
	return trimmed === "" ? [] : trimmed.split(/\s+/);
}

/** Operator override shell (`LEAF_DELEGATE_<P>_BIN|ARGS|OUTPUT|PROMPT_MODE|TRANSPORT` + `customSpec`) backed by `@leaf/harness` specs. */
export function resolveDelegateSpec(
	provider: DelegateProvider,
	env: NodeJS.ProcessEnv = process.env,
	override?: Partial<Omit<DelegateCliSpec, "provider">>,
	registry: DelegateProviderRegistry = defaultDelegateProviderRegistry,
): DelegateCliSpec {
	const base = registry.get(provider);
	if (!base) throw new Error(`Unsupported delegate provider: ${String(provider)}`);
	const pfx = providerEnvPrefix(provider);
	const envBin = resolveCliProviderBinFromEnv(provider, env);
	const envArgs = env[`${pfx}_ARGS`];
	const envOut = env[`${pfx}_OUTPUT`]?.trim().toLowerCase();
	const envPm = env[`${pfx}_PROMPT_MODE`]?.trim().toLowerCase();
	const envTr = env[`${pfx}_TRANSPORT`]?.trim().toLowerCase();

	const outputFormat: DelegateOutputFormat = override?.outputFormat ?? (envOut === "jsonl" || envOut === "text" ? envOut : base.outputFormat);
	const promptMode: DelegatePromptMode = override?.promptMode ?? (envPm === "arg" || envPm === "stdin" ? envPm : base.promptMode);
	const transport = assertSupportedDelegateTransport(override?.transport ?? (envTr || base.transport));
	const bin = override?.bin !== undefined ? override.bin.trim() : (envBin || base.bin);
	if (!bin) {
		throw new Error(
			`No binary configured for delegate provider "${provider}". Set ${resolveCliProviderBinEnvKeys(provider).join(" / ")} or pass customSpec.bin.`,
		);
	}

	const argsTemplate = override?.argsTemplate ? [...override.argsTemplate]
		: envArgs !== undefined ? parseArgsEnv(envArgs)
		: provider === "agy" && promptMode === "arg" ? [...AGY_ARG_PROMPT_CLI_ARGS]
		: [...base.argsTemplate];
	const extraEnv = base.extraEnv || override?.extraEnv ? { ...(base.extraEnv ?? {}), ...(override?.extraEnv ?? {}) } : undefined;
	return {
		provider, bin, argsTemplate, outputFormat, promptMode, transport,
		...(override?.modelFlag ?? base.modelFlag ? { modelFlag: override?.modelFlag ?? base.modelFlag } : {}),
		...(override?.resumeFlag ?? base.resumeFlag ? { resumeFlag: override?.resumeFlag ?? base.resumeFlag } : {}),
		...(override?.effortFlag ?? base.effortFlag ? { effortFlag: override?.effortFlag ?? base.effortFlag } : {}),
		...(extraEnv ? { extraEnv } : {}),
	};
}
