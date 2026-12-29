// Shared D7 §4.2–§4.5 runtime delegation, setup, and doctor contracts for @leaf/node and @leaf/desktop.
// Node 24 erasable TypeScript syntax only (no enums, namespaces, or parameter properties).

import type { TurnEffort, TurnSandboxMode, TurnUsage } from '../protocol.ts';
import type { TurnCapabilityMount } from '../guardrails/turn-scope-guard.ts';
import type { FetchLike } from '../scan/types.ts';

export type RuntimeReadiness =
  | 'not_found'
  | 'discovered'
  | 'unsupported'
  | 'needs_sign_in'
  | 'needs_selection'
  | 'unverified'
  | 'verified'
  | 'unavailable';

export type RuntimeInferenceState = 'untested' | 'succeeded' | 'failed';

export type RuntimeDriverKind = 'api' | 'cli' | 'local_model' | 'desktop_app';

export interface RuntimeCommandProbeOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** Optional UTF-8 text delivered on child stdin (avoids OS argv E2BIG for long prompts). */
  readonly stdin?: string;
  /** Optional per-stream stdout/stderr capture ceiling in bytes (defaults to bounded streaming cap). */
  readonly maxOutputBytes?: number;
  /** Optional real-time UTF-8 chunk callbacks invoked as child stdout/stderr arrives before process exit. */
  readonly onStdoutChunk?: (chunk: string) => void;
  readonly onStderrChunk?: (chunk: string) => void;
  /** Reap an AGY-style child tree shortly after a successful result frame. */
  readonly postResultReclaimMs?: number;
}

export interface RuntimeCommandProbeResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
  readonly aborted?: boolean;
  readonly errorCode?: string;
  readonly stdoutTruncated?: boolean;
  readonly stderrTruncated?: boolean;
}

export type RuntimeCommandProbe = (
  binaryPath: string,
  args: readonly string[],
  options: RuntimeCommandProbeOptions,
) => Promise<RuntimeCommandProbeResult>;

export interface DiscoveryContext {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly runCommand?: RuntimeCommandProbe;
  readonly fetchFn?: FetchLike;
  readonly pathExists?: (filePath: string) => boolean;
  readonly now?: () => number;
}

export interface RuntimeCandidate {
  readonly runtimeId: string;
  readonly label: string;
  readonly kind: RuntimeDriverKind;
  readonly binaryPath?: string;
  readonly endpoint?: string;
  readonly appPath?: string;
  readonly models?: readonly string[];
  readonly selectedModel?: string;
  readonly metadata?: Readonly<Record<string, string | number | boolean>>;
}

export interface RuntimeEvidence {
  readonly runtimeId: string;
  readonly label?: string;
  readonly kind?: RuntimeDriverKind;
  readonly state: RuntimeReadiness;
  readonly authenticated?: boolean;
  readonly version?: string;
  readonly checkedAt: number;
  readonly inference: RuntimeInferenceState;
  readonly reasonCode?: string;
  readonly nextAction?: string;
  readonly binaryPath?: string;
  readonly endpoint?: string;
  readonly models?: readonly string[];
}

export interface TurnRequest {
  readonly sandboxMode?: TurnSandboxMode;
  readonly capabilityMount?: TurnCapabilityMount;
  readonly runtimeId: string;
  readonly prompt: string;
  readonly model?: string;
  readonly effort?: TurnEffort;
  readonly goals?: boolean;
  readonly subagents?: boolean;
  readonly cwd?: string;
  /** Optional per-turn deliverables staging directory outside `cwd` (remote-cas). */
  readonly deliverablesDir?: string;
  readonly timeoutMs?: number;
  readonly maxOutputTokens?: number;
  /** Optional prior driver session/thread ID to resume natively across turns. */
  readonly resumeSessionId?: string;
}

export interface TurnResultMetrics {
  readonly model?: string;
  readonly usage?: TurnUsage;
  /** Per-model components of a single turn total, used only for local pricing. */
  readonly modelUsage?: readonly { model: string; usage: TurnUsage }[];
}

export type TurnEvent =
  | {
      readonly type: 'started';
      readonly runtimeId: string;
      readonly model?: string;
      readonly sessionId?: string;
      readonly timestamp: number;
    }
  | {
      readonly type: 'delta';
      readonly text: string;
      readonly timestamp: number;
    }
  | (TurnResultMetrics & {
      readonly type: 'completed';
      readonly text: string;
      readonly runtimeId: string;
      readonly sessionId?: string;
      readonly latencyMs: number;
      readonly timestamp: number;
    })
  | (TurnResultMetrics & {
      readonly type: 'error';
      readonly code: string;
      readonly message: string;
      readonly stderr?: string;
      /** Partial step counters, never a native session total. */
      readonly stepUsage?: boolean;
      readonly timestamp: number;
    });

export interface RuntimeDriver {
  /** Remote execution requires an explicit enforcement contract. */
  readonly sandboxModes?: readonly TurnSandboxMode[];
  readonly supportsCapabilityMount?: (mount: TurnCapabilityMount) => boolean;
  /** Whether this driver natively supports resuming a prior CLI/harness session via `resumeSessionId`. */
  readonly supportsSessionResume?: boolean;
  readonly id: string;
  readonly label: string;
  readonly kind: RuntimeDriverKind;

  discover(context: DiscoveryContext): Promise<RuntimeCandidate[]>;
  inspect(candidate: RuntimeCandidate, context?: DiscoveryContext): Promise<RuntimeEvidence>;
  execute(
    request: TurnRequest,
    signal: AbortSignal,
    context?: Partial<DiscoveryContext>,
  ): AsyncIterable<TurnEvent>;
}

export interface SetupPolicyChange {
  readonly op: 'set_default_runtime' | 'keep_default_runtime' | 'clear_default_runtime';
  readonly runtimeId: string | null;
  readonly model?: string | null;
  readonly reason: string;
}

export interface SetupDiagnostic {
  readonly code: string;
  readonly severity: 'info' | 'warning' | 'error';
  readonly message: string;
  readonly runtimeId?: string;
  readonly nextAction?: string;
}

export type SetupSelectionSource =
  | 'explicit_user'
  | 'existing_default'
  | 'recommended_candidate'
  | 'none';

export interface SetupPlan {
  readonly planId: string;
  readonly basePolicyRev: number;
  readonly createdAt: number;
  readonly selectedRuntimeId?: string;
  readonly selectedModel?: string;
  readonly selectionSource: SetupSelectionSource;
  readonly requiresUserConfirmation: boolean;
  readonly candidates: readonly RuntimeEvidence[];
  readonly changes: readonly SetupPolicyChange[];
  readonly warnings: readonly SetupDiagnostic[];
  readonly nextAction?: string;
}

export type SetupVerifyOutcome = 'READY' | 'CONFIGURED_UNVERIFIED' | 'ACTION_REQUIRED';

export interface ConfiguredRuntimeBinding {
  readonly runtimeId: string;
  readonly model: string | null;
  readonly configuredAt: number;
  readonly lastVerifiedAt: number | null;
  readonly lastInferenceState: RuntimeInferenceState;
}

export interface NodeSetupPolicyState {
  readonly schemaVersion: 1;
  readonly policyRev: number;
  readonly updatedAt: number;
  readonly defaultRuntimeId: string | null;
  readonly defaultModel: string | null;
  readonly selectionOrigin: 'explicit_user' | 'confirmed_plan' | null;
  readonly lastAppliedPlanId: string | null;
  readonly configuredRuntimes: readonly ConfiguredRuntimeBinding[];
  readonly enrichment: {
    readonly mcpAutoEnabled: false;
    readonly primaryBrowserAutoEnabled: false;
    readonly desktopControlAutoEnabled: false;
  };
  readonly cloud: {
    readonly mode: 'disabled' | 'paired';
  };
}

export interface SetupApplyResult {
  readonly applied: boolean;
  readonly changed: boolean;
  readonly planId: string;
  readonly policyRev: number;
  readonly outcome: SetupVerifyOutcome;
  readonly policy: NodeSetupPolicyState;
  readonly configPath: string;
  readonly warnings: readonly SetupDiagnostic[];
  readonly nextAction?: string;
}

export const DOCTOR_EXIT_CODES = {
  OK: 0,
  USER_ACTION_REQUIRED: 10,
  NO_SUPPORTED_RUNTIME: 11,
  AUTH_OR_CONFIG_REQUIRED: 12,
  RUNTIME_UNAVAILABLE: 13,
  VERIFY_TIMEOUT: 14,
  INTERNAL_ERROR: 20,
} as const;

export type DoctorExitCode = (typeof DOCTOR_EXIT_CODES)[keyof typeof DOCTOR_EXIT_CODES];

export interface SetupVerifyResult {
  readonly runtimeId: string | null;
  readonly outcome: SetupVerifyOutcome;
  readonly exitCode: DoctorExitCode;
  readonly evidence: RuntimeEvidence | null;
  readonly responseText?: string;
  readonly latencyMs: number;
  readonly reasonCode?: string;
  readonly nextAction?: string;
}

export interface DoctorCheck {
  readonly id: string;
  readonly status: 'ok' | 'required' | 'warn' | 'fail' | 'skipped';
  readonly reasonCode?: string;
  readonly detail?: string;
  readonly nextAction?: string;
}

export type DoctorOverallStatus =
  | 'ready'
  | 'configured_unverified'
  | 'action_required'
  | 'error';

export interface DoctorReport {
  readonly schemaVersion: 1;
  readonly status: DoctorOverallStatus;
  readonly exitCode: DoctorExitCode;
  readonly localNode: 'running' | 'stopped' | 'error' | 'unknown';
  readonly cloud: 'disabled' | 'paired';
  readonly defaultRuntime: string | null;
  readonly inference: RuntimeInferenceState;
  readonly checkedAt: number;
  readonly candidates: readonly RuntimeEvidence[];
  readonly checks: readonly DoctorCheck[];
}
