import {
  localModelByRuntime,
  resolveProviderAlias,
  type VerifyProviderKind,
} from '@leaf/platform/provider-descriptors';
import { defaultLocalProvider, normalizeOpenAiBaseUrl } from '../../../platform/src/index.ts';

export type GatewayVerifyProviderKind = VerifyProviderKind;

export function normalizeGatewayVerifyProviderKind(raw: unknown, parsedUrl: URL): GatewayVerifyProviderKind {
  const input = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  const resolved = input ? resolveProviderAlias('gatewayVerify', input) : undefined;
  if (resolved) return resolved;
  const host = parsedUrl.hostname.toLowerCase();
  if (host === 'anthropic.com' || host.endsWith('.anthropic.com')) return 'anthropic';
  if (host === 'openai.com' || host.endsWith('.openai.com')) return 'openai';
  return defaultLocalProvider(parsedUrl) ?? 'custom';
}

export interface GatewayProviderProbeTarget {
  readonly url: string;
  readonly baseUrl: string;
}

export function buildGatewayProviderProbeTargets(
  kind: GatewayVerifyProviderKind,
  rawBaseUrl: string,
  parsedUrl: URL,
): { candidateTargets: GatewayProviderProbeTarget[]; isGeminiOpenAiCompat: boolean } {
  let trimmed = rawBaseUrl;
  if (kind !== 'anthropic' && kind !== 'gemini') trimmed = normalizeOpenAiBaseUrl(trimmed);
  const isGeminiOpenAiCompat = kind === 'gemini' && /\/v1(?:alpha|beta)?\/openai$/i.test(trimmed);
  const local = kind === 'ollama' || kind === 'lmstudio' ? localModelByRuntime(kind === 'lmstudio' ? 'lm_studio' : kind) : undefined;
  if (kind === 'anthropic' || kind === 'lmstudio') {
    return {
      candidateTargets: [{
        url: trimmed.endsWith('/v1') ? `${trimmed}/models` : `${trimmed}/v1/models`,
        baseUrl: trimmed,
      }],
      isGeminiOpenAiCompat,
    };
  }
  if (isGeminiOpenAiCompat) {
    return { candidateTargets: [{ url: `${trimmed}/models`, baseUrl: trimmed }], isGeminiOpenAiCompat };
  }
  if (kind === 'gemini') {
    return {
      candidateTargets: [{
        url: /\/v1(?:alpha|beta)?$/i.test(trimmed) ? `${trimmed}/models` : `${trimmed}/v1beta/models`,
        baseUrl: trimmed,
      }],
      isGeminiOpenAiCompat,
    };
  }
  if (kind === 'ollama') {
    // The input shape determines the first request. Keep the native API first for
    // a bare Ollama origin and the OpenAI-compatible endpoint first for /v1.
    const nativePath = local?.modelsPath ?? '/api/tags';
    return {
      candidateTargets: trimmed.endsWith('/v1')
        ? [
            { url: `${trimmed}/models`, baseUrl: trimmed },
            { url: `${parsedUrl.origin}${nativePath}`, baseUrl: trimmed },
          ]
        : [
            { url: `${trimmed}${nativePath}`, baseUrl: trimmed },
            { url: `${trimmed}/v1/models`, baseUrl: `${trimmed}/v1` },
          ],
      isGeminiOpenAiCompat,
    };
  }
  const candidateTargets: GatewayProviderProbeTarget[] = [{ url: `${trimmed}/models`, baseUrl: trimmed }];
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.pathname === '/' && !parsed.search && !parsed.hash) {
      candidateTargets.push({ url: `${trimmed}/v1/models`, baseUrl: `${trimmed}/v1` });
    }
  } catch {
    // The caller validates the URL before constructing probe targets.
  }
  return { candidateTargets, isGeminiOpenAiCompat };
}

export function buildGatewayProviderProbeHeaders(
  kind: GatewayVerifyProviderKind,
  isGeminiOpenAiCompat: boolean,
  apiKey?: string,
): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (kind === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (apiKey) headers['x-api-key'] = apiKey;
  } else if (kind === 'gemini' && !isGeminiOpenAiCompat) {
    if (apiKey) headers['x-goog-api-key'] = apiKey;
  } else if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  return headers;
}
