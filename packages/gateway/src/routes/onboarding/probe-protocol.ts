import { isNonChatUtilityModel } from '../../../../node/src/index.ts';
import {
  checkResolvedDnsForSsrf,
  findBlockedProviderAddressReason,
  readProxyEnvConfig,
  redactSecrets,
  shouldProxyUrl,
  type DnsLookupAllFn,
  type DnsPin,
} from '../../../../platform/src/index.ts';
import type { GatewayProviderProbeTarget, GatewayVerifyProviderKind } from '../onboarding-provider-verify.ts';
import { nonEmpty } from './validation.ts';

function isValidProviderModelsEnvelope(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const obj = body as Record<string, unknown>;
  return Array.isArray(obj.data) || Array.isArray(obj.models);
}

export async function parseJsonResponseBody(res: Response): Promise<unknown> {
  const rawText = await res.text().catch(() => '');
  try {
    return rawText.trim() ? JSON.parse(rawText) : null;
  } catch {
    return null;
  }
}

const MAX_PARSED_CATALOG_MODELS = 10_000;
export const MAX_PREVIEW_CATALOG_MODELS = 100;

export function extractModelsFromProviderResponse(body: unknown, kind: GatewayVerifyProviderKind): string[] {
  if (!body || typeof body !== 'object') return [];
  const obj = body as Record<string, unknown>;
  const seen = new Set<string>();
  const models: string[] = [];
  const pushModel = (raw: unknown) => {
    if (models.length >= MAX_PARSED_CATALOG_MODELS) return;
    const val = nonEmpty(raw);
    if (!val) return;
    const cleaned = kind === 'gemini' && val.startsWith('models/') ? val.slice('models/'.length) : val;
    if (!cleaned || seen.has(cleaned) || isNonChatUtilityModel(cleaned)) return;
    seen.add(cleaned);
    models.push(cleaned);
  };
  if (Array.isArray(obj.data)) {
    for (const item of obj.data) {
      if (models.length >= MAX_PARSED_CATALOG_MODELS) break;
      if (item && typeof item === 'object') {
        pushModel((item as Record<string, unknown>).id ?? (item as Record<string, unknown>).name);
      }
    }
  }
  if (Array.isArray(obj.models)) {
    for (const item of obj.models) {
      if (models.length >= MAX_PARSED_CATALOG_MODELS) break;
      if (typeof item === 'string') {
        pushModel(item);
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        pushModel(rec.name ?? rec.model ?? rec.id);
      }
    }
  }
  return models;
}

function findCatalogModelMatch(models: readonly string[], requestedModel: string): string | undefined {
  const target = requestedModel.trim().toLowerCase();
  if (!target) return undefined;
  const targetShort = target.startsWith('models/') ? target.slice('models/'.length) : target;
  for (const raw of models) {
    const m = raw.trim().toLowerCase();
    if (!m) continue;
    const mShort = m.startsWith('models/') ? m.slice('models/'.length) : m;
    if (m === target || mShort === targetShort) return raw;
    if (!targetShort.includes(':') && mShort === `${targetShort}:latest`) return raw;
    if (!mShort.includes(':') && targetShort === `${mShort}:latest`) return raw;
  }
  return undefined;
}

function sliceCatalogPreview(
  models: readonly string[],
  matchedModel?: string,
  limit = MAX_PREVIEW_CATALOG_MODELS,
): string[] {
  if (models.length <= limit) return [...models];
  const preview = models.slice(0, limit);
  if (matchedModel && limit > 0 && !preview.includes(matchedModel)) {
    preview[preview.length - 1] = matchedModel;
  }
  return preview;
}

type ProviderCatalogEvaluation =
  | { readonly status: 'invalid_envelope' }
  | { readonly status: 'empty_catalog' }
  | { readonly status: 'model_not_found'; readonly totalModels: number; readonly previewModels: string[] }
  | { readonly status: 'ok'; readonly totalModels: number; readonly previewModels: string[]; readonly matchedModel?: string };

export function evaluateProviderModelsCatalog(
  parsedBody: unknown,
  kind: GatewayVerifyProviderKind,
  opts: { requestedModel?: string; secretToFilter?: string } = {},
): ProviderCatalogEvaluation {
  if (!isValidProviderModelsEnvelope(parsedBody)) {
    return { status: 'invalid_envelope' };
  }
  const secret = opts.secretToFilter;
  const allModels = extractModelsFromProviderResponse(parsedBody, kind).filter(
    (id) => !secret || !id.includes(secret),
  );
  if (allModels.length === 0) {
    return { status: 'empty_catalog' };
  }
  const requestedModel = nonEmpty(opts.requestedModel);
  if (requestedModel) {
    const matchedModel = findCatalogModelMatch(allModels, requestedModel);
    if (!matchedModel) {
      return {
        status: 'model_not_found',
        totalModels: allModels.length,
        previewModels: sliceCatalogPreview(allModels),
      };
    }
    return {
      status: 'ok',
      totalModels: allModels.length,
      previewModels: sliceCatalogPreview(allModels, matchedModel),
      matchedModel,
    };
  }
  return {
    status: 'ok',
    totalModels: allModels.length,
    previewModels: sliceCatalogPreview(allModels),
  };
}

type ProbeSsrfPreflightResult =
  | { readonly ok: true; readonly pin?: DnsPin }
  | { readonly ok: false; readonly kind: 'host_blocked' | 'dns_blocked' | 'dns_error'; readonly reason: string }
  | { readonly ok: false; readonly kind: 'dns_timeout' };

function isLoopbackProxyUrl(rawProxyUrl: string | undefined): boolean {
  if (!rawProxyUrl) return false;
  try {
    const parsed = new URL(rawProxyUrl);
    const host = parsed.hostname
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .split('%')[0]!
      .replace(/\.+$/, '');
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '::1' ||
      host === '0:0:0:0:0:0:0:1'
    ) {
      return true;
    }
    const v4 = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (v4) {
      return v4.slice(1).every((oct) => Number.parseInt(oct, 10) <= 255);
    }
    if (/^(?:::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|(?:0+:){5}ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4})$/.test(host)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export async function runProbeSsrfPreflight(
  targetUrl: URL,
  deadline: number,
  opts: { fetchImpl?: typeof fetch; lookupImpl?: DnsLookupAllFn; env?: NodeJS.ProcessEnv },
): Promise<ProbeSsrfPreflightResult> {
  const host = targetUrl.hostname.toLowerCase();
  const blockedReason = findBlockedProviderAddressReason(host);
  if (blockedReason) return { ok: false, kind: 'host_blocked', reason: blockedReason };
  const isProxied = shouldProxyUrl(targetUrl, opts.env);
  if (isProxied) {
    const proxyCfg = readProxyEnvConfig(opts.env ?? process.env);
    const effectiveProxyUrl =
      targetUrl.protocol === 'https:'
        ? (proxyCfg.httpsProxy ?? proxyCfg.httpProxy)
        : proxyCfg.httpProxy;
    if (!isLoopbackProxyUrl(effectiveProxyUrl)) {
      // Remote proxy resolves the destination itself; local host DNS may be unavailable.
      return { ok: true };
    }
  }
  if (!opts.fetchImpl || opts.fetchImpl === globalThis.fetch || opts.lookupImpl) {
    const dnsCheck = await checkResolvedDnsForSsrf(
      host,
      deadline,
      opts.lookupImpl,
      findBlockedProviderAddressReason,
    );
    if (dnsCheck.status === 'blocked') return { ok: false, kind: 'dns_blocked', reason: dnsCheck.reason };
    if (dnsCheck.status === 'timeout') return { ok: false, kind: 'dns_timeout' };
    if (dnsCheck.status === 'error') return { ok: false, kind: 'dns_error', reason: dnsCheck.reason };
    return isProxied ? { ok: true } : { ok: true, pin: dnsCheck.pin };
  }
  return { ok: true };
}

export function isProbeRedirectResponse(res: Response): boolean {
  return res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400);
}

function isValidOpenAiCompletionResponse(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const obj = body as Record<string, unknown>;
  if (obj.error !== undefined && obj.error !== null && obj.error !== false) return false;
  if (Array.isArray(obj.choices)) return true;
  return typeof obj.id === 'string' && typeof obj.object === 'string' && obj.object.includes('chat.completion');
}

function isValidAnthropicMessageResponse(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const obj = body as Record<string, unknown>;
  if (obj.type === 'error') return false;
  if (obj.error !== undefined && obj.error !== null && obj.error !== false) return false;
  return obj.type === 'message' || Array.isArray(obj.content);
}

function isAcceptedProbeParamConstraint400(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const obj = body as Record<string, unknown>;
  const errObj = obj.error && typeof obj.error === 'object' && !Array.isArray(obj.error)
    ? (obj.error as Record<string, unknown>)
    : obj;
  const param = typeof errObj.param === 'string' ? errObj.param.toLowerCase() : '';
  const code = typeof errObj.code === 'string' ? errObj.code.toLowerCase() : '';
  const type = typeof errObj.type === 'string' ? errObj.type.toLowerCase() : '';
  const message = typeof errObj.message === 'string'
    ? errObj.message.toLowerCase()
    : typeof obj.message === 'string'
      ? obj.message.toLowerCase()
      : '';
  const combined = `${code} ${type} ${message}`;
  if (!combined.trim() && !param) return false;
  if (/(?:model_not_found|invalid_model|not\s+found|does\s+not\s+exist|not\s+exist|unauthorized|invalid_api_key|authentication|permission|forbidden|insufficient|quota|balance|billing)/i.test(combined)) {
    return false;
  }
  if (param === 'max_tokens' || param === 'max_completion_tokens') return true;
  if (combined.includes('max_completion_tokens')) return true;
  return combined.includes('max_tokens') && /(?:unsupported|not\s+supported|must\s+be|at\s+least|greater\s+than|minimum|too\s+small|invalid)/i.test(combined);
}

export type InferenceProbeUrl = (base: string, isAnthropic: boolean) => string;

type OneTokenProbeOutcome =
  | { readonly outcome: 'ok'; readonly endpointChecked: string; readonly verifiedBaseUrl: string; readonly statusCode: number; readonly latencyMs: number }
  | { readonly outcome: 'redirect'; readonly endpointChecked: string; readonly statusCode: number; readonly latencyMs: number }
  | { readonly outcome: 'auth_error'; readonly endpointChecked: string; readonly statusCode: number; readonly latencyMs: number }
  | { readonly outcome: 'permission_denied'; readonly endpointChecked: string; readonly statusCode: number; readonly latencyMs: number }
  | { readonly outcome: 'failed'; readonly endpointChecked: string; readonly statusCode?: number; readonly latencyMs: number };

export async function runOneTokenInferenceProbe(inferenceUrl: InferenceProbeUrl, opts: {
  kind: GatewayVerifyProviderKind;
  isGeminiOpenAiCompat: boolean;
  candidateTargets: readonly GatewayProviderProbeTarget[];
  preferredBaseUrl?: string;
  model: string;
  headers: Record<string, string>;
  fetchFn: typeof fetch;
  signal: AbortSignal;
  started: number;
}): Promise<OneTokenProbeOutcome> {
  const isAnthropic = opts.kind === 'anthropic';
  const baseUrls: string[] = [];
  if (opts.preferredBaseUrl) {
    baseUrls.push(opts.preferredBaseUrl);
  } else {
    for (const t of opts.candidateTargets) {
      if (!baseUrls.includes(t.baseUrl)) baseUrls.push(t.baseUrl);
    }
  }
  const postHeaders: Record<string, string> = {
    ...opts.headers,
    'content-type': 'application/json',
  };
  const payload = JSON.stringify({
    model: opts.model,
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 1,
    stream: false,
  });

  let lastEndpoint = redactSecrets(baseUrls[0] ?? '');
  let lastStatus: number | undefined;

  for (let i = 0; i < baseUrls.length; i += 1) {
    const base = baseUrls[i]!;
    const postUrl = inferenceUrl(base, isAnthropic);
    const safePostEndpoint = redactSecrets(postUrl);
    lastEndpoint = safePostEndpoint;

    const res = await opts.fetchFn(postUrl, {
      method: 'POST',
      headers: postHeaders,
      body: payload,
      redirect: 'manual',
      signal: opts.signal,
    });
    const latencyMs = Math.max(1, Date.now() - opts.started);
    lastStatus = res.status;

    if (isProbeRedirectResponse(res)) {
      return { outcome: 'redirect', endpointChecked: safePostEndpoint, statusCode: res.status, latencyMs };
    }
    if (res.status === 401) {
      return { outcome: 'auth_error', endpointChecked: safePostEndpoint, statusCode: res.status, latencyMs };
    }
    if (res.status === 403) {
      return { outcome: 'permission_denied', endpointChecked: safePostEndpoint, statusCode: res.status, latencyMs };
    }
    if (res.ok) {
      const parsedBody = await parseJsonResponseBody(res);
      const valid = isAnthropic
        ? isValidAnthropicMessageResponse(parsedBody)
        : isValidOpenAiCompletionResponse(parsedBody);
      if (valid) {
        return {
          outcome: 'ok',
          endpointChecked: safePostEndpoint,
          verifiedBaseUrl: redactSecrets(base),
          statusCode: res.status,
          latencyMs,
        };
      }
      if (i + 1 < baseUrls.length) continue;
      return { outcome: 'failed', endpointChecked: safePostEndpoint, statusCode: res.status, latencyMs };
    }
    if (res.status === 400) {
      const parsedBody = await parseJsonResponseBody(res);
      if (isAcceptedProbeParamConstraint400(parsedBody)) {
        return {
          outcome: 'ok',
          endpointChecked: safePostEndpoint,
          verifiedBaseUrl: redactSecrets(base),
          statusCode: res.status,
          latencyMs,
        };
      }
      return { outcome: 'failed', endpointChecked: safePostEndpoint, statusCode: res.status, latencyMs };
    }
    if ((res.status === 404 || res.status === 405) && i + 1 < baseUrls.length) {
      continue;
    }
    return { outcome: 'failed', endpointChecked: safePostEndpoint, statusCode: res.status, latencyMs };
  }

  return {
    outcome: 'failed',
    endpointChecked: lastEndpoint,
    ...(lastStatus !== undefined ? { statusCode: lastStatus } : {}),
    latencyMs: Math.max(1, Date.now() - opts.started),
  };
}
