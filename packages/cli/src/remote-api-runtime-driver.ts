// Keep the runner dependency in the CLI. Credentials and provider selection
// belong to the executing node, never the Hub's assignment or CAS manifest.
import { EventEmitter, on } from 'node:events';
import {
  ApiHarnessDriver, PROVIDER_KIND_ALIASES, resolveApiProviderConfigFromEnv, resolveConfiguredProviderModel,
  type ApiHarnessSessionSpi,
} from '../../runner/src/index.ts';
import { redactSecrets } from '../../platform/src/index.ts';
import type { RuntimeDriver, TurnEvent, TurnUsage } from '../../node/src/index.ts';

type ApiRecord = ReturnType<ApiHarnessSessionSpi['records']>[number];
type RemoteApiEvent = Extract<ApiRecord, { kind: 'frame' }>['events'][number];

export function createRemoteApiRuntimeDriver(env: NodeJS.ProcessEnv): RuntimeDriver {
  // Gateway commits the answer to the parent inbox with the CAS receipt.
  // No access to host tools or Kernel RPC is needed for this text-only driver.
  const harness = new ApiHarnessDriver({ defaultEnv: env, maxCachedSessions: 0, maxSteps: 1 });
  const identity = { id: 'api', label: 'HTTP API', kind: 'api' } as const;
  return {
    ...identity,
    sandboxModes: ['read_only', 'workspace_write', 'full_access'],
    supportsSessionResume: false,
    supportsCapabilityMount: mount => mount.capabilities.length === 0,
    async discover() {
      return [{ runtimeId: identity.id, label: identity.label, kind: identity.kind }];
    },
    async inspect(candidate, context) {
      const ready = (await harness.probe()).available;
      return {
        ...candidate, checkedAt: context?.now?.() ?? Date.now(), inference: 'untested',
        authenticated: ready, state: ready ? 'unverified' : 'needs_sign_in',
        ...(!ready ? { reasonCode: 'AUTH_REQUIRED' } : {}),
      };
    },
    async *execute(request, signal, context): AsyncGenerator<TurnEvent> {
      const now = context?.now ?? Date.now;
      const startedAt = now();
      let session;
      try {
        // A bare provider (api:custom, api:openai) is a route, never a model ID.
        const provider = request.model && Object.hasOwn(PROVIDER_KIND_ALIASES, request.model.toLowerCase())
          ? PROVIDER_KIND_ALIASES[request.model.toLowerCase()] : undefined;
        const config = resolveApiProviderConfigFromEnv({ env, model: provider ? `${provider}/` : request.model });
        if (!config.hasCredentials) {
          yield { type: 'error', code: 'AUTH_REQUIRED', timestamp: now(),
            message: `No API provider credentials configured for ${config.kind} on this node` };
          return;
        }
        const model = !provider && request.model ? request.model
          : config.kind === 'mock' ? 'mock/default' : resolveConfiguredProviderModel(config.kind, env, true);
        if (!model) throw new Error('Specify an API model with --model for this provider');
        session = await harness.open({
          cwd: request.cwd ?? process.cwd(), model, effort: request.effort, providerConfig: config.config,
          sandboxMode: request.sandboxMode, maxTokens: request.maxOutputTokens, signal,
        });
        yield { type: 'started', runtimeId: identity.id, model, timestamp: startedAt };
        const stream = new EventEmitter();
        const events = on(stream, 'frame');
        session.subscribeRaw(record => {
          if (record.kind === 'frame') for (const event of record.events) stream.emit('frame', event);
        });
        // prompt() acknowledges acceptance. Only turn_ended settles the turn.
        const accepted = await session.prompt({ inputId: session.externalSessionId, text: request.prompt, signal });
        if (!accepted.ok) throw new Error(accepted.message ?? 'API prompt rejected');
        let usage: TurnUsage | undefined;
        for await (const [event] of events as AsyncIterable<[RemoteApiEvent]>) {
          if (event.type === 'text_delta' || event.type === 'thinking_delta') {
            yield { type: 'delta', text: event.type === 'text_delta' ? event.text : '', timestamp: now() };
          } else if (event.type === 'usage_updated') {
            const step = event.usage;
            usage = {
              inputTokens: step.inputTokens, outputTokens: step.outputTokens, contextTokens: step.contextTokens,
              cacheReadTokens: step.cacheReadTokens, cacheWriteTokens: step.cacheWriteTokens,
              inputTokensIncludesCache: true,
              ...(step.costCents !== undefined ? { costUsd: step.costCents / 100 } : {}),
            };
          } else if (event.type === 'turn_ended') {
            if (event.outcome === 'completed' && event.finalText?.trim()) {
              yield {
                type: 'completed', runtimeId: identity.id, model, usage, text: event.finalText,
                latencyMs: Math.max(0, now() - startedAt), timestamp: now(),
              };
            } else {
              const cancelled = event.outcome === 'cancelled';
              yield {
                type: 'error', code: cancelled ? 'CANCELLED' : 'API_TURN_FAILED', model, usage,
                message: redactSecrets(event.failure?.message ?? (event.outcome === 'completed'
                  ? 'API returned an empty answer' : `API turn ${event.outcome}`)), timestamp: now(),
              };
            }
            return;
          }
        }
      } catch (error) {
        yield {
          type: 'error', code: signal.aborted ? 'CANCELLED' : session ? 'API_TURN_FAILED' : 'API_CONFIG_ERROR',
          message: redactSecrets(error instanceof Error ? error.message : String(error)), timestamp: now(),
        };
      } finally {
        await session?.dispose();
      }
    },
  };
}
