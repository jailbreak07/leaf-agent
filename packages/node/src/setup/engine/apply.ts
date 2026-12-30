import {
  SetupPolicyStoreError,
  createEmptySetupPolicyState,
  loadNodeSetupPolicy,
  resolveNodeSetupPolicyPath,
  saveNodeSetupPolicy,
} from '../store.ts';
import type {
  ConfiguredRuntimeBinding,
  NodeSetupPolicyState,
  SetupApplyResult,
  SetupPlan,
} from '../types.ts';
import {
  detectCloudMode,
  isSelectableState,
  type ApplySetupPlanOptions,
} from './discovery.ts';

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
