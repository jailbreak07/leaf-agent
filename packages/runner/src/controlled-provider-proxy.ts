import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { isLocalModelPlaceholderKey } from '../../platform/src/provider-descriptors.ts';
import { isSecretKeyName } from '../../platform/src/secret-guard.ts';
import { classifyError, extractRetryAfterMs, ProviderHttpError } from './pi-core/classify.ts';
import { KeyPoolExhaustedError, KeyPoolModelProvider } from './pi-core/key-pool.ts';
import { PiAiModelProvider, type ModelProvider, type ModelUsage, type PiApiName } from './pi-core/provider.ts';
import { inspectProviderFrame, providerWireResult, traceProviderRequest } from './provider-wire.ts';
import type { TurnTrace } from './turn-trace.ts';

const MAX_BODY = 64 * 1024 * 1024;
type Endpoint = ReturnType<PiAiModelProvider['controlledEndpoint']>;

export function providerRoute(provider: ModelProvider, model: string) {
  const pooled = provider instanceof KeyPoolModelProvider ? provider : undefined;
  const base = pooled ? pooled.baseProvider : provider;
  if (!(base instanceof PiAiModelProvider)) throw new Error('Missing controlled provider configuration');
  const endpoint = base.controlledEndpoint(model);
  return { pooled, endpoint, kind: base.kind, localFree: provider.localFree === true };
}

export type ProviderRoute = ReturnType<typeof providerRoute>;

export interface ControlledProviderProxyOptions {
  route: ProviderRoute;
  trace: TurnTrace;
  signal: AbortSignal;
  socketDir?: string;
  beforeRequest: () => void | false;
  onResponse?: (status: number, retryAfterMs?: number) => void;
  onResult?: (stopReason: 'stop' | 'tool_calls' | 'length' | 'aborted', text: string,
    calls: ReturnType<typeof providerWireResult>['toolCalls']) => void;
  onUrlRejection?: (code: 'ssrf_blocked' | 'invalid_provider_url') => void;
  checkpoint: (usage: ModelUsage, at: number, toolStep: boolean) => Promise<void>;
}

export interface ControlledProviderProxyHandle {
  readonly baseUrl: string;
  readonly token: string;
  readonly socketPath?: string;
  waitForAccounting(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

function authorized(headers: http.IncomingHttpHeaders, capability: string) {
  const expected = Buffer.from(capability);
  return [headers.authorization?.replace(/^Bearer\s+/i, ''), headers['x-api-key'], headers['x-goog-api-key']]
    .some(value => typeof value === 'string' && Buffer.byteLength(value) === expected.length &&
      timingSafeEqual(Buffer.from(value), expected));
}

// Derive the entire request target from Runner configuration. Never resolve
// an incoming path, authority, or query against a credential-bearing URL.
function resource(api: PiApiName, model: string) {
  switch (api) {
    case 'anthropic-messages': return '/v1/messages';
    case 'openai-completions': return '/chat/completions';
    case 'openai-responses': return '/responses';
    case 'google-generative-ai': return '/models/' + encodeURIComponent(model) + ':streamGenerateContent?alt=sse';
  }
}

function upstreamHeaders(endpoint: Endpoint, client: http.IncomingHttpHeaders) {
  const headers = new Headers({ 'content-type': 'application/json', accept: 'text/event-stream' });
  for (const name of ['anthropic-version', 'anthropic-beta', 'openai-beta']) {
    if (typeof client[name] === 'string') headers.set(name, client[name]);
  }
  if (endpoint.apiKey) {
    switch (endpoint.model.api) {
      case 'anthropic-messages': headers.set('x-api-key', endpoint.apiKey); break;
      case 'google-generative-ai': headers.set('x-goog-api-key', endpoint.apiKey); break;
      default: headers.set('authorization', 'Bearer ' + endpoint.apiKey);
    }
  }
  for (const [name, value] of Object.entries(endpoint.headers)) {
    if (!/^(?:host|connection|content-length|transfer-encoding|upgrade|proxy-authorization)$/i.test(name)) {
      headers.set(name, value);
    }
  }
  return headers;
}

function reject(res: http.ServerResponse, status: number, message: string) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'content-type': 'application/json' });
  // Preserve upstream JSON error payloads (including provider codes) after relay redaction.
  if (/^\s*[\[{]/.test(message)) {
    try { JSON.parse(message); res.end(message); return; } catch { /* plain text */ }
  }
  res.end(JSON.stringify({ error: { message } }));
}

function credentials(endpoint: Endpoint) {
  const values = [endpoint.apiKey.trim()];
  for (const [name, value] of Object.entries(endpoint.headers)) {
    if (isSecretKeyName(name) || /(?:^|-)(?:authorization|auth)$/i.test(name)) {
      values.push(value.trim().replace(/^(?:Bearer|Basic|Token|Api-?Key)\s+/i, ''));
    }
  }
  return [...new Set(values.filter(value => value.length >= 8 && !isLocalModelPlaceholderKey(value.toLowerCase())))]
    .sort((a, b) => b.length - a.length);
}

// Frame before redacting so a credential split across network chunks is
// still withheld from both the child and the trace. An HTTP header value
// cannot span an SSE frame boundary.
async function relay(response: Response, res: http.ServerResponse, endpoint: Endpoint,
  signal: AbortSignal, observe: (part: string) => void) {
  const secrets = credentials(endpoint);
  const decoder = new TextDecoder();
  let pending = '', prelude = '', size = 0;
  const json = response.headers.get('content-type')?.includes('application/json');
  const separator = /\r?\n\r?\n/g;
  async function emit(frame: string, final: boolean) {
    for (const secret of secrets) frame = frame.replaceAll(secret, '[redacted]');
    observe(frame);
    if (!response.ok) return;
    const result = inspectProviderFrame(frame);
    if (!res.headersSent) {
      if (typeof result === 'object') return result;
      prelude += frame;
      if (result === 'pending' && !final) return;
      res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'text/event-stream' });
      frame = prelude;
      prelude = '';
    }
    if (frame && !res.write(frame)) await once(res, 'drain', { signal });
    if (typeof result === 'object') return result;
  }
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_BODY) throw new RangeError('Provider response too large');
      separator.lastIndex = Math.max(0, pending.length - 3);
      pending += decoder.decode(chunk, { stream: true });
      if (!response.ok || json) continue;
      let start = 0;
      while (separator.exec(pending)) {
        const failure = await emit(pending.slice(start, separator.lastIndex), false);
        if (failure) return failure;
        start = separator.lastIndex;
      }
      pending = pending.slice(start);
    }
  }
  return emit(pending + decoder.decode(), true);
}

function exhaustedStatus(error: KeyPoolExhaustedError) {
  if (error.reason === 'all_auth_failed') {
    return error.slots.find(s => s.lastFailureStatus === 401 || s.lastFailureStatus === 403)?.lastFailureStatus ?? 401;
  }
  if (error.slots.length > 0 && error.slots.every(s => s.lastFailureReason === 'credit')) return 402;
  const httpMatch = /^upstream_http_(\d{3})$/.exec(error.reason ?? '');
  if (httpMatch) return Number(httpMatch[1]);
  if (error.reason === 'upstream_network_error') return 502;
  return 429;
}

async function dispatch(opts: ControlledProviderProxyOptions, req: http.IncomingMessage, res: http.ServerResponse,
  bytes: Buffer, payload: Record<string, unknown>, signal: AbortSignal) {
  const { pooled, endpoint: base, kind } = opts.route;
  const { id, api } = base.model;
  const attempted = new Set<string>();
  let failure: ProviderHttpError | undefined;
  for (;;) {
    if (signal.aborted) { res.destroy(); return; }
    if (opts.beforeRequest() === false) return reject(res, 409, 'Turn no longer active');
    const pool = pooled?.pool;
    let slot;
    try {
      slot = pool?.selectSlot(attempted);
    } catch (error) {
      if (!(error instanceof KeyPoolExhaustedError)) throw error;
      const status = failure?.status ?? exhaustedStatus(error);
      const retryAfterMs = error.retryAfterMs ?? failure?.retryAfterMs;
      opts.onResponse?.(status, retryAfterMs);
      if (error.retryAfterMs) res.setHeader('retry-after', Math.ceil(error.retryAfterMs / 1000));
      return reject(res, status, failure?.body ?? 'Provider slots unavailable');
    }
    let settled = false;
    try {
      if (slot) attempted.add(slot.id);
      const provider = slot && pooled?.getOrCreateSlotProvider(slot, pool?.getContextWindow());
      const endpoint = provider instanceof PiAiModelProvider ? provider.controlledEndpoint(id) : base;
      if (endpoint.model.api !== api) throw new Error('Incompatible provider slot protocol');
      const baseUrl = await endpoint.resolveUrl();
      const url = URL.parse(baseUrl);
      if (!url || url.username || url.password || url.search || url.hash) {
        opts.onUrlRejection?.('invalid_provider_url');
        return reject(res, 400, 'Invalid provider URL');
      }
      const target = baseUrl + req.url;
      // A local URL policy refusal is a terminal configuration error, not
      // an upstream response or a failure of the durable spend checkpoint.
      let guard;
      try {
        guard = await endpoint.resolveFetch(baseUrl);
      } catch (error) {
        if (!(error instanceof ProviderHttpError && error.status === 400)) throw error;
        const blocked = error.body.startsWith('SSRF protection blocked');
        opts.onUrlRejection?.(blocked ? 'ssrf_blocked' : 'invalid_provider_url');
        return reject(res, 400, blocked ? 'Provider URL blocked by SSRF protection' : 'Invalid provider URL');
      }
      await using disposable = guard.disposable;
      if (signal.aborted) { res.destroy(); return; }
      if (opts.beforeRequest() === false) return reject(res, 409, 'Turn no longer active');
      const headers = upstreamHeaders(endpoint, req.headers);
      const request = traceProviderRequest(opts.trace, id, payload);
      request.historyAndTools.options = { ...request.historyAndTools.options, wireRequest: bytes.toString('utf8') };
      let body = '';
      let response: Response | undefined;
      let streamError: Awaited<ReturnType<typeof relay>>;
      failure = undefined;
      try {
        response = await (guard.fetchFn ?? fetch)(target, {
          method: 'POST', headers, body: bytes as unknown as BodyInit, signal, redirect: 'error',
        });
        streamError = await relay(response, res, endpoint, signal, part => { body += part; });
        if (!response.ok || streamError) {
          failure = new ProviderHttpError({
            provider: kind, status: streamError?.status ?? response.status, body: streamError?.body ?? body,
            retryAfterMs: extractRetryAfterMs(response.headers),
          });
        }
      } catch (error) {
        // Intentional turn cancellation is already reported by execd. Drain
        // partial usage below without replacing its RPC result/session ID.
        if (signal.aborted) { res.destroy(); return; }
        if (error instanceof RangeError || error instanceof ProviderHttpError) throw error;
        const timeout = error instanceof Error && /timeout|timed out/i.test(error.name + ' ' + error.message);
        failure = new ProviderHttpError({
          provider: kind, status: timeout ? 504 : 502,
          body: timeout ? 'Provider request timed out' : 'Provider connection failed',
        });
      } finally {
        const status = failure?.status ?? response?.status;
        if (status !== undefined) opts.onResponse?.(status, failure?.retryAfterMs);
        const wireResult = providerWireResult(api, body);
        const usage = endpoint.usage(wireResult.usage);
        request.historyAndTools.options = { ...request.historyAndTools.options,
          status: response?.status ?? null, responseBody: body, usage };
        const rawStopReason = wireResult.stopReason?.trim().toLowerCase() ?? '';
        // A 200 or clean stream EOF is not proof of a complete reply.
        const normalStop = api === 'anthropic-messages' ? rawStopReason === 'end_turn' : rawStopReason === 'stop';
        const stopReason = rawStopReason === 'length' || rawStopReason === 'max_tokens' || rawStopReason === 'max_output_tokens'
          ? 'length' : wireResult.toolCalls.length > 0 || /tool/i.test(rawStopReason)
            ? 'tool_calls' : normalStop ? 'stop' : 'aborted';
        if (!failure && response?.ok && !signal.aborted) opts.onResult?.(stopReason, wireResult.text, wireResult.toolCalls);
        opts.trace.apiResult(request, { text: wireResult.text, toolCalls: wireResult.toolCalls, usage, stopReason });
        if (usage.inputTokens || usage.outputTokens || usage.rawCostCents) await opts.checkpoint(usage, request.at, stopReason === 'tool_calls');
      }
      if (!failure) {
        if (slot) pool!.markSuccess(slot);
        settled = true;
        res.end();
        return;
      }
      if (slot) {
        const decision = pool!.markFailure(slot, classifyError(failure));
        settled = true;
        if (decision.failover && !res.headersSent) continue;
      }
      // An in-band fatal event has already reached the client. A transport
      // break instead needs a broken connection, never a clean EOF or replay.
      if (res.headersSent && streamError) res.end();
      else reject(res, failure.status, failure.body);
      return;
    } finally {
      if (slot && !settled) pool!.releaseProbe(slot);
    }
  }
}

/** One active Pi request per turn. No subsequent request may overtake
 * accounting, even when a client abandons a stream immediately after [DONE]. */
export async function startControlledProviderProxy(opts: ControlledProviderProxyOptions): Promise<ControlledProviderProxyHandle> {
  const token = randomBytes(32).toString('hex');
  const controller = new AbortController();
  const lifetime = AbortSignal.any([controller.signal, opts.signal]);
  const { id, api } = opts.route.endpoint.model;
  const expected = resource(api, id);
  let active: Promise<void> | undefined;
  let fatalError: unknown;

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const disconnected = new AbortController();
    res.once('close', () => disconnected.abort());
    const signal = AbortSignal.any([disconnected.signal, lifetime]);
    const parts: Buffer[] = [];
    let length = 0;
    for await (const part of req) {
      length += part.length;
      if (length > MAX_BODY) return reject(res, 413, 'Request too large');
      parts.push(part);
    }
    const bytes = Buffer.concat(parts);
    let payload;
    try { payload = JSON.parse(bytes.toString('utf8')); }
    catch { return reject(res, 400, 'Expected JSON'); }
    if (!payload || Array.isArray(payload) || typeof payload !== 'object' ||
        (api === 'google-generative-ai' ? payload.model !== undefined && payload.model !== id : payload.model !== id)) {
      return reject(res, 403, 'Unexpected model');
    }
    const previous = active;
    const current = (previous ?? Promise.resolve()).catch(() => {}).then(async () => {
      // A compact may have cancelled the old Pi while it was waiting for
      // another checkpoint. Its disconnect must not poison the next session.
      if (disconnected.signal.aborted) return;
      signal.throwIfAborted();
      return dispatch(opts, req, res, bytes, payload, signal);
    });
    active = current;
    try {
      await current;
    } catch (error) {
      // A durable spend/checkpoint failure is terminal for this proxy lease.
      // Continuing would let Pi issue an unaccounted request after the failed
      // boundary, so close the capability before surfacing the transport error.
      fatalError = error;
      controller.abort(error);
      throw error;
    } finally {
      if (active === current) active = undefined;
    }
  }

  const server = http.createServer({ requestTimeout: 30_000 }, (req, res) => {
    if (lifetime.aborted || fatalError || !authorized(req.headers, token)) return reject(res, 401, 'Invalid capability');
    if (req.method !== 'POST' || (req.url !== expected &&
        !(api === 'anthropic-messages' && req.url === expected + '?beta=true'))) return reject(res, 404, 'Unexpected provider endpoint');
    void handle(req, res).catch(() => reject(res, 502, 'Provider request failed'));
  });
  const socketPath = opts.socketDir && path.join(opts.socketDir, 'provider.sock');
  if (socketPath) {
    fs.mkdirSync(opts.socketDir!, { recursive: true, mode: 0o700 });
    server.listen(socketPath);
  }
  else server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const baseUrl = 'http://127.0.0.1:' + (address && typeof address === 'object' ? address.port : 0);
  return {
    baseUrl, token, socketPath,
    async waitForAccounting() {
      await active;
      if (fatalError) throw fatalError;
    },
    async [Symbol.asyncDispose]() {
      controller.abort();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await active?.catch(() => {});
      if (socketPath) fs.rmSync(socketPath, { force: true });
    },
  };
}
