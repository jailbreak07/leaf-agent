// Shared D7 §4.4–§4.5 Setup engine for @leaf/node and @leaf/desktop.
//
// Phase 1 Discover -> Phase 2 deterministic Plan -> Phase 3 atomic idempotent Apply -> Phase 4 opt-in Verify.
// Parallel per-driver isolated discovery (NB1), fail-closed preserved-default validation (B4),
// redacted error outputs (B5), and live-verified-only READY semantics (NB5).

import crypto from 'node:crypto';
import { defaultDrivers, type LocalModelId } from '@leaf/platform/provider-descriptors';
import {
  inferLoopbackLocalModelRuntime,
  isCanonicalCliFamily,
  parseCanonicalCliDriverName,
  redactSecrets,
  type CanonicalCliFamily,
} from '../../../platform/src/index.ts';
import { loadRemoteNodeIdentity } from '../remote-pairing.ts';
import type { FetchLike } from '../scan/types.ts';
import {
  DEFAULT_RUNTIME_DRIVER_PRIORITY,
  RuntimeDriverRegistry,
  buildDiscoveryContext,
  createDefaultRuntimeDriverRegistry,
  validateRuntimeModelArg,
} from './drivers.ts';
import {
  SetupPolicyStoreError,
  createEmptySetupPolicyState,
  loadNodeSetupPolicy,
  resolveNodeSetupPolicyPath,
  saveNodeSetupPolicy,
  type SetupStorePathOptions,
} from './store.ts';
import {
  DOCTOR_EXIT_CODES,
  type ConfiguredRuntimeBinding,
  type DiscoveryContext,
  type DoctorExitCode,
  type NodeSetupPolicyState,
  type RuntimeCommandProbe,
  type RuntimeEvidence,
  type SetupApplyResult,
  type SetupDiagnostic,
  type SetupPlan,
  type SetupPolicyChange,
} from './types.ts';

const DEFAULT_DISCOVER_TIMEOUT_MS = 4_000;
const SUPPORTED_INSTALL_RUNTIME_LABELS = defaultDrivers
  .filter((driver) => driver.kind !== 'desktop_app')
  .map((driver) => {
    const label = 'driverLabel' in driver ? driver.driverLabel : driver.label;
    return driver.id === 'ollama' ? `${label} (with a pulled model)` : label;
  });

function formatOrList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  if (items.length === 2) return `${items[0]} or ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, or ${items[items.length - 1]}`;
}

export interface SharedSetupRuntimeOptions extends SetupStorePathOptions {
  readonly drivers?: RuntimeDriverRegistry;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly runCommand?: RuntimeCommandProbe;
  readonly fetchFn?: FetchLike;
  readonly pathExists?: (filePath: string) => boolean;
  readonly now?: () => number;
  readonly dataDir?: string;
}

export interface CreateSetupPlanOptions extends SharedSetupRuntimeOptions {
  readonly runtimeId?: string;
  readonly model?: string;
}

export interface ApplySetupPlanOptions extends SetupStorePathOptions {
  readonly now?: () => number;
  readonly dataDir?: string;
}

export interface VerifySetupRuntimeOptions extends SharedSetupRuntimeOptions {
  readonly model?: string;
  readonly prompt?: string;
  readonly skipInference?: boolean;
  readonly persistResult?: boolean;
  readonly cwd?: string;
  /** Optional already-inspected evidence from a prior discovery pass to avoid redundant probes (NB2). */
  readonly preInspectedEvidence?: RuntimeEvidence;
}

export function isSelectableState(state: RuntimeEvidence['state']): boolean {
  return state === 'unverified' || state === 'verified';
}

export function mapEvidenceToExitCode(ev: RuntimeEvidence): DoctorExitCode {
  if (ev.reasonCode === 'INSPECT_TIMEOUT' || ev.reasonCode === 'VERIFY_TIMEOUT') {
    return DOCTOR_EXIT_CODES.VERIFY_TIMEOUT;
  }
  switch (ev.state) {
    case 'unverified':
    case 'verified':
      return DOCTOR_EXIT_CODES.OK;
    case 'needs_sign_in':
      return DOCTOR_EXIT_CODES.AUTH_OR_CONFIG_REQUIRED;
    case 'needs_selection':
      return DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED;
    case 'not_found':
      return DOCTOR_EXIT_CODES.NO_SUPPORTED_RUNTIME;
    case 'unavailable':
    case 'unsupported':
      return DOCTOR_EXIT_CODES.RUNTIME_UNAVAILABLE;
    default:
      return DOCTOR_EXIT_CODES.NO_SUPPORTED_RUNTIME;
  }
}

export function resolveSetupActionRequiredExitCode(
  plan: SetupPlan,
  requestedRuntimeId?: string,
): DoctorExitCode {
  if (plan.warnings.some((w) => w.code === 'INVALID_MODEL')) {
    return DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED;
  }

  const targetId = requestedRuntimeId?.trim();
  if (targetId) {
    const targeted = plan.candidates.find((c) => c.runtimeId === targetId);
    if (!targeted) {
      return DOCTOR_EXIT_CODES.NO_SUPPORTED_RUNTIME;
    }
    const mapped = mapEvidenceToExitCode(targeted);
    if (mapped !== DOCTOR_EXIT_CODES.OK) {
      return mapped;
    }
    // Fail-closed invariant: ACTION_REQUIRED must NEVER return exit 0.
    // Fall through to inspect non-selectable candidates below.
  }

  if (plan.candidates.some((c) => c.reasonCode === 'INSPECT_TIMEOUT' || c.reasonCode === 'VERIFY_TIMEOUT')) {
    return DOCTOR_EXIT_CODES.VERIFY_TIMEOUT;
  }
  if (plan.candidates.some((c) => c.state === 'needs_sign_in')) {
    return DOCTOR_EXIT_CODES.AUTH_OR_CONFIG_REQUIRED;
  }
  if (plan.candidates.some((c) => c.state === 'needs_selection')) {
    return DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED;
  }
  if (plan.candidates.some((c) => c.state === 'unavailable')) {
    return DOCTOR_EXIT_CODES.RUNTIME_UNAVAILABLE;
  }
  if (plan.candidates.some((c) => isSelectableState(c.state))) {
    return DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED;
  }
  return DOCTOR_EXIT_CODES.NO_SUPPORTED_RUNTIME;
}

export function detectCloudMode(opts: { dataDir?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }): 'disabled' | 'paired' {
  try {
    const identity = loadRemoteNodeIdentity({
      dataDir: opts.dataDir,
      env: opts.env,
    });
    return identity ? 'paired' : 'disabled';
  } catch {
    return 'disabled';
  }
}

/**
 * Parallel discovery & inspection across all registered drivers with per-driver fault isolation (NB1).
 * A throwing driver yields `state: 'unavailable'` evidence instead of crashing setup/doctor with exit 20.
 */
export async function discoverAndInspectAll(
  registry: RuntimeDriverRegistry,
  ctx: DiscoveryContext,
): Promise<RuntimeEvidence[]> {
  const now = ctx.now ?? (() => Date.now());
  const perDriver = await Promise.all(
    registry.list().map(async (driver): Promise<RuntimeEvidence[]> => {
      try {
        const candidates = await driver.discover(ctx);
        const inspected: RuntimeEvidence[] = [];
        for (const candidate of candidates) {
          try {
            inspected.push(await driver.inspect(candidate, ctx));
          } catch (err: unknown) {
            const msg = redactSecrets(err instanceof Error ? err.message : String(err));
            inspected.push({
              runtimeId: candidate.runtimeId || driver.id,
              label: candidate.label || driver.label,
              kind: candidate.kind || driver.kind,
              state: 'unavailable',
              checkedAt: now(),
              inference: 'untested',
              reasonCode: 'DRIVER_INSPECT_ERROR',
              nextAction: `Driver inspection failed for ${driver.label}: ${msg}`,
            });
          }
        }
        return inspected;
      } catch (err: unknown) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err));
        return [
          {
            runtimeId: driver.id,
            label: driver.label,
            kind: driver.kind,
            state: 'unavailable',
            checkedAt: now(),
            inference: 'untested',
            reasonCode: 'DRIVER_DISCOVER_ERROR',
            nextAction: `Driver discovery failed for ${driver.label}: ${msg}`,
          },
        ];
      }
    }),
  );
  return perDriver.flat();
}

export function sortEvidenceDeterministically(candidates: readonly RuntimeEvidence[]): RuntimeEvidence[] {
  const rank = new Map<string, number>();
  DEFAULT_RUNTIME_DRIVER_PRIORITY.forEach((id, idx) => rank.set(id, idx));
  // Keep the configured priority as a tie-breaker within each readiness tier.
  const preferred = (c: RuntimeEvidence) =>
    c.state === 'verified' || (c.state === 'unverified' && c.authenticated === true);
  return [...candidates].sort((a, b) => {
    if (preferred(a) !== preferred(b)) return preferred(a) ? -1 : 1;
    const ra = rank.get(a.runtimeId) ?? 999;
    const rb = rank.get(b.runtimeId) ?? 999;
    if (ra !== rb) return ra - rb;
    return a.runtimeId.localeCompare(b.runtimeId);
  });
}

function computeDeterministicPlanId(payload: Record<string, unknown>): string {
  const hash = crypto
    .createHash('sha256')
    .update(JSON.stringify(payload), 'utf8')
    .digest('hex')
    .slice(0, 16);
  return `plan_${hash}`;
}

/**
 * Phase 1 (Discover) + Phase 2 (Deterministic Plan).
 * Performs ZERO config writes and ZERO paid inference calls.
 */
export async function createSetupPlan(options: CreateSetupPlanOptions = {}): Promise<SetupPlan> {
  const registry = options.drivers ?? createDefaultRuntimeDriverRegistry();
  const ctx = buildDiscoveryContext({
    env: options.env,
    platform: options.platform,
    homeDir: options.homeDir,
    timeoutMs: Math.min(options.timeoutMs ?? DEFAULT_DISCOVER_TIMEOUT_MS, DEFAULT_DISCOVER_TIMEOUT_MS),
    signal: options.signal,
    runCommand: options.runCommand,
    fetchFn: options.fetchFn,
    pathExists: options.pathExists,
    now: options.now,
  });
  const now = ctx.now ?? (() => Date.now());
  const existing = loadNodeSetupPolicy(options);
  const basePolicyRev = existing?.policyRev ?? 0;

  const rawCandidates = await discoverAndInspectAll(registry, ctx);
  const candidates = sortEvidenceDeterministically(rawCandidates);
  const byId = new Map<string, RuntimeEvidence>();
  for (const c of candidates) byId.set(c.runtimeId, c);

  const warnings: SetupDiagnostic[] = [];
  for (const c of candidates) {
    if (c.state === 'unsupported' || c.state === 'needs_selection' || c.state === 'needs_sign_in' || c.state === 'unavailable') {
      warnings.push({
        code: c.reasonCode ?? c.state.toUpperCase(),
        severity: c.state === 'unsupported' ? 'info' : 'warning',
        message: c.nextAction ?? `Runtime "${c.runtimeId}" is currently ${c.state}.`,
        runtimeId: c.runtimeId,
        nextAction: c.nextAction,
      });
    }
  }

  const explicitId = options.runtimeId?.trim();
  const rawExplicitModel = options.model?.trim();
  const modelCheck = validateRuntimeModelArg(rawExplicitModel);
  if (!modelCheck.ok) {
    warnings.push({
      code: 'INVALID_MODEL',
      severity: 'error',
      message: modelCheck.reason,
      nextAction: 'Provide a valid model name without leading "-" or whitespace/control characters.',
    });
    const planId = computeDeterministicPlanId({
      basePolicyRev,
      selectedRuntimeId: null,
      selectedModel: null,
      selectionSource: 'none',
      invalidModel: true,
    });
    return {
      planId,
      basePolicyRev,
      createdAt: now(),
      selectionSource: 'none',
      requiresUserConfirmation: false,
      candidates,
      changes: [],
      warnings,
      nextAction: modelCheck.reason,
    };
  }
  const explicitModel = modelCheck.value;

  let selectedRuntimeId: string | undefined;
  let selectedModel: string | undefined;
  let selectionSource: SetupPlan['selectionSource'] = 'none';
  let requiresUserConfirmation = false;
  const changes: SetupPolicyChange[] = [];
  let nextAction: string | undefined;

  // Priority 1: Explicit user runtime choice
  if (explicitId) {
    const matched = byId.get(explicitId);
    if (matched && isSelectableState(matched.state)) {
      selectedRuntimeId = matched.runtimeId;
      selectedModel = explicitModel ?? matched.models?.[0];
      selectionSource = 'explicit_user';
      requiresUserConfirmation = false;
      const unchanged =
        existing?.defaultRuntimeId === selectedRuntimeId &&
        (existing.defaultModel ?? undefined) === selectedModel;
      changes.push({
        op: unchanged ? 'keep_default_runtime' : 'set_default_runtime',
        runtimeId: selectedRuntimeId,
        model: selectedModel ?? null,
        reason: unchanged
          ? `Retain explicit default runtime "${selectedRuntimeId}".`
          : `Set default runtime to user-selected "${selectedRuntimeId}".`,
      });
    } else if (matched) {
      nextAction = matched.nextAction ?? `Resolve runtime "${explicitId}" (${matched.state}) before applying setup.`;
      warnings.push({
        code: matched.reasonCode ?? 'RUNTIME_NOT_READY',
        severity: 'error',
        message: `Requested runtime "${explicitId}" cannot be selected (state=${matched.state}).`,
        runtimeId: explicitId,
        nextAction,
      });
    } else {
      nextAction = `Runtime "${explicitId}" was not found. Install it or run \`leaf setup --plan\` to see available runtimes.`;
      warnings.push({
        code: 'NO_SUPPORTED_RUNTIME',
        severity: 'error',
        message: `Requested runtime "${explicitId}" was not discovered on this host.`,
        runtimeId: explicitId,
        nextAction,
      });
    }
  } else {
    // Priority 2: Preserve existing usable Leaf default runtime
    const existingDefaultId = existing?.defaultRuntimeId ?? null;
    const existingEvidence = existingDefaultId ? byId.get(existingDefaultId) : undefined;
    if (existingDefaultId && existingEvidence && isSelectableState(existingEvidence.state)) {
      selectedRuntimeId = existingDefaultId;
      selectedModel = explicitModel ?? existing?.defaultModel ?? existingEvidence.models?.[0];
      selectionSource = 'existing_default';
      requiresUserConfirmation = false;
      const modelChanged = (existing?.defaultModel ?? undefined) !== selectedModel;
      changes.push({
        op: modelChanged ? 'set_default_runtime' : 'keep_default_runtime',
        runtimeId: selectedRuntimeId,
        model: selectedModel ?? null,
        reason: modelChanged
          ? `Update model for existing default runtime "${selectedRuntimeId}" to "${selectedModel ?? 'default'}".`
          : `Preserve existing user-configured default runtime "${selectedRuntimeId}".`,
      });
    } else {
      // Priority 3: Recommend supported candidate (requires explicit user confirmation before apply)
      const selectable = candidates.find((c) => isSelectableState(c.state));
      if (selectable) {
        selectedRuntimeId = selectable.runtimeId;
        selectedModel = explicitModel ?? selectable.models?.[0];
        selectionSource = 'recommended_candidate';
        requiresUserConfirmation = true;
        changes.push({
          op: 'set_default_runtime',
          runtimeId: selectedRuntimeId,
          model: selectedModel ?? null,
          reason: `Recommend discovered supported runtime "${selectedRuntimeId}" (subject to user confirmation).`,
        });
      } else {
        // Priority 4: No usable runtime found -> explicit nextAction, NEVER fake Ready
        selectionSource = 'none';
        requiresUserConfirmation = false;
        const actionable = candidates.find(
          (c) => c.state === 'needs_sign_in' || c.state === 'needs_selection' || c.state === 'unavailable',
        );
        nextAction =
          actionable?.nextAction ??
          `No supported local runtime was found. Install ${formatOrList(SUPPORTED_INSTALL_RUNTIME_LABELS)}, then re-run \`leaf setup\`.`;
        warnings.push({
          code: actionable?.reasonCode ?? 'NO_SUPPORTED_RUNTIME',
          severity: 'error',
          message: 'No usable supported runtime is ready for selection.',
          nextAction,
        });
      }
    }
  }

  const planId = computeDeterministicPlanId({
    basePolicyRev,
    selectedRuntimeId: selectedRuntimeId ?? null,
    selectedModel: selectedModel ?? null,
    selectionSource,
    candidates: candidates.map((c) => ({
      id: c.runtimeId,
      state: c.state,
      reasonCode: c.reasonCode ?? null,
      models: c.models ?? [],
    })),
    changes,
  });

  return {
    planId,
    basePolicyRev,
    createdAt: now(),
    ...(selectedRuntimeId ? { selectedRuntimeId } : {}),
    ...(selectedModel ? { selectedModel } : {}),
    selectionSource,
    requiresUserConfirmation,
    candidates,
    changes,
    warnings,
    ...(nextAction ? { nextAction } : {}),
  };
}

/**
 * Phase 3: Transactional, idempotent Apply.
 * - Never creates duplicate bindings.
 * - Never overwrites an existing user selection unless explicitly overridden (`selectionSource === 'explicit_user'`).
 * - Never falsely reports `applied: true` if a preserved default runtime is unavailable/not selectable (B4).
 * - Never returns `READY` from stale persisted inference without live verification (NB5).
 * - Never writes third-party tool configs or auto-enables MCP, primary browser, or desktop control.
 */
export function applySetupPlan(
  plan: SetupPlan,
  options: ApplySetupPlanOptions = {},
): SetupApplyResult {
  const now = options.now ?? (() => Date.now());
  const configPath = resolveNodeSetupPolicyPath(options);
  const existing = loadNodeSetupPolicy(options);
  const current = existing ?? createEmptySetupPolicyState(now());

  if (!plan.selectedRuntimeId) {
    return {
      applied: false,
      changed: false,
      planId: plan.planId,
      policyRev: current.policyRev,
      outcome: 'ACTION_REQUIRED',
      policy: current,
      configPath,
      warnings: plan.warnings,
      nextAction: plan.nextAction ?? 'Select or install a supported runtime and re-run `leaf setup`.',
    };
  }

  const targetRuntimeId = plan.selectedRuntimeId;
  const targetModel = plan.selectedModel ?? null;

  // Idempotent exact replay check: if this exact plan already produced the current state, return no-op.
  if (
    existing !== null &&
    existing.lastAppliedPlanId === plan.planId &&
    existing.defaultRuntimeId === targetRuntimeId &&
    existing.defaultModel === targetModel
  ) {
    const selectedEvidence = plan.candidates.find((c) => c.runtimeId === targetRuntimeId);
    return {
      applied: true,
      changed: false,
      planId: plan.planId,
      policyRev: existing.policyRev,
      outcome: selectedEvidence?.state === 'verified' ? 'READY' : 'CONFIGURED_UNVERIFIED',
      policy: existing,
      configPath,
      warnings: plan.warnings,
    };
  }

  // Optimistic concurrency guard
  if (current.policyRev !== plan.basePolicyRev) {
    throw new SetupPolicyStoreError(
      'POLICY_REV_CONFLICT',
      `Cannot apply ${plan.planId}: plan basePolicyRev=${plan.basePolicyRev} does not match current policyRev=${current.policyRev}`,
    );
  }

  // Never let a non-explicit default scan silently overwrite an existing explicit user selection.
  // B4: If the preserved default runtime is no longer selectable, fail closed with ACTION_REQUIRED!
  if (
    existing !== null &&
    existing.defaultRuntimeId !== null &&
    existing.defaultRuntimeId !== targetRuntimeId &&
    plan.selectionSource !== 'explicit_user'
  ) {
    const preservedEvidence = plan.candidates.find((c) => c.runtimeId === existing.defaultRuntimeId);
    if (!preservedEvidence || !isSelectableState(preservedEvidence.state)) {
      return {
        applied: false,
        changed: false,
        planId: plan.planId,
        policyRev: existing.policyRev,
        outcome: 'ACTION_REQUIRED',
        policy: existing,
        configPath,
        warnings: [
          ...plan.warnings,
          {
            code: preservedEvidence?.reasonCode ?? 'DEFAULT_RUNTIME_UNAVAILABLE',
            severity: 'error',
            message: `Existing default runtime "${existing.defaultRuntimeId}" is currently ${preservedEvidence?.state ?? 'not_found'}. Pass --runtime ${targetRuntimeId} to explicitly switch.`,
            runtimeId: existing.defaultRuntimeId,
            nextAction: `Run \`leaf setup --apply --runtime ${targetRuntimeId}\` to switch default runtime, or repair "${existing.defaultRuntimeId}".`,
          },
        ],
        nextAction: `Run \`leaf setup --apply --runtime ${targetRuntimeId}\` to switch default runtime, or repair "${existing.defaultRuntimeId}".`,
      };
    }

    return {
      applied: true,
      changed: false,
      planId: plan.planId,
      policyRev: existing.policyRev,
      outcome: preservedEvidence.state === 'verified' ? 'READY' : 'CONFIGURED_UNVERIFIED',
      policy: existing,
      configPath,
      warnings: [
        ...plan.warnings,
        {
          code: 'EXISTING_SELECTION_PRESERVED',
          severity: 'info',
          message: `Preserved existing default runtime "${existing.defaultRuntimeId}"; pass --runtime ${targetRuntimeId} to explicitly switch.`,
          runtimeId: existing.defaultRuntimeId,
        },
      ],
    };
  }

  const ts = now();
  const cloudMode = detectCloudMode({
    dataDir: options.dataDir,
    env: options.env,
    platform: options.platform,
  });

  const existingBinding = current.configuredRuntimes.find((r) => r.runtimeId === targetRuntimeId);
  const unchanged =
    existing !== null &&
    existing.defaultRuntimeId === targetRuntimeId &&
    existing.defaultModel === targetModel &&
    existingBinding !== undefined;

  const selectedEvidence = plan.candidates.find((c) => c.runtimeId === targetRuntimeId);

  if (unchanged && existing !== null) {
    return {
      applied: true,
      changed: false,
      planId: plan.planId,
      policyRev: existing.policyRev,
      // NB5: never claim READY from stale persisted state without live verification
      outcome: selectedEvidence?.state === 'verified' ? 'READY' : 'CONFIGURED_UNVERIFIED',
      policy: existing,
      configPath,
      warnings: plan.warnings,
    };
  }

  const nextBinding: ConfiguredRuntimeBinding = {
    runtimeId: targetRuntimeId,
    model: targetModel,
    configuredAt: existingBinding?.configuredAt ?? ts,
    lastVerifiedAt:
      existingBinding && existingBinding.model === targetModel ? existingBinding.lastVerifiedAt : null,
    lastInferenceState:
      existingBinding && existingBinding.model === targetModel
        ? existingBinding.lastInferenceState
        : 'untested',
  };

  // Deduplicated bindings map preserving order
  const dedupedBindings: ConfiguredRuntimeBinding[] = [];
  let replaced = false;
  for (const b of current.configuredRuntimes) {
    if (b.runtimeId === targetRuntimeId) {
      dedupedBindings.push(nextBinding);
      replaced = true;
    } else {
      dedupedBindings.push(b);
    }
  }
  if (!replaced) {
    dedupedBindings.push(nextBinding);
  }

  const nextPolicy: NodeSetupPolicyState = {
    schemaVersion: 1,
    policyRev: current.policyRev + 1,
    updatedAt: ts,
    defaultRuntimeId: targetRuntimeId,
    defaultModel: targetModel,
    selectionOrigin: plan.selectionSource === 'explicit_user' ? 'explicit_user' : 'confirmed_plan',
    lastAppliedPlanId: plan.planId,
    configuredRuntimes: dedupedBindings,
    enrichment: {
      mcpAutoEnabled: false,
      primaryBrowserAutoEnabled: false,
      desktopControlAutoEnabled: false,
    },
    cloud: {
      mode: cloudMode,
    },
  };

  const saved = saveNodeSetupPolicy(nextPolicy, {
    ...options,
    expectedBasePolicyRev: plan.basePolicyRev,
  });

  return {
    applied: true,
    changed: true,
    planId: plan.planId,
    policyRev: saved.policy.policyRev,
    // NB5: apply alone never claims READY from stale persisted inference without live verification
    outcome: selectedEvidence?.state === 'verified' ? 'READY' : 'CONFIGURED_UNVERIFIED',
    policy: saved.policy,
    configPath: saved.configPath,
    warnings: plan.warnings,
  };
}

export type SyncableNodeRuntimeId = CanonicalCliFamily | LocalModelId;

function normalizeSyncableNodeModel(rawModel: string | null | undefined, cliPrefix?: string): string | null {
  let trimmed = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (!trimmed) return null;
  if (cliPrefix) {
    const lower = trimmed.toLowerCase();
    for (const prefix of [`${cliPrefix}/`, `${cliPrefix}-cli/`, `${cliPrefix}:`, `${cliPrefix}-cli:`]) {
      if (lower.startsWith(prefix)) {
        trimmed = trimmed.slice(prefix.length).trim();
        break;
      }
    }
    if (!trimmed || trimmed.toLowerCase() === 'default') return null;
  }
  const checked = validateRuntimeModelArg(trimmed);
  return checked.ok ? (checked.value ?? null) : null;
}

export interface SyncableNodeRuntimeInput {
  readonly runtime: string;
  readonly model?: string | null;
  readonly baseUrl?: string | null;
}

export function resolveSyncableNodeRuntime(
  input: SyncableNodeRuntimeInput,
): { readonly runtimeId: SyncableNodeRuntimeId; readonly model: string | null } | null {
  const rawRuntime = input.runtime.trim().toLowerCase();
  if (!rawRuntime) return null;
  if (rawRuntime === 'api') {
    const localProvider = inferLoopbackLocalModelRuntime(input.baseUrl);
    if (localProvider) {
      return {
        runtimeId: localProvider,
        model: normalizeSyncableNodeModel(input.model),
      };
    }
    return null;
  }
  const cli = parseCanonicalCliDriverName(rawRuntime);
  if (isCanonicalCliFamily(cli)) {
    return {
      runtimeId: cli,
      model: normalizeSyncableNodeModel(input.model, cli),
    };
  }
  return null;
}

export interface SyncNodeSetupPolicySelectionOptions extends SetupStorePathOptions {
  readonly dataDir?: string;
  readonly runtimeId: SyncableNodeRuntimeId;
  readonly model: string | null;
  readonly selectionOrigin: 'explicit_user' | 'confirmed_plan';
  readonly now?: () => number;
}

/**
 * Atomically upserts `node-setup-policy.json` for a supported local runtime (canonical CLI,
 * Ollama, or LM Studio) while preserving optimistic `policyRev` concurrency and zero-secret guarantees.
 */
export function syncNodeSetupPolicySelection(
  opts: SyncNodeSetupPolicySelectionOptions,
): { readonly configPath: string; readonly changed: boolean } {
  const storeOpts: SetupStorePathOptions = {
    ...(opts.policyPath !== undefined ? { policyPath: opts.policyPath } : {}),
    ...(opts.configDir !== undefined ? { configDir: opts.configDir } : {}),
    ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(opts.platform !== undefined ? { platform: opts.platform } : {}),
  };
  const ts = (opts.now ?? Date.now)();
  const normalizedModel = normalizeSyncableNodeModel(opts.model);
  const existing = loadNodeSetupPolicy(storeOpts);
  const current = existing ?? createEmptySetupPolicyState(ts);
  const existingBinding = current.configuredRuntimes.find((r) => r.runtimeId === opts.runtimeId);

  const unchanged =
    existing !== null &&
    existing.defaultRuntimeId === opts.runtimeId &&
    existing.defaultModel === normalizedModel &&
    existingBinding !== undefined;
  if (unchanged) {
    return { configPath: resolveNodeSetupPolicyPath(storeOpts), changed: false };
  }

  const nextBinding: ConfiguredRuntimeBinding = {
    runtimeId: opts.runtimeId,
    model: normalizedModel,
    configuredAt: existingBinding?.configuredAt ?? ts,
    lastVerifiedAt:
      existingBinding && existingBinding.model === normalizedModel ? existingBinding.lastVerifiedAt : null,
    lastInferenceState:
      existingBinding && existingBinding.model === normalizedModel ? existingBinding.lastInferenceState : 'untested',
  };

  const configuredRuntimes: ConfiguredRuntimeBinding[] = [];
  let replaced = false;
  for (const b of current.configuredRuntimes) {
    if (b.runtimeId === opts.runtimeId) {
      configuredRuntimes.push(nextBinding);
      replaced = true;
    } else {
      configuredRuntimes.push(b);
    }
  }
  if (!replaced) configuredRuntimes.push(nextBinding);

  const nextPolicy: NodeSetupPolicyState = {
    schemaVersion: 1,
    policyRev: current.policyRev + 1,
    updatedAt: ts,
    defaultRuntimeId: opts.runtimeId,
    defaultModel: normalizedModel,
    selectionOrigin: opts.selectionOrigin,
    lastAppliedPlanId: existing?.lastAppliedPlanId ?? null,
    configuredRuntimes,
    enrichment: {
      mcpAutoEnabled: false,
      primaryBrowserAutoEnabled: false,
      desktopControlAutoEnabled: false,
    },
    cloud: {
      mode: detectCloudMode({
        dataDir: opts.dataDir,
        env: opts.env,
        platform: opts.platform,
      }),
    },
  };

  const saved = saveNodeSetupPolicy(nextPolicy, {
    ...storeOpts,
    expectedBasePolicyRev: current.policyRev,
  });
  return { configPath: saved.configPath, changed: true };
}

export { verifySetupRuntime } from './verify.ts';
export { runNodeDoctor, type RunNodeDoctorOptions } from './doctor.ts';
