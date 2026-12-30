import { isNonChatUtilityModel } from '../../../../node/src/index.ts';
import { createPinnedFetch, findBlockedProviderAddressReason } from '../../../../platform/src/index.ts';
import {
  localModelById,
  localModelByPlaceholder,
  localModelByPort,
  localModels,
} from '@leaf/platform/provider-descriptors';
import { makeHttpError, type RouteContext } from '../context.ts';
import { scanGatewayLocalTools, type GatewayLocalToolsScanner } from '../onboarding-local-tools.ts';
import { buildGatewayProviderProbeTargets } from '../onboarding-provider-verify.ts';
import { extractModelsFromProviderResponse, runProbeSsrfPreflight } from './probe-protocol.ts';
import type { VerifyProviderConnectivity } from './provider-probes.ts';
import { nonEmpty } from './validation.ts';

const DEFAULT_LOCAL_MODEL = localModels[0]!;
export const DEFAULT_LOCAL_PLACEHOLDER_KEY = DEFAULT_LOCAL_MODEL.aliasesByInput.placeholder[0]!;
const DEFERRED_LOOPBACK_PROBE_TIMEOUT_MS = 600;

export function isLocalOrPrivateProviderHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!.replace(/\.+$/, '');
  if (!host) return false;
  if (findBlockedProviderAddressReason(host)) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0:0:0:0:0:0:0:1') {
    return true;
  }
  if (
    host === 'host.docker.internal' ||
    host === 'gateway.docker.internal' ||
    host === 'host.containers.internal' ||
    host.endsWith('.local') ||
    host.endsWith('.lan') ||
    host.endsWith('.home.arpa') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const a = Number.parseInt(v4[1]!, 10);
    const b = Number.parseInt(v4[2]!, 10);
    const c = Number.parseInt(v4[3]!, 10);
    const d = Number.parseInt(v4[4]!, 10);
    if (a > 255 || b > 255 || c > 255 || d > 255) return false;
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (host.includes(':') && /^f[cd][0-9a-f]{0,2}:/i.test(host)) {
    return true;
  }
  if (!host.includes('.') && !host.includes(':')) {
    return true;
  }
  return false;
}

export function isKeylessLocalProviderTarget(
  rawBaseUrl: string | undefined | null,
  _providerHint?: string | null,
): boolean {
  if (!rawBaseUrl) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if (findBlockedProviderAddressReason(host)) return false;
  return isLocalOrPrivateProviderHost(host);
}

export async function probeDeferredLoopbackReadiness(
  baseUrl: string,
  slotKey: string | undefined,
  fetchImpl: typeof fetch | undefined,
): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return false;
  }
  const fetchFn = fetchImpl ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFERRED_LOOPBACK_PROBE_TIMEOUT_MS);
  timer.unref?.();
  try {
    const byPlaceholder = localModelByPlaceholder(slotKey);
    const byPort = localModelByPort(parsed.port);
    // Preserve precedence: unique non-default placeholders (e.g. `lm-studio`) win over port,
    // while default port matches win over the default keyless placeholder (`ollama`).
    const matchedLocal =
      (byPlaceholder && byPlaceholder.id !== DEFAULT_LOCAL_MODEL.id ? byPlaceholder : undefined) ??
      byPort ??
      byPlaceholder;
    const hasPlaceholderKey = byPlaceholder !== undefined;
    const probeUrl = matchedLocal
      ? `${parsed.origin}${matchedLocal.modelsPath}`
      : `${baseUrl.replace(/\/+$/, '')}/models`;
    const res = await fetchFn(probeUrl, {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'manual',
      signal: controller.signal,
    });
    if (!matchedLocal) {
      return true;
    }
    if (!hasPlaceholderKey && (res.status === 401 || res.status === 403)) {
      return true;
    }
    if (!res.ok) return false;
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const items = Array.isArray(body?.[matchedLocal.listKey]) ? (body![matchedLocal.listKey] as unknown[]) : [];
    return items.some(
      (m) =>
        m &&
        typeof m === 'object' &&
        typeof (m as Record<string, unknown>)[matchedLocal.modelField] === 'string' &&
        !isNonChatUtilityModel(((m as Record<string, unknown>)[matchedLocal.modelField] as string).trim()),
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverLoopbackLocalModel(
  baseUrl: string,
  fetchImpl?: typeof fetch,
  env?: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return undefined;
  }
  const preflight = await runProbeSsrfPreflight(parsed, Date.now() + 600, { fetchImpl, env });
  if (!preflight.ok) {
    if (preflight.kind === 'host_blocked' || preflight.kind === 'dns_blocked') {
      throw makeHttpError(400, 'BAD_REQUEST', `Local model discovery blocked (SSRF protection): ${preflight.reason}`);
    }
    return undefined;
  }
  await using transport = await createPinnedFetch(preflight.pin, fetchImpl, { env });
  const trimmed = baseUrl.replace(/\/+$/, '');
  const { candidateTargets } = buildGatewayProviderProbeTargets('openai', trimmed, parsed);
  const candidates = [...candidateTargets.map((t) => t.url), `${parsed.origin}${localModelById('ollama').modelsPath}`];
  for (const url of candidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 600);
    timer.unref?.();
    try {
      const res = await transport.fetchFn(url, {
        method: 'GET',
        headers: { accept: 'application/json' },
        redirect: 'manual',
        signal: controller.signal,
      });
      if (!res.ok) continue;
      const body = await res.json().catch(() => null);
      const firstModel = extractModelsFromProviderResponse(body, 'custom')[0];
      if (firstModel) return firstModel;
    } catch {
      // Best-effort loopback discovery only
    } finally {
      clearTimeout(timer);
    }
  }
  return undefined;
}

// Keep the fallback inside the inventory cache. Use the same DNS, redirect and
// model filtering rules as a manual provider check, without sending credentials.
export function onboardingScanner(
  ctx: RouteContext,
  verifyProviderConnectivity: VerifyProviderConnectivity,
): GatewayLocalToolsScanner {
  const scan = ctx.scanLocalOnboardingTools ?? scanGatewayLocalTools;
  const env = ctx.env ?? process.env;
  if (env.LEAF_CONTAINER_ISOLATED !== '1') return scan;
  return async opts => {
    const result = await scan(opts);
    const ollamaDesc = localModelById('ollama');
    const ollama = result.localModels.find(model => model.runtime === ollamaDesc.desktopRuntime);
    if (opts.skipLocalModels || !ollama || ollama.reachable) return result;
    const baseUrl = nonEmpty(env.LEAF_OLLAMA_BASE_URL) ?? `http://host.docker.internal:${ollamaDesc.port}`;
    const { payload } = await verifyProviderConnectivity({
      providerKind: 'ollama', baseUrl, env, fetchImpl: opts.fetchImpl, timeoutMs: opts.localModelTimeoutMs ?? 600,
    });
    if (!payload.reachable || !payload.models) return result;
    const host = { ...ollama, reachable: true, endpoint: baseUrl.replace(/\/+$/, ''), models: payload.models };
    return { ...result, localModels: result.localModels.map(model => model === ollama ? host : model) };
  };
}
