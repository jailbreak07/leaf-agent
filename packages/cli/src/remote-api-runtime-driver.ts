// Keep the runner dependency in the CLI. Credentials and provider selection
// belong to the executing node, never the Hub's assignment or CAS manifest.
// This driver is intentionally one provider.generate call with no tools. The
// desktop runner owns multi-step OAR turns and their durable settlement.
import { EventEmitter, on } from 'node:events';
import {
  createModelProvider,
  normalizeReasoningEffort,
  type ModelProvider,
  type ModelResponse,
  type ModelUsage,
  PROVIDER_KIND_ALIASES,
  resolveApiProviderConfigFromEnv,
  resolveConfiguredProviderModel,
} from '../../runner/src/index.ts';
import { redactSecrets } from '../../platform/src/index.ts';
import type { RuntimeDriver, TurnEvent, TurnUsage } from '../../node/src/index.ts';

function usageFromProvider(usage: ModelUsage): TurnUsage {
  const { inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0 } = usage;
  return {
    inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
    contextTokens: Math.max(inputTokens, cacheReadTokens + cacheWriteTokens),
    inputTokensIncludesCache: true,
    costUsd: usage.billingMode === 'local_free' ? 0 : (usage.rawCostCents ?? usage.costCents) / 100,
  };
}

export function createRemoteApiRuntimeDriver(env: NodeJS.ProcessEnv): RuntimeDriver {
  const identity = { id: 'api', label: 'HTTP API', kind: 'api' } as const;
  const resolve = (model?: string) => {
    const providerHint = model && Object.hasOwn(PROVIDER_KIND_ALIASES, model.toLowerCase())
      ? PROVIDER_KIND_ALIASES[model.toLowerCase()] : undefined;
    return resolveApiProviderConfigFromEnv({ env, model: providerHint ? `${providerHint}/` : model });
  };
  return {
    ...identity,
    sandboxModes: ['read_only', 'workspace_write', 'full_access'],
    supportsSessionResume: false,
    supportsCapabilityMount: mount => mount.capabilities.length === 0,
    async discover() {
      return [{ runtimeId: identity.id, label: identity.label, kind: identity.kind }];
    },
    async inspect(candidate, context) {
      const config = resolve(undefined);
      const ready = config.hasCredentials;
      return {
        ...candidate, checkedAt: context?.now?.() ?? Date.now(), inference: 'untested',
        authenticated: ready, state: ready ? 'unverified' : 'needs_sign_in',
        ...(!ready ? { reasonCode: 'AUTH_REQUIRED' } : {}),
      };
    },
    async *execute(request, signal, context): AsyncGenerator<TurnEvent> {
      const now = context?.now ?? Date.now;
      const startedAt = now();
      let provider: ModelProvider | undefined;
      const cancel = new AbortController();
      try {
        const config = resolve(request.model);
        if (!config.hasCredentials) {
          yield { type: 'error', code: 'AUTH_REQUIRED', timestamp: now(),
            message: `No API provider credentials configured for ${config.kind} on this node` };
          return;
        }
        const model = request.model && !Object.hasOwn(PROVIDER_KIND_ALIASES, request.model.toLowerCase())
          ? request.model
          : config.kind === 'mock' ? 'mock/default' : resolveConfiguredProviderModel(config.kind, env, true);
        if (!model) throw new Error('Specify an API model with --model for this provider');
        provider = createModelProvider(config.config);
        yield { type: 'started', runtimeId: identity.id, model, timestamp: startedAt };
        // Keep the remote heartbeat live while a text-only response is streaming.
        const stream = new EventEmitter();
        const events = on(stream, 'frame');
        const reasoningEffort = normalizeReasoningEffort(request.effort);
        let hasText = false;
        void provider.generate({
          model: config.upstreamModel && request.model === model ? config.upstreamModel : model,
          system: '', messages: [{ role: 'user', content: request.prompt }], tools: [], stream: true,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(request.maxOutputTokens !== undefined ? { maxTokens: request.maxOutputTokens } : {}),
          onEvent(event) {
            if (event.type === 'stream_reset') hasText = false;
            if (event.type === 'text_delta' && event.text) hasText = true;
            if (event.type === 'text_delta' || event.type === 'thinking_delta') {
              stream.emit('frame', event.type === 'text_delta' ? event.text : '');
            }
          },
        }, AbortSignal.any([signal, cancel.signal])).then(
          result => stream.emit('frame', result),
          error => stream.emit('frame', { error }),
        );
        let response: ModelResponse | undefined;
        for await (const [frame] of events as AsyncIterable<[string | ModelResponse | { error: unknown }]>) {
          if (typeof frame === 'string') {
            yield { type: 'delta', text: frame, timestamp: now() };
          } else {
            if ('error' in frame) throw frame.error;
            response = frame;
            break;
          }
        }
        if (!response) throw new Error('API stream ended without a response');
        const usage = usageFromProvider(response.usage);
        if (!hasText && response.text) yield { type: 'delta', text: response.text, timestamp: now() };
        if (signal.aborted || response.stopReason === 'aborted') {
          yield { type: 'error', code: 'CANCELLED', model, usage, message: 'API request cancelled', timestamp: now() };
          return;
        }
        if (response.stopReason === 'length' || response.toolCalls.length > 0) {
          yield { type: 'error', code: 'API_TURN_FAILED', model, usage,
            message: response.stopReason === 'length' ? 'Model output truncated' : 'Remote API turn cannot execute tools', timestamp: now() };
          return;
        }
        if (!response.text?.trim()) {
          yield { type: 'error', code: 'API_TURN_FAILED', model, usage,
            message: 'API returned an empty answer', timestamp: now() };
          return;
        }
        yield {
          type: 'completed', runtimeId: identity.id, model, usage, text: response.text,
          latencyMs: Math.max(0, now() - startedAt), timestamp: now(),
        };
      } catch (error) {
        yield {
          type: 'error', code: signal.aborted ? 'CANCELLED' : provider ? 'API_TURN_FAILED' : 'API_CONFIG_ERROR',
          message: redactSecrets(error instanceof Error ? error.message : String(error)), timestamp: now(),
        };
      } finally {
        cancel.abort();
      }
    },
  };
}
