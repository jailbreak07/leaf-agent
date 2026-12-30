import { sendError, sendJson } from '../../auth.ts';
import { admitAuth, type RouteRequest, withRuntimeSettingsSyncQueue, withSettingsWriteQueue } from '../context.ts';
import { autoResumeHeldActorsBestEffort, collectEngineSettingsAutoUnholdScope } from './actor-resume.ts';
import { syncActorsForRuntimeSettings } from './actor-sync.ts';
import { commitSettingsWrite } from './commit.ts';
import { isOwnerOnlySettingKey } from './keys.ts';
import { buildWireSettingsPayload } from './payload.ts';
import { prepareSettingsWrite } from './prepare-runtime.ts';
import { readSettingsWrite, type SettingsWrite } from './validate-write.ts';

export async function handleSettingsRead({ ctx, req, res }: RouteRequest): Promise<boolean> {
  const session = admitAuth(ctx, req, res, 'read');
  if (!session) return true;
  const isOwner = session.role === 'owner' || session.role === 'local';
  sendJson(res, 200, await buildWireSettingsPayload(ctx, isOwner));
  return true;
}

export async function handleSettingsWrite(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res } = r;
  const session = admitAuth(ctx, req, res, 'user');
  if (!session) return true;
  const isOwner = session.role === 'owner' || session.role === 'local';

  const write = await readSettingsWrite(r, isOwner);
  if (!write) return true;

  // Serialize runtime/model/workspace/provider/replace mutations across the full read-existing ->
  // actor sync -> settings/policy/provider-keys commit -> rollback critical section,
  // while letting pure UI preference saves (theme, uiPrefs, etc.) bypass hung actor IPC.
  const requiresRuntimeSyncQueue = write.replace || Object.keys(write.patch).some(isOwnerOnlySettingKey);
  const runSaveFlow = () => saveSettings(r, write, isOwner);
  return requiresRuntimeSyncQueue
    ? await withRuntimeSettingsSyncQueue(ctx, runSaveFlow)
    : await runSaveFlow();
}

async function saveSettings(r: RouteRequest, write: SettingsWrite, isOwner: boolean): Promise<boolean> {
  const { ctx, res } = r;
  const prepared = await prepareSettingsWrite(r, write);
  if (!prepared) return true;
  const { patch, replace, syncPatch, providerKeyStagingId } = prepared;

  // Keep tentative settings private while the bridge awaits actor writes. Snapshot and
  // publish synchronously afterwards so a failed request cannot undo another save.
  const nextWorkspace = typeof patch.workspaceDir === 'string' ? patch.workspaceDir.trim() : '';
  // Capture the read-authorized fallback (e.g. CLI restore into data/workspace)
  // before actor sync changes the directory used by the live fileReadRoots getter.
  const priorRoots = nextWorkspace ? ctx.config.fileReadRoots ?? ctx.config.workFileRoots : [];
  const previousActorDir = nextWorkspace ? ctx.store.getAgent?.(ctx.store.getRootActorId?.() ?? 'root')?.work_dir : undefined;
  let actorSync: { rollback: () => Promise<void>; updatedActorIds: string[] };
  try {
    actorSync = await syncActorsForRuntimeSettings(ctx, syncPatch, { patch, replace });
  } catch (err: unknown) {
    const e = err as Error & { status?: number; code?: string };
    sendError(res, e.status ?? 502, e.code ?? 'ACTOR_SYNC_FAILED', e.message);
    return true;
  }

  const result = await withSettingsWriteQueue(ctx, () =>
    commitSettingsWrite(ctx, isOwner, prepared, { nextWorkspace, priorRoots, previousActorDir }),
  );
  if (!result.ok) {
    await actorSync.rollback();
    if ('rethrow' in result) throw result.rethrow;
    sendError(res, result.status, result.code, result.message);
    return true;
  }
  const autoUnholdScope = collectEngineSettingsAutoUnholdScope(syncPatch, {
    replace,
    hasStagedProviderKey: Boolean(providerKeyStagingId),
  });
  const resumeActorIds = [...new Set([...autoUnholdScope.targetedActorIds, ...actorSync.updatedActorIds])];
  if (autoUnholdScope.includeRoot || resumeActorIds.length > 0) {
    await autoResumeHeldActorsBestEffort(ctx, {
      trigger: 'settings_save',
      includeRoot: autoUnholdScope.includeRoot,
      actorIds: resumeActorIds,
    });
  }
  sendJson(res, 200, result.payload);
  return true;
}
