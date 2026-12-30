import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { handleStaticAndFallback } from '../../src/routes/static-console.ts';
import { createIsolatedRouteContext } from './route-context.ts';

export interface ParsedSseEvent {
  id: string | null;
  event: string | null;
  data: Record<string, unknown>;
}

export async function fetchJson<T = Record<string, unknown>>(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; headers: Headers; body: T; rawText: string; raw: string }> {
  const res = await fetch(url, init);
  const rawText = await res.text();
  let body = {} as T;
  try {
    body = (rawText ? JSON.parse(rawText) : {}) as T;
  } catch {
    body = { raw: rawText, _raw: rawText } as T;
  }
  return { status: res.status, headers: res.headers, body, rawText, raw: rawText };
}

export function createAuthedFetchJson(token: string) {
  return (url: string, init?: RequestInit) =>
    fetchJson(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init?.headers ?? {}),
      },
    });
}

export function postJson<T = Record<string, unknown>>(
  url: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; headers: Headers; body: T; rawText: string; raw: string }> {
  return fetchJson<T>(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(headers ?? {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export function rawRequest(
  urlStr: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const payload =
      opts.body !== undefined
        ? Buffer.isBuffer(opts.body)
          ? opts.body
          : Buffer.from(opts.body, 'utf8')
        : undefined;
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (payload !== undefined && !headers['content-length'] && !headers['Content-Length']) {
      headers['Content-Length'] = String(payload.byteLength);
    }
    const req = http.request(urlStr, { method: opts.method ?? 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }),
      );
      res.on('error', reject);
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export function rawGet(
  urlStr: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return rawRequest(urlStr, { method: 'GET', headers });
}

export async function loginOwner(
  baseUrl: string,
  passphrase = 'test-admin-passphrase',
): Promise<string> {
  const res = await fetch(`${baseUrl}/api/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passphrase }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { token: string };
  assert.ok(body.token);
  return body.token;
}

export async function readSseEvents(
  url: string,
  opts: {
    headers?: Record<string, string>;
    count: number;
    timeoutMs?: number;
    onConnected?: () => void;
    predicate?: (ev: ParsedSseEvent) => boolean;
  },
): Promise<ParsedSseEvent[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 5000);
  const events: ParsedSseEvent[] = [];
  let notifiedConnected = false;

  try {
    const res = await fetch(url, {
      headers: opts.headers,
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    while (events.length < opts.count) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });

      let sep = buf.indexOf('\n\n');
      while (sep !== -1) {
        const block = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        sep = buf.indexOf('\n\n');

        const lines = block.split('\n');
        let id: string | null = null;
        let event: string | null = null;
        const dataLines: string[] = [];

        for (const line of lines) {
          if (line.startsWith(': connected')) {
            if (!notifiedConnected) {
              notifiedConnected = true;
              opts.onConnected?.();
            }
            continue;
          }
          if (line.startsWith(':')) continue;
          if (line.startsWith('id:')) id = line.slice(3).trim();
          else if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (dataLines.length > 0) {
          const parsed: ParsedSseEvent = {
            id,
            event,
            data: JSON.parse(dataLines.join('\n')) as Record<string, unknown>,
          };
          if (!opts.predicate || opts.predicate(parsed)) {
            events.push(parsed);
            if (events.length >= opts.count) break;
          }
        }
      }
    }
    controller.abort();
    return events;
  } finally {
    clearTimeout(timeout);
  }
}

export function sendRawHttpRequest(
  port: number,
  rawPayload: string,
): Promise<{ status: number; headers: string; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
      sock.write(rawPayload);
    });
    const chunks: Buffer[] = [];
    sock.on('data', (chunk) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });
    sock.on('error', reject);
    sock.on('end', () => {
      const full = Buffer.concat(chunks).toString('utf8');
      const sep = full.indexOf('\r\n\r\n');
      const head = sep === -1 ? full : full.slice(0, sep);
      const body = sep === -1 ? '' : full.slice(sep + 4);
      const firstLine = head.split('\r\n')[0] ?? '';
      const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/.exec(firstLine);
      resolve({ status: statusMatch ? Number.parseInt(statusMatch[1]!, 10) : 0, headers: head, body });
    });
  });
}

export function extractCookiePair(input: Response | Headers | string | null): string {
  const setCookie =
    typeof input === 'string' || input === null
      ? input
      : 'headers' in input
        ? input.headers.get('set-cookie')
        : input.get('set-cookie');
  assert.ok(setCookie, 'Expected Set-Cookie header');
  const pair = setCookie.split(';')[0]?.trim() ?? '';
  assert.ok(pair.startsWith('leaf_session='), `Expected leaf_session cookie, got "${setCookie}"`);
  return pair;
}

export class FakeSseResponse extends EventEmitter {
  readonly chunks: string[] = [];
  writableEnded = false;
  destroyed = false;
  writableLength = 0;
  statusCode = 200;
  private backpressureOnWriteIndexes: Set<number>;

  constructor(backpressureOnWriteIndexes: number[] = []) {
    super();
    this.backpressureOnWriteIndexes = new Set(backpressureOnWriteIndexes);
  }

  writeHead(status: number): this {
    this.statusCode = status;
    return this;
  }

  flushHeaders(): void {}

  write(chunk: Buffer | string): boolean {
    const idx = this.chunks.length;
    const str = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
    this.chunks.push(str);
    return !this.backpressureOnWriteIndexes.has(idx);
  }

  end(): this {
    this.writableEnded = true;
    return this;
  }

  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

export async function withStaticServer(
  consoleDistDir: string | null,
  fn: (baseUrl: string) => Promise<void>,
  opts: { requireAuth?: boolean } = {},
): Promise<void> {
  const isolated = createIsolatedRouteContext({
    prefix: 'leaf-gw-static-',
    config: { consoleDistDir, requireAuth: opts.requireAuth ?? false },
  });
  const { ctx } = isolated;

  const server = http.createServer((req, res) => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    void handleStaticAndFallback({
      ctx,
      req,
      res,
      method,
      url,
      pathname: url.pathname,
    })
      .then((handled) => {
        if (!handled && !res.writableEnded && !res.destroyed) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, code: 'NOT_FOUND', error: `No route for ${method} ${url.pathname}` }));
        }
      })
      .catch(() => {
        if (!res.writableEnded && !res.destroyed) res.destroy();
      });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    isolated.cleanup();
  }
}
