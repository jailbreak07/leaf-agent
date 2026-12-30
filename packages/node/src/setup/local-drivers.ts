// Official local-model HTTP drivers (Ollama, LM Studio) and Cursor desktop-app detector (D7 §4.1–§4.3).
// Enforces:
//   - Strict loopback-only endpoints (rejects non-loopback `candidate.endpoint` fail-closed).
//   - `redirect: 'manual'` fail-closed SSRF guard (blocks 3xx and `opaqueredirect`).
//   - Strict 1 MiB response size cap before JSON parsing.
//   - Cursor desktop app alone strictly reports `unsupported` (`NO_SUPPORTED_CLI_INTERFACE`).
//   - Ollama/LM Studio with 0 models strictly reports `needs_selection` (`NO_LOCAL_MODELS`).
//   - Zero third-party credential file reads, zero paid inference during discover/inspect.

import { defaultDrivers, localModels, type LocalModelDescriptor } from '@leaf/platform/provider-descriptors';
import { readTurnUsage } from '../protocol.ts';
import { redactSecrets } from '../../../platform/src/index.ts';
import {
  discoverOllamaCliBinary,
  getEnvVar,
  joinPathForHost,
  parseStrictLoopbackBaseUrl,
  resolveLoopbackBaseUrl,
  resolvePlatformScanEnv,
  resolvePlatformUserDirs,
} from '../scan/platform-paths.ts';
import type { FetchLike } from '../scan/types.ts';
import type {
  DiscoveryContext,
  RuntimeCandidate,
  RuntimeDriver,
  RuntimeEvidence,
  TurnEvent,
  TurnRequest,
} from './types.ts';

const DEFAULT_LOCAL_HTTP_TIMEOUT_MS = 400;
export const MAX_LOCAL_HTTP_RESPONSE_BYTES = 1_048_576; // 1 MiB hard cap

export interface LocalDriverDeps {
  readonly buildContext: (partial?: Partial<DiscoveryContext>) => DiscoveryContext;
  readonly defaultPathExists: (filePath: string) => boolean;
  readonly lookupBinary: (binaryName: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
}

type DesktopAppDriverDescriptor = Extract<(typeof defaultDrivers)[number], { readonly kind: 'desktop_app' }>;
type LocalModelInvokeStrategy = LocalModelDescriptor['invokeStrategy'];

const SUPPORTED_SETUP_DRIVER_IDS = defaultDrivers
  .filter((driver) => driver.kind !== 'desktop_app')
  .map((driver) => driver.id);

function formatOrList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  if (items.length === 2) return `${items[0]} or ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, or ${items[items.length - 1]}`;
}

interface ExtendedFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly type?: string;
  readonly headers?: { get?: (name: string) => string | null };
  readonly body?: {
    getReader?: () => { read: () => Promise<{ done: boolean; value?: Uint8Array }>; cancel?: () => Promise<void> };
    cancel?: () => Promise<void>;
  } | null;
  text?: () => Promise<string>;
  json: () => Promise<unknown>;
}

async function readBoundedJson(
  res: ExtendedFetchResponse,
  maxBytes: number,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; error: string }> {
  const rawContentLength = res.headers?.get?.('content-length');
  if (rawContentLength) {
    const declared = Number.parseInt(rawContentLength.trim(), 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel?.().catch(() => {});
      return { ok: false, error: 'RESPONSE_TOO_LARGE' };
    }
  }

  let parsed: unknown;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel?.().catch(() => {});
            return { ok: false, error: 'RESPONSE_TOO_LARGE' };
          }
          chunks.push(value);
        }
      }
    } finally {
      await reader.cancel?.().catch(() => {});
    }
    const text = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8');
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, error: 'INVALID_JSON' };
    }
  } else if (typeof res.text === 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return { ok: false, error: 'RESPONSE_TOO_LARGE' };
    }
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, error: 'INVALID_JSON' };
    }
  } else {
    parsed = await res.json();
    try {
      if (Buffer.byteLength(JSON.stringify(parsed), 'utf8') > maxBytes) {
        return { ok: false, error: 'RESPONSE_TOO_LARGE' };
      }
    } catch {
      return { ok: false, error: 'INVALID_JSON' };
    }
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: 'INVALID_JSON' };
  }
  return { ok: true, body: parsed as Record<string, unknown> };
}

async function fetchLoopbackJson(
  url: string,
  timeoutMs: number,
  fetchFn: FetchLike,
  parentSignal?: AbortSignal,
  init: { method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<
  | { ok: true; status: number; body: Record<string, unknown> }
  | { ok: false; status?: number; timedOut?: boolean; error: string }
> {
  const controller = new AbortController();
  const onParentAbort = (): void => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      return { ok: false, timedOut: true, error: 'aborted' };
    }
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), Math.max(25, timeoutMs));
  timer.unref?.();

  try {
    const res = (await fetchFn(url, {
      method: init.method ?? 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        ...(init.headers ?? {}),
      },
      ...(init.body !== undefined ? { body: init.body } : {}),
    })) as ExtendedFetchResponse;

    // B1 fail-closed SSRF defense: NEVER follow redirects off loopback
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel?.().catch(() => {});
      return { ok: false, status: res.status, error: 'REDIRECT_BLOCKED' };
    }
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }

    const bounded = await readBoundedJson(res, MAX_LOCAL_HTTP_RESPONSE_BYTES);
    if (!bounded.ok) {
      return { ok: false, status: res.status, error: bounded.error };
    }
    return { ok: true, status: res.status, body: bounded.body };
  } catch (err: unknown) {
    const timedOut = controller.signal.aborted || Boolean(parentSignal?.aborted);
    return {
      ok: false,
      timedOut,
      error: timedOut ? 'timeout' : err instanceof Error ? err.message : 'unreachable',
    };
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

function validateCandidateLoopbackEndpoint(
  candidateEndpoint: string | undefined,
  envHost: string | undefined,
  fallback: string,
): { ok: true; baseUrl: string } | { ok: false; raw: string } {
  if (candidateEndpoint !== undefined) {
    const strict = parseStrictLoopbackBaseUrl(candidateEndpoint);
    if (!strict) return { ok: false, raw: candidateEndpoint };
    return { ok: true, baseUrl: strict };
  }
  return { ok: true, baseUrl: resolveLoopbackBaseUrl(envHost, fallback) };
}

function extractSortedModelIds(
  body: Record<string, unknown>,
  listKey: 'models' | 'data',
  fieldKey: 'name' | 'id',
): string[] {
  const list = body[listKey];
  if (!Array.isArray(list)) return [];
  const models: string[] = [];
  for (const item of list) {
    if (item && typeof item === 'object' && typeof (item as Record<string, unknown>)[fieldKey] === 'string') {
      const value = ((item as Record<string, unknown>)[fieldKey] as string).trim();
      if (value) models.push(value);
    }
  }
  return [...new Set(models)].sort();
}

interface LocalModelRuntimeStrategy {
  readonly discoverBinary?: (env: NodeJS.ProcessEnv, homeDir: string, platform: NodeJS.Platform) => string | null;
  readonly includeReachableMeta?: boolean;
  readonly fetchVersion?: (baseUrl: string, timeoutMs: number, fetchFn: FetchLike, signal?: AbortSignal) => Promise<string | undefined>;
  readonly invalidEndpointAction: (descriptor: LocalModelDescriptor) => string;
  readonly unreachableAction: (descriptor: LocalModelDescriptor) => string;
  readonly noModelsInspectAction: (descriptor: LocalModelDescriptor) => string;
  readonly noModelsExecuteMessage: (descriptor: LocalModelDescriptor) => string;
  readonly emptyResponseMessage: (descriptor: LocalModelDescriptor) => string;
  readonly invoke: (
    baseUrl: string,
    model: string,
    prompt: string,
    timeoutMs: number,
    fetchFn: FetchLike,
    signal: AbortSignal,
  ) => Promise<Awaited<ReturnType<typeof fetchLoopbackJson>>>;
  readonly extractText: (body: Record<string, unknown>) => string;
  readonly extractUsage: (body: Record<string, unknown>) => ReturnType<typeof readTurnUsage>;
}

function createLocalHttpModelDriver(
  descriptor: LocalModelDescriptor,
  strategy: LocalModelRuntimeStrategy,
  deps: LocalDriverDeps,
): RuntimeDriver {
  return {
    id: descriptor.id,
    label: descriptor.label,
    kind: descriptor.kind,
    sandboxModes: descriptor.sandboxModes,

    async discover(context: DiscoveryContext): Promise<RuntimeCandidate[]> {
      const effectiveEnv = resolvePlatformScanEnv(context.env, context.homeDir, context.platform);
      const binaryPath = strategy.discoverBinary?.(effectiveEnv, context.homeDir, context.platform) ?? null;
      const baseUrl = resolveLoopbackBaseUrl(
        getEnvVar(effectiveEnv, descriptor.hostEnv, context.platform),
        descriptor.defaultOrigin,
      );
      const fetchFn = context.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
      const probe = await fetchLoopbackJson(
        `${baseUrl}${descriptor.modelsPath}`,
        Math.min(context.timeoutMs, DEFAULT_LOCAL_HTTP_TIMEOUT_MS),
        fetchFn,
        context.signal,
      );

      if (!binaryPath && !probe.ok) return [];

      return [
        {
          runtimeId: descriptor.id,
          label: descriptor.label,
          kind: descriptor.kind,
          ...(binaryPath ? { binaryPath } : {}),
          endpoint: baseUrl,
          models: probe.ok ? extractSortedModelIds(probe.body, descriptor.listKey, descriptor.modelField) : [],
          ...(strategy.includeReachableMeta ? { metadata: { reachable: probe.ok } } : {}),
        },
      ];
    },

    async inspect(candidate: RuntimeCandidate, rawContext?: DiscoveryContext): Promise<RuntimeEvidence> {
      const ctx = deps.buildContext(rawContext);
      const checkedAt = (ctx.now ?? Date.now)();
      const baseEvidence = {
        runtimeId: descriptor.id,
        label: descriptor.label,
        kind: descriptor.kind,
        ...(strategy.discoverBinary ? { binaryPath: candidate.binaryPath } : {}),
        checkedAt,
        inference: 'untested' as const,
      };
      const endpointCheck = validateCandidateLoopbackEndpoint(
        candidate.endpoint,
        getEnvVar(ctx.env, descriptor.hostEnv, ctx.platform),
        descriptor.defaultOrigin,
      );
      if (!endpointCheck.ok) {
        return {
          ...baseEvidence,
          models: [],
          state: 'unavailable',
          reasonCode: 'INVALID_ENDPOINT',
          nextAction: strategy.invalidEndpointAction(descriptor),
        };
      }
      const baseUrl = endpointCheck.baseUrl;
      const fetchFn = ctx.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
      const timeoutMs = Math.min(ctx.timeoutMs, DEFAULT_LOCAL_HTTP_TIMEOUT_MS);
      const probe = await fetchLoopbackJson(`${baseUrl}${descriptor.modelsPath}`, timeoutMs, fetchFn, ctx.signal);

      if (!probe.ok) {
        const reasonCode =
          probe.error === 'REDIRECT_BLOCKED' || probe.error === 'RESPONSE_TOO_LARGE'
            ? probe.error
            : probe.timedOut
              ? 'INSPECT_TIMEOUT'
              : 'LOCAL_SERVICE_UNREACHABLE';
        return {
          ...baseEvidence,
          endpoint: baseUrl,
          models: [],
          state: 'unavailable',
          reasonCode,
          nextAction: strategy.unreachableAction(descriptor),
        };
      }

      const uniqueModels = extractSortedModelIds(probe.body, descriptor.listKey, descriptor.modelField);
      const version = await strategy.fetchVersion?.(baseUrl, timeoutMs, fetchFn, ctx.signal);

      if (uniqueModels.length === 0) {
        return {
          ...baseEvidence,
          endpoint: baseUrl,
          ...(version ? { version } : {}),
          models: [],
          state: 'needs_selection',
          reasonCode: 'NO_LOCAL_MODELS',
          nextAction: strategy.noModelsInspectAction(descriptor),
        };
      }

      return {
        ...baseEvidence,
        endpoint: baseUrl,
        ...(version ? { version } : {}),
        models: uniqueModels,
        state: 'unverified',
        nextAction: `Run \`leaf doctor --verify-inference\` or send your first message to verify ${descriptor.label}.`,
      };
    },

    async *execute(
      request: TurnRequest,
      signal: AbortSignal,
      rawContext?: Partial<DiscoveryContext>,
    ): AsyncIterable<TurnEvent> {
      const ctx = deps.buildContext(rawContext);
      const now = ctx.now ?? (() => Date.now());
      const startedAt = now();
      const baseUrl = resolveLoopbackBaseUrl(
        getEnvVar(ctx.env, descriptor.hostEnv, ctx.platform),
        descriptor.defaultOrigin,
      );
      const fetchFn = ctx.fetchFn ?? (globalThis.fetch as unknown as FetchLike);

      let model = request.model?.trim();
      if (!model) {
        const candidates = await this.discover({ ...ctx, signal });
        model = candidates[0]?.models?.[0];
      }
      if (!model) {
        yield {
          type: 'error',
          code: 'NO_LOCAL_MODELS',
          message: strategy.noModelsExecuteMessage(descriptor),
          timestamp: now(),
        };
        return;
      }

      yield { type: 'started', runtimeId: descriptor.id, model, timestamp: startedAt };

      const timeoutMs = Math.max(50, request.timeoutMs ?? ctx.timeoutMs);
      const res = await strategy.invoke(baseUrl, model, request.prompt, timeoutMs, fetchFn, signal);

      const finishedAt = now();
      if (!res.ok) {
        const code =
          res.timedOut || signal.aborted
            ? 'VERIFY_TIMEOUT'
            : res.error === 'REDIRECT_BLOCKED' || res.error === 'RESPONSE_TOO_LARGE'
              ? res.error
              : 'INFERENCE_FAILED';
        yield {
          type: 'error',
          code,
          message: redactSecrets(res.error),
          timestamp: finishedAt,
        };
        return;
      }

      const text = strategy.extractText(res.body);
      if (!text) {
        yield {
          type: 'error',
          code: 'EMPTY_INFERENCE_RESPONSE',
          message: strategy.emptyResponseMessage(descriptor),
          timestamp: finishedAt,
        };
        return;
      }

      yield { type: 'delta', text, timestamp: finishedAt };
      yield {
        type: 'completed',
        text,
        runtimeId: descriptor.id,
        model,
        usage: strategy.extractUsage(res.body),
        latencyMs: Math.max(0, finishedAt - startedAt),
        timestamp: finishedAt,
      };
    },
  };
}

function extractLmStudioText(body: Record<string, unknown>): string {
  if (typeof body.response === 'string' && body.response.trim()) {
    return body.response.trim();
  }
  if (typeof body.content === 'string' && body.content.trim()) {
    return body.content.trim();
  }
  if (Array.isArray(body.output)) {
    const parts: string[] = [];
    for (const item of body.output) {
      if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).content === 'string') {
        parts.push(((item as Record<string, unknown>).content as string).trim());
      }
    }
    const joined = parts.filter(Boolean).join('\n');
    if (joined) return joined;
  }
  if (Array.isArray(body.choices) && body.choices.length > 0) {
    const first = body.choices[0] as Record<string, unknown> | undefined;
    if (typeof first?.text === 'string' && first.text.trim()) {
      return first.text.trim();
    }
    const msg = first?.message as Record<string, unknown> | undefined;
    if (typeof msg?.content === 'string' && msg.content.trim()) {
      return msg.content.trim();
    }
  }
  return '';
}

const LOCAL_MODEL_STRATEGIES: Readonly<Record<LocalModelInvokeStrategy, LocalModelRuntimeStrategy>> = {
  ollama: {
    discoverBinary: discoverOllamaCliBinary,
    includeReachableMeta: true,
    async fetchVersion(baseUrl, timeoutMs, fetchFn, signal) {
      const verRes = await fetchLoopbackJson(`${baseUrl}/api/version`, timeoutMs, fetchFn, signal);
      return verRes.ok && typeof verRes.body.version === 'string' ? verRes.body.version.trim() : undefined;
    },
    invalidEndpointAction: (descriptor) => `${descriptor.label} endpoint must be a loopback address (127.0.0.1, localhost, or ::1).`,
    unreachableAction: () => 'Start Ollama (`ollama serve`) and ensure at least one local model is pulled (`ollama pull <model>`).',
    noModelsInspectAction: () => 'Ollama has 0 pulled models. Pull a model (e.g. `ollama pull llama3.2`) before verifying inference.',
    noModelsExecuteMessage: (descriptor) => `${descriptor.label} has no pulled local models available for inference.`,
    emptyResponseMessage: (descriptor) => `${descriptor.label} returned an empty inference response.`,
    invoke: (baseUrl, model, prompt, timeoutMs, fetchFn, signal) =>
      fetchLoopbackJson(`${baseUrl}/api/generate`, timeoutMs, fetchFn, signal, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, prompt, stream: false }),
      }),
    extractText: (body) => (typeof body.response === 'string' ? body.response.trim() : ''),
    extractUsage: (body) => readTurnUsage({ inputTokens: body.prompt_eval_count, contextTokens: body.prompt_eval_count, outputTokens: body.eval_count }),
  },
  lmstudio: {
    invalidEndpointAction: (descriptor) => `${descriptor.label} endpoint must be a loopback address (127.0.0.1, localhost, or ::1).`,
    unreachableAction: (descriptor) => `Start the ${descriptor.label} local server (\`${descriptor.defaultOrigin}\`) and load a model.`,
    noModelsInspectAction: (descriptor) => `Load a local model in ${descriptor.label} before verifying inference.`,
    noModelsExecuteMessage: (descriptor) => `${descriptor.label} has no loaded local models available for inference.`,
    emptyResponseMessage: (descriptor) => `${descriptor.label} returned an empty inference response.`,
    async invoke(baseUrl, model, prompt, timeoutMs, fetchFn, signal) {
      // Use LM Studio native REST endpoint `/api/v1/chat`, falling back to `/v1/completions`
      // on older LM Studio 0.2.x servers (keeps packages/node compliant with Ratchet (a)).
      let res = await fetchLoopbackJson(`${baseUrl}/api/v1/chat`, timeoutMs, fetchFn, signal, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input: prompt, stream: false }),
      });
      if (!res.ok && (res.status === 404 || res.status === 405)) {
        res = await fetchLoopbackJson(`${baseUrl}/v1/completions`, timeoutMs, fetchFn, signal, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, prompt, stream: false }),
        });
      }
      return res;
    },
    extractText: extractLmStudioText,
    extractUsage: (body) => {
      const counts = body.usage as Record<string, unknown> | undefined;
      const details = counts?.prompt_tokens_details as Record<string, unknown> | undefined;
      return readTurnUsage({
        inputTokens: counts?.prompt_tokens,
        contextTokens: counts?.prompt_tokens,
        outputTokens: counts?.completion_tokens,
        cacheReadTokens: details?.cached_tokens,
        inputTokensIncludesCache: true,
      });
    },
  },
};

export function createLocalModelDriver(
  descriptor: LocalModelDescriptor,
  deps: LocalDriverDeps,
): RuntimeDriver {
  return createLocalHttpModelDriver(descriptor, LOCAL_MODEL_STRATEGIES[descriptor.invokeStrategy], deps);
}

export function createOllamaDriver(deps: LocalDriverDeps): RuntimeDriver {
  const descriptor = localModels.find((entry) => entry.id === 'ollama')!;
  return createLocalModelDriver(descriptor, deps);
}

export function createLmStudioDriver(deps: LocalDriverDeps): RuntimeDriver {
  const descriptor = localModels.find((entry) => entry.id === 'lmstudio')!;
  return createLocalModelDriver(descriptor, deps);
}

const DEFAULT_CURSOR_DESCRIPTOR: DesktopAppDriverDescriptor = defaultDrivers.find(
  (driver): driver is DesktopAppDriverDescriptor => driver.kind === 'desktop_app' && driver.id === 'cursor',
)!;

export function createCursorDriver(
  deps: LocalDriverDeps,
  descriptor: DesktopAppDriverDescriptor = DEFAULT_CURSOR_DESCRIPTOR,
): RuntimeDriver {
  return {
    id: descriptor.id,
    label: descriptor.label,
    kind: descriptor.kind,

    async discover(context: DiscoveryContext): Promise<RuntimeCandidate[]> {
      const effectiveEnv = resolvePlatformScanEnv(context.env, context.homeDir, context.platform);
      const dirs = resolvePlatformUserDirs(context.homeDir, effectiveEnv, context.platform);
      const hasCustomPathExists = context.pathExists !== undefined;
      const exists = context.pathExists ?? deps.defaultPathExists;
      const rawPath = getEnvVar(context.env, 'PATH', context.platform) ?? '';
      const hasSystemPath = rawPath.split(context.platform === 'win32' ? ';' : ':').some((d) => {
        const t = d.trim();
        return t === '/usr/bin' || t === '/bin';
      });

      const appPaths: string[] = [];
      if (context.platform === 'darwin') {
        appPaths.push(joinPathForHost(context.homeDir, 'Applications', 'Cursor.app'));
        if (hasCustomPathExists || hasSystemPath) appPaths.push('/Applications/Cursor.app');
      } else if (context.platform === 'win32') {
        appPaths.push(joinPathForHost(dirs.localAppData, 'Programs', 'cursor', 'Cursor.exe'));
        const pf = getEnvVar(effectiveEnv, 'ProgramFiles', 'win32')?.trim();
        if (pf) appPaths.push(joinPathForHost(pf, 'Cursor', 'Cursor.exe'));
      } else {
        appPaths.push(joinPathForHost(context.homeDir, '.local', 'share', 'applications', 'cursor.desktop'));
        if (hasCustomPathExists || hasSystemPath) appPaths.push('/usr/share/applications/cursor.desktop');
      }

      const foundApp = appPaths.find((p) => exists(p));
      const foundBin = deps.lookupBinary(descriptor.binaryName, effectiveEnv, context.platform);
      if (!foundApp && !foundBin) return [];

      return [
        {
          runtimeId: descriptor.id,
          label: descriptor.label,
          kind: descriptor.kind,
          ...(foundApp ? { appPath: foundApp } : {}),
          ...(foundBin ? { binaryPath: foundBin } : {}),
        },
      ];
    },

    async inspect(candidate: RuntimeCandidate, rawContext?: DiscoveryContext): Promise<RuntimeEvidence> {
      const ctx = deps.buildContext(rawContext);
      const checkedAt = (ctx.now ?? Date.now)();
      return {
        runtimeId: descriptor.id,
        label: descriptor.label,
        kind: descriptor.kind,
        ...(candidate.binaryPath ? { binaryPath: candidate.binaryPath } : {}),
        state: 'unsupported',
        checkedAt,
        inference: 'untested',
        reasonCode: 'NO_SUPPORTED_CLI_INTERFACE',
        nextAction:
          `${descriptor.label} desktop app alone does not expose a supported delegated model CLI/API interface. Select a supported runtime (${formatOrList(SUPPORTED_SETUP_DRIVER_IDS)}).`,
      };
    },

    async *execute(
      _request: TurnRequest,
      _signal: AbortSignal,
      rawContext?: Partial<DiscoveryContext>,
    ): AsyncIterable<TurnEvent> {
      const now = rawContext?.now ?? (() => Date.now());
      yield {
        type: 'error',
        code: 'NO_SUPPORTED_CLI_INTERFACE',
        message: `${descriptor.label} desktop app does not provide a supported non-interactive model delegation interface.`,
        timestamp: now(),
      };
    },
  };
}
