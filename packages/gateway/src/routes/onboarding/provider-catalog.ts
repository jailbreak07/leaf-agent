import crypto from 'node:crypto';
import { sanitizeCliModelId } from '../../../../node/src/index.ts';
import {
  defaultLocalProvider,
  extractPrimaryProviderCredential,
  findProviderBlock,
  loadPiProviderBaseUrl,
  normalizeCanonicalProviderKey,
  redactSecrets,
  validateProviderApiKeyEnv,
  validateProviderBaseUrl,
} from '../../../../platform/src/index.ts';
import { sendJson } from '../../auth.ts';
import type { GatewayConfig } from '../../config.ts';
import { readJsonBody, type RouteContext, type RouteRequest } from '../context.ts';
import { isKeylessLocalProviderTarget } from './local-models.ts';
import {
  PROVIDER_ENV_KEY_SPECS,
  findDisallowedEnvKeyProbeTargetReason,
  parsePoolEnvKeys,
  readProviderKeysDocSync,
  savedProbeCredential,
  summarizeProviderCredentials,
} from './provider-credentials.ts';
import type { VerifyProviderConnectivity } from './provider-probes.ts';
import { readMergedSettings } from './settings-sync.ts';
import { nonEmpty, sanitizeErrorText, sendOnboardingCaughtError } from './validation.ts';

interface ProviderModelsCatalogResult {
  readonly models: string[];
  readonly warning?: string;
  readonly statusCode?: number;
}

// One short-lived snapshot per Gateway. Never mix credentials or forward a saved
// key to a URL supplied by the request or by the editable settings overlay.
const providerCatalogs = new WeakMap<GatewayConfig, { key: string; expires: number; result: Promise<ProviderModelsCatalogResult> }>();

async function readProviderModels(
  ctx: RouteContext,
  refresh: boolean,
  verifyProviderConnectivity: VerifyProviderConnectivity,
): Promise<ProviderModelsCatalogResult> {
  const env = ctx.env ?? process.env;
  const settings = readMergedSettings(ctx);
  const doc = ctx.config.providerKeysPath ? readProviderKeysDocSync(ctx.config.providerKeysPath) : undefined;
  const provider = normalizeCanonicalProviderKey(settings.activeProviderKind) ?? normalizeCanonicalProviderKey(settings.providerKind) ??
    normalizeCanonicalProviderKey(doc?.defaultProvider ?? doc?.activeProvider) ??
    summarizeProviderCredentials(doc, env).find(item => item.configured)?.provider;
  if (!provider) return { models: [] };

  const block = findProviderBlock(doc?.providers, provider);
  const { apiKey: fileKey, apiKeyEnv: fileRef, baseUrl: fileUrl } = extractPrimaryProviderCredential(block);
  const spec = PROVIDER_ENV_KEY_SPECS[provider];
  const envKey = spec.primaryKeyVars.find(name => nonEmpty(env[name]));
  const envUrl = nonEmpty(env[spec.baseUrlVar]);
  const fromEnv = !fileKey && !fileRef && !fileUrl;
  const baseUrl = (fromEnv ? envUrl : fileUrl) ??
    (provider === 'custom' ? undefined : await loadPiProviderBaseUrl(provider === 'gemini' ? 'google' : provider, env));
  if (!baseUrl) return { models: [] };
  if (!fromEnv && !fileKey && fileRef && findDisallowedEnvKeyProbeTargetReason(fileRef, baseUrl, env)) return { models: [] };
  const apiKey = fromEnv
    ? (envKey ? nonEmpty(env[envKey]) : parsePoolEnvKeys(env[spec.poolKeyVar], env, baseUrl)[0])
    : fileKey ?? (fileRef ? nonEmpty(env[fileRef]) : undefined);
  const checked = validateProviderBaseUrl(baseUrl);
  if (!checked.ok) {
    return { models: [], warning: `Base URL 无效（${redactSecrets(checked.error)}），请检查服务商地址配置` };
  }
  const allowKeylessLocal = checked.isLoopback || isKeylessLocalProviderTarget(checked.normalized, provider);
  if (!apiKey && (!allowKeylessLocal || fileRef)) {
    return { models: [], warning: '当前服务商缺少可用的 API Key，请检查下方凭证配置' };
  }
  const mode = fromEnv ? env.LEAF_CUSTOM_GATEWAY_API_MODE : block?.apiMode;
  const providerKind = provider !== 'custom' ? provider : mode === 'anthropic' ? 'anthropic'
    : defaultLocalProvider(new URL(baseUrl)) ?? 'custom';
  const key = crypto.createHash('sha256').update(JSON.stringify([providerKind, baseUrl, apiKey])).digest('hex');
  const cached = providerCatalogs.get(ctx.config);
  if (!refresh && cached?.key === key && cached.expires > Date.now()) return cached.result;

  // No requested model: verification can only issue GETs, never trial inference.
  const result = verifyProviderConnectivity({ providerKind, baseUrl, apiKey, fetchImpl: ctx.fetchImpl })
    .then(({ payload }): ProviderModelsCatalogResult => {
      const ids = payload.ok
        ? (payload.models ?? []).filter(id => sanitizeCliModelId(id) && (!apiKey || !id.includes(apiKey)))
        : [];
      if (ids.length > 0) return { models: ids };
      const warning = payload.detail ? sanitizeErrorText(payload.detail, apiKey) : undefined;
      return {
        models: [],
        ...(warning ? { warning } : {}),
        ...(payload.statusCode !== undefined ? { statusCode: payload.statusCode } : {}),
      };
    })
    .catch((err: unknown): ProviderModelsCatalogResult => ({
      models: [],
      warning: `无法获取模型列表（${sanitizeErrorText(err, apiKey)}）`,
    }));
  providerCatalogs.set(ctx.config, { key, expires: Date.now() + 60_000, result });
  const resolved = await result;
  if (!resolved.models.length && providerCatalogs.get(ctx.config)?.result === result) providerCatalogs.delete(ctx.config);
  return resolved;
}

export async function handleProviderModels(
  { ctx, req, res }: RouteRequest,
  verifyProviderConnectivity: VerifyProviderConnectivity,
): Promise<boolean> {
  try {
    const body = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, 1024));
    const catalog = await readProviderModels(ctx, body.refresh === true, verifyProviderConnectivity)
      .catch((err: unknown): ProviderModelsCatalogResult => ({
        models: [],
        warning: `无法获取模型列表（${sanitizeErrorText(err)}）`,
      }));
    sendJson(res, 200, {
      ok: true,
      models: catalog.models,
      ...(catalog.warning ? { warning: catalog.warning } : {}),
      ...(catalog.statusCode !== undefined ? { statusCode: catalog.statusCode } : {}),
    });
    return true;
  } catch (err) {
    return sendOnboardingCaughtError(res, err, 'PROVIDER_MODELS_ERROR', null);
  }
}

export async function handleVerifyProvider(
  { ctx, req, res }: RouteRequest,
  verifyProviderConnectivity: VerifyProviderConnectivity,
): Promise<boolean> {
  let submittedKey: string | null = null;
  try {
    const body = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, 64 * 1024));
    let baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
    let apiKey = nonEmpty(body.apiKey);
    const requestedApiKeyEnv = nonEmpty(body.apiKeyEnv);
    let providerKind = nonEmpty(body.providerKind);
    if (!baseUrl) {
      const canonical = normalizeCanonicalProviderKey(providerKind ?? body.provider);
      if (canonical && canonical !== 'custom') {
        baseUrl = (await loadPiProviderBaseUrl(canonical === 'gemini' ? 'google' : canonical, ctx.env ?? process.env)) ?? '';
      }
    }
    if (!apiKey) {
      const target = validateProviderBaseUrl(baseUrl);
      if (target.ok) {
        if (requestedApiKeyEnv) {
          const envCheck = validateProviderApiKeyEnv(requestedApiKeyEnv);
          if (!envCheck.ok) {
            sendJson(res, 400, { ok: false, gatewayOk: true, providerOk: false, code: 'INVALID_PROVIDER_CONFIG', error: envCheck.error, detail: envCheck.error });
            return true;
          }
          const effectiveEnv = ctx.env ?? process.env;
          const disallowedEnvErr = findDisallowedEnvKeyProbeTargetReason(envCheck.name, target.normalized, effectiveEnv);
          if (disallowedEnvErr) {
            sendJson(res, 400, { ok: false, gatewayOk: true, providerOk: false, code: 'INVALID_PROVIDER_CONFIG', error: disallowedEnvErr, detail: disallowedEnvErr });
            return true;
          }
          apiKey = nonEmpty(effectiveEnv[envCheck.name]);
        }
        if (!apiKey) {
          const saved = savedProbeCredential(ctx, target.normalized, body.provider, providerKind, body.profileId);
          apiKey = saved?.apiKey;
          if ((!providerKind || providerKind === 'custom') && saved?.apiMode === 'anthropic') providerKind = 'anthropic';
        }
        // Local / WSL2 / Docker / LAN / self-hosted Ollama & LM Studio servers support anonymous discovery.
        // Public cloud APIs still require a key.
        const keylessLocal =
          target.isLoopback ||
          isKeylessLocalProviderTarget(target.normalized, providerKind ?? nonEmpty(body.provider));
        if (!apiKey && !keylessLocal) {
          const detail = '鉴权失败，请为该地址填写 API Key';
          sendJson(res, 400, { ok: false, gatewayOk: true, providerOk: false, code: 'INVALID_PROVIDER_CONFIG', error: detail, detail });
          return true;
        }
      }
    }
    submittedKey = apiKey ?? null;
    const result = await verifyProviderConnectivity({
      providerKind,
      baseUrl,
      apiKey,
      model: typeof body.model === 'string' ? body.model : undefined,
      verifyInference: body.verifyInference === true,
      workspaceDir: typeof body.workspaceDir === 'string' ? body.workspaceDir : undefined,
      timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
      fetchImpl: ctx.fetchImpl,
      env: ctx.env,
      config: ctx.config,
    });
    sendJson(res, result.httpStatus, result.payload);
    return true;
  } catch (err: unknown) {
    return sendOnboardingCaughtError(res, err, 'VERIFY_PROVIDER_ERROR', submittedKey);
  } finally {
    submittedKey = null;
  }
}
