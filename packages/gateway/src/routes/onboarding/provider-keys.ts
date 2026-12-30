import fsp from 'node:fs/promises';
import {
  endpointsMatchForApiModeInheritance,
  extractPrimaryProviderCredential,
  extractProviderBlockSlots,
  findProviderBlock,
  formatApiWorkerModel,
  isOfficialProviderDefaultOrigin,
  normalizeCanonicalProviderKey,
  normalizeOpenAiBaseUrl,
  normalizeProviderEndpoint,
  normalizeProviderKeysApiMode,
  originsMatchForKeyInheritance,
  parseApiTargetSpec,
  parseCliPrefixFromModel,
  removeProviderKeyFromFile,
  stageProviderKeyInFile,
  upsertProviderKeyInFile,
  validateProviderApiKeyEnv,
  validateProviderBaseUrl,
  writeProviderKeysRawAtomicSync,
  type ProviderKeyUpsertEntry,
  type RedactedProviderCredentialSummary,
  type StoredProviderKeysDocument,
} from '../../../../platform/src/index.ts';
import { isLocalModelPlaceholderKey, type ProviderStorageKind } from '@leaf/platform/provider-descriptors';
import { sendError, sendJson } from '../../auth.ts';
import {
  assertOriginCsrfHeaders,
  makeHttpError,
  readJsonBody,
  safeDecodeURIComponent,
  withRuntimeSettingsSyncQueue,
  withSettingsWriteQueue,
  type RouteContext,
  type RouteRequest,
} from '../context.ts';
import { invalidateResponseCacheDomain } from '../response-cache.ts';
import { onboardingConcurrency } from '../runner-concurrency.ts';
import { ensureAndCanonicalizeWorkspaceDir } from '../settings.ts';
import { publishSettingsUpdated } from '../sync-and-sse.ts';
import {
  DEFAULT_LOCAL_PLACEHOLDER_KEY,
  discoverLoopbackLocalModel,
  isKeylessLocalProviderTarget,
} from './local-models.ts';
import {
  PROVIDER_ENV_KEY_SPECS,
  defaultModelForOfficialGatewayProvider,
  findDisallowedEnvKeyProbeTargetReason,
  findDisallowedProviderApiKeyEnvTargetReason,
  inferProviderFromBaseUrl,
  normalizeCustomProfileKey,
  readProviderKeysDocStrictSync,
  readRedactedProviderCredentials,
  summarizeProviderCredentials,
} from './provider-credentials.ts';
import type { ProbeProviderEndpoint, ProviderEndpointProbeResult } from './provider-probes.ts';
import {
  clearWorkerOnTargetChange,
  readMergedSettings,
  syncAndPersistSettings,
  syncDefaultWorkerModel,
  syncNodeSetupPolicyBestEffort,
  updateWorkerRoleModel,
} from './settings-sync.ts';
import {
  nonEmpty,
  sanitizeErrorText,
  sendOnboardingCaughtError,
  validateNonSecretSettingsPatch,
} from './validation.ts';

// The runner reads the live provider block on each turn, even when settings aren't patched.
// A provider has only one live address, so it cannot also hold a pending replacement.
function assertProviderEndpointEditAllowed(
  ctx: RouteContext,
  doc: StoredProviderKeysDocument,
  { provider, profileId, baseUrl, clearBaseUrl }: ProviderKeyUpsertEntry,
): void {
  if (!baseUrl && !clearBaseUrl) return;
  const activeCustomProfile = doc.activeCustomProfile ?? 'custom';
  const targetCustomProfile =
    provider === 'custom' ? (normalizeCustomProfileKey(profileId) ?? activeCustomProfile) : undefined;
  if (
    provider === 'custom' &&
    doc.customProfiles &&
    Object.keys(doc.customProfiles).length > 0 &&
    targetCustomProfile !== activeCustomProfile
  ) {
    return;
  }
  const env = ctx.env ?? process.env;
  const block =
    provider === 'custom' && targetCustomProfile && doc.customProfiles?.[targetCustomProfile]
      ? doc.customProfiles[targetCustomProfile]
      : findProviderBlock(doc.providers, provider);
  const oldUrl = nonEmpty(extractProviderBlockSlots(block).primary?.baseUrl) ?? nonEmpty(block?.baseUrl) ??
    nonEmpty(env[PROVIDER_ENV_KEY_SPECS[provider].baseUrlVar]);
  if (normalizeProviderEndpoint(oldUrl) === normalizeProviderEndpoint(baseUrl)) return;

  const settings = readMergedSettings(ctx);
  const fileDefault = normalizeCanonicalProviderKey(doc.defaultProvider ?? doc.activeProvider);
  const selected = [
    fileDefault, settings.activeProviderKind, settings.providerKind, settings.defaultProvider,
    env.LEAF_MODEL_PROVIDER, env.LEAF_ACTIVE_PROVIDER, env.LEAF_DEFAULT_PROVIDER, env.LEAF_PROVIDER,
    nonEmpty(settings['model.root']) ?? settings.defaultModel,
  ].some(value => parseApiTargetSpec(nonEmpty(value))?.provider === provider);
  // Older files may rely on automatic provider selection without a defaultProvider.
  if (!selected) {
    const configured = summarizeProviderCredentials(doc, env).filter(item => item.configured);
    if (configured.some(item => item.provider === fileDefault)) return;
    const fromEnv = summarizeProviderCredentials(undefined, env).find(item => item.configured);
    if ((fromEnv ?? configured[0])?.provider !== provider) return;
    // Importing an environment key at its official origin doesn't replace a saved relay.
    if (!block && !oldUrl && baseUrl && isOfficialProviderDefaultOrigin(provider, new URL(baseUrl))) return;
  }
  throw makeHttpError(409, 'CONFLICT',
    '当前默认服务的地址未更改。切换后，历史对话和图片可能发送到新地址。如需切换，请勾选「保存后立即设为当前默认 API 服务」。');
}

function upsertProviderKeyFile(
  ctx: RouteContext,
  filePath: string,
  entry: ProviderKeyUpsertEntry & { setActive?: boolean },
): RedactedProviderCredentialSummary {
  return upsertProviderKeyInFile(filePath, entry, {
    strictPermissions: true,
    setActive: Boolean(entry.setActive),
    beforeWrite: (doc) => {
      // A concurrent activation can change the default during model discovery or a probe.
      if (!entry.setActive) assertProviderEndpointEditAllowed(ctx, doc, entry);
    },
  });
}

function stageProviderKeyFile(
  filePath: string,
  entry: ProviderKeyUpsertEntry,
): { stagingId: string; summary: RedactedProviderCredentialSummary } {
  return stageProviderKeyInFile(filePath, entry, { strictPermissions: true });
}

function removeProviderKeyFile(
  filePath: string,
  provider: ProviderStorageKind,
  env: NodeJS.ProcessEnv,
  profileId?: string,
) {
  let nextSummary: RedactedProviderCredentialSummary | undefined;
  const res = removeProviderKeyFromFile(filePath, provider, {
    strictPermissions: true,
    ...(profileId ? { profileId } : {}),
    resolveNextDefaultProvider: (providers, prevDefault) => {
      const remaining = summarizeProviderCredentials({ providers }, env).filter((p) => p.configured);
      nextSummary = remaining.find((p) => p.provider === prevDefault) ?? remaining[0];
      return nextSummary?.provider;
    },
  });
  if (!res) return undefined;
  return {
    doc: res.doc,
    removedBlock: res.removedBlock,
    removedActiveCustomProfile: Boolean(res.removedActiveCustomProfile),
    next: nextSummary,
    rollback: res.rollback,
  };
}

async function reconcileDeletedProvider(
  ctx: RouteContext,
  provider: ProviderStorageKind,
  removal: NonNullable<ReturnType<typeof removeProviderKeyFile>>,
): Promise<void> {
  const { doc, removedBlock, next, rollback } = removal;
  const blockFor = (kind: ProviderStorageKind) => findProviderBlock(doc.providers, kind);
  const removed = removedBlock ?? blockFor(provider);
  const removedUrl = nonEmpty(extractProviderBlockSlots(removed).primary?.baseUrl) ?? nonEmpty(removed?.baseUrl);
  const settings = readMergedSettings(ctx);
  const patch: Record<string, unknown> = {};
  const selected = normalizeCanonicalProviderKey(settings.activeProviderKind) ??
    normalizeCanonicalProviderKey(doc.defaultProvider) ?? normalizeCanonicalProviderKey(settings.providerKind);
  for (const key of ['activeProviderKind', 'providerKind', 'defaultProvider']) {
    if (normalizeCanonicalProviderKey(settings[key]) === provider) patch[key] = next?.provider;
  }
  if (Object.keys(patch).length || (removedUrl && nonEmpty(settings.providerBaseUrl) === removedUrl)) {
    patch.providerBaseUrl = next?.baseUrl;
  }

  const usesDeletedProvider = (value: unknown) => {
    const model = nonEmpty(value);
    if (!model || parseCliPrefixFromModel(model) || /^(delegate:|mock\/)/i.test(model)) return false;
    const prefix = /^([^/]+)\//.exec(model.replace(/^api:/i, ''))?.[1];
    const kind = normalizeCanonicalProviderKey(prefix);
    return (kind ?? selected) === provider || (selected === provider && model === removed?.model);
  };
  const rootId = ctx.store.getRootActorId?.();
  const runtime = settings.rootRuntime ?? settings['runtime.root'] ?? 'api';
  const rootModel = nonEmpty(settings['model.root']);
  const actorModel = rootId && ctx.store.getAgent(rootId)?.model;
  const model =
    next &&
    (next.model ??
      (next.provider !== provider ? nonEmpty(blockFor(next.provider)?.model) : undefined) ??
      defaultModelForOfficialGatewayProvider(next.provider, next.baseUrl));
  if (runtime === 'api' && (usesDeletedProvider(rootModel ?? settings.defaultModel) || usesDeletedProvider(actorModel))) {
    patch['model.root'] = patch.defaultModel = model;
    patch.providerKind = patch.activeProviderKind = next?.provider;
    patch.providerBaseUrl = next?.baseUrl;
    await syncAndPersistSettings(ctx, patch, model ? patch : { clearDefaultModel: true }, rollback);
  } else {
    // A legacy default may lag behind an explicit root selection. Keep that selection intact.
    if (runtime === 'api' && usesDeletedProvider(settings.defaultModel)) patch.defaultModel = rootModel;
    if (Object.keys(patch).length) await syncAndPersistSettings(ctx, patch, patch, rollback);
  }

  // Older policies may still point at a provider that is no longer the root default.
  updateWorkerRoleModel(ctx, (current) =>
    parseApiTargetSpec(current)?.provider === provider
      ? next && formatApiWorkerModel(next.provider, model)
      : current,
  );
}

export async function handleDeleteProviderKey(r: RouteRequest, encodedProvider: string): Promise<boolean> {
  const { ctx, req, res } = r;
  try {
    assertOriginCsrfHeaders(req, { trustProxy: ctx.config.trustProxy });
    const decodedTarget = safeDecodeURIComponent(encodedProvider);
    const provider = normalizeCanonicalProviderKey(decodedTarget);
    if (!provider) {
      sendError(res, 400, 'BAD_REQUEST', 'Unknown provider (expected openai|anthropic|gemini|custom)');
      return true;
    }
    const rawQueryProfileId = r.url.searchParams.get('profileId');
    const requestedProfileId =
      provider === 'custom' && rawQueryProfileId !== null
        ? normalizeCustomProfileKey(rawQueryProfileId)
        : undefined;
    if (provider === 'custom' && rawQueryProfileId !== null && nonEmpty(rawQueryProfileId) && !requestedProfileId) {
      sendError(res, 400, 'BAD_REQUEST', 'Invalid custom profileId');
      return true;
    }
    const { removed, remainingProviders } = await withRuntimeSettingsSyncQueue(ctx, async () => {
      const removal = await withSettingsWriteQueue(ctx, () =>
        ctx.config.providerKeysPath
          ? removeProviderKeyFile(
              ctx.config.providerKeysPath,
              provider,
              ctx.env ?? process.env,
              requestedProfileId,
            )
          : undefined,
      );
      const didRemove = Boolean(removal);
      const nextProviders = readRedactedProviderCredentials(ctx.config.providerKeysPath, ctx.env);
      if (
        removal &&
        (!nextProviders.some((p) => p.provider === provider && p.configured) ||
          removal.removedActiveCustomProfile)
      ) {
        await reconcileDeletedProvider(ctx, provider, removal);
      }
      invalidateResponseCacheDomain(ctx.store, 'bootstrap');
      if (didRemove) publishSettingsUpdated(ctx, ['credentials']);
      return { removed: didRemove, remainingProviders: nextProviders };
    });
    sendJson(res, 200, {
      ok: true,
      provider,
      ...(requestedProfileId ? { profileId: requestedProfileId } : {}),
      removed,
      providers: remainingProviders,
    });
    return true;
  } catch (err: unknown) {
    return sendOnboardingCaughtError(res, err, 'ONBOARDING_ERROR');
  }
}

export async function handleSaveProviderKey(
  { ctx, req, res }: RouteRequest,
  probeProviderEndpoint: ProbeProviderEndpoint,
): Promise<boolean> {
  let submittedKey: string | null = null;
  try {
    const body = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, 128 * 1024));
    submittedKey = nonEmpty(body.apiKey) ?? null;
    return await executeCustomApiProviderSave(ctx, body, res, submittedKey, probeProviderEndpoint);
  } catch (err: unknown) {
    return sendOnboardingCaughtError(res, err, 'ONBOARDING_ERROR', submittedKey);
  } finally {
    submittedKey = null;
  }
}

async function executeCustomApiProviderSave(
  ctx: RouteContext,
  body: Record<string, unknown>,
  res: RouteRequest['res'],
  apiKey: string | null,
  probeProviderEndpoint: ProbeProviderEndpoint,
): Promise<boolean> {
  const apiKeyEnv = nonEmpty(body.apiKeyEnv);
  if (apiKeyEnv) {
    const envCheck = validateProviderApiKeyEnv(apiKeyEnv);
    if (!envCheck.ok) {
      sendError(res, 400, 'BAD_REQUEST', envCheck.error);
      return true;
    }
  }

  const hasBaseUrlField =
    Object.prototype.hasOwnProperty.call(body, 'baseUrl') ||
    Object.prototype.hasOwnProperty.call(body, 'providerBaseUrl');
  const rawBaseUrlVal = Object.prototype.hasOwnProperty.call(body, 'baseUrl')
    ? body.baseUrl
    : body.providerBaseUrl;
  const clearBaseUrl =
    hasBaseUrlField &&
    (rawBaseUrlVal === null || (typeof rawBaseUrlVal === 'string' && rawBaseUrlVal.trim() === ''));

  let normalizedBaseUrl: string | undefined;
  let isLoopbackBaseUrl = false;
  if (hasBaseUrlField && !clearBaseUrl) {
    if (typeof rawBaseUrlVal !== 'string') {
      sendError(res, 400, 'BAD_REQUEST', 'baseUrl must be a string or null');
      return true;
    }
    const checked = validateProviderBaseUrl(rawBaseUrlVal);
    if (!checked.ok) {
      sendError(res, 400, 'BAD_REQUEST', checked.error);
      return true;
    }
    normalizedBaseUrl = checked.normalized;
    isLoopbackBaseUrl = checked.isLoopback;
  }

  const rawProvider = body.provider ?? body.protocol ?? body.providerKind;
  const hasProviderField = body.provider !== undefined || body.protocol !== undefined || body.providerKind !== undefined;
  const normalizedProvider = normalizeCanonicalProviderKey(rawProvider);
  if (hasProviderField && !normalizedProvider) {
    sendError(res, 400, 'BAD_REQUEST', 'Unknown provider (expected openai|anthropic|gemini|custom)');
    return true;
  }
  const provider = normalizedProvider ?? (normalizedBaseUrl ? inferProviderFromBaseUrl(normalizedBaseUrl) : 'openai');
  const hasApiModeField = Object.prototype.hasOwnProperty.call(body, 'apiMode');
  const clearApiMode =
    body.clearApiMode === true ||
    (hasApiModeField &&
      (body.apiMode === null || (typeof body.apiMode === 'string' && body.apiMode.trim() === '')));
  const apiMode = clearApiMode ? undefined : normalizeProviderKeysApiMode(body.apiMode);
  if (normalizedBaseUrl && (provider === 'openai' || provider === 'custom') && apiMode !== 'anthropic') {
    normalizedBaseUrl = normalizeOpenAiBaseUrl(normalizedBaseUrl);
  }

  const providerKeysPath = ctx.config.providerKeysPath;
  if (!providerKeysPath) {
    sendError(res, 500, 'INTERNAL_ERROR', 'providerKeysPath is not configured');
    return true;
  }

  const rawProfileIdInput = provider === 'custom' ? nonEmpty(body.profileId) : undefined;
  const requestedProfileId = rawProfileIdInput ? normalizeCustomProfileKey(rawProfileIdInput) : undefined;
  if (rawProfileIdInput && !requestedProfileId) {
    sendError(res, 400, 'BAD_REQUEST', 'Invalid custom profileId');
    return true;
  }

  const { doc: existingDoc } = readProviderKeysDocStrictSync(providerKeysPath);
  const existingBlock =
    provider === 'custom'
      ? requestedProfileId
        ? existingDoc.customProfiles?.[requestedProfileId]
        : (existingDoc.customProfiles?.[existingDoc.activeCustomProfile ?? 'custom'] ??
            findProviderBlock(existingDoc.providers, 'custom'))
      : findProviderBlock(existingDoc.providers, provider);
  const { apiKey: existingKey, apiKeyEnv: existingEnv, baseUrl: existingBaseUrl } = extractPrimaryProviderCredential(existingBlock);
  const existingUrlCheck = existingBaseUrl ? validateProviderBaseUrl(existingBaseUrl) : null;
  // An edit can inherit a URL saved before host validation was enforced.
  if (!hasBaseUrlField && existingUrlCheck && !existingUrlCheck.ok) {
    sendError(res, 400, 'BAD_REQUEST', existingUrlCheck.error);
    return true;
  }
  const providerHint = nonEmpty(body.providerKind) ?? nonEmpty(body.provider) ?? nonEmpty(body.protocol);
  const allowKeylessLocal = Boolean(
    normalizedBaseUrl && (isLoopbackBaseUrl || isKeylessLocalProviderTarget(normalizedBaseUrl, providerHint)),
  );
  const existingIsKeylessPlaceholder =
    isLocalModelPlaceholderKey(existingKey) &&
    Boolean(
      existingUrlCheck?.ok &&
        (existingUrlCheck.isLoopback || isKeylessLocalProviderTarget(existingUrlCheck.normalized)),
    );
  // Never inherit credentials across different target origins (or onto a local/LAN keyless model from a cloud relay).
  const sameOriginAsExisting = originsMatchForKeyInheritance(
    provider,
    existingBaseUrl,
    normalizedBaseUrl,
    clearBaseUrl,
  );
  const hasExistingCreds =
    sameOriginAsExisting &&
    Boolean((existingKey && (allowKeylessLocal || !existingIsKeylessPlaceholder)) || existingEnv);

  if (!apiKey && !apiKeyEnv && !allowKeylessLocal && !hasExistingCreds) {
    sendError(res, 400, 'BAD_REQUEST', 'apiKey or apiKeyEnv is required');
    return true;
  }

  const effectiveApiKey =
    apiKey ?? (!apiKeyEnv && allowKeylessLocal && !hasExistingCreds ? DEFAULT_LOCAL_PLACEHOLDER_KEY : undefined);

  const setAsRuntime = body.setAsRuntime === undefined || body.setAsRuntime === true;
  const stageOnly = !setAsRuntime && body.stage === true;
  if (!setAsRuntime && !stageOnly) {
    assertProviderEndpointEditAllowed(ctx, existingDoc, {
      provider,
      ...(requestedProfileId ? { profileId: requestedProfileId } : {}),
      baseUrl: normalizedBaseUrl,
      clearBaseUrl,
    });
  }
  const targetBaseUrl = normalizedBaseUrl ?? (clearBaseUrl ? undefined : existingBaseUrl);
  if (apiKeyEnv) {
    const targetEnvErr = findDisallowedProviderApiKeyEnvTargetReason(
      apiKeyEnv,
      provider,
      targetBaseUrl,
      ctx.env ?? process.env,
    );
    if (targetEnvErr) {
      sendError(res, 400, 'BAD_REQUEST', targetEnvErr);
      return true;
    }
  }
  const sameEndpoint = endpointsMatchForApiModeInheritance(provider, existingBaseUrl, normalizedBaseUrl, clearBaseUrl);
  const clearModel = body.clearModel === true;
  const explicitModel = clearModel ? undefined : nonEmpty(body.model);
  let model = explicitModel;
  const shouldRediscoverKeylessPlaceholder =
    body.probe === true && existingIsKeylessPlaceholder && !apiKey && !apiKeyEnv;
  if (!clearModel) {
    if (!model && sameOriginAsExisting && !shouldRediscoverKeylessPlaceholder) {
      model = nonEmpty(existingBlock?.model);
    }
    if (!model && allowKeylessLocal && normalizedBaseUrl) {
      model = await discoverLoopbackLocalModel(normalizedBaseUrl, ctx.fetchImpl, ctx.env);
    }
    // A relay's hostname does not identify the selected provider; preserve saved model across same-origin path updates.
    if (!model && sameOriginAsExisting) {
      model = nonEmpty(existingBlock?.model);
    }
    model ??= defaultModelForOfficialGatewayProvider(
      provider,
      setAsRuntime && provider !== 'custom' ? undefined : targetBaseUrl,
    );
  }
  const rawWorkspaceDir = nonEmpty(body.workspaceDir);
  const workspaceDir =
    setAsRuntime && rawWorkspaceDir
      ? await ensureAndCanonicalizeWorkspaceDir(rawWorkspaceDir, ctx.env, ctx.config)
      : rawWorkspaceDir;
  const settingsPatch: Record<string, unknown> | null = setAsRuntime
    ? {
        onboardingCompleted: true,
        ...onboardingConcurrency(body),
        rootRuntime: 'api',
        projectRuntime: 'api',
        providerKind: provider,
        activeProviderKind: provider,
        providerBaseUrl: targetBaseUrl,
        'model.root': model,
        defaultModel: model,
        ...(workspaceDir ? { workspaceDir } : {}),
      }
    : null;
  if (settingsPatch) validateNonSecretSettingsPatch(settingsPatch);

  let probe: ProviderEndpointProbeResult | undefined;
  if (body.probe === true) {
    const probeBaseUrl = targetBaseUrl;
    if (probeBaseUrl) {
      const envRefName = apiKeyEnv ?? (hasExistingCreds ? existingEnv : undefined);
      const effectiveEnv = ctx.env ?? process.env;
      if (!effectiveApiKey && envRefName) {
        const probeEnvErr = findDisallowedEnvKeyProbeTargetReason(envRefName, probeBaseUrl, effectiveEnv);
        if (probeEnvErr) {
          sendError(res, 400, 'BAD_REQUEST', probeEnvErr);
          return true;
        }
      }
      const probeKey =
        effectiveApiKey ??
        (envRefName && validateProviderApiKeyEnv(envRefName).ok ? nonEmpty(effectiveEnv[envRefName]) : undefined) ??
        (hasExistingCreds ? existingKey : undefined);
      const probeApiMode = clearApiMode
        ? undefined
        : apiMode ?? (sameEndpoint ? normalizeProviderKeysApiMode(existingBlock?.apiMode) : undefined);
      probe = await probeProviderEndpoint({
        provider,
        baseUrl: probeBaseUrl,
        ...(probeKey ? { apiKey: probeKey } : {}),
        ...(probeApiMode ? { apiMode: probeApiMode } : {}),
        ...(explicitModel ? { model: explicitModel } : model ? { fallbackModel: model } : {}),
        fetchImpl: ctx.fetchImpl,
        env: ctx.env,
      });
      if (!probe.ok && (probe.blockedBy || body.saveOnProbeFailure !== true)) {
        sendJson(res, 422, {
          ok: false,
          code: 'PROBE_FAILED',
          error: sanitizeErrorText(probe.detail, apiKey),
          probe,
        });
        return true;
      }
    }
  }

  const effectiveSavedBaseUrl =
    probe?.ok && probe.verifiedBaseUrl && probe.verifiedBaseUrl !== targetBaseUrl && !clearBaseUrl
      ? probe.verifiedBaseUrl
      : normalizedBaseUrl;
  if (settingsPatch && effectiveSavedBaseUrl) {
    settingsPatch.providerBaseUrl = effectiveSavedBaseUrl;
  }

  const entry: ProviderKeyUpsertEntry = {
    provider,
    ...(requestedProfileId ? { profileId: requestedProfileId } : {}),
    ...(effectiveApiKey ? { apiKey: effectiveApiKey } : {}),
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    ...(effectiveSavedBaseUrl ? { baseUrl: effectiveSavedBaseUrl } : {}),
    ...(clearBaseUrl ? { clearBaseUrl: true } : {}),
    ...(apiMode ? { apiMode } : {}),
    ...(clearApiMode ? { clearApiMode: true } : {}),
    ...(model ? { model } : {}),
    ...(clearModel ? { clearModel: true } : {}),
  };
  if (stageOnly) {
    const { stagingId, summary, providers } = await withRuntimeSettingsSyncQueue(ctx, () =>
      withSettingsWriteQueue(ctx, () => {
        const staged = stageProviderKeyFile(providerKeysPath, entry);
        return {
          ...staged,
          providers: readRedactedProviderCredentials(providerKeysPath, ctx.env),
        };
      }),
    );
    sendJson(res, 200, {
      ok: true,
      staged: true,
      stagingId,
      provider,
      credential: summary,
      ...(probe ? { probe } : {}),
      providers,
    });
    return true;
  }

  const saved = await withRuntimeSettingsSyncQueue(ctx, async () => {
    let prevKeyFileRaw: string | null = null;
    let hadKeyFileBefore = false;
    const upserted = await withSettingsWriteQueue(ctx, async () => {
      if (settingsPatch) {
        try {
          const st = await fsp.lstat(providerKeysPath);
          if (!st.isSymbolicLink() && st.isFile()) {
            prevKeyFileRaw = await fsp.readFile(providerKeysPath, 'utf8');
            hadKeyFileBefore = true;
          }
        } catch {
          hadKeyFileBefore = false;
        }
      }
      return upsertProviderKeyFile(ctx, providerKeysPath, {
        ...entry,
        setActive: setAsRuntime,
      });
    });

    if (settingsPatch) {
      const previous = readMergedSettings(ctx);
      clearWorkerOnTargetChange(previous, settingsPatch);
      const prevPolicyDefault = ctx.config.policyStore?.getSnapshot({ force: true }).policy.defaultModel;
      const syncPatch = model ? settingsPatch : { ...settingsPatch, clearDefaultModel: true };
      await syncAndPersistSettings(ctx, settingsPatch, syncPatch, async () => {
        try {
          if (hadKeyFileBefore && prevKeyFileRaw !== null) {
            writeProviderKeysRawAtomicSync(providerKeysPath, prevKeyFileRaw);
          } else if (!hadKeyFileBefore) {
            await fsp.rm(providerKeysPath, { force: true });
          }
        } catch {
          // Best-effort provider-keys rollback
        }
        invalidateResponseCacheDomain(ctx.store, 'bootstrap');
      });
      await withSettingsWriteQueue(ctx, () => {
        syncDefaultWorkerModel(ctx, previous, formatApiWorkerModel(provider, model), prevPolicyDefault);
        syncNodeSetupPolicyBestEffort(ctx, {
          runtime: 'api',
          model: model ?? null,
          baseUrl: effectiveSavedBaseUrl ?? targetBaseUrl ?? null,
        });
      });
    }
    return upserted;
  });

  sendJson(res, 200, {
    ok: true,
    credential: saved,
    ...(setAsRuntime ? { rootRuntime: 'api', projectRuntime: 'api', onboardingCompleted: true } : {}),
    ...(probe ? { probe } : {}),
    providers: readRedactedProviderCredentials(providerKeysPath, ctx.env),
  });
  return true;
}
