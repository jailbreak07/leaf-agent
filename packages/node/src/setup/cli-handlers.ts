// CLI subcommand handlers for `leaf node setup` and `leaf node doctor` (D7 §4.4–§4.5).

import { redactSecrets } from '../../../platform/src/index.ts';
import type { FetchLike } from '../scan/types.ts';
import { runNodeDoctor } from './doctor.ts';
import type { RuntimeDriverRegistry } from './drivers.ts';
import {
  applySetupPlan,
  createSetupPlan,
  resolveSetupActionRequiredExitCode,
} from './engine.ts';
import {
  SetupPolicyStoreError,
  loadNodeSetupPolicy,
  loadPendingSetupPlan,
  resolveNodeSetupPolicyPath,
  savePendingSetupPlan,
} from './store.ts';
import { DOCTOR_EXIT_CODES, type RuntimeCommandProbe } from './types.ts';

interface BaseSetupCliHandlerInput {
  readonly configDir?: string;
  readonly dataDir?: string;
  readonly timeoutMs?: number;
  readonly json: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly drivers?: RuntimeDriverRegistry;
  readonly runCommand?: RuntimeCommandProbe;
  readonly fetchFn?: FetchLike;
  readonly pathExists?: (filePath: string) => boolean;
  readonly now?: () => number;
  readonly writeOut: (chunk: string) => void;
}

interface SetupCliHandlerInput extends BaseSetupCliHandlerInput {
  readonly planFlag: boolean;
  readonly applyFlag: boolean;
  readonly requestedPlanId?: string;
  readonly runtimeId?: string;
  readonly model?: string;
  readonly writeErr: (chunk: string) => void;
}

export async function runSetupCliSubcommand(input: SetupCliHandlerInput): Promise<number> {
  if (input.planFlag && input.applyFlag) {
    input.writeErr('leaf node setup: --plan and --apply are mutually exclusive\n');
    return 2;
  }
  if (input.applyFlag && input.requestedPlanId && (input.runtimeId || input.model)) {
    input.writeErr('leaf node setup: --runtime and --model cannot be combined with --apply <plan-id>\n');
    return 2;
  }

  const storeOpts = {
    configDir: input.configDir,
    homeDir: input.homeDir,
    env: input.env,
    platform: input.platform,
  };

  try {
    if (input.applyFlag && input.requestedPlanId) {
      const existingPolicy = loadNodeSetupPolicy(storeOpts);
      if (existingPolicy && existingPolicy.lastAppliedPlanId === input.requestedPlanId) {
        const replayResult = {
          applied: true,
          changed: false,
          planId: input.requestedPlanId,
          policyRev: existingPolicy.policyRev,
          outcome: 'CONFIGURED_UNVERIFIED' as const,
          policy: existingPolicy,
          configPath: resolveNodeSetupPolicyPath(storeOpts),
          warnings: [],
        };
        input.writeOut(
          input.json
            ? `${JSON.stringify(replayResult)}\n`
            : `applied=true changed=false outcome=${replayResult.outcome} runtime=${existingPolicy.defaultRuntimeId ?? 'none'} policyRev=${existingPolicy.policyRev}\n`,
        );
        return DOCTOR_EXIT_CODES.OK;
      }

      const pendingPlan = loadPendingSetupPlan(input.requestedPlanId, storeOpts);
      const planToApply =
        pendingPlan ??
        (await createSetupPlan({
          runtimeId: input.runtimeId,
          model: input.model,
          configDir: input.configDir,
          dataDir: input.dataDir,
          timeoutMs: input.timeoutMs,
          env: input.env,
          platform: input.platform,
          homeDir: input.homeDir,
          drivers: input.drivers,
          runCommand: input.runCommand,
          fetchFn: input.fetchFn,
          pathExists: input.pathExists,
          now: input.now,
        }));

      if (planToApply.planId !== input.requestedPlanId) {
        const errPayload = {
          applied: false,
          code: 'PLAN_ID_MISMATCH',
          expectedPlanId: input.requestedPlanId,
          observedPlanId: planToApply.planId,
          nextAction: 'Re-run `leaf node setup --plan --json` and apply the fresh planId.',
        };
        if (input.json) {
          input.writeOut(`${JSON.stringify(errPayload)}\n`);
        } else {
          input.writeErr(
            `leaf node setup: planId mismatch (expected ${input.requestedPlanId}, computed ${planToApply.planId})\n`,
          );
        }
        return DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED;
      }

      return applyAndReportSetupPlan(planToApply, input, storeOpts);
    }

    const plan = await createSetupPlan({
      runtimeId: input.runtimeId,
      model: input.model,
      configDir: input.configDir,
      dataDir: input.dataDir,
      timeoutMs: input.timeoutMs,
      env: input.env,
      platform: input.platform,
      homeDir: input.homeDir,
      drivers: input.drivers,
      runCommand: input.runCommand,
      fetchFn: input.fetchFn,
      pathExists: input.pathExists,
      now: input.now,
    });

    if (!input.applyFlag) {
      if (input.planFlag && plan.selectedRuntimeId) {
        savePendingSetupPlan(plan, storeOpts);
      }
      input.writeOut(
        input.json
          ? `${JSON.stringify(plan)}\n`
          : `planId=${plan.planId} basePolicyRev=${plan.basePolicyRev} selected=${plan.selectedRuntimeId ?? 'none'} source=${plan.selectionSource}${plan.nextAction ? ` next="${plan.nextAction}"` : ''}\n`,
      );
      return plan.selectedRuntimeId
        ? DOCTOR_EXIT_CODES.OK
        : resolveSetupActionRequiredExitCode(plan, input.runtimeId);
    }

    return applyAndReportSetupPlan(plan, input, storeOpts);
  } catch (err: unknown) {
    const isConflict = err instanceof SetupPolicyStoreError && err.code === 'POLICY_REV_CONFLICT';
    const code = err instanceof SetupPolicyStoreError ? err.code : 'INTERNAL_ERROR';
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    if (input.json) {
      input.writeOut(`${JSON.stringify({ applied: false, code, message: msg })}\n`);
    } else {
      input.writeErr(`leaf node setup: ${msg}\n`);
    }
    return isConflict ? DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED : DOCTOR_EXIT_CODES.INTERNAL_ERROR;
  }
}

function applyAndReportSetupPlan(
  plan: Parameters<typeof applySetupPlan>[0],
  input: SetupCliHandlerInput,
  storeOpts: Parameters<typeof loadNodeSetupPolicy>[0],
): number {
  const applied = applySetupPlan(plan, {
    ...storeOpts,
    dataDir: input.dataDir,
    now: input.now,
  });
  input.writeOut(
    input.json
      ? `${JSON.stringify(applied)}\n`
      : `applied=${applied.applied} changed=${applied.changed} outcome=${applied.outcome} runtime=${applied.policy.defaultRuntimeId ?? 'none'} policyRev=${applied.policyRev}\n`,
  );
  if (applied.outcome === 'ACTION_REQUIRED') {
    const target =
      !input.runtimeId &&
      plan.selectedRuntimeId &&
      applied.policy.defaultRuntimeId &&
      applied.policy.defaultRuntimeId !== plan.selectedRuntimeId
        ? applied.policy.defaultRuntimeId
        : input.runtimeId;
    return resolveSetupActionRequiredExitCode(plan, target);
  }
  return DOCTOR_EXIT_CODES.OK;
}

interface DoctorCliHandlerInput extends BaseSetupCliHandlerInput {
  readonly verifyInference: boolean;
}

export async function runDoctorCliSubcommand(input: DoctorCliHandlerInput): Promise<number> {
  const report = await runNodeDoctor({
    verifyInference: input.verifyInference,
    timeoutMs: input.timeoutMs,
    configDir: input.configDir,
    dataDir: input.dataDir,
    env: input.env,
    platform: input.platform,
    homeDir: input.homeDir,
    drivers: input.drivers,
    runCommand: input.runCommand,
    fetchFn: input.fetchFn,
    pathExists: input.pathExists,
    now: input.now,
  });
  input.writeOut(
    input.json
      ? `${JSON.stringify(report)}\n`
      : `status=${report.status} exitCode=${report.exitCode} localNode=${report.localNode} cloud=${report.cloud} defaultRuntime=${report.defaultRuntime ?? 'none'} inference=${report.inference}\n`,
  );
  return report.exitCode;
}
