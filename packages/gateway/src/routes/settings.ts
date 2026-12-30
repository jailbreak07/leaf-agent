import type { RouteRequest } from './context.ts';
import { handleSettingsRead, handleSettingsWrite } from './settings/route.ts';

export { autoResumeHeldActorsBestEffort, isAutoUnholdEligibleHeldActor } from './settings/actor-resume.ts';
export { syncActorsForRuntimeSettings } from './settings/actor-sync.ts';
export {
  applyRuntimeModeToActorModel,
  canonicalizeRootModelSettingsPatch,
  canonicalizeRuntimeSettingsPatch,
  isSettingModelIncompatibleWithRuntime,
} from './settings/models.ts';
export {
  ensureAndCanonicalizeWorkspaceDir,
  makeSettingsError,
  resolveHomeDirFromEnv,
  syncSettingsPolicy,
} from './settings/workspace-policy.ts';

export async function handleSettingsRoute(r: RouteRequest): Promise<boolean> {
  const { method } = r;
  if (method === 'GET') return handleSettingsRead(r);
  if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH') return false;
  return handleSettingsWrite(r);
}
