// Native harness target resolution, runner driver registry factory, and headless security policy
// mapping extracted from packages/runner/src/harness-turn-executors.ts.

import {
  AMBIENT_PROVIDER_API_KEYS,
  canonicalCliToRuntimeMode,
  inferHarnessCli,
  isCanonicalCliFamily,
  parseCanonicalCliDriverName,
  parseCliPrefixFromModel,
} from '../../platform/src/index.ts';
import {
  createHarnessDriverRegistry,
  isAlwaysStrippedHostSecretKey,
  isAlwaysStrippedNestedEnvKey,
  type HarnessDriver,
  type HarnessDriverRegistry,
  type HarnessFailureKind,
  type HarnessSandboxMode,
  type RuntimePermissionMode,
} from '../../harness/src/index.ts';
import { ApiHarnessDriver } from './api-harness-driver.ts';
import { resolveLocalExecutionSandboxPolicy } from './host-turn-env.ts';
import {
  AGY_CLI_SPEC,
  isSensitiveHostDaemonEnvKey,
  nonEmpty,
  type ActorRuntimeMode,
  type DelegateAccountFatalInfo,
  type DelegateUsage,
} from './harness-turn-helpers.ts';
import type { WorkerLifecycleState } from './worker-lifecycle.ts';

export interface StructuredTurnFailure {
  readonly kind: HarnessFailureKind;
  readonly message: string;
  readonly httpStatus?: number;
  readonly code?: string;
  readonly retryAfterMs?: number;
  readonly resetsAtMs?: number;
  readonly credential?: 'missing' | 'rejected';
  readonly nonRetryable?: boolean;
  readonly invalidRequest?: boolean;
  readonly configRefused?: boolean;
  readonly refusedOption?: string;
}

export interface TurnExecutionOutcome {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  primaryText: string;
  diagText: string;
  stderr: string;
  capturedSessionId: string | null;
  /** Immutable upstream session ID owning `usage` before resume-eligibility sanitization. */
  usageOwnerSessionId?: string | null;
  /** True when the upstream CLI silently ignored a requested resume session and opened a mismatched session. */
  resumeSessionMismatched?: boolean;
  /** True when resume-not-found / silent-mismatch transparently recovered by starting a fresh session. */
  recoveredToFreshSession?: boolean;
  usage?: DelegateUsage;
  lastStepContextTokens: number;
  sawStepUsage: boolean;
  /** Real provider/driver-reported context window capacity when known. */
  contextWindowTokens?: number;
  accountFatal: (DelegateAccountFatalInfo & { reason: string }) | null;
  /** Preserved structured failure metadata (kind/httpStatus/code/retryAfterMs) from native/direct harness error frames. */
  structuredFailure?: StructuredTurnFailure | null;
  endedByCtxPost: boolean;
  streamEventsCount: number;
  toolCallsCount?: number;
  toolCallDuringHandshake?: boolean;
  /** True once the turn prompt was actually dispatched to the driver/CLI (ingest proof). */
  promptDispatched?: boolean;
  /** True only when substantive model/tool/step output occurred after prompt dispatch & `sawOurTurnStart`. */
  sawSubstantiveTurnOutput?: boolean;
  lifecycleState?: WorkerLifecycleState;
  activeBackgroundTasks?: number;
  driverId?: string;
  promptRejectCode?: string;
}

export interface NativeHarnessTarget {
  readonly rawCli: string;
  readonly engine: string;
  readonly continuationKey: string;
  readonly runtimeMode: ActorRuntimeMode;
  readonly driverId?: string;
}

/** Resolves engine/pool/continuationKey/runtimeMode for native CLI turns using @leaf/platform SSoT. */
export function resolveNativeHarnessTarget(opts: {
  runtimeMode?: ActorRuntimeMode;
  harnessDriverId?: string;
  resolvedModelRaw?: string;
  actorModel?: string | null;
  harnessRegistry?: HarnessDriverRegistry;
  env?: NodeJS.ProcessEnv;
}): NativeHarnessTarget {
  const model = nonEmpty(opts.resolvedModelRaw) ?? '';
  const explicitDriver = nonEmpty(opts.harnessDriverId);
  const envDriver = nonEmpty(opts.env?.LEAF_HARNESS_DRIVER);
  const modeCli = opts.runtimeMode === 'harness' && !envDriver
    ? inferHarnessCli(model)
    : parseCanonicalCliDriverName(opts.runtimeMode);
  const parsedModelCli = parseCliPrefixFromModel(model);
  const modelCli = parsedModelCli?.cli ?? null;
  const lowerModel = model.toLowerCase();
  const isMockModel = lowerModel === 'mock' || lowerModel.startsWith('mock/');
  const rawActorModel = opts.actorModel !== undefined ? (nonEmpty(opts.actorModel) ?? '') : undefined;
  // Do NOT let the unset-actor fallback sentinel (`mock/leaf-agent`) hijack an explicit native CLI
  // runtime mode (such as `agy-cli` selected during Desktop onboarding) into MockHarnessDriver!
  const isSentinelMockModel =
    lowerModel === 'mock/leaf-agent' &&
    (rawActorModel === undefined
      ? Boolean(modeCli && opts.runtimeMode !== 'harness')
      : rawActorModel === '');
  const isExplicitMockModel = isMockModel && !isSentinelMockModel;
  const isGenericAgyModelPrefix =
    parsedModelCli?.cli === 'agy' &&
    (parsedModelCli.matchedPrefix === 'agy' || parsedModelCli.matchedPrefix === 'agy-cli');
  const preferAgyStreamFallback = envDriver?.toLowerCase() === 'agy-stream-json';
  const hasRegistryGet = typeof opts.harnessRegistry?.get === 'function';
  const defaultAgyDriverId =
    hasRegistryGet && !opts.harnessRegistry!.get('oar-agy')
      ? opts.harnessRegistry!.get('agy')
        ? 'agy'
        : opts.harnessRegistry!.get('agy-stream-json')
          ? 'agy-stream-json'
          : 'oar-agy'
      : 'oar-agy';
  const modelPreferredDriverId = isGenericAgyModelPrefix
    ? (preferAgyStreamFallback ? 'agy-stream-json' : defaultAgyDriverId)
    : parsedModelCli?.preferredDriverId;
  const effectiveDriverQueryId =
    explicitDriver ??
    modelPreferredDriverId ??
    (modeCli && modeCli !== 'agy' && !modelCli ? modeCli : undefined) ??
    (modeCli === 'agy' && !modelCli && !envDriver && !isExplicitMockModel ? defaultAgyDriverId : undefined);
  const resolvedDriver = opts.harnessRegistry?.resolve({
    ...(effectiveDriverQueryId ? { driverId: effectiveDriverQueryId } : {}),
    ...(model ? { model } : {}),
    env: opts.env,
  });
  const driverKey = resolvedDriver?.continuationKey?.trim().toLowerCase() || null;
  const envCli = envDriver ? (driverKey ?? parseCanonicalCliDriverName(envDriver)) : null;
  const useEnvOverride = Boolean(envDriver && !explicitDriver && !modelCli && (!modeCli || modeCli === 'agy'));
  const rawCli =
    (explicitDriver ? (driverKey ?? parseCanonicalCliDriverName(explicitDriver)) : null) ??
    modelCli ??
    (modeCli && modeCli !== 'agy' ? (driverKey ?? modeCli) : null) ??
    (useEnvOverride ? envCli : null) ??
    modeCli ??
    (isExplicitMockModel ? 'mock' : null) ??
    driverKey ??
    'agy';
  const continuationKey =
    (resolvedDriver && (explicitDriver || modelCli === driverKey || useEnvOverride || (!modelCli && (!modeCli || modeCli === driverKey))) ? driverKey : null) ??
    rawCli;
  const runtimeMode: ActorRuntimeMode = isCanonicalCliFamily(rawCli)
    ? canonicalCliToRuntimeMode(rawCli)
    : (opts.runtimeMode && opts.runtimeMode !== 'api' ? opts.runtimeMode : 'harness');
  const driverId = effectiveDriverQueryId ?? (useEnvOverride ? resolvedDriver?.id ?? envDriver : undefined)
    ?? (modeCli && !modelCli && !isExplicitMockModel ? modeCli : undefined);
  return { rawCli, engine: `pool:${rawCli}`, continuationKey, runtimeMode, ...(driverId ? { driverId } : {}) };
}

const API_PROVIDER_KEY_POOL_ENV_KEYS = new Set([
  'LEAF_PROVIDER_KEYS_FILE',
  'LEAF_OPENAI_KEYS',
  'LEAF_ANTHROPIC_KEYS',
  'LEAF_GEMINI_KEYS',
  'LEAF_CUSTOM_KEYS',
]);

export { AMBIENT_PROVIDER_API_KEYS };

export function createRunnerHarnessRegistry(env: NodeJS.ProcessEnv = process.env): HarnessDriverRegistry {
  const agyBin = nonEmpty(env.LEAF_AGY_BIN) ?? nonEmpty(env.LEAF_DELEGATE_AGY_BIN) ?? AGY_CLI_SPEC.defaultBin;
  const codexBin = nonEmpty(env.LEAF_CODEX_BIN) ?? nonEmpty(env.LEAF_DELEGATE_CODEX_BIN) ?? undefined;
  const claudeBin = nonEmpty(env.LEAF_CLAUDE_BIN) ?? nonEmpty(env.LEAF_DELEGATE_CLAUDE_BIN) ?? undefined;
  const opencodeBin = nonEmpty(env.LEAF_OPENCODE_BIN) ?? nonEmpty(env.LEAF_DELEGATE_OPENCODE_BIN) ?? undefined;
  const sanitizedDefaultEnv: NodeJS.ProcessEnv = {};
  const apiDefaultEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (API_PROVIDER_KEY_POOL_ENV_KEYS.has(upper)) {
      apiDefaultEnv[k] = v;
      continue;
    }
    if (
      isSensitiveHostDaemonEnvKey(k) ||
      isAlwaysStrippedHostSecretKey(k) ||
      isAlwaysStrippedNestedEnvKey(k) ||
      upper === 'LEAF_ROOT_TOKEN' ||
      upper === 'LEAF_ROOT_TOKEN_SECRET' ||
      upper === 'LEAF_KERNEL_AUTH_TOKEN'
    ) {
      continue;
    }
    apiDefaultEnv[k] = v;
    if (
      AMBIENT_PROVIDER_API_KEYS.has(upper) ||
      upper === 'LEAF_KERNEL_SOCK' ||
      upper === 'LEAF_CTX_PROXY_SOCK' ||
      upper === 'LEAF_BG_PROXY_SOCK'
    ) continue;
    sanitizedDefaultEnv[k] = v;
  }
  // A driver retained across probes must still follow inline shell recovery. Keep
  // all other defaults as filtered snapshots, rebuilt for each Runner turn.
  if (Object.getOwnPropertyDescriptor(env, 'PATH')?.get) {
    for (const defaults of [sanitizedDefaultEnv, apiDefaultEnv]) {
      Object.defineProperty(defaults, 'PATH', { enumerable: true, get: () => env.PATH });
    }
  }
  return createHarnessDriverRegistry({
    agy: { bin: agyBin, defaultEnv: sanitizedDefaultEnv },
    codex: { ...(codexBin ? { bin: codexBin } : {}), defaultEnv: sanitizedDefaultEnv },
    claude: { ...(claudeBin ? { bin: claudeBin } : {}), defaultEnv: sanitizedDefaultEnv },
    oarClaude: { ...(claudeBin ? { bin: claudeBin } : {}), defaultEnv: sanitizedDefaultEnv },
    oarCodex: { ...(codexBin ? { bin: codexBin } : {}), defaultEnv: sanitizedDefaultEnv },
    oarAgy: { bin: agyBin, defaultEnv: sanitizedDefaultEnv },
    oarOpencode: { ...(opencodeBin ? { bin: opencodeBin } : {}), defaultEnv: sanitizedDefaultEnv },
    defaultOarOptions: { defaultEnv: sanitizedDefaultEnv },
    drivers: [
      {
        driver: new ApiHarnessDriver({ defaultEnv: apiDefaultEnv }),
        aliases: ['api-driver', 'pi-core'],
      },
    ],
  });
}

export function getResolvedDriverCapabilities(driver: Pick<HarnessDriver, 'id' | 'transport' | 'capabilities'>) {
  return driver.capabilities({ driverId: driver.id, transport: driver.transport, available: true });
}

/**
 * Splits orthogonal `sandboxMode` from `permissionMode`:
 * - Defaults local/desktop multi-agent execution to `full_access` unless an explicit
 *   `sandboxMode` or server strict-isolation policy overrides it.
 * - Non-legacy-agy drivers NEVER map `read_only` to `permissionMode: 'full_access'`.
 */
export function resolveHeadlessOpenSecurity(
  driver: Pick<HarnessDriver, 'id' | 'transport' | 'continuationKey' | 'capabilities'>,
  opts: {
    sandboxMode?: HarnessSandboxMode;
    env?: NodeJS.ProcessEnv;
    strictIsolationPolicy?: boolean;
    mode?: string;
  } = {},
): { sandboxMode: HarnessSandboxMode; permissionMode: RuntimePermissionMode } {
  const policy = resolveLocalExecutionSandboxPolicy({
    mode: opts.mode,
    env: opts.env,
    requestedSandboxMode: opts.sandboxMode,
    strictIsolationPolicy: opts.strictIsolationPolicy,
  });
  const sandboxMode: HarnessSandboxMode = policy.harnessSandboxMode;
  const caps = getResolvedDriverCapabilities(driver);
  const key = (driver.continuationKey || driver.id || '').trim().toLowerCase();
  const isLegacyAgyNoSandbox = !caps.supportsNativeSandbox && (key === 'agy' || key.startsWith('agy-'));
  const permissionMode: RuntimePermissionMode = isLegacyAgyNoSandbox
    ? 'full_access'
    : sandboxMode === 'full_access'
      ? 'full_access'
      : 'auto';
  return { sandboxMode, permissionMode };
}
