// Official local-model HTTP drivers (Ollama, LM Studio) and Cursor desktop-app detector (D7 §4.1–§4.3).
// Enforces:
//   - Strict loopback-only endpoints (rejects non-loopback `candidate.endpoint` fail-closed).
//   - `redirect: 'manual'` fail-closed SSRF guard (blocks 3xx and `opaqueredirect`).
//   - Strict 1 MiB response size cap before JSON parsing.
//   - Cursor desktop app alone strictly reports `unsupported` (`NO_SUPPORTED_CLI_INTERFACE`).
//   - Ollama/LM Studio with 0 models strictly reports `needs_selection` (`NO_LOCAL_MODELS`).
//   - Zero third-party credential file reads, zero paid inference during discover/inspect.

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

interface LocalDriverDeps {
  readonly buildContext: (partial?: Partial<DiscoveryContext>) => DiscoveryContext;
  readonly defaultPathExists: (filePath: string) => boolean;
  readonly lookupBinary: (binaryName: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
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

interface LocalHttpModelDriverSpec {
  readonly id: 'ollama' | 'lmstudio';
  readonly label: string;
  readonly hostEnvVar: string;
  readonly defaultBaseUrl: string;
  readonly modelsPath: string;
  readonly listKey: 'models' | 'data';
  readonly modelField: 'name' | 'id';
  readonly discoverBinary?: (env: NodeJS.ProcessEnv, homeDir: string, platform: NodeJS.Platform) => string | null;
  readonly includeReachableMeta?: boolean;
  readonly fetchVersion?: (baseUrl: string, timeoutMs: number, fetchFn: FetchLike, signal?: AbortSignal) => Promise<string | undefined>;
  readonly invalidEndpointAction: string;
  readonly unreachableAction: string;
  readonly noModelsInspectAction: string;
  readonly noModelsExecuteMessage: string;
  readonly emptyResponseMessage: string;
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

function createLocalHttpModelDriver(spec: LocalHttpModelDriverSpec, deps: LocalDriverDeps): RuntimeDriver {
  return {
    id: spec.id,
    label: spec.label,
    kind: 'local_model',
    sandboxModes: ['read_only'],

    async discover(context: DiscoveryContext): Promise<RuntimeCandidate[]> {
      const effectiveEnv = resolvePlatformScanEnv(context.env, context.homeDir, context.platform);
      const binaryPath = spec.discoverBinary?.(effectiveEnv, context.homeDir, context.platform) ?? null;
      const baseUrl = resolveLoopbackBaseUrl(
        getEnvVar(effectiveEnv, spec.hostEnvVar, context.platform),
        spec.defaultBaseUrl,
      );
      const fetchFn = context.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
      const probe = await fetchLoopbackJson(
        `${baseUrl}${spec.modelsPath}`,
        Math.min(context.timeoutMs, DEFAULT_LOCAL_HTTP_TIMEOUT_MS),
        fetchFn,
        context.signal,
      );

      if (!binaryPath && !probe.ok) return [];

      return [
        {
          runtimeId: spec.id,
          label: spec.label,
          kind: 'local_model',
          ...(binaryPath ? { binaryPath } : {}),
          endpoint: baseUrl,
          models: probe.ok ? extractSortedModelIds(probe.body, spec.listKey, spec.modelField) : [],
          ...(spec.includeReachableMeta ? { metadata: { reachable: probe.ok } } : {}),
        },
      ];
    },

    async inspect(candidate: RuntimeCandidate, rawContext?: DiscoveryContext): Promise<RuntimeEvidence> {
      const ctx = deps.buildContext(rawContext);
      const checkedAt = (ctx.now ?? Date.now)();
      const baseEvidence = {
        runtimeId: spec.id,
        label: spec.label,
        kind: 'local_model' as const,
        ...(spec.discoverBinary ? { binaryPath: candidate.binaryPath } : {}),
        checkedAt,
        inference: 'untested' as const,
      };
      const endpointCheck = validateCandidateLoopbackEndpoint(
        candidate.endpoint,
        getEnvVar(ctx.env, spec.hostEnvVar, ctx.platform),
        spec.defaultBaseUrl,
      );
      if (!endpointCheck.ok) {
        return {
          ...baseEvidence,
          models: [],
          state: 'unavailable',
          reasonCode: 'INVALID_ENDPOINT',
          nextAction: spec.invalidEndpointAction,
        };
      }
      const baseUrl = endpointCheck.baseUrl;
      const fetchFn = ctx.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
      const timeoutMs = Math.min(ctx.timeoutMs, DEFAULT_LOCAL_HTTP_TIMEOUT_MS);
      const probe = await fetchLoopbackJson(`${baseUrl}${spec.modelsPath}`, timeoutMs, fetchFn, ctx.signal);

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
          nextAction: spec.unreachableAction,
        };
      }

      const uniqueModels = extractSortedModelIds(probe.body, spec.listKey, spec.modelField);
      const version = await spec.fetchVersion?.(baseUrl, timeoutMs, fetchFn, ctx.signal);

      if (uniqueModels.length === 0) {
        return {
          ...baseEvidence,
          endpoint: baseUrl,
          ...(version ? { version } : {}),
          models: [],
          state: 'needs_selection',
          reasonCode: 'NO_LOCAL_MODELS',
          nextAction: spec.noModelsInspectAction,
        };
      }

      return {
        ...baseEvidence,
        endpoint: baseUrl,
        ...(version ? { version } : {}),
        models: uniqueModels,
        state: 'unverified',
        nextAction: `Run \`leaf doctor --verify-inference\` or send your first message to verify ${spec.label}.`,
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
        getEnvVar(ctx.env, spec.hostEnvVar, ctx.platform),
        spec.defaultBaseUrl,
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
          message: spec.noModelsExecuteMessage,
          timestamp: now(),
        };
        return;
      }

      yield { type: 'started', runtimeId: spec.id, model, timestamp: startedAt };

      const timeoutMs = Math.max(50, request.timeoutMs ?? ctx.timeoutMs);
      const res = await spec.invoke(baseUrl, model, request.prompt, timeoutMs, fetchFn, signal);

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

      const text = spec.extractText(res.body);
      if (!text) {
        yield {
          type: 'error',
          code: 'EMPTY_INFERENCE_RESPONSE',
          message: spec.emptyResponseMessage,
          timestamp: finishedAt,
        };
        return;
      }

      yield { type: 'delta', text, timestamp: finishedAt };
      yield {
        type: 'completed',
        text,
        runtimeId: spec.id,
        model,
        usage: spec.extractUsage(res.body),
        latencyMs: Math.max(0, finishedAt - startedAt),
        timestamp: finishedAt,
      };
    },
  };
}

export function createOllamaDriver(deps: LocalDriverDeps): RuntimeDriver {
  return createLocalHttpModelDriver(
    {
      id: 'ollama',
      label: 'Ollama',
      hostEnvVar: 'OLLAMA_HOST',
      defaultBaseUrl: 'http://127.0.0.1:11434',
      modelsPath: '/api/tags',
      listKey: 'models',
      modelField: 'name',
      discoverBinary: discoverOllamaCliBinary,
      includeReachableMeta: true,
      async fetchVersion(baseUrl, timeoutMs, fetchFn, signal) {
        const verRes = await fetchLoopbackJson(`${baseUrl}/api/version`, timeoutMs, fetchFn, signal);
        return verRes.ok && typeof verRes.body.version === 'string' ? verRes.body.version.trim() : undefined;
      },
      invalidEndpointAction: 'Ollama endpoint must be a loopback address (127.0.0.1, localhost, or ::1).',
      unreachableAction: 'Start Ollama (`ollama serve`) and ensure at least one local model is pulled (`ollama pull <model>`).',
      noModelsInspectAction: 'Ollama has 0 pulled models. Pull a model (e.g. `ollama pull llama3.2`) before verifying inference.',
      noModelsExecuteMessage: 'Ollama has no pulled local models available for inference.',
      emptyResponseMessage: 'Ollama returned an empty inference response.',
      invoke: (baseUrl, model, prompt, timeoutMs, fetchFn, signal) =>
        fetchLoopbackJson(`${baseUrl}/api/generate`, timeoutMs, fetchFn, signal, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, prompt, stream: false }),
        }),
      extractText: (body) => (typeof body.response === 'string' ? body.response.trim() : ''),
      extractUsage: (body) => readTurnUsage({ inputTokens: body.prompt_eval_count, contextTokens: body.prompt_eval_count, outputTokens: body.eval_count }),
    },
    deps,
  );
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

export function createLmStudioDriver(deps: LocalDriverDeps): RuntimeDriver {
  return createLocalHttpModelDriver(
    {
      id: 'lmstudio',
      label: 'LM Studio',
      hostEnvVar: 'LMSTUDIO_HOST',
      defaultBaseUrl: 'http://127.0.0.1:1234',
      modelsPath: '/v1/models',
      listKey: 'data',
      modelField: 'id',
      invalidEndpointAction: 'LM Studio endpoint must be a loopback address (127.0.0.1, localhost, or ::1).',
      unreachableAction: 'Start the LM Studio local server (`http://127.0.0.1:1234`) and load a model.',
      noModelsInspectAction: 'Load a local model in LM Studio before verifying inference.',
      noModelsExecuteMessage: 'LM Studio has no loaded local models available for inference.',
      emptyResponseMessage: 'LM Studio returned an empty inference response.',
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
    deps,
  );
}

export function createCursorDriver(deps: LocalDriverDeps): RuntimeDriver {
  return {
    id: 'cursor',
    label: 'Cursor',
    kind: 'desktop_app',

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
      const foundBin = deps.lookupBinary('cursor', effectiveEnv, context.platform);
      if (!foundApp && !foundBin) return [];

      return [
        {
          runtimeId: 'cursor',
          label: 'Cursor',
          kind: 'desktop_app',
          ...(foundApp ? { appPath: foundApp } : {}),
          ...(foundBin ? { binaryPath: foundBin } : {}),
        },
      ];
    },

    async inspect(candidate: RuntimeCandidate, rawContext?: DiscoveryContext): Promise<RuntimeEvidence> {
      const ctx = deps.buildContext(rawContext);
      const checkedAt = (ctx.now ?? Date.now)();
      return {
        runtimeId: 'cursor',
        label: 'Cursor',
        kind: 'desktop_app',
        ...(candidate.binaryPath ? { binaryPath: candidate.binaryPath } : {}),
        state: 'unsupported',
        checkedAt,
        inference: 'untested',
        reasonCode: 'NO_SUPPORTED_CLI_INTERFACE',
        nextAction:
          'Cursor desktop app alone does not expose a supported delegated model CLI/API interface. Select a supported runtime (claude, codex, gemini, agy, ollama, or lmstudio).',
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
        message: 'Cursor desktop app does not provide a supported non-interactive model delegation interface.',
        timestamp: now(),
      };
    },
  };
}
