import crypto from 'node:crypto';
import { defaultDrivers } from '@leaf/platform/provider-descriptors';
import {
  buildDiscoveryContext,
  createDefaultRuntimeDriverRegistry,
  validateRuntimeModelArg,
} from '../drivers.ts';
import { loadNodeSetupPolicy } from '../store.ts';
import type {
  RuntimeEvidence,
  SetupDiagnostic,
  SetupPlan,
  SetupPolicyChange,
} from '../types.ts';
import {
  discoverAndInspectAll,
  isSelectableState,
  sortEvidenceDeterministically,
  type CreateSetupPlanOptions,
} from './discovery.ts';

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
