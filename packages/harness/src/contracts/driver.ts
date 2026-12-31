// HarnessDriver SPI, RefusedSessionOptions, ProcessSpawner orthogonal port, and capabilities.

import type { ChildProcess } from 'node:child_process';
import type { ArtifactRef } from './records.ts';
import type { HarnessSessionSpi } from './session.ts';
import type {
  CredentialWritebackFailure,
  WritebackSlotCredentialsResult,
} from '../spawner/credential-writeback.ts';

export type { ArtifactRef };

/** Transport morphology: local stdio process, remote HTTP/SSE, or in-process test/mock driver. */
export type HarnessTransportKind = 'stdio' | 'http-sse' | 'in-process';

/** Sub-agent attribution visibility tier. */
export type AttributionTier = 'none' | 'opaque' | 'attributed' | 'nested';

/** Total-ordered permission modes: supervised(0) < accept_edits(1) < auto(2) < full_access(3). */
export type RuntimePermissionMode = 'supervised' | 'accept_edits' | 'auto' | 'full_access';

/** Orthogonal OS/engine sandbox containment tier (independent of approval permissionMode). */
export type HarnessSandboxMode = 'read_only' | 'workspace_write' | 'full_access';

export const RUNTIME_MODE_RANK: Readonly<Record<RuntimePermissionMode, number>> = {
  supervised: 0,
  accept_edits: 1,
  auto: 2,
  full_access: 3,
};

export function isPermissionModeAllowed(
  requested: RuntimePermissionMode,
  maxRuntimeMode?: RuntimePermissionMode,
): boolean {
  if (!maxRuntimeMode) return true;
  return RUNTIME_MODE_RANK[requested] <= RUNTIME_MODE_RANK[maxRuntimeMode];
}

/** Options that a driver must explicitly refuse if unsupported — never silently drop. */
export type RefusableOption =
  | 'systemPrompt'
  | 'appendSystemPrompt'
  | 'env'
  | 'mcpServers'
  | 'mcpServerCredentials'
  | 'disallowedTools'
  | 'additionalDirectories'
  | 'outputSchema'
  | 'fork'
  | 'resume'
  | 'ephemeral'
  | 'nativePermissions'
  | 'nativeSandbox'
  | 'userQuestions'
  | 'images'
  | 'maxTokens'
  | 'reasoningEffort';

export type RefusedSessionOptions = Readonly<Partial<Record<RefusableOption, string>>>;

export const HARNESS_EFFORT_LEVELS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'persistent',
] as const;

export type HarnessEffort = (typeof HARNESS_EFFORT_LEVELS)[number];

const HARNESS_EFFORT_SET: ReadonlySet<string> = new Set(HARNESS_EFFORT_LEVELS);

export function isHarnessEffort(value: unknown): value is HarnessEffort {
  return typeof value === 'string' && HARNESS_EFFORT_SET.has(value);
}

export type SteerCapability = 'native' | 'prompt_concurrent' | 'cancel_resend' | 'none';

export interface DriverInstallation {
  readonly driverId: string;
  readonly transport: HarnessTransportKind;
  readonly available: boolean;
  readonly binPath?: string;
  readonly version?: string;
  readonly endpointUrl?: string;
  readonly missReason?:
    | 'not_on_path'
    | 'lookup_timed_out'
    | 'lookup_permission_denied'
    | 'batch_target_unresolved'
    | 'endpoint_unreachable';
}

export interface HarnessCapabilities {
  readonly transport: HarnessTransportKind;
  readonly supportsResume: boolean;
  readonly supportsFork: boolean;
  readonly supportsSteer: SteerCapability;
  readonly supportsInteractiveApprovals: boolean;
  readonly supportsUserQuestions: boolean;
  readonly supportsArtifacts: boolean;
  readonly supportsLiveModelSwitch?: boolean;
  readonly supportsLiveEffortSwitch?: boolean;
  readonly supportsLivePermissionSwitch?: boolean;
  /** True when the driver natively enforces `sandboxMode` (e.g. `--sandbox read-only`). */
  readonly supportsNativeSandbox?: boolean;
  /** True when the driver supports stopping individual background tasks (`stopTask(taskId)`). */
  readonly supportsStopTask?: boolean;
  /** True when the driver keeps a single persistent subprocess alive across turns. */
  readonly supportsPersistentSession?: boolean;
  /**
   * True when `driver.open()` only prepares session configuration and spawns a fresh child
   * process lazily inside each `session.prompt()` call (e.g. non-persistent `StreamJsonSessionSpi` drivers).
   * Consumers measuring `harnessSpawnMs` / `llmTtftMs` should wait for `stream-json/session_ready`
   * rather than marking spawn-ready immediately after `driver.open()`.
   */
  readonly spawnsPerTurn?: boolean;
  /**
   * True when `driver.open()` prepares session configuration and spawns (or reuses) the child
   * process lazily inside `session.prompt()`, emitting `stream-json/session_ready` per turn
   * (either after cold `init` or immediately on warm persistent-stdin reuse).
   */
  readonly spawnsLazilyOnPrompt?: boolean;
  /**
   * True when the driver emits authoritative per-step usage before turn completion and safely
   * supports immediate abort right after a terminal `ctx post --end` tool without losing usage
   * telemetry or poisoning `--resume` session state (e.g. `AgyStreamJsonDriver`).
   */
  readonly supportsPostEndEarlyCutoff?: boolean;
  readonly attribution: AttributionTier;
  readonly queue: { readonly durable: boolean };
  readonly refusedOptions: RefusedSessionOptions;
  /** Documented option semantics on session resume (omit unverified fields). */
  readonly resumeSemantics?: Readonly<{
    systemPrompt?: 'immediate' | 'next_compaction';
    model?: 'immediate' | 'next_turn';
    cwdEnforced?: boolean;
  }>;
}

export interface McpServerSpec {
  readonly name: string;
  readonly transport: 'stdio' | 'http' | 'sse';
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface HomeIsolationOptions {
  readonly mode: 'inherit' | 'persistent' | 'ephemeral';
  readonly seedHomeDir?: string;
  /** Driver-owned ephemeral HOME must publish rotations before cleanup removes it. */
  readonly ephemeralCredentials?: {
    readonly dbPath: string;
    readonly slotId: string;
    readonly credentialSyncPaths: readonly string[];
    /** Called after a successful or partially successful writeback with its structured result. */
    readonly onWriteback?: (result: WritebackSlotCredentialsResult) => Promise<void> | void;
    /** Called when refreshed credentials could not be published and the ephemeral HOME is retained. */
    readonly onWritebackFailure?: (failure: CredentialWritebackFailure) => Promise<void> | void;
  };
  /** Local agy profile (.gemini). Only its login files flow into HOME, never a recursive seed. */
  readonly agyLoginDir?: string;
  /** Trusted home and XDG paths for local agy tools. Slot homes never inherit these. */
  readonly agyHostEnv?: Readonly<Record<string, string>>;
  readonly persistentRootDir?: string;
  readonly ephemeralRootDir?: string;
  readonly slotId?: string;
  readonly actorId?: string;
  readonly seedSkipDirs?: readonly string[];
  readonly seedSkipFilePatterns?: readonly RegExp[];
  readonly refreshSeedCredentials?: boolean;
  readonly refreshSeedFilePatterns?: readonly RegExp[];
  readonly trackActiveLease?: boolean;
  /**
   * Controls Leaf's isolated Antigravity CLI (`agy`) policy injection (`.gemini/config/hooks.json`
   * and `.gemini/config/AGENTS.md`) inside non-inherit homes. Defaults to automatic detection
   * when an isolated `.gemini` directory is present (always ignored in `mode: 'inherit'`).
   */
  readonly applyAgyIsolationConfig?: boolean;
}

export interface SessionForkOptions {
  /** Optional turn or message anchor through which the forked session retains history. */
  readonly through?: string;
}

export interface ProcessEnvHookContext {
  readonly driverId: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly tmpDir?: string;
}

export type ProcessEnvHook = (
  ctx: ProcessEnvHookContext,
) => NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv>;

export interface ProcessLaunchPrefix {
  readonly bin: string;
  readonly prefixArgs: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** True when the wrapper already applied OS-level sandboxing (e.g. bwrap/seatbelt), preventing nested sandboxes. */
  readonly sandboxed?: boolean;
  readonly cleanup?: () => Promise<void> | void;
}

export interface ProcessLaunchWrapperInput {
  readonly targetBin: string;
  readonly targetBaseArgs: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

/** Orthogonal launch-prefix wrapper hook (e.g. execd strict bwrap/seatbelt) without importing @leaf/execd. */
export type ProcessLaunchWrapper = (
  input: ProcessLaunchWrapperInput,
) => ProcessLaunchPrefix | Promise<ProcessLaunchPrefix>;

export interface HarnessOpenOptions {
  /** Internal API-backed Pi subprocess. Only execd supplies this launch profile. */
  readonly bundledPi?: { readonly socketPath?: string };
  readonly cwd: string;
  readonly sessionId?: string;
  readonly fork?: boolean | SessionForkOptions;
  readonly model?: string;
  readonly effort?: HarnessEffort;
  /** Optional fallback policy forwarded to OAR runtimes that support effort clamping (e.g. Claude `'lower' | 'any'`). */
  readonly effortFallback?: 'lower' | 'any';
  readonly maxTokens?: number;
  readonly permissionMode?: RuntimePermissionMode;
  readonly sandboxMode?: HarnessSandboxMode;
  readonly maxRuntimeMode?: RuntimePermissionMode;
  readonly interactionMode?: 'default' | 'plan';
  /** Explicitly requests interactive native permission prompts (fails closed when unsupported). */
  readonly nativePermissions?: boolean;
  /** Explicitly requests interactive host user-question answering (fails closed when unsupported). */
  readonly userQuestions?: boolean;
  /** Explicitly requests image input support for this session (fails closed when refused). */
  readonly images?: boolean;
  /** When true, requires supportsNativeSandbox or an explicit host sandbox spawner/launchWrapper. */
  readonly requireNativeSandbox?: boolean;
  readonly systemPrompt?: string;
  readonly appendSystemPrompt?: string;
  readonly mcpServers?: readonly McpServerSpec[];
  readonly disallowedTools?: readonly string[];
  readonly additionalDirectories?: readonly string[];
  /** Additional host directories explicitly granted read-only access in OS sandboxes (e.g. uploads, attachments, visible skills). Never grants write access. */
  readonly additionalReadOnlyDirs?: readonly string[];
  /** Additional host directories explicitly granted write access in `workspace_write` sandbox mode (ignored in `read_only`). */
  readonly additionalWritableDirs?: readonly string[];
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  /** When set, enables (`true`) or disables (`false`) native multi-agent subagents (e.g. Codex `--subagents` / `multi_agent_v2`). */
  readonly subagents?: boolean;
  readonly env?: Readonly<Record<string, string>>;
  readonly extraArgs?: readonly string[];
  readonly homeIsolation?: HomeIsolationOptions;
  /** Local agy profile already prepared and leased by the runner or execd. */
  readonly agyProfileDir?: string;
  readonly spawner?: ProcessSpawner;
  /** Optional launch-prefix wrapper hook (e.g. execd strict bwrap/seatbelt) applied around upstream OAR CLI execution. */
  readonly launchWrapper?: ProcessLaunchWrapper;
  /** Optional callback invoked when the launcher spawns the underlying OS child process. */
  readonly onChildSpawn?: (info: { readonly pid: number | null; readonly args: readonly string[] }) => void;
  /** Optional env injection / sanitization hook invoked before child spawn. */
  readonly envHook?: ProcessEnvHook;
  /** When true (default on persistent Codex app-server), clean up turn-spawned processes via baseline diff on abort. */
  readonly endTurnProcessesOnAbort?: boolean;
  /** When false, forces built-in pure Node 24 OAR layer instead of external `@botiverse/oar` package even if installed. */
  readonly preferExternalOar?: boolean;
  readonly signal?: AbortSignal;
}

/** Orthogonal process boundary: packages/harness never imports execd/sandbox directly. */
export interface SpawnedProcessHandle {
  readonly child: ChildProcess;
  readonly pid: number | undefined;
  readonly effectiveCwd: string;
  killTree(graceMs?: number): Promise<void>;
  cleanup(): Promise<void>;
}

export interface ProcessSpawnRequest {
  readonly bin: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stdio: 'pipe-all' | 'stdin-ignore';
  readonly signal?: AbortSignal;
  readonly onSpawn?: (pid: number) => void | Promise<void>;
}

export interface ProcessSpawner {
  readonly kind: 'local' | 'sandbox-bwrap' | 'sandbox-srt' | 'provider-exec';
  spawn(req: ProcessSpawnRequest): Promise<SpawnedProcessHandle>;
}

/** Protocol discriminator for declarative provider bindings. */
export type ProviderProtocolId = 'oar' | 'stream-json' | 'http-sse' | 'in-process' | (string & {});

/** Declarative binary / endpoint discovery metadata for a provider binding. */
export interface ProviderInstallationSpec {
  readonly defaultBin?: string;
  readonly fallbackBinaryNames?: readonly string[];
  readonly binEnvKeys?: readonly string[];
  readonly version?: string;
  readonly endpointUrl?: string;
}

/**
 * Declarative provider-to-protocol binding so onboarding a new CLI (e.g. Devin) is pure data
 * without editing HarnessDriverRegistry switch/constructor bags.
 */
export interface ProviderBinding<TOptions = unknown> {
  readonly id: string;
  readonly providerId: string;
  readonly protocol: ProviderProtocolId;
  readonly continuationKey: string;
  readonly aliases?: readonly string[];
  readonly modelPrefixes?: readonly string[];
  readonly installation?: ProviderInstallationSpec;
  readonly capabilities?: HarnessCapabilities;
  /** Optional runtime identifier for protocol-backed drivers (e.g. upstream `@botiverse/oar` runtime id). */
  readonly runtimeId?: string;
  /** Optional custom driver factory; omitted for protocol-factory-backed bindings such as `protocol: 'oar'`. */
  readonly createDriver?: (options?: TOptions) => HarnessDriver;
}

/** Unified SPI implemented by all harness drivers (stream-json, exec, HTTP/SSE, mock). */
export interface HarnessDriver {
  readonly id: string;
  readonly transport: HarnessTransportKind;
  readonly continuationKey: string;
  /** Optional driver self-declaration: true when this driver owns the given model spec (e.g. `codex/*`). */
  matchesModel?(model: string): boolean;
  /** Optional driver self-declaration: strips driver prefixes / normalizes a model spec for the underlying CLI. */
  normalizeModel?(model: string): string;
  probe(env?: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<DriverInstallation>;
  capabilities(installation: DriverInstallation): HarnessCapabilities;
  open(options: HarnessOpenOptions): Promise<HarnessSessionSpi>;
}

export class UnsupportedOptionError extends Error {
  readonly code = 'unsupported_option' as const;
  readonly option: RefusableOption;
  readonly driverId: string;

  constructor(driverId: string, option: RefusableOption, reason: string, options?: ErrorOptions) {
    super(`[${driverId}] Unsupported session option "${option}": ${reason}`, options);
    this.name = 'UnsupportedOptionError';
    this.driverId = driverId;
    this.option = option;
  }
}

export class ModelConfirmationError extends Error {
  readonly code = 'model_confirmation_failed' as const;
  readonly driverId: string;
  readonly requested: string;
  readonly reported: string | null;

  constructor(
    driverId: string,
    message: string,
    details: { readonly requested: string; readonly reported: string | null; readonly cause?: unknown },
  ) {
    super(`[${driverId}] ${message}`, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = 'ModelConfirmationError';
    this.driverId = driverId;
    this.requested = details.requested;
    this.reported = details.reported;
  }
}

export function hasMcpCredentials(servers: readonly McpServerSpec[] | undefined): boolean {
  if (!servers || servers.length === 0) return false;
  return servers.some(
    (s) =>
      (s.env !== undefined && Object.keys(s.env).length > 0) ||
      (s.headers !== undefined && Object.keys(s.headers).length > 0),
  );
}

/** Host OS sandbox mechanisms actually honored by a given driver implementation. */
export type HostSandboxMechanism = 'launchWrapper' | 'spawner' | 'either' | 'none';

export interface AssertSupportedOpenOptionsContext {
  /** Which host sandbox mechanism this driver actually executes (`'either'` default for stdio, `'none'` default for non-stdio). */
  readonly hostSandboxMechanism?: HostSandboxMechanism;
}

/** True when an explicit host OS sandbox wrapper or sandbox spawner matching the driver's execution mechanism is configured. */
export function hasExplicitHostSandbox(
  options: Pick<HarnessOpenOptions, 'spawner' | 'launchWrapper'>,
  mechanism: HostSandboxMechanism = 'either',
): boolean {
  if (mechanism === 'none') return false;
  const hasWrapper = Boolean(options.launchWrapper);
  const kind = options.spawner?.kind;
  const hasSpawner = kind === 'sandbox-bwrap' || kind === 'sandbox-srt';
  if (mechanism === 'launchWrapper') return hasWrapper;
  if (mechanism === 'spawner') return hasSpawner;
  return hasWrapper || hasSpawner;
}

/** Fail-closed validation of HarnessOpenOptions against declared HarnessCapabilities and RefusedSessionOptions. */
export function assertSupportedOpenOptions(
  driverId: string,
  capabilities: HarnessCapabilities,
  options: HarnessOpenOptions,
  context?: AssertSupportedOpenOptionsContext,
): void {
  const refused = capabilities.refusedOptions;
  const check = (option: RefusableOption, active: boolean) => {
    if (!active) return;
    const reason = refused[option];
    if (reason) {
      throw new UnsupportedOptionError(driverId, option, reason);
    }
  };

  check('systemPrompt', Boolean(options.systemPrompt));
  check('appendSystemPrompt', Boolean(options.appendSystemPrompt));
  check('env', options.env !== undefined && Object.keys(options.env).length > 0);
  check('mcpServers', Boolean(options.mcpServers && options.mcpServers.length > 0));
  check('mcpServerCredentials', hasMcpCredentials(options.mcpServers));
  check('disallowedTools', Boolean(options.disallowedTools && options.disallowedTools.length > 0));
  check(
    'additionalDirectories',
    Boolean(options.additionalDirectories && options.additionalDirectories.length > 0),
  );
  check('outputSchema', options.outputSchema !== undefined);
  check('ephemeral', options.homeIsolation?.mode === 'ephemeral');
  check('maxTokens', options.maxTokens !== undefined);
  check('reasoningEffort', options.effort !== undefined);

  const requestsResume = Boolean(options.sessionId && options.sessionId.trim().length > 0);
  if (requestsResume) {
    check('resume', true);
    if (!capabilities.supportsResume) {
      throw new UnsupportedOptionError(driverId, 'resume', 'driver does not support session resume');
    }
  }

  if (options.fork) {
    check('fork', true);
    if (!capabilities.supportsFork) {
      throw new UnsupportedOptionError(driverId, 'fork', 'driver does not support session forking');
    }
  }

  const requestsInteractivePermissions =
    Boolean(options.nativePermissions) || options.permissionMode === 'supervised';
  if (requestsInteractivePermissions) {
    check('nativePermissions', true);
    if (!capabilities.supportsInteractiveApprovals) {
      throw new UnsupportedOptionError(
        driverId,
        'nativePermissions',
        'driver does not support interactive native permission prompts',
      );
    }
  }

  if (options.permissionMode && !isPermissionModeAllowed(options.permissionMode, options.maxRuntimeMode)) {
    throw new UnsupportedOptionError(
      driverId,
      'nativePermissions',
      `Requested permissionMode "${options.permissionMode}" exceeds maxRuntimeMode "${options.maxRuntimeMode}"`,
    );
  }

  if (options.userQuestions) {
    check('userQuestions', true);
    if (!capabilities.supportsUserQuestions) {
      throw new UnsupportedOptionError(
        driverId,
        'userQuestions',
        'driver does not support interactive user questions',
      );
    }
  }

  check('images', Boolean(options.images));

  const sandboxMechanism: HostSandboxMechanism =
    context?.hostSandboxMechanism ?? (capabilities.transport === 'stdio' ? 'either' : 'none');
  const requestsRestrictedSandbox =
    options.sandboxMode === 'read_only' || options.sandboxMode === 'workspace_write';
  const hasSandboxCoverage =
    capabilities.supportsNativeSandbox === true || hasExplicitHostSandbox(options, sandboxMechanism);
  if ((requestsRestrictedSandbox || options.requireNativeSandbox === true) && !hasSandboxCoverage) {
    check('nativeSandbox', true);
    if (options.requireNativeSandbox === true) {
      const modeDesc = options.sandboxMode ? `sandboxMode "${options.sandboxMode}"` : 'requireNativeSandbox';
      const mechanismHint =
        sandboxMechanism === 'launchWrapper'
          ? 'supportsNativeSandbox=true or an explicit host launchWrapper'
          : sandboxMechanism === 'spawner'
            ? 'supportsNativeSandbox=true or an explicit sandbox-bwrap/sandbox-srt spawner'
            : sandboxMechanism === 'none'
              ? 'supportsNativeSandbox=true'
              : 'supportsNativeSandbox=true or an explicit host sandbox spawner/launchWrapper';
      throw new UnsupportedOptionError(
        driverId,
        'nativeSandbox',
        `${modeDesc} requires ${mechanismHint}`,
      );
    }
  }
}

export interface ExtractedEffectiveModel {
  readonly model?: string;
  readonly candidateModels?: readonly string[];
  readonly ambiguous?: boolean;
}

export function stripOptionalQuotes(s: string): string {
  const t = s.trim();
  if (t.length >= 2 && ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function parseConfigModelAssignment(raw: string): string | null {
  const m = /^model\s*=\s*(.+)$/i.exec(stripOptionalQuotes(raw));
  return m?.[1] ? (stripOptionalQuotes(m[1]) || null) : null;
}

function scanModelFlagArgs(args: readonly string[], modelFlag?: string): { hasFlag: boolean; values: string[] } {
  const flags = new Set<string>(['--model']);
  if (modelFlag) flags.add(modelFlag);
  if (!modelFlag || modelFlag === '--model' || modelFlag === '-m') flags.add('-m');
  const shortFlags = [...flags].filter((f) => f.length === 2 && f[0] === '-' && f[1] !== '-');
  let hasFlag = false;
  const values: string[] = [];
  const pushVal = (raw: string | null) => { if (raw) { hasFlag = true; values.push(raw); } };

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i]!;
    if (tok === '--') break;
    if (flags.has(tok)) {
      hasFlag = true;
      if (i + 1 < args.length) pushVal(stripOptionalQuotes(args[++i]!));
      continue;
    }
    const eqFlag = [...flags].find((f) => tok.startsWith(`${f}=`));
    if (eqFlag) { hasFlag = true; pushVal(stripOptionalQuotes(tok.slice(eqFlag.length + 1))); continue; }
    const attachedShort = shortFlags.find((sf) => tok.length > sf.length && tok.startsWith(sf));
    if (attachedShort) { const v = stripOptionalQuotes(tok.slice(attachedShort.length)); if (v) { pushVal(v); continue; } }
    if (tok === '-c' || tok === '--config') {
      if (i + 1 < args.length) pushVal(parseConfigModelAssignment(args[++i]!));
    } else if (tok.startsWith('-c=')) pushVal(parseConfigModelAssignment(tok.slice(3)));
    else if (tok.startsWith('--config=')) pushVal(parseConfigModelAssignment(tok.slice(9)));
    else if (tok.length > 2 && tok.startsWith('-c')) pushVal(parseConfigModelAssignment(tok.slice(2)));
  }
  return { hasFlag, values };
}

export function hasModelFlagArg(args: readonly string[], modelFlag?: string): boolean {
  return scanModelFlagArgs(args, modelFlag).hasFlag;
}

/**
 * Extracts the effective CLI model flag value from a rendered argv array across
 * `--model`, `-m`, `-m<val>`, `-c model=<val>`, and `--config model=<val>` forms.
 */
export function extractEffectiveModelFromArgs(args: readonly string[], modelFlag?: string): ExtractedEffectiveModel {
  const { values } = scanModelFlagArgs(args, modelFlag);
  if (values.length === 0) return {};
  const unique = [...new Set(values)];
  return { model: values[values.length - 1]!, candidateModels: unique, ...(unique.length > 1 ? { ambiguous: true } : {}) };
}
