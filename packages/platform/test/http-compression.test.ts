import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it, mock } from 'node:test';
import zlib from 'node:zlib';
import {
  DEFAULT_COMPRESS_MIN_BYTES,
  StaticAssetCache,
  compressBufferAsync,
  compressBufferSync,
  computeEtag,
  createCompressedPayload,
  formatVariantEtag,
  isCompressibleExtension,
  matchesIfNoneMatch,
  negotiateEncoding,
  selectEncodedBuffer,
  selectEncodedBufferAsync,
  sendCompressedPayload,
  sendCompressedPayloadAsync,
} from '../src/http-compression.ts';
import {
  beginGatewayRequestObservability,
  recordResponseStage,
} from '../src/observability.ts';

function rawHttpRequest(
  urlStr: string,
  opts: { method?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      urlStr,
      { method: opts.method ?? 'GET', headers: opts.headers },
      (res) => {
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
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('platform/http-compression', () => {
  it('negotiates br > gzip > identity while respecting q-values, q=0, x-gzip, and wildcard *', () => {
    assert.equal(negotiateEncoding(undefined), 'identity');
    assert.equal(negotiateEncoding(''), 'identity');
    assert.equal(negotiateEncoding('deflate'), 'identity');
    assert.equal(negotiateEncoding('gzip, deflate, br, zstd'), 'br');
    assert.equal(negotiateEncoding('gzip, deflate'), 'gzip');
    assert.equal(negotiateEncoding('x-gzip'), 'gzip');
    assert.equal(negotiateEncoding('BR, GZIP'), 'br');
    assert.equal(negotiateEncoding('br;q=0, gzip'), 'gzip');
    assert.equal(negotiateEncoding('br;q=0, gzip;q=0'), 'identity');
    assert.equal(negotiateEncoding('br;q=0.5, gzip;q=0.9'), 'gzip');
    assert.equal(negotiateEncoding('br;q=0.8, gzip;q=0.8'), 'br');
    assert.equal(negotiateEncoding('*'), 'br');
    assert.equal(negotiateEncoding('*;q=0'), 'identity');
    assert.equal(negotiateEncoding('*, br;q=0'), 'gzip');
    assert.equal(negotiateEncoding('gzip;q=1, *;q=0'), 'gzip');
    assert.equal(negotiateEncoding('br;q=notanumber, gzip'), 'gzip');
    assert.equal(negotiateEncoding('br;q=1.5, gzip'), 'gzip');
    assert.equal(negotiateEncoding(['gzip', 'br']), 'br');
    // RFC 9110 §12.5.3: explicit identity q-weight must be honored
    assert.equal(negotiateEncoding('identity;q=1.0, gzip;q=0.5'), 'identity');
    assert.equal(negotiateEncoding('identity, gzip;q=0.5'), 'identity');
    assert.equal(negotiateEncoding('identity;q=0.9, br;q=0.5, gzip;q=0.8'), 'identity');
    assert.equal(negotiateEncoding('identity;q=0.5, gzip;q=0.5'), 'gzip');
    assert.equal(negotiateEncoding('identity;q=0.5, gzip;q=0.9'), 'gzip');
    assert.equal(negotiateEncoding('*;q=0.5, identity;q=1'), 'identity');
  });

  it('computes deterministic strong and weak ETags and evaluates If-None-Match', () => {
    const buf = Buffer.from('hello world payload', 'utf8');
    const strong = computeEtag(buf);
    const weak = computeEtag(buf, { weak: true, prefix: 'r' });

    assert.match(strong, /^"[A-Za-z0-9_-]{16}-19"$/);
    assert.match(weak, /^W\/"r-[A-Za-z0-9_-]{16}-19"$/);
    assert.equal(formatVariantEtag(strong, 'identity'), strong);
    assert.equal(formatVariantEtag(strong, 'br'), `${strong.slice(0, -1)}-br"`);
    assert.equal(formatVariantEtag(strong, 'gzip'), `${strong.slice(0, -1)}-gzip"`);
    assert.equal(formatVariantEtag(weak, 'br'), weak);
    assert.equal(formatVariantEtag(weak, 'gzip'), weak);
    assert.equal(computeEtag(buf), strong);
    assert.notEqual(computeEtag(Buffer.from('hello world payload!', 'utf8')), strong);

    assert.equal(matchesIfNoneMatch(undefined, strong), false);
    assert.equal(matchesIfNoneMatch('', strong), false);
    assert.equal(matchesIfNoneMatch('*', strong), true);
    assert.equal(matchesIfNoneMatch(strong, strong), true);
    assert.equal(matchesIfNoneMatch(`W/${strong}`, strong), true);
    assert.equal(matchesIfNoneMatch(weak.slice(2), weak), true);
    assert.equal(matchesIfNoneMatch(`"other-1", ${strong}, "other-2"`, strong), true);
    assert.equal(matchesIfNoneMatch(['"other"', weak], weak), true);
    assert.equal(matchesIfNoneMatch('"non-matching"', strong), false);
  });

  it('enforces min-size threshold, skips incompressible data, and caches br/gzip on payload', () => {
    assert.equal(isCompressibleExtension('.js'), true);
    assert.equal(isCompressibleExtension('.CSS'), true);
    assert.equal(isCompressibleExtension('.html'), true);
    assert.equal(isCompressibleExtension('.svg'), true);
    assert.equal(isCompressibleExtension('.json'), true);
    assert.equal(isCompressibleExtension('.png'), false);
    assert.equal(isCompressibleExtension('.woff2'), false);

    // Below 1024-byte threshold -> identity
    const small = createCompressedPayload(Buffer.from('a'.repeat(DEFAULT_COMPRESS_MIN_BYTES - 1)));
    const smallRes = selectEncodedBuffer(small, 'br, gzip');
    assert.equal(smallRes.encoding, 'identity');
    assert.equal(smallRes.body, small.raw);
    assert.equal(small.br, undefined);

    // Above threshold -> compresses & caches br and gzip independently
    const big = createCompressedPayload(Buffer.from('Leaf Console static asset text '.repeat(200)));
    const brFirst = selectEncodedBuffer(big, 'gzip, br');
    assert.equal(brFirst.encoding, 'br');
    assert.ok(brFirst.body.byteLength < big.raw.byteLength / 4);
    assert.equal(zlib.brotliDecompressSync(brFirst.body).toString('utf8'), big.raw.toString('utf8'));
    assert.equal(big.br, brFirst.body);

    const brSecond = selectEncodedBuffer(big, 'br');
    assert.strictEqual(brSecond.body, brFirst.body, 'expected cached br buffer reuse');

    const gzFirst = selectEncodedBuffer(big, 'gzip');
    assert.equal(gzFirst.encoding, 'gzip');
    assert.equal(zlib.gunzipSync(gzFirst.body).toString('utf8'), big.raw.toString('utf8'));
    assert.strictEqual(selectEncodedBuffer(big, 'gzip').body, gzFirst.body, 'expected cached gzip buffer reuse');

    // Incompressible high-entropy random buffer -> falls back to identity cleanly
    const randomPayload = createCompressedPayload(crypto.randomBytes(4096));
    assert.equal(compressBufferSync(randomPayload.raw, 'gzip'), null);
    const randRes = selectEncodedBuffer(randomPayload, 'gzip');
    assert.equal(randRes.encoding, 'identity');
    assert.strictEqual(randRes.body, randomPayload.raw);
    assert.equal(randomPayload.gzip, null);
  });

  it('writes 200 (br/gzip/identity), 304 Not Modified, encoding-suffixed strong ETags, and HEAD via sendCompressedPayload', async () => {
    const raw = Buffer.from(JSON.stringify({ ok: true, data: 'compressible '.repeat(300) }), 'utf8');
    const weakPayload = createCompressedPayload(raw, { weak: true, prefix: 'r' });
    const strongPayload = createCompressedPayload(raw);
    const compressTimings: number[] = [];

    const server = http.createServer((req, res) => {
      const payload = req.url === '/strong' ? strongPayload : weakPayload;
      sendCompressedPayload(req, res, payload, {
        contentType: 'application/json; charset=utf-8',
        cacheControl: 'no-cache',
        method: req.method,
        onCompressed: (ms) => compressTimings.push(ms),
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/test`;
    const strongUrl = `http://127.0.0.1:${port}/strong`;

    try {
      const brRes = await rawHttpRequest(baseUrl, { headers: { 'Accept-Encoding': 'gzip, br' } });
      assert.equal(brRes.status, 200);
      assert.equal(brRes.headers['content-encoding'], 'br');
      assert.equal(brRes.headers.vary, 'Accept-Encoding');
      assert.equal(brRes.headers.etag, weakPayload.etag);
      assert.equal(brRes.headers['cache-control'], 'no-cache');
      assert.equal(zlib.brotliDecompressSync(brRes.body).toString('utf8'), raw.toString('utf8'));
      assert.equal(compressTimings.length, 1);
      assert.ok(compressTimings[0]! >= 0);

      const gzRes = await rawHttpRequest(baseUrl, { headers: { 'Accept-Encoding': 'gzip' } });
      assert.equal(gzRes.status, 200);
      assert.equal(gzRes.headers['content-encoding'], 'gzip');
      assert.equal(zlib.gunzipSync(gzRes.body).toString('utf8'), raw.toString('utf8'));

      const idRes = await rawHttpRequest(baseUrl, { headers: { 'Accept-Encoding': 'identity' } });
      assert.equal(idRes.status, 200);
      assert.equal(idRes.headers['content-encoding'], undefined);
      assert.equal(idRes.body.toString('utf8'), raw.toString('utf8'));

      const headRes = await rawHttpRequest(baseUrl, {
        method: 'HEAD',
        headers: { 'Accept-Encoding': 'br' },
      });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers['content-encoding'], 'br');
      assert.equal(headRes.headers['content-length'], String(brRes.body.byteLength));
      assert.equal(headRes.body.byteLength, 0);

      const notMod = await rawHttpRequest(baseUrl, {
        headers: { 'If-None-Match': weakPayload.etag, 'Accept-Encoding': 'br' },
      });
      assert.equal(notMod.status, 304);
      assert.equal(notMod.body.byteLength, 0);
      assert.equal(notMod.headers.etag, weakPayload.etag);
      assert.equal(notMod.headers.vary, 'Accept-Encoding');

      // RFC 9110 §8.8.3.3: strong ETags differ per Content-Encoding and are compared AFTER negotiation
      const sBr = await rawHttpRequest(strongUrl, { headers: { 'Accept-Encoding': 'br' } });
      const sGz = await rawHttpRequest(strongUrl, { headers: { 'Accept-Encoding': 'gzip' } });
      const sId = await rawHttpRequest(strongUrl, { headers: { 'Accept-Encoding': 'identity' } });
      assert.equal(sBr.headers.etag, formatVariantEtag(strongPayload.etag, 'br'));
      assert.equal(sGz.headers.etag, formatVariantEtag(strongPayload.etag, 'gzip'));
      assert.equal(sId.headers.etag, strongPayload.etag);
      assert.notEqual(sBr.headers.etag, sGz.headers.etag);
      assert.notEqual(sBr.headers.etag, sId.headers.etag);

      // Matching encoding + strong ETag -> 304
      const sBr304 = await rawHttpRequest(strongUrl, {
        headers: { 'Accept-Encoding': 'br', 'If-None-Match': String(sBr.headers.etag) },
      });
      assert.equal(sBr304.status, 304);
      assert.equal(sBr304.headers.etag, sBr.headers.etag);

      // Cross-encoding If-None-Match (br ETag with gzip Accept-Encoding) -> 200 gzip
      const sCross = await rawHttpRequest(strongUrl, {
        headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': String(sBr.headers.etag) },
      });
      assert.equal(sCross.status, 200);
      assert.equal(sCross.headers['content-encoding'], 'gzip');
      assert.equal(sCross.headers.etag, sGz.headers.etag);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('caches static files in bounded LRU StaticAssetCache and invalidates when file changes on disk', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-http-comp-lru-'));
    try {
      const f1 = path.join(tmpDir, 'a.js');
      const f2 = path.join(tmpDir, 'b.js');
      const f3 = path.join(tmpDir, 'c.js');
      fs.writeFileSync(f1, 'console.log("a");'.repeat(100));
      fs.writeFileSync(f2, 'console.log("b");'.repeat(100));
      fs.writeFileSync(f3, 'console.log("c");'.repeat(100));

      const cache = new StaticAssetCache({ maxEntries: 2, maxTotalBytes: 64 * 1024 });
      const p1 = cache.getOrLoad(f1);
      const p1Again = cache.getOrLoad(f1);
      assert.strictEqual(p1Again, p1, 'expected LRU cache hit for unchanged file');

      cache.getOrLoad(f2);
      assert.equal(cache.size, 2);

      // Touch f1 so f2 becomes oldest, then load f3 -> f2 should be evicted, f1 retained
      assert.strictEqual(cache.getOrLoad(f1), p1);
      cache.getOrLoad(f3);
      assert.equal(cache.size, 2);
      assert.strictEqual(cache.getOrLoad(f1), p1);

      // Modify f1 on disk -> ETag and buffer must refresh immediately
      fs.writeFileSync(f1, 'console.log("a-v2");'.repeat(110));
      const p1Updated = cache.getOrLoad(f1);
      assert.notStrictEqual(p1Updated, p1);
      assert.notEqual(p1Updated.etag, p1.etag);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('StaticAssetCache.getOrLoadAsync coalesces concurrent cold reads off main thread and revalidates on disk change', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-http-comp-async-lru-'));
    try {
      const f1 = path.join(tmpDir, 'bundle.js');
      fs.writeFileSync(f1, 'export const v = 1;\n'.repeat(100));
      const st1 = await fs.promises.stat(f1);

      let asyncReadCalls = 0;
      const origReadFile = fs.promises.readFile;
      t.mock.method(fs.promises, 'readFile', (async (...args: Parameters<typeof fs.promises.readFile>) => {
        asyncReadCalls += 1;
        return origReadFile(...args);
      }) as typeof fs.promises.readFile);

      const cache = new StaticAssetCache({ maxEntries: 4, maxTotalBytes: 64 * 1024 });
      const [pA, pB, pC] = await Promise.all([
        cache.getOrLoadAsync(f1, st1),
        cache.getOrLoadAsync(f1, st1),
        cache.getOrLoadAsync(f1, st1),
      ]);
      assert.strictEqual(pA, pB);
      assert.strictEqual(pB, pC);
      assert.equal(asyncReadCalls, 1, 'concurrent cold async loads must coalesce into 1 readFile call');

      const warm = await cache.getOrLoadAsync(f1, st1);
      assert.strictEqual(warm, pA);
      assert.equal(asyncReadCalls, 1);

      await fs.promises.writeFile(f1, 'export const v = 222;\n'.repeat(120));
      const updated = await cache.getOrLoadAsync(f1);
      assert.notStrictEqual(updated, pA);
      assert.notEqual(updated.etag, pA.etag);
      assert.equal(asyncReadCalls, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('deduplicates concurrent cold async br/gzip compression and cleans up pending state on success and error', async () => {
    const bigRaw = Buffer.from('Leaf Phase 0 async brotli payload '.repeat(12_000), 'utf8');
    const payload = createCompressedPayload(bigRaw);

    let brCalls = 0;
    const origBrotli = zlib.brotliCompress;
    const brSpy = mock.method(
      zlib,
      'brotliCompress',
      ((buf: zlib.InputType, opts: zlib.BrotliOptions, cb: zlib.CompressCallback) => {
        brCalls += 1;
        return origBrotli(buf, opts, cb);
      }) as typeof zlib.brotliCompress,
    );

    let gzCalls = 0;
    const origGzip = zlib.gzip;
    const gzSpy = mock.method(
      zlib,
      'gzip',
      ((buf: zlib.InputType, opts: zlib.ZlibOptions, cb: zlib.CompressCallback) => {
        gzCalls += 1;
        return origGzip(buf, opts, cb);
      }) as typeof zlib.gzip,
    );

    try {
      // 8 concurrent cold br hits -> exactly 1 libuv brotliCompress call and shared buffer
      const brResults = await Promise.all(
        Array.from({ length: 8 }, () => selectEncodedBufferAsync(payload, 'gzip, br')),
      );
      assert.equal(brCalls, 1, 'concurrent cold br hits must deduplicate to a single compression');
      assert.equal(payload.brPending, undefined, 'brPending must be cleared after completion');
      assert.ok(payload.br instanceof Buffer);
      for (const r of brResults) {
        assert.equal(r.encoding, 'br');
        assert.strictEqual(r.body, payload.br);
      }
      assert.equal(zlib.brotliDecompressSync(brResults[0]!.body).toString('utf8'), bigRaw.toString('utf8'));

      // 8 concurrent cold gzip hits -> exactly 1 libuv gzip call and shared buffer
      const gzResults = await Promise.all(
        Array.from({ length: 8 }, () => selectEncodedBufferAsync(payload, 'gzip')),
      );
      assert.equal(gzCalls, 1, 'concurrent cold gzip hits must deduplicate to a single compression');
      assert.equal(payload.gzipPending, undefined, 'gzipPending must be cleared after completion');
      assert.ok(payload.gzip instanceof Buffer);
      for (const r of gzResults) {
        assert.equal(r.encoding, 'gzip');
        assert.strictEqual(r.body, payload.gzip);
      }
      assert.equal(zlib.gunzipSync(gzResults[0]!.body).toString('utf8'), bigRaw.toString('utf8'));

      // Warm hit reuses cached buffer without invoking zlib again
      const warm = await selectEncodedBufferAsync(payload, 'br');
      assert.strictEqual(warm.body, payload.br);
      assert.equal(brCalls, 1);
    } finally {
      brSpy.mock.restore();
      gzSpy.mock.restore();
    }

    // Incompressible payload falls back to identity and caches null
    const randPayload = createCompressedPayload(crypto.randomBytes(4096));
    assert.equal(await compressBufferAsync(randPayload.raw, 'gzip'), null);
    const randRes = await selectEncodedBufferAsync(randPayload, 'gzip');
    assert.equal(randRes.encoding, 'identity');
    assert.strictEqual(randRes.body, randPayload.raw);
    assert.equal(randPayload.gzip, null);
    assert.equal(randPayload.gzipPending, undefined);

    // Failure during async compression clears pending ref so subsequent requests can retry
    const failPayload = createCompressedPayload(Buffer.from('retryable '.repeat(500), 'utf8'));
    const failSpy = mock.method(
      zlib,
      'brotliCompress',
      ((_buf: zlib.InputType, _opts: zlib.BrotliOptions, cb: zlib.CompressCallback) => {
        setImmediate(() => cb(new Error('simulated_zlib_failure'), Buffer.alloc(0)));
      }) as typeof zlib.brotliCompress,
    );
    try {
      const settled = await Promise.allSettled([
        selectEncodedBufferAsync(failPayload, 'br'),
        selectEncodedBufferAsync(failPayload, 'br'),
      ]);
      assert.equal(settled[0]!.status, 'rejected');
      assert.equal(settled[1]!.status, 'rejected');
      assert.equal(failPayload.brPending, undefined, 'brPending must clear on failure');
      assert.equal(failPayload.br, undefined, 'failed compression must not poison cached br');
    } finally {
      failSpy.mock.restore();
    }

    const retried = await selectEncodedBufferAsync(failPayload, 'br');
    assert.equal(retried.encoding, 'br');
    assert.equal(zlib.brotliDecompressSync(retried.body).toString('utf8'), failPayload.raw.toString('utf8'));
  });

  it('serves async 200/304/HEAD/strong-ETag, records compressMs before writeHead, and uses zero-await fast path for small/warm payloads', async () => {
    const raw = Buffer.from(JSON.stringify({ ok: true, data: 'async-response '.repeat(8000) }), 'utf8');
    const weakPayload = createCompressedPayload(raw, { weak: true, prefix: 'r' });
    const strongPayload = createCompressedPayload(raw);
    const smallPayload = createCompressedPayload(Buffer.from('{"ok":true}', 'utf8'), { weak: true, prefix: 'r' });

    // Fast-path check: small payload writes synchronously without yielding
    let syncWriteHeadCalled = false;
    const fakeRes = {
      writableEnded: false,
      destroyed: false,
      headersSent: false,
      writeHead: () => { syncWriteHeadCalled = true; },
      end: () => {},
    } as unknown as http.ServerResponse;
    const smallPromise = sendCompressedPayloadAsync(
      { headers: { 'accept-encoding': 'br, gzip' } } as http.IncomingMessage,
      fakeRes,
      smallPayload,
      { contentType: 'application/json; charset=utf-8', cacheControl: 'no-cache' },
    );
    assert.equal(syncWriteHeadCalled, true, 'small payload must hit zero-await fast path');
    await smallPromise;

    const server = http.createServer((req, res) => {
      const timings: Record<string, number> = {};
      const pathname = req.url ?? '/weak';
      beginGatewayRequestObservability(res, `/api${pathname}`, req.method ?? 'GET', timings);
      const payload = pathname === '/strong' ? strongPayload : weakPayload;
      sendCompressedPayloadAsync(req, res, payload, {
        contentType: 'application/json; charset=utf-8',
        cacheControl: 'no-cache',
        method: req.method,
        onCompressed: (ms) => recordResponseStage(res, 'compressMs', ms),
      }).catch(() => {
        if (!res.writableEnded && !res.destroyed) res.destroy();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const weakUrl = `http://127.0.0.1:${port}/weak`;
    const strongUrl = `http://127.0.0.1:${port}/strong`;

    try {
      const brRes = await rawHttpRequest(weakUrl, { headers: { 'Accept-Encoding': 'gzip, br' } });
      assert.equal(brRes.status, 200);
      assert.equal(brRes.headers['content-encoding'], 'br');
      assert.equal(brRes.headers.vary, 'Accept-Encoding');
      assert.equal(brRes.headers.etag, weakPayload.etag);
      assert.match(String(brRes.headers['server-timing'] ?? ''), /\bcompress;dur=\d+\.\d{2}\b/);
      assert.equal(zlib.brotliDecompressSync(brRes.body).toString('utf8'), raw.toString('utf8'));

      // Warm payload must also hit zero-await fast path
      let warmSyncWriteHead = false;
      const warmFakeRes = {
        writableEnded: false,
        destroyed: false,
        headersSent: false,
        writeHead: () => { warmSyncWriteHead = true; },
        end: () => {},
      } as unknown as http.ServerResponse;
      const warmPromise = sendCompressedPayloadAsync(
        { headers: { 'accept-encoding': 'br' } } as http.IncomingMessage,
        warmFakeRes,
        weakPayload,
        { contentType: 'application/json; charset=utf-8', cacheControl: 'no-cache' },
      );
      assert.equal(warmSyncWriteHead, true, 'cached br payload must hit zero-await fast path');
      await warmPromise;

      const headRes = await rawHttpRequest(weakUrl, { method: 'HEAD', headers: { 'Accept-Encoding': 'br' } });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers['content-encoding'], 'br');
      assert.equal(headRes.headers['content-length'], String(brRes.body.byteLength));
      assert.equal(headRes.body.byteLength, 0);

      const notMod = await rawHttpRequest(weakUrl, {
        headers: { 'Accept-Encoding': 'br', 'If-None-Match': weakPayload.etag },
      });
      assert.equal(notMod.status, 304);
      assert.equal(notMod.body.byteLength, 0);

      const sBr = await rawHttpRequest(strongUrl, { headers: { 'Accept-Encoding': 'br' } });
      const sGz = await rawHttpRequest(strongUrl, { headers: { 'Accept-Encoding': 'gzip' } });
      assert.equal(sBr.headers.etag, formatVariantEtag(strongPayload.etag, 'br'));
      assert.equal(sGz.headers.etag, formatVariantEtag(strongPayload.etag, 'gzip'));
      assert.equal(zlib.gunzipSync(sGz.body).toString('utf8'), raw.toString('utf8'));

      const sBr304 = await rawHttpRequest(strongUrl, {
        headers: { 'Accept-Encoding': 'br', 'If-None-Match': String(sBr.headers.etag) },
      });
      assert.equal(sBr304.status, 304);
      assert.equal(sBr304.headers.etag, sBr.headers.etag);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('skips writeHead safely when client disconnects while async compression is in flight', async () => {
    const raw = Buffer.from('early-disconnect-test '.repeat(5000), 'utf8');
    const payload = createCompressedPayload(raw);

    let releaseCompression!: () => void;
    const origBrotli = zlib.brotliCompress;
    const delaySpy = mock.method(
      zlib,
      'brotliCompress',
      ((buf: zlib.InputType, opts: zlib.BrotliOptions, cb: zlib.CompressCallback) => {
        releaseCompression = () => origBrotli(buf, opts, cb);
      }) as typeof zlib.brotliCompress,
    );

    let writeHeadCalls = 0;
    let endCalls = 0;
    const fakeRes = {
      writableEnded: false,
      destroyed: false,
      headersSent: false,
      writeHead: () => {
        writeHeadCalls += 1;
        throw new Error('ERR_HTTP_HEADERS_SENT_SHOULD_NOT_HAPPEN');
      },
      end: () => {
        endCalls += 1;
      },
    } as unknown as http.ServerResponse;

    try {
      const sendPromise = sendCompressedPayloadAsync(
        { headers: { 'accept-encoding': 'br' } } as http.IncomingMessage,
        fakeRes,
        payload,
        { contentType: 'text/plain; charset=utf-8', cacheControl: 'no-cache' },
      );

      // Client disconnects before compression finishes
      (fakeRes as { destroyed: boolean }).destroyed = true;
      releaseCompression();

      await sendPromise;
      assert.equal(writeHeadCalls, 0, 'must not call writeHead after res.destroyed');
      assert.equal(endCalls, 0, 'must not call end after res.destroyed');
      assert.ok(payload.br instanceof Buffer, 'completed compression should still warm cache');
      assert.equal(payload.brPending, undefined);
    } finally {
      delaySpy.mock.restore();
    }
  });

  it('does not block the main event loop during large async Brotli compression', async () => {
    // Build a ~2 MB realistic JS/JSON payload so Brotli quality 6 runs long enough on libuv
    // for event-loop turns to interleave deterministically.
    const chunk = JSON.stringify({
      id: 'I102',
      title: 'Gateway single-process async brotli non-blocking verification',
      lines: Array.from({ length: 40 }, (_, i) => `line-${i}: ${'abcdef0123456789'.repeat(4)}`),
    });
    const bigBuf = Buffer.from(chunk.repeat(600), 'utf8');
    assert.ok(bigBuf.byteLength > 1_500_000);

    let eventLoopTicksDuringCompress = 0;
    let running = true;
    const scheduleTick = () => {
      if (!running) return;
      eventLoopTicksDuringCompress += 1;
      setImmediate(scheduleTick);
    };
    setImmediate(scheduleTick);

    const results = await Promise.all([
      compressBufferAsync(bigBuf, 'br', { brotliQuality: 6 }),
      compressBufferAsync(bigBuf, 'gzip', { gzipLevel: 6 }),
    ]).finally(() => {
      running = false;
    });

    assert.ok(results[0] instanceof Buffer);
    assert.ok(results[1] instanceof Buffer);
    assert.equal(zlib.brotliDecompressSync(results[0]!).byteLength, bigBuf.byteLength);
    assert.equal(zlib.gunzipSync(results[1]!).byteLength, bigBuf.byteLength);
    assert.ok(
      eventLoopTicksDuringCompress >= 3,
      `expected event loop to keep ticking during async compression, saw ${eventLoopTicksDuringCompress} ticks`,
    );
  });

  it('negotiateEncoding honors *;q=... wildcard weights for identity and fallback encodings', () => {
    assert.equal(negotiateEncoding('br;q=0.2, gzip;q=0.2, *;q=0.9'), 'identity');
    assert.equal(negotiateEncoding('br;q=0.2, gzip;q=0.5, *;q=0.4'), 'gzip');
    assert.equal(negotiateEncoding('br;q=0.2, *;q=0.9'), 'gzip');
    assert.equal(negotiateEncoding('br;q=0.2, gzip;q=0.2, identity;q=0.1, *;q=0.9'), 'br');
    assert.equal(negotiateEncoding('*'), 'br');
  });
});
