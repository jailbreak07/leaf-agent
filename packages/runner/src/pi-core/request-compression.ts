import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { PiApiName } from './pi-ai-loader.ts';

const compress = promisify(gzip);

// Match the final SDK URL, including per-key overrides. A compatible API dialect
// says nothing about a relay's ability to decode compressed request bodies.
function acceptsGzip(api: PiApiName, url: URL): boolean {
  if (url.username || url.password || url.protocol !== 'https:') return false;
  if (api === 'anthropic-messages') {
    return url.host === 'api.anthropic.com' && url.pathname === '/v1/messages';
  }
  return api === 'google-generative-ai' && url.host === 'generativelanguage.googleapis.com'
    && /^\/v1beta\/models\/[\w.-]+:(?:streamGenerateContent|generateContent)$/.test(url.pathname);
}

async function rejectedEncoding(response: Response): Promise<boolean> {
  if (response.status === 415) return true;
  if (response.status !== 400 || !response.body) return false;
  // Leave ordinary API errors intact for pi-ai. Only inspect a bounded prefix.
  const reader = response.clone().body!.getReader();
  try {
    const prefix = Buffer.allocUnsafe(4096);
    let length = 0;
    while (length < prefix.length) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, prefix.length - length);
      prefix.set(chunk, length);
      length += chunk.length;
    }
    const error = prefix.toString('utf8', 0, length);
    return /request_body_encoding_unsupported|failed to decompress/i.test(error)
      || /unsupported (?:request )?(?:content[- ]encoding|compression|gzip)/i.test(error)
      || /(?:gzip|content[- ]encoding) (?:is )?not supported/i.test(error);
  } catch {
    return false;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

// pi-ai calls this after JSON serialization, within its normal timeout and retry
// handling. Never retry network failures, timeouts, or a started stream here.
export function createProviderFetch(api: PiApiName): typeof fetch {
  let disabled = false;
  return async (input, init) => {
    if (disabled || input instanceof Request || init?.method !== 'POST' || typeof init.body !== 'string'
      || !acceptsGzip(api, new URL(input))) return fetch(input, init);

    const headers = new Headers(init.headers);
    const size = Buffer.byteLength(init.body);
    if (size < 1024 || headers.has('content-encoding') || !/^application\/json(?:\s*;|$)/i.test(headers.get('content-type') ?? '')) {
      return fetch(input, init);
    }
    const body = await compress(init.body, { level: 3 }).catch(() => null);
    init.signal?.throwIfAborted();
    if (!body || body.length >= size) return fetch(input, init);
    headers.delete('content-length');
    headers.set('content-encoding', 'gzip');
    const response = await fetch(input, { ...init, headers, body });
    if (!(await rejectedEncoding(response))) return response;
    void response.body?.cancel().catch(() => {});
    init.signal?.throwIfAborted();
    const fallback = await fetch(input, init);
    if (fallback.ok) disabled = true;
    return fallback;
  };
}
