import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { openKernelDb } from '../../kernel/src/index.ts';
import type { RegisteredNodeState } from '../../node/src/index.ts';
import { PolicyStore, resolveNodeDispatchPolicy, scrubLiveLeafEnv } from '../../platform/src/index.ts';
import {
  buildRemainingConcurrencyMap,
  parseRoutingMetaFromInboxPayload,
  queryRunnableActorsFromDb,
  resolveActorRoutingPlan,
  selectNodePlacement,
  type RunnableQueryStmtCache,
} from '../../node/src/index.ts';
import { GatewayNodeTurnDispatcher } from '../../node/src/index.ts';
import {
  CasHttpBlobSyncAdapter,
  EMPTY_BODY_SHA256_HEX,
  LeafNodeClient,
  LocalCasBlobStore,
  computeSha256,
  generateNodeEd25519Keypair,
  loadRemoteNodeIdentity,
  signLeafSigRequest,
} from '../../node/src/index.ts';
import { waitFor } from './helpers/async.ts';
import { createMockBridge } from './helpers/bridge.ts';
import { loginOwner, postJson, rawRequest } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

const DEFAULT_PASSPHRASE = 'test-admin-passphrase';

async function setupNodeStack(
  opts: {
    requireAuth?: boolean;
    passphrase?: string;
    nodeTokens?: Record<string, string>;
    nodeCasMaxBytes?: number;
    env?: NodeJS.ProcessEnv;
    withDataDirEnv?: boolean;
  } = {},
) {
  const requireAuth = opts.requireAuth ?? true;
  const dir = opts.withDataDirEnv ? makeTmpDir('leaf-node-pair-') : undefined;
  const stack = await startGatewayStack({
    ...(dir ? { dir } : {}),
    gatewayOptions: (paths) => ({
      authPassphrase: requireAuth ? (opts.passphrase ?? DEFAULT_PASSPHRASE) : null,
      requireAuth,
      ...(opts.nodeTokens ? { nodeTokens: opts.nodeTokens } : {}),
      ...(opts.nodeCasMaxBytes !== undefined ? { nodeCasMaxBytes: opts.nodeCasMaxBytes } : {}),
      ...(opts.env
        ? { env: { LEAF_DATA_DIR: paths.dir, ...opts.env } }
        : dir
          ? { env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: dir } }
          : {}),
    }),
  });
  return {
    ...stack,
    cleanup: async () => {
      await stack.cleanup();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function startPairCode(baseUrl: string, token: string, body: Record<string, unknown> = {}): Promise<{ pairId: string; code: string; expiresAt: number }> {
  const res = await postJson<{ ok: boolean; pairId: string; code: string; expiresAt: number }>(
    `${baseUrl}/api/nodes/pair/start`,
    body,
    { Authorization: `Bearer ${token}` },
  );
  assert.equal(res.status, 200);
  return res.body;
}

describe('Node pairing, LeafSig WSS, revocation & /api/node/cas/:sha256', () => {
  it('executes full pairing -> LeafSig WSS connect -> heartbeat -> GET /api/nodes -> revoke kicks live socket & blocks reconnect', async (t) => {
    const stack = await setupNodeStack();
    t.after(stack.cleanup);

    assert.equal((await postJson(`${stack.baseUrl}/api/nodes/pair/start`, { deviceLabel: 'Unauth' })).status, 401);
    assert.equal((await fetch(`${stack.baseUrl}/api/nodes`)).status, 401);
    assert.equal((await postJson(`${stack.baseUrl}/api/nodes/some-node/revoke`, {})).status, 401);

    const sessionToken = await loginOwner(stack.baseUrl);
    const startBody = await startPairCode(stack.baseUrl, sessionToken, { deviceLabel: 'MacBook-Pro-M4', ttlMs: 120_000 });
    assert.ok(startBody.pairId.startsWith('pair_'));
    assert.ok(startBody.code.length >= 24);

    const tokenRows = stack.db.raw.prepare('SELECT * FROM node_pairing_tokens').all();
    assert.equal(JSON.stringify(tokenRows).includes(startBody.code), false);

    const kp = generateNodeEd25519Keypair();
    const exchRes = await postJson<{ ok: boolean; nodeId: string; credentialId: string; keyAlg: string; createdAt: number }>(
      `${stack.baseUrl}/api/nodes/pair/exchange`,
      { code: startBody.code, publicKeyPem: kp.publicKeyPem, os: 'darwin', arch: 'arm64' },
    );
    assert.equal(exchRes.status, 200);
    assert.equal(exchRes.body.ok, true);
    assert.equal(exchRes.body.keyAlg, 'ed25519');
    const nodeId = exchRes.body.nodeId;

    let disconnectedReason = '';
    let resolveDisconnect!: (reason: string) => void;
    const waitDisconnect = new Promise<string>((resolve) => {
      resolveDisconnect = resolve;
    });

    const nodeClient = new LeafNodeClient({
      nodeId,
      url: stack.wsUrl,
      privateKeyPem: kp.privateKeyPem,
      os: 'darwin',
      arch: 'arm64',
      placement: 'desktop',
      heartbeatIntervalMs: 5_000,
      reconnectBaseMs: 10_000,
      runtimes: [{ agentType: 'pi', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      onTurn: async () => ({ outcome: 'ok' }),
      onDisconnected: (reason) => {
        disconnectedReason = reason;
        resolveDisconnect(reason);
      },
    });

    try {
      const ack = await nodeClient.connect(5_000);
      assert.equal(ack.nodeId, nodeId);
      assert.equal(await nodeClient.sendHeartbeatNow('online', 5_000), true);

      const listRes = await fetch(`${stack.baseUrl}/api/nodes`, { headers: { Authorization: `Bearer ${sessionToken}` } });
      assert.equal(listRes.status, 200);
      const listText = await listRes.text();
      assert.equal(listText.includes('token_hash_sha256'), false);
      assert.equal(listText.includes('tokenHash'), false);
      assert.equal(listText.includes('PRIVATE KEY'), false);
      const listBody = JSON.parse(listText) as {
        ok: boolean;
        nodes: Array<{ nodeId: string; status: string; connected: boolean; credentialStatus: string; deviceLabel: string }>;
      };
      assert.equal(listBody.ok, true);
      const found = listBody.nodes.find((n) => n.nodeId === nodeId);
      assert.ok(found);
      assert.equal(found.status, 'online');
      assert.equal(found.connected, true);
      assert.equal(found.credentialStatus, 'active');
      assert.equal(found.deviceLabel, 'MacBook-Pro-M4');

      const nextKey = generateNodeEd25519Keypair();
      const { code } = await startPairCode(stack.baseUrl, sessionToken, {});
      const pairAgain = () =>
        postJson<{ code: string }>(`${stack.baseUrl}/api/nodes/pair/exchange`, {
          nodeId,
          code,
          publicKeyPem: nextKey.publicKeyPem,
          os: 'darwin',
          arch: 'arm64',
        });
      const conflict = await pairAgain();
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.code, 'NODE_ID_CONFLICT');

      const revRes = await postJson<{ ok: boolean; revoked: boolean; disconnected: boolean; credential: { status: string; revokeReason: string } }>(
        `${stack.baseUrl}/api/nodes/${encodeURIComponent(nodeId)}/revoke`,
        { reason: 'device_lost' },
        { Authorization: `Bearer ${sessionToken}` },
      );
      assert.equal(revRes.status, 200);
      assert.equal(revRes.body.ok, true);
      assert.equal(revRes.body.revoked, true);
      assert.equal(revRes.body.disconnected, true);
      assert.equal(revRes.body.credential.status, 'revoked');
      assert.equal(revRes.body.credential.revokeReason, 'device_lost');

      const kickedReason = await Promise.race([
        waitDisconnect,
        new Promise<string>((_, reject) => setTimeout(() => reject(new Error('timeout waiting disconnect')), 3_000)),
      ]);
      assert.equal(kickedReason, 'credential_revoked');
      assert.equal(disconnectedReason, 'credential_revoked');
      assert.equal(stack.gateway.nodeBridge.connectedNodeIds().includes(nodeId), false);

      assert.equal((await pairAgain()).status, 200);
      const replacement = new LeafNodeClient({
        nodeId,
        url: stack.wsUrl,
        privateKeyPem: nextKey.privateKeyPem,
        runtimes: [],
        onTurn: async () => ({ outcome: 'ok' }),
      });
      try {
        assert.equal((await replacement.connect(5_000)).nodeId, nodeId);
      } finally {
        await replacement.close();
      }
    } finally {
      await nodeClient.close();
    }

    const reconnectClient = new LeafNodeClient({
      nodeId,
      url: stack.wsUrl,
      privateKeyPem: kp.privateKeyPem,
      reconnectBaseMs: 10_000,
      runtimes: [],
      onTurn: async () => ({ outcome: 'ok' }),
    });
    try {
      await assert.rejects(reconnectClient.connect(2_000), /credential_revoked \(HTTP 401\).*leaf node pair/);
    } finally {
      await reconnectClient.close();
    }
  });

  it('GET /api/nodes exposes host appVersion/buildCommit alongside paired node appVersion/nodeSha', async (t) => {
    const stack = await setupNodeStack({
      env: {
        ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']),
        LEAF_APP_VERSION: '0.1.2',
        LEAF_DESKTOP_BUILD_SHA: '9796b76d',
      },
    });
    t.after(stack.cleanup);

    const sessionToken = await loginOwner(stack.baseUrl);
    const { code } = await startPairCode(stack.baseUrl, sessionToken, { deviceLabel: 'Lagging Mac' });
    const kp = generateNodeEd25519Keypair();
    const exchRes = await postJson<{ ok: boolean; nodeId: string }>(
      `${stack.baseUrl}/api/nodes/pair/exchange`,
      { code, publicKeyPem: kp.publicKeyPem, os: 'darwin', arch: 'arm64' },
    );
    assert.equal(exchRes.status, 200);
    const nodeClient = new LeafNodeClient({
      nodeId: exchRes.body.nodeId,
      url: stack.wsUrl,
      privateKeyPem: kp.privateKeyPem,
      os: 'darwin',
      arch: 'arm64',
      appVersion: '0.1.1',
      nodeSha: '20261220sha',
      placement: 'desktop',
      transportMode: 'remote-cas',
      runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      onTurn: async () => ({ outcome: 'ok' }),
    });
    try {
      await nodeClient.connect(5_000);
      const res = await fetch(`${stack.baseUrl}/api/nodes`, {
        headers: { Authorization: `Bearer ${sessionToken}` },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        appVersion?: string;
        buildCommit?: string;
        nodes: Array<{ nodeId: string; appVersion: string | null; nodeSha: string | null }>;
      };
      assert.equal(body.ok, true);
      assert.equal(body.appVersion, '0.1.2');
      assert.equal(body.buildCommit, '9796b76d');
      const node = body.nodes.find((n) => n.nodeId === exchRes.body.nodeId);
      assert.ok(node);
      assert.equal(node.appVersion, '0.1.1');
      assert.equal(node.nodeSha, '20261220sha');
    } finally {
      await nodeClient.close();
    }
  });

  it('rejects single-use replay, expired codes, invalid PEM, and rate-limits /api/nodes/pair/exchange', async (t) => {
    const stack = await setupNodeStack({
      env: {
        ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']),
        LEAF_PAIR_EXCHANGE_RATE_MAX: '8',
        LEAF_PAIR_EXCHANGE_RATE_WINDOW_MS: '60000',
      },
    });
    t.after(stack.cleanup);

    const sessionToken = await loginOwner(stack.baseUrl);
    const kp = generateNodeEd25519Keypair();
    const rsaPub = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    }).publicKey;

    const start1 = await startPairCode(stack.baseUrl, sessionToken, { ttlMs: 60_000 });
    assert.equal((await postJson(`${stack.baseUrl}/api/nodes/pair/exchange`, { code: start1.code, publicKeyPem: 'garbage', os: 'linux', arch: 'x64' })).status, 400);
    assert.equal((await postJson(`${stack.baseUrl}/api/nodes/pair/exchange`, { code: start1.code, publicKeyPem: rsaPub, os: 'linux', arch: 'x64' })).status, 400);
    assert.equal((await postJson(`${stack.baseUrl}/api/nodes/pair/exchange`, { code: start1.code, publicKeyPem: kp.publicKeyPem, os: 'linux', arch: 'x64' })).status, 200);

    const replayExch = await postJson<{ code: string; error: string }>(`${stack.baseUrl}/api/nodes/pair/exchange`, { code: start1.code, publicKeyPem: kp.publicKeyPem, os: 'linux', arch: 'x64' });
    assert.equal(replayExch.status, 401);

    const unknownExch = await postJson<{ code: string; error: string }>(`${stack.baseUrl}/api/nodes/pair/exchange`, { code: 'lp_totally_unknown_code', publicKeyPem: kp.publicKeyPem, os: 'linux', arch: 'x64' });
    assert.equal(unknownExch.status, 401);
    assert.deepEqual(replayExch.body, unknownExch.body);

    const shortStart = await startPairCode(stack.baseUrl, sessionToken, { ttlMs: 10 });
    await new Promise((r) => setTimeout(r, 25));
    const expiredExch = await postJson(`${stack.baseUrl}/api/nodes/pair/exchange`, { code: shortStart.code, publicKeyPem: kp.publicKeyPem, os: 'linux', arch: 'x64' });
    assert.equal(expiredExch.status, 401);
    assert.deepEqual(expiredExch.body, unknownExch.body);

    let hit429 = false;
    for (let i = 0; i < 6; i += 1) {
      const res = await postJson(`${stack.baseUrl}/api/nodes/pair/exchange`, { code: `lp_rl_${i}`, publicKeyPem: kp.publicKeyPem, os: 'linux', arch: 'x64' });
      if (res.status === 429) {
        assert.ok(Number(res.headers.get('retry-after')) >= 1);
        hit429 = true;
        break;
      }
    }
    assert.equal(hit429, true);
  });

  it('enforces /api/node/cas/:sha256 auth, validation, digest integrity, 413 cap, zstd reads, and CasHttpBlobSyncAdapter round-trip', async (t) => {
    const stack = await setupNodeStack({ nodeTokens: { 'static-node': 'static-cas-token' }, nodeCasMaxBytes: 2048 });
    const nodeADir = makeTmpDir();
    const nodeBDir = makeTmpDir();
    t.after(async () => {
      fs.rmSync(nodeADir, { recursive: true, force: true });
      fs.rmSync(nodeBDir, { recursive: true, force: true });
      await stack.cleanup();
    });

    const sessionToken = await loginOwner(stack.baseUrl);
    const kp = generateNodeEd25519Keypair();
    const start = await startPairCode(stack.baseUrl, sessionToken, { deviceLabel: 'CAS-Node' });
    const pair = await postJson<{ nodeId: string }>(`${stack.baseUrl}/api/nodes/pair/exchange`, { code: start.code, publicKeyPem: kp.publicKeyPem, os: 'linux', arch: 'x64' });
    const nodeId = pair.body.nodeId;

    const payload = Buffer.from('Leaf CAS E2E binary payload \x00\x01\x02\xff', 'binary');
    const sha = computeSha256(payload);
    const casPath = `/api/node/cas/${sha}`;

    assert.equal((await fetch(`${stack.baseUrl}${casPath}`, { method: 'PUT', body: payload })).status, 401);
    assert.equal((await fetch(`${stack.baseUrl}${casPath}`, { method: 'HEAD' })).status, 401);
    assert.equal((await fetch(`${stack.baseUrl}${casPath}`, { method: 'GET' })).status, 401);

    for (const badPath of [`/api/node/cas/${sha.toUpperCase()}`, '/api/node/cas/short123', '/api/node/cas/..%2F..%2Fetc%2Fpasswd']) {
      const auth = signLeafSigRequest({ method: 'GET', path: badPath, nodeId, privateKeyPem: kp.privateKeyPem }).authorization;
      assert.equal((await fetch(`${stack.baseUrl}${badPath}`, { method: 'GET', headers: { Authorization: auth } })).status, 400);
    }

    const rawTravPath = '/api/node/cas/../../etc/passwd';
    const rawTravAuth = signLeafSigRequest({ method: 'GET', path: rawTravPath, nodeId, privateKeyPem: kp.privateKeyPem }).authorization;
    const rawTravStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: stack.port, method: 'GET', path: rawTravPath, headers: { Authorization: rawTravAuth } },
        (res) => { res.resume(); resolve(res.statusCode ?? 0); },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(rawTravStatus, 400);

    const missingHeadAuth = signLeafSigRequest({ method: 'HEAD', path: casPath, nodeId, privateKeyPem: kp.privateKeyPem }).authorization;
    assert.equal((await fetch(`${stack.baseUrl}${casPath}`, { method: 'HEAD', headers: { Authorization: missingHeadAuth } })).status, 404);

    const tamperSigned = signLeafSigRequest({ method: 'PUT', path: casPath, nodeId, privateKeyPem: kp.privateKeyPem, body: payload }).authorization;
    assert.equal((await fetch(`${stack.baseUrl}${casPath}`, { method: 'PUT', headers: { Authorization: tamperSigned, 'Content-Type': 'application/octet-stream' }, body: Buffer.from('tampered-bytes') })).status, 422);

    const wrongBody = Buffer.from('different-valid-signed-body');
    const mismatchAuth = signLeafSigRequest({ method: 'PUT', path: casPath, nodeId, privateKeyPem: kp.privateKeyPem, body: wrongBody }).authorization;
    assert.equal((await fetch(`${stack.baseUrl}${casPath}`, { method: 'PUT', headers: { Authorization: mismatchAuth, 'Content-Type': 'application/octet-stream' }, body: wrongBody })).status, 401);

    assert.equal((await fetch(`${stack.baseUrl}${casPath}`, { method: 'PUT', headers: { Authorization: 'Bearer static-cas-token', 'Content-Type': 'application/octet-stream' }, body: wrongBody })).status, 422);

    const bigBody = Buffer.alloc(3000, 0x41);
    const bigPath = `/api/node/cas/${computeSha256(bigBody)}`;
    const bigAuth = signLeafSigRequest({ method: 'PUT', path: bigPath, nodeId, privateKeyPem: kp.privateKeyPem, body: bigBody }).authorization;
    assert.equal((await fetch(`${stack.baseUrl}${bigPath}`, { method: 'PUT', headers: { Authorization: bigAuth, 'Content-Type': 'application/octet-stream' }, body: bigBody })).status, 413);

    const putSigned = signLeafSigRequest({ method: 'PUT', path: casPath, nodeId, privateKeyPem: kp.privateKeyPem, body: payload });
    const putRes = await fetch(`${stack.baseUrl}${casPath}`, { method: 'PUT', headers: { Authorization: putSigned.authorization, 'Content-Type': 'application/octet-stream' }, body: payload });
    assert.equal(putRes.status, 200);
    assert.equal(putRes.headers.get('etag'), `"${sha}"`);
    assert.equal(putRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(fs.statSync(path.join(stack.tracesDir, sha.slice(0, 2), sha)).mode & 0o777, 0o600);

    assert.equal((await fetch(`${stack.baseUrl}${casPath}`, { method: 'PUT', headers: { Authorization: putSigned.authorization, 'Content-Type': 'application/octet-stream' }, body: payload })).status, 401);

    const skewedAuth = signLeafSigRequest({ method: 'GET', path: casPath, nodeId, privateKeyPem: kp.privateKeyPem, ts: Date.now() - 120_000 }).authorization;
    assert.equal((await fetch(`${stack.baseUrl}${casPath}`, { headers: { Authorization: skewedAuth } })).status, 401);

    const getOnlyAuth = signLeafSigRequest({ method: 'GET', path: casPath, nodeId, privateKeyPem: kp.privateKeyPem, bodySha256Hex: EMPTY_BODY_SHA256_HEX }).authorization;
    assert.equal((await fetch(`${stack.baseUrl}${casPath}`, { method: 'HEAD', headers: { Authorization: getOnlyAuth } })).status, 401);

    const headAuth = signLeafSigRequest({ method: 'HEAD', path: casPath, nodeId, privateKeyPem: kp.privateKeyPem }).authorization;
    const headRes = await fetch(`${stack.baseUrl}${casPath}`, { method: 'HEAD', headers: { Authorization: headAuth } });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('content-type'), 'application/octet-stream');
    assert.equal(headRes.headers.get('etag'), `"${sha}"`);
    assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(Number(headRes.headers.get('content-length')), payload.byteLength);

    const getAuth = signLeafSigRequest({ method: 'GET', path: casPath, nodeId, privateKeyPem: kp.privateKeyPem }).authorization;
    const getRes = await fetch(`${stack.baseUrl}${casPath}`, { method: 'GET', headers: { Authorization: getAuth } });
    assert.equal(getRes.status, 200);
    assert.deepEqual(Buffer.from(await getRes.arrayBuffer()), payload);

    const zstRaw = Buffer.from('compressed-kernel-trace-content', 'utf8');
    const zstSha = computeSha256(zstRaw);
    stack.gateway.nodeBridge.wssServer.leaseMachine.assignTurn('fixture-zstSha', 'static-node', Date.now(), 1, { blobRefs: [zstSha] });
    fs.mkdirSync(path.join(stack.tracesDir, zstSha.slice(0, 2)), { recursive: true });
    fs.writeFileSync(path.join(stack.tracesDir, zstSha.slice(0, 2), `${zstSha}.zst`), zstdCompressSync(zstRaw), { mode: 0o600 });
    const zstGet = await fetch(`${stack.baseUrl}/api/node/cas/${zstSha}`, { headers: { Authorization: 'Bearer static-cas-token' } });
    assert.equal(zstGet.status, 200);
    assert.equal(zstGet.headers.get('etag'), `"${zstSha}"`);
    assert.deepEqual(Buffer.from(await zstGet.arrayBuffer()), zstRaw);

    const bombRaw = Buffer.alloc(16 * 1024, 0x5a);
    const bombSha = computeSha256(bombRaw);
    stack.gateway.nodeBridge.wssServer.leaseMachine.assignTurn('fixture-bombSha', 'static-node', Date.now(), 1, { blobRefs: [bombSha] });
    fs.mkdirSync(path.join(stack.tracesDir, bombSha.slice(0, 2)), { recursive: true });
    fs.writeFileSync(path.join(stack.tracesDir, bombSha.slice(0, 2), `${bombSha}.zst`), zstdCompressSync(bombRaw), { mode: 0o600 });
    assert.equal((await fetch(`${stack.baseUrl}/api/node/cas/${bombSha}`, { headers: { Authorization: 'Bearer static-cas-token' } })).status, 413);

    const httpAdapter = new CasHttpBlobSyncAdapter({ baseUrl: stack.baseUrl, nodeId, privateKeyPem: kp.privateKeyPem });
    const storeA = new LocalCasBlobStore({ rootDir: nodeADir, defaultCodec: 'zstd', remoteSync: httpAdapter });
    const storeB = new LocalCasBlobStore({ rootDir: nodeBDir, defaultCodec: 'raw', remoteSync: httpAdapter });
    const deliverable = Buffer.from('roundtrip-deliverable-artifact-body', 'utf8');
    const pushed = await storeA.put(deliverable, { syncDeliverable: true });
    assert.equal(pushed.remoteSynced, true);
    assert.equal(await httpAdapter.head(pushed.sha256), true);
    const pulled = await storeB.get(pushed.sha256);
    assert.ok(pulled);
    assert.equal(pulled.source, 'remote');
    assert.deepEqual(pulled.data, deliverable);

    assert.equal((await postJson(`${stack.baseUrl}/api/nodes/${encodeURIComponent(nodeId)}/revoke`, { reason: 'cas_revoke_test' }, { Authorization: `Bearer ${sessionToken}` })).status, 200);
    const revokedGetAuth = signLeafSigRequest({ method: 'GET', path: casPath, nodeId, privateKeyPem: kp.privateKeyPem }).authorization;
    assert.equal((await fetch(`${stack.baseUrl}${casPath}`, { headers: { Authorization: revokedGetAuth } })).status, 401);

    const rawOver = Buffer.alloc(3000, 0x77);
    const rawOverSha = computeSha256(rawOver);
    stack.gateway.nodeBridge.wssServer.leaseMachine.assignTurn('fixture-rawOverSha', 'static-node', Date.now(), 1, { blobRefs: [rawOverSha] });
    fs.mkdirSync(path.join(stack.tracesDir, rawOverSha.slice(0, 2)), { recursive: true });
    fs.writeFileSync(path.join(stack.tracesDir, rawOverSha.slice(0, 2), rawOverSha), rawOver, { mode: 0o600 });
    assert.equal((await fetch(`${stack.baseUrl}/api/node/cas/${rawOverSha}`, { headers: { Authorization: 'Bearer static-cas-token' } })).status, 413);
  });

  it('rejects unauthenticated/invalid PUT before buffering body, closes on 413, and validates exchange fields strictly', async (t) => {
    const stack = await setupNodeStack({ nodeTokens: { 'static-node': 'static-cas-token' }, nodeCasMaxBytes: 1024 });
    t.after(stack.cleanup);

    const sessionToken = await loginOwner(stack.baseUrl);
    const kp = generateNodeEd25519Keypair();
    const start = await startPairCode(stack.baseUrl, sessionToken, { deviceLabel: 'B3-Node' });

    assert.equal((await postJson(`${stack.baseUrl}/api/nodes/pair/exchange`, { code: start.code, publicKeyPem: kp.publicKeyPem, os: 'linux', arch: 'x64', nodeId: 12345 })).status, 400);
    assert.equal((await postJson(`${stack.baseUrl}/api/nodes/pair/exchange`, { code: start.code, publicKeyPem: `${kp.publicKeyPem}\nextra-trailing-block`, os: 'linux', arch: 'x64' })).status, 400);
    const exch = await postJson<{ nodeId: string }>(`${stack.baseUrl}/api/nodes/pair/exchange`, { code: start.code, publicKeyPem: kp.publicKeyPem, os: 'linux', arch: 'x64' });
    const nodeId = exch.body.nodeId;

    const sendPutWithStalledBody = (reqPath: string, headers: Record<string, string>) =>
      new Promise<{ status: number; connection: string | undefined }>((resolve, reject) => {
        const timer = setTimeout(() => {
          req.destroy();
          reject(new Error(`Timed out waiting for early rejection on ${reqPath}`));
        }, 2_000);
        const req = http.request(
          { host: '127.0.0.1', port: stack.port, method: 'PUT', path: reqPath, headers: { 'Content-Length': String(10 * 1024 * 1024), ...headers } },
          (res) => {
            clearTimeout(timer);
            res.resume();
            resolve({ status: res.statusCode ?? 0, connection: res.headers.connection });
            req.destroy();
          },
        );
        req.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        req.flushHeaders();
      });

    const validSha = 'a'.repeat(64);
    const validCasPath = `/api/node/cas/${validSha}`;

    const badBearer = await sendPutWithStalledBody(validCasPath, { Authorization: 'Bearer wrong-token' });
    assert.equal(badBearer.status, 401);
    assert.equal(badBearer.connection?.toLowerCase(), 'close');

    const unknownLeafSig = signLeafSigRequest({ method: 'PUT', path: validCasPath, nodeId: 'ghost-node', privateKeyPem: kp.privateKeyPem, bodySha256Hex: validSha }).authorization;
    const badLeafSig = await sendPutWithStalledBody(validCasPath, { Authorization: unknownLeafSig });
    assert.equal(badLeafSig.status, 401);
    assert.equal(badLeafSig.connection?.toLowerCase(), 'close');

    const skewedLeafSig = signLeafSigRequest({ method: 'PUT', path: validCasPath, nodeId, privateKeyPem: kp.privateKeyPem, bodySha256Hex: validSha, ts: Date.now() - 120_000 }).authorization;
    assert.equal((await sendPutWithStalledBody(validCasPath, { Authorization: skewedLeafSig })).status, 401);

    const badSha = await sendPutWithStalledBody('/api/node/cas/NOT_VALID_SHA', { Authorization: 'Bearer static-cas-token' });
    assert.equal(badSha.status, 400);
    assert.equal(badSha.connection?.toLowerCase(), 'close');

    const overRes = await sendPutWithStalledBody(validCasPath, { Authorization: 'Bearer static-cas-token' });
    assert.equal(overRes.status, 413);
    assert.equal(overRes.connection?.toLowerCase(), 'close');

    await postJson(`${stack.baseUrl}/api/nodes/${encodeURIComponent(nodeId)}/revoke`, { reason: 'b3_revoke' }, { Authorization: `Bearer ${sessionToken}` });
    const revokedLeafSig = signLeafSigRequest({ method: 'PUT', path: validCasPath, nodeId, privateKeyPem: kp.privateKeyPem, bodySha256Hex: validSha }).authorization;
    assert.equal((await sendPutWithStalledBody(validCasPath, { Authorization: revokedLeafSig })).status, 401);
  });
});

describe('Desktop multi-machine pairing, LAN config & node status routes', () => {
  it('GET /api/nodes requires a live connection and a fresh heartbeat before the registry sweep', async (t) => {
    const stack = await startGatewayStack({ kernelOptions: { nodeReapIntervalMs: 0 } });
    t.after(stack.cleanup);
    const now = Date.now();
    for (const nodeId of ['gone', 'expired', 'ready', 'draining']) {
      stack.kernel.nodeRegistry.registerNode(
        { nodeId, os: 'linux', arch: 'x64', runtimes: [], status: nodeId === 'draining' ? 'draining' : 'online' },
        nodeId === 'expired' ? now - 60_000 : now,
      );
    }
    t.mock.method(stack.gateway.nodeBridge, 'getNode', (id: string) => (id === 'gone' ? null : { connected: true }));
    const res = await fetch(`${stack.baseUrl}/api/nodes`);
    assert.equal(res.status, 200);
    const { nodes, summary } = await res.json();
    assert.deepEqual(
      Object.fromEntries(nodes.map((n: { nodeId: string; connected: boolean; status: string }) => [n.nodeId, [n.connected, n.status]])),
      { gone: [false, 'offline'], expired: [true, 'offline'], ready: [true, 'online'], draining: [true, 'draining'] },
    );
    assert.equal(summary.onlineNodes, 1);
    assert.equal(summary.drainingNodes, 1);
  });

  it('recommends physical LAN addresses and retains virtual alternatives', async (t) => {
    const stack = await setupNodeStack({ requireAuth: false, withDataDirEnv: true });
    t.after(stack.cleanup);
    const ipv4 = (address: string): os.NetworkInterfaceInfo[] => [
      { address, family: 'IPv4', internal: false, cidr: null, netmask: '255.255.255.0', mac: '00:00:00:00:00:00' },
    ];
    const interfaces = {
      docker0: ipv4('172.17.0.1'),
      en0: ipv4('192.168.1.20'),
      'vEthernet (WSL)': ipv4('10.0.0.1'),
      wg0: ipv4('10.0.0.2'),
      wlan0: ipv4('169.254.1.1'),
    };
    const mock = t.mock.method(os, 'networkInterfaces', () => interfaces);
    const addresses = async () => {
      const res = await fetch(`${stack.baseUrl}/api/nodes`);
      assert.equal(res.status, 200);
      return ((await res.json()) as { network: { lanAddresses: string[] } }).network.lanAddresses;
    };
    assert.deepEqual(await addresses(), ['192.168.1.20', '10.0.0.1', '10.0.0.2', '172.17.0.1']);
    mock.mock.mockImplementation(() => ({ ...interfaces, Ethernet: ipv4('172.31.1.2'), 'Wi-Fi': ipv4('10.0.0.2') }));
    assert.deepEqual(await addresses(), ['10.0.0.2', '172.31.1.2', '192.168.1.20', '10.0.0.1', '172.17.0.1']);
  });

  it('advertises trusted HTTPS separately from the loopback listener and allows Owner pairing', async (t) => {
    const stack = await setupNodeStack({ requireAuth: true, env: { LEAF_TRUST_PROXY: 'loopback' } });
    t.after(stack.cleanup);
    const Authorization = `Bearer ${await loginOwner(stack.baseUrl)}`;
    const url = `${stack.baseUrl}/api/nodes`;
    const proxy = { Authorization, Host: 'console.leafagent.app', 'X-Forwarded-Proto': 'https' };
    for (const headers of [
      { Authorization, Host: '127.0.0.1:8790' },
      { ...proxy, Host: 'localhost:8790' },
      { ...proxy, 'X-Forwarded-Proto': 'http' },
    ]) {
      const res = await rawRequest(url, { headers });
      assert.equal(res.status, 200);
      const { network } = JSON.parse(res.body.toString());
      assert.equal(network.isLoopback, true);
      assert.equal(network.publicOrigin, undefined);
    }
    const res = await rawRequest(url, { headers: proxy });
    assert.equal(res.status, 200);
    const { network } = JSON.parse(res.body.toString());
    assert.equal(network.isLoopback, true);
    assert.equal(network.publicOrigin, 'https://console.leafagent.app');
    const start = await rawRequest(`${url}/pair/start`, {
      method: 'POST',
      headers: { ...proxy, Origin: network.publicOrigin, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(start.status, 200);
    assert.ok(JSON.parse(start.body.toString()).code);
  });

  it('POST /api/nodes/lan-config validates >=16-char passphrase, writes atomic 0600 files, refuses symlinks, and disables cleanly', async (t) => {
    const stack = await setupNodeStack({ requireAuth: false, withDataDirEnv: true });
    t.after(stack.cleanup);

    const missingPass = await postJson<{ code: string }>(`${stack.baseUrl}/api/nodes/lan-config`, { enabled: true });
    assert.equal(missingPass.status, 400);
    assert.equal(missingPass.body.code, 'PASSPHRASE_REQUIRED');

    const shortPass = await postJson<{ code: string }>(`${stack.baseUrl}/api/nodes/lan-config`, { enabled: true, passphrase: 'too-short-15chr' });
    assert.equal(shortPass.status, 400);
    assert.equal(shortPass.body.code, 'INVALID_PASSPHRASE');

    const passphrase = 'desktop-lan-secret-passphrase-2026';
    const enabledRes = await postJson<Record<string, unknown>>(`${stack.baseUrl}/api/nodes/lan-config`, { enabled: true, passphrase });
    assert.equal(enabledRes.status, 200);
    assert.equal(enabledRes.body.ok, true);
    assert.equal(enabledRes.body.enabled, true);
    assert.equal(enabledRes.body.hasPassphrase, true);
    assert.equal(enabledRes.body.restartRequired, true);
    assert.equal('passphrase' in enabledRes.body, false);

    const bindPath = path.join(stack.dir, 'desktop-lan-bind.json');
    const passPath = path.join(stack.dir, 'desktop-lan-auth-passphrase');
    assert.equal((JSON.parse(fs.readFileSync(bindPath, 'utf8')) as { enabled: boolean }).enabled, true);
    assert.equal(fs.readFileSync(passPath, 'utf8').trim(), passphrase);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(passPath).mode & 0o777, 0o600);
      assert.equal(fs.statSync(bindPath).mode & 0o777, 0o600);
    }

    const listBody = (await (await fetch(`${stack.baseUrl}/api/nodes`)).json()) as {
      network: { persistedLanEnabled: boolean; hasPersistedPassphrase: boolean; restartRequired: boolean };
    };
    assert.equal(listBody.network.persistedLanEnabled, true);
    assert.equal(listBody.network.hasPersistedPassphrase, true);
    assert.equal(listBody.network.restartRequired, true);

    const disabledRes = await postJson<{ ok: boolean; enabled: boolean; restartRequired: boolean }>(`${stack.baseUrl}/api/nodes/lan-config`, { enabled: false });
    assert.equal(disabledRes.status, 200);
    assert.equal(disabledRes.body.ok, true);
    assert.equal(disabledRes.body.enabled, false);
    assert.equal(disabledRes.body.restartRequired, false);
    assert.equal((JSON.parse(fs.readFileSync(bindPath, 'utf8')) as { enabled: boolean }).enabled, false);

    const decoy = path.join(stack.dir, 'decoy.json');
    fs.writeFileSync(decoy, 'untouched');
    fs.unlinkSync(bindPath);
    fs.symlinkSync(decoy, bindPath);
    const symlinkRes = await postJson<{ code: string }>(`${stack.baseUrl}/api/nodes/lan-config`, { enabled: false });
    assert.equal(symlinkRes.status, 400);
    assert.equal(symlinkRes.body.code, 'INVALID_CONFIG_FILE');
    assert.equal(fs.readFileSync(decoy, 'utf8'), 'untouched');
  });

  it('enforces Owner auth on /api/nodes/lan-config and /api/nodes/pair/join when requireAuth is true', async (t) => {
    const stack = await setupNodeStack({ requireAuth: true, withDataDirEnv: true });
    t.after(stack.cleanup);
    assert.equal((await postJson(`${stack.baseUrl}/api/nodes/lan-config`, { enabled: false })).status, 401);
    assert.equal((await postJson(`${stack.baseUrl}/api/nodes/pair/join`, { url: 'http://127.0.0.1:17820', code: 'PAIR-1234' })).status, 401);
    assert.equal((await fetch(`${stack.baseUrl}/api/nodes/pair/leave`, { method: 'POST' })).status, 401);

    const ownerToken = await loginOwner(stack.baseUrl);
    assert.equal((await postJson(`${stack.baseUrl}/api/nodes/lan-config`, { enabled: false }, { Authorization: `Bearer ${ownerToken}` })).status, 200);
  });

  it('rejects metadata hosts at /api/nodes/pair/join before sending the pairing code', async (t) => {
    let exchanges = 0;
    const child = await startGatewayStack({
      gatewayOptions: ({ dir }) => ({
        env: { LEAF_DATA_DIR: dir },
        fetchImpl: async () => { exchanges++; return new Response(null, { status: 500 }); },
      }),
    });
    t.after(child.cleanup);
    for (const url of ['http://169.254.169.254', 'https://metadata.google.internal', 'ws://[fd00:ec2::254]/ws/node']) {
      const res = await postJson(`${child.baseUrl}/api/nodes/pair/join`, { url, code: 'pair-once' });
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'INVALID_URL');
      assert.ok(!res.raw.includes('pair-once'));
    }
    assert.equal(exchanges, 0);
  });

  it('POST /api/nodes/pair/join completes end-to-end desktop pairing between Host A and Child B and persists 0600 remote-node-identity.json', async (t) => {
    const hostA = await setupNodeStack({ requireAuth: true, withDataDirEnv: true });
    const childB = await setupNodeStack({ requireAuth: false, withDataDirEnv: true });
    t.after(async () => {
      await childB.cleanup();
      await hostA.cleanup();
    });

    const hostToken = await loginOwner(hostA.baseUrl);
    const { code } = await startPairCode(hostA.baseUrl, hostToken, { deviceLabel: 'Desktop Child B' });
    assert.ok(code);

    const badUrlRes = await postJson<{ code: string }>(`${childB.baseUrl}/api/nodes/pair/join`, { url: 'not-a-valid-url', code });
    assert.equal(badUrlRes.status, 400);
    assert.equal(badUrlRes.body.code, 'INVALID_URL');

    const joinRes = await postJson<Record<string, unknown>>(`${childB.baseUrl}/api/nodes/pair/join`, {
      url: hostA.baseUrl,
      code,
      deviceLabel: 'MacBook Child B',
    });
    assert.equal(joinRes.status, 200);
    assert.equal(joinRes.body.ok, true);
    assert.equal(joinRes.body.identitySaved, true);
    assert.equal(joinRes.body.baseUrl, hostA.baseUrl);
    assert.equal(typeof joinRes.body.nodeId, 'string');
    assert.equal('privateKeyPem' in joinRes.body, false);

    const persisted = loadRemoteNodeIdentity({ dataDir: childB.dir });
    assert.ok(persisted);
    assert.equal(persisted.nodeId, joinRes.body.nodeId);
    assert.equal(persisted.baseUrl, hostA.baseUrl);

    const childNodesBody = (await (await fetch(`${childB.baseUrl}/api/nodes`)).json()) as { remoteNode: Record<string, unknown> | null };
    assert.ok(childNodesBody.remoteNode);
    assert.equal(childNodesBody.remoteNode.nodeId, joinRes.body.nodeId);
    assert.equal(childNodesBody.remoteNode.baseUrl, hostA.baseUrl);
    assert.equal('privateKeyPem' in childNodesBody.remoteNode, false);

    const hostNodesBody = (await (await fetch(`${hostA.baseUrl}/api/nodes`, { headers: { Authorization: `Bearer ${hostToken}` } })).json()) as {
      nodes: Array<{ nodeId: string }>;
    };
    assert.ok(hostNodesBody.nodes.some((n) => n.nodeId === joinRes.body.nodeId));

    const replayRes = await postJson<{ code: string }>(`${childB.baseUrl}/api/nodes/pair/join`, { url: hostA.baseUrl, code });
    assert.equal(replayRes.status, 401);
    assert.equal(replayRes.body.code, 'INVALID_PAIRING_CODE');

    const leaveUrl = `${childB.baseUrl}/api/nodes/pair/leave`;
    const leave = (pairedAt: number, headers: Record<string, string> = {}) => postJson(leaveUrl, { nodeId: persisted.nodeId, pairedAt }, headers);
    assert.equal((await fetch(leaveUrl)).status, 405);
    assert.equal((await leave(persisted.pairedAt, { Origin: 'https://example.invalid' })).status, 403);
    assert.equal((await leave(persisted.pairedAt - 1)).status, 409);
    assert.ok(loadRemoteNodeIdentity({ dataDir: childB.dir }));
    assert.equal((await leave(persisted.pairedAt)).status, 200);
    assert.equal(loadRemoteNodeIdentity({ dataDir: childB.dir }), null);
    const after = await fetch(`${childB.baseUrl}/api/nodes`);
    assert.equal(after.status, 200);
    assert.equal('remoteNode' in ((await after.json()) as object), false);
    assert.equal((await leave(persisted.pairedAt)).status, 200);
  });

  it('DELETE /api/nodes/:nodeId enforces Owner auth, blocks active credentials/online nodes, and removes revoked or credential-less offline nodes', async (t) => {
    const hostA = await setupNodeStack({ requireAuth: true, withDataDirEnv: true });
    const childB = await setupNodeStack({ requireAuth: false, withDataDirEnv: true });
    t.after(async () => {
      await childB.cleanup();
      await hostA.cleanup();
    });

    const hostToken = await loginOwner(hostA.baseUrl);
    const authHeaders = { Authorization: `Bearer ${hostToken}` };

    assert.equal((await fetch(`${hostA.baseUrl}/api/nodes/nonexistent`, { method: 'DELETE' })).status, 401);
    assert.equal((await fetch(`${hostA.baseUrl}/api/nodes/nonexistent`, { method: 'DELETE', headers: authHeaders })).status, 404);

    const { code } = await startPairCode(hostA.baseUrl, hostToken, { deviceLabel: 'Old Mac' });
    const joinRes = await postJson<{ nodeId: string }>(`${childB.baseUrl}/api/nodes/pair/join`, { url: hostA.baseUrl, code });
    assert.equal(joinRes.status, 200);
    const { nodeId } = joinRes.body;

    const activeDel = await fetch(`${hostA.baseUrl}/api/nodes/${encodeURIComponent(nodeId)}`, { method: 'DELETE', headers: authHeaders });
    assert.equal(activeDel.status, 409);
    assert.equal(((await activeDel.json()) as { code: string }).code, 'CREDENTIAL_ACTIVE');

    assert.equal((await postJson(`${hostA.baseUrl}/api/nodes/${encodeURIComponent(nodeId)}/revoke`, { reason: 'cleanup' }, authHeaders)).status, 200);

    for (const headers of [{ Origin: 'https://other.example' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
      const denied = await fetch(`${hostA.baseUrl}/api/nodes/${encodeURIComponent(nodeId)}`, {
        method: 'DELETE', headers: { ...authHeaders, ...headers },
      });
      assert.equal(denied.status, 403);
      assert.equal((await denied.json() as { code: string }).code, 'CSRF_ORIGIN_DENIED');
    }
    const delRevoked = await fetch(`${hostA.baseUrl}/api/nodes/${encodeURIComponent(nodeId)}`, { method: 'DELETE', headers: authHeaders });
    assert.equal(delRevoked.status, 200);
    const delRevokedBody = (await delRevoked.json()) as { ok: boolean; deletedCredential: boolean };
    assert.equal(delRevokedBody.ok, true);
    assert.equal(delRevokedBody.deletedCredential, true);

    const listAfterRevoked = (await (await fetch(`${hostA.baseUrl}/api/nodes`, { headers: authHeaders })).json()) as { nodes: Array<{ nodeId: string }> };
    assert.equal(listAfterRevoked.nodes.some((n) => n.nodeId === nodeId), false);

    hostA.kernel.nodeRegistry.registerNode({ nodeId: 'legacy-token-node', os: 'darwin', arch: 'arm64', runtimes: [], status: 'online' });
    const delOnline = await fetch(`${hostA.baseUrl}/api/nodes/legacy-token-node`, { method: 'DELETE', headers: authHeaders });
    assert.equal(delOnline.status, 409);
    assert.equal(((await delOnline.json()) as { code: string }).code, 'NODE_ACTIVE');

    hostA.kernel.nodeRegistry.disconnectNode('legacy-token-node');
    const delOffline = await fetch(`${hostA.baseUrl}/api/nodes/legacy-token-node`, { method: 'DELETE', headers: authHeaders });
    assert.equal(delOffline.status, 200);
    const delOfflineBody = (await delOffline.json()) as { ok: boolean; deletedNode: boolean; deletedCredential: boolean };
    assert.equal(delOfflineBody.ok, true);
    assert.equal(delOfflineBody.deletedNode, true);
    assert.equal(delOfflineBody.deletedCredential, false);

    const listFinal = (await (await fetch(`${hostA.baseUrl}/api/nodes`, { headers: authHeaders })).json()) as { nodes: Array<{ nodeId: string }> };
    assert.equal(listFinal.nodes.some((n) => n.nodeId === 'legacy-token-node'), false);
  });
});

async function setupDispatchRoutingStack(opts: { requireAuth: boolean; passphrase?: string } = { requireAuth: true }) {
  const dir = makeTmpDir('leaf-r63-gw-');
  const stack = await startGatewayStack({
    dir,
    gatewayOptions: {
      authPassphrase: opts.requireAuth ? (opts.passphrase ?? 'host-owner-passphrase-1234') : null,
      requireAuth: opts.requireAuth,
      env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: dir },
    },
  });
  return {
    ...stack,
    cleanup: async () => {
      await stack.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeRemoteNode(nodeId: string, capabilities: string[] = []): RegisteredNodeState {
  return {
    nodeId,
    connected: true,
    status: 'online',
    os: 'darwin',
    arch: 'arm64',
    transportMode: 'remote-cas',
    capabilities,
    features: [],
    runtimes: [
      {
        agentType: 'codex',
        health: 'healthy',
        maxConcurrency: 2,
        activeTurns: 0,
        availableConcurrency: 2,
      },
    ],
    connectedAt: 1_000,
    lastSeenAt: 1_000,
  };
}

describe('R63 #1: Node dispatch pairing auto-enable and preferredNodeId/requiredCapabilities routing', () => {
  it('1) auto-enables nodeDispatch.mode=canary on LAN pairing enable, restores off on disable without paired nodes, and preserves explicit operator mode', async () => {
    const stack = await setupDispatchRoutingStack({ requireAuth: false });
    try {
      const policyStore = new PolicyStore({ dataDir: stack.dir, env: { LEAF_DATA_DIR: stack.dir } });

      // Fresh install stays at mode='off' (zero overhead for single-machine inline Runner)
      assert.equal(policyStore.getSnapshot({ force: true }).exists, false);
      assert.equal(resolveNodeDispatchPolicy(policyStore.getSnapshot({ force: true }).policy, { env: {} }).mode, 'off');

      // Enabling LAN pairing auto-enables nodeDispatch.mode='canary'
      const enableRes = await fetch(`${stack.baseUrl}/api/nodes/lan-config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true, passphrase: 'desktop-lan-secret-passphrase-2026' }),
      });
      assert.equal(enableRes.status, 200);

      const afterEnable = policyStore.getSnapshot({ force: true });
      assert.equal(afterEnable.exists, true);
      assert.equal(afterEnable.policy.runtimePolicy?.nodeDispatch?.mode, 'canary');
      assert.equal(afterEnable.updatedBy, 'nodes.lan-config');
      assert.equal(resolveNodeDispatchPolicy(afterEnable.policy, { env: {} }).mode, 'canary');

      // Disabling LAN pairing when no active paired nodes exist restores unset/off mode
      const disableRes = await fetch(`${stack.baseUrl}/api/nodes/lan-config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(disableRes.status, 200);

      const afterDisable = policyStore.getSnapshot({ force: true });
      assert.equal(afterDisable.policy.runtimePolicy?.nodeDispatch?.mode, undefined);
      assert.equal(resolveNodeDispatchPolicy(afterDisable.policy, { env: {} }).mode, 'off');

      // Explicit operator mode='off' is never clobbered by enabling LAN pairing
      policyStore.update(
        { runtimePolicy: { nodeDispatch: { mode: 'off' } } },
        { actorId: 'root', expectedRevision: afterDisable.revision },
      );
      const reEnableRes = await fetch(`${stack.baseUrl}/api/nodes/lan-config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      assert.equal(reEnableRes.status, 200);
      assert.equal(policyStore.getSnapshot({ force: true }).policy.runtimePolicy?.nodeDispatch?.mode, 'off');

      // Explicit operator mode='active' is never clobbered by disabling LAN pairing
      const rev = policyStore.getSnapshot({ force: true }).revision;
      policyStore.update(
        { runtimePolicy: { nodeDispatch: { mode: 'active' } } },
        { actorId: 'root', expectedRevision: rev },
      );
      const reDisableRes = await fetch(`${stack.baseUrl}/api/nodes/lan-config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(reDisableRes.status, 200);
      assert.equal(policyStore.getSnapshot({ force: true }).policy.runtimePolicy?.nodeDispatch?.mode, 'active');
    } finally {
      await stack.cleanup();
    }
  });

  it('2) POST /api/nodes/pair/exchange auto-enables nodeDispatch.mode=canary on fresh Host A and preserves explicit operator mode', async () => {
    const hostA = await setupDispatchRoutingStack({ requireAuth: true });
    const childB = await setupDispatchRoutingStack({ requireAuth: false });
    try {
      const hostPolicy = new PolicyStore({ dataDir: hostA.dir, env: { LEAF_DATA_DIR: hostA.dir } });
      assert.equal(resolveNodeDispatchPolicy(hostPolicy.getSnapshot({ force: true }).policy, { env: {} }).mode, 'off');

      const hostToken = await loginOwner(hostA.baseUrl, 'host-owner-passphrase-1234');
      const startRes = await fetch(`${hostA.baseUrl}/api/nodes/pair/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hostToken}` },
        body: JSON.stringify({ deviceLabel: 'Child Mac B' }),
      });
      assert.equal(startRes.status, 200);
      const { code } = (await startRes.json()) as { code: string };

      const joinRes = await fetch(`${childB.baseUrl}/api/nodes/pair/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: hostA.baseUrl, code, nodeId: 'mac-b' }),
      });
      assert.equal(joinRes.status, 200);

      // Host A automatically enables canary dispatch upon successful pairing exchange
      const hostAfterPair = hostPolicy.getSnapshot({ force: true });
      assert.equal(hostAfterPair.policy.runtimePolicy?.nodeDispatch?.mode, 'canary');
      assert.equal(hostAfterPair.updatedBy, 'nodes.pair-exchange');

      // Explicit operator mode='off' stays 'off' even after a subsequent pairing exchange
      hostPolicy.update(
        { runtimePolicy: { nodeDispatch: { mode: 'off' } } },
        { actorId: 'root', expectedRevision: hostAfterPair.revision },
      );
      const startRes2 = await fetch(`${hostA.baseUrl}/api/nodes/pair/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hostToken}` },
        body: JSON.stringify({ deviceLabel: 'Child Mac C' }),
      });
      assert.equal(startRes2.status, 200);
      const { code: code2 } = (await startRes2.json()) as { code: string };
      const joinRes2 = await fetch(`${childB.baseUrl}/api/nodes/pair/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: hostA.baseUrl, code: code2, nodeId: 'mac-c' }),
      });
      assert.equal(joinRes2.status, 200);
      assert.equal(hostPolicy.getSnapshot({ force: true }).policy.runtimePolicy?.nodeDispatch?.mode, 'off');
    } finally {
      await Promise.all([hostA.cleanup(), childB.cleanup()]);
    }
  });

  it('3) extracts preferredNodeId and requiredCapabilities from inbox delegate payload and selects the targeted remote-cas node', () => {
    const dir = makeTmpDir('leaf-r63-routing-');
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    try {
      const now = 10_000;
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, model, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', 'codex', ?)`)
        .run(now);
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, model, updated_at) VALUES ('worker-pref', 'worker', 'w1', 'idle', 'codex-cli/gpt-5', ?)`)
        .run(now);
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, model, updated_at) VALUES ('worker-caps', 'worker', 'w2', 'idle', 'codex-cli/gpt-5', ?)`)
        .run(now);
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
           VALUES ('worker-pref', 'agent1', 'delegate', 'I3519', ?, 'now', ?, ?)`,
        )
        .run(JSON.stringify({ cli: 'codex', goal: 'Run on mac-b', preferredNodeId: 'mac-b' }), now - 10, now - 10);
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
           VALUES ('worker-caps', 'agent1', 'delegate', 'I3519', ?, 'now', ?, ?)`,
        )
        .run(
          JSON.stringify({
            cli: 'codex',
            goal: 'Build with gpu',
            preferred_node_id: 'mac-c',
            requiredCapabilities: ['gpu-metal', 'git:repos'],
          }),
          now - 5,
          now - 5,
        );

      // Direct parser check + fail-closed invalid preferredNodeId
      const badParsed = parseRoutingMetaFromInboxPayload(
        1,
        'delegate',
        JSON.stringify({ goal: 'bad', preferredNodeId: 'bad node id' }),
      );
      assert.equal(badParsed.preferredNodeId, undefined);
      assert.equal(badParsed.hasRemotePayload, false);

      const stmtCache: RunnableQueryStmtCache = { runnableStmt: null, initialized: false };
      const candidates = queryRunnableActorsFromDb(db.raw, stmtCache, now, 30_000, 16);
      assert.equal(candidates.length, 2);

      const prefCandidate = candidates.find((c) => c.actorId === 'worker-pref');
      assert.ok(prefCandidate);
      assert.equal(prefCandidate.preferredNodeId, 'mac-b');
      assert.equal(prefCandidate.remotePrompt, 'Run on mac-b');
      assert.equal(prefCandidate.requiredCapabilities, undefined);

      const capsCandidate = candidates.find((c) => c.actorId === 'worker-caps');
      assert.ok(capsCandidate);
      assert.equal(capsCandidate.preferredNodeId, 'mac-c');
      assert.deepEqual(capsCandidate.requiredCapabilities, ['gpu-metal', 'git:repos']);
      assert.equal(capsCandidate.remotePrompt, 'Build with gpu');

      // Placement selects mac-b over alphabetically earlier mac-a purely from preferredNodeId
      const nodes = [
        makeRemoteNode('mac-a', ['git:repos']),
        makeRemoteNode('mac-b', ['git:repos']),
        makeRemoteNode('mac-c', ['gpu-metal', 'git:repos']),
      ];
      const remaining = buildRemainingConcurrencyMap(nodes, [], 0, 0);
      const routing = resolveActorRoutingPlan(prefCandidate, { env: {} });
      const placedPref = selectNodePlacement(prefCandidate, routing, nodes, remaining, new Map(), new Map(), now);
      assert.equal(placedPref?.node.nodeId, 'mac-b');

      const routingCaps = resolveActorRoutingPlan(capsCandidate, { env: {} });
      const placedCaps = selectNodePlacement(capsCandidate, routingCaps, nodes, remaining, new Map(), new Map(), now);
      assert.equal(placedCaps?.node.nodeId, 'mac-c');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('4) R90 #4: explicit --node preferredNodeId never falls through on offline/busy/capability-mismatch and remote-cas continuations never drift to local-fs', () => {
    const now = 20_000;
    const macA = makeRemoteNode('mac-a', ['git:repos']);
    const macB = makeRemoteNode('mac-b', ['git:repos']);
    const macC = makeRemoteNode('mac-c', ['gpu-metal', 'git:repos']);
    const winPc: RegisteredNodeState = {
      ...makeRemoteNode('win-pc', ['git:repos']),
      os: 'win32',
      arch: 'x64',
    };
    const localFs: RegisteredNodeState = {
      ...makeRemoteNode('local-host', ['git:repos']),
      os: 'linux',
      arch: 'x64',
      transportMode: 'local-fs',
    };

    const pinnedCandidate = {
      actorId: 'worker-pin',
      kind: 'worker',
      model: 'codex-cli/gpt-5',
      preferredNodeId: 'mac-b',
      strictNodePin: true,
    };
    const routing = resolveActorRoutingPlan(pinnedCandidate, { env: {} });

    // (a) Target node offline -> returns null with pinned_node_offline (never falls through to mac-a/win-pc/sticky)
    const offlineNodes = [macA, winPc, localFs];
    let offlineReject: string | undefined;
    const placedOffline = selectNodePlacement(
      pinnedCandidate,
      routing,
      offlineNodes,
      buildRemainingConcurrencyMap(offlineNodes, [], 0, 0),
      new Map([['worker-pin', 'mac-a']]),
      new Map(),
      now,
      (r) => { offlineReject = r; },
    );
    assert.equal(placedOffline, null);
    assert.equal(offlineReject, 'pinned_node_offline: mac-b');

    // (b) Target node online but busy (availableConcurrency = 0) -> returns null with pinned_node_unavailable
    const busyMacB: RegisteredNodeState = {
      ...macB,
      runtimes: [{ agentType: 'codex', health: 'healthy', maxConcurrency: 2, activeTurns: 2, availableConcurrency: 0 }],
    };
    const busyNodes = [macA, busyMacB, winPc];
    let busyReject: string | undefined;
    const placedBusy = selectNodePlacement(
      pinnedCandidate,
      routing,
      busyNodes,
      buildRemainingConcurrencyMap(busyNodes, [], 0, 0),
      new Map(),
      new Map(),
      now,
      (r) => { busyReject = r; },
    );
    assert.equal(placedBusy, null);
    assert.equal(busyReject, 'pinned_node_unavailable: mac-b');

    // (c) Target node lacks required capability -> returns null with capability_missing (never drifts to mac-c)
    const pinnedWithCaps = { ...pinnedCandidate, requiredCapabilities: ['gpu-metal'] };
    const capNodes = [macB, macC];
    let capReject: string | undefined;
    const placedMissingCap = selectNodePlacement(
      pinnedWithCaps,
      routing,
      capNodes,
      buildRemainingConcurrencyMap(capNodes, [], 0, 0),
      new Map(),
      new Map(),
      now,
      (r) => { capReject = r; },
    );
    assert.equal(placedMissingCap, null);
    assert.equal(capReject, 'capability_missing: mac-b lacks gpu-metal');

    // (d) Direct preferredNodeId without preferRemoteCas is also strict by default
    const implicitStrict = { actorId: 'worker-pin-2', kind: 'worker', model: 'codex-cli/gpt-5', preferredNodeId: 'mac-b' };
    assert.equal(
      selectNodePlacement(implicitStrict, routing, [macA, winPc], buildRemainingConcurrencyMap([macA, winPc], [], 0, 0), new Map(), new Map(), now),
      null,
    );

    // (e) Remote-cas continuation (preferRemoteCas: true) never drifts to local-fs when all remote-cas nodes are offline
    const softRemoteContinuation = {
      actorId: 'worker-remote-cont',
      kind: 'worker',
      model: 'codex-cli/gpt-5',
      preferredNodeId: 'mac-b',
      preferRemoteCas: true,
    };
    let localOnlyReject: string | undefined;
    const placedLocalOnly = selectNodePlacement(
      softRemoteContinuation,
      routing,
      [localFs],
      buildRemainingConcurrencyMap([localFs], [], 0, 0),
      new Map(),
      new Map(),
      now,
      (r) => { localOnlyReject = r; },
    );
    assert.equal(placedLocalOnly, null);
    assert.equal(localOnlyReject, 'remote_cas_node_unavailable');
  });

  it('5) R90 #4: remote-pinned worker preserves strict node pin across Turn 2 follow-ups via remoteSessions and drained Turn-1 delegate DB fallback', async () => {
    const dir = makeTmpDir('leaf-r90-pin-turn2-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const cas = new LocalCasBlobStore({ rootDir: tracesDir });
    let now = 50_000;
    try {
      const wsDir = path.join(dir, 'ws');
      fs.mkdirSync(wsDir, { recursive: true });
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, model, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', 'codex', ?)`)
        .run(now);
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at) VALUES ('worker-pin-t2', 'worker', 'w-pin', 'agent1', 'idle', 'codex-cli/gpt-5', ?, ?)`)
        .run(wsDir, now);
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
           VALUES ('worker-pin-t2', 'agent1', 'delegate', 'I3519', ?, 'now', ?, ?)`,
        )
        .run(JSON.stringify({ cli: 'codex', goal: 'Turn 1 on mac-b', preferredNodeId: 'mac-b' }), now - 10, now - 10);
      const turn1Seq = (db.raw.prepare(`SELECT seq FROM inbox WHERE target_actor_id = 'worker-pin-t2'`).get() as { seq: number }).seq;

      const macA: RegisteredNodeState = { ...makeRemoteNode('mac-a', ['git:repos']), connectedAt: now, lastSeenAt: now };
      const macB: RegisteredNodeState = { ...makeRemoteNode('mac-b', ['git:repos']), connectedAt: now, lastSeenAt: now };
      const localHost: RegisteredNodeState = {
        ...makeRemoteNode('local-host', ['git:repos']),
        os: 'linux',
        arch: 'x64',
        transportMode: 'local-fs',
        connectedAt: now,
        lastSeenAt: now,
      };
      const mock = createMockBridge([macA, macB, localHost], { now: () => now });
      const logs: unknown[] = [];
      const dispatcher = new GatewayNodeTurnDispatcher({
        nodeBridge: mock.bridge,
        store: { db: db.raw },
        workspaceStore: { cas },
        putInputManifest: (data) => cas.putSync(data).sha256,
        commitBoundary: async (boundary) => {
          for (const seq of boundary.drainInboxSeqs ?? []) {
            db.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(now, seq);
          }
          return { ok: true };
        },
        getNodeDispatchPolicy: () => ({ mode: 'active' }),
        tickMs: 60_000,
        syncPollMs: 60_000,
        getSchedulerState: () => ({
          draining: false,
          activeTurnActors: [],
          quarantinedActorIds: [],
          haltedEngines: [],
          openProviderCircuits: [],
        }),
        now: () => now,
        env: {},
        log: (e) => { logs.push(e); },
      });

      // Turn 1: dispatches to mac-b (pinned)
      dispatcher.start();
      await waitFor(() => mock.dispatches.length === 1, 2_000);
      assert.equal(mock.dispatches[0]!.nodeId, 'mac-b');

      const out1 = cas.putSync(Buffer.from(JSON.stringify({
        schemaVersion: 1,
        turnId: mock.dispatches[0]!.frame.turnId,
        actorId: 'worker-pin-t2',
        nodeId: 'mac-b',
        inputBlobRefs: [mock.dispatches[0]!.frame.inputManifestSha256],
        artifacts: [],
        text: 'turn 1 done',
      })));
      const completed1 = mock.leaseMachine.completeTurn(
        mock.dispatches[0]!.frame.turnId,
        'mac-b',
        1,
        'ok',
        now + 50,
        { outputSha256: out1.sha256 },
      );
      assert.equal(completed1.accepted, true, JSON.stringify({ completed1, logs }));
      await waitFor(
        () => (db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(turn1Seq) as { drained_at: number | null }).drained_at !== null,
        2_000,
      ).catch((err) => {
        throw new Error(`${err instanceof Error ? err.message : String(err)} logs=${JSON.stringify(logs)}`);
      });

      // Enqueue plain Turn 2 follow-up WITHOUT preferredNodeId in payload
      now += 1_000;
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
           VALUES ('worker-pin-t2', 'agent1', 'message', 'I3519', ?, 'now', ?, ?)`,
        )
        .run(JSON.stringify({ text: 'Turn 2 follow-up' }), now - 5, now - 5);

      // Verify DB-level fallback also restores preferredNodeId + strictNodePin from drained Turn-1 delegate row
      const freshStmtCache: RunnableQueryStmtCache = { runnableStmt: null, initialized: false };
      const dbCandidates = queryRunnableActorsFromDb(db.raw, freshStmtCache, now, 30_000, 16);
      assert.equal(dbCandidates.length, 1);
      assert.equal(dbCandidates[0]!.preferredNodeId, 'mac-b');
      assert.equal(dbCandidates[0]!.strictNodePin, true);

      // While mac-b is offline (mac-a and local-host still online), Turn 2 MUST stay queued and NOT drift
      mock.nodes.delete('mac-b');
      assert.equal(await dispatcher.tickOnce(), 0);
      assert.equal(mock.dispatches.length, 1, JSON.stringify(logs));
      assert.equal(dispatcher.getMetrics().lastError, 'pinned_node_offline: mac-b');

      // Once mac-b reconnects, Turn 2 dispatches to mac-b
      mock.nodes.set('mac-b', { ...macB, lastSeenAt: now });
      assert.equal(await dispatcher.tickOnce(), 1);
      assert.equal(mock.dispatches.length, 2);
      assert.equal(mock.dispatches[1]!.nodeId, 'mac-b');

      await dispatcher.stop();
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('GET /api/nodes reflects crash-safe live CLI remoteNode.connection state (undefined -> connecting -> connected -> undefined)', async () => {
    const stack = await setupNodeStack({ requireAuth: false, withDataDirEnv: true });
    const { DatabaseSync } = await import('node:sqlite');
    let cliLock: InstanceType<typeof DatabaseSync> | null = null;
    let wssLock: InstanceType<typeof DatabaseSync> | null = null;
    try {
      const wsUrl = 'wss://console.leafagent.app/ws/node';
      const nodeId = 'dev-macbook.local-a1b2c3';
      const keypair = generateNodeEd25519Keypair();
      const identityPath = path.join(stack.dir!, 'remote-node-identity.json');
      fs.writeFileSync(
        identityPath,
        JSON.stringify({
          schemaVersion: 1,
          nodeId,
          credentialId: 'cred-cli-i4834',
          keyId: 'key-cli-i4834',
          keyAlg: 'ed25519',
          baseUrl: 'https://console.leafagent.app',
          wsUrl,
          deviceLabel: '客厅 MacBook',
          publicKeyPem: keypair.publicKeyPem,
          privateKeyPem: keypair.privateKeyPem,
          pairedAt: 1_700_000_000_000,
        }),
        { mode: 0o600 },
      );

      // 1. No active daemon lock -> remoteNode.connection is omitted
      const snapIdle = (await (await fetch(`${stack.baseUrl}/api/nodes`)).json()) as {
        remoteNode?: { nodeId: string; connection?: { state: string; owner: string } };
      };
      assert.equal(snapIdle.remoteNode?.nodeId, nodeId);
      assert.equal(snapIdle.remoteNode?.connection, undefined);

      // 2. CLI daemon acquires .cli.lock (connecting)
      const lockKey = crypto.createHash('sha256').update(JSON.stringify([wsUrl, nodeId])).digest('hex');
      const prefix = path.join(stack.dir!, `node-${lockKey}`);
      cliLock = new DatabaseSync(`${prefix}.cli.lock`);
      wssLock = new DatabaseSync(`${prefix}.wss.lock`);
      cliLock.exec('PRAGMA busy_timeout=100; BEGIN EXCLUSIVE');

      const snapConnecting = (await (await fetch(`${stack.baseUrl}/api/nodes`)).json()) as {
        remoteNode?: { connection?: { state: string; owner: string } };
      };
      assert.deepEqual(snapConnecting.remoteNode?.connection, { state: 'connecting', owner: 'cli' });

      // 3. CLI daemon receives hello_ack and acquires .wss.lock (connected)
      wssLock.exec('PRAGMA busy_timeout=100; BEGIN EXCLUSIVE');
      const snapConnected = (await (await fetch(`${stack.baseUrl}/api/nodes`)).json()) as {
        remoteNode?: { connection?: { state: string; owner: string } };
      };
      assert.deepEqual(snapConnected.remoteNode?.connection, { state: 'connected', owner: 'cli' });

      // 4. CLI daemon exits/crashes -> lock released -> never leaves stale online status
      wssLock.close();
      wssLock = null;
      cliLock.close();
      cliLock = null;
      const snapStopped = (await (await fetch(`${stack.baseUrl}/api/nodes`)).json()) as {
        remoteNode?: { connection?: { state: string; owner: string } };
      };
      assert.equal(snapStopped.remoteNode?.connection, undefined);
    } finally {
      try { wssLock?.close(); } catch { /* ignore */ }
      try { cliLock?.close(); } catch { /* ignore */ }
      await stack.cleanup();
    }
  });

  it('non-loopback 0.0.0.0 host without desktop-lan-bind.json reports restartRequired=false until explicitly disabled', async (t) => {
    const passphrase = 'server-lan-secret-passphrase-2026';
    const dir = makeTmpDir('leaf-i5378-');
    const stack = await startGatewayStack({
      dir,
      gatewayOptions: {
        host: '0.0.0.0',
        requireAuth: true,
        authPassphrase: passphrase,
        env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_DATA_DIR: dir, LEAF_AUTH_PASSPHRASE: passphrase },
      },
    });
    t.after(async () => {
      await stack.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const baseUrl = `http://127.0.0.1:${stack.port}`;
    const token = await loginOwner(baseUrl, passphrase);
    const authHeaders = { Authorization: `Bearer ${token}` };
    const bindPath = path.join(dir, 'desktop-lan-bind.json');
    assert.equal(fs.existsSync(bindPath), false);

    // 1. Server/env-configured 0.0.0.0 host with no desktop-lan-bind.json must NOT claim restartRequired=true.
    const initialRes = await fetch(`${baseUrl}/api/nodes`, { headers: authHeaders });
    assert.equal(initialRes.status, 200);
    const initialBody = (await initialRes.json()) as {
      network: {
        bindHost: string;
        isLoopback: boolean;
        requireAuth: boolean;
        persistedLanEnabled: boolean;
        hasPersistedPassphrase: boolean;
        restartRequired: boolean;
      };
    };
    assert.equal(initialBody.network.bindHost, '0.0.0.0');
    assert.equal(initialBody.network.isLoopback, false);
    assert.equal(initialBody.network.requireAuth, true);
    assert.equal(initialBody.network.persistedLanEnabled, false);
    assert.equal(initialBody.network.hasPersistedPassphrase, true);
    assert.equal(initialBody.network.restartRequired, false);

    // 2. Malformed/empty override file without a boolean `enabled` field also does not falsely trigger restartRequired.
    fs.writeFileSync(bindPath, '{}\n', { mode: 0o600 });
    const emptyOverrideBody = (await (await fetch(`${baseUrl}/api/nodes`, { headers: authHeaders })).json()) as {
      network: { persistedLanEnabled: boolean; restartRequired: boolean };
    };
    assert.equal(emptyOverrideBody.network.persistedLanEnabled, false);
    assert.equal(emptyOverrideBody.network.restartRequired, false);

    // 3. Explicit disable via POST /api/nodes/lan-config persists enabled=false -> restartRequired=true.
    const disableRes = await postJson<{ ok: boolean; enabled: boolean; restartRequired: boolean }>(
      `${baseUrl}/api/nodes/lan-config`,
      { enabled: false },
      authHeaders,
    );
    assert.equal(disableRes.status, 200);
    assert.equal(disableRes.body.enabled, false);
    assert.equal(disableRes.body.restartRequired, true);

    const disabledBody = (await (await fetch(`${baseUrl}/api/nodes`, { headers: authHeaders })).json()) as {
      network: { persistedLanEnabled: boolean; restartRequired: boolean };
    };
    assert.equal(disabledBody.network.persistedLanEnabled, false);
    assert.equal(disabledBody.network.restartRequired, true);

    // 4. Re-enabling via POST /api/nodes/lan-config clears restartRequired back to false.
    const reenableRes = await postJson<{ ok: boolean; enabled: boolean; restartRequired: boolean }>(
      `${baseUrl}/api/nodes/lan-config`,
      { enabled: true },
      authHeaders,
    );
    assert.equal(reenableRes.status, 200);
    assert.equal(reenableRes.body.enabled, true);
    assert.equal(reenableRes.body.restartRequired, false);

    const reenabledBody = (await (await fetch(`${baseUrl}/api/nodes`, { headers: authHeaders })).json()) as {
      network: { persistedLanEnabled: boolean; restartRequired: boolean };
    };
    assert.equal(reenabledBody.network.persistedLanEnabled, true);
    assert.equal(reenabledBody.network.restartRequired, false);
  });

  it('GET /api/nodes uses the fresher timestamp between DB lastHeartbeatAt and live WSS lastSeenAt without marking active nodes offline', async (t) => {
    const stack = await startGatewayStack({ kernelOptions: { nodeReapIntervalMs: 0 } });
    t.after(stack.cleanup);
    const now = Date.now();
    const tenMinAgo = now - 10 * 60_000;

    // Seed nodes with stale SQLite heartbeats (including a previously reaped 'offline' node).
    stack.kernel.nodeRegistry.registerNode(
      { nodeId: 'mac-stale-db', os: 'darwin', arch: 'arm64', runtimes: [], status: 'online' },
      tenMinAgo,
    );
    stack.kernel.nodeRegistry.registerNode(
      { nodeId: 'mac-reaped-reconnected', os: 'darwin', arch: 'arm64', runtimes: [], status: 'offline' },
      tenMinAgo,
    );
    stack.kernel.nodeRegistry.registerNode(
      { nodeId: 'mac-live-draining', os: 'darwin', arch: 'arm64', runtimes: [], status: 'offline' },
      tenMinAgo,
    );
    stack.kernel.nodeRegistry.registerNode(
      { nodeId: 'mac-both-stale', os: 'darwin', arch: 'arm64', runtimes: [], status: 'online' },
      tenMinAgo,
    );
    stack.kernel.nodeRegistry.registerNode(
      { nodeId: 'mac-revoked-live', os: 'darwin', arch: 'arm64', runtimes: [], status: 'online' },
      now,
    );
    const revokedKp = generateNodeEd25519Keypair();
    const pair = stack.kernel.nodeCredentials.createPairingToken({ deviceLabel: 'Revoked Mac' });
    const exchanged = stack.kernel.nodeCredentials.exchangePairingToken({
      code: pair.code,
      publicKeyPem: revokedKp.publicKeyPem,
      os: 'darwin',
      arch: 'arm64',
      nodeId: 'mac-revoked-live',
    });
    assert.equal(exchanged.ok, true);
    stack.kernel.nodeCredentials.revokeCredential('mac-revoked-live', 'test_revoke');

    const liveByNode: Record<string, Partial<RegisteredNodeState>> = {
      'mac-stale-db': { connected: true, lastSeenAt: now },
      'mac-reaped-reconnected': { connected: true, status: 'online', lastSeenAt: now },
      'mac-live-draining': { connected: true, status: 'draining', lastSeenAt: now },
      'mac-both-stale': { connected: true, status: 'online', lastSeenAt: tenMinAgo },
      'mac-revoked-live': { connected: true, status: 'online', lastSeenAt: now },
    };
    t.mock.method(stack.gateway.nodeBridge, 'getNode', (id: string) => liveByNode[id] ?? null);

    const res = await fetch(`${stack.baseUrl}/api/nodes`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      nodes: Array<{ nodeId: string; connected: boolean; status: string; lastHeartbeatAt: number | null }>;
      summary: { onlineNodes: number; drainingNodes: number };
    };
    const byId = Object.fromEntries(body.nodes.map((n) => [n.nodeId, n]));

    assert.equal(byId['mac-stale-db']?.connected, true);
    assert.equal(byId['mac-stale-db']?.status, 'online');
    assert.equal(byId['mac-stale-db']?.lastHeartbeatAt, now);

    assert.equal(byId['mac-reaped-reconnected']?.connected, true);
    assert.equal(byId['mac-reaped-reconnected']?.status, 'online');
    assert.equal(byId['mac-reaped-reconnected']?.lastHeartbeatAt, now);

    assert.equal(byId['mac-live-draining']?.connected, true);
    assert.equal(byId['mac-live-draining']?.status, 'draining');
    assert.equal(byId['mac-live-draining']?.lastHeartbeatAt, now);

    assert.equal(byId['mac-both-stale']?.connected, true);
    assert.equal(byId['mac-both-stale']?.status, 'offline');
    assert.equal(byId['mac-both-stale']?.lastHeartbeatAt, tenMinAgo);

    assert.equal(byId['mac-revoked-live']?.connected, true);
    assert.equal(byId['mac-revoked-live']?.status, 'offline');

    assert.equal(body.summary.onlineNodes, 2);
    assert.equal(body.summary.drainingNodes, 1);
  });

  it('exposes pairing redemption receipt (consumedAt / redeemedNodeId) on GET /api/nodes without leaking codes', async (t) => {
    const stack = await setupNodeStack();
    t.after(stack.cleanup);
    const sessionToken = await loginOwner(stack.baseUrl);
    const authHeaders = { Authorization: `Bearer ${sessionToken}` };

    const started = await startPairCode(stack.baseUrl, sessionToken, {
      deviceLabel: 'Studio-Mini',
      ttlMs: 120_000,
    });

    const beforeRes = await fetch(`${stack.baseUrl}/api/nodes`, { headers: authHeaders });
    assert.equal(beforeRes.status, 200);
    const beforeText = await beforeRes.text();
    assert.equal(beforeText.includes(started.code), false);
    const beforeBody = JSON.parse(beforeText) as {
      pairings: Array<{
        pairId: string;
        status: string;
        consumedAt: number | null;
        redeemedNodeId: string | null;
      }>;
    };
    const pending = beforeBody.pairings.find((p) => p.pairId === started.pairId);
    assert.ok(pending);
    assert.equal(pending.status, 'pending');
    assert.equal(pending.consumedAt, null);
    assert.equal(pending.redeemedNodeId, null);

    const kp = generateNodeEd25519Keypair();
    const exchanged = await postJson<{
      ok: boolean;
      nodeId: string;
      pairId?: string;
      consumedAt?: number;
      redeemedNodeId?: string;
    }>(`${stack.baseUrl}/api/nodes/pair/exchange`, {
      code: started.code,
      publicKeyPem: kp.publicKeyPem,
      os: 'darwin',
      arch: 'arm64',
    });
    assert.equal(exchanged.status, 200);
    assert.equal(exchanged.body.pairId, started.pairId);
    assert.equal(exchanged.body.redeemedNodeId, exchanged.body.nodeId);
    assert.equal(typeof exchanged.body.consumedAt, 'number');

    const afterRes = await fetch(`${stack.baseUrl}/api/nodes`, { headers: authHeaders });
    assert.equal(afterRes.status, 200);
    const afterText = await afterRes.text();
    assert.equal(afterText.includes(started.code), false);
    const afterBody = JSON.parse(afterText) as {
      pairings: Array<{
        pairId: string;
        status: string;
        consumedAt: number | null;
        redeemedNodeId: string | null;
      }>;
    };
    const redeemed = afterBody.pairings.find((p) => p.pairId === started.pairId);
    assert.ok(redeemed);
    assert.equal(redeemed.status, 'redeemed');
    assert.equal(redeemed.redeemedNodeId, exchanged.body.nodeId);
    assert.equal(redeemed.consumedAt, exchanged.body.consumedAt);
  });

  it('caps pairing receipt map at 64 entries across both pair/start and unmatched fallback pair/exchange redemptions', async (t) => {
    const stack = await setupNodeStack({
      requireAuth: false,
      env: { ...scrubLiveLeafEnv(process.env, [], ['FEISHU_']), LEAF_PAIR_EXCHANGE_RATE_MAX: '200' },
    });
    t.after(stack.cleanup);

    // Mint pairing codes directly in kernel (bypassing Gateway /pair/start) to exercise the unmatched fallback path
    for (let i = 0; i < 70; i += 1) {
      const pair = stack.kernel.nodeCredentials.createPairingToken({ deviceLabel: `Fallback-${i}`, ttlMs: 120_000 });
      const kp = generateNodeEd25519Keypair();
      const res = await postJson<{ ok: boolean }>(`${stack.baseUrl}/api/nodes/pair/exchange`, {
        code: pair.code,
        publicKeyPem: kp.publicKeyPem,
        os: 'darwin',
        arch: 'arm64',
        nodeId: `node-cap-${i}`,
      });
      assert.equal(res.status, 200);
    }

    const listRes = await fetch(`${stack.baseUrl}/api/nodes`);
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { pairings: Array<{ redeemedNodeId: string | null }> };
    assert.equal(listBody.pairings.length, 64, 'pairing receipt cache must strictly enforce the 64-entry cap on fallback inserts');
    assert.equal(listBody.pairings.some((p) => p.redeemedNodeId === 'node-cap-69'), true);
    assert.equal(listBody.pairings.some((p) => p.redeemedNodeId === 'node-cap-0'), false);
  });

  it('matches `--node` by exact nodeId first, falls back to unambiguous label, and rejects duplicate labels clearly', () => {
    const nodeA: RegisteredNodeState = { ...makeRemoteNode('host-alpha.local'), label: 'my-macbook' };
    const nodeB: RegisteredNodeState = { ...makeRemoteNode('host-beta.local'), label: 'linux-box' };
    const nodeDup: RegisteredNodeState = { ...makeRemoteNode('host-gamma.local'), label: 'my-macbook' };
    const nodeIdMatchesOtherLabel: RegisteredNodeState = { ...makeRemoteNode('my-macbook'), label: 'other-label' };
    const routing = resolveActorRoutingPlan(
      { actorId: 'w-pin', kind: 'worker', model: 'codex/gpt-5' },
      { policy: null, settings: null, env: {} },
    );
    const remaining = new Map<string, number>([
      ['host-alpha.local\0codex', 2],
      ['host-beta.local\0codex', 2],
      ['host-gamma.local\0codex', 2],
      ['my-macbook\0codex', 2],
    ]);

    // 1. Unambiguous label fallback selects host-alpha.local when --node my-macbook is requested.
    const byLabel = selectNodePlacement(
      { actorId: 'w-pin', kind: 'worker', model: 'codex/gpt-5', preferredNodeId: 'my-macbook' },
      routing,
      [nodeA, nodeB],
      remaining,
      new Map(),
      new Map(),
      10_000,
    );
    assert.equal(byLabel?.node.nodeId, 'host-alpha.local');

    // 2. Exact nodeId takes precedence over a different node's matching label.
    const byExactId = selectNodePlacement(
      { actorId: 'w-pin', kind: 'worker', model: 'codex/gpt-5', preferredNodeId: 'my-macbook' },
      routing,
      [nodeA, nodeIdMatchesOtherLabel],
      remaining,
      new Map(),
      new Map(),
      10_000,
    );
    assert.equal(byExactId?.node.nodeId, 'my-macbook');

    // 3. Duplicate labels reject clearly with ambiguous_node_label.
    let rejection: string | undefined;
    const ambiguous = selectNodePlacement(
      { actorId: 'w-pin', kind: 'worker', model: 'codex/gpt-5', preferredNodeId: 'my-macbook' },
      routing,
      [nodeA, nodeDup],
      remaining,
      new Map(),
      new Map(),
      10_000,
      (reason) => { rejection = reason; },
    );
    assert.equal(ambiguous, null);
    assert.match(rejection ?? '', /^ambiguous_node_label: my-macbook matches multiple nodes \(host-alpha\.local, host-gamma\.local\)$/);
  });
});
