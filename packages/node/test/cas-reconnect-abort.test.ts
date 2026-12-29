import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  CasHttpBlobSyncAdapter,
  ControlPlaneWssServer,
  LeafNodeClient,
  computeSha256,
} from '../src/index.ts';
import { createDeferred } from './helpers/async.ts';
import { createTcpProxy } from './helpers/wss.ts';

function makeTempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

describe('CAS HTTP dead-socket abort & immediate retry on WSS reconnect', () => {
  it('aborts stalled pre-reconnect CAS push/pull/pullToFile requests immediately when LeafNodeClient reconnects', async (t) => {
    const tmp = makeTempDir('leaf-cas-reconnect-abort-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const server = new ControlPlaneWssServer({ heartbeatIntervalMs: 5_000, graceDisconnectMs: 30_000 });
    const addr = await server.listen();
    const proxy = await createTcpProxy(addr.port);
    const nodeId = 'node-cas-reconnect-1';
    const baseUrl = `http://127.0.0.1:${proxy.port}`;

    let reconnectedCount = 0;
    const secondHelloAck = createDeferred<void>();
    const client = new LeafNodeClient({
      nodeId,
      url: proxy.url,
      reconnectBaseMs: 20,
      reconnectMaxMs: 40,
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onConnected: () => {
        reconnectedCount += 1;
        if (reconnectedCount >= 2) secondHelloAck.resolve();
      },
      onTurn: async () => ({ outcome: 'ok' }),
    });

    const blobData = Buffer.from('reconnected-cas-payload-bytes');
    const blobSha = computeSha256(blobData);
    const pushFirstStarted = createDeferred<void>();
    const pullFirstStarted = createDeferred<void>();
    const pullFileFirstStarted = createDeferred<void>();
    const headFirstStarted = createDeferred<void>();
    const counts = { PUT: 0, GET: 0, HEAD: 0 };
    const abortedFirst = { PUT: false, GET: false, HEAD: false };

    const adapter = new CasHttpBlobSyncAdapter({
      baseUrl,
      nodeId,
      authToken: 'tok-reconnect',
      timeoutMs: 120_000,
      retryBaseDelayMs: 60_000,
      retryMaxDelayMs: 60_000,
      fetchImpl: (async (_url, init) => {
        const method = (init?.method ?? 'GET').toUpperCase() as 'PUT' | 'GET' | 'HEAD';
        counts[method] += 1;
        const attempt = counts[method];
        const sig = init?.signal as AbortSignal | undefined;

        // First PUT, first two GETs (pull + pullToFile), and first HEAD simulate dead sockets hanging up to 120s.
        const shouldHang =
          (method === 'PUT' && attempt === 1) ||
          (method === 'HEAD' && attempt === 1) ||
          (method === 'GET' && attempt <= 2);
        if (shouldHang) {
          if (method === 'PUT') pushFirstStarted.resolve();
          if (method === 'HEAD') headFirstStarted.resolve();
          if (method === 'GET' && attempt === 1) pullFirstStarted.resolve();
          if (method === 'GET' && attempt === 2) pullFileFirstStarted.resolve();
          return await new Promise<Response>((_resolve, reject) => {
            const onAbort = () => {
              abortedFirst[method] = true;
              reject(sig?.reason ?? new DOMException('Aborted', 'AbortError'));
            };
            if (sig?.aborted) {
              onAbort();
              return;
            }
            sig?.addEventListener('abort', onAbort, { once: true });
          });
        }

        if (method === 'PUT') return new Response(null, { status: 200 });
        if (method === 'HEAD') return new Response(null, { status: 200 });
        return new Response(blobData, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      }) as typeof fetch,
    });

    try {
      await client.connect();

      const destPath = path.join(tmp, 'pulled.bin');
      const startedAt = performance.now();
      const pushPromise = adapter.push(blobSha, blobData);
      const pullPromise = adapter.pull(blobSha);
      const pullFilePromise = adapter.pullToFile(blobSha, destPath);
      const headPromise = adapter.head(blobSha);

      await Promise.all([
        pushFirstStarted.promise,
        pullFirstStarted.promise,
        pullFileFirstStarted.promise,
        headFirstStarted.promise,
      ]);

      // Simulate hotspot/Wi-Fi switch: drop TCP on WSS and let LeafNodeClient reconnect immediately.
      proxy.dropAll();
      await secondHelloAck.promise;

      const [, pulled, pulledFile, exists] = await Promise.all([
        pushPromise,
        pullPromise,
        pullFilePromise,
        headPromise,
      ]);
      const elapsedMs = performance.now() - startedAt;

      assert.equal(abortedFirst.PUT, true);
      assert.equal(abortedFirst.GET, true);
      assert.equal(abortedFirst.HEAD, true);
      assert.equal(counts.PUT, 2);
      assert.equal(counts.GET, 4);
      assert.equal(counts.HEAD, 2);
      assert.deepEqual(pulled?.data, blobData);
      assert.equal(pulledFile?.bytes, blobData.byteLength);
      assert.deepEqual(fs.readFileSync(destPath), blobData);
      assert.equal(exists, true);
      assert.ok(elapsedMs < 5_000, `expected fast reconnect recovery instead of 120s stall, took ${elapsedMs.toFixed(1)}ms`);
    } finally {
      await client.close();
      await proxy.close();
      await server.close();
    }
  });

  it('wakes backed-off CAS pulls immediately on reconnect and isolates sibling nodes on the same Gateway baseUrl', async () => {
    const server = new ControlPlaneWssServer({ heartbeatIntervalMs: 5_000, graceDisconnectMs: 30_000 });
    const addr = await server.listen();
    const proxyA = await createTcpProxy(addr.port);
    const proxyB = await createTcpProxy(addr.port);

    // Both nodes point at the same canonical baseUrl (via server port), differentiated by nodeId.
    const sharedBaseUrl = `http://127.0.0.1:${addr.port}`;
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/node`;

    let aConnects = 0;
    const aReconnected = createDeferred<void>();
    const clientA = new LeafNodeClient({
      nodeId: 'node-iso-a',
      url: wsUrl,
      reconnectBaseMs: 20,
      reconnectMaxMs: 40,
      runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onConnected: () => {
        aConnects += 1;
        if (aConnects >= 2) aReconnected.resolve();
      },
      onTurn: async () => ({ outcome: 'ok' }),
    });

    const payload = Buffer.from('wake-backoff-payload');
    const sha = computeSha256(payload);
    let aAttempts = 0;
    const aFirstFailed = createDeferred<void>();
    const adapterA = new CasHttpBlobSyncAdapter({
      baseUrl: sharedBaseUrl,
      nodeId: 'node-iso-a',
      authToken: 'tok-a',
      retryBaseDelayMs: 60_000,
      retryMaxDelayMs: 60_000,
      fetchImpl: (async () => {
        aAttempts += 1;
        if (aAttempts === 1) {
          aFirstFailed.resolve();
          throw new Error('ECONNRESET');
        }
        return new Response(payload, { status: 200 });
      }) as typeof fetch,
    });

    let bAborted = false;
    const bStarted = createDeferred<void>();
    const releaseB = createDeferred<void>();
    const adapterB = new CasHttpBlobSyncAdapter({
      baseUrl: sharedBaseUrl,
      nodeId: 'node-iso-b',
      authToken: 'tok-b',
      timeoutMs: 30_000,
      fetchImpl: (async (_url, init) => {
        bStarted.resolve();
        const sig = init?.signal as AbortSignal | undefined;
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            bAborted = true;
            reject(sig?.reason ?? new Error('aborted'));
          };
          sig?.addEventListener('abort', onAbort, { once: true });
          void releaseB.promise.then(() => {
            sig?.removeEventListener('abort', onAbort);
            resolve();
          });
        });
        return new Response(payload, { status: 200 });
      }) as typeof fetch,
    });

    try {
      await clientA.connect();
      const bPull = adapterB.pull(sha);
      await bStarted.promise;

      // Start A's pull: attempt 1 fails with ECONNRESET and enters a 60s backoff sleep.
      const startedAt = performance.now();
      const aPull = adapterA.pull(sha);
      await aFirstFailed.promise;
      await new Promise((r) => setTimeout(r, 30));

      // Force disconnect node-iso-a on server -> clientA reconnects -> adapterA wakes immediately from 60s sleep.
      const ownerA = server.getActiveOwnerConnId('node-iso-a')!;
      assert.ok(server.disconnectNodeConn('node-iso-a', ownerA, 'hotspot_switch', 1012));
      await aReconnected.promise;

      const resA = await aPull;
      const elapsedMs = performance.now() - startedAt;
      assert.deepEqual(resA?.data, payload);
      assert.equal(aAttempts, 2);
      assert.ok(elapsedMs < 5_000, `backed-off pull should wake immediately on reconnect, took ${elapsedMs.toFixed(1)}ms`);

      // Sibling node-iso-b on the same baseUrl must NOT have been aborted by node-iso-a's reconnect.
      assert.equal(bAborted, false);
      releaseB.resolve();
      const resB = await bPull;
      assert.deepEqual(resB?.data, payload);

      // Caller abort still rejects immediately without retrying even if transport reconnects.
      const callerAc = new AbortController();
      const callerAdapter = new CasHttpBlobSyncAdapter({
        baseUrl: sharedBaseUrl,
        nodeId: 'node-iso-a',
        authToken: 'tok-a',
        fetchImpl: (async (_url, init) => {
          const sig = init?.signal as AbortSignal | undefined;
          return await new Promise<Response>((_res, rej) => {
            sig?.addEventListener('abort', () => rej(sig.reason), { once: true });
          });
        }) as typeof fetch,
      });
      const callerPull = callerAdapter.pull(sha, { signal: callerAc.signal });
      callerAc.abort(new Error('caller_cancelled'));
      await assert.rejects(() => callerPull, /caller_cancelled/);
    } finally {
      releaseB.resolve();
      await clientA.close();
      await proxyA.close();
      await proxyB.close();
      await server.close();
    }
  });
});
