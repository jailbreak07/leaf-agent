import fs from 'node:fs';
import path from 'node:path';
import { shortIdToCliCatalogId } from '../../../../node/src/index.ts';
import { readKernelIpcAuthTokenFile } from '../../../../platform/src/index.ts';
import { inspectLocalRuntime } from '../../local-lifecycle.ts';
import {
  SUPPORTED_CLI_META,
  resolveNodeRuntimeFromLeafSetup,
  syncNodeSetupPolicyFromLeafSetup,
} from '../../node-setup-sync.ts';
import { inspectReadiness } from '../diagnostics-readiness.ts';
import {
  AUTH_RETRY_HINT,
  buildDesktopImports,
  collectAutoAuthorizedCliIds,
  type ReadinessProbeCache,
} from '../diagnostics-tools.ts';
import {
  applySettingsPatchInMemory,
  assertSafeParentDirForWriteSync,
  setSetupDefaultProviderInKeyFile,
  syncRunningRoots,
  upsertSetupProviderKeyFile,
  validateHttpUrlFlag,
  writeSettingsPatchAtomic,
} from '../providers.ts';
import { reconcileRolledBackDoctorReport, setupRecoveryGuidance } from '../setup-recovery.ts';
import {
  GATEWAY_HEALTH_TIMEOUT_MS,
  PolicyStore,
  errorMessage,
  initialMaxConcurrent,
  isCliProbeCrashNote,
  isCliVersionUnsupportedNote,
  isDefaultWorkerModel,
  nonEmpty,
  parseCliPrefixFromModel,
  readJsonObjectSafe,
  redactSecrets,
  resolveDelegateModelFromRolePolicy,
  type LeafDoctorCliInfo,
  type LeafDoctorReport,
  type LeafSetupResult,
  type LocalRuntime,
} from '../shared.ts';
import type {
  CorruptConfigBackupTracker,
  SetupPreflightContext,
  SetupStagingArea,
} from './preflight.ts';
import type { ResolvedSetupRuntime } from './runtime-discovery.ts';
import type { StagedRuntimePlan } from './runtime-staging.ts';

export type StagedReadinessEvaluation =
  | {
      readonly ok: true;
      readonly doctor: LeafDoctorReport;
      readonly localRuntime: LocalRuntime;
      readonly syncTimeoutMs: number;
      readonly readinessProbeCache: ReadinessProbeCache;
    }
  | {
      readonly ok: false;
      readonly failureResult: LeafSetupResult;
    };

export async function evaluateStagedReadiness(params: {
  preflight: SetupPreflightContext;
  selection: ResolvedSetupRuntime;
  plan: StagedRuntimePlan;
  workspace: string | null;
  staging: SetupStagingArea;
  filesWritten: string[];
  warnings: string[];
}): Promise<StagedReadinessEvaluation> {
  const { preflight, selection, plan, workspace, staging, filesWritten, warnings } = params;
  const {
    opts,
    env,
    platform,
    effectiveHomeDir,
    explicitDataDir,
    dataDir,
    settingsPath,
    policyPath,
    providerKeysPath,
    doctorOpts,
    runtimeChoice,
    policyCorrupt,
    previousSettings,
    previouslyBoundCli,
  } = preflight;

  const syncTimeoutMs = Math.max(
    50,
    Math.min(opts.timeoutMs ?? GATEWAY_HEALTH_TIMEOUT_MS, GATEWAY_HEALTH_TIMEOUT_MS),
  );
  const localRuntime = await inspectLocalRuntime({
    dataDir,
    hasExplicitDataDir: explicitDataDir,
    env,
    timeoutMs: syncTimeoutMs,
  });

  const syncAutoDesktopImports = (scannedInReadiness: readonly LeafDoctorCliInfo[]): void => {
    if (runtimeChoice !== 'auto' || plan.effectiveRuntime === 'api') return;
    const cliMeta = SUPPORTED_CLI_META.find((m) => m.id === plan.effectiveRuntime);
    if (!cliMeta) return;
    const reconciledCodingCliIds = collectAutoAuthorizedCliIds(
      scannedInReadiness,
      previousSettings,
      previouslyBoundCli,
      selection.round1AuthenticatedCliIds,
    );
    const primaryCliCatalogId = shortIdToCliCatalogId(cliMeta.id);
    const nextImports = buildDesktopImports(plan.stagedSettings, reconciledCodingCliIds, primaryCliCatalogId);
    const currentImports =
      plan.stagedSettings['desktop.imports'] &&
      typeof plan.stagedSettings['desktop.imports'] === 'object' &&
      !Array.isArray(plan.stagedSettings['desktop.imports'])
        ? (plan.stagedSettings['desktop.imports'] as Record<string, unknown>)
        : {};
    const currentIds = Array.isArray(currentImports.codingCliIds) ? currentImports.codingCliIds : [];
    const sameIds =
      currentIds.length === reconciledCodingCliIds.length &&
      currentIds.every((id, idx) => id === reconciledCodingCliIds[idx]);
    const samePrimary = currentImports.primaryCodingCliId === nextImports.primaryCodingCliId;
    if (!sameIds || !samePrimary) {
      plan.initialSettingsPatch = { ...plan.initialSettingsPatch, 'desktop.imports': nextImports };
      plan.stagedSettings = applySettingsPatchInMemory(plan.stagedSettings, { 'desktop.imports': nextImports });
    }
  };

  const stagedPolicyReadPath = policyCorrupt ? path.join(staging.ensureDir(), 'policy.json') : undefined;
  const readinessProbeCache: ReadinessProbeCache = {};
  const doctor = await inspectReadiness(
    doctorOpts,
    plan.proposedDefault,
    localRuntime,
    previouslyBoundCli,
    syncAutoDesktopImports,
    {
      getSettingsData: () => plan.stagedSettings,
      ...(plan.stagedKeysPath ? { providerKeysReadPath: plan.stagedKeysPath } : {}),
      ...(stagedPolicyReadPath ? { policyReadPath: stagedPolicyReadPath } : {}),
    },
    readinessProbeCache,
  );

  if (plan.effectiveRuntime !== 'api') {
    const cliMeta = SUPPORTED_CLI_META.find((m) => m.id === plan.effectiveRuntime);
    const finalCli = cliMeta ? doctor.runtimes.clis.find((c) => c.id === cliMeta.id) : undefined;
    if (cliMeta) {
      if (!finalCli?.found) {
        warnings.push(
          `Selected ${cliMeta.id} CLI was not found on PATH; install ${cliMeta.name} before starting Leaf`,
        );
      } else if (finalCli.authStatus === 'unknown') {
        if (isCliProbeCrashNote(finalCli.detectionNote) || isCliVersionUnsupportedNote(finalCli.detectionNote)) {
          warnings.push(`${cliMeta.id}: ${finalCli.detectionNote!.trim()}`);
        } else {
          warnings.push(
            `${cliMeta.id} CLI login unconfirmed (offline, timed out or probe unavailable). ${AUTH_RETRY_HINT}`,
          );
        }
      } else if (finalCli.authStatus === 'unauthenticated') {
        warnings.push(
          runtimeChoice === 'auto'
            ? `Detected ${cliMeta.id} CLI without valid local credentials (not logged in); run \`${cliMeta.loginHint}\` then re-run \`leaf setup --runtime auto\``
            : `Detected ${cliMeta.id} CLI without valid local credentials (not logged in); run \`${cliMeta.loginHint}\` before starting Leaf`,
        );
      }
    }
  }

  // Do not persist half-baked settings.json / provider-keys.json without policy.json when readiness fails.
  if (!doctor.ready) {
    const guidance = setupRecoveryGuidance(doctor, {
      runtimeChoice,
      effectiveRuntime: plan.effectiveRuntime,
      provider: plan.effectiveRuntime === 'api' ? plan.providerLabel : null,
      apiKeyEnv: opts.apiKeyEnv ?? plan.apiKeyEnvWritten,
      baseUrl: preflight.normalizedBaseUrl ?? plan.persistedBaseUrl,
      model: nonEmpty(opts.model) ?? plan.nodeModel,
      apiMode: opts.apiMode,
      env,
      platform,
    });
    const reportedDoctor: LeafDoctorReport =
      filesWritten.length === 0
        ? reconcileRolledBackDoctorReport(doctor, {
            settingsPath,
            policyPath,
            providerKeysPath,
            dataDir,
            effectiveHomeDir,
            cwd: opts.cwd,
            env,
            platform,
            readDeviceId: opts.readDeviceId,
            hadStagedKeys: Boolean(plan.stagedKeysPath),
            stagedRootRuntime: plan.rootRuntime,
          })
        : doctor;
    return {
      ok: false,
      failureResult: {
        schemaVersion: 1,
        ok: false,
        configured: false,
        selectedRuntime: plan.effectiveRuntime,
        rootRuntime: null,
        projectRuntime: null,
        provider: plan.effectiveRuntime === 'api' ? plan.providerLabel : null,
        model: null,
        baseUrl: plan.persistedBaseUrl ? redactSecrets(plan.persistedBaseUrl) : null,
        ...(plan.keyFingerprint ? { keyFingerprint: plan.keyFingerprint } : {}),
        ...(plan.apiKeyEnvWritten ? { apiKeyEnv: plan.apiKeyEnvWritten } : {}),
        workspace,
        filesWritten,
        warnings,
        ...(guidance ?? {}),
        doctor: reportedDoctor,
      },
    };
  }

  return {
    ok: true,
    doctor,
    localRuntime,
    syncTimeoutMs,
    readinessProbeCache,
  };
}

export async function commitSetupAndSyncLive(params: {
  preflight: SetupPreflightContext;
  selection: ResolvedSetupRuntime;
  plan: StagedRuntimePlan;
  workspace: string | null;
  policyStore: PolicyStore;
  prevPolicy: ReturnType<PolicyStore['getSnapshot']>['policy'];
  backups: CorruptConfigBackupTracker;
  readiness: Extract<StagedReadinessEvaluation, { ok: true }>;
  filesWritten: string[];
  warnings: string[];
}): Promise<LeafSetupResult> {
  const {
    preflight,
    selection,
    plan,
    workspace,
    prevPolicy,
    backups,
    readiness,
    filesWritten,
    warnings,
  } = params;
  const {
    opts,
    env,
    platform,
    normalizedHomeDir,
    explicitDataDir,
    dataDir,
    settingsPath,
    policyPath,
    providerKeysPath,
    doctorOpts,
    runtimeChoice,
    previousSettings,
    wasOnboardingCompleted,
    previouslyBoundCli,
  } = preflight;
  let { policyStore } = params;

  // Commit phase: readiness succeeded — persist provider-keys.json, policy.json, settings.json, and node-setup-policy.json together.
  assertSafeParentDirForWriteSync(dataDir);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  assertSafeParentDirForWriteSync(dataDir);
  backups.commitOnce();
  if (backups.backedUpPolicy) {
    policyStore = new PolicyStore({ policyFilePath: policyPath, env, warnStream: { write: () => true } });
  }
  if (plan.stagedProviderKeyUpsert) {
    upsertSetupProviderKeyFile(providerKeysPath, plan.stagedProviderKeyUpsert);
    filesWritten.push(providerKeysPath);
  } else if (plan.stagedDefaultProviderSync) {
    if (setSetupDefaultProviderInKeyFile(providerKeysPath, plan.stagedDefaultProviderSync)) {
      filesWritten.push(providerKeysPath);
    }
  }

  // Earlier setup versions saved the worker even when its CLI was missing or logged out.
  const workerModel = prevPolicy.roleModels?.worker?.model?.trim();
  const workerCli = parseCliPrefixFromModel(resolveDelegateModelFromRolePolicy(workerModel, 'auto'))?.cli;
  const detected = readiness.doctor.runtimes.clis.find((cli) => cli.id === workerCli);
  const repairWorker =
    opts.runtime !== undefined && detected && (!detected.found || detected.authStatus === 'unauthenticated');
  if (
    plan.defaultWorkerModel &&
    (repairWorker || isDefaultWorkerModel(workerModel, previousSettings, prevPolicy.defaultModel))
  ) {
    plan.policyPatch.roleModels = { worker: { model: plan.defaultWorkerModel } };
  }

  // Use the same first-run default as Console. Recheck after the readiness probes
  // so a concurrent settings change wins over an automatic recommendation.
  const snapshot = policyStore.getSnapshot({ force: true });
  const maxConcurrent = initialMaxConcurrent(
    { rootRuntime: plan.rootRuntime, providerBaseUrl: plan.persistedBaseUrl },
    previousSettings,
    snapshot.policy.runnerMaxConcurrency,
  );
  if (maxConcurrent !== undefined) plan.policyPatch.runnerMaxConcurrency = maxConcurrent;
  if (
    backups.backedUpPolicy ||
    !fs.existsSync(policyPath) ||
    Object.keys(plan.policyPatch).length > 0 ||
    plan.unsetPaths.length > 0
  ) {
    try {
      policyStore.update(plan.policyPatch, {
        actorId: 'leaf-setup',
        expectedRevision: snapshot.revision,
        ...(plan.unsetPaths.length > 0 ? { unsetPaths: plan.unsetPaths } : {}),
      });
      filesWritten.push(policyPath);
    } catch (err: unknown) {
      warnings.push(`Skipped policy.json update: ${redactSecrets(errorMessage(err))}`);
    }
  }

  const hasBoundWorkspace = Boolean(workspace ?? nonEmpty(previousSettings.workspaceDir));
  const markOnboardingDone = hasBoundWorkspace || wasOnboardingCompleted;
  const finalSettingsPatch: Record<string, unknown> = {
    ...plan.initialSettingsPatch,
    ...(markOnboardingDone ? { onboardingCompleted: true } : {}),
    ...(maxConcurrent !== undefined && filesWritten.includes(policyPath) ? { maxConcurrent } : {}),
  };
  writeSettingsPatchAtomic(settingsPath, finalSettingsPatch);
  filesWritten.push(settingsPath);

  // Keep `node-setup-policy.json` in sync for runtimes supported by `@leaf/node` so `leaf node doctor`
  // and `leaf node setup` reflect top-level `leaf setup` selections instead of reporting NO_RUNTIME_SELECTED.
  const syncedNodeRuntime = resolveNodeRuntimeFromLeafSetup({
    effectiveRuntime: plan.effectiveRuntime,
    model: plan.nodeModel ?? null,
    detectedLocalModelProvider: selection.detectedLocalModelProvider,
    detectedLocalModel: selection.detectedLocalModel,
    baseUrl: plan.persistedBaseUrl,
  });
  if (syncedNodeRuntime) {
    try {
      const synced = syncNodeSetupPolicyFromLeafSetup({
        dataDir,
        explicitDataDir,
        runtimeId: syncedNodeRuntime.runtimeId,
        model: syncedNodeRuntime.model,
        selectionOrigin: runtimeChoice === 'auto' ? 'confirmed_plan' : 'explicit_user',
        env,
        platform,
        ...(normalizedHomeDir !== undefined ? { homeDir: normalizedHomeDir } : {}),
        now: opts.now ?? Date.now,
      });
      if (synced.changed) {
        filesWritten.push(synced.configPath);
      }
    } catch (err: unknown) {
      warnings.push(`Skipped node-setup-policy.json update: ${redactSecrets(errorMessage(err))}`);
    }
  }

  // Re-evaluate readiness against the committed data directory and written config files
  // so `leaf setup` reports the actual post-write state (never stale "not created yet" lines).
  const doctor = await inspectReadiness(
    doctorOpts,
    undefined,
    readiness.localRuntime,
    previouslyBoundCli,
    undefined,
    undefined,
    readiness.readinessProbeCache,
  );
  if (!markOnboardingDone) {
    warnings.push(
      'No workspace directory configured yet. Open the Web Console on `leaf up` to pick your project directory, or pass `--workspace <dir>` for fully non-interactive setup.',
    );
  }

  let liveSync: LeafSetupResult['liveSync'];
  const gateway = validateHttpUrlFlag(doctor.gateway.url, '--gateway-url');
  const localGateway =
    gateway.ok && gateway.isLoopback && (doctor.gateway.running || doctor.gateway.authRequired);
  if (readiness.localRuntime.kernelReachable || readiness.localRuntime.pidAlive || localGateway) {
    // Only mutate the Kernel associated with this data directory. A health URL is never a write target.
    const policySaved =
      filesWritten.includes(policyPath) ||
      (Object.keys(plan.policyPatch).length === 0 && plan.unsetPaths.length === 0);
    const applied =
      readiness.localRuntime.kernelReachable &&
      doctor.ready &&
      policySaved &&
      (await syncRunningRoots({
        socketPath: readiness.localRuntime.socketPath,
        timeoutMs: readiness.syncTimeoutMs,
        callerActorId: env.LEAF_ACTOR_ID?.trim() || undefined,
        authToken: env.LEAF_KERNEL_AUTH_TOKEN?.trim() || readKernelIpcAuthTokenFile(dataDir, { platform }) || null,
        settings: readJsonObjectSafe(settingsPath).data,
        rootRuntime: plan.rootRuntime,
        model: plan.persistedModel,
        workspace,
      }));
    // Actor read-back cannot confirm that a running provider loaded new API credentials.
    liveSync = applied && plan.rootRuntime !== 'api' ? 'applied' : 'restart-required';
    if (liveSync === 'restart-required') {
      warnings.push(
        'Settings saved to disk. Check any root runtime override and restart `leaf up` or Leaf Desktop for all changes to take effect.',
      );
    }
  }

  return {
    schemaVersion: 1,
    ...(liveSync ? { liveSync } : {}),
    ok: true,
    configured: true,
    selectedRuntime: plan.effectiveRuntime,
    rootRuntime: plan.rootRuntime,
    projectRuntime: plan.projectRuntime,
    provider: plan.providerLabel,
    model: plan.persistedModel,
    baseUrl: plan.persistedBaseUrl ? redactSecrets(plan.persistedBaseUrl) : null,
    ...(plan.keyFingerprint ? { keyFingerprint: plan.keyFingerprint } : {}),
    ...(plan.apiKeyEnvWritten ? { apiKeyEnv: plan.apiKeyEnvWritten } : {}),
    workspace,
    filesWritten,
    warnings,
    doctor,
  };
}
