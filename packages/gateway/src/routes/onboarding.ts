// Owner-only onboarding & provider-keys HTTP routes for Gateway.
//
// Security invariants:
//   - Custom API keys are persisted ONLY to 0600 provider-keys.json (NEVER into settings.json).
//   - Plaintext API keys are NEVER logged, echoed in HTTP responses, or leaked in error messages.
//   - Endpoint probes disable automatic redirects (`redirect: 'manual'`) to prevent cross-origin key leakage.
//   - Onboarding writes BOTH `rootRuntime` and `projectRuntime` and syncs active actors.

import { sendError, sendJson } from '../auth.ts';
import { isManagedRuntimeMode } from '../managed-runtime.ts';
import { admitAuth, admitRoute, type RouteRequest } from './context.ts';
import { handleOnboardingCliActionRoutes } from './onboarding-cli-actions.ts';
import { handleOnboardingCliModelsRoute } from './onboarding-cli-models.ts';
import { discovery } from './onboarding-discovery.ts';
import { handleOnboardingLocalToolsRoute } from './onboarding-local-tools.ts';
import { handleCliHistory } from './onboarding/desktop-imports.ts';
import { onboardingScanner } from './onboarding/local-models.ts';
import { handleProviderModels, handleVerifyProvider } from './onboarding/provider-catalog.ts';
import { readRedactedProviderCredentials } from './onboarding/provider-credentials.ts';
import { handleDeleteProviderKey, handleSaveProviderKey } from './onboarding/provider-keys.ts';
import { createProviderProbes } from './onboarding/provider-probes.ts';
import { buildOnboardingStatusPayload, refreshDeferredOnboardingReadiness } from './onboarding/status.ts';
import { resolveEnvHomeDir } from './onboarding/workspace.ts';

export {
  checkResolvedDnsForSsrf,
  commitStagedProviderKeyInFile,
  endpointsMatchForApiModeInheritance,
  findBlockedProbeAddressReason,
  findBlockedProviderAddressReason,
  hasStagedProviderKeyInFile,
  originsMatchForKeyInheritance,
  setDefaultProviderInKeyFile,
  validateProviderApiKeyEnv,
  validateProviderBaseUrl,
  type DnsLookupAllFn,
} from '../../../platform/src/index.ts';
export { resolveAppVersionAndCommit } from './onboarding/app-version.ts';
export { sanitizeDesktopImportsForPersistence } from './onboarding/desktop-imports.ts';
export { isKeylessLocalProviderTarget, isLocalOrPrivateProviderHost } from './onboarding/local-models.ts';
export {
  PROVIDER_ENV_KEY_SPECS,
  hasProviderKeyConfiguredInEnv,
  readProviderActivationTarget,
  readRedactedProviderCredentials,
} from './onboarding/provider-credentials.ts';
export {
  readMergedSettings,
  syncDefaultWorkerModel,
  syncNodeSetupPolicyBestEffort,
} from './onboarding/settings-sync.ts';
export { isOnboardingCompletedForContext } from './onboarding/status.ts';
export {
  evaluateOnboardingWorkspaceStatus,
  resolveEnvHomeDir,
  type OnboardingWorkspaceStatus,
} from './onboarding/workspace.ts';

// Only onboarding may construct these inference paths for a one-token probe.
function oneTokenProbeUrl(base: string, isAnthropic: boolean): string {
  return isAnthropic
    ? (base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`)
    : `${base}/chat/completions`;
}

export const { verifyProviderConnectivity, probeProviderEndpoint } = createProviderProbes(oneTokenProbeUrl);

export async function handleOnboardingRoutes(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, pathname } = r;
  const managed = isManagedRuntimeMode(ctx.env ?? process.env);

  if (pathname === '/api/onboarding/cli-history') {
    if (!admitRoute(r, ['GET', 'POST', 'DELETE'], 'owner')) return true;
    return handleCliHistory(r, managed);
  }
  if (pathname === '/api/onboarding/cli-history/import') {
    if (!admitRoute(r, ['POST'], 'owner')) return true;
    return handleCliHistory(r, managed);
  }

  if (pathname === '/api/onboarding/discovery') {
    return discovery(r, () => buildOnboardingStatusPayload(ctx, false), resolveEnvHomeDir(ctx.env));
  }
  if (pathname === '/api/onboarding/status') {
    if (!admitRoute(r, ['GET'], 'owner')) return true;
    if (!managed) await refreshDeferredOnboardingReadiness(ctx);
    sendJson(res, 200, await buildOnboardingStatusPayload(ctx));
    return true;
  }

  if (pathname === '/api/onboarding/local-tools') {
    return await handleOnboardingLocalToolsRoute(r, onboardingScanner(ctx, verifyProviderConnectivity));
  }

  if (pathname === '/api/settings/provider-models') {
    if (!admitRoute(r, ['POST'], 'owner')) return true;
    return handleProviderModels(r, verifyProviderConnectivity);
  }

  if (pathname === '/api/onboarding/verify-provider') {
    if (!admitRoute(r, ['POST'], 'owner')) return true;
    if (managed) {
      const msg = '托管在线工作台不支持配置外部模型服务商';
      sendError(res, 403, 'FORBIDDEN', msg, { message: msg });
      return true;
    }
    return handleVerifyProvider(r, verifyProviderConnectivity);
  }

  if (pathname === '/api/onboarding/cli-models') {
    return await handleOnboardingCliModelsRoute(r);
  }

  if (pathname === '/api/onboarding/cli-action' || pathname.startsWith('/api/onboarding/cli-action/')) {
    return await handleOnboardingCliActionRoutes(r);
  }

  if (pathname === '/api/settings/provider-keys') {
    if (method === 'GET') {
      if (!admitAuth(ctx, req, res, 'owner')) return true;
      if (managed) {
        sendJson(res, 200, { ok: true, managedRuntime: true, providers: [] });
        return true;
      }
      const providers = readRedactedProviderCredentials(ctx.config.providerKeysPath, ctx.env);
      sendJson(res, 200, { ok: true, providers });
      return true;
    }
    if (!admitRoute(r, ['POST', 'PUT'], 'owner')) return true;
    if (managed) {
      const msg = '托管在线工作台不支持修改模型服务商密钥';
      sendError(res, 403, 'FORBIDDEN', msg, { message: msg });
      return true;
    }
    return handleSaveProviderKey(r, probeProviderEndpoint);
  }

  const deleteMatch = /^\/api\/settings\/provider-keys\/([^/]+)$/.exec(pathname);
  if (deleteMatch) {
    if (!admitRoute(r, ['DELETE'], 'owner')) return true;
    if (managed) {
      const msg = '托管在线工作台不支持修改模型服务商密钥';
      sendError(res, 403, 'FORBIDDEN', msg, { message: msg });
      return true;
    }
    return handleDeleteProviderKey(r, deleteMatch[1]!);
  }

  return false;
}
