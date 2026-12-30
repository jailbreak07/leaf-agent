import fs from 'node:fs';
import {
  commitStagedProviderKeyInFile,
  mergeUiPrefs,
  setDefaultProviderInKeyFile,
} from '../../../../platform/src/index.ts';
import { readEffectiveSettings, reconcileSettingsOverlay, type RouteContext } from '../context.ts';
import { hasProviderKeyConfiguredInEnv } from '../onboarding/provider-credentials.ts';
import { syncDefaultWorkerModel, syncNodeSetupPolicyBestEffort } from '../onboarding/settings-sync.ts';
import { invalidateResponseCacheDomain } from '../response-cache.ts';
import { RUNTIME_SETTING_KEYS, readSettingStr } from './keys.ts';
import { mergeConcurrencyLimits, notifyBudgetChange } from './limits.ts';
import { buildWireSettingsPayload, getSettingsChangedAt } from './payload.ts';
import { publishSettingsChanges } from './preferences.ts';
import type { PreparedSettingsWrite } from './prepare-runtime.ts';
import { patchTouchesRootModelPolicy, syncSettingsPolicy } from './workspace-policy.ts';

interface WorkspaceSnapshot {
  nextWorkspace: string;
  priorRoots: readonly string[];
  previousActorDir: unknown;
}

type CommitResult =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; status: number; code: string; message: string }
  | { ok: false; rethrow: unknown };

// Called under the settings write queue. Keep persistence, policy and credential
// activation synchronous until the response snapshot is ready to be built.
export async function commitSettingsWrite(
  ctx: RouteContext,
  isOwner: boolean,
  write: PreparedSettingsWrite,
  { nextWorkspace, priorRoots, previousActorDir }: WorkspaceSnapshot,
): Promise<CommitResult> {
  const { patch, replace, plan, providerKeyStagingId, customProfileId, mappedSlot, activateRootProvider } = write;
  let prevDiskSettings: Record<string, unknown> | undefined;
  const persistToStore = () => {
    if (ctx.settingsStore) {
      if (replace) {
        try {
          prevDiskSettings = ctx.settingsStore.readAllStrict({ bypassCache: true });
        } catch {
          prevDiskSettings = undefined;
        }
      } else {
        prevDiskSettings = ctx.settingsStore.readAllStrict({ bypassCache: true });
      }
    }
    if (ctx.settingsStore) {
      reconcileSettingsOverlay(ctx);
    }
    const previous = ctx.settingsStore
      ? { ...prevDiskSettings, ...Object.fromEntries(ctx.settingsOverlay) }
      : Object.fromEntries(ctx.settingsOverlay);
    mergeUiPrefs(patch, previous, replace);
    mergeConcurrencyLimits(ctx, patch, previous, replace, plan);
    if (ctx.settingsStore) {
      ctx.settingsStore.setPatch(patch, replace);
    }
  };
  try {
    if (ctx.settingsStore) {
      ctx.settingsStore.withWriteLock(persistToStore);
    } else {
      persistToStore();
    }
  } catch (err) {
    return { ok: false, rethrow: err };
  }
  const prevOverlay = new Map(ctx.settingsOverlay);
  const prevChangedAt = new Map(getSettingsChangedAt(ctx.store));

  let rollbackPolicy: (() => void) | undefined;
  const rollbackSettings = () => {
    try {
      rollbackPolicy?.();
    } catch {
      // A concurrent policy edit takes precedence over best-effort compensation.
    }
    ctx.settingsOverlay.clear();
    for (const [k, v] of prevOverlay.entries()) ctx.settingsOverlay.set(k, v);
    changedAt.clear();
    for (const [k, v] of prevChangedAt.entries()) changedAt.set(k, v);
    if (ctx.settingsStore && prevDiskSettings !== undefined) {
      try {
        ctx.settingsStore.setPatch(prevDiskSettings, true);
      } catch {
        // Best-effort rollback
      }
    }
    invalidateResponseCacheDomain(ctx.store, 'bootstrap');
  };

  if (replace) ctx.settingsOverlay.clear();
  const now = Date.now();
  const changedAt = getSettingsChangedAt(ctx.store);
  if (replace) changedAt.clear();
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) {
      ctx.settingsOverlay.delete(k);
      changedAt.delete(k);
    } else {
      ctx.settingsOverlay.set(k, v);
      changedAt.set(k, now);
    }
  }

  const prevPolicyDefault = ctx.config.policyStore?.getSnapshot({ force: true }).policy.defaultModel;
  if (nextWorkspace || Object.hasOwn(patch, 'maxConcurrent') || patchTouchesRootModelPolicy(patch) || Object.hasOwn(patch, 'model.tool')) {
    const previous = prevDiskSettings?.workspaceDir ?? prevOverlay.get('workspaceDir') ?? previousActorDir;
    try {
      rollbackPolicy = syncSettingsPolicy(
        ctx,
        patch,
        nextWorkspace ? { previous, next: nextWorkspace, priorRoots } : undefined,
        readEffectiveSettings(ctx),
      );
    } catch (err) {
      rollbackSettings();
      return { ok: false, status: 500, code: 'POLICY_SYNC_FAILED', message: err instanceof Error ? err.message : String(err) };
    }
  }

  // Atomically commit staged provider slot OR activate existing slot AFTER settings + actor sync succeed
  if (providerKeyStagingId && ctx.config.providerKeysPath) {
    try {
      const committed = commitStagedProviderKeyInFile(
        ctx.config.providerKeysPath,
        providerKeyStagingId,
        mappedSlot ?? undefined,
      );
      if (!committed.committed) {
        rollbackSettings();
        return {
          ok: false,
          status: 409,
          code: 'PROVIDER_ACTIVATION_FAILED',
          message: '无法激活待生效的模型凭证槽位，已回滚设置变更',
        };
      }
    } catch (err: unknown) {
      rollbackSettings();
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, status: 500, code: 'PROVIDER_ACTIVATION_FAILED', message: `激活模型凭证失败：${msg}` };
    }
  } else if (mappedSlot && ctx.config.providerKeysPath) {
    let keyFileExists = false;
    try {
      keyFileExists = fs.existsSync(ctx.config.providerKeysPath);
    } catch {
      keyFileExists = false;
    }
    let activated = false;
    if (keyFileExists) {
      try {
        activated = setDefaultProviderInKeyFile(
          ctx.config.providerKeysPath,
          mappedSlot,
          mappedSlot === 'custom' && customProfileId ? { profileId: customProfileId } : {},
        );
      } catch (err: unknown) {
        rollbackSettings();
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, status: 500, code: 'PROVIDER_ACTIVATION_FAILED', message: `切换默认模型提供商失败：${msg}` };
      }
    }
    const isSwitchingToApi = activateRootProvider || patch.rootRuntime === 'api' || patch.projectRuntime === 'api';
    if (!activated && isSwitchingToApi && !hasProviderKeyConfiguredInEnv(mappedSlot, ctx.env)) {
      rollbackSettings();
      return {
        ok: false,
        status: 400,
        code: 'PROVIDER_NOT_CONFIGURED',
        message: `目标模型提供商 "${mappedSlot}" 尚未配置有效凭证，无法切换运行槽位`,
      };
    }
  }

  // Settings now drive delegation directly. Retire the old setup mirror only
  // after actor sync and credential activation have both succeeded.
  if (replace || Object.keys(patch).some((key) =>
    RUNTIME_SETTING_KEYS.has(key) || ['model.root', 'model.project', 'worker', 'defaultModel', 'activeProviderKind', 'providerKind', 'providerBaseUrl'].includes(key)
  )) {
    syncDefaultWorkerModel(ctx, { ...prevDiskSettings, ...Object.fromEntries(prevOverlay) }, undefined, prevPolicyDefault);
    const effectiveAfter = readEffectiveSettings(ctx);
    const effectiveRootRuntime = readSettingStr(effectiveAfter, 'rootRuntime', 'runtime.root', 'runtimeMode');
    if (effectiveRootRuntime) {
      syncNodeSetupPolicyBestEffort(ctx, {
        runtime: effectiveRootRuntime,
        model: readSettingStr(effectiveAfter, 'model.root', 'defaultModel') ?? null,
        baseUrl: readSettingStr(effectiveAfter, 'providerBaseUrl') ?? null,
      });
    }
  }

  // Settings are read from storage. Posting to the root inbox starts a paid turn.
  invalidateResponseCacheDomain(ctx.store, 'bootstrap');
  if (Object.prototype.hasOwnProperty.call(patch, 'workspaceDir')) {
    invalidateResponseCacheDomain(ctx.store, 'issues');
  }
  publishSettingsChanges(ctx, patch, replace);
  notifyBudgetChange(ctx, patch, replace);
  return { ok: true, payload: { ok: true, ...(await buildWireSettingsPayload(ctx, isOwner)) } };
}
