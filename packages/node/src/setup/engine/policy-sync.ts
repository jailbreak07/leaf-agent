import type { LocalModelId } from '@leaf/platform/provider-descriptors';
import {
  inferLoopbackLocalModelRuntime,
  isCanonicalCliFamily,
  parseCanonicalCliDriverName,
  type CanonicalCliFamily,
} from '../../../../platform/src/index.ts';
import { validateRuntimeModelArg } from '../drivers.ts';
import {
  createEmptySetupPolicyState,
  loadNodeSetupPolicy,
  resolveNodeSetupPolicyPath,
  saveNodeSetupPolicy,
  type SetupStorePathOptions,
} from '../store.ts';
import type {
  ConfiguredRuntimeBinding,
  NodeSetupPolicyState,
} from '../types.ts';
import { detectCloudMode } from './discovery.ts';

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
