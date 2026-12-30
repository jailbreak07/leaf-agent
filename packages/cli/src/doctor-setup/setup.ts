import {
  PolicyStore,
  nonEmpty,
  type LeafSetupResult,
  type RunLeafSetupOptions,
} from './shared.ts';
import {
  assertSafeParentDirForWriteSync,
  detectImplicitSetupProjectWorkspaceDir,
} from './providers.ts';
import {
  createCorruptConfigBackupTracker,
  createStagingArea,
  validateAndPreflightSetup,
} from './setup/preflight.ts';
import {
  buildNoRuntimeSetupResult,
  resolveSetupRuntime,
} from './setup/runtime-discovery.ts';
import { planAndStageRuntimeSetup } from './setup/runtime-staging.ts';
import {
  commitSetupAndSyncLive,
  evaluateStagedReadiness,
} from './setup/commit-and-sync.ts';

export async function runLeafSetup(opts: RunLeafSetupOptions = {}): Promise<LeafSetupResult> {
  const preflight = await validateAndPreflightSetup(opts);
  const filesWritten: string[] = [];
  const warnings: string[] = [];

  const selection = await resolveSetupRuntime(preflight, warnings);
  if (!selection.effectiveRuntime) {
    return buildNoRuntimeSetupResult(preflight, filesWritten, warnings);
  }

  let workspace = preflight.workspace;
  if (workspace === null && !nonEmpty(preflight.previousSettings.workspaceDir)) {
    workspace = detectImplicitSetupProjectWorkspaceDir({
      env: preflight.env,
      platform: preflight.platform,
      effectiveHomeDir: preflight.effectiveHomeDir,
      dataDir: preflight.dataDir,
      settingsPath: preflight.settingsPath,
      policyPath: preflight.policyPath,
      providerKeysPath: preflight.providerKeysPath,
    });
  }

  assertSafeParentDirForWriteSync(preflight.dataDir);
  const backups = createCorruptConfigBackupTracker({
    corruptConfigs: preflight.corruptConfigs,
    policyPath: preflight.policyPath,
    platform: preflight.platform,
    now: opts.now,
    warnings,
  });
  const policyStore = new PolicyStore({
    policyFilePath: preflight.policyPath,
    env: preflight.env,
    warnStream: { write: () => true },
  });
  const prevPolicy = policyStore.getSnapshot().policy;
  const staging = createStagingArea(preflight.platform);

  try {
    const plan = planAndStageRuntimeSetup(
      preflight,
      selection,
      selection.effectiveRuntime,
      workspace,
      prevPolicy,
      staging,
      warnings,
    );
    const readiness = await evaluateStagedReadiness({
      preflight,
      selection,
      plan,
      workspace,
      staging,
      filesWritten,
      warnings,
    });
    if (!readiness.ok) {
      return readiness.failureResult;
    }

    return await commitSetupAndSyncLive({
      preflight,
      selection,
      plan,
      workspace,
      policyStore,
      prevPolicy,
      backups,
      readiness,
      filesWritten,
      warnings,
    });
  } finally {
    staging.cleanup();
  }
}
