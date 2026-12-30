import path from 'node:path';
import {
  NODE_SETUP_POLICY_FILENAME,
  createEmptySetupPolicyState,
  loadNodeSetupPolicy,
  resolveNodeSetupPolicyPath,
  saveNodeSetupPolicy,
  shortIdToCliCatalogId,
  type ConfiguredRuntimeBinding,
  type NodeSetupPolicyState,
  type SetupStorePathOptions,
} from '../../../node/src/index.ts';
import {
  PolicyStore,
  PrivateFileError,
  canonicalCliToRuntimeMode,
  isCanonicalCliFamily,
  isDefaultWorkerModel,
  readRegularFileStrictSync,
  writeAtomicPrivateFileSync,
} from '../../../platform/src/index.ts';
import { nonEmptyString as nonEmpty } from '../cli-output.ts';
import type { SyncableNodeRuntimeId } from './cli-discovery.ts';
import {
  MAX_SETTINGS_BYTES,
  detectCloudModeSafe,
  isPlainRecord,
  normalizeNodeModel,
} from './doctor-compat.ts';

export interface SyncNodeSetupPolicyInput {
  readonly dataDir: string;
  readonly explicitDataDir: boolean;
  readonly runtimeId: SyncableNodeRuntimeId;
  readonly model: string | null;
  readonly selectionOrigin: 'explicit_user' | 'confirmed_plan';
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly homeDir?: string;
  readonly now: () => number;
}

/**
 * Syncs `node-setup-policy.json` alongside `settings.json` / `policy.json` when top-level `leaf setup`
 * selects a local CLI, Ollama or LM Studio.
 */
export function syncNodeSetupPolicyFromLeafSetup(
  input: SyncNodeSetupPolicyInput,
): { readonly configPath: string; readonly changed: boolean } {
  const storeOpts: SetupStorePathOptions = input.explicitDataDir
    ? {
        policyPath: path.join(input.dataDir, NODE_SETUP_POLICY_FILENAME),
        env: input.env,
        platform: input.platform,
        ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
      }
    : {
        env: input.env,
        platform: input.platform,
        ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
      };

  const ts = input.now();
  const normalizedModel = normalizeNodeModel(input.model);
  const existing = loadNodeSetupPolicy(storeOpts);
  const current = existing ?? createEmptySetupPolicyState(ts);
  const existingBinding = current.configuredRuntimes.find((r) => r.runtimeId === input.runtimeId);

  const unchanged =
    existing !== null &&
    existing.defaultRuntimeId === input.runtimeId &&
    existing.defaultModel === normalizedModel &&
    existingBinding !== undefined;
  if (unchanged) {
    return { configPath: resolveNodeSetupPolicyPath(storeOpts), changed: false };
  }

  const nextBinding: ConfiguredRuntimeBinding = {
    runtimeId: input.runtimeId,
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
    if (b.runtimeId === input.runtimeId) {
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
    defaultRuntimeId: input.runtimeId,
    defaultModel: normalizedModel,
    selectionOrigin: input.selectionOrigin,
    lastAppliedPlanId: existing?.lastAppliedPlanId ?? null,
    configuredRuntimes,
    enrichment: {
      mcpAutoEnabled: false,
      primaryBrowserAutoEnabled: false,
      desktopControlAutoEnabled: false,
    },
    cloud: {
      mode: detectCloudModeSafe({
        dataDir: input.dataDir,
        env: input.env,
        platform: input.platform,
        homeDir: input.homeDir,
      }),
    },
  };

  const saved = saveNodeSetupPolicy(nextPolicy, {
    ...storeOpts,
    expectedBasePolicyRev: current.policyRev,
  });
  return { configPath: saved.configPath, changed: true };
}

export function formatCliPolicyModel(runtimeMode: string, model?: string | null): string {
  const m = nonEmpty(model);
  if (!m) return `${runtimeMode}/default`;
  return m.toLowerCase().startsWith(`${runtimeMode}/`) ? m : `${runtimeMode}/${m}`;
}

/**
 * Syncs top-level `settings.json` and `policy.json` in `targetDir` when `leaf node setup --apply`
 * selects a local CLI so `leaf doctor` and `leaf up` stay unified.
 */
export function syncLeafSettingsFromNodePolicy(opts: {
  readonly targetDir: string;
  readonly policy: NodeSetupPolicyState;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
}): void {
  const runtimeId = opts.policy.defaultRuntimeId?.trim().toLowerCase();
  if (!isCanonicalCliFamily(runtimeId)) return;

  const runtimeMode = canonicalCliToRuntimeMode(runtimeId);
  const desktopImportId = shortIdToCliCatalogId(runtimeId);
  const settingsPath = path.join(opts.targetDir, 'settings.json');
  const policyPath = path.join(opts.targetDir, 'policy.json');
  const rawModel = nonEmpty(opts.policy.defaultModel);

  let prevSettings: Record<string, unknown> = {};
  try {
    const raw = readRegularFileStrictSync(settingsPath, {
      maxBytes: MAX_SETTINGS_BYTES,
      forbidHardlinks: false,
      platform: opts.platform,
    });
    const parsed = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return;
    prevSettings = parsed;
  } catch (err: unknown) {
    if (err instanceof PrivateFileError && err.code === 'ENOENT') {
      prevSettings = {};
    } else {
      // Do not overwrite corrupt or symlinked settings.json
      return;
    }
  }

  const prevDesktopImports = isPlainRecord(prevSettings['desktop.imports'])
    ? prevSettings['desktop.imports']
    : {};
  const toStringList = (val: unknown): string[] =>
    Array.isArray(val) ? val.filter((item): item is string => typeof item === 'string') : [];

  const nextSettings: Record<string, unknown> = {
    ...prevSettings,
    onboardingCompleted: true,
    rootRuntime: runtimeMode,
    projectRuntime: runtimeMode,
    providerKind: 'local_cli',
    activeProviderKind: 'local_cli',
    'desktop.imports': {
      ...prevDesktopImports,
      codingCliIds: [...new Set([...toStringList(prevDesktopImports.codingCliIds), desktopImportId])],
      primaryCodingCliId: desktopImportId,
      mcpServerIds: toStringList(prevDesktopImports.mcpServerIds),
      modelRuntimeIds: toStringList(prevDesktopImports.modelRuntimeIds),
      gitRepoIds: toStringList(prevDesktopImports.gitRepoIds),
      browserProfileIds: toStringList(prevDesktopImports.browserProfileIds),
    },
  };
  delete nextSettings.providerBaseUrl;
  delete nextSettings.defaultModel;
  if (rawModel) {
    nextSettings['model.root'] = rawModel;
  } else {
    delete nextSettings['model.root'];
  }

  writeAtomicPrivateFileSync(settingsPath, `${JSON.stringify(nextSettings, null, 2)}\n`, {
    mode: 0o600,
    dirMode: 0o700,
    ensureDir: true,
    verifyParentStrict: true,
    platform: opts.platform,
  });

  const policyStore = new PolicyStore({
    policyFilePath: policyPath,
    env: opts.env,
    warnStream: { write: () => true },
  });
  const prevPolicy = policyStore.getSnapshot({ force: true }).policy;
  const defaultWorkerModel =
    rawModel && rawModel.toLowerCase() !== 'default'
      ? `${runtimeId}/${rawModel}`
      : runtimeId;
  policyStore.update(
    {
      defaultModel: formatCliPolicyModel(runtimeMode, rawModel ?? null),
      ...(isDefaultWorkerModel(prevPolicy.roleModels?.worker?.model, prevSettings, prevPolicy.defaultModel)
        ? { roleModels: { worker: { model: defaultWorkerModel } } }
        : {}),
    },
    { actorId: 'leaf-node-setup' },
  );
}
