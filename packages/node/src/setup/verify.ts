// Phase 4: Explicit opt-in runtime verification (or real first local turn execution).
// Reuses pre-inspected evidence when provided by `runNodeDoctor()` (NB2), redacts caught errors (B5),
// and handles concurrent policy updates gracefully on persistence (NB5).

import { redactSecrets } from '../../../platform/src/index.ts';
import {
  buildDiscoveryContext,
  createDefaultRuntimeDriverRegistry,
} from './drivers.ts';
import {
  isSelectableState,
  mapEvidenceToExitCode,
  type VerifySetupRuntimeOptions,
} from './engine.ts';
import {
  SetupPolicyStoreError,
  loadNodeSetupPolicy,
  saveNodeSetupPolicy,
} from './store.ts';
import {
  DOCTOR_EXIT_CODES,
  type DiscoveryContext,
  type DoctorExitCode,
  type NodeSetupPolicyState,
  type RuntimeEvidence,
  type SetupVerifyResult,
  type TurnEvent,
} from './types.ts';

const DEFAULT_VERIFY_PROMPT = 'Reply with the single word OK.';
const DEFAULT_VERIFY_TIMEOUT_MS = 25_000;
const DEFAULT_DISCOVER_TIMEOUT_MS = 4_000;

export async function verifySetupRuntime(
  runtimeId: string | undefined,
  options: VerifySetupRuntimeOptions = {},
): Promise<SetupVerifyResult> {
  const registry = options.drivers ?? createDefaultRuntimeDriverRegistry();
  const ctx = buildDiscoveryContext({
    env: options.env,
    platform: options.platform,
    homeDir: options.homeDir,
    timeoutMs: options.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS,
    signal: options.signal,
    runCommand: options.runCommand,
    fetchFn: options.fetchFn,
    pathExists: options.pathExists,
    now: options.now,
  });
  const now = ctx.now ?? (() => Date.now());
  const startedAt = now();

  const policy = loadNodeSetupPolicy(options);
  const targetId = runtimeId?.trim() || policy?.defaultRuntimeId || null;

  if (!targetId) {
    return {
      runtimeId: null,
      outcome: 'ACTION_REQUIRED',
      exitCode: DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED,
      evidence: null,
      latencyMs: Math.max(0, now() - startedAt),
      reasonCode: 'NO_RUNTIME_SELECTED',
      nextAction: 'Run `leaf setup` to select a supported runtime first.',
    };
  }

  const driver = registry.get(targetId);
  if (!driver) {
    return {
      runtimeId: targetId,
      outcome: 'ACTION_REQUIRED',
      exitCode: DOCTOR_EXIT_CODES.NO_SUPPORTED_RUNTIME,
      evidence: {
        runtimeId: targetId,
        state: 'unsupported',
        checkedAt: now(),
        inference: 'untested',
        reasonCode: 'UNKNOWN_RUNTIME_DRIVER',
      },
      latencyMs: Math.max(0, now() - startedAt),
      reasonCode: 'UNKNOWN_RUNTIME_DRIVER',
      nextAction: 'Select a supported runtime via `leaf setup`.',
    };
  }

  // NB2: reuse pre-inspected evidence when provided by `runNodeDoctor()` to avoid redundant probes.
  let inspected: RuntimeEvidence;
  if (options.preInspectedEvidence && options.preInspectedEvidence.runtimeId === targetId) {
    inspected = options.preInspectedEvidence;
  } else {
    const discoverCtx: DiscoveryContext = {
      ...ctx,
      timeoutMs: Math.min(ctx.timeoutMs, DEFAULT_DISCOVER_TIMEOUT_MS),
    };
    const candidates = await driver.discover(discoverCtx);
    if (candidates.length === 0) {
      const evidence: RuntimeEvidence = {
        runtimeId: targetId,
        label: driver.label,
        kind: driver.kind,
        state: 'not_found',
        checkedAt: now(),
        inference: 'untested',
        reasonCode: 'NO_SUPPORTED_RUNTIME',
        nextAction: `Install ${driver.label} and re-run \`leaf setup\`.`,
      };
      return {
        runtimeId: targetId,
        outcome: 'ACTION_REQUIRED',
        exitCode: DOCTOR_EXIT_CODES.NO_SUPPORTED_RUNTIME,
        evidence,
        latencyMs: Math.max(0, now() - startedAt),
        reasonCode: evidence.reasonCode,
        nextAction: evidence.nextAction,
      };
    }
    inspected = await driver.inspect(candidates[0]!, discoverCtx);
  }

  if (!isSelectableState(inspected.state)) {
    return {
      runtimeId: targetId,
      outcome: 'ACTION_REQUIRED',
      exitCode: mapEvidenceToExitCode(inspected),
      evidence: inspected,
      latencyMs: Math.max(0, now() - startedAt),
      reasonCode: inspected.reasonCode,
      nextAction: inspected.nextAction,
    };
  }

  if (options.skipInference) {
    return {
      runtimeId: targetId,
      outcome: 'CONFIGURED_UNVERIFIED',
      exitCode: DOCTOR_EXIT_CODES.OK,
      evidence: {
        ...inspected,
        state: 'unverified',
        inference: 'untested',
      },
      latencyMs: Math.max(0, now() - startedAt),
      reasonCode: 'INFERENCE_NOT_TESTED',
      nextAction: 'Send your first message or run `leaf doctor --verify-inference` to verify inference.',
    };
  }

  const timeoutMs = Math.max(25, options.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS);
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = (): void => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();

  let completedText = '';
  let lastError: { code: string; message: string } | null = null;
  const model =
    options.model?.trim() ||
    (policy?.defaultRuntimeId === targetId
      ? policy.defaultModel
      : policy?.configuredRuntimes.find((b) => b.runtimeId === targetId)?.model) ||
    inspected.models?.[0];

  try {
    const events = driver.execute(
      {
        runtimeId: targetId,
        prompt: options.prompt ?? DEFAULT_VERIFY_PROMPT,
        ...(model ? { model } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        timeoutMs,
      },
      controller.signal,
      ctx,
    );

    for await (const event of events as AsyncIterable<TurnEvent>) {
      if (event.type === 'completed') {
        completedText = event.text;
      } else if (event.type === 'error') {
        lastError = { code: event.code, message: redactSecrets(event.message) };
      }
    }
  } catch (err: unknown) {
    lastError = {
      code: timedOut || controller.signal.aborted ? 'VERIFY_TIMEOUT' : 'INFERENCE_FAILED',
      message: redactSecrets(err instanceof Error ? err.message : String(err)),
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onParentAbort);
  }

  const latencyMs = Math.max(0, now() - startedAt);
  const checkedAt = now();

  if (timedOut || lastError?.code === 'VERIFY_TIMEOUT') {
    const evidence: RuntimeEvidence = {
      ...inspected,
      state: 'unavailable',
      checkedAt,
      inference: 'failed',
      reasonCode: 'VERIFY_TIMEOUT',
      nextAction: `Verification timed out after ${timeoutMs}ms. Check network/runtime responsiveness or increase --timeout-ms.`,
    };
    return {
      runtimeId: targetId,
      outcome: 'ACTION_REQUIRED',
      exitCode: DOCTOR_EXIT_CODES.VERIFY_TIMEOUT,
      evidence,
      latencyMs,
      reasonCode: 'VERIFY_TIMEOUT',
      nextAction: evidence.nextAction,
    };
  }

  if (lastError || !completedText) {
    const isAuth = lastError?.code === 'AUTH_REQUIRED';
    const isNoModels = lastError?.code === 'NO_LOCAL_MODELS';
    const exitCode: DoctorExitCode = isAuth
      ? DOCTOR_EXIT_CODES.AUTH_OR_CONFIG_REQUIRED
      : isNoModels
        ? DOCTOR_EXIT_CODES.USER_ACTION_REQUIRED
        : DOCTOR_EXIT_CODES.RUNTIME_UNAVAILABLE;
    const state: RuntimeEvidence['state'] = isAuth
      ? 'needs_sign_in'
      : isNoModels
        ? 'needs_selection'
        : 'unavailable';
    const evidence: RuntimeEvidence = {
      ...inspected,
      state,
      checkedAt,
      inference: 'failed',
      reasonCode: lastError?.code ?? 'INFERENCE_FAILED',
      nextAction: lastError?.message ?? `Inference verification failed for "${targetId}".`,
    };
    return {
      runtimeId: targetId,
      outcome: 'ACTION_REQUIRED',
      exitCode,
      evidence,
      latencyMs,
      reasonCode: evidence.reasonCode,
      nextAction: evidence.nextAction,
    };
  }

  const verifiedEvidence: RuntimeEvidence = {
    ...inspected,
    state: 'verified',
    checkedAt,
    inference: 'succeeded',
  };

  if (options.persistResult !== false && policy !== null) {
    const persistVerification = (latestPolicy: NodeSetupPolicyState): void => {
      const hasBinding = latestPolicy.configuredRuntimes.some((b) => b.runtimeId === targetId);
      if (!hasBinding) return;
      const explicitVerifiedModel = options.model?.trim() || undefined;
      const updatedBindings = latestPolicy.configuredRuntimes.map((b) =>
        b.runtimeId === targetId
          ? {
              ...b,
              ...(explicitVerifiedModel ? { model: explicitVerifiedModel } : {}),
              lastVerifiedAt: checkedAt,
              lastInferenceState: 'succeeded' as const,
            }
          : b,
      );
      saveNodeSetupPolicy(
        {
          ...latestPolicy,
          policyRev: latestPolicy.policyRev + 1,
          updatedAt: checkedAt,
          ...(explicitVerifiedModel && latestPolicy.defaultRuntimeId === targetId
            ? { defaultModel: explicitVerifiedModel }
            : {}),
          configuredRuntimes: updatedBindings,
        },
        { ...options, expectedBasePolicyRev: latestPolicy.policyRev },
      );
    };

    try {
      persistVerification(policy);
    } catch (err: unknown) {
      if (err instanceof SetupPolicyStoreError && err.code === 'POLICY_REV_CONFLICT') {
        const refreshed = loadNodeSetupPolicy(options);
        if (refreshed) {
          try {
            persistVerification(refreshed);
          } catch {
            // Non-fatal: live verification succeeded even if another writer concurrently updated policy
          }
        }
      } else {
        throw err;
      }
    }
  }

  return {
    runtimeId: targetId,
    outcome: 'READY',
    exitCode: DOCTOR_EXIT_CODES.OK,
    evidence: verifiedEvidence,
    responseText: completedText,
    latencyMs,
  };
}
