import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  BlobIntegrityError,
  CasHttpBlobSyncAdapter,
  ControlPlaneWssServer,
  GatewayNodeWssBridge,
  LeafNodeClient,
  LeafSigNonceCache,
  LocalCasBlobStore,
  PROTOCOL_VERSION,
  SAFE_LEAF_NODE_ID_RE,
  computeSha256,
  createCombinedNodeAuthenticator,
  encodeFrame,
  generateNodeEd25519Keypair,
  mergeAdvertisedCapabilities,
  normalizeLeafSigPath,
  parseNodeTokensInput,
  sanitizeNodeIdCandidate,
  signLeafSigRequest,
  verifyLeafSigRequest,
  verifyMatchingEd25519Keypair,
  type TransportConnection,
} from '../src/index.ts';
import { canonicalizeLeafSigRoutePath } from '../src/leaf-sig.ts';
import { loadNodeTokensFromEnv } from '../src/token-auth.ts';
import { makeTmpDir } from './helpers/tmp.ts';

function hashTokenSha256(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

function captureStderr<T>(fn: () => T): { result: T; stderr: string } {
  const origWrite = process.stderr.write.bind(process.stderr);
  let stderr = '';
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stderr.write;
  try {
    return { result: fn(), stderr };
  } finally {
    process.stderr.write = origWrite;
  }
}

describe('M1b-Gateway: LeafSig Ed25519 Auth, WSS Integration & CAS HTTP Client', () => {
  it('signs and verifies LeafSig requests and rejects replay, skew, tampering, spoofing, and revoked creds', async () => {
    const kpA = generateNodeEd25519Keypair();
    const kpB = generateNodeEd25519Keypair();
    const creds = new Map<string, { publicKeyPem: string; status: 'active' | 'revoked'; credentialId: string }>([
      ['node-alpha', { publicKeyPem: kpA.publicKeyPem, status: 'active', credentialId: 'cred-a' }],
      ['node-revoked', { publicKeyPem: kpB.publicKeyPem, status: 'revoked', credentialId: 'cred-b' }],
    ]);
    let nowMs = 1_700_000_100_000;
    const nonceCache = new LeafSigNonceCache({ ttlMs: 120_000, maxEntries: 3 });
    const resolveCredential = (nodeId: string) => creds.get(nodeId) ?? null;

    const body = Buffer.from('hello-cas-payload', 'utf8');
    const signed = signLeafSigRequest({
      method: 'PUT',
      path: '/api/node/cas/abc',
      nodeId: 'node-alpha',
      privateKeyPem: kpA.privateKeyPem,
      body,
      ts: nowMs,
    });

    // Happy path
    const okRes = await verifyLeafSigRequest({
      authorization: signed.authorization,
      method: 'PUT',
      path: '/api/node/cas/abc',
      body,
      resolveCredential,
      nonceCache,
      now: () => nowMs,
    });
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.nodeId, 'node-alpha');
      assert.equal(okRes.credentialId, 'cred-a');
    }

    // Nonce replay MUST be rejected
    const replayRes = await verifyLeafSigRequest({
      authorization: signed.authorization,
      method: 'PUT',
      path: '/api/node/cas/abc',
      body,
      resolveCredential,
      nonceCache,
      now: () => nowMs + 1000,
    });
    assert.deepEqual(replayRes, { ok: false, reason: 'nonce_replayed' });

    // Clock skew (> 60s past & future) MUST be rejected; exact 60_000ms boundary accepted
    const pastSkew = signLeafSigRequest({
      method: 'GET', path: '/ws/node', nodeId: 'node-alpha', privateKeyPem: kpA.privateKeyPem, ts: nowMs - 60_001,
    });
    assert.deepEqual(
      await verifyLeafSigRequest({
        authorization: pastSkew.authorization, method: 'GET', path: '/ws/node', resolveCredential, nonceCache, now: () => nowMs,
      }),
      { ok: false, reason: 'clock_skew_exceeded' },
    );

    const futureSkew = signLeafSigRequest({
      method: 'GET', path: '/ws/node', nodeId: 'node-alpha', privateKeyPem: kpA.privateKeyPem, ts: nowMs + 60_001,
    });
    assert.deepEqual(
      await verifyLeafSigRequest({
        authorization: futureSkew.authorization, method: 'GET', path: '/ws/node', resolveCredential, nonceCache, now: () => nowMs,
      }),
      { ok: false, reason: 'clock_skew_exceeded' },
    );

    const boundaryOk = signLeafSigRequest({
      method: 'GET', path: '/ws/node', nodeId: 'node-alpha', privateKeyPem: kpA.privateKeyPem, ts: nowMs - 60_000,
    });
    assert.equal(
      (await verifyLeafSigRequest({
        authorization: boundaryOk.authorization, method: 'GET', path: '/ws/node', resolveCredential, nonceCache, now: () => nowMs,
      })).ok,
      true,
    );

    // Method tampering
    const fresh = signLeafSigRequest({
      method: 'GET', path: '/api/node/cas/123', nodeId: 'node-alpha', privateKeyPem: kpA.privateKeyPem, ts: nowMs,
    });
    assert.deepEqual(
      await verifyLeafSigRequest({
        authorization: fresh.authorization, method: 'PUT', path: '/api/node/cas/123', resolveCredential, nonceCache, now: () => nowMs,
      }),
      { ok: false, reason: 'signature_mismatch' },
    );

    // Path tampering
    assert.deepEqual(
      await verifyLeafSigRequest({
        authorization: fresh.authorization, method: 'GET', path: '/api/node/cas/456', resolveCredential, nonceCache, now: () => nowMs,
      }),
      { ok: false, reason: 'signature_mismatch' },
    );

    // Body tampering
    const bodySigned = signLeafSigRequest({
      method: 'PUT', path: '/api/node/cas/123', nodeId: 'node-alpha', privateKeyPem: kpA.privateKeyPem, body: Buffer.from('original'), ts: nowMs,
    });
    assert.deepEqual(
      await verifyLeafSigRequest({
        authorization: bodySigned.authorization, method: 'PUT', path: '/api/node/cas/123', body: Buffer.from('tampered'), resolveCredential, nonceCache, now: () => nowMs,
      }),
      { ok: false, reason: 'signature_mismatch' },
    );

    // nodeId spoofing (signing with key B while claiming node-alpha)
    const spoofed = signLeafSigRequest({
      method: 'GET', path: '/ws/node', nodeId: 'node-alpha', privateKeyPem: kpB.privateKeyPem, ts: nowMs,
    });
    assert.deepEqual(
      await verifyLeafSigRequest({
        authorization: spoofed.authorization, method: 'GET', path: '/ws/node', resolveCredential, nonceCache, now: () => nowMs,
      }),
      { ok: false, reason: 'signature_mismatch' },
    );

    // Revoked credential fails closed
    const revokedReq = signLeafSigRequest({
      method: 'GET', path: '/ws/node', nodeId: 'node-revoked', privateKeyPem: kpB.privateKeyPem, ts: nowMs,
    });
    assert.deepEqual(
      await verifyLeafSigRequest({
        authorization: revokedReq.authorization, method: 'GET', path: '/ws/node', resolveCredential, nonceCache, now: () => nowMs,
      }),
      { ok: false, reason: 'credential_revoked' },
    );

    // Invalid nodeId syntax rejected before lookup
    assert.deepEqual(
      await verifyLeafSigRequest({
        authorization: `LeafSig nodeId=../bad,ts=${nowMs},nonce=0123456789abcdef,sig=${'A'.repeat(86)}`,
        method: 'GET',
        path: '/ws/node',
        resolveCredential,
        nonceCache,
        now: () => nowMs,
      }),
      { ok: false, reason: 'invalid_node_id' },
    );

    // B1: Bounded nonce cache NEVER evicts unexpired entries; fails closed (nonce_cache_full)
    const bounded = new LeafSigNonceCache({ ttlMs: 120_000, maxEntries: 2, maxPerNodeEntries: 2 });
    assert.deepEqual(bounded.checkAndRecord('n1', 'aaaaaaaaaaaaaaaa', nowMs), { ok: true });
    assert.deepEqual(bounded.checkAndRecord('n1', 'bbbbbbbbbbbbbbbb', nowMs), { ok: true });
    assert.deepEqual(bounded.checkAndRecord('n1', 'cccccccccccccccc', nowMs), { ok: false, reason: 'nonce_cache_full' });
    assert.equal(bounded.size, 2);
    // Original unexpired nonce must still be rejected as replayed (not evicted!)
    assert.deepEqual(bounded.checkAndRecord('n1', 'aaaaaaaaaaaaaaaa', nowMs), { ok: false, reason: 'nonce_replayed' });
    // After expiry (expiresAt < nowMs), entries prune and new nonces succeed
    assert.deepEqual(bounded.checkAndRecord('n1', 'cccccccccccccccc', nowMs + 120_001), { ok: true });
    assert.equal(bounded.size, 1);

    // B1: Per-node quota isolation — one node filling its quota cannot starve another node
    const isolatedCache = new LeafSigNonceCache({ maxEntries: 4, maxPerNodeEntries: 2 });
    const credsMulti = new Map<string, { publicKeyPem: string; status: 'active' }>([
      ['node-alpha', { publicKeyPem: kpA.publicKeyPem, status: 'active' }],
      ['node-beta', { publicKeyPem: kpB.publicKeyPem, status: 'active' }],
    ]);
    const resolveMulti = (id: string) => credsMulti.get(id) ?? null;
    for (let i = 0; i < 2; i += 1) {
      const s = signLeafSigRequest({ method: 'GET', path: '/ws/node', nodeId: 'node-alpha', privateKeyPem: kpA.privateKeyPem, ts: nowMs });
      assert.equal((await verifyLeafSigRequest({ authorization: s.authorization, method: 'GET', path: '/ws/node', resolveCredential: resolveMulti, nonceCache: isolatedCache, now: () => nowMs })).ok, true);
    }
    const alphaOverflow = signLeafSigRequest({ method: 'GET', path: '/ws/node', nodeId: 'node-alpha', privateKeyPem: kpA.privateKeyPem, ts: nowMs });
    assert.deepEqual(
      await verifyLeafSigRequest({ authorization: alphaOverflow.authorization, method: 'GET', path: '/ws/node', resolveCredential: resolveMulti, nonceCache: isolatedCache, now: () => nowMs }),
      { ok: false, reason: 'nonce_cache_full' },
    );
    const betaReq = signLeafSigRequest({ method: 'GET', path: '/ws/node', nodeId: 'node-beta', privateKeyPem: kpB.privateKeyPem, ts: nowMs });
    assert.equal(
      (await verifyLeafSigRequest({ authorization: betaReq.authorization, method: 'GET', path: '/ws/node', resolveCredential: resolveMulti, nonceCache: isolatedCache, now: () => nowMs })).ok,
      true,
    );

    // B1: Exact 1ms TTL boundary replay rejection at t0 + 2 * maxSkewMs for future-skewed ts = t0 + maxSkewMs
    const boundaryCache = new LeafSigNonceCache({ maxEntries: 10 });
    const maxSkewMs = 60_000;
    const t0 = 1_700_000_500_000;
    const futureBoundSigned = signLeafSigRequest({
      method: 'GET', path: '/ws/node', nodeId: 'node-alpha', privateKeyPem: kpA.privateKeyPem, ts: t0 + maxSkewMs,
    });
    assert.equal(
      (await verifyLeafSigRequest({
        authorization: futureBoundSigned.authorization, method: 'GET', path: '/ws/node',
        resolveCredential: resolveMulti, nonceCache: boundaryCache, maxSkewMs, now: () => t0,
      })).ok,
      true,
    );
    // At t0 + 2*maxSkewMs, |now - ts| == maxSkewMs (timestamp still valid), MUST reject as nonce_replayed!
    assert.deepEqual(
      await verifyLeafSigRequest({
        authorization: futureBoundSigned.authorization, method: 'GET', path: '/ws/node',
        resolveCredential: resolveMulti, nonceCache: boundaryCache, maxSkewMs, now: () => t0 + 2 * maxSkewMs,
      }),
      { ok: false, reason: 'nonce_replayed' },
    );
    // At t0 + 2*maxSkewMs + 1, timestamp itself is outside skew window
    assert.deepEqual(
      await verifyLeafSigRequest({
        authorization: futureBoundSigned.authorization, method: 'GET', path: '/ws/node',
        resolveCredential: resolveMulti, nonceCache: boundaryCache, maxSkewMs, now: () => t0 + 2 * maxSkewMs + 1,
      }),
      { ok: false, reason: 'clock_skew_exceeded' },
    );

    // Polish: invalid URL path, leading-zero ts, and non-canonical base64url sig rejected cleanly
    assert.deepEqual(normalizeLeafSigPath('http://[::1'), { ok: false, reason: 'invalid_path' });
    assert.deepEqual(
      await verifyLeafSigRequest({
        authorization: betaReq.authorization, method: 'GET', path: 'http://[::1',
        resolveCredential: resolveMulti, now: () => nowMs,
      }),
      { ok: false, reason: 'invalid_path' },
    );
    assert.deepEqual(
      await verifyLeafSigRequest({
        authorization: `LeafSig nodeId=node-alpha,ts=0${nowMs},nonce=0123456789abcdef,sig=${'A'.repeat(86)}`,
        method: 'GET', path: '/ws/node', resolveCredential: resolveMulti, now: () => nowMs,
      }),
      { ok: false, reason: 'invalid_timestamp' },
    );
    // Non-canonical trailing bits in 86-char base64url sig (last char 'B' has trailing bit 0 set while 'A' is canonical)
    const nonCanonSig = `${'A'.repeat(85)}B`;
    assert.deepEqual(
      await verifyLeafSigRequest({
        authorization: `LeafSig nodeId=node-alpha,ts=${nowMs},nonce=0123456789abcdef,sig=${nonCanonSig}`,
        method: 'GET', path: '/ws/node', resolveCredential: resolveMulti, now: () => nowMs,
      }),
      { ok: false, reason: 'invalid_signature_encoding' },
    );
  });

  it('supports LeafSig alongside backward-compatible static Bearer auth on ControlPlaneWssServer and kicks on disconnectNode', async () => {
    const kp = generateNodeEd25519Keypair();
    let status: 'active' | 'revoked' = 'active';
    const combined = createCombinedNodeAuthenticator({
      tokens: parseNodeTokensInput({ 'legacy-node': 'static-secret-token' }),
      resolveCredential: async (nodeId) =>
        nodeId === 'leafsig-node' ? { publicKeyPem: kp.publicKeyPem, status, credentialId: 'cred-1' } : null,
    });

    const server = new ControlPlaneWssServer({
      host: '127.0.0.1',
      port: 0,
      heartbeatIntervalMs: 5_000,
      authenticate: combined.authenticateUpgrade,
    });
    const addr = await server.listen();

    const legacyClient = new LeafNodeClient({
      nodeId: 'legacy-node',
      url: addr.url,
      authToken: 'static-secret-token',
      runtimes: [{ agentType: 'pi', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async () => ({ outcome: 'ok' }),
    });
    const leafSigClient = new LeafNodeClient({
      nodeId: 'leafsig-node',
      url: addr.url,
      privateKeyPem: kp.privateKeyPem,
      reconnectBaseMs: 5_000,
      runtimes: [{ agentType: 'pi', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      onTurn: async () => ({ outcome: 'ok' }),
    });

    try {
      const [ack1, ack2] = await Promise.all([legacyClient.connect(5_000), leafSigClient.connect(5_000)]);
      assert.equal(ack1.nodeId, 'legacy-node');
      assert.equal(ack2.nodeId, 'leafsig-node');
      assert.deepEqual(server.connectedNodeIds().sort(), ['leafsig-node', 'legacy-node']);

      // Spoofing node.hello nodeId with LeafSig auth for 'leafsig-node' must be rejected
      const spoofedClient = new LeafNodeClient({
        nodeId: 'spoofed-other-node',
        url: addr.url,
        headers: {
          Authorization: signLeafSigRequest({
            method: 'GET', path: '/ws/node', nodeId: 'leafsig-node', privateKeyPem: kp.privateKeyPem,
          }).authorization,
        },
        reconnectBaseMs: 10_000,
        runtimes: [],
        onTurn: async () => ({ outcome: 'ok' }),
      });
      let spoofDisconnected = '';
      await assert.rejects(
        new Promise((resolve, reject) => {
          const c = new LeafNodeClient({
            nodeId: 'spoofed-other-node',
            url: addr.url,
            headers: {
              Authorization: signLeafSigRequest({
                method: 'GET', path: '/ws/node', nodeId: 'leafsig-node', privateKeyPem: kp.privateKeyPem,
              }).authorization,
            },
            reconnectBaseMs: 10_000,
            runtimes: [],
            onTurn: async () => ({ outcome: 'ok' }),
            onDisconnected: (r) => { spoofDisconnected = r; },
          });
          c.connect(600).then(resolve, reject).finally(() => { void c.close(); });
        }),
      );
      await spoofedClient.close();
      assert.equal(spoofDisconnected, 'node_id_mismatch');

      // Revoke and kick active leafSigClient
      status = 'revoked';
      const disconnectedPromise = new Promise<string>((resolve) => {
        const orig = leafSigClient.onNotify(() => {});
        orig();
        const check = setInterval(() => {
          if (!leafSigClient.isConnected()) {
            clearInterval(check);
            resolve('disconnected');
          }
        }, 15);
      });
      assert.equal(server.disconnectNode('leafsig-node', 'credential_revoked'), true);
      assert.equal(server.disconnectNode('nonexistent', 'credential_revoked'), false);
      assert.equal(await disconnectedPromise, 'disconnected');
      assert.deepEqual(server.connectedNodeIds(), ['legacy-node']);

      // Reconnect must fail closed with 401
      const retryClient = new LeafNodeClient({
        nodeId: 'leafsig-node',
        url: addr.url,
        privateKeyPem: kp.privateKeyPem,
        reconnectBaseMs: 5_000,
        runtimes: [],
        onTurn: async () => ({ outcome: 'ok' }),
      });
      try {
        await assert.rejects(retryClient.connect(500));
      } finally {
        await retryClient.close();
      }
    } finally {
      await legacyClient.close();
      await leafSigClient.close();
      await server.close();
    }
  });

  it('enforces local integrity checks and rejects symlinks in LocalCasBlobStore & CasHttpBlobSyncAdapter', async () => {
    const dir = makeTmpDir();
    try {
      const store = new LocalCasBlobStore({ rootDir: dir, defaultCodec: 'raw' });
      const prevUmask = process.umask(0o000);
      let res: ReturnType<LocalCasBlobStore['putSync']>;
      try {
        const data = Buffer.from('secure-blob-bytes', 'utf8');
        res = store.putSync(data);
        // Dedup path uses fd-based futimesSync and keeps mode 0o600
        const dedup = store.putSync(data);
        assert.equal(dedup.deduplicated, true);
      } finally {
        process.umask(prevUmask);
      }
      const st = fs.statSync(res.localPath);
      if (process.platform !== 'win32') {
        assert.equal(st.mode & 0o777, 0o600);
      }

      // Symlink at CAS blob path is ignored / refused (POSIX symlink semantics)
      const fakeSha = computeSha256(Buffer.from('symlink-target'));
      if (process.platform !== 'win32') {
        const targetFile = path.join(dir, 'outside.txt');
        fs.writeFileSync(targetFile, 'symlink-target');
        const shard = path.join(dir, fakeSha.slice(0, 2));
        fs.mkdirSync(shard, { recursive: true });
        fs.symlinkSync(targetFile, path.join(shard, fakeSha));
        assert.equal(store.getSync(fakeSha), null);
        assert.throws(() => store.putSync(Buffer.from('symlink-target')), /symlink/i);
      }

      // CasHttpBlobSyncAdapter checks digest before PUT
      const adapter = new CasHttpBlobSyncAdapter({
        baseUrl: 'http://127.0.0.1:9',
        authToken: 'tok',
      });
      await assert.rejects(
        adapter.push(fakeSha, Buffer.from('different-content')),
        BlobIntegrityError,
      );

      // B4: symlink at trace .ref path is rejected on readTrace (POSIX symlink semantics)
      if (process.platform !== 'win32') {
        const targetFile = path.join(dir, 'outside.txt');
        const tracesSubdir = path.join(dir, 'traces');
        fs.mkdirSync(tracesSubdir, { recursive: true });
        fs.symlinkSync(targetFile, path.join(tracesSubdir, 'evil-trace.ref'));
        assert.throws(() => store.readTrace('evil-trace'), /symlink/i);
      }

      // B4: raw GET read enforces fstatSync(fd).size <= maxDecompressBytes
      const bigRaw = Buffer.alloc(4096, 0x42);
      const bigRawSha = computeSha256(bigRaw);
      const smallLimitStore = new LocalCasBlobStore({ rootDir: dir, defaultCodec: 'raw', maxDecompressBytes: 1024 });
      store.putSync(bigRaw);
      assert.throws(
        () => smallLimitStore.getSync(bigRawSha),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE',
      );

      // B4: CasHttpBlobSyncAdapter.pull enforces streaming byte cap on chunked response without Content-Length
      let canceled = false;
      const chunkedSha = computeSha256(Buffer.alloc(2048, 0x33));
      const streamingAdapter = new CasHttpBlobSyncAdapter({
        baseUrl: 'http://127.0.0.1:9',
        authToken: 'tok',
        maxBlobBytes: 512,
        fetchImpl: async () => new Response(
          new ReadableStream({
            pull(controller) {
              controller.enqueue(new Uint8Array(300));
            },
            cancel() {
              canceled = true;
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/octet-stream' } },
        ),
      });
      await assert.rejects(() => streamingAdapter.pull(chunkedSha), /exceeds maxBlobBytes/);
      assert.equal(canceled, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('B2: closes pre-hello and in-flight onBeforeHelloAck sockets on disconnectNode and blocks control.hello_ack', async () => {
    const makeMockConn = () => {
      let open = true;
      let msgHandler: ((p: string) => void) | null = null;
      let closeHandler: ((c: number, r: string) => void) | null = null;
      const sent: string[] = [];
      let closeReason = '';
      const conn: TransportConnection = {
        send: (p) => { sent.push(p); },
        close: (code = 1000, reason = '') => {
          if (!open) return;
          open = false;
          closeReason = reason;
          closeHandler?.(code, reason);
        },
        isOpen: () => open,
        onMessage: (h) => { msgHandler = h; },
        onClose: (h) => { closeHandler = h; },
        onError: () => {},
      };
      return {
        conn,
        sent,
        getCloseReason: () => closeReason,
        emitMessage: (p: string) => { msgHandler?.(p); },
      };
    };

    // Case 1: Revoke during pre-hello (authenticated, before node.hello arrives)
    const server1 = new ControlPlaneWssServer({ helloTimeoutMs: 5_000 });
    try {
      const preHello = makeMockConn();
      server1.attachConnection(preHello.conn, { allowedNodeId: 'node-prehello', authScheme: 'leafsig' });
      assert.equal(server1.disconnectNode('node-prehello', 'credential_revoked'), true);
      assert.equal(preHello.conn.isOpen(), false);
      assert.equal(preHello.getCloseReason(), 'credential_revoked');
      assert.deepEqual(server1.connectedNodeIds(), []);
    } finally {
      await server1.close();
    }

    // Case 2: Revoke while node.hello is paused inside async onBeforeHelloAck
    let releaseHello!: () => void;
    let helloEntered!: () => void;
    const enteredPromise = new Promise<void>((r) => { helloEntered = r; });
    const abortedInfos: Array<{ nodeId: string; ownerConnId: string; closeReason?: string }> = [];
    const server2 = new ControlPlaneWssServer({
      helloTimeoutMs: 5_000,
      onBeforeHelloAck: async () => {
        helloEntered();
        await new Promise<void>((r) => { releaseHello = r; });
      },
      onHelloAborted: (info) => { abortedInfos.push(info); },
    });
    try {
      const inflight = makeMockConn();
      server2.attachConnection(inflight.conn, { allowedNodeId: 'node-inflight', authScheme: 'leafsig' });
      inflight.emitMessage(encodeFrame({
        type: 'node.hello',
        protocolVersion: PROTOCOL_VERSION,
        nodeId: 'node-inflight',
        os: 'linux',
        arch: 'x64',
        runtimes: [],
        activeLeases: [],
        ts: Date.now(),
      }));
      await enteredPromise;

      // Disconnect while onBeforeHelloAck is still in flight
      assert.equal(server2.disconnectNode('node-inflight', 'credential_revoked'), true);
      assert.equal(inflight.conn.isOpen(), false);
      assert.equal(inflight.getCloseReason(), 'credential_revoked');

      releaseHello();
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(inflight.sent.some((f) => f.includes('control.hello_ack')), false);
      assert.deepEqual(server2.connectedNodeIds(), []);
      assert.equal(abortedInfos.length, 1);
      assert.equal(abortedInfos[0]?.nodeId, 'node-inflight');
    } finally {
      await server2.close();
    }

    // Case 3: Credential revoked in Kernel DB during onBeforeHelloAck (via GatewayNodeWssBridge verifyNodeActive)
    const kp = generateNodeEd25519Keypair();
    let credStatus: 'active' | 'revoked' = 'active';
    let releaseReg!: () => void;
    let regEntered!: () => void;
    const regEnteredPromise = new Promise<void>((r) => { regEntered = r; });
    const bridge = new GatewayNodeWssBridge({
      kernelRequest: async <T>(req: Record<string, unknown> & { op: string }): Promise<T> => {
        if (req.op === 'node_credential.get') {
          return { ok: true, credential: { publicKeyPem: kp.publicKeyPem, status: credStatus, credentialId: 'cred-race' } } as T;
        }
        if (req.op === 'node.register') {
          regEntered();
          await new Promise<void>((r) => { releaseReg = r; });
          return { ok: true } as T;
        }
        if (req.op === 'worktree_lease.reconcile_node') return { ok: true, directives: [] } as T;
        return { ok: true } as T;
      },
    });
    try {
      const mock = makeMockConn();
      bridge.wssServer.attachConnection(mock.conn, { allowedNodeId: 'node-db-revoked', authScheme: 'leafsig' });
      mock.emitMessage(encodeFrame({
        type: 'node.hello',
        protocolVersion: PROTOCOL_VERSION,
        nodeId: 'node-db-revoked',
        os: 'linux',
        arch: 'x64',
        runtimes: [],
        activeLeases: [],
        ts: Date.now(),
      }));
      await regEnteredPromise;
      credStatus = 'revoked';
      releaseReg();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(mock.conn.isOpen(), false);
      assert.equal(mock.sent.some((f) => f.includes('control.hello_ack')), false);
      assert.deepEqual(bridge.connectedNodeIds(), []);
    } finally {
      await bridge.close();
    }

    // Polish: LeafNodeClient with invalid privateKeyPem never leaks unhandled rejection or sticks connecting=true
    const badClient = new LeafNodeClient({
      nodeId: 'node-bad-key',
      url: 'ws://127.0.0.1:1/ws/node',
      privateKeyPem: 'not-a-valid-pem',
      reconnectBaseMs: 60_000,
      runtimes: [],
      onTurn: async () => ({ outcome: 'ok' }),
    });
    try {
      await assert.rejects(badClient.connect(80), /Timed out/);
    } finally {
      await badClient.close();
    }
  });
});

describe('@leaf/node leaf-sig SSoT helpers', () => {
  it('verifyMatchingEd25519Keypair accepts matching Ed25519 pairs and rejects mismatched/non-Ed25519/malformed keys', () => {
    const kp1 = generateNodeEd25519Keypair();
    const kp2 = generateNodeEd25519Keypair();

    const ok = verifyMatchingEd25519Keypair(kp1.privateKeyPem, kp1.publicKeyPem);
    assert.ok(ok !== null);
    assert.equal(ok.publicKeyPem.trim(), kp1.publicKeyPem.trim());
    assert.equal(ok.privateKeyPem.trim(), kp1.privateKeyPem.trim());

    // Mismatched Ed25519 public key
    assert.equal(verifyMatchingEd25519Keypair(kp1.privateKeyPem, kp2.publicKeyPem), null);

    // Non-Ed25519 (EC P-256) keypair or declared public key rejected
    const ec = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    assert.equal(verifyMatchingEd25519Keypair(ec.privateKey, ec.publicKey), null);
    assert.equal(verifyMatchingEd25519Keypair(kp1.privateKeyPem, ec.publicKey), null);

    // Private key PEM passed in publicKeyPem slot must be rejected (NB-4)
    assert.equal(verifyMatchingEd25519Keypair(kp1.privateKeyPem, kp1.privateKeyPem), null);

    // Malformed PEMs
    assert.equal(verifyMatchingEd25519Keypair('not-a-key', kp1.publicKeyPem), null);
    assert.equal(verifyMatchingEd25519Keypair(kp1.privateKeyPem, 'not-a-key'), null);
  });

  it('sanitizeNodeIdCandidate normalizes hostnames and respects custom fallbacks', () => {
    assert.equal(sanitizeNodeIdCandidate('worker-01.prod'), 'worker-01.prod');
    assert.equal(sanitizeNodeIdCandidate("Alice's MacBook Pro (M4)"), 'Alices-MacBook-Pro-M4');
    assert.equal(sanitizeNodeIdCandidate('___'), 'local-node');
    assert.equal(sanitizeNodeIdCandidate('🍎   ---', { fallback: () => 'custom-fallback' }), 'custom-fallback');
    const longId = sanitizeNodeIdCandidate('a'.repeat(100));
    assert.equal(longId.length, 64);
    assert.equal(SAFE_LEAF_NODE_ID_RE.test(longId), true);
  });

  it('mergeAdvertisedCapabilities trims, deduplicates, and sorts deterministically', () => {
    assert.deepEqual(
      mergeAdvertisedCapabilities(['  cap.b ', 'cap.a', '', '   '], ['cap.a', 'cap.c  ']),
      ['cap.a', 'cap.b', 'cap.c'],
    );
    assert.deepEqual(mergeAdvertisedCapabilities(['z', 'a']), ['a', 'z']);
  });
});

describe('loadNodeTokensFromEnv strict regular-file loading', () => {
  it('loads valid 0600 regular token files quietly and rejects symlinks, hardlinks, insecure modes, oversized, empty, and non-regular files fail-closed', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4268-node-tok-'));
    try {
      const secretToken = 'super-secret-node-token-i4268';
      const validFile = path.join(tmpDir, 'tokens.json');
      fs.writeFileSync(validFile, JSON.stringify({ 'node-alpha': secretToken }), { mode: 0o600 });
      if (process.platform !== 'win32') fs.chmodSync(validFile, 0o600);

      // 1. Valid 0600 file succeeds cleanly with zero stderr output
      const ok = captureStderr(() => loadNodeTokensFromEnv({ LEAF_NODE_TOKENS_FILE: validFile }));
      assert.equal(ok.result.length, 1);
      assert.equal(ok.result[0]!.nodeId, 'node-alpha');
      assert.equal(ok.result[0]!.tokenSha256.toString('hex'), hashTokenSha256(secretToken));
      assert.equal(ok.stderr, '');

      // 2. Symlink pointing to a valid 0600 token file must fail closed
      const symPath = path.join(tmpDir, 'tokens-symlink.json');
      fs.symlinkSync(validFile, symPath);
      const symRes = captureStderr(() => loadNodeTokensFromEnv({ LEAF_NODE_TOKENS_FILE: symPath }));
      assert.deepEqual(symRes.result, []);
      assert.match(symRes.stderr, /"reason":"symlink_forbidden"/);
      assert.doesNotMatch(symRes.stderr, new RegExp(secretToken));

      // 3. POSIX-only checks: insecure permissions (group-writable, group-readable, world-readable, world-writable) & hardlinks
      if (process.platform !== 'win32') {
        const insecureModes = [0o644, 0o640, 0o620, 0o660, 0o604, 0o602, 0o666];
        for (const mode of insecureModes) {
          fs.chmodSync(validFile, mode);
          const badPerm = captureStderr(() => loadNodeTokensFromEnv({ LEAF_NODE_TOKENS_FILE: validFile }));
          assert.deepEqual(badPerm.result, [], `mode 0${mode.toString(8)} must be rejected fail-closed`);
          assert.match(badPerm.stderr, /"reason":"insecure_file_permissions"/);
          assert.doesNotMatch(badPerm.stderr, new RegExp(secretToken));
        }

        // Restore 0600 and test hardlink rejection
        fs.chmodSync(validFile, 0o600);
        const hardlinkPath = path.join(tmpDir, 'tokens-hardlink.json');
        fs.linkSync(validFile, hardlinkPath);
        try {
          const hlRes = captureStderr(() => loadNodeTokensFromEnv({ LEAF_NODE_TOKENS_FILE: validFile }));
          assert.deepEqual(hlRes.result, []);
          assert.match(hlRes.stderr, /"reason":"hardlink_forbidden"/);
        } finally {
          fs.unlinkSync(hardlinkPath);
        }

        // After removing hardlink, valid 0600 file loads again
        const restored = captureStderr(() => loadNodeTokensFromEnv({ LEAF_NODE_TOKENS_FILE: validFile }));
        assert.equal(restored.result.length, 1);
        assert.equal(restored.stderr, '');
      }

      // 4. Oversized file (> 1 MiB) must fail closed
      const oversizedFile = path.join(tmpDir, 'tokens-oversized.json');
      fs.writeFileSync(oversizedFile, 'x'.repeat(1024 * 1024 + 64), { mode: 0o600 });
      if (process.platform !== 'win32') fs.chmodSync(oversizedFile, 0o600);
      const bigRes = captureStderr(() => loadNodeTokensFromEnv({ LEAF_NODE_TOKENS_FILE: oversizedFile }));
      assert.deepEqual(bigRes.result, []);
      assert.match(bigRes.stderr, /"reason":"file_too_large"/);

      // 5. Empty file must fail closed
      const emptyFile = path.join(tmpDir, 'tokens-empty.json');
      fs.writeFileSync(emptyFile, '', { mode: 0o600 });
      if (process.platform !== 'win32') fs.chmodSync(emptyFile, 0o600);
      const emptyRes = captureStderr(() => loadNodeTokensFromEnv({ LEAF_NODE_TOKENS_FILE: emptyFile }));
      assert.deepEqual(emptyRes.result, []);
      assert.match(emptyRes.stderr, /"reason":"empty_file"/);

      // 6. Malformed JSON in valid 0600 file must fail closed
      const badJsonFile = path.join(tmpDir, 'tokens-bad.json');
      fs.writeFileSync(badJsonFile, '{not-json', { mode: 0o600 });
      if (process.platform !== 'win32') fs.chmodSync(badJsonFile, 0o600);
      const badJsonRes = captureStderr(() => loadNodeTokensFromEnv({ LEAF_NODE_TOKENS_FILE: badJsonFile }));
      assert.deepEqual(badJsonRes.result, []);
      assert.match(badJsonRes.stderr, /"reason":"invalid_json"/);

      // 7. Directory and missing file must fail closed
      const dirRes = captureStderr(() => loadNodeTokensFromEnv({ LEAF_NODE_TOKENS_FILE: tmpDir }));
      assert.deepEqual(dirRes.result, []);
      assert.match(dirRes.stderr, /"reason":"not_a_regular_file"/);

      const missingRes = captureStderr(() =>
        loadNodeTokensFromEnv({ LEAF_NODE_TOKENS_FILE: path.join(tmpDir, 'does-not-exist.json') }),
      );
      assert.deepEqual(missingRes.result, []);
      assert.match(missingRes.stderr, /"reason":"ENOENT"/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('R90 reverse-proxy subpath LeafSig canonical path signing & verification', () => {
  it('canonicalizeLeafSigRoutePath strips reverse-proxy prefixes for protocol routes while preserving custom paths and traversal safety', () => {
    assert.deepEqual(canonicalizeLeafSigRoutePath('wss://example.com/leaf/ws/node'), { ok: true, path: '/ws/node' });
    assert.deepEqual(canonicalizeLeafSigRoutePath('wss://example.com/a/b/ws/node?v=1'), { ok: true, path: '/ws/node?v=1' });
    assert.deepEqual(canonicalizeLeafSigRoutePath('ws://127.0.0.1:3140/ws/node'), { ok: true, path: '/ws/node' });
    assert.deepEqual(
      canonicalizeLeafSigRoutePath(`https://example.com/leaf/api/node/cas/${'a'.repeat(64)}`),
      { ok: true, path: `/api/node/cas/${'a'.repeat(64)}` },
    );
    assert.deepEqual(canonicalizeLeafSigRoutePath('ws://127.0.0.1:3140/custom-ws'), { ok: true, path: '/custom-ws' });
    // Path traversal inside CAS or prefix must never be silently rewritten
    assert.deepEqual(
      canonicalizeLeafSigRoutePath('/api/node/cas/../../etc/passwd'),
      { ok: true, path: '/api/node/cas/../../etc/passwd' },
    );
    assert.deepEqual(canonicalizeLeafSigRoutePath('/../leaf/ws/node'), { ok: true, path: '/../leaf/ws/node' });
    assert.deepEqual(canonicalizeLeafSigRoutePath('http://[::1'), { ok: false, reason: 'invalid_path' });
  });

  it('authenticates LeafNodeClient WSS and CasHttpBlobSyncAdapter PUT/HEAD/GET through a subpath-stripping reverse proxy (/leaf)', async () => {
    const kp = generateNodeEd25519Keypair();
    const nodeId = 'subpath-node-1';
    const blobs = new Map<string, Buffer>();
    const combined = createCombinedNodeAuthenticator({
      resolveCredential: (id) =>
        id === nodeId ? { publicKeyPem: kp.publicKeyPem, status: 'active', credentialId: 'cred-subpath' } : null,
    });

    const wssServer = new ControlPlaneWssServer({
      heartbeatIntervalMs: 5_000,
      authenticate: combined.authenticateUpgrade,
    });

    // Backend Gateway mounted at root (`/ws/node` and `/api/node/cas/<sha>`)
    const backend = http.createServer(async (req, res) => {
      const urlPath = req.url ?? '/';
      if (!urlPath.startsWith('/api/node/cas/')) {
        res.writeHead(404);
        res.end();
        return;
      }
      const sha = urlPath.slice('/api/node/cas/'.length);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      const auth = await combined.authenticateRequest(req, req.method === 'PUT' ? computeSha256(body) : undefined);
      if (!(typeof auth === 'object' && auth.ok && auth.allowedNodeId === nodeId)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, reason: typeof auth === 'object' ? auth.reason : 'unauthorized' }));
        return;
      }
      if (req.method === 'PUT') {
        blobs.set(sha, body);
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === 'HEAD') {
        res.writeHead(blobs.has(sha) ? 200 : 404);
        res.end();
        return;
      }
      if (req.method === 'GET') {
        const hit = blobs.get(sha);
        if (!hit) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(hit);
        return;
      }
      res.writeHead(405);
      res.end();
    });
    backend.on('upgrade', (req, socket, head) => {
      wssServer.handleUpgrade(req, socket, head, { rejectUnknownPath: true });
    });
    await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
    const backendPort = (backend.address() as net.AddressInfo).port;

    // Reverse proxy mounted at `/leaf` that strips `/leaf` before forwarding to backend
    const proxy = http.createServer((req, res) => {
      const rawUrl = req.url ?? '/';
      if (!rawUrl.startsWith('/leaf/')) {
        res.writeHead(404);
        res.end();
        return;
      }
      const strippedUrl = rawUrl.slice('/leaf'.length);
      const upstream = http.request(
        { host: '127.0.0.1', port: backendPort, method: req.method, path: strippedUrl, headers: req.headers },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(res);
        },
      );
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(upstream);
    });
    proxy.on('upgrade', (req, clientSocket, head) => {
      const rawUrl = req.url ?? '/';
      if (!rawUrl.startsWith('/leaf/')) {
        clientSocket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        return;
      }
      const strippedUrl = rawUrl.slice('/leaf'.length);
      const upstreamSocket = net.connect(backendPort, '127.0.0.1', () => {
        const headerLines: string[] = [`${req.method ?? 'GET'} ${strippedUrl} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          headerLines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        }
        upstreamSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
        if (head.byteLength > 0) upstreamSocket.write(head);
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
      });
      upstreamSocket.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstreamSocket.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxy.address() as net.AddressInfo).port;

    const client = new LeafNodeClient({
      nodeId,
      url: `ws://127.0.0.1:${proxyPort}/leaf/ws/node`,
      privateKeyPem: kp.privateKeyPem,
      runtimes: [{ agentType: 'pi', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
      onTurn: async () => ({ outcome: 'ok' }),
    });
    const cas = new CasHttpBlobSyncAdapter({
      baseUrl: `http://127.0.0.1:${proxyPort}/leaf`,
      nodeId,
      privateKeyPem: kp.privateKeyPem,
    });

    try {
      const ack = await client.connect(5_000);
      assert.equal(ack.nodeId, nodeId);
      assert.equal(client.isConnected(), true);
      assert.deepEqual(wssServer.connectedNodeIds(), [nodeId]);

      const payload = Buffer.from('subpath-reverse-proxy-cas-blob', 'utf8');
      const sha = computeSha256(payload);
      assert.equal(await cas.head(sha), false);
      await cas.push(sha, payload);
      assert.equal(await cas.head(sha), true);
      const pulled = await cas.pull(sha);
      assert.ok(pulled);
      assert.deepEqual(pulled.data, payload);
    } finally {
      await client.close();
      await wssServer.close();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      await new Promise<void>((resolve) => backend.close(() => resolve()));
    }
  });

  it('createCombinedNodeAuthenticator verifies both canonical-route and legacy subpath signatures when proxy preserves prefix, while rejecting tampered paths', async () => {
    const kp = generateNodeEd25519Keypair();
    const nodeId = 'subpath-compat-node';
    const combined = createCombinedNodeAuthenticator({
      resolveCredential: (id) =>
        id === nodeId ? { publicKeyPem: kp.publicKeyPem, status: 'active', credentialId: 'cred-compat' } : null,
    });
    const sha = 'b'.repeat(64);
    const otherSha = 'c'.repeat(64);

    // 1. Canonical route signature against prefix-preserved req.url (`/leaf/ws/node`)
    const canonWsSig = signLeafSigRequest({
      method: 'GET',
      path: '/ws/node',
      nodeId,
      privateKeyPem: kp.privateKeyPem,
    });
    const wsCanonRes = await combined.authenticateUpgrade({
      method: 'GET',
      url: '/leaf/ws/node',
      headers: { authorization: canonWsSig.authorization },
    } as http.IncomingMessage);
    assert.equal(typeof wsCanonRes === 'object' && wsCanonRes.ok, true);

    // 2. Legacy full-path signature against prefix-preserved req.url (`/leaf/ws/node`)
    const legacyWsSig = signLeafSigRequest({
      method: 'GET',
      path: '/leaf/ws/node',
      nodeId,
      privateKeyPem: kp.privateKeyPem,
    });
    const wsLegacyRes = await combined.authenticateUpgrade({
      method: 'GET',
      url: '/leaf/ws/node',
      headers: { authorization: legacyWsSig.authorization },
    } as http.IncomingMessage);
    assert.equal(typeof wsLegacyRes === 'object' && wsLegacyRes.ok, true);

    // 3. Canonical CAS signature against prefix-preserved req.url via preAuthenticateRequest
    const body = Buffer.from('cas-subpath-body', 'utf8');
    const bodySha = computeSha256(body);
    const canonCasSig = signLeafSigRequest({
      method: 'PUT',
      path: `/api/node/cas/${sha}`,
      nodeId,
      privateKeyPem: kp.privateKeyPem,
      bodySha256Hex: bodySha,
    });
    const pre = await combined.preAuthenticateRequest({
      method: 'PUT',
      url: `/leaf/api/node/cas/${sha}`,
      headers: { authorization: canonCasSig.authorization },
    } as http.IncomingMessage);
    assert.equal(pre.ok, true);
    if (pre.ok && pre.kind === 'leafsig') {
      const fin = pre.finalize(bodySha);
      assert.equal(typeof fin === 'object' && fin.ok, true);
    }

    // 4. Tampered CAS sha must still fail with signature_mismatch
    const tampered = await combined.authenticateRequest(
      {
        method: 'PUT',
        url: `/leaf/api/node/cas/${otherSha}`,
        headers: {
          authorization: signLeafSigRequest({
            method: 'PUT',
            path: `/api/node/cas/${sha}`,
            nodeId,
            privateKeyPem: kp.privateKeyPem,
            bodySha256Hex: bodySha,
          }).authorization,
        },
      } as http.IncomingMessage,
      bodySha,
    );
    assert.equal(typeof tampered === 'object' && !tampered.ok && tampered.reason === 'signature_mismatch', true);
  });
});
