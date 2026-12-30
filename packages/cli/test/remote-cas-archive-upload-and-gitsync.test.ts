import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import { preservePinnedNodeBinInPath } from '../../../apps/desktop/src/ipc-transport.ts';
import { GatewayServer } from '../../gateway/src/index.ts';
import { resolveLaunchCommand } from '../../harness/src/spawner/local-spawner.ts';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import {
  CasHttpBlobSyncAdapter,
  LocalCasBlobStore,
  RuntimeDriverRegistry,
  captureGitWorkspaceBefore,
  collectDeliverables,
  collectGitWorkspaceChanges,
  computeSha256,
  generateNodeEd25519Keypair,
  hydrateGitSyncWorkspace,
  normalizeExtractedTreePermissionsSync,
  packageGitWorkspace,
  prepareWorkspaceApply,
  snapshotWorkspace,
  uploadWorkspaceChanges,
  type WorkspaceBinding,
} from '../../node/src/index.ts';
import { buildTarArchive, buildTarEntry } from '../../node/test/helpers/tar.ts';
import { PolicyStore, readPathEnv } from '../../platform/src/index.ts';
import { resolveWindowsDirectLaunch } from '../../platform/src/windows-shim.ts';
import { BoundaryClient } from '../../runner/src/index.ts';
import { InProcessKernelBridge } from '../src/in-process-bridge.ts';
import { deriveCasHttpSync } from '../src/node-daemon-remote.ts';
import { startNodeDaemon, type RunningNodeDaemon } from '../src/node-daemon.ts';
import { createDefaultRemoteCasTurnExecutor } from '../src/remote-cas-turn-executor.ts';
import { RemoteCasWorkspaceManager } from '../src/remote-cas-workspace-manager.ts';
import { waitForCondition } from './helpers/async.ts';
import { makeFakeDriver } from './helpers/stubs.ts';

interface ReverseProxyStats {
  missingBlocked401: number;
  casHead: number;
  casGet: number;
  casPut: number;
  wsUpgrades: number;
}

/**
 * Starts a local HTTP + WebSocket reverse proxy with forward-auth exemptions:
 * - Forwards `/ws/node` WebSocket upgrades to Gateway.
 * - Exempts ONLY `HEAD | GET | PUT ^/api/node/cas/[0-9a-f]{64}$` from proxy auth.
 * - Rejects `POST /api/node/cas/missing` (and any non-exempt `/api/*`) with `HTTP 401`.
 */
async function startForwardAuthReverseProxy(
  targetPort: number,
  opts?: { forcePutFailure?: { status: number; body: string } },
): Promise<{
  port: number;
  wsUrl: string;
  httpBaseUrl: string;
  stats: ReverseProxyStats;
  close: () => Promise<void>;
}> {
  const stats: ReverseProxyStats = {
    missingBlocked401: 0,
    casHead: 0,
    casGet: 0,
    casPut: 0,
    wsUpgrades: 0,
  };
  const sockets = new Set<net.Socket>();
  const singleCasPathRe = /^\/api\/node\/cas\/[0-9a-f]{64}$/;

  const server = http.createServer((req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const rawPath = (req.url ?? '/').split('?')[0] ?? '/';
    const isExemptSingleCas =
      (method === 'HEAD' || method === 'GET' || method === 'PUT') && singleCasPathRe.test(rawPath);

    if (!isExemptSingleCas) {
      if (rawPath === '/api/node/cas/missing') {
        stats.missingBlocked401 += 1;
      }
      req.resume();
      res.writeHead(401, {
        'Content-Type': 'text/html; charset=utf-8',
        'WWW-Authenticate': 'Basic realm="ForwardAuth"',
      });
      res.end('<html><body>401 Unauthorized - forward_auth</body></html>');
      return;
    }

    if (method === 'HEAD') stats.casHead += 1;
    else if (method === 'GET') stats.casGet += 1;
    else if (method === 'PUT') stats.casPut += 1;

    if (method === 'PUT' && opts?.forcePutFailure) {
      req.resume();
      res.writeHead(opts.forcePutFailure.status, {
        'Content-Type': 'application/json; charset=utf-8',
        Connection: 'close',
      });
      res.end(opts.forcePutFailure.body);
      return;
    }

    const upstreamReq = http.request(
      {
        host: '127.0.0.1',
        port: targetPort,
        method,
        path: req.url,
        headers: req.headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end(err.message);
    });
    req.pipe(upstreamReq);
  });

  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });

  server.on('upgrade', (req, clientSocket, head) => {
    stats.wsUpgrades += 1;
    sockets.add(clientSocket as net.Socket);
    const upstream = net.connect(targetPort, '127.0.0.1', () => {
      const headerLines = [`${req.method ?? 'GET'} ${req.url ?? '/ws/node'} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        headerLines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      upstream.write(`${headerLines.join('\r\n')}\r\n\r\n`);
      if (head.byteLength > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    sockets.add(upstream);
    const teardown = () => {
      upstream.destroy();
      clientSocket.destroy();
    };
    upstream.on('error', teardown);
    clientSocket.on('error', teardown);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    wsUrl: `ws://127.0.0.1:${port}/ws/node`,
    httpBaseUrl: `http://127.0.0.1:${port}`,
    stats,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const SAFE_PATH = process.env.PATH || '/usr/bin:/bin';

function cleanGitEnv(homeDir: string): NodeJS.ProcessEnv {
  return {
    PATH: SAFE_PATH,
    HOME: homeDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };
}

function git(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv): string {
  return execFileSync('git', [...args], { cwd, env, encoding: 'utf8' }).trim();
}

async function withPlatform<T>(platform: NodeJS.Platform, fn: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  assert.ok(descriptor, 'process.platform descriptor must exist');
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
}

describe('RemoteCasTurnExecutor streaming workspace tar validation', () => {
  it('validates .tar.gz workspace archives via streaming assertSafeTarArchiveSync.async (0 gunzipSync calls) and rejects streaming gzip bombs before tar extract', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-remote-cas-tar-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const dataDir = path.join(tmpDir, 'node-data');
    const blobStore = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas') });
    const workspaceManager = new RemoteCasWorkspaceManager(dataDir);

    let extractedContent = '';
    let driverCalls = 0;
    const registry = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req) {
        driverCalls += 1;
        extractedContent = fs.readFileSync(path.join(req.cwd ?? '', 'src/index.ts'), 'utf8');
        yield { type: 'completed', text: 'ok', runtimeId: 'codex', latencyMs: 1, timestamp: Date.now() };
      }),
    ]);

    const executor = createDefaultRemoteCasTurnExecutor({
      nodeId: 'node-tar-stream',
      dataDir,
      workspaceManager,
      capabilitiesConfigPath: false,
      runtimeDrivers: registry,
      env: {},
    });

    const validTarGz = zlib.gzipSync(
      buildTarArchive([
        buildTarEntry('src/index.ts', { typeflag: '0', content: Buffer.from('export const ok = 42;\n', 'utf8') }),
      ]),
    );
    const validTarSha = blobStore.putSync(validTarGz).sha256;
    const validManifestSha = blobStore.putSync(
      Buffer.from(JSON.stringify({ prompt: 'verify streaming tar', workspaceArchiveSha256: validTarSha }), 'utf8'),
    ).sha256;

    let gunzipSyncCalls = 0;
    const origGunzipSync = zlib.gunzipSync;
    zlib.gunzipSync = ((...args: Parameters<typeof zlib.gunzipSync>) => {
      gunzipSyncCalls += 1;
      return origGunzipSync(...args);
    }) as typeof zlib.gunzipSync;

    try {
      const okRes = await executor(
        {
          type: 'turn.assign',
          turnId: 't-tar-ok',
          leaseEpoch: 1,
          agentType: 'codex',
          actionScope: 'actor_turn: kind=worker actor=w-tar-ok',
          ts: Date.now(),
          timeoutMs: 15_000,
          inputManifestSha256: validManifestSha,
          blobRefs: [validManifestSha],
        },
        { actorId: 'w-tar-ok', sessionId: 's-1' },
        new AbortController().signal,
        blobStore,
      );
      assert.equal(okRes.outcome, 'ok', okRes.error);
      assert.equal(driverCalls, 1);
      assert.equal(extractedContent, 'export const ok = 42;\n');
      assert.equal(gunzipSyncCalls, 0, 'remote-cas workspace hydration must use async streaming gunzip, never gunzipSync');
    } finally {
      zlib.gunzipSync = origGunzipSync;
    }

    // Gzip bomb (> 32 MiB uncompressed, < 64 KiB compressed) must be rejected before driver or tar -x runs
    const bombGz = zlib.gzipSync(
      buildTarArchive([
        buildTarEntry('bomb.zero', { typeflag: '0', content: Buffer.alloc(36 * 1024 * 1024, 0) }),
      ]),
      { level: 9 },
    );
    assert.ok(bombGz.byteLength < 128 * 1024);
    const bombSha = blobStore.putSync(bombGz).sha256;
    const bombManifestSha = blobStore.putSync(
      Buffer.from(JSON.stringify({ prompt: 'should fail closed', workspaceArchiveSha256: bombSha }), 'utf8'),
    ).sha256;

    const bombRes = await executor(
      {
        type: 'turn.assign',
        turnId: 't-tar-bomb',
        leaseEpoch: 1,
        agentType: 'codex',
        actionScope: 'actor_turn: kind=worker actor=w-tar-bomb',
        ts: Date.now(),
        timeoutMs: 15_000,
        inputManifestSha256: bombManifestSha,
        blobRefs: [bombManifestSha],
      },
      { actorId: 'w-tar-bomb', sessionId: 's-2' },
      new AbortController().signal,
      blobStore,
    );
    assert.equal(bombRes.outcome, 'error');
    assert.match(bombRes.error ?? '', /limit|exceeds/i);
    assert.equal(driverCalls, 1, 'driver must never execute when streaming tar validator rejects gzip bomb');
  });

  it('rejects pre-existing on-disk symlinks and excessive tar entry counts before extraction and normalizes 0555/0444/0000 modes for multi-turn re-extraction and cleanup', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-remote-cas-tar-hardening-'));
    t.after(() => {
      normalizeExtractedTreePermissionsSync(tmpDir);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const dataDir = path.join(tmpDir, 'node-data');
    const blobStore = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas') });
    const workspaceManager = new RemoteCasWorkspaceManager(dataDir);

    let driverCalls = 0;
    const seenContents: string[] = [];
    const registry = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req) {
        driverCalls += 1;
        const cwd = req.cwd ?? '';
        const inner = fs.readFileSync(path.join(cwd, 'ro_dir/inner.txt'), 'utf8');
        const nested = fs.readFileSync(path.join(cwd, 'zero_dir/nested.txt'), 'utf8');
        seenContents.push(`${inner.trim()}|${nested.trim()}`);
        // Simulate a tool re-locking directory permissions during Turn 1
        if (driverCalls === 1 && process.platform !== 'win32') {
          fs.chmodSync(path.join(cwd, 'ro_dir/inner.txt'), 0o444);
          fs.chmodSync(path.join(cwd, 'ro_dir'), 0o555);
          fs.chmodSync(path.join(cwd, 'zero_dir'), 0o000);
        }
        yield { type: 'completed', text: `turn-${driverCalls}`, runtimeId: 'codex', latencyMs: 1, timestamp: Date.now() };
      }),
    ]);

    const executor = createDefaultRemoteCasTurnExecutor({
      nodeId: 'node-tar-hardening',
      dataDir,
      workspaceManager,
      capabilitiesConfigPath: false,
      runtimeDrivers: registry,
      env: {},
    });

    const runArchiveTurn = async (actorId: string, turnId: string, archiveBuf: Buffer) => {
      const archiveSha = blobStore.putSync(archiveBuf).sha256;
      const manifestSha = blobStore.putSync(
        Buffer.from(JSON.stringify({ prompt: `run ${turnId}`, workspaceArchiveSha256: archiveSha }), 'utf8'),
      ).sha256;
      return executor(
        {
          type: 'turn.assign',
          turnId,
          leaseEpoch: 1,
          agentType: 'codex',
          actionScope: `actor_turn: kind=worker actor=${actorId}`,
          ts: Date.now(),
          timeoutMs: 15_000,
          inputManifestSha256: manifestSha,
          blobRefs: [manifestSha],
        },
        { actorId, sessionId: `s-${actorId}` },
        new AbortController().signal,
        blobStore,
      );
    };

    // 1. Archive with 0555/0444/0000 modes extracts cleanly in Turn 1, survives re-extraction in Turn 2, and deletes without EACCES
    const roTarV1 = zlib.gzipSync(
      buildTarArchive([
        buildTarEntry('ro_dir/', { typeflag: '5', mode: 0o555 }),
        buildTarEntry('ro_dir/inner.txt', { typeflag: '0', mode: 0o444, content: Buffer.from('v1-inner\n') }),
        buildTarEntry('zero_dir/', { typeflag: '5', mode: 0o000 }),
        buildTarEntry('zero_dir/nested.txt', { typeflag: '0', mode: 0o000, content: Buffer.from('v1-nested\n') }),
        buildTarEntry('exec.sh', { typeflag: '0', mode: 0o555, content: Buffer.from('#!/bin/sh\necho ok\n') }),
      ]),
    );
    const turn1Res = await runArchiveTurn('w-ro-modes', 't-ro-1', roTarV1);
    assert.equal(turn1Res.outcome, 'ok', turn1Res.error);
    assert.deepEqual(seenContents, ['v1-inner|v1-nested']);

    const roTarV2 = zlib.gzipSync(
      buildTarArchive([
        buildTarEntry('ro_dir/', { typeflag: '5', mode: 0o555 }),
        buildTarEntry('ro_dir/inner.txt', { typeflag: '0', mode: 0o444, content: Buffer.from('v2-inner\n') }),
        buildTarEntry('zero_dir/', { typeflag: '5', mode: 0o000 }),
        buildTarEntry('zero_dir/nested.txt', { typeflag: '0', mode: 0o000, content: Buffer.from('v2-nested\n') }),
      ]),
    );
    const turn2Res = await runArchiveTurn('w-ro-modes', 't-ro-2', roTarV2);
    assert.equal(turn2Res.outcome, 'ok', turn2Res.error);
    assert.deepEqual(seenContents, ['v1-inner|v1-nested', 'v2-inner|v2-nested']);

    const roWs = workspaceManager.acquireWorkspace('w-ro-modes', undefined, Date.now());
    const roWsDir = roWs.workspaceDir;
    roWs.release();
    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(path.join(roWsDir, 'ro_dir')).mode & 0o700, 0o700);
      assert.equal(fs.lstatSync(path.join(roWsDir, 'zero_dir')).mode & 0o700, 0o700);
      assert.equal(fs.lstatSync(path.join(roWsDir, 'exec.sh')).mode & 0o700, 0o700);
    }
    fs.rmSync(roWsDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(roWsDir), false);
    assert.equal(workspaceManager.cleanupWorkspace({ actorId: 'w-ro-modes' }), 1);

    // 2. Pre-existing symlink in persistent workspaceDir must reject benign tar before extraction or driver execution
    const outsideDir = path.join(tmpDir, 'outside-target');
    fs.mkdirSync(outsideDir, { recursive: true });
    const preAcq = workspaceManager.acquireWorkspace('w-pre-symlink', undefined, Date.now());
    const preWsDir = preAcq.workspaceDir;
    preAcq.release();
    fs.symlinkSync(outsideDir, path.join(preWsDir, 'sub'));

    const benignSubTar = zlib.gzipSync(
      buildTarArchive([
        buildTarEntry('sub/escape.txt', { typeflag: '0', content: Buffer.from('should-not-write') }),
      ]),
    );
    const preSymlinkRes = await runArchiveTurn('w-pre-symlink', 't-pre-symlink', benignSubTar);
    assert.equal(preSymlinkRes.outcome, 'error');
    assert.match(preSymlinkRes.error ?? '', /pre-existing symlink/i);
    assert.equal(fs.existsSync(path.join(outsideDir, 'escape.txt')), false, 'must never write outside workspaceDir');
    assert.equal(driverCalls, 2, 'driver must not run when pre-existing symlink is detected');

    // 3. Archive exceeding remote workspace maxEntries (32,768) zero-byte entries must fail fast on entry count before extract/driver
    const manyEntries: Buffer[] = [];
    for (let i = 0; i < 32_769; i += 1) {
      manyEntries.push(buildTarEntry(`z/e${i}`, { typeflag: '0' }));
    }
    const manyEntriesGz = zlib.gzipSync(buildTarArchive(manyEntries), { level: 9 });
    const manyEntriesRes = await runArchiveTurn('w-many-entries', 't-many-entries', manyEntriesGz);
    assert.equal(manyEntriesRes.outcome, 'error');
    assert.match(manyEntriesRes.error ?? '', /entry count/i);
    assert.equal(driverCalls, 2, 'driver must not run when archive exceeds maxEntries');
  });
});

describe('remote-cas workspace artifact upload behind reverse-proxy & failure observability', () => {
  it('completes LeafSig Mac remote-cas turns creating Cargo.lock behind a reverse proxy returning 401 on POST /api/node/cas/missing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-cas-proxy-loopback-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    const policyFilePath = path.join(dir, 'policy.json');
    const nodeDataDir = path.join(dir, 'mac-node-data');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(nodeDataDir, { recursive: true });

    const policyStore = new PolicyStore({ policyFilePath, env: {} });
    policyStore.update(
      { runtimePolicy: { nodeDispatch: { mode: 'active', fallbackDelayMs: 5_000 } } },
      { actorId: 'root' },
    );

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      policyFilePath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      env: {},
      authToken: null,
    });
    await kernel.start();

    const gateway = new GatewayServer({
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      policyFilePath,
      host: '127.0.0.1',
      port: 0,
      buildId: 'test-cas-upload-mac-cargo-lock',
      bridge: new InProcessKernelBridge(kernel),
      requireAuth: false,
      autoDiscoverPlugins: false,
      nodeTurnDispatcher: { tickMs: 40, syncPollMs: 25 },
      env: {},
    });
    const gwAddr = await gateway.start();
    const gwBaseUrl = `http://127.0.0.1:${gwAddr.port}`;
    const proxy = await startForwardAuthReverseProxy(gwAddr.port);
    const adminClient = new BoundaryClient(socketPath, { env: {}, authToken: null });
    await adminClient.connect();

    // Pair real LeafSig Ed25519 Mac node
    const macNodeId = 'macbook-pro.local-node01';
    const pairStart = (await (
      await fetch(`${gwBaseUrl}/api/nodes/pair/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceLabel: 'MacBook-Pro', ttlMs: 60_000 }),
      })
    ).json()) as { code: string };
    const kp = generateNodeEd25519Keypair();
    const pairExch = await fetch(`${gwBaseUrl}/api/nodes/pair/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: pairStart.code,
        publicKeyPem: kp.publicKeyPem,
        nodeId: macNodeId,
        os: 'darwin',
        arch: 'arm64',
      }),
    });
    assert.equal(pairExch.status, 200);

    const controlCas = new LocalCasBlobStore({ rootDir: tracesDir });
    const cargoTomlBytes = Buffer.from('[package]\nname = "leaf-desktop"\nversion = "0.1.0"\n', 'utf8');
    const cargoTomlSha = controlCas.putSync(cargoTomlBytes).sha256;
    const manifestSha = controlCas.putSync(
      Buffer.from(
        JSON.stringify({
          prompt: 'Run cargo check and diagnose workspace',
          files: [{ path: 'Cargo.toml', sha256: cargoTomlSha }],
          timeoutMs: 15_000,
        }),
        'utf8',
      ),
    ).sha256;

    const cargoLockTurn1 = Buffer.from(
      '# This file is automatically @generated by Cargo.\nversion = 4\n\n[[package]]\nname = "leaf-desktop"\nversion = "0.1.0"\n',
      'utf8',
    );
    const cargoLockTurn1Sha = computeSha256(cargoLockTurn1);
    const cargoLockTurn2 = Buffer.from(`${cargoLockTurn1.toString('utf8')}# updated turn 2\n`, 'utf8');
    const cargoLockTurn2Sha = computeSha256(cargoLockTurn2);
    let turnRuns = 0;

    const registry = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req) {
        turnRuns += 1;
        const cwd = req.cwd ?? '';
        if (turnRuns === 1) {
          fs.writeFileSync(path.join(cwd, 'Cargo.lock'), cargoLockTurn1);
        } else {
          fs.writeFileSync(path.join(cwd, 'Cargo.lock'), cargoLockTurn2);
          fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
          fs.writeFileSync(path.join(cwd, 'src/lib.rs'), 'pub fn ok() -> bool { true }\n');
        }
        yield { type: 'started', runtimeId: 'codex', model: req.model, timestamp: Date.now() };
        yield {
          type: 'completed',
          text: `cargo check succeeded on run ${turnRuns}`,
          runtimeId: 'codex',
          model: req.model,
          latencyMs: 10,
          timestamp: Date.now(),
        };
      }),
    ]);

    let daemon: RunningNodeDaemon | null = null;
    try {
      await adminClient.request({
        op: 'actor.upsert',
        actor: { id: 'coordinator', kind: 'root', name: 'Master', status: 'idle', workDir: dir },
      });
      await adminClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-mac-1',
          parentId: 'coordinator',
          kind: 'worker',
          name: 'Mac Rust Checker',
          status: 'idle',
          model: 'codex-cli/gpt-5',
          workDir: dir,
        },
      });

      // Connect daemon THROUGH the forward-auth reverse proxy using LeafSig credentials!
      daemon = await startNodeDaemon({
        nodeId: macNodeId,
        url: proxy.wsUrl,
        privateKeyPem: kp.privateKeyPem,
        mode: 'remote-cas',
        placement: 'desktop',
        dataDir: nodeDataDir,
        platform: 'darwin',
        arch: 'arm64',
        runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        explicitAgents: true,
        capabilitiesConfigPath: path.join(nodeDataDir, 'missing-cap.json'),
        remoteTurnRuntimeDrivers: registry,
        emitLogs: false,
        env: {},
      });

      // Turn 1: generates Cargo.lock -> POST /api/node/cas/missing gets 401 from reverse proxy ->
      // automatically falls back to HEAD + PUT /api/node/cas/:sha256 -> succeeds on first run!
      const post1 = await adminClient.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-mac-1',
          senderId: 'root',
          kind: 'message',
          readUrgency: 'now',
          payload: {
            text: 'run cargo check turn 1',
            requiredCapabilities: ['darwin-arm64'],
            sandboxMode: 'workspace_write',
            blobRefs: [manifestSha, cargoTomlSha],
            inputManifestSha256: manifestSha,
          },
        },
      });
      const drained = (seq: number) =>
        db.raw.prepare('SELECT drained_at FROM inbox WHERE seq=?').get(seq)?.drained_at;
      await waitForCondition(() => drained(post1.inboxSeq) != null);

      const results1 = gateway.listNodeTurnResults({ actorId: 'worker-mac-1' });
      assert.equal(results1.length, 1);
      assert.equal(results1[0]!.outcome, 'ok');
      assert.equal(results1[0]!.error, undefined);
      assert.equal(turnRuns, 1, 'must complete on the very first turn execution without retry waste');
      assert.equal(proxy.stats.missingBlocked401, 1, 'reverse proxy blocked initial POST /api/node/cas/missing with 401');
      assert.ok(proxy.stats.casHead >= 2, 'fallback must probe digests via HEAD /api/node/cas/:sha256');
      assert.equal(proxy.stats.casPut, 2, 'must PUT Cargo.lock + outputSha256 via LeafSig');
      assert.deepEqual(controlCas.getSync(cargoLockTurn1Sha)?.data, cargoLockTurn1);

      // Turn 2: modifies Cargo.lock + adds src/lib.rs -> batchProbeUnsupported cached, 0 further 401 POSTs!
      const manifest2Sha = controlCas.putSync(
        Buffer.from(JSON.stringify({ prompt: 'Run cargo check turn 2', files: [], timeoutMs: 15_000 }), 'utf8'),
      ).sha256;
      const post2 = await adminClient.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-mac-1',
          senderId: 'root',
          kind: 'message',
          readUrgency: 'now',
          payload: {
            text: 'run cargo check turn 2',
            requiredCapabilities: ['darwin-arm64'],
            sandboxMode: 'workspace_write',
            blobRefs: [manifest2Sha],
            inputManifestSha256: manifest2Sha,
          },
        },
      });
      await waitForCondition(() => drained(post2.inboxSeq) != null);
      assert.equal(turnRuns, 2);
      assert.equal(
        proxy.stats.missingBlocked401,
        1,
        'cached batchProbeUnsupported must avoid repeating 401 POST /api/node/cas/missing on subsequent turns',
      );
      assert.deepEqual(controlCas.getSync(cargoLockTurn2Sha)?.data, cargoLockTurn2);
    } finally {
      await daemon?.stop('test_cleanup').catch(() => {});
      await proxy.close().catch(() => {});
      await adminClient.close().catch(() => {});
      await gateway.close().catch(() => {});
      await kernel.close().catch(() => {});
      try {
        db.close();
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('surfaces concise HTTP status/error code while redacting secrets on real loopback PUT failure (deferUpload=true & deferUpload=false) and hardens deriveCasHttpSync', async () => {
    const leakedSecret = 'sk-proj-' + 'leakedUpstreamProxyToken9876543210abcdef';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-cas-upload-err-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    const policyFilePath = path.join(dir, 'policy.json');
    const nodeDataDir = path.join(dir, 'node-data');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(nodeDataDir, { recursive: true });

    // 1. Verify deriveCasHttpSync credential/URL hygiene
    assert.equal(deriveCasHttpSync('wss://console.example.test/ws/node', 'node-1', '   ', '   '), undefined);
    assert.equal(
      deriveCasHttpSync('wss://console.example.test/ws/node', '   ', generateNodeEd25519Keypair().privateKeyPem, undefined),
      undefined,
    );
    assert.ok(deriveCasHttpSync('https://console.example.test/ws/node/', 'node-1', undefined, 'tok-valid'));

    const policyStore = new PolicyStore({ policyFilePath, env: {} });
    policyStore.update(
      { runtimePolicy: { nodeDispatch: { mode: 'active', fallbackDelayMs: 5_000 } } },
      { actorId: 'root' },
    );
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      policyFilePath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      env: {},
      authToken: null,
    });
    await kernel.start();

    const nodeSecret = 'tok-cas-observability';
    const gateway = new GatewayServer({
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      policyFilePath,
      host: '127.0.0.1',
      port: 0,
      buildId: 'test-cas-err-observability',
      bridge: new InProcessKernelBridge(kernel),
      requireAuth: false,
      autoDiscoverPlugins: false,
      nodeTokens: { 'mac-err-node': nodeSecret },
      nodeTurnDispatcher: { tickMs: 40, syncPollMs: 25 },
      env: {},
    });
    const gwAddr = await gateway.start();
    const proxy = await startForwardAuthReverseProxy(gwAddr.port, {
      forcePutFailure: {
        status: 507,
        body: JSON.stringify({
          ok: false,
          error: {
            code: 'CAS_QUOTA_EXCEEDED',
            message: `Node CAS upload quota exceeded (debug auth=Bearer ${leakedSecret})`,
          },
        }),
      },
    });
    const adminClient = new BoundaryClient(socketPath, { env: {}, authToken: null });
    await adminClient.connect();

    const controlCas = new LocalCasBlobStore({ rootDir: tracesDir });
    const manifestSha = controlCas.putSync(
      Buffer.from(JSON.stringify({ prompt: 'Generate Cargo.lock', files: [], timeoutMs: 15_000 }), 'utf8'),
    ).sha256;
    const lockBytes = Buffer.from('version = 4\n', 'utf8');
    const lockSha = computeSha256(lockBytes);

    let daemon: RunningNodeDaemon | null = null;
    try {
      // 2. Direct deferUpload=false path (`uploadWorkspaceChanges` & `collectDeliverables`) over real HTTP proxy
      const directWorkspace = path.join(dir, 'direct-ws');
      const directDeliverables = path.join(dir, 'direct-deliv');
      fs.mkdirSync(directWorkspace, { recursive: true });
      fs.mkdirSync(directDeliverables, { recursive: true });
      const before = snapshotWorkspace(directWorkspace);
      fs.writeFileSync(path.join(directWorkspace, 'Cargo.lock'), lockBytes);
      fs.writeFileSync(path.join(directDeliverables, 'report.html'), '<p>done</p>');
      const reportSha = computeSha256(Buffer.from('<p>done</p>'));

      const directStore = new LocalCasBlobStore({
        rootDir: path.join(dir, 'direct-cas'),
        remoteSync: new CasHttpBlobSyncAdapter({
          baseUrl: proxy.httpBaseUrl,
          nodeId: 'mac-err-node',
          authToken: nodeSecret,
        }),
      });
      await assert.rejects(
        () => uploadWorkspaceChanges(directWorkspace, before, directStore, new AbortController().signal, false),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(
            err.message,
            new RegExp(`^remote_cas_artifact_upload_failed:${lockSha}: HTTP PUT 507 \\(CAS_QUOTA_EXCEEDED:`),
          );
          assert.equal(err.message.includes(leakedSecret), false, 'must redact secret from uploadWorkspaceChanges error');
          return true;
        },
      );
      await assert.rejects(
        () => collectDeliverables(directDeliverables, directStore, new AbortController().signal, false),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(
            err.message,
            new RegExp(`^remote_cas_deliverable_upload_failed:${reportSha}: HTTP PUT 507 \\(CAS_QUOTA_EXCEEDED:`),
          );
          assert.equal(err.message.includes(leakedSecret), false, 'must redact secret from collectDeliverables error');
          return true;
        },
      );

      // 3. Live startNodeDaemon (`deferUpload=true` -> `NodeWssClient`) path over real HTTP+WS loopback
      const putsBeforeDaemon = proxy.stats.casPut;
      const registry = new RuntimeDriverRegistry([
        makeFakeDriver('codex', async function* (req) {
          fs.writeFileSync(path.join(req.cwd ?? '', 'Cargo.lock'), lockBytes);
          yield { type: 'started', runtimeId: 'codex', model: req.model, timestamp: Date.now() };
          yield {
            type: 'completed',
            text: 'done',
            runtimeId: 'codex',
            model: req.model,
            latencyMs: 5,
            timestamp: Date.now(),
          };
        }),
      ]);

      await adminClient.request({
        op: 'actor.upsert',
        actor: { id: 'coordinator', kind: 'root', name: 'Master', status: 'idle', workDir: dir },
      });
      await adminClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-mac-err',
          parentId: 'coordinator',
          kind: 'worker',
          name: 'Mac Quota Worker',
          status: 'idle',
          model: 'codex-cli/gpt-5',
          workDir: dir,
        },
      });
      daemon = await startNodeDaemon({
        nodeId: 'mac-err-node',
        url: proxy.wsUrl,
        token: nodeSecret,
        mode: 'remote-cas',
        placement: 'desktop',
        dataDir: nodeDataDir,
        platform: 'darwin',
        arch: 'arm64',
        runtimes: [{ agentType: 'codex', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
        explicitAgents: true,
        capabilitiesConfigPath: path.join(nodeDataDir, 'missing-cap.json'),
        remoteTurnRuntimeDrivers: registry,
        emitLogs: false,
        env: {},
      });

      await adminClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-mac-err',
          senderId: 'root',
          kind: 'message',
          readUrgency: 'now',
          payload: {
            text: 'trigger quota failure',
            requiredCapabilities: ['darwin-arm64'],
            sandboxMode: 'workspace_write',
            blobRefs: [manifestSha],
            inputManifestSha256: manifestSha,
          },
        },
      });

      const firstResult = () => gateway.listNodeTurnResults({ actorId: 'worker-mac-err' })[0];
      await waitForCondition(() => !!firstResult());
      assert.equal(firstResult()!.outcome, 'error');
      assert.match(
        firstResult()!.error ?? '',
        new RegExp(`^remote_cas_artifact_upload_failed:${lockSha}: HTTP PUT 507 \\(CAS_QUOTA_EXCEEDED:`),
      );
      assert.equal(firstResult()!.error!.includes(leakedSecret), false, 'Gateway receipt error must never leak secrets');
      // Verify deterministic 507 failed fast (1 PUT per turn attempt, not 6 retries * 3 attempts = 18 PUTs)
      await waitForCondition(
        () => db.raw.prepare("SELECT status FROM actors WHERE id='worker-mac-err'").get()?.status === 'held',
      );
      assert.equal(proxy.stats.casPut - putsBeforeDaemon, 3, 'HTTP 507 must fail fast without 5 per-attempt upload retries');
    } finally {
      await daemon?.stop('test_cleanup').catch(() => {});
      await proxy.close().catch(() => {});
      await adminClient.close().catch(() => {});
      await gateway.close().catch(() => {});
      await kernel.close().catch(() => {});
      try {
        db.close();
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Windows PATH case merging and Git-sync executable mode preservation', () => {
  it('merges PATH variants for discovery, launch, local spawning, and sidecar Node pinning', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-win-path-case-'));
    try {
      const emptyDir = path.join(root, 'empty');
      const binDir = path.join(root, 'bin');
      fs.mkdirSync(emptyDir);
      fs.mkdirSync(binDir);
      const codex = path.join(binDir, 'codex.exe');
      const claude = path.join(binDir, 'claude.cmd');
      const claudeJs = path.join(binDir, 'claude.js');
      fs.writeFileSync(codex, 'MZ codex\n');
      fs.writeFileSync(claudeJs, 'console.log("ok");\n');
      fs.writeFileSync(claude, '@echo off\r\n"%~dp0\\claude.js" %*\r\n');

      for (const env of [
        { PATH: emptyDir, Path: binDir },
        { Path: binDir, PATH: emptyDir },
      ] satisfies NodeJS.ProcessEnv[]) {
        assert.equal(readPathEnv(env, 'win32'), `${emptyDir};${binDir}`);
        assert.equal(
          resolveWindowsDirectLaunch('codex.exe', [], { platform: 'win32', env }).bin,
          codex,
        );
        const claudeLaunch = resolveWindowsDirectLaunch('claude', ['--version'], { platform: 'win32', env });
        assert.equal(claudeLaunch.bin, process.execPath);
        assert.deepEqual(claudeLaunch.args, [claudeJs, '--version']);

        const localLaunch = resolveLaunchCommand('codex.exe', [], env, 'win32');
        assert.equal(localLaunch.command, codex);
        const sidecarEnv = preservePinnedNodeBinInPath(
          { ...env, LEAF_ENV_HYDRATED: '1', LEAF_NODE_BIN: path.join(root, 'node', 'node.exe') },
          'win32',
        );
        assert.equal(sidecarEnv.Path, undefined);
        const normalizedPath = (sidecarEnv.PATH ?? '').replaceAll('\\', '/').toLowerCase();
        assert.ok(normalizedPath.includes(`${root.replaceAll('\\', '/').toLowerCase()}/node`));
        assert.ok(normalizedPath.includes(emptyDir.replaceAll('\\', '/').toLowerCase()));
        assert.ok(normalizedPath.includes(binDir.replaceAll('\\', '/').toLowerCase()));
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  for (const action of ['deleted', 'modified'] as const) {
    it(`keeps Git tree executable baseline for a Windows worker ${action}`, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `leaf-gitsync-mode-${action}-`));
      const home = path.join(root, 'home');
      const remote = path.join(root, 'remote');
      const turnDir = path.join(root, 'turn');
      fs.mkdirSync(home);
      fs.mkdirSync(remote);
      fs.mkdirSync(turnDir);
      const env = cleanGitEnv(home);
      const script = path.join(root, 'script.sh');
      const executableScript = path.join(root, 'exec.sh');
      try {
        git(root, ['init', '-q', '-b', 'main'], env);
        git(root, ['config', 'user.email', 'test@example.invalid'], env);
        git(root, ['config', 'user.name', 'Leaf Test'], env);
        fs.writeFileSync(script, '#!/bin/sh\necho v1\n', { mode: 0o644 });
        fs.writeFileSync(executableScript, '#!/bin/sh\necho executable-v1\n', { mode: 0o755 });
        git(root, ['add', 'script.sh', 'exec.sh'], env);
        git(root, ['commit', '-q', '-m', 'init'], env);

        const cas = new LocalCasBlobStore({ rootDir: path.join(root, 'cas') });
        const store = { cas, excluded: [] };
        const packaged = await packageGitWorkspace(store, root);
        assert.ok(packaged);
        const manifest = cas.putSync(JSON.stringify({ gitSync: packaged.gitSync })).sha256;
        const binding: WorkspaceBinding = {
          ...packaged.binding,
          manifest,
          gitSync: packaged.gitSync,
        };

        const signal = new AbortController().signal;
        let artifacts;
        await withPlatform('win32', async () => {
          await hydrateGitSyncWorkspace({
            workspaceDir: remote,
            turnDir,
            gitSync: packaged.gitSync,
            blobBuffers: new Map(),
            blobStore: cas,
            signal,
          });
          const before = await captureGitWorkspaceBefore(remote, signal, packaged.gitSync.checkoutEol);
          if (action === 'deleted') {
            fs.unlinkSync(path.join(remote, 'script.sh'));
            fs.unlinkSync(path.join(remote, 'exec.sh'));
          } else {
            fs.writeFileSync(path.join(remote, 'script.sh'), '#!/bin/sh\necho v2\n');
            fs.writeFileSync(path.join(remote, 'exec.sh'), '#!/bin/sh\necho executable-v2\n');
          }
          artifacts = (await collectGitWorkspaceChanges(remote, before, cas, signal, true)).artifacts;
        });

        assert.equal(artifacts?.length, 2);
        const scriptArtifact = artifacts?.find((artifact) => artifact.path === 'script.sh');
        const executableArtifact = artifacts?.find((artifact) => artifact.path === 'exec.sh');
        assert.equal(scriptArtifact?.baseExecutable, false);
        assert.equal(executableArtifact?.baseExecutable, true);
        assert.equal(scriptArtifact?.action, action);
        assert.equal(executableArtifact?.action, action);
        if (action === 'modified') {
          assert.equal(scriptArtifact?.executable, undefined);
          assert.equal(executableArtifact?.executable, undefined);
        }

        fs.chmodSync(script, 0o755);
        const outputSha256 = cas.putSync(
          JSON.stringify({
            schemaVersion: 1,
            turnId: `t-${action}`,
            actorId: 'actor-test',
            nodeId: 'node-test',
            inputBlobRefs: [manifest],
            artifacts,
          }),
        ).sha256;
        await assert.rejects(
          prepareWorkspaceApply(store, binding, {
            turnId: `t-${action}`,
            actorId: 'actor-test',
            nodeId: 'node-test',
            outcome: 'ok',
            outputSha256,
            completedAt: Date.now(),
          }),
          /remote_cas_workspace_conflict:script\.sh/,
        );
        assert.equal((fs.statSync(script).mode & 0o111) !== 0, true);
        assert.equal(computeSha256(fs.readFileSync(script)), computeSha256(Buffer.from('#!/bin/sh\necho v1\n')));
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
