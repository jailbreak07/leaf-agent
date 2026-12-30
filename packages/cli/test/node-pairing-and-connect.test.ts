import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startGateway } from '../../gateway/src/index.ts';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import {
  ControlPlaneWssServer,
  LeafNodeClient,
  LocalCasBlobStore,
  REMOTE_NODE_IDENTITY_FILENAME,
  REMOTE_NODE_IDENTITY_SCHEMA_VERSION,
  computeSha256,
  createCombinedNodeAuthenticator,
  decodeFrame,
  encodeFrame,
  generateNodeEd25519Keypair,
  loadRemoteNodeIdentity,
  mergeScanIntoConfig,
  normalizeControlPlaneEndpoints,
  normalizeRemoteCandidateNodeId,
  pairRemoteNode,
  resolveNodeCapabilitiesConfigPath,
  resolveRemoteNodeIdentityPath,
  runNodeCli,
  sanitizeUrlForError,
  saveNodeCapabilitiesConfig,
  scanLocalNodeCapabilities,
  upgradeHttpToWebSocket,
  type NodeCliConnectParams,
} from '../../node/src/index.ts';
import {
  findSecretViolation,
  redactSecrets,
  resolveDefaultLocalDataDir,
} from '../../platform/src/index.ts';
import { InProcessKernelBridge } from '../src/in-process-bridge.ts';
import type { LocalInlineReadyInfo } from '../src/local-inline.ts';
import { runLeafNodeCli } from '../src/node-cli.ts';
import { startNodeDaemon, type RunningNodeDaemon } from '../src/node-daemon.ts';
import { deriveCasHttpSync, resolveRemoteDaemonIdentity } from '../src/node-daemon-remote.ts';
import { startLeafStack } from '../src/supervisor.ts';
import { waitForCondition } from './helpers/async.ts';
import { installAuthenticatedCli } from './helpers/authenticated-cli.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { captureIo, captureStdio } from './helpers/stdio.ts';
import { makeWorkerScope } from './helpers/stubs.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const LEAF_BIN_ENTRY = path.resolve(TEST_DIR, '../bin/leaf.mjs');
const makeScope = (goal: string) => makeWorkerScope(goal, '2999844');

function parseJsonLines(raw: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        out.push(parsed as Record<string, unknown>);
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  return out;
}

async function runNodeAdminWithMockFetch(args: string[], fetchImpl: typeof fetch) {
  const io = captureIo();
  const code = await runLeafNodeCli(args, {
    env: { LEAF_GATEWAY_URL: 'wss://gateway.invalid/ws/node', LEAF_SESSION_TOKEN: 'test-session' },
    fetchImpl,
    stdout: io.stdoutFn,
    stderr: io.stderrFn,
  });
  return { code, stdout: io.stdout, stderr: io.stderr };
}

describe('Remote node admin, pairing, capability hot-sync, inline pairing, reconnect, and revocation contracts', () => {
  const tmp = createTempDirTracker('leaf-node-pair-connect-');
  after(() => tmp.cleanup());

  async function startRealControlPlane(prefix = 'leaf-node-cp-') {
    const dir = tmp.makeDir(prefix);
    const v4Dir = path.join(dir, 'v4');
    const dbPath = path.join(v4Dir, 'state.db');
    const tracesDir = path.join(v4Dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      env: {},
      authToken: null,
    });
    await kernel.start();

    const gateway = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      socketPath,
      tracesDir,
      settingsPath: path.join(v4Dir, 'settings.json'),
      consoleDistDir: null,
      authPassphrase: 'test-owner-passphrase',
      requireAuth: true,
      autoDiscoverPlugins: false,
      env: {},
    });

    const addr = gateway.address();
    const loginRes = await fetch(`${addr.url}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passphrase: 'test-owner-passphrase' }),
    });
    assert.equal(loginRes.status, 200);
    const { token: sessionToken } = (await loginRes.json()) as { token: string };

    const mintPairingCode = async (deviceLabel = 'Test-Remote-Node', ttlMs = 120_000): Promise<string> => {
      const res = await fetch(`${addr.url}/api/nodes/pair/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
        body: JSON.stringify({ deviceLabel, ttlMs }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, true);
      assert.ok(body.code.length >= 16);
      return body.code;
    };

    return {
      dir,
      dbPath,
      tracesDir,
      socketPath,
      db,
      kernel,
      gateway,
      baseUrl: addr.url,
      wsUrl: `ws://127.0.0.1:${addr.port}/ws/node`,
      sessionToken,
      mintPairingCode,
      async close() {
        await gateway.close().catch(() => {});
        await kernel.close().catch(() => {});
        try { db.close(); } catch { /* ignore */ }
      },
    };
  }

  // ── Node admin CLI list/revoke/auth guidance ──

  it('lists node status, version/build fingerprint, and credentials with one terminal-safe line per node', async () => {
    const result = await runNodeAdminWithMockFetch(['list'], async (url, init) => {
      assert.equal(url, 'https://gateway.invalid/api/nodes');
      assert.equal(init?.method, 'GET');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-session');
      return Response.json({
        ok: true,
        nodes: [
          { nodeId: 'n1', connected: true, status: 'online', credentialStatus: 'active', deviceLabel: 'Mac\nMini' },
          { nodeId: 'n2', connected: true, status: 'online', credentialStatus: 'active', os: 'darwin', arch: 'arm64', appVersion: '0.1.1', nodeSha: '20261220sha', deviceLabel: 'Office Mac' },
        ],
      });
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      result.stdout,
      /NODE ID +STATUS +CONNECTED +CREDENTIAL +PLATFORM +VERSION +LABEL\nn1 +online +yes +active +- +- +Mac Mini\nn2 +online +yes +active +darwin\/arm64 +0\.1\.1\+20261220sha +Office Mac\n/,
    );
  });

  it('reports an idempotent revoke and sends the reason', async () => {
    const result = await runNodeAdminWithMockFetch(['revoke', 'n1', '--reason', 'retired'], async (url, init) => {
      assert.equal(url, 'https://gateway.invalid/api/nodes/n1/revoke');
      assert.equal(init?.method, 'POST');
      assert.deepEqual(JSON.parse(String(init?.body)), { reason: 'retired' });
      return Response.json({ ok: true, nodeId: 'n1', alreadyRevoked: true, disconnected: false, cancelledTurns: 0 });
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /n1.*already revoked.*disconnected=false.*cancelled turns=0/);
  });

  it('rejects ambiguous arguments before contacting Gateway', async () => {
    let requests = 0;
    for (const args of [['revoke'], ['revoke', 'a', 'b'], ['list', '--reason', 'x'], ['list', '--token', 'x', '--token-file', 'y']]) {
      const result = await runNodeAdminWithMockFetch(args, async () => { requests++; return Response.json({}); });
      assert.equal(result.code, 2);
      assert.match(result.stderr, /Usage|does not accept|Cannot specify/);
    }
    assert.equal(requests, 0);
  });

  it('prints Gateway errors on stderr as JSON and redacts session credentials', async () => {
    const result = await runNodeAdminWithMockFetch(['revoke', 'n1', '--json'], async () =>
      Response.json({ error: 'denied test-session', code: 'FORBIDDEN' }, { status: 403 }));
    assert.equal(result.code, 2);
    assert.equal(result.stdout, '');
    assert.match(JSON.parse(result.stderr).error, /403 FORBIDDEN.*--token/);
    assert.doesNotMatch(result.stderr, /test-session/);
  });

  it('returns the same authentication guidance and status for pair-code and list', async () => {
    for (const action of ['pair-code', 'list']) {
      const result = await runNodeAdminWithMockFetch([action], async () => Response.json({ error: 'denied' }, { status: 401 }));
      assert.equal(result.code, 1, result.stderr);
      assert.match(result.stderr, /401.*LEAF_AUTH_PASSPHRASE/);
    }
  });

  for (const source of ['--code', 'LEAF_NODE_PAIRING_CODE']) {
    it(`node pair trims pasted ${source} and rejects internal whitespace before exchange`, async () => {
      const dir = tmp.makeDir('leaf-i4476-');
      const sent: string[] = [];
      const pair = async (value: string) => {
        const io = captureIo();
        const args = ['pair', '--url', 'https://host.example', '--data-dir', dir];
        if (source === '--code') args.push('--code', value);
        const exit = await runLeafNodeCli(args, {
          env: { HOME: dir, ...(source === '--code' ? {} : { LEAF_NODE_PAIRING_CODE: value }) },
          stdout: io.stdoutFn,
          stderr: io.stderrFn,
          fetchImpl: async (_, init) => {
            sent.push(JSON.parse(String(init?.body)).code);
            return new Response('{}', { status: 403 });
          },
        });
        return { exit, stderr: io.stderr };
      };

      const invalid = await pair(' lp_test code\n');
      assert.equal(invalid.exit, 2);
      assert.match(invalid.stderr, /whitespace/);
      assert.deepEqual(sent, []);

      const trimmed = await pair(' \tlp_test_code\r\n');
      assert.deepEqual(sent, ['lp_test_code'], trimmed.stderr);
      assert.equal(trimmed.exit, 1);
    });
  }

  // ── Remote Pairing CLI, Zero-Flag remote-cas Connect, and Capability Manifest Hot-Sync ──

  it('normalizeControlPlaneEndpoints preserves reverse-proxy subpaths and rejects creds/queries/fragments/bad schemes with redaction', () => {
    assert.deepEqual(normalizeControlPlaneEndpoints('https://example.com/leaf/'), {
      baseUrl: 'https://example.com/leaf',
      wsUrl: 'wss://example.com/leaf/ws/node',
    });
    assert.deepEqual(normalizeControlPlaneEndpoints('wss://example.com/leaf/ws/node'), {
      baseUrl: 'https://example.com/leaf',
      wsUrl: 'wss://example.com/leaf/ws/node',
    });
    assert.deepEqual(normalizeControlPlaneEndpoints('http://127.0.0.1:3140'), {
      baseUrl: 'http://127.0.0.1:3140',
      wsUrl: 'ws://127.0.0.1:3140/ws/node',
    });
    assert.deepEqual(normalizeControlPlaneEndpoints('ws://127.0.0.1:3140/ws/node/'), {
      baseUrl: 'http://127.0.0.1:3140',
      wsUrl: 'ws://127.0.0.1:3140/ws/node',
    });

    assert.throws(
      () => normalizeControlPlaneEndpoints('https://alice:SuperSecretPass99@example.com/leaf'),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /Embedded credentials/i);
        assert.equal(msg.includes('SuperSecretPass99'), false);
        assert.equal(msg.includes('alice'), false);
        return true;
      },
    );

    assert.throws(
      () => normalizeControlPlaneEndpoints('https://example.com/leaf?token=QuerySecretXYZ#SecretFrag99'),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /Query strings and fragments/i);
        assert.equal(msg.includes('QuerySecretXYZ'), false);
        assert.equal(msg.includes('SecretFrag99'), false);
        return true;
      },
    );

    assert.throws(() => normalizeControlPlaneEndpoints('ftp://example.com/leaf'), /Unsupported control plane URL protocol/i);
    assert.equal(normalizeRemoteCandidateNodeId("Alice's MacBook Pro (M4)"), 'Alices-MacBook-Pro-M4');
    assert.match(normalizeRemoteCandidateNodeId('🍎   ---'), /^node-[0-9a-f]{6}$/);
  });

  it('leaf node pair persists 0600 identity, handles 409 conflict auto-retry vs explicit failure without burning code, redacts codes, and rejects symlinks/insecure perms', async () => {
    const stack = await startRealControlPlane('leaf-i3533-s3-cp-');
    const clientDir1 = tmp.makeDir('leaf-i3533-pair-1-');
    const clientDir2 = tmp.makeDir('leaf-i3533-pair-2-');
    const clientDir3 = tmp.makeDir('leaf-i3533-pair-3-');
    try {
      const code1 = await stack.mintPairingCode('MacBook-Studio');
      const pair1Res = await captureStdio(() =>
        runNodeCli(
          [
            'pair', '--url', ` ${stack.baseUrl}\n`, '--code', `\t${code1} \r\n`,
            '--node-id', 'studio-host', '--label', 'MacBook\u0007Studio', '--data-dir', clientDir1, '--json',
          ],
          { env: {} },
        ),
      );
      assert.equal(pair1Res.code, 0, pair1Res.stderr);
      assert.equal(pair1Res.stdout.includes(code1), false);
      assert.equal(pair1Res.stdout.includes('PRIVATE KEY'), false);

      const out1 = JSON.parse(pair1Res.stdout) as {
        ok: boolean; nodeId: string; credentialId: string; wsUrl: string; baseUrl: string; identityPath: string; deviceLabel?: string;
      };
      assert.equal(out1.ok, true);
      assert.equal(out1.nodeId, 'studio-host');
      assert.equal(out1.wsUrl, stack.wsUrl);
      assert.equal(out1.baseUrl, stack.baseUrl);
      assert.equal(out1.deviceLabel, 'MacBookStudio');

      const idPath1 = path.join(clientDir1, REMOTE_NODE_IDENTITY_FILENAME);
      assert.equal(fs.realpathSync(out1.identityPath), fs.realpathSync(idPath1));
      if (process.platform !== 'win32') assert.equal(fs.lstatSync(idPath1).mode & 0o777, 0o600);
      assert.equal(fs.readFileSync(idPath1, 'utf8').includes(code1), false);

      const loaded1 = loadRemoteNodeIdentity({ dataDir: clientDir1, env: {} });
      assert.ok(loaded1);
      assert.equal(loaded1.schemaVersion, 1);
      assert.equal(loaded1.nodeId, 'studio-host');
      assert.equal(loaded1.credentialId, out1.credentialId);
      assert.equal(loaded1.keyAlg, 'ed25519');
      assert.equal(loaded1.wsUrl, stack.wsUrl);

      const code2 = await stack.mintPairingCode('Second-Mac');
      const explicitConflictRes = await captureStdio(() =>
        runNodeCli(['pair', '--url', stack.baseUrl, '--code', code2, '--node-id', 'studio-host', '--data-dir', clientDir2], { env: {} }),
      );
      assert.notEqual(explicitConflictRes.code, 0);
      assert.match(explicitConflictRes.stderr, /409|conflict/i);
      assert.equal(explicitConflictRes.stderr.includes(code2), false);

      const autoRetry = await pairRemoteNode({
        url: stack.baseUrl, code: ` ${code2}\n`, nodeId: 'studio-host', explicitNodeId: false, dataDir: clientDir2, env: {},
      });
      assert.match(autoRetry.identity.nodeId, /^studio-host-[0-9a-f]{6}$/);
      assert.equal(autoRetry.identity.wsUrl, stack.wsUrl);

      const code3 = await stack.mintPairingCode('CodeFile-Node');
      const codeFile = path.join(clientDir3, 'pair.code');
      fs.writeFileSync(codeFile, `${code3}\n`, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') fs.chmodSync(codeFile, 0o600);
      const codeFileRes = await captureStdio(() =>
        runNodeCli(['pair', '--url', stack.baseUrl, '--code-file', codeFile, '--node-id', 'codefile-node', '--data-dir', clientDir3], { env: {} }),
      );
      assert.equal(codeFileRes.code, 0, codeFileRes.stderr);
      assert.equal(codeFileRes.stdout.includes(code3), false);

      const fakeSecretCode = 'lp_ULTRA_SECRET_INVALID_CODE_987654321';
      const invalidRes = await captureStdio(() =>
        runNodeCli(['pair', '--url', stack.baseUrl, '--code', fakeSecretCode, '--data-dir', clientDir3], { env: {} }),
      );
      assert.notEqual(invalidRes.code, 0);
      assert.equal(invalidRes.stderr.includes(fakeSecretCode), false);
      assert.equal(invalidRes.stdout.includes(fakeSecretCode), false);

      if (process.platform !== 'win32') {
        const permDir = tmp.makeDir('leaf-i3533-perm-');
        const permPath = path.join(permDir, REMOTE_NODE_IDENTITY_FILENAME);
        fs.copyFileSync(idPath1, permPath);
        fs.chmodSync(permPath, 0o644);
        assert.throws(() => loadRemoteNodeIdentity({ dataDir: permDir, env: {} }), /permissions forbidden/i);

        fs.chmodSync(permPath, 0o600);
        const hardAlias = path.join(permDir, 'hardlink-alias.json');
        fs.linkSync(permPath, hardAlias);
        assert.throws(() => loadRemoteNodeIdentity({ identityPath: hardAlias, env: {} }), /hardlink/i);
      }

      const symDir = tmp.makeDir('leaf-i3533-sym-');
      const symPath = path.join(symDir, REMOTE_NODE_IDENTITY_FILENAME);
      fs.symlinkSync(idPath1, symPath);
      assert.throws(() => loadRemoteNodeIdentity({ dataDir: symDir, env: {} }), /symlinks are forbidden/i);
      await assert.rejects(
        () => pairRemoteNode({ url: stack.baseUrl, code: 'lp_unused_symlink_test', dataDir: symDir, env: {} }),
        /symlinks are forbidden/i,
      );

      assert.throws(() => loadRemoteNodeIdentity({ dataDir: '/var/lib/leaf/test-guard-check', env: process.env }), /TEST_PROD_GUARD_BLOCKED/);
    } finally {
      await stack.close();
    }
  });

  it('zero-flag leaf node connect --mode remote-cas authenticates via LeafSig, syncs CAS blobs, and hot-syncs capability manifest into Kernel DB in <2s', async () => {
    const stack = await startRealControlPlane('leaf-i3533-zeroflag-cp-');
    const desktopDir = tmp.makeDir('leaf-i3533-desktop-zeroflag-');
    const fakeHome = tmp.makeDir('leaf-i3533-home-');
    try {
      const code = await stack.mintPairingCode('Desktop-ZeroFlag');
      const pairRes = await captureStdio(() =>
        runNodeCli(['pair', '--url', stack.baseUrl, '--code', code, '--node-id', 'desktop-zeroflag-01', '--data-dir', desktopDir], { env: {} }),
      );
      assert.equal(pairRes.code, 0, pairRes.stderr);

      const mismatchRes = await captureStdio(() =>
        runNodeCli(['connect', '--mode', 'remote-cas', '--data-dir', desktopDir, '--node-id', 'wrong-node-id'], { env: {} }),
      );
      assert.equal(mismatchRes.code, 2);
      assert.match(mismatchRes.stderr, /Node ID mismatch/i);

      const capConfigPath = path.join(fakeHome, '.leaf', 'node-capabilities.json');
      const scanSummary = await scanLocalNodeCapabilities({ homeDir: fakeHome, env: { HOME: fakeHome, PATH: '' }, skipLocalModels: true });
      const initialCfg = mergeScanIntoConfig(null, scanSummary, { tiers: { tier1Safe: true, tier2LocalCredentials: false } }).config;
      saveNodeCapabilitiesConfig(initialCfg, { configPath: capConfigPath });
      const initialRev = initialCfg.manifestRev;

      const serverCas = new LocalCasBlobStore({ rootDir: stack.tracesDir, defaultCodec: 'raw' });
      const inputBytes = Buffer.from(JSON.stringify({ prompt: 'slice-s3-cas-roundtrip' }), 'utf8');
      const inputSha = serverCas.putSync(inputBytes, { codec: 'raw' }).sha256;
      const outputBytes = Buffer.from('slice-s3-cas-output-artifact', 'utf8');
      const outputSha = computeSha256(outputBytes);

      const daemonRef: { value: RunningNodeDaemon | null } = { value: null };
      const connectEnv: NodeJS.ProcessEnv = { HOME: fakeHome };
      const cliCode = await runNodeCli(['connect', '--mode', 'remote-cas', '--data-dir', desktopDir, '--agent', 'agy-cli:2'], {
        env: connectEnv,
        connectRuntime: async (params) => {
          assert.equal(params.nodeId, 'desktop-zeroflag-01');
          assert.equal(params.url, stack.wsUrl);
          assert.ok(params.privateKeyPem?.includes('BEGIN PRIVATE KEY'));
          daemonRef.value = await startNodeDaemon({
            nodeId: params.nodeId,
            url: params.url,
            privateKeyPem: params.privateKeyPem,
            mode: params.mode,
            placement: params.placement,
            runtimes: params.runtimes,
            explicitAgents: params.explicitAgents,
            dataDir: params.dataDir,
            capabilitiesConfigPath: capConfigPath,
            emitLogs: false,
            env: connectEnv,
            executeRemoteTurn: async (_turn, prepared, _signal, blobStore) => {
              const hydrated = prepared.hydratedBlobPaths?.get(inputSha);
              assert.ok(hydrated && fs.existsSync(hydrated));
              assert.deepEqual(fs.readFileSync(hydrated), inputBytes);
              return { outcome: 'ok', outputSha256: blobStore.putSync(outputBytes).sha256 };
            },
          });
          return 0;
        },
      });
      assert.equal(cliCode, 0);
      assert.ok(daemonRef.value);

      try {
        await waitForCondition(() => {
          const row = stack.db.raw
            .prepare(`SELECT status, placement, transport_mode, manifest_rev, capability_manifest_json FROM nodes WHERE node_id = ?`)
            .get('desktop-zeroflag-01') as { status: string; manifest_rev: number; capability_manifest_json: string | null } | undefined;
          return Boolean(row && row.status === 'online' && row.manifest_rev === initialRev && row.capability_manifest_json);
        }, 3_000);

        const initialRow = stack.db.raw
          .prepare(`SELECT status, placement, transport_mode, manifest_rev, capability_manifest_json FROM nodes WHERE node_id = ?`)
          .get('desktop-zeroflag-01') as { placement: string; transport_mode: string; manifest_rev: number; capability_manifest_json: string };
        assert.equal(initialRow.placement, 'desktop');
        assert.equal(initialRow.transport_mode, 'remote-cas');
        assert.equal(initialRow.manifest_rev, initialRev);
        assert.equal((JSON.parse(initialRow.capability_manifest_json) as { tiers: { tier2LocalCredentials: boolean } }).tiers.tier2LocalCredentials, false);

        const dispatched = stack.gateway.nodeBridge.dispatchTurn('desktop-zeroflag-01', {
          turnId: 'turn-s3-cas-1',
          agentType: 'agy-cli',
          actionScope: makeScope('verify zero-flag remote-cas blob sync'),
          blobRefs: [inputSha],
        });
        assert.equal(dispatched.ok, true);
        await waitForCondition(() => stack.gateway.nodeBridge.getTurnLease('turn-s3-cas-1')?.state === 'completed', 5_000);
        assert.equal(stack.gateway.nodeBridge.getTurnLease('turn-s3-cas-1')?.outcome, 'ok');
        const uploaded = serverCas.getSync(outputSha);
        assert.ok(uploaded);
        assert.deepEqual(uploaded.data, outputBytes);

        const updatedCfg = mergeScanIntoConfig(initialCfg, scanSummary, { tiers: { tier2LocalCredentials: true } }).config;
        const t0 = Date.now();
        saveNodeCapabilitiesConfig(updatedCfg, { configPath: capConfigPath });

        await waitForCondition(() => {
          const row = stack.db.raw
            .prepare(`SELECT manifest_rev, capability_manifest_json FROM nodes WHERE node_id = ?`)
            .get('desktop-zeroflag-01') as { manifest_rev: number; capability_manifest_json: string | null } | undefined;
          return Boolean(row && row.manifest_rev === updatedCfg.manifestRev && row.capability_manifest_json);
        }, 2_000, 15);
        assert.ok(Date.now() - t0 < 2_000);

        const updatedRow = stack.db.raw
          .prepare(`SELECT manifest_rev, capability_manifest_json FROM nodes WHERE node_id = ?`)
          .get('desktop-zeroflag-01') as { manifest_rev: number; capability_manifest_json: string };
        assert.equal(updatedRow.manifest_rev, updatedCfg.manifestRev);
        const updatedManifest = JSON.parse(updatedRow.capability_manifest_json) as { manifestRev: number; tiers: { tier2LocalCredentials: boolean } };
        assert.equal(updatedManifest.manifestRev, updatedCfg.manifestRev);
        assert.equal(updatedManifest.tiers.tier2LocalCredentials, true);
      } finally {
        await daemonRef.value.stop('test_done');
      }
    } finally {
      await stack.close();
    }
  });

  // ── Remote Pairing & Adversarial Hardening ──

  it('redacts malformed/special-char credentialed URLs, pre-slice secrets across byte 200, HTTP-date Retry-After, and extra positional CLI args', async () => {
    const vectors = [
      'alice:SuperSecretPass99@example.com/leaf',
      '//alice:SuperSecretPass99@example.com/leaf',
      '://alice:SuperSecretPass99@example.com/leaf',
      'https://alice:Super@SecretPass99@bad host/leaf',
      'https://alice:Super/SecretPass99@bad host/leaf',
      'https://alice:SuperSecret#1@example.com/leaf',
      'https://alice:SuperSecret?1@example.com/leaf',
      'https://alice:1234#1@example.com/leaf',
      'https://alice:1234?1@example.com/leaf',
    ];
    for (const v of vectors) {
      const sanitized = sanitizeUrlForError(v);
      assert.equal(sanitized.includes('alice'), false);
      assert.equal(sanitized.includes('SuperSecret'), false);
      assert.equal(sanitized.includes('SecretPass99'), false);
      assert.match(sanitized, /credentials-redacted/);
      assert.throws(() => normalizeControlPlaneEndpoints(v), (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.equal(msg.includes('alice'), false);
        assert.equal(msg.includes('SuperSecret'), false);
        return true;
      });
    }

    const r3AmbiguousAtVectors = [
      'https://alice:p@ss#1@example.com/leaf',
      'https://alice:p@ss?1@example.com/leaf',
      'https://alice:p@ss/secret@example.com/leaf',
      'https://alice:12345/secret#1@example.com/leaf',
      'https://alice:12345/pass?k=v@example.com/leaf',
      'https://alice:12345/secret@example.com/leaf',
      'https://alice:443#1@example.com/leaf',
      'http://alice:80#secret@example.com/leaf',
    ];
    const forbiddenLeaks = ['alice', 'p@ss', 'ss', 'secret', '12345', 'pass'];
    for (const v of r3AmbiguousAtVectors) {
      const sanitized = sanitizeUrlForError(v);
      assert.match(sanitized, /credentials-redacted/);
      for (const leak of forbiddenLeaks) assert.equal(sanitized.includes(leak), false);
      if (v !== 'https://alice:12345/secret@example.com/leaf') {
        assert.throws(() => normalizeControlPlaneEndpoints(v), (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          for (const leak of forbiddenLeaks) assert.equal(msg.includes(leak), false);
          return true;
        });
      } else {
        assert.throws(() => normalizeControlPlaneEndpoints(`ftp://${v.slice('https://'.length)}`), (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /ftp:\/\/\[REDACTED\]@example\.com\/leaf \[credentials-redacted\]/);
          for (const leak of ['alice', '12345', 'secret']) assert.equal(msg.includes(leak), false);
          return true;
        });
      }
    }

    const r4AtInQueryOrHashVectors = [
      'https://alice:secret@example.com/leaf?email=bob@other.com&session=LEAKED_SESS_999',
      'https://example.com/leaf#section@SECRET_FRAGMENT_456',
      'https://example.com/users/@alice?email=bob@example.com&session=LEAKED_SESS_999',
      'example.com/leaf?email=bob@other.com&session=LEAKED_SESS_999',
    ];
    const r4ForbiddenLeaks = ['alice', 'secret', 'bob', 'other.com', 'LEAKED_SESS_999', 'SECRET_FRAGMENT_456', 'session='];
    for (const v of r4AtInQueryOrHashVectors) {
      const sanitized = sanitizeUrlForError(v);
      assert.match(sanitized, /query-redacted/);
      for (const leak of r4ForbiddenLeaks) assert.equal(sanitized.includes(leak), false);
      assert.throws(() => normalizeControlPlaneEndpoints(v), (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        for (const leak of r4ForbiddenLeaks) assert.equal(msg.includes(leak), false);
        return true;
      });
    }

    const withQuery = sanitizeUrlForError('alice:SuperSecretPass99@example.com/leaf?tok=QueryTok99#Hash99');
    assert.equal(withQuery.includes('SuperSecretPass99'), false);
    assert.equal(withQuery.includes('QueryTok99'), false);
    assert.equal(withQuery.includes('Hash99'), false);
    assert.match(withQuery, /credentials-redacted/);
    assert.match(withQuery, /query-redacted/);

    const sampleLpCode = 'lp_SecretPairingCode_ABCDEFGHIJ123456';
    assert.match(findSecretViolation(sampleLpCode) ?? '', /leaf_pairing_code/);
    assert.equal(redactSecrets(`code=${sampleLpCode}`), 'code=[REDACTED]');

    const dir = tmp.makeDir('leaf-i3533-r2b3-');
    const leakedCode = 'lp_LeakedServerCode_0123456789ABCDEF';
    const leakedKey = 'sk-ant-' + 'api03-LeakedHeaderSecret1234567890';
    const straddleCode = 'lp_StraddleCodeAt200_ABCDEFGHIJ123456';
    const straddleBody = `${'A'.repeat(184)} ${straddleCode} TAIL`;

    await assert.rejects(
      () => pairRemoteNode({
        url: 'https://example.invalid',
        code: 'lp_ClientPairingCode_1111222233334444',
        dataDir: dir,
        env: {},
        fetchImpl: async () => new Response(straddleBody, { status: 502, headers: { 'Content-Type': 'text/plain' } }),
      }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.equal(msg.includes('lp_StraddleCode'), false);
        assert.match(msg, /\[REDACTED\]/);
        return true;
      },
    );

    await assert.rejects(
      () => pairRemoteNode({
        url: 'https://example.invalid',
        code: 'lp_ClientPairingCode_1111222233334444',
        dataDir: dir,
        env: {},
        fetchImpl: async () =>
          new Response(JSON.stringify({ code: `BAD:${leakedCode}:${'X'.repeat(80)}`, error: 'denied' }), {
            status: 401, headers: { 'Content-Type': 'application/json' },
          }),
      }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.equal(msg.includes(leakedCode), false);
        assert.match(msg, /\[REDACTED\]/);
        return true;
      },
    );

    await assert.rejects(
      () => pairRemoteNode({
        url: 'https://example.invalid',
        code: 'lp_ClientPairingCode_1111222233334444',
        dataDir: dir,
        env: {},
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: 'slow down' }), {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'retry-after': `${leakedKey}_${leakedCode}` },
          }),
      }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.equal(msg.includes(leakedKey), false);
        assert.equal(msg.includes(leakedCode), false);
        return true;
      },
    );
    await assert.rejects(
      () => pairRemoteNode({
        url: 'https://example.invalid',
        code: 'lp_ClientPairingCode_1111222233334444',
        dataDir: dir,
        env: {},
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: 'slow' }), {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' },
          }),
      }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /\(retry after Wed, 21 Oct 2026 07:28:00 GMT\)$/);
        assert.equal(msg.includes('GMTs'), false);
        return true;
      },
    );
    await assert.rejects(
      () => pairRemoteNode({
        url: 'https://example.invalid',
        code: 'lp_ClientPairingCode_1111222233334444',
        dataDir: dir,
        env: {},
        fetchImpl: async () =>
          new Response(JSON.stringify({ error: 'slow' }), {
            status: 429,
            headers: { 'Content-Type': 'application/json', 'retry-after': '45' },
          }),
      }),
      /\(retry after 45s\)$/,
    );

    const extraPosRes = await captureStdio(() =>
      runNodeCli(['pair', 'lp_AccidentalPositionalCode_123456789012'], { env: {} }),
    );
    assert.equal(extraPosRes.code, 2);
    assert.equal(extraPosRes.stderr.includes('lp_AccidentalPositionalCode_123456789012'), false);
    assert.match(extraPosRes.stderr, /unexpected extra positional argument for "pair"/);

    assert.equal(
      resolveRemoteNodeIdentityPath({ homeDir: 'C:\\Users\\Alice', platform: 'win32', env: {} }),
      'C:\\Users\\Alice\\AppData\\Local\\leaf\\remote-node-identity.json',
    );
    assert.equal(
      resolveRemoteNodeIdentityPath({ identityPath: 'D:\\Leaf\\custom-id.json', platform: 'win32', env: {} }),
      'D:\\Leaf\\custom-id.json',
    );
    assert.equal(
      resolveRemoteNodeIdentityPath({ homeDir: '/tmp/leaf-home-x', platform: 'linux', env: {} }),
      '/tmp/leaf-home-x/.leaf/remote-node-identity.json',
    );
    assert.equal(
      resolveNodeCapabilitiesConfigPath({ platform: 'win32', env: { leaf_node_capabilities_path: 'D:\\Leaf\\caps.json' } }),
      'D:\\Leaf\\caps.json',
    );
  });

  it('end-to-end --identity-file & LEAF_NODE_IDENTITY_FILE connect via startNodeDaemon, rejects conflicting keys/flags, and scopes ambient dataDir', async () => {
    const stack = await startRealControlPlane('leaf-i3533-r2b1-cp-');
    const dir = tmp.makeDir('leaf-i3533-r2b1-');
    const customIdentityPath = path.join(dir, 'custom-dir', 'my-remote-id.json');
    try {
      const code = await stack.mintPairingCode('R2B1-Check-Node');
      const paired = await pairRemoteNode({
        url: stack.baseUrl, code, nodeId: 'r2b1-custom-id-node', explicitNodeId: true, identityPath: customIdentityPath, env: {},
      });

      for (const [label, args, cliEnv] of [
        ['cli-flag', ['connect', '--mode', 'remote-cas', '--identity-file', customIdentityPath], { HOME: dir }] as const,
        ['env-var', ['connect', '--mode', 'remote-cas'], { HOME: dir, LEAF_NODE_IDENTITY_FILE: customIdentityPath }] as const,
      ]) {
        const res = await captureStdio(() =>
          runNodeCli([...args], {
            env: cliEnv,
            connectRuntime: async (params) => {
              assert.equal(params.identityPath, customIdentityPath, `${label}: identityPath forwarded`);
              assert.ok(params.privateKeyPem, `${label}: privateKeyPem forwarded`);
              const daemon = await startNodeDaemon({
                nodeId: params.nodeId,
                ...(params.explicitNodeId ? { explicitNodeId: true } : {}),
                url: params.url,
                token: params.token,
                ...(params.privateKeyPem ? { privateKeyPem: params.privateKeyPem } : {}),
                ...(params.identityPath ? { identityPath: params.identityPath } : {}),
                mode: params.mode,
                placement: params.placement,
                dataDir: dir,
                emitLogs: false,
                env: cliEnv,
              });
              await waitForCondition(() => Boolean(stack.gateway.nodeBridge.getNode('r2b1-custom-id-node')?.connected), 4_000, 15);
              await daemon.stop(`${label}_done`);
              return 0;
            },
          }),
        );
        assert.equal(res.code, 0, `${label} failed: ${res.stderr}`);
      }

      const unrelatedKey = generateNodeEd25519Keypair().privateKeyPem;
      assert.throws(() => resolveRemoteDaemonIdentity({ mode: 'remote-cas', identityPath: customIdentityPath, privateKeyPem: unrelatedKey, env: {} }), /Cannot specify identityPath together with a conflicting privateKeyPem/);
      assert.throws(() => resolveRemoteDaemonIdentity({ mode: 'remote-cas', identityPath: customIdentityPath, token: 'tok', env: {} }), /Cannot specify identityPath together with token/);
      assert.throws(() => resolveRemoteDaemonIdentity({ mode: 'local', url: stack.wsUrl, nodeId: 'n1', identityPath: customIdentityPath, env: {} }), /identityPath is only supported with mode "remote-cas"/);
      assert.throws(() => resolveRemoteDaemonIdentity({ mode: 'remote-cas', identityPath: customIdentityPath, privateKeyPem: paired.identity.privateKeyPem, nodeId: 'wrong-node', explicitNodeId: false, env: {} }), /Node ID mismatch/i);
      assert.throws(() => resolveRemoteDaemonIdentity({ mode: 'remote-cas', identityPath: customIdentityPath, privateKeyPem: paired.identity.privateKeyPem, url: 'https://evil.example.invalid', env: {} }), /does not match requested url/i);

      const ambientDir = tmp.makeDir('leaf-i3533-r2nb1-ambient-');
      const codeAmb = await stack.mintPairingCode('Ambient-Env-Node');
      await pairRemoteNode({ url: stack.baseUrl, code: codeAmb, nodeId: 'r2nb1-ambient-node', explicitNodeId: true, dataDir: ambientDir, env: process.env });
      const scan = await scanLocalNodeCapabilities({ homeDir: ambientDir, env: { HOME: ambientDir, PATH: '' }, skipLocalModels: true });
      const ambCfg = mergeScanIntoConfig(null, scan, { tiers: { tier1Safe: true, tier2LocalCredentials: true } }).config;
      saveNodeCapabilitiesConfig(ambCfg, { configPath: path.join(ambientDir, 'node-capabilities.json') });

      const ambDaemon = await startNodeDaemon({ mode: 'remote-cas', dataDir: ambientDir, env: process.env, emitLogs: false });
      try {
        await waitForCondition(() => {
          const row = stack.db.raw
            .prepare(`SELECT manifest_rev, capability_manifest_json FROM nodes WHERE node_id = ?`)
            .get('r2nb1-ambient-node') as { manifest_rev: number; capability_manifest_json: string | null } | undefined;
          if (!row?.capability_manifest_json) return false;
          const m = JSON.parse(row.capability_manifest_json) as { tiers?: { tier2LocalCredentials?: boolean } };
          return row.manifest_rev === ambCfg.manifestRev && m.tiers?.tier2LocalCredentials === true;
        }, 3_000, 15);
      } finally {
        await ambDaemon.stop('r2nb1_done');
      }

      const code2 = await stack.mintPairingCode('B4-Check-Node');
      await pairRemoteNode({ url: stack.baseUrl, code: code2, nodeId: 'b4-check-node', explicitNodeId: true, dataDir: dir, env: {} });
      const capturedParams: { value: NodeCliConnectParams | null } = { value: null };
      const httpEnvRes = await captureStdio(() =>
        runNodeCli(['connect', '--mode', 'remote-cas'], {
          env: { LEAF_CONTROL_PLANE_URL: stack.baseUrl, LEAF_DATA_DIR: dir },
          connectRuntime: async (params) => { capturedParams.value = params; return 0; },
        }),
      );
      assert.equal(httpEnvRes.code, 0, httpEnvRes.stderr);
      assert.equal(capturedParams.value?.url, stack.wsUrl);
      assert.equal(capturedParams.value?.explicitUrl, true);
      assert.equal(capturedParams.value?.dataDir, dir);

      for (const badWsUrl of ['ws://alice:SecretCred99@127.0.0.1:3140/ws/node', 'ws://127.0.0.1:3140/ws/node?token=SecretQuery88', 'ws://127.0.0.1:3140/ws/node#SecretFrag77', 'ws:///ws/node']) {
        const res = await captureStdio(() => runNodeCli(['connect', '--mode', 'local', '--url', badWsUrl], { env: {} }));
        assert.equal(res.code, 2);
        assert.equal(res.stderr.includes('SecretCred99'), false);
        assert.equal(res.stderr.includes('SecretQuery88'), false);
        assert.equal(res.stderr.includes('SecretFrag77'), false);
      }

      const idEnvTokRes = await captureStdio(() =>
        runNodeCli(['connect', '--mode', 'remote-cas', '--identity-file', customIdentityPath], { env: { LEAF_NODE_TOKEN: 'conflicting-env-token' } }),
      );
      assert.equal(idEnvTokRes.code, 2);
      assert.match(idEnvTokRes.stderr, /Cannot specify --identity-file together with/);

      if (process.platform !== 'win32') {
        const groupCodeFile = path.join(dir, 'group.code');
        fs.writeFileSync(groupCodeFile, 'lp_GroupReadableCode_123456789012\n', 'utf8');
        fs.chmodSync(groupCodeFile, 0o640);
        const grpCodeRes = await captureStdio(() =>
          runNodeCli(['pair', '--url', stack.baseUrl, '--code-file', groupCodeFile, '--data-dir', dir], { env: {} }),
        );
        assert.equal(grpCodeRes.code, 2);
        assert.match(grpCodeRes.stderr, /group\/world permissions forbidden/i);

        const grpTokFile = path.join(dir, 'group.token');
        fs.writeFileSync(grpTokFile, 'svc-group-tok\n', 'utf8');
        fs.chmodSync(grpTokFile, 0o640);
        let readGroupTok = '';
        const grpTokRes = await captureStdio(() =>
          runNodeCli(['connect', '--url', stack.wsUrl, '--token-file', grpTokFile], {
            env: {},
            connectRuntime: async (p) => { readGroupTok = p.token ?? ''; return 0; },
          }),
        );
        assert.equal(grpTokRes.code, 0, grpTokRes.stderr);
        assert.equal(readGroupTok, 'svc-group-tok');
      }

      const casSync = deriveCasHttpSync('wss://host.example/leaf/ws/node//', 'n1', undefined, 'tok');
      assert.equal((casSync as unknown as { baseUrl?: string })?.baseUrl, 'https://host.example/leaf');

      const symCapHome = tmp.makeDir('leaf-i3533-symcap-');
      const realTarget = path.join(symCapHome, 'target-cap.json');
      fs.writeFileSync(realTarget, '{}', 'utf8');
      fs.symlinkSync(realTarget, path.join(dir, 'node-capabilities.json'));
      const events: Array<Record<string, unknown>> = [];
      const daemon = await startNodeDaemon({
        mode: 'remote-cas', dataDir: dir, env: { HOME: symCapHome }, emitLogs: false, onEvent: (ev) => events.push(ev),
      });
      await daemon.stop('symcap_done');
      const warning = events.find((e) => e.event === 'node.capabilities.load_warning');
      assert.ok(warning);
      assert.match(String(warning.error), /symlink/i);
    } finally {
      await stack.close();
    }
  });

  it('honors env.HOME on POSIX, enforces prod guard, flushes handshake-window updates, and resets lastSentManifestRev on disconnect', async () => {
    const fakeHome = tmp.makeDir('leaf-i3533-b5-home-');
    assert.equal(resolveDefaultLocalDataDir({ platform: 'linux', env: { HOME: fakeHome } }), path.posix.join(fakeHome, '.leaf'));
    assert.equal(resolveDefaultLocalDataDir({ platform: 'darwin', env: { HOME: fakeHome } }), path.posix.join(fakeHome, '.leaf'));
    assert.equal(resolveNodeCapabilitiesConfigPath({ platform: 'linux', env: { HOME: fakeHome } }), path.join(fakeHome, '.leaf', 'node-capabilities.json'));
    assert.equal(resolveNodeCapabilitiesConfigPath({ platform: 'darwin', env: { HOME: fakeHome } }), path.join(fakeHome, '.leaf', 'node-capabilities.json'));
    const customCapPath = path.join(fakeHome, 'custom-caps.json');
    assert.equal(resolveNodeCapabilitiesConfigPath({ env: { LEAF_NODE_CAPABILITIES_PATH: customCapPath } }), path.resolve(customCapPath));

    const stack = await startRealControlPlane('leaf-i3533-b5-cp-');
    try {
      const code = await stack.mintPairingCode('Home-Env-Node');
      await pairRemoteNode({ url: stack.baseUrl, code, nodeId: 'b5-home-env-node', explicitNodeId: true, env: { HOME: fakeHome } });
      const scan = await scanLocalNodeCapabilities({ homeDir: fakeHome, env: { HOME: fakeHome, PATH: '' }, skipLocalModels: true });
      const capCfg = mergeScanIntoConfig(null, scan, { tiers: { tier1Safe: true, tier2LocalCredentials: true } }).config;
      saveNodeCapabilitiesConfig(capCfg, { env: { HOME: fakeHome } });

      const daemon = await startNodeDaemon({ mode: 'remote-cas', env: { HOME: fakeHome }, emitLogs: false });
      try {
        await waitForCondition(() => {
          const row = stack.db.raw
            .prepare(`SELECT manifest_rev, capability_manifest_json FROM nodes WHERE node_id = ?`)
            .get('b5-home-env-node') as { manifest_rev: number; capability_manifest_json: string | null } | undefined;
          if (!row?.capability_manifest_json) return false;
          const m = JSON.parse(row.capability_manifest_json) as { tiers?: { tier2LocalCredentials?: boolean } };
          return row.manifest_rev === capCfg.manifestRev && m.tiers?.tier2LocalCredentials === true;
        }, 3_000, 15);
      } finally {
        await daemon.stop('b5_done');
      }

      await assert.rejects(
        () => startNodeDaemon({
          mode: 'remote-cas', url: stack.wsUrl, nodeId: 'b5-prod-guard', token: 'dummy',
          capabilitiesConfigPath: '/var/lib/leaf/node-capabilities.json', env: process.env, emitLogs: false,
        }),
        /TEST_PROD_GUARD_BLOCKED/,
      );
    } finally {
      await stack.close();
    }

    const receivedFrames: Array<Record<string, unknown>> = [];
    let helloCount = 0;
    let activeConn: ReturnType<typeof upgradeHttpToWebSocket> = null;
    let releaseFirstHello!: () => void;
    const firstHelloReceived = new Promise<void>((r) => { releaseFirstHello = r; });
    let releaseSecondHello!: () => void;
    const secondHelloReceived = new Promise<void>((r) => { releaseSecondHello = r; });
    let sendAckFn: (() => void) | null = null;

    const server = http.createServer();
    server.on('upgrade', (req, socket, head) => {
      const conn = upgradeHttpToWebSocket(req, socket, head);
      if (!conn) return;
      activeConn = conn;
      conn.onMessage((raw) => {
        const frame = decodeFrame(raw) as unknown as Record<string, unknown>;
        receivedFrames.push(frame);
        if (frame.type === 'node.hello') {
          helloCount += 1;
          sendAckFn = () => {
            conn.send(encodeFrame({
              type: 'control.hello_ack', protocolVersion: 1, nodeId: 'nb3-race-node',
              sessionId: `sess-${helloCount}`, heartbeatIntervalMs: 30_000, graceDisconnectMs: 90_000,
              reconciledLeases: [], ts: Date.now(),
            }));
          };
          if (helloCount === 1) releaseFirstHello();
          if (helloCount === 2) releaseSecondHello();
        } else if (frame.type === 'node.heartbeat') {
          conn.send(encodeFrame({ type: 'control.heartbeat_ack', nodeId: 'nb3-race-node', ts: Date.now() }));
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/node`;

    const client = new LeafNodeClient({
      nodeId: 'nb3-race-node', url: wsUrl, manifestRev: 1, capabilities: ['tier1:safe'],
      capabilityManifest: { schemaVersion: 1, manifestRev: 1, tiers: { tier1Safe: true } },
      heartbeatIntervalMs: 30_000, reconnectBaseMs: 30, reconnectMaxMs: 60,
      onTurn: async () => ({ outcome: 'ok' }),
    });

    try {
      const connectPromise = client.connect(5_000);
      await firstHelloReceived;
      assert.equal(receivedFrames[0]?.type, 'node.hello');
      assert.equal(receivedFrames[0]?.manifestRev, 1);

      client.updateCapabilities({
        capabilities: ['tier1:safe', 'tier2:local-credentials'], manifestRev: 2,
        capabilityManifest: { schemaVersion: 1, manifestRev: 2, tiers: { tier1Safe: true, tier2LocalCredentials: true } },
      });
      assert.equal(await client.flushHeartbeat({ immediate: true, includeManifest: true }), false);

      sendAckFn!();
      await connectPromise;
      await waitForCondition(() => receivedFrames.some((f) => f.type === 'node.heartbeat' && f.manifestRev === 2), 2_000, 15);

      activeConn!.close(1001, 'test_drop');
      await waitForCondition(() => !client.isConnected(), 2_000, 15);
      const sentWhileOffline = await client.sendCapabilityHeartbeat({
        capabilities: ['tier1:safe'], manifestRev: 3,
        capabilityManifest: { schemaVersion: 1, manifestRev: 3, tiers: { tier1Safe: true } },
      });
      assert.equal(sentWhileOffline, false);

      await secondHelloReceived;
      assert.equal(receivedFrames.filter((f) => f.type === 'node.hello')[1]?.manifestRev, 3);
      client.updateCapabilities({
        capabilities: ['tier1:safe', 'tier2:local-credentials'], manifestRev: 4,
        capabilityManifest: { schemaVersion: 1, manifestRev: 4, tiers: { tier1Safe: true, tier2LocalCredentials: true } },
      });
      sendAckFn!();
      await waitForCondition(() => receivedFrames.some((f) => f.type === 'node.heartbeat' && f.manifestRev === 4), 2_000, 15);
    } finally {
      await client.close('nb3_done');
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // ── Inline-mode multi-node pairing, pair-code CLI, connect --url mode resolution, LAN settings ──

  it('InProcessKernelBridge implements full node pairing, credential, and node registry parity', async () => {
    const dir = tmp.makeDir('leaf-i4342-inproc-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const server = new KernelServer(db, {
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      env: { LEAF_MODE: 'local' },
      authToken: null,
      logStream: { write: () => {} },
    });
    const bridge = new InProcessKernelBridge(server, 'inproc:gateway', { LEAF_MODE: 'local' });

    try {
      await server.start();

      const created = await bridge.createNodePairing({ deviceLabel: 'Workstation-A', createdBy: 'owner', ttlMs: 60_000 });
      assert.equal(created.ok, true);
      assert.ok(created.pairId.startsWith('pair_'));
      assert.ok(created.code.startsWith('lp_'));
      assert.equal(created.deviceLabel, 'Workstation-A');

      const kp = generateNodeEd25519Keypair();
      const exchanged = await bridge.exchangeNodePairing({
        code: created.code, publicKeyPem: kp.publicKeyPem, nodeId: 'workstation-a', os: 'darwin', arch: 'arm64',
      });
      assert.equal(exchanged.ok, true);
      if (!exchanged.ok) throw new Error('expected exchange ok');
      assert.equal(exchanged.credential.nodeId, 'workstation-a');
      assert.equal(exchanged.credential.deviceLabel, 'Workstation-A');

      const listedCreds = await bridge.listNodeCredentials('active');
      assert.equal(listedCreds.ok, true);
      assert.equal(listedCreds.credentials.length, 1);
      assert.equal(listedCreds.credentials[0]?.nodeId, 'workstation-a');

      const listedNodes = await bridge.listNodes();
      assert.ok(Array.isArray(listedNodes.nodes));
      assert.ok(listedNodes.summary && typeof listedNodes.summary.totalNodes === 'number');

      const revoked = await bridge.revokeNodeCredential('workstation-a', 'retired');
      assert.equal(revoked.ok, true);
      if (!revoked.ok) throw new Error('expected revoke ok');
      assert.equal(revoked.revoked, true);
      assert.equal(revoked.credential.status, 'revoked');
      assert.equal(revoked.credential.revokeReason, 'retired');

      assert.equal((await bridge.listNodeCredentials('active')).credentials.length, 0);
    } finally {
      await bridge.close();
      await server.close();
      db.close();
    }
  });

  it('E2E default inline leaf up: pair-code (auto-discovered) -> pair -> connect --url (auto remote-cas) -> GET /api/nodes -> revoke', async () => {
    const stackDir = tmp.makeDir('leaf-i4342-inline-stack-');
    const remoteDir = tmp.makeDir('leaf-i4342-remote-node-');
    const fakeHome = tmp.makeDir('leaf-i4342-remote-home-');
    const stackEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: fakeHome, LEAF_MODEL_PROVIDER: 'mock' };

    const stack = await startLeafStack({ mode: 'local', dataDir: stackDir, gatewayPort: 0, runnerCount: 0 }, stackEnv);
    let daemon: RunningNodeDaemon | null = null;

    try {
      const ready = stack.ready as LocalInlineReadyInfo;
      assert.equal(ready.processModel, 'inline');
      const baseUrl = ready.gateway.url;
      const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/ws/node`;

      const pairCodeJsonIo = captureIo();
      const pairCodeExit = await runLeafNodeCli(
        ['pair-code', '--data-dir', stackDir, '--label', 'Mac-mini-B', '--ttl-ms', '120000', '--json'],
        { env: stackEnv, stdout: pairCodeJsonIo.stdoutFn, stderr: pairCodeJsonIo.stderrFn },
      );
      assert.equal(pairCodeExit, 0, pairCodeJsonIo.stderr);
      const minted = JSON.parse(pairCodeJsonIo.stdout.trim()) as {
        ok: boolean; code: string; deviceLabel: string | null; baseUrl: string; wsUrl: string;
        pairCommand: string | null; loopbackOnly?: boolean; warning?: string;
      };
      assert.equal(minted.ok, true);
      assert.ok(minted.code.startsWith('lp_'));
      assert.equal(minted.deviceLabel, 'Mac-mini-B');
      assert.equal(minted.baseUrl, baseUrl);
      assert.equal(minted.wsUrl, wsUrl);
      assert.equal(minted.loopbackOnly, true);
      assert.equal(minted.pairCommand, null);
      assert.match(minted.warning ?? '', /当前仅本机回环监听/);

      const pairCodeHumanIo = captureIo();
      assert.equal(await runLeafNodeCli(['pair-code', '--url', baseUrl, '--label', 'Second-Device'], {
        env: {}, stdout: pairCodeHumanIo.stdoutFn, stderr: pairCodeHumanIo.stderrFn,
      }), 0, pairCodeHumanIo.stderr);
      assert.match(pairCodeHumanIo.stdout, /Pairing code:\s+lp_/);
      assert.match(pairCodeHumanIo.stdout, /Warning:\s+当前仅本机回环监听.*局域网监听.*重启.*跨机配对/);
      assert.equal(pairCodeHumanIo.stdout.includes('Pair command:'), false);
      assert.equal(pairCodeHumanIo.stdout.includes('127.0.0.1'), false);
      assert.equal(pairCodeHumanIo.stdout.includes('0.0.0.0'), false);

      const pairIo = captureIo();
      assert.equal(await runLeafNodeCli(
        ['pair', '--url', baseUrl, '--code', minted.code, '--node-id', 'mac-mini-b', '--data-dir', remoteDir, '--json'],
        { env: { HOME: fakeHome }, stdout: pairIo.stdoutFn, stderr: pairIo.stderrFn },
      ), 0, pairIo.stderr);
      const paired = JSON.parse(pairIo.stdout.trim()) as { ok: boolean; nodeId: string };
      assert.equal(paired.ok, true);
      assert.equal(paired.nodeId, 'mac-mini-b');

      const connectIo = captureIo();
      let capturedConnect: NodeCliConnectParams | null = null;
      assert.equal(await runNodeCli(['connect', '--url', wsUrl, '--data-dir', remoteDir, '--agent', 'claude-code:2'], {
        env: { HOME: fakeHome },
        stdout: connectIo.stdoutFn,
        stderr: connectIo.stderrFn,
        connectRuntime: async (params) => {
          capturedConnect = params;
          daemon = await startNodeDaemon({
            nodeId: params.nodeId,
            url: params.url,
            privateKeyPem: params.privateKeyPem,
            mode: params.mode,
            placement: params.placement,
            runtimes: params.runtimes,
            explicitAgents: params.explicitAgents,
            dataDir: params.dataDir,
            emitLogs: false,
            env: { HOME: fakeHome, LEAF_APP_VERSION: '0.1.1', LEAF_NODE_SHA: '20261220sha' },
            executeRemoteTurn: async () => ({ outcome: 'ok' }),
          });
          return 0;
        },
      }), 0, connectIo.stderr);
      assert.ok(capturedConnect);
      assert.equal(capturedConnect.mode, 'remote-cas');
      assert.equal(capturedConnect.transportMode, 'remote-cas');
      assert.equal(capturedConnect.placement, 'desktop');
      assert.equal(capturedConnect.nodeId, 'mac-mini-b');
      assert.ok(capturedConnect.privateKeyPem?.includes('BEGIN PRIVATE KEY'));

      await waitForCondition(async () => {
        const res = await fetch(`${baseUrl}/api/nodes`);
        if (res.status !== 200) return false;
        const body = (await res.json()) as {
          ok: boolean;
          nodes: Array<{
            nodeId: string;
            connected: boolean;
            credentialStatus: string | null;
            deviceLabel: string | null;
            appVersion?: string | null;
            nodeSha?: string | null;
          }>;
          credentials: Array<{ nodeId: string; status: string }>;
          summary: { onlineNodes: number } | null;
        };
        const found = body.nodes.find((n) => n.nodeId === 'mac-mini-b');
        return Boolean(
          body.ok && found?.connected === true && found.credentialStatus === 'active' && found.deviceLabel === 'Mac-mini-B' &&
            found.appVersion === '0.1.1' && found.nodeSha === '20261220sha' &&
            body.credentials.some((c) => c.nodeId === 'mac-mini-b' && c.status === 'active') &&
            body.summary !== null && body.summary.onlineNodes >= 1,
        );
      });

      const revokeRes = await fetch(`${baseUrl}/api/nodes/mac-mini-b/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'owner_test_revoke' }),
      });
      assert.equal(revokeRes.status, 200);
      const revokeBody = (await revokeRes.json()) as {
        ok: boolean; revoked: boolean; disconnected: boolean; credential: { status: string; revokeReason: string | null };
      };
      assert.equal(revokeBody.ok, true);
      assert.equal(revokeBody.revoked, true);
      assert.equal(revokeBody.disconnected, true);
      assert.equal(revokeBody.credential.status, 'revoked');
      assert.equal(revokeBody.credential.revokeReason, 'owner_test_revoke');

      const afterRevoke = (await (await fetch(`${baseUrl}/api/nodes`)).json()) as {
        nodes: Array<{ nodeId: string; connected: boolean; credentialStatus: string | null }>;
      };
      const revokedNode = afterRevoke.nodes.find((n) => n.nodeId === 'mac-mini-b');
      assert.ok(revokedNode);
      assert.equal(revokedNode.credentialStatus, 'revoked');
      assert.equal(revokedNode.connected, false);
    } finally {
      if (daemon) await daemon.stop('test_cleanup').catch(() => {});
      await stack.stop('TEST_CLEANUP');
    }
  });

  it('leaf node connect mode resolution defaults to remote-cas when --url is given and respects explicit --mode / LEAF_NODE_MODE', async () => {
    const emptyDataDir = tmp.makeDir('leaf-i4342-mode-res-');
    const runConnect = async (args: string[], env: NodeJS.ProcessEnv = {}) => {
      let captured: NodeCliConnectParams | null = null;
      const io = captureIo();
      const code = await runNodeCli(['connect', ...args, '--data-dir', emptyDataDir], {
        env, stdout: io.stdoutFn, stderr: io.stderrFn,
        connectRuntime: async (params) => { captured = params; return 0; },
      });
      return { code, captured, stdout: io.stdout, stderr: io.stderr };
    };

    const wsDefault = await runConnect(['--url', ' \nws://192.168.1.20:3140/ws/node\t ']);
    assert.equal(wsDefault.code, 0, wsDefault.stderr);
    assert.equal(wsDefault.captured?.mode, 'remote-cas');
    assert.equal(wsDefault.captured?.transportMode, 'remote-cas');
    assert.equal(wsDefault.captured?.placement, 'desktop');
    assert.equal(wsDefault.captured?.url, 'ws://192.168.1.20:3140/ws/node');

    const httpDefault = await runConnect(['--url', 'http://192.168.1.20:3140']);
    assert.equal(httpDefault.code, 0, httpDefault.stderr);
    assert.equal(httpDefault.captured?.mode, 'remote-cas');
    assert.equal(httpDefault.captured?.url, 'ws://192.168.1.20:3140/ws/node');

    const explicitLocal = await runConnect(['--url', 'ws://127.0.0.1:3140/ws/node', '--mode', 'local']);
    assert.equal(explicitLocal.code, 0, explicitLocal.stderr);
    assert.equal(explicitLocal.captured?.mode, 'local');
    assert.equal(explicitLocal.captured?.transportMode, 'local-fs');
    assert.equal(explicitLocal.captured?.placement, 'server');

    const envLocal = await runConnect(['--url', 'ws://127.0.0.1:3140/ws/node'], { LEAF_NODE_MODE: 'local' });
    assert.equal(envLocal.code, 0, envLocal.stderr);
    assert.equal(envLocal.captured?.mode, 'local');
    assert.equal(envLocal.captured?.transportMode, 'local-fs');
    assert.equal(envLocal.captured?.placement, 'server');

    const infoIo = captureIo();
    assert.equal(await runNodeCli(['info', '--json'], { env: {}, stdout: infoIo.stdoutFn, stderr: infoIo.stderrFn }), 0, infoIo.stderr);
    const infoJson = JSON.parse(infoIo.stdout.trim()) as { mode: string; placement: string };
    assert.equal(infoJson.mode, 'local');
    assert.equal(infoJson.placement, 'server');
  });

  it('leaf node pair-code handles authenticated server mode (passphrase + token) and validation errors cleanly', async () => {
    const stack = await startRealControlPlane('leaf-i4342-paircode-auth-');
    try {
      const unauthIo = captureIo();
      assert.equal(await runLeafNodeCli(['pair-code', '--url', stack.baseUrl], { env: {}, stdout: unauthIo.stdoutFn, stderr: unauthIo.stderrFn }), 1);
      assert.match(unauthIo.stderr, /401/);
      assert.match(unauthIo.stderr, /LEAF_SESSION_TOKEN|LEAF_AUTH_PASSPHRASE/);

      const passIo = captureIo();
      assert.equal(await runLeafNodeCli(['pair-code', '--url', stack.baseUrl, '--json'], {
        env: { LEAF_AUTH_PASSPHRASE: 'test-owner-passphrase' }, stdout: passIo.stdoutFn, stderr: passIo.stderrFn,
      }), 0, passIo.stderr);
      assert.equal(passIo.stdout.includes('test-owner-passphrase'), false);
      assert.equal(passIo.stderr.includes('test-owner-passphrase'), false);
      const minted = JSON.parse(passIo.stdout.trim()) as { ok: boolean; code: string };
      assert.equal(minted.ok, true);
      assert.ok(minted.code.startsWith('lp_'));

      const badTtlIo = captureIo();
      assert.equal(await runNodeCli(['pair-code', '--url', stack.baseUrl, '--ttl-ms', '0'], {
        env: {}, stdout: badTtlIo.stdoutFn, stderr: badTtlIo.stderrFn,
      }), 2);
      assert.match(badTtlIo.stderr, /--ttl-ms/);

      const emptyDir = tmp.makeDir('leaf-i4342-nogw-');
      const noGwIo = captureIo();
      assert.equal(await runLeafNodeCli(['pair-code', '--data-dir', emptyDir], {
        env: {}, stdout: noGwIo.stdoutFn, stderr: noGwIo.stderrFn,
      }), 2);
      assert.match(noGwIo.stderr, /no running local Leaf Gateway found/i);
    } finally {
      await stack.close();
    }
  });

  it('persisted LAN settings enable authenticated inline up and local node administration', async t => {
    const dir = tmp.makeDir('leaf-i4575-lan-');
    const pass = 'private-test-passphrase';
    fs.writeFileSync(path.join(dir, 'desktop-lan-bind.json'), '{"enabled":true}', { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'desktop-lan-auth-passphrase'), pass + '\n', { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: dir, LEAF_MODEL_PROVIDER: 'mock' };
    const stack = await startLeafStack({ mode: 'local', dataDir: dir, gatewayPort: 0, runnerCount: 0 }, env);
    try {
      const url = stack.ready.gateway.url;
      assert.equal(new URL(url).hostname, '127.0.0.1');
      assert.equal((await fetch(url + '/api/nodes')).status, 401);
      t.mock.method(os, 'networkInterfaces', () => ({
        eth0: [{ address: '192.168.1.50', family: 'IPv4', internal: false }],
      }));
      for (const command of ['list', 'pair-code']) {
        const io = captureIo();
        assert.equal(await runLeafNodeCli([command, '--data-dir', dir, '--json'], {
          env, stdout: io.stdoutFn, stderr: io.stderrFn,
        }), 0, io.stderr);
        const result = JSON.parse(io.stdout);
        if (command === 'list') {
          assert.ok(Array.isArray(result.nodes));
        } else {
          assert.match(result.code, /^lp_/);
          assert.equal(String(result.baseUrl).includes('0.0.0.0'), false);
          assert.equal(String(result.pairCommand ?? '').includes('0.0.0.0'), false);
          assert.deepEqual(result.lanAddresses, ['192.168.1.50']);
          assert.equal(result.baseUrl, `http://192.168.1.50:${new URL(url).port}`);
          assert.equal(result.pairCommand, `leaf node pair --url ${result.baseUrl} --code ${result.code}`);
        }
      }
    } finally {
      await stack.stop('TEST_CLEANUP');
    }
  });

  it('node administration honors explicit credentials and keeps saved credentials local', async () => {
    const dir = tmp.makeDir('leaf-i4575-creds-');
    fs.writeFileSync(path.join(dir, 'desktop-lan-auth-passphrase'), 'saved-private-passphrase', { mode: 0o600 });
    for (const args of [['list'], ['revoke', 'n1'], ['pair-code']]) {
      for (const [url, flag, envPass, expected] of [
        ['http://127.0.0.1', 'flag', 'env', 'flag'],
        ['http://127.0.0.1', '', 'env', 'env'],
        ['http://127.0.0.1', '', '', 'saved-private-passphrase'],
        ['https://127.0.0.1.example.org', '', '', null],
      ] as const) {
        const logins: string[] = [];
        const io = captureIo();
        await runLeafNodeCli([...args, '--url', url, ...(flag ? ['--passphrase', flag] : [])], {
          env: { LEAF_DATA_DIR: dir, LEAF_AUTH_PASSPHRASE: envPass },
          stdout: io.stdoutFn, stderr: io.stderrFn,
          fetchImpl: async (endpoint, init) => {
            if (String(endpoint).endsWith('/api/session')) logins.push(JSON.parse(String(init?.body)).passphrase);
            return new Response('{}', { status: 401 });
          },
        });
        assert.deepEqual(logins, expected ? [expected] : [], io.stderr);
      }
    }
  });

  // ── Real subprocess E2E: reconnect, live revocation, zero-flag connect, inline paired handoff ──

  describe('Real subprocess E2E: reconnect, live revocation, zero-flag connect, inline paired handoff', { concurrency: 4 }, () => {
  function launchPairedCli(dir: string, ...args: string[]) {
    const child = spawn(process.execPath, [LEAF_BIN_ENTRY, 'node', 'connect', ...args], {
      env: cleanCtxTestEnv({
        HOME: dir, LEAF_DATA_DIR: dir, LEAF_STATE_DB: path.join(dir, 'state.db'),
        LEAF_TRACES_DIR: path.join(dir, 'traces'), LEAF_KERNEL_SOCK: path.join(dir, 'kernel.sock'),
        LEAF_KERNEL_SOCKET: path.join(dir, 'kernel.sock'),
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    child.stdout.on('data', (c) => { log += c; });
    child.stderr.on('data', (c) => { log += c; });
    let closed = false;
    const closedPromise = new Promise<void>((resolve) => child.once('close', () => {
      closed = true;
      resolve();
    }));
    const cleanup = async () => {
      if (!closed && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      if (!closed) await closedPromise;
    };
    return { child, log: () => log, cleanup };
  }

  for (const change of ['remove', 'replace host', 'replace node', 'malformed JSON'] as const) {
    it(`--identity-file during initial retry releases the lease on ${change} and respects pinned targets`, async () => {
      const { DesktopIdentityLease } = await import('../../../apps/desktop/src/node-wss-identity.ts');
      const dir = tmp.makeDir();
      const identityPath = path.join(dir, 'custom-pairing.json');
      const identity = {
        schemaVersion: REMOTE_NODE_IDENTITY_SCHEMA_VERSION,
        nodeId: 'pinned-node', credentialId: 'test-credential', keyAlg: 'ed25519',
        ...generateNodeEd25519Keypair(),
        baseUrl: 'http://127.0.0.1:0', wsUrl: 'ws://127.0.0.1:0/ws/node', pairedAt: Date.now(),
      };
      fs.writeFileSync(identityPath, JSON.stringify(identity), { mode: 0o600 });
      const lease = new DesktopIdentityLease(identityPath, identity.wsUrl, identity.nodeId);
      const { child, log, cleanup } = launchPairedCli(dir, '--identity-file', identityPath,
        '--url', identity.baseUrl, '--node-id', identity.nodeId);
      try {
        await waitForCondition(() => {
          assert.equal(child.exitCode, null, log());
          const owner = lease.owner();
          lease.release();
          return owner === 'cli-connecting';
        }, 10_000);
        if (change === 'remove') {
          fs.unlinkSync(identityPath);
        } else if (change === 'malformed JSON') {
          fs.writeFileSync(identityPath, '{');
        } else {
          const replacement = change === 'replace host'
            ? { ...identity, baseUrl: identity.baseUrl + '/other', wsUrl: 'ws://127.0.0.1:0/other/ws/node' }
            : { ...identity, nodeId: 'other-node' };
          fs.writeFileSync(identityPath, JSON.stringify(replacement));
        }
        await waitForCondition(() => child.exitCode !== null, 5_000);
        assert.equal(child.exitCode, change === 'remove' ? 0 : 2, log());
        if (change === 'replace host') assert.match(log(), /does not match requested url/);
        if (change === 'replace node') assert.match(log(), /Node ID mismatch/);
        assert.equal(lease.owner(), 'desktop');
      } finally {
        lease.close();
        await cleanup();
      }
    });
  }

  it('paired CLI follows key, node and host changes, releases old leases and exits on leave', async () => {
    const { DesktopIdentityLease } = await import('../../../apps/desktop/src/node-wss-identity.ts');
    const dir = tmp.makeDir();
    const identityPath = path.join(dir, REMOTE_NODE_IDENTITY_FILENAME);
    let nodeId = 'paired-first';
    let keys = generateNodeEd25519Keypair();
    const auth = createCombinedNodeAuthenticator({
      resolveCredential: async (id) => id === nodeId
        ? { status: 'active', publicKeyPem: keys.publicKeyPem, credentialId: 'paired-credential' }
        : null,
    });
    const wss = new ControlPlaneWssServer({ authenticate: auth.authenticateUpgrade });
    const server = http.createServer();
    server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const online = '127.0.0.1:' + addr.port;
    const offline = '127.0.0.1:0';
    const publish = (host: string) => {
      const wsUrl = 'ws://' + host + '/ws/node';
      fs.writeFileSync(identityPath + '.tmp', JSON.stringify({
        schemaVersion: REMOTE_NODE_IDENTITY_SCHEMA_VERSION,
        nodeId, credentialId: 'paired-credential', keyAlg: 'ed25519',
        publicKeyPem: keys.publicKeyPem, privateKeyPem: keys.privateKeyPem,
        baseUrl: 'http://' + host, wsUrl, pairedAt: Date.now(),
      }), { mode: 0o600 });
      fs.renameSync(identityPath + '.tmp', identityPath);
      const id = nodeId;
      return () => {
        const lease = new DesktopIdentityLease(identityPath, wsUrl, id);
        try { return lease.owner(); } finally { lease.close(); }
      };
    };

    const initial = publish(offline);
    const { child, log, cleanup } = launchPairedCli(dir);
    const waitForReady = (count: number) => waitForCondition(() => {
      assert.equal(child.exitCode, null, log());
      return parseJsonLines(log()).filter((e) => e.event === 'node.ready').length >= count &&
        wss.connectedNodeIds().includes(nodeId);
    }, 10_000);
    try {
      // Initial exponential backoff must be interruptible even before the first ACK.
      await waitForCondition(() => {
        assert.equal(child.exitCode, null, log());
        return initial() === 'cli-connecting';
      }, 10_000);
      const first = publish(online);
      await waitForReady(1);
      assert.equal(initial(), 'desktop');
      assert.equal(first(), 'cli-online');

      publish(online);
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.doesNotMatch(log(), /node.draining/);
      keys = generateNodeEd25519Keypair();
      publish(online);
      await waitForReady(2);
      assert.equal(first(), 'cli-online');

      nodeId = 'paired-second';
      const second = publish(online);
      await waitForReady(3);
      assert.equal(first(), 'desktop');
      assert.equal(second(), 'cli-online');
      fs.unlinkSync(identityPath);
      await waitForCondition(() => child.exitCode !== null, 8_000);
      assert.equal(child.exitCode, 0, log());
      assert.match(log(), /identity_removed/);
      assert.equal(second(), 'desktop');
      assert.deepEqual(wss.connectedNodeIds(), []);
    } finally {
      await cleanup();
      await wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('Paired `leaf node connect` (no --url, no --mode) connects cleanly, survives server restart, auto-reconnects, and exits 0 on SIGTERM', async () => {
    const remoteDir = tmp.makeDir('leaf-i4355-e2e-reconnect-');
    const fakeHome = tmp.makeDir('leaf-i4355-e2e-home-');
    const nodeId = 'paired-reconnect-mac';
    const kp = generateNodeEd25519Keypair();

    const startControlPlane = async (port: number) => {
      const combined = createCombinedNodeAuthenticator({
        resolveCredential: async (reqNodeId) =>
          reqNodeId === nodeId
            ? { status: 'active', publicKeyPem: kp.publicKeyPem, credentialId: 'cred-i4355-reconnect' }
            : null,
      });
      const wss = new ControlPlaneWssServer({ authenticate: combined.authenticateUpgrade });
      const httpServer = http.createServer();
      httpServer.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head));
      await new Promise<void>((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(port, '127.0.0.1', () => resolve());
      });
      const addr = httpServer.address();
      assert.ok(addr && typeof addr === 'object');
      return { wss, httpServer, port: addr.port };
    };

    let srv1: Awaited<ReturnType<typeof startControlPlane>> | null = null;
    let srv2: Awaited<ReturnType<typeof startControlPlane>> | null = null;
    let child: ReturnType<typeof spawn> | null = null;

    try {
      srv1 = await startControlPlane(0);
      const port = srv1.port;
      const baseUrl = `http://127.0.0.1:${port}`;
      const wsUrl = `ws://127.0.0.1:${port}/ws/node`;

      fs.writeFileSync(
        path.join(remoteDir, REMOTE_NODE_IDENTITY_FILENAME),
        `${JSON.stringify({
          schemaVersion: REMOTE_NODE_IDENTITY_SCHEMA_VERSION,
          nodeId, credentialId: 'cred-i4355-reconnect', keyAlg: 'ed25519',
          publicKeyPem: kp.publicKeyPem, privateKeyPem: kp.privateKeyPem,
          baseUrl, wsUrl, pairedAt: Date.now(), deviceLabel: 'Mac-Reconnect-E2E',
        }, null, 2)}\n`,
        { mode: 0o600 },
      );

      child = spawn(process.execPath, [LEAF_BIN_ENTRY, 'node', 'connect', '--drain-ms', '500'], {
        env: cleanCtxTestEnv({ HOME: fakeHome, LEAF_DATA_DIR: remoteDir }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
      child.stderr?.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child!.once('close', (code, signal) => resolve({ code, signal }));
      });

      await waitForCondition(() => {
        const events = parseJsonLines(stdout);
        return events.some((e) => e.event === 'node.ready' && e.mode === 'remote-cas' && e.nodeId === nodeId) &&
          srv1!.wss.connectedNodeIds().includes(nodeId);
      }, 8_000, 25);

      await srv1.wss.close();
      await new Promise<void>((resolve) => srv1!.httpServer.close(() => resolve()));
      srv1 = null;

      await waitForCondition(() => parseJsonLines(stdout).some((e) => e.event === 'node.disconnected'), 5_000, 25);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(child.exitCode, null);
      assert.equal(stderr.includes('unsettled top-level await'), false);

      srv2 = await startControlPlane(port);
      await waitForCondition(
        () => parseJsonLines(stdout).filter((e) => e.event === 'node.connected').length >= 2 && srv2!.wss.connectedNodeIds().includes(nodeId),
        8_000,
        25,
      );

      child.kill('SIGTERM');
      const exitResult = await Promise.race([
        exitPromise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Timed out waiting for SIGTERM exit`)), 5_000)),
      ]);
      assert.equal(exitResult.code, 0, stderr);
      assert.equal(stderr.includes('unsettled top-level await'), false);
      assert.ok(parseJsonLines(stdout).some((e) => e.event === 'node.stopped' && e.exitCode === 0));
    } finally {
      if (child && child.exitCode === null) child.kill('SIGKILL');
      if (srv1) { await srv1.wss.close().catch(() => {}); await new Promise<void>((r) => srv1!.httpServer.close(() => r())); }
      if (srv2) { await srv2.wss.close().catch(() => {}); await new Promise<void>((r) => srv2!.httpServer.close(() => r())); }
    }
  });

  it('Real inline stack E2E: pair -> zero-flag `leaf node connect` subprocess -> live POST /api/nodes/:nodeId/revoke triggers node.fatal_disconnect and clean exit 1', async () => {
    const stackDir = tmp.makeDir('leaf-i4355-inline-stack-');
    const remoteDir = tmp.makeDir('leaf-i4355-remote-node-');
    const fakeHome = tmp.makeDir('leaf-i4355-revoke-home-');
    const stackEnv: NodeJS.ProcessEnv = cleanCtxTestEnv({ HOME: fakeHome, LEAF_MODEL_PROVIDER: 'mock' });

    const stack = await startLeafStack({ mode: 'local', dataDir: stackDir, gatewayPort: 0, runnerCount: 0 }, stackEnv);
    let child: ReturnType<typeof spawn> | null = null;

    try {
      const ready = stack.ready as LocalInlineReadyInfo;
      assert.equal(ready.processModel, 'inline');
      const baseUrl = ready.gateway.url;

      const codeIo = captureIo();
      assert.equal(await runLeafNodeCli(['pair-code', '--data-dir', stackDir, '--label', 'Revoke-E2E-Mac', '--json'], {
        env: stackEnv, stdout: codeIo.stdoutFn, stderr: codeIo.stderrFn,
      }), 0, codeIo.stderr);
      const minted = JSON.parse(codeIo.stdout.trim()) as { code: string };

      const pairIo = captureIo();
      assert.equal(await runLeafNodeCli(
        ['pair', '--url', baseUrl, '--code', minted.code, '--node-id', 'mac-revoke-e2e', '--data-dir', remoteDir, '--json'],
        { env: cleanCtxTestEnv({ HOME: fakeHome }), stdout: pairIo.stdoutFn, stderr: pairIo.stderrFn },
      ), 0, pairIo.stderr);

      child = spawn(process.execPath, [LEAF_BIN_ENTRY, 'node', 'connect'], {
        env: cleanCtxTestEnv({ HOME: fakeHome, LEAF_DATA_DIR: remoteDir }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
      child.stderr?.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child!.once('close', (code, signal) => resolve({ code, signal }));
      });

      await waitForCondition(async () => {
        const events = parseJsonLines(stdout);
        if (!events.some((e) => e.event === 'node.ready' && e.nodeId === 'mac-revoke-e2e' && e.mode === 'remote-cas')) return false;
        const listIo = captureIo();
        assert.equal(await runLeafNodeCli(['list', '--data-dir', stackDir, '--json'], {
          env: stackEnv, stdout: listIo.stdoutFn, stderr: listIo.stderrFn,
        }), 0, listIo.stderr);
        const body = JSON.parse(listIo.stdout) as { nodes: Array<{ nodeId: string; connected: boolean; credentialStatus: string | null }> };
        return body.nodes.some((n) => n.nodeId === 'mac-revoke-e2e' && n.connected && n.credentialStatus === 'active');
      }, 10_000, 25);

      const revokeIo = captureIo();
      assert.equal(await runLeafNodeCli(
        ['revoke', 'mac-revoke-e2e', '--url', baseUrl, '--reason', 'i4355_live_revoke', '--json'],
        { env: stackEnv, stdout: revokeIo.stdoutFn, stderr: revokeIo.stderrFn },
      ), 0, revokeIo.stderr);
      const revokeBody = JSON.parse(revokeIo.stdout);
      assert.equal(revokeBody.ok, true);
      assert.equal(revokeBody.revoked, true);
      assert.equal(revokeBody.disconnected, true);

      const exitResult = await Promise.race([
        exitPromise,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('leaf node connect hung after live revoke')), 6_000)),
      ]);
      assert.equal(exitResult.code, 1, stderr);
      assert.equal(stderr.includes('unsettled top-level await'), false);

      const events = parseJsonLines(stdout);
      assert.ok(events.some((e) => e.event === 'node.disconnected' && e.reason === 'credential_revoked'));
      assert.ok(events.some((e) => e.event === 'node.fatal_disconnect' && e.reason === 'credential_revoked' && e.exitCode === 1));
      assert.ok(events.some((e) => e.event === 'node.stopped' && e.exitCode === 1));

      child = spawn(process.execPath, [LEAF_BIN_ENTRY, 'node', 'connect'], {
        env: cleanCtxTestEnv({ HOME: fakeHome, LEAF_DATA_DIR: remoteDir }),
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
      });
      let restartLog = '';
      let restartError = '';
      child.stdout?.on('data', (chunk) => { restartLog += chunk; });
      child.stderr?.on('data', (chunk: Buffer) => { restartError += chunk.toString('utf8'); });
      const restartExit = await new Promise<number | null>((resolve, reject) => {
        child!.once('error', reject);
        child!.once('close', resolve);
      });
      assert.equal(restartExit, 2, restartError);
      const fatal = restartLog.trim().split('\n').map((line) => JSON.parse(line)).find((e) => e.event === 'node.fatal_disconnect');
      assert.equal(fatal?.exitCode, restartExit, restartLog);
      assert.match(restartError, /credential_revoked \(HTTP 401\).*leaf node pair/);

      const freshCodeIo = captureIo();
      assert.equal(await runLeafNodeCli(['pair-code', '--data-dir', stackDir, '--json'], {
        env: stackEnv, stdout: freshCodeIo.stdoutFn, stderr: freshCodeIo.stderrFn,
      }), 0, freshCodeIo.stderr);
      const fresh = JSON.parse(freshCodeIo.stdout) as { code: string };
      const retryIo = captureIo();
      assert.equal(await runLeafNodeCli(
        ['pair', '--url', baseUrl, '--code', fresh.code, '--node-id', 'mac-revoke-e2e', '--data-dir', remoteDir, '--json'],
        { env: cleanCtxTestEnv({ HOME: fakeHome }), stdout: retryIo.stdoutFn, stderr: retryIo.stderrFn },
      ), 0, retryIo.stderr);
      assert.equal(JSON.parse(retryIo.stdout).nodeId, 'mac-revoke-e2e');
    } finally {
      if (child && child.exitCode === null) child.kill('SIGKILL');
      await stack.stop('TEST_CLEANUP').catch(() => {});
    }
  });

  it('reports the first failed Upgrade immediately, deduplicates retries and resets after recovery', async () => {
    const nodeId = 'node-connect-errors';
    const token = 'private-node-token';
    const wss = new ControlPlaneWssServer({ nodeTokens: { [nodeId]: token } });
    const server = http.createServer();
    let upgrades = 0;
    server.on('upgrade', (req, socket, head) => {
      upgrades++;
      if (upgrades === 4 || upgrades >= 6) return wss.handleUpgrade(req, socket, head);
      const status = upgrades <= 2 ? '502 Bad Gateway' : '503 Service Unavailable';
      socket.end(`HTTP/1.1 ${status}\r\nWWW-Authenticate: Basic realm="private-realm"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const errors: Array<Record<string, unknown>> = [];
    let daemon: RunningNodeDaemon | undefined;
    try {
      daemon = await startNodeDaemon({
        nodeId, url: `ws://127.0.0.1:${addr.port}/ws/node`, token, mode: 'remote-cas',
        dataDir: tmp.makeDir('leaf-connect-errors-'), capabilitiesConfigPath: false,
        emitLogs: false, executeRemoteTurn: async () => ({ outcome: 'ok' }),
        reconnectBaseMs: 25, reconnectMaxMs: 50, startupSignal: AbortSignal.timeout(3_000),
        onEvent: ev => {
          if (ev.event === 'node.connect_error') errors.push({ ...ev, upgrades });
        },
      });
      assert.deepEqual(errors.map(e => [e.upgrades, e.reason]), [[1, 'http_502'], [3, 'http_503']]);
      assert.match(String(errors[0]!.message), /http_502.*gateway.*Retrying/);
      assert.doesNotMatch(JSON.stringify(errors), /private-node-token|private-realm/);
      assert.equal(wss.disconnectNode(nodeId, 'server_restart'), true);
      await waitForCondition(() => upgrades >= 6 && wss.connectedNodeIds().includes(nodeId), 3_000, 25);
      assert.deepEqual(errors.map(e => [e.upgrades, e.reason]), [[1, 'http_502'], [3, 'http_503'], [5, 'http_503']]);
    } finally {
      await daemon?.stop();
      await wss.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('warns about a duplicate node ID with the scheduled backoff and keeps the daemon alive', async () => {
    const nodeId = 'node-duplicate';
    const token = 'tok-duplicate';
    const server = new ControlPlaneWssServer({ nodeTokens: { [nodeId]: token } });
    const { url } = await server.listen();
    const replacement = new LeafNodeClient({
      nodeId, url, authToken: token, onTurn: async () => ({ outcome: 'ok' }),
    });
    const events: Array<Record<string, unknown>> = [];
    let daemon: RunningNodeDaemon | undefined;
    try {
      daemon = await startNodeDaemon({
        nodeId, url, token, mode: 'remote-cas', dataDir: tmp.makeDir('leaf-i4878-'),
        capabilitiesConfigPath: false, emitLogs: false,
        onEvent: ev => events.push(ev), executeRemoteTurn: async () => ({ outcome: 'ok' }),
      });
      await replacement.connect();
      await waitForCondition(() => events.some(ev => ev.event === 'node.disconnected'), 3_000, 25);
      const warning = events.find(ev => ev.event === 'node.disconnected')!;
      assert.equal(warning.reason, 'superseded_by_reconnect');
      assert.equal(warning.level, 'warn');
      assert.ok(typeof warning.retryDelayMs === 'number' && warning.retryDelayMs >= 2_400 && warning.retryDelayMs <= 4_000);
      await replacement.close();
      await waitForCondition(() => events.filter(ev => ev.event === 'node.connected').length === 2, 6_000, 25);
      assert.ok(!events.some(ev => ev.event === 'node.fatal_disconnect'));
    } finally {
      await daemon?.stop();
      await replacement.close();
      await server.close();
    }
  });

  it('startNodeDaemon skips drain wait and aborts active turns cleanly on live `credential_revoked` without reconnecting', async () => {
    const dir = tmp.makeDir('leaf-i4355-live-revoke-turn-');
    const nodeId = 'node-live-revoke-turn';
    const token = 'tok-live-revoke-turn';
    let upgradeCount = 0;

    const wss = new ControlPlaneWssServer({ nodeTokens: { [nodeId]: token } });
    const httpServer = http.createServer();
    httpServer.on('upgrade', (req, socket, head) => {
      upgradeCount += 1;
      wss.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === 'object');
    const url = `ws://127.0.0.1:${addr.port}/ws/node`;

    let daemon: RunningNodeDaemon | null = null;
    try {
      const events: Array<Record<string, unknown>> = [];
      let turnStarted = false;
      let turnAborted = false;

      daemon = await startNodeDaemon({
        nodeId, url, token, mode: 'remote-cas', placement: 'desktop', dataDir: dir,
        capabilitiesConfigPath: false, reconnectBaseMs: 25, reconnectMaxMs: 50, drainGraceMs: 10_000, abortGraceMs: 1_000,
        emitLogs: false, onEvent: (ev) => events.push(ev),
        executeRemoteTurn: async (_turn, _prepared, signal) => {
          turnStarted = true;
          await new Promise<void>((resolve) => {
            if (signal.aborted) { turnAborted = true; resolve(); return; }
            signal.addEventListener('abort', () => { turnAborted = true; setTimeout(resolve, 60); }, { once: true });
          });
          return { outcome: 'cancelled', error: 'revoked' };
        },
      });

      await waitForCondition(() => wss.connectedNodeIds().includes(nodeId), 3_000, 25);
      assert.equal(upgradeCount, 1);

      wss.dispatchTurn({ turnId: 'turn-i4355-1', nodeId, agentType: 'default', actionScope: 'i4355 test' });
      await waitForCondition(() => turnStarted, 3_000, 25);

      const startedRevokeAt = Date.now();
      assert.equal(wss.disconnectNode(nodeId, 'credential_revoked'), true);

      await Promise.race([
        daemon.done,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('daemon.done hung on live credential_revoked')), 3_000)),
      ]);
      const elapsedMs = Date.now() - startedRevokeAt;

      assert.equal(daemon.exitCode, 1);
      assert.equal(turnAborted, true);
      assert.ok(elapsedMs < 2_500, `Expected drainGraceMs (10s) to be skipped; elapsed=${elapsedMs}ms`);
      assert.equal(upgradeCount, 1);
      assert.ok(events.some((e) => e.event === 'node.fatal_disconnect' && e.reason === 'credential_revoked' && e.exitCode === 1));
      assert.ok(events.some((e) => e.event === 'node.stopped' && e.exitCode === 1));
      daemon = null;
    } finally {
      if (daemon) await daemon.stop().catch(() => {});
      await wss.close().catch(() => {});
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  for (const desktopFirst of [true, false]) {
    it(`inline paired handoff, ${desktopFirst ? 'Sidecar' : 'CLI'} first`, async () => {
      const { DesktopIpcClient, SIDECAR_SHELL_METHODS } = await import('../../../apps/desktop/src/ipc-client.ts');
      const home = tmp.makeDir('leaf-i4381-');
      const stackDir = path.join(home, 'stack');
      // Both processes need a discoverable runtime even on a signed-out host.
      const bin = path.join(home, 'bin');
      installAuthenticatedCli(bin, 'codex');
      const env = cleanCtxTestEnv({
        HOME: home, PATH: [bin, process.env.PATH].join(path.delimiter), LEAF_MODEL_PROVIDER: 'mock',
      });
      delete env.LEAF_DATA_DIR;
      delete env.XDG_DATA_HOME;
      const admin = { ...env, LEAF_REQUIRE_AUTH: '1', LEAF_AUTH_PASSPHRASE: 'test-inline-4381' };
      const stack = await startLeafStack({ mode: 'local', dataDir: stackDir, gatewayPort: 0, runnerCount: 0 }, admin);
      const base = (stack.ready as LocalInlineReadyInfo).gateway.url;
      const socketPath = path.join(home, 'sidecar.sock');
      const authToken = 'test-i4381-0123456789abcdef0123456789abcdef';
      const ipc = new DesktopIpcClient({ socketPath, authToken });
      const children: ReturnType<typeof spawn>[] = [];
      const childClosePromises = new Map<ReturnType<typeof spawn>, Promise<void>>();
      const launch = (args: string[]) => {
        const child = spawn(process.execPath, args, {
          env: { ...env, LEAF_DESKTOP_SIDECAR_AUTH_TOKEN: authToken },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        children.push(child);
        childClosePromises.set(child, new Promise<void>((resolve) => child.once('close', () => resolve())));
        let log = '';
        child.stdout.on('data', (chunk) => { log += chunk; });
        child.stderr.on('data', (chunk) => { log += chunk; });
        return { child, log: () => log };
      };
      const desktop = async () => {
        const sidecar = launch([path.resolve(TEST_DIR, '../../../apps/desktop/src/ipc-transport.ts'), '--socket', socketPath]);
        await waitForCondition(() => {
          assert.equal(sidecar.child.exitCode, null, sidecar.log());
          return fs.existsSync(socketPath);
        }, 25_000, 25);
        await ipc.connect();
      };
      const ping = () => ipc.call<{ online: boolean; connectionOwner?: string; connectionLabel?: string }>(SIDECAR_SHELL_METHODS.ping);
      const runtime = async () => {
        const io = captureIo();
        assert.equal(await runLeafNodeCli(['list', '--data-dir', stackDir, '--json'], {
          env: admin, stdout: io.stdoutFn, stderr: io.stderrFn,
        }), 0, io.stderr);
        const node = JSON.parse(io.stdout).nodes.find((n: { nodeId: string }) => n.nodeId === 'second');
        return node?.connected && node.runtimes[0];
      };
      try {
        assert.equal((await fetch(base + '/api/nodes')).status, 401);
        if (desktopFirst) await desktop();
        const io = captureIo();
        assert.equal(await runLeafNodeCli(['pair-code', '--data-dir', stackDir, '--json'], {
          env: admin, stdout: io.stdoutFn, stderr: io.stderrFn,
        }), 0, io.stderr);
        const pair = launch([LEAF_BIN_ENTRY, 'node', 'pair', '--node-id', 'second', '--url', base, '--code', JSON.parse(io.stdout).code]);
        await waitForCondition(() => pair.child.exitCode !== null, 25_000, 25);
        assert.equal(pair.child.exitCode, 0, pair.log());
        if (desktopFirst) await waitForCondition(async () => (await ping()).online, 8_000, 25);
        const args = [LEAF_BIN_ENTRY, 'node', 'connect', '--url', base];
        const cli = launch(args);
        await waitForCondition(() => {
          assert.equal(cli.child.exitCode, null, cli.log());
          return cli.log().includes('node.ready');
        }, 25_000, 25);
        if (!desktopFirst) await desktop();
        await waitForCondition(async () => {
          const status = await ping();
          return status.connectionOwner === 'cli' && status.online;
        }, 8_000, 25);
        assert.equal((await ping()).connectionLabel, '由本机 CLI 节点接管在线');
        const duplicate = launch(args);
        await waitForCondition(() => duplicate.child.exitCode !== null, 25_000, 25);
        assert.notEqual(duplicate.child.exitCode, 0);
        assert.match(duplicate.log(), /already owns/);
        for (let i = 0; i < 3; i++) {
          const rt = await runtime();
          assert.equal(rt.health, 'healthy', JSON.stringify(rt));
          assert.equal(rt.availableConcurrency, 2);
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        const events = parseJsonLines(cli.log());
        assert.equal(events.filter((e) => e.event === 'node.connected').length, 1);
        assert.equal(events.filter((e) => e.event === 'node.disconnected').length, 0);
        assert.doesNotMatch(cli.log(), /superseded_by_reconnect/);
        cli.child.kill(desktopFirst ? 'SIGTERM' : 'SIGKILL');
        await waitForCondition(async () => {
          const status = await ping();
          const rt = await runtime();
          return status.online && !status.connectionOwner && rt?.health === 'healthy' && rt.availableConcurrency === 1;
        }, 8_000, 25);
      } finally {
        await ipc.close();
        await Promise.all(children.map(async (child) => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
          await childClosePromises.get(child);
        }));
        await stack.stop('TEST_CLEANUP');
      }
    });
  }

  // ── CLI deterministic UX regressions: --config-dir isolation & unknown flag rejection ──

  it('leaf node pair honors --config-dir without polluting HOME and rejects unknown or conflicting flags', async () => {
    const stack = await startRealControlPlane('leaf-r91-config-dir-cp-');
    const fakeHome = tmp.makeDir('leaf-r91-home-');
    const xdgDataHome = path.join(fakeHome, '.local', 'share');
    const isolatedDir = tmp.makeDir('leaf-r91-isolated-');
    const otherDir = tmp.makeDir('leaf-r91-other-');
    try {
      const code = await stack.mintPairingCode('R91-ConfigDir-Node');
      const pairIo = captureIo();
      const exit = await runLeafNodeCli(
        ['pair', '--url', stack.baseUrl, '--code', code, '--node-id', 'r91-isolated-node', '--config-dir', isolatedDir, '--json'],
        {
          env: { HOME: fakeHome, XDG_DATA_HOME: xdgDataHome },
          stdout: pairIo.stdoutFn,
          stderr: pairIo.stderrFn,
        },
      );
      assert.equal(exit, 0, pairIo.stderr);
      const out = JSON.parse(pairIo.stdout.trim()) as { ok: boolean; identityPath: string; nodeId: string };
      assert.equal(out.ok, true);
      assert.equal(out.nodeId, 'r91-isolated-node');
      assert.equal(fs.realpathSync(out.identityPath), fs.realpathSync(path.join(isolatedDir, REMOTE_NODE_IDENTITY_FILENAME)));
      assert.equal(fs.existsSync(path.join(xdgDataHome, 'leaf', REMOTE_NODE_IDENTITY_FILENAME)), false);
      assert.equal(fs.existsSync(path.join(fakeHome, '.leaf', REMOTE_NODE_IDENTITY_FILENAME)), false);

      let fetchCalls = 0;
      const badCases: string[][] = [
        ['pair', '--url', stack.baseUrl, '--code', 'lp_dummy', '--unknown-flag', '1'],
        ['pair', '--url', stack.baseUrl, '--code', 'lp_dummy', '--plan'],
        ['pair', '--url', stack.baseUrl, '--code', 'lp_dummy', '--ttl-ms', '1000'],
        ['pair', '--url', stack.baseUrl, '--code', 'lp_dummy', '--config-dir', isolatedDir, '--data-dir', otherDir],
        ['pair', '--url', stack.baseUrl, '--code', 'lp_dummy', '--config-dir', '   '],
        ['pair-code', '--url', stack.baseUrl, '--unknown-flag', '1'],
        ['pair-code', '--url', stack.baseUrl, '--plan'],
        ['pair-code', '--config-dir', isolatedDir, '--data-dir', otherDir],
        ['connect', '--unknown-flag', '1'],
        ['connect', '--plan'],
        ['connect', '--config-dir', isolatedDir, '--data-dir', otherDir],
      ];
      for (const args of badCases) {
        const io = captureIo();
        const badExit = await runLeafNodeCli(args, {
          env: { HOME: fakeHome },
          stdout: io.stdoutFn,
          stderr: io.stderrFn,
          fetchImpl: async () => {
            fetchCalls += 1;
            return Response.json({});
          },
        });
        assert.equal(badExit, 2, `expected exit 2 for ${args.join(' ')}, got ${badExit}, stderr=${io.stderr}`);
        assert.equal(io.stdout, '', `expected empty stdout for ${args.join(' ')}`);
        assert.match(io.stderr, /Unknown option|conflicting|Empty value/i);
      }
      assert.equal(fetchCalls, 0);
    } finally {
      await stack.close();
    }
  });

  it('leaf node pair-code and list accept --config-dir as alias for --data-dir', async () => {
    const stackDir = tmp.makeDir('leaf-r91-paircode-cfg-');
    const fakeHome = tmp.makeDir('leaf-r91-paircode-home-');
    const stackEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: fakeHome, LEAF_MODEL_PROVIDER: 'mock' };
    const stack = await startLeafStack({ mode: 'local', dataDir: stackDir, gatewayPort: 0, runnerCount: 0 }, stackEnv);
    try {
      const pairCodeIo = captureIo();
      assert.equal(
        await runLeafNodeCli(['pair-code', '--config-dir', stackDir, '--json'], {
          env: stackEnv,
          stdout: pairCodeIo.stdoutFn,
          stderr: pairCodeIo.stderrFn,
        }),
        0,
        pairCodeIo.stderr,
      );
      const minted = JSON.parse(pairCodeIo.stdout.trim()) as { ok: boolean; code: string; loopbackOnly?: boolean; pairCommand: string | null };
      assert.equal(minted.ok, true);
      assert.match(minted.code, /^lp_/);
      assert.equal(minted.loopbackOnly, true);
      assert.equal(minted.pairCommand, null);

      const listIo = captureIo();
      assert.equal(
        await runLeafNodeCli(['list', '--config-dir', stackDir, '--json'], {
          env: stackEnv,
          stdout: listIo.stdoutFn,
          stderr: listIo.stderrFn,
        }),
        0,
        listIo.stderr,
      );
      const listed = JSON.parse(listIo.stdout.trim()) as { ok: boolean; nodes: unknown[] };
      assert.equal(listed.ok, true);
      assert.ok(Array.isArray(listed.nodes));
    } finally {
      await stack.stop('TEST_CLEANUP');
    }
  });
  });
});
