// Passive probes for local model HTTP endpoints (Ollama, LM Studio) and OS desktop capabilities.

import {
  localModels,
  type LocalModelDescriptor,
  type LocalModelId,
} from '@leaf/platform/provider-descriptors';
import { getEnvVar, resolveLoopbackBaseUrl } from '../platform-paths.ts';
import type {
  DesktopCapabilityDescriptor,
  FetchLike,
  LocalModelEndpointDiscovery,
  NodeScanOptions,
} from '../types.ts';

const MAX_LOCAL_MODEL_TIMEOUT_MS = 15_000;

const NON_CHAT_UTILITY_MODEL_RE =
  /(?:embedding|rerank|whisper|dall-e|gpt-image|moderation|all-minilm|(?:^|[-_/:.])(?:embed|bge|tts|transcribe|imagen)(?:$|[-_/:.\d]))/i;

/**
 * Returns true for non-chat utility models (Embedding / Rerank / TTS / Whisper / ASR /
 * Moderation / Image-gen) that must never be selected as the default chat model.
 */
export function isNonChatUtilityModel(modelId: string): boolean {
  const trimmed = modelId.trim();
  if (!trimmed) return false;
  return NON_CHAT_UTILITY_MODEL_RE.test(trimmed);
}

/**
 * Deduplicates, filters out non-chat utility models, and sorts chat-capable model IDs.
 */
export function filterChatCapableModels(models: readonly string[]): string[] {
  return [...new Set(models.map((m) => m.trim()).filter(Boolean))]
    .filter((m) => !isNonChatUtilityModel(m))
    .sort();
}

const LOCAL_MODEL_NET_ERROR_CODE_RE =
  /\b(ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|EACCES|EPERM)\b/;

function collectErrorChain(err: unknown): unknown[] {
  const chain: unknown[] = [];
  const queue: unknown[] = [err];
  const seen = new Set<unknown>();
  while (queue.length > 0 && chain.length < 12) {
    const cur = queue.shift();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    chain.push(cur);
    const rec = cur as { cause?: unknown; errors?: unknown };
    if (rec.cause !== undefined) queue.push(rec.cause);
    if (Array.isArray(rec.errors)) {
      for (const inner of rec.errors.slice(0, 4)) queue.push(inner);
    }
  }
  return chain;
}

function formatLocalModelProbeError(err: unknown, timedOut = false): string {
  if (timedOut) return 'timeout';
  if (err === null || err === undefined || typeof err !== 'object') {
    return typeof err === 'string'
      ? LOCAL_MODEL_NET_ERROR_CODE_RE.exec(err)?.[1] ?? 'unreachable'
      : 'unreachable';
  }
  const chain = collectErrorChain(err);
  for (const item of chain) {
    const rec = item as { code?: unknown };
    if (typeof rec.code === 'string') {
      const matched = LOCAL_MODEL_NET_ERROR_CODE_RE.exec(rec.code)?.[1];
      if (matched) return matched;
      if (/^UND_ERR_.*TIMEOUT$/i.test(rec.code) || rec.code === 'ABORT_ERR') return 'timeout';
    }
  }
  for (const item of chain) {
    const rec = item as { name?: unknown; message?: unknown };
    if (typeof rec.message === 'string') {
      const matched = LOCAL_MODEL_NET_ERROR_CODE_RE.exec(rec.message)?.[1];
      if (matched) return matched;
    }
    if (rec.name === 'AbortError' || rec.name === 'TimeoutError') return 'timeout';
  }
  for (const item of chain) {
    const rec = item as { name?: unknown; message?: unknown };
    if (typeof rec.message === 'string' && /\b(?:timed?\s*out|aborted)\b/i.test(rec.message)) {
      return 'timeout';
    }
    if (rec.name === 'SyntaxError') return 'invalid response';
  }
  return err instanceof Error ? 'connect failed' : 'unreachable';
}

async function probeLocalModelEndpoint(
  spec: LocalModelDescriptor,
  baseUrl: string,
  timeoutMs: number,
  fetchFn: FetchLike,
  now: () => number,
): Promise<LocalModelEndpointDiscovery> {
  const provider = spec.id;
  const started = now();
  const controller = new AbortController();
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    controller.abort();
    expired.reject(controller.signal.reason);
  }, timeoutMs);

  try {
    const url = `${baseUrl.replace(/\/+$/, '')}${spec.modelsPath}`;
    const res = await Promise.race([expired.promise, fetchFn(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    })]);
    const latencyMs = Math.max(0, now() - started);
    if (!res.ok) {
      return {
        provider,
        baseUrl,
        reachable: false,
        models: [],
        latencyMs,
        error: `HTTP ${res.status}`,
        tier: 'tier1Safe',
      };
    }
    const body = (await Promise.race([expired.promise, res.json()])) as Record<string, unknown>;
    const models: string[] = [];
    const rawList = body && typeof body === 'object' ? body[spec.listKey] : undefined;
    if (Array.isArray(rawList)) {
      for (const m of rawList) {
        if (m && typeof m === 'object' && typeof (m as Record<string, unknown>)[spec.modelField] === 'string') {
          models.push(((m as Record<string, unknown>)[spec.modelField] as string).trim());
        }
      }
    }
    return {
      provider,
      baseUrl,
      reachable: true,
      models: filterChatCapableModels(models),
      latencyMs,
      tier: 'tier1Safe',
    };
  } catch (err: unknown) {
    const latencyMs = Math.max(0, now() - started);
    return {
      provider,
      baseUrl,
      reachable: false,
      models: [],
      latencyMs,
      error: formatLocalModelProbeError(err, controller.signal.aborted),
      tier: 'tier1Safe',
    };
  } finally {
    clearTimeout(timer);
  }
}

function resolveLegacyLocalModelBaseUrlOverride(
  id: LocalModelId,
  opts: Pick<NodeScanOptions, 'ollamaBaseUrl' | 'lmStudioBaseUrl'>,
): string | undefined {
  switch (id) {
    case 'ollama':
      return opts.ollamaBaseUrl;
    case 'lmstudio':
      return opts.lmStudioBaseUrl;
  }
}

/**
 * (b) Passive short-timeout (<=400ms) probes for local model HTTP servers.
 */
export async function scanLocalModels(
  opts: Pick<
    NodeScanOptions,
    | 'env'
    | 'platform'
    | 'skipLocalModels'
    | 'localModelTimeoutMs'
    | 'fetchFn'
    | 'localModelBaseUrls'
    | 'ollamaBaseUrl'
    | 'lmStudioBaseUrl'
    | 'now'
  > = {},
): Promise<LocalModelEndpointDiscovery[]> {
  const platform = opts.platform ?? process.platform;
  const targets = localModels.map((spec) => {
    const hostEnv = opts.env ? getEnvVar(opts.env, spec.hostEnv, platform) : undefined;
    const baseUrl =
      opts.localModelBaseUrls?.[spec.id] ??
      resolveLegacyLocalModelBaseUrlOverride(spec.id, opts) ??
      resolveLoopbackBaseUrl(hostEnv, spec.defaultOrigin);
    return { spec, baseUrl };
  });

  if (opts.skipLocalModels) {
    return targets.map(({ spec, baseUrl }) => ({
      provider: spec.id,
      baseUrl,
      reachable: false,
      models: [],
      latencyMs: 0,
      error: 'skipped',
      tier: 'tier1Safe',
    }));
  }

  const timeoutMs = Math.max(25, Math.min(opts.localModelTimeoutMs ?? 350, MAX_LOCAL_MODEL_TIMEOUT_MS));
  const fetchFn: FetchLike = opts.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
  const now = opts.now ?? (() => Date.now());

  return Promise.all(
    targets.map(({ spec, baseUrl }) => probeLocalModelEndpoint(spec, baseUrl, timeoutMs, fetchFn, now)),
  );
}

/**
 * Passive OS desktop capability descriptor scan.
 */
export function scanDesktopCapabilities(
  opts: Pick<NodeScanOptions, 'platform' | 'env'> = {},
): DesktopCapabilityDescriptor[] {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const hasLinuxGui = Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);

  if (platform === 'darwin') {
    return [
      {
        id: 'desktop:screen-capture',
        label: 'macOS Screen Recording',
        platform,
        available: true,
        requiresPermission: true,
        tier: 'tier4DesktopControl',
        notes: 'Passive descriptor only; requires explicit Tier 4 opt-in and macOS TCC approval at runtime.',
      },
      {
        id: 'desktop:accessibility',
        label: 'macOS Accessibility / UI Automation',
        platform,
        available: true,
        requiresPermission: true,
        tier: 'tier4DesktopControl',
        notes: 'Passive descriptor only; requires explicit Tier 4 opt-in and Touch ID session gate.',
      },
      {
        id: 'desktop:clipboard',
        label: 'Desktop Clipboard Read/Write',
        platform,
        available: true,
        requiresPermission: false,
        tier: 'tier4DesktopControl',
      },
    ];
  }

  if (platform === 'win32') {
    return [
      {
        id: 'desktop:screen-capture',
        label: 'Windows Graphics Capture',
        platform,
        available: true,
        requiresPermission: true,
        tier: 'tier4DesktopControl',
        notes: 'Passive descriptor only; requires explicit Tier 4 opt-in and user confirmation at runtime.',
      },
      {
        id: 'desktop:ui-automation',
        label: 'Windows UI Automation',
        platform,
        available: true,
        requiresPermission: true,
        tier: 'tier4DesktopControl',
      },
      {
        id: 'desktop:clipboard',
        label: 'Desktop Clipboard Read/Write',
        platform,
        available: true,
        requiresPermission: false,
        tier: 'tier4DesktopControl',
      },
    ];
  }

  return [
    {
      id: 'desktop:gui-session',
      label: 'Linux Display Server (X11/Wayland)',
      platform,
      available: hasLinuxGui,
      requiresPermission: true,
      tier: 'tier4DesktopControl',
      notes: hasLinuxGui ? 'Display session detected via env.' : 'Headless environment (no DISPLAY/WAYLAND_DISPLAY).',
    },
  ];
}
