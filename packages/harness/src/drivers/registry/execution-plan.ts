// Execution plan resolution (route, normalized modes, argv, effective model) and concrete driver instantiation.

import {
  extractEffectiveModelFromArgs,
  type ExtractedEffectiveModel,
  type HarnessDriver,
  type HarnessEffort,
  type HarnessSandboxMode,
  type ProcessLaunchWrapper,
  type ProcessSpawner,
  type RuntimePermissionMode,
} from '../../contracts/driver.ts';
import {
  createOarDriverFromBinding,
  isOarProviderBinding,
  normalizeOarModelName,
  type OarProviderBinding,
} from '../../oar/index.ts';
import {
  AgyStreamJsonDriver,
  buildAgyCliArgs,
  clampAgyReadOnlyTokens,
} from '../agy-stream-json.ts';
import { clampClaudeReadOnlyTokens } from '../cli-claude.ts';
import { clampCodexReadOnlyTokens } from '../cli-codex.ts';
import {
  buildCliProviderArgs,
  createTemplateCliDriver,
  resolveCliProviderBinFromEnv,
  type CliProviderSpec,
} from '../cli-template.ts';
import { MockHarnessDriver } from '../mock-driver.ts';
import { createHarnessDriverRegistry } from './builtins.ts';
import type { HarnessDriverRegistry } from './driver-registry.ts';

export type HarnessExecutionRoute = 'mock' | 'agy' | 'oar' | 'cli-template';

export interface ResolveHarnessExecutionPlanInput {
  readonly spec: CliProviderSpec;
  readonly prompt: string;
  readonly cwd: string;
  readonly model?: string;
  readonly conversationId?: string | null;
  readonly forceFreshSession?: boolean;
  readonly effort?: HarnessEffort;
  readonly mode?: string;
  readonly sandboxMode?: HarnessSandboxMode;
  readonly readOnly?: boolean;
  readonly subagents?: boolean;
  readonly vars?: Readonly<Record<string, string>>;
  readonly additionalWritableDirs?: readonly string[];
  readonly extraArgs?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly hasCustomArgsTemplate?: boolean;
  readonly hasCustomBinOverride?: boolean;
}

export interface HarnessExecutionPlan {
  readonly route: HarnessExecutionRoute;
  readonly isPersistentOar: boolean;
  readonly oarBinding: OarProviderBinding | undefined;
  readonly sandboxMode: HarnessSandboxMode | undefined;
  readonly permissionMode: RuntimePermissionMode | undefined;
  readonly interactionMode: 'default' | 'plan';
  readonly reqConversationId: string | undefined;
  readonly forceFreshSession: boolean;
  readonly args: string[];
  readonly effectiveModel: ExtractedEffectiveModel;
}

let cachedBuiltinPlanRegistry: HarnessDriverRegistry | null = null;

/** Resolves a provider execution plan (route, normalized modes, argv, effective model) via `HarnessDriverRegistry`. */
export function resolveHarnessExecutionPlan(
  input: ResolveHarnessExecutionPlanInput,
  registry: HarnessDriverRegistry = (cachedBuiltinPlanRegistry ??= createHarnessDriverRegistry()),
): HarnessExecutionPlan {
  const { spec } = input;
  const useTemplateOverride =
    Boolean(input.hasCustomArgsTemplate) ||
    (spec.provider === 'agy' && spec.promptMode !== 'stdin') ||
    (spec.provider === 'mock' && Boolean(input.hasCustomBinOverride));
  const explicitFallbackDriver =
    spec.provider === 'agy' && input.env?.LEAF_HARNESS_DRIVER?.trim().toLowerCase() === 'agy-stream-json'
      ? 'agy-stream-json'
      : undefined;
  const driverLookup = explicitFallbackDriver ?? spec.provider;
  const resolvedDriver = useTemplateOverride ? undefined : registry.resolve(driverLookup);
  const resolvedBinding = useTemplateOverride ? undefined : registry.getBinding(driverLookup);
  const oarBinding = resolvedBinding && isOarProviderBinding(resolvedBinding) ? resolvedBinding : undefined;
  const route: HarnessExecutionRoute =
    spec.provider === 'mock' && !input.hasCustomBinOverride ? 'mock'
      : oarBinding ? 'oar'
        : !useTemplateOverride && resolvedDriver?.id === 'agy-stream-json' ? 'agy' : 'cli-template';

  const rawMode = input.mode ?? 'auto';
  const isPlanMode = rawMode === 'plan';
  const isReadOnlyMode = input.sandboxMode === 'read_only' || input.readOnly === true;
  const isAgyReadOnly = route === 'agy' && (isReadOnlyMode || isPlanMode);
  const sandboxMode: HarnessSandboxMode | undefined = isReadOnlyMode ? 'read_only' : (input.sandboxMode ?? (rawMode === 'full_access' ? 'full_access' : undefined));
  const permissionMode: RuntimePermissionMode | undefined = isPlanMode ? undefined
    : rawMode === 'supervised' ? 'supervised'
      : isAgyReadOnly ? undefined
        : rawMode === 'accept-edits' || rawMode === 'accept_edits' ? 'accept_edits'
          : isReadOnlyMode ? 'auto' : sandboxMode === 'full_access' ? 'full_access' : 'auto';
  const interactionMode: 'default' | 'plan' = (isPlanMode || isAgyReadOnly) ? 'plan' : 'default';
  const reqConversationId = typeof input.conversationId === 'string' && input.conversationId.trim() ? input.conversationId.trim() : undefined;
  const forceFreshSession = input.forceFreshSession === true || input.conversationId === null;

  const args: string[] =
    route === 'mock' ? []
      : route === 'agy' ? buildAgyCliArgs({ resumeSessionId: reqConversationId, model: input.model, effort: input.effort, sandboxMode, permissionMode, interactionMode, extraArgs: input.extraArgs })
        : route === 'oar' ? (() => {
            const rawExtra = [...(input.extraArgs ?? [])];
            if (oarBinding?.runtimeId === 'claude' && (isReadOnlyMode || isPlanMode)) {
              const clamped = clampClaudeReadOnlyTokens(rawExtra);
              // Leave implicit read_only permissions to the bridge. An explicit
              // plan must stay in Claude's plan mode even through execd.
              if (!clamped.hasPermMode && isPlanMode) clamped.args.push('--permission-mode', 'plan');
              return clamped.args;
            }
            if (oarBinding?.runtimeId === 'codex' && (isReadOnlyMode || isPlanMode)) {
              return clampCodexReadOnlyTokens(rawExtra, { stripSandboxFlags: true }).args;
            }
            if (oarBinding?.runtimeId === 'antigravity' && (isReadOnlyMode || isPlanMode)) {
              return clampAgyReadOnlyTokens(rawExtra).args;
            }
            return rawExtra;
          })()
          : buildCliProviderArgs(spec, {
              prompt: input.prompt, cwd: input.cwd, model: input.model, conversationId: reqConversationId,
              effort: input.effort, mode: input.mode, sandboxMode, readOnly: isReadOnlyMode,
              subagents: input.subagents, vars: input.vars,
              additionalWritableDirs: input.additionalWritableDirs, extraArgs: input.extraArgs, env: input.env,
            });
  const effectiveModel: ExtractedEffectiveModel =
    route === 'mock' ? {}
      : route === 'oar' && oarBinding ? (() => { const m = normalizeOarModelName(oarBinding.runtimeId, input.model); return m ? { model: m, candidateModels: [m] } : {}; })()
        : extractEffectiveModelFromArgs(args, spec.modelFlag);

  return { route, isPersistentOar: route === 'oar', oarBinding, sandboxMode, permissionMode, interactionMode, reqConversationId, forceFreshSession, args, effectiveModel };
}

export interface CreateDriverForExecutionPlanOptions {
  readonly driverEnv: NodeJS.ProcessEnv;
  readonly spawner: ProcessSpawner;
  readonly launchWrapper?: ProcessLaunchWrapper;
  readonly cancelGraceMs: number;
  readonly isolateTmpDir?: boolean;
  readonly persistentStdin?: boolean;
  /** True when `spec.bin` came from an explicit caller override (e.g. `customSpec.bin`) and must take precedence over env vars. */
  readonly explicitBin?: boolean;
}

function resolveNonDefaultDriverBin(
  provider: string,
  specBin: string,
  defaultBin: string,
  opts: Pick<CreateDriverForExecutionPlanOptions, 'driverEnv' | 'launchWrapper' | 'explicitBin'>,
): string | undefined {
  const trimmed = specBin.trim();
  if (!trimmed) return undefined;
  if (opts.explicitBin) return trimmed;
  if (trimmed !== defaultBin) return trimmed;
  // Preserve bare default bin when a launchWrapper (e.g. execd SandboxProcessSpawner with empty driverEnv)
  // supplies PATH later, unless driverEnv already defines an explicit provider bin env var.
  if (opts.launchWrapper && !opts.driverEnv.PATH?.trim() && !resolveCliProviderBinFromEnv(provider, opts.driverEnv)) {
    return trimmed;
  }
  return undefined;
}

/** Instantiates the concrete `HarnessDriver` for a resolved `HarnessExecutionPlan`. */
export function createHarnessDriverForPlan(
  plan: HarnessExecutionPlan,
  spec: CliProviderSpec,
  opts: CreateDriverForExecutionPlanOptions,
): HarnessDriver {
  if (plan.route === 'mock') return new MockHarnessDriver();
  if (plan.route === 'agy') {
    const explicitBin = resolveNonDefaultDriverBin(spec.provider, spec.bin, 'agy', opts);
    return new AgyStreamJsonDriver({
      ...(explicitBin ? { bin: explicitBin } : {}),
      defaultEnv: opts.driverEnv,
      spawner: opts.spawner,
      cancelGraceMs: opts.cancelGraceMs,
      persistentStdin: opts.persistentStdin,
    });
  }
  if (plan.route === 'oar' && plan.oarBinding) {
    const defaultBin = plan.oarBinding.installation?.defaultBin ?? plan.oarBinding.runtimeId;
    const explicitBin = resolveNonDefaultDriverBin(spec.provider, spec.bin, defaultBin, opts);
    return createOarDriverFromBinding(plan.oarBinding, {
      ...(explicitBin ? { bin: explicitBin } : {}),
      defaultEnv: opts.driverEnv,
      launchWrapper: opts.launchWrapper,
      cancelGraceMs: opts.cancelGraceMs,
      isolateTmpDir: opts.isolateTmpDir ?? false,
    });
  }
  return createTemplateCliDriver({ spec, args: plan.args, defaultEnv: opts.driverEnv, spawner: opts.spawner, cancelGraceMs: opts.cancelGraceMs });
}
