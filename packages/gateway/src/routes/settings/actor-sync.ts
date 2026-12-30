import { cliDispatchBlockReason } from '../../../../node/src/index.ts';
import {
  hasDesktopRuntimeSettings,
  inferHarnessCli,
  parseCanonicalCliDriverName,
  parseCliPrefixFromModel,
} from '../../../../platform/src/index.ts';
import { queryActiveRootActorRows, type WireActor } from '../../../../store/src/index.ts';
import { inferRootRuntimeFromModel } from '../../managed-runtime.ts';
import { readEffectiveSettings, type RouteContext } from '../context.ts';
import { invalidateResponseCacheDomain } from '../response-cache.ts';
import { RELEASE_CANARY_ACTOR_ID } from '../sync-vnext-mappers.ts';
import { SCOPED_SETTING_SEP, decodeScopedSettingKey, readSettingStr } from './keys.ts';
import {
  VALID_RUNTIME_MODES,
  applyRuntimeModeToActorModel,
  isExplicitEmptyModelClear,
  isExplicitEmptyWorkerModelClear,
  runtimeFamily,
} from './models.ts';
import { ensureAndCanonicalizeWorkspaceDir, makeSettingsError } from './workspace-policy.ts';

export function queryActiveRootActors(store: RouteContext['store']): WireActor[] {
  const cols = typeof store.resolveActorSelectCols === 'function' ? store.resolveActorSelectCols() : '*';
  const rows = queryActiveRootActorRows<WireActor>(store.db, cols);
  if (rows) return rows;
  try {
    return store.listAgents?.({ kind: 'root', excludeStatuses: ['closed', 'exited', 'killed'], limit: 500 })?.agents ?? [];
  } catch {
    return [];
  }
}

function readExplicitActorRuntimeOverride(mergedSettings: Record<string, unknown>, actorId: string): string | undefined {
  const scoped = mergedSettings[`runtimeMode${SCOPED_SETTING_SEP}${actorId}`];
  if (typeof scoped === 'string' && VALID_RUNTIME_MODES.has(scoped.trim().toLowerCase())) {
    return scoped.trim().toLowerCase();
  }
  // `runtime.root` and `runtime.project` are role-level aliases for rootRuntime/projectRuntime,
  // never per-actor overrides even when an actor's id happens to be `'root'` or `'project'`.
  if (actorId !== 'root' && actorId !== 'project') {
    const dotted = mergedSettings[`runtime.${actorId}`];
    if (typeof dotted === 'string' && VALID_RUNTIME_MODES.has(dotted.trim().toLowerCase())) {
      return dotted.trim().toLowerCase();
    }
  }
  const actorRuntimes = mergedSettings.actorRuntimes;
  if (actorRuntimes && typeof actorRuntimes === 'object' && !Array.isArray(actorRuntimes)) {
    const nested = (actorRuntimes as Record<string, unknown>)[actorId];
    if (typeof nested === 'string' && VALID_RUNTIME_MODES.has(nested.trim().toLowerCase())) {
      return nested.trim().toLowerCase();
    }
  }
  return undefined;
}

function hasExplicitActorRuntimeOverride(mergedSettings: Record<string, unknown>, actorId: string): boolean {
  return readExplicitActorRuntimeOverride(mergedSettings, actorId) !== undefined;
}

export async function syncActorsForRuntimeSettings(
  ctx: RouteContext,
  patch: Record<string, unknown>,
  staged?: { patch: Record<string, unknown>; replace: boolean },
): Promise<{ rollback: () => Promise<void>; updatedActorIds: string[] }> {
  const noop = { rollback: async () => undefined, updatedActorIds: [] as string[] };
  const canPatch = typeof ctx.bridge?.patchActor === 'function';
  const canUpsert = typeof ctx.bridge?.upsertActor === 'function';

  let unscopedRootRuntime: string | null = null;
  let unscopedProjectRuntime: string | null = null;
  let unscopedFallbackRuntime: string | null = null;
  const scopedActorRuntimes = new Map<string, string>();

  for (const [storageKey, rawVal] of Object.entries(patch)) {
    if (typeof rawVal !== 'string') continue;
    const mode = rawVal.trim().toLowerCase();
    if (!VALID_RUNTIME_MODES.has(mode)) continue;
    const decoded = decodeScopedSettingKey(storageKey);
    if (decoded.scope) {
      if (decoded.key === 'runtimeMode' || decoded.key === 'runtime') scopedActorRuntimes.set(decoded.scope, mode);
    } else if (decoded.key === 'rootRuntime' || decoded.key === 'runtime.root') {
      unscopedRootRuntime = mode;
    } else if (decoded.key === 'projectRuntime' || decoded.key === 'runtime.project') {
      unscopedProjectRuntime = mode;
    } else if (decoded.key === 'runtimeMode') {
      unscopedFallbackRuntime = mode;
    } else if (decoded.key.startsWith('runtime.')) {
      const actorId = decoded.key.slice('runtime.'.length).trim();
      if (actorId && actorId !== 'root' && actorId !== 'project') scopedActorRuntimes.set(actorId, mode);
    }
  }
  if (patch.actorRuntimes && typeof patch.actorRuntimes === 'object' && !Array.isArray(patch.actorRuntimes)) {
    for (const [id, value] of Object.entries(patch.actorRuntimes)) {
      const mode = typeof value === 'string' ? value.trim().toLowerCase() : '';
      if (VALID_RUNTIME_MODES.has(mode)) scopedActorRuntimes.set(id, mode);
    }
  }
  const patchedRootModel = readSettingStr(patch, Object.hasOwn(patch, 'model.root') ? 'model.root' : 'defaultModel');
  const shouldClearRootModel = !patchedRootModel && isExplicitEmptyModelClear(patch);
  const patchedWorkerModel = readSettingStr(patch, 'worker', 'model.worker', 'model.project') ?? null;
  const explicitWorkerModelEmpty = !patchedWorkerModel && isExplicitEmptyWorkerModelClear(patch, false);
  const hasWorkspaceChange =
    Object.prototype.hasOwnProperty.call(patch, 'workspaceDir') &&
    patch.workspaceDir !== undefined &&
    patch.workspaceDir !== null &&
    !(typeof patch.workspaceDir === 'string' && patch.workspaceDir.trim() === '');
  const patchedRootWorkDir = hasWorkspaceChange
    ? await ensureAndCanonicalizeWorkspaceDir(patch.workspaceDir, ctx.env, ctx.config)
    : null;
  if (
    !unscopedRootRuntime &&
    !unscopedProjectRuntime &&
    !unscopedFallbackRuntime &&
    scopedActorRuntimes.size === 0 &&
    !patchedRootModel &&
    !shouldClearRootModel &&
    !patchedWorkerModel &&
    !explicitWorkerModelEmpty &&
    !patchedRootWorkDir
  ) {
    return noop;
  }

  const mergedSettings: Record<string, unknown> = staged?.replace ? {} : readEffectiveSettings(ctx);
  for (const [key, value] of Object.entries(staged?.patch ?? patch)) {
    if (value === undefined) delete mergedSettings[key];
    else mergedSettings[key] = value;
  }
  const provider = readSettingStr(mergedSettings, 'activeProviderKind', 'providerKind');
  const hasExplicitRuntimeScopeSetting = (scopeKind: 'root' | 'worker'): boolean => {
    const keys = scopeKind === 'root' ? ['rootRuntime', 'runtime.root'] : ['projectRuntime', 'runtime.project'];
    return keys.some((k) => typeof mergedSettings[k] === 'string' && VALID_RUNTIME_MODES.has((mergedSettings[k] as string).trim().toLowerCase()));
  };
  const effectiveRootRuntime = unscopedRootRuntime ?? (!hasExplicitRuntimeScopeSetting('root') ? unscopedFallbackRuntime : null);
  const effectiveProjectRuntime = unscopedProjectRuntime ?? (!hasExplicitRuntimeScopeSetting('worker') ? unscopedFallbackRuntime : null);
  const shouldClearWorkerModel =
    !patchedWorkerModel && isExplicitEmptyWorkerModelClear(patch, Boolean(effectiveProjectRuntime));
  const inferredMergedRootRuntime = inferRootRuntimeFromModel(
    readSettingStr(mergedSettings, 'model.root', 'defaultModel') ?? ctx.config?.defaultModel,
  );
  const mergedRootRuntime =
    effectiveRootRuntime ??
    (typeof mergedSettings.rootRuntime === 'string' && VALID_RUNTIME_MODES.has(mergedSettings.rootRuntime.trim().toLowerCase())
      ? mergedSettings.rootRuntime.trim().toLowerCase()
      : typeof mergedSettings['runtime.root'] === 'string' && VALID_RUNTIME_MODES.has(mergedSettings['runtime.root'].trim().toLowerCase())
        ? mergedSettings['runtime.root'].trim().toLowerCase()
        : inferredMergedRootRuntime ?? 'api');

  const inferredMergedProjectRuntime =
    inferRootRuntimeFromModel(readSettingStr(mergedSettings, 'worker', 'model.worker', 'model.project')) ??
    inferredMergedRootRuntime;
  const mergedProjectRuntime =
    effectiveProjectRuntime ??
    (typeof mergedSettings.projectRuntime === 'string' && VALID_RUNTIME_MODES.has(mergedSettings.projectRuntime.trim().toLowerCase())
      ? mergedSettings.projectRuntime.trim().toLowerCase()
      : typeof mergedSettings['runtime.project'] === 'string' && VALID_RUNTIME_MODES.has(mergedSettings['runtime.project'].trim().toLowerCase())
        ? mergedSettings['runtime.project'].trim().toLowerCase()
        : inferredMergedProjectRuntime ?? 'api');

  // Check only selected targets. Removing an existing grant must still be
  // possible, including revoking all CLI access with an explicit empty list.
  const validateTarget = (mode: string, model?: string | null) => {
    const family = mode === 'harness' ? inferHarnessCli(model) ?? 'agy' : parseCanonicalCliDriverName(mode);
    const prefix = parseCliPrefixFromModel(model);
    const blocked = cliDispatchBlockReason(mergedSettings, family) ??
      cliDispatchBlockReason(mergedSettings, prefix?.cli ?? null);
    if (blocked) throw makeSettingsError(400, 'CLI_NOT_AUTHORIZED', blocked);
    if (family && prefix && family !== prefix.cli) {
      throw makeSettingsError(400, 'MODEL_RUNTIME_MISMATCH', '模型与选定的本机编码工具不匹配，请重新选择。');
    }
  };
  const syncRoot = effectiveRootRuntime || patchedRootModel || shouldClearRootModel;
  if (syncRoot) validateTarget(mergedRootRuntime, patchedRootModel);
  if (effectiveProjectRuntime || patchedWorkerModel || shouldClearWorkerModel) {
    validateTarget(mergedProjectRuntime, patchedWorkerModel);
  }
  for (const mode of scopedActorRuntimes.values()) validateTarget(mode);
  if (!canPatch && !canUpsert) return noop;

  const updates = new Map<string, { actor: WireActor; nextModel?: string | null; nextWorkDir?: string }>();
  const queueActor = (actor: WireActor | null | undefined, mode: string, respectOverride: boolean) => {
    if (!actor || actor.id === RELEASE_CANARY_ACTOR_ID) return;
    if (respectOverride && hasExplicitActorRuntimeOverride(mergedSettings, actor.id)) return;
    const nextModel = applyRuntimeModeToActorModel(actor.model, mode, provider);
    if (nextModel && nextModel !== actor.model) {
      const prev = updates.get(actor.id);
      updates.set(actor.id, { ...(prev ?? { actor }), nextModel });
    }
  };

  const desktop = hasDesktopRuntimeSettings(mergedSettings);
  const checkOverrides = desktop && scopedActorRuntimes.size > 0 && hasExplicitRuntimeScopeSetting('root');
  const activeRoots = syncRoot || checkOverrides || patchedRootWorkDir ? queryActiveRootActors(ctx.store) : [];
  if (syncRoot || checkOverrides) {
    for (const actor of activeRoots) {
      if (!actor || actor.id === RELEASE_CANARY_ACTOR_ID) continue;
      if (!syncRoot && !scopedActorRuntimes.has(actor.id)) continue;
      const explicitOverride = readExplicitActorRuntimeOverride(mergedSettings, actor.id);
      if (explicitOverride) {
        if (desktop && runtimeFamily(explicitOverride) !== runtimeFamily(mergedRootRuntime)) {
          throw makeSettingsError(400, 'RUNTIME_CONFLICT', '主助手的单独运行设置与所选工具不一致，请先清除覆盖设置。');
        }
        if (!desktop) continue;
        // Do not reapply the scoped mode to the stale actor model below.
        scopedActorRuntimes.delete(actor.id);
      }
      // Keep the settings dropdown empty while binding execution to the
      // selected CLI. An empty actor model would resurrect old policy defaults.
      const priorCli = parseCliPrefixFromModel(actor.model);
      const useDefault = shouldClearRootModel || (!patchedRootModel && !readSettingStr(mergedSettings, 'model.root') &&
        (mergedRootRuntime === 'api' ? priorCli && !priorCli.strippedModel : desktop || !actor.model));
      const nextModel = useDefault
        ? mergedRootRuntime === 'api' ? null : applyRuntimeModeToActorModel('default', mergedRootRuntime)
        : applyRuntimeModeToActorModel(patchedRootModel ?? actor.model, mergedRootRuntime, provider);
      if ((useDefault || nextModel) && nextModel !== actor.model) updates.set(actor.id, { actor, nextModel });
    }
  }
  if (patchedRootWorkDir) {
    for (const actor of activeRoots) {
      if (!actor || actor.id === RELEASE_CANARY_ACTOR_ID) continue;
      if (actor.work_dir !== patchedRootWorkDir) {
        const prev = updates.get(actor.id);
        updates.set(actor.id, { ...(prev ?? { actor }), nextWorkDir: patchedRootWorkDir });
      }
    }
  }
  for (const [actorId, mode] of scopedActorRuntimes) {
    try { queueActor(ctx.store.getAgent?.(actorId), mode, false); } catch { /* Ignore missing/mock store lookup errors. */ }
  }
  if (updates.size === 0) return noop;

  const entries = Array.from(updates.values());
  const canReadBack = typeof ctx.store.getAgent === 'function';
  const writeActorFields = async (
    actor: WireActor,
    fields: { model?: string | null; workDir?: string | null },
  ): Promise<unknown> => {
    if (canPatch) {
      return await ctx.bridge.patchActor!(actor.id, fields);
    }
    return await ctx.bridge.upsertActor({
      id: actor.id,
      kind: actor.kind as 'root' | 'worker',
      name: actor.name,
      parentId: actor.parent_id,
      projectId: actor.project_id,
      status: actor.status,
      model: fields.model !== undefined ? fields.model : actor.model,
      workDir: fields.workDir !== undefined ? fields.workDir : actor.work_dir,
      budgetCents: actor.budget_cents,
      spentCents: actor.spent_cents,
    });
  };

  const verifyActorFieldsApplied = (
    actor: WireActor,
    res: unknown,
    expected: { model?: string | null; workDir?: string | null },
    phaseLabel: 'update' | 'rollback',
  ): void => {
    if (!res || typeof res !== 'object' || ('ok' in res && (res as { ok?: unknown }).ok === false)) {
      throw new Error(`actor ${actor.id} ${phaseLabel} rejected`);
    }
    if (canPatch && Array.isArray((res as { updatedFields?: unknown }).updatedFields)) {
      const updatedFields = (res as { updatedFields: unknown[] }).updatedFields.map((f) => String(f));
      const missing: string[] = [];
      if (expected.model !== undefined && !updatedFields.includes('model')) {
        missing.push('model');
      }
      if (
        expected.workDir !== undefined &&
        !updatedFields.includes('workDir') &&
        !updatedFields.includes('work_dir')
      ) {
        missing.push('workDir');
      }
      if (missing.length > 0) {
        throw new Error(
          `actor ${actor.id} ${phaseLabel} did not apply requested fields: ${missing.join(', ')}`,
        );
      }
    }
    if (canReadBack) {
      const live = ctx.store.getAgent(actor.id);
      if (!live) {
        throw new Error(`actor ${actor.id} ${phaseLabel} read-back missing actor`);
      }
      if (expected.model !== undefined) {
        const liveModel = live.model ?? null;
        const wantModel = expected.model ?? null;
        if (liveModel !== wantModel) {
          throw new Error(
            `actor ${actor.id} ${phaseLabel} read-back model mismatch (expected ${String(wantModel)}, got ${String(liveModel)})`,
          );
        }
      }
      if (expected.workDir !== undefined) {
        const liveWorkDir = live.work_dir ?? null;
        const wantWorkDir = expected.workDir ?? null;
        if (liveWorkDir !== wantWorkDir) {
          throw new Error(
            `actor ${actor.id} ${phaseLabel} read-back workDir mismatch (expected ${String(wantWorkDir)}, got ${String(liveWorkDir)})`,
          );
        }
      }
    }
  };

  let updatedCount = 0;
  const failures: string[] = [];
  const applied: Array<{
    actor: WireActor;
    nextModel?: string | null;
    nextWorkDir?: string;
  }> = [];

  for (let i = 0; i < entries.length; i += 16) {
    const batch = entries.slice(i, i + 16);
    const results = await Promise.allSettled(
      batch.map(async (entry) => {
        const { actor, nextModel, nextWorkDir } = entry;
        const patchFields: { model?: string | null; workDir?: string } = {
          ...(nextModel !== undefined ? { model: nextModel } : {}),
          ...(nextWorkDir !== undefined ? { workDir: nextWorkDir } : {}),
        };
        const res = await writeActorFields(actor, patchFields);
        verifyActorFieldsApplied(actor, res, patchFields, 'update');
        return entry;
      }),
    );
    for (let j = 0; j < results.length; j += 1) {
      const outcome = results[j]!;
      const actorEntry = batch[j]!;
      if (outcome.status === 'fulfilled') {
        updatedCount += 1;
        applied.push(actorEntry);
      } else {
        const msg = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        // If a partial mutation still landed on this actor before read-back failed, include it in compensation.
        if (canReadBack) {
          try {
            const live = ctx.store.getAgent(actorEntry.actor.id);
            if (
              live &&
              ((actorEntry.nextModel !== undefined && (live.model ?? null) !== (actorEntry.actor.model ?? null)) ||
                (actorEntry.nextWorkDir !== undefined && (live.work_dir ?? null) !== (actorEntry.actor.work_dir ?? null)))
            ) {
              applied.push(actorEntry);
            }
          } catch {
            // Best-effort live inspection
          }
        }
        failures.push(`${actorEntry.actor.id}: ${msg}`);
      }
    }
  }

  const rollbackApplied = async (): Promise<string[]> => {
    const rollbackFailures: string[] = [];
    for (const entry of applied) {
      const revertFields: { model?: string | null; workDir?: string | null } = {
        ...(entry.nextModel !== undefined ? { model: entry.actor.model ?? null } : {}),
        ...(entry.nextWorkDir !== undefined ? { workDir: entry.actor.work_dir ?? null } : {}),
      };
      try {
        const revertRes = await writeActorFields(entry.actor, revertFields);
        verifyActorFieldsApplied(entry.actor, revertRes, revertFields, 'rollback');
      } catch (revertErr: unknown) {
        const rMsg = revertErr instanceof Error ? revertErr.message : String(revertErr);
        rollbackFailures.push(`${entry.actor.id}: ${rMsg}`);
      }
    }
    invalidateResponseCacheDomain(ctx.store, 'agents');
    invalidateResponseCacheDomain(ctx.store, 'monitor');
    invalidateResponseCacheDomain(ctx.store, 'bootstrap');
    return rollbackFailures;
  };

  if (failures.length > 0) {
    const rollbackFailures = await rollbackApplied();
    const rollbackNote =
      rollbackFailures.length > 0 ? `；回滚校验失败：${rollbackFailures.join('; ')}` : '';
    throw makeSettingsError(
      502,
      'ACTOR_SYNC_FAILED',
      `同步 Agent 运行时/工作目录失败：${failures.join('; ')}${rollbackNote}`,
    );
  }

  if (updatedCount > 0) {
    invalidateResponseCacheDomain(ctx.store, 'agents');
    invalidateResponseCacheDomain(ctx.store, 'monitor');
    invalidateResponseCacheDomain(ctx.store, 'bootstrap');
  }

  return {
    rollback: async () => {
      if (applied.length > 0) {
        await rollbackApplied();
      }
    },
    updatedActorIds: applied.map((entry) => entry.actor.id),
  };
}
