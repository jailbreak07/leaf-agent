import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { createExecdDaemon, verifyAuthTokenConstantTime } from '../../execd/src/index.ts';
import { startGateway, type CliOnboardingActionJob } from '../../gateway/src/index.ts';
import {
  isWindowsNamedPipe,
  normalizeWindowsNamedPipe,
  readRuntimeStateSnapshotSync,
  resolveShortPosixSocketPath,
} from '../../platform/src/index.ts';
import {
  PersistentWorkerLifecycleManager,
  type PersistentCliSessionHandle,
} from '../../runner/src/index.ts';
import { runLeafStatusCli, type LeafStatusReport } from '../src/local-lifecycle.ts';
import { readLocalInlineRuntimeState } from '../src/local-runtime-state.ts';
import { startLeafStack as startSupervisorStack } from '../src/supervisor.ts';
import { startLeafStack } from '../src/up.ts';
import { waitForValue } from './helpers/async.ts';
import { captureIo } from './helpers/stdio.ts';

function makeExecdEndpoint(dir: string, name = 'execd.sock'): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\leaf-reauth-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }
  const canonical = path.join(dir, name);
  return resolveShortPosixSocketPath({
    canonical,
    shortPrefix: 'e',
    reserveSiblingTemp: true,
  }).address;
}

function installFastCodexLoginStub(binDir: string): void {
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    fs.writeFileSync(
      path.join(binDir, 'codex.cmd'),
      '@echo off\r\necho Logged in successfully\r\nexit /b 0\r\n',
      'utf8',
    );
  } else {
    fs.writeFileSync(
      path.join(binDir, 'codex'),
      '#!/bin/sh\necho "Logged in successfully"\nexit 0\n',
      { mode: 0o755 },
    );
  }
}

interface RecordedExecdRpc {
  readonly method: string;
  readonly hasToken: boolean;
  readonly authOk: boolean;
  readonly runtimeId: string | null;
  readonly provider: string | null;
}

async function startInspectingExecdServer(
  t: TestContext,
  socketPath: string,
  expectedToken: string,
  evictedImmediate = 1,
): Promise<{ readonly rpcs: RecordedExecdRpc[]; close: () => Promise<void> }> {
  const rpcs: RecordedExecdRpc[] = [];
  const listenTarget = isWindowsNamedPipe(socketPath)
    ? normalizeWindowsNamedPipe(socketPath)
    : socketPath;
  if (!isWindowsNamedPipe(listenTarget)) {
    fs.rmSync(listenTarget, { force: true });
  }
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
        if (!line) continue;
        let req: Record<string, unknown>;
        try {
          req = JSON.parse(line) as Record<string, unknown>;
        } catch {
          sock.write(`${JSON.stringify({ id: 'unknown', ok: false, error: { code: 'INVALID_JSON', message: 'Invalid JSON' } })}\n`);
          continue;
        }
        const id = typeof req.id === 'string' && req.id ? req.id : 'unknown';
        const method =
          typeof req.method === 'string'
            ? req.method
            : typeof req.op === 'string'
              ? req.op
              : '';
        const token = typeof req.token === 'string' ? req.token : undefined;
        const hasToken = Boolean(token && token.length > 0);
        const authOk = verifyAuthTokenConstantTime(token, expectedToken);
        const params =
          req.params && typeof req.params === 'object' && !Array.isArray(req.params)
            ? (req.params as Record<string, unknown>)
            : {};
        rpcs.push({
          method,
          hasToken,
          authOk,
          runtimeId: typeof params.runtimeId === 'string' ? params.runtimeId : null,
          provider: typeof params.provider === 'string' ? params.provider : null,
        });
        if (!authOk) {
          sock.write(
            `${JSON.stringify({
              id,
              ok: false,
              error: { code: 'UNAUTHORIZED', message: 'Invalid or missing execd auth token' },
            })}\n`,
          );
          continue;
        }
        if (method === 'delegate.evict_runtime') {
          const runtimeId = typeof params.runtimeId === 'string' ? params.runtimeId : '';
          sock.write(
            `${JSON.stringify({
              id,
              ok: true,
              result: {
                runtimeId,
                evictedImmediate,
                markedInUse: 0,
                total: evictedImmediate,
              },
            })}\n`,
          );
          continue;
        }
        if (method === 'ping') {
          sock.write(`${JSON.stringify({ id, ok: true, result: { ok: true, pid: process.pid } })}\n`);
          continue;
        }
        sock.write(
          `${JSON.stringify({
            id,
            ok: false,
            error: { code: 'UNKNOWN_METHOD', message: `Unknown method: ${method}` },
          })}\n`,
        );
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenTarget, () => resolve());
  });

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const s of sockets) s.destroy();
    sockets.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (!isWindowsNamedPipe(listenTarget)) {
      fs.rmSync(listenTarget, { force: true });
    }
  };
  t.after(close);
  return { rpcs, close };
}

async function triggerAndAwaitSlotReauth(
  gatewayBaseUrl: string,
  nodeId: string,
  slotId: string,
): Promise<CliOnboardingActionJob> {
  const startRes = await fetch(
    `${gatewayBaseUrl}/api/runtime-pools/${encodeURIComponent(nodeId)}/${encodeURIComponent(slotId)}/reauth`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    },
  );
  const startText = await startRes.text();
  assert.equal(startRes.status, 200, `Expected 200 starting reauth, got ${startRes.status}: ${startText}`);
  const startBody = JSON.parse(startText) as { ok: boolean; job: CliOnboardingActionJob };
  assert.equal(startBody.ok, true);

  return await waitForValue(async () => {
    const pollRes = await fetch(
      `${gatewayBaseUrl}/api/runtime-pools/reauth/${encodeURIComponent(startBody.job.jobId)}`,
    );
    assert.equal(pollRes.status, 200);
    const pollBody = (await pollRes.json()) as { ok: boolean; job: CliOnboardingActionJob };
    if (
      pollBody.job.status === 'succeeded' ||
      pollBody.job.status === 'failed' ||
      pollBody.job.status === 'cancelled'
    ) {
      return pollBody.job;
    }
    return null;
  }, 10_000);
}

describe('multi-process supervisor recovery state', () => {
  it('clears runners.recovering after a respawn is ready', async (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX runner SIGKILL regression');
      return;
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sup-recovery-'));
    const dataDir = path.join(tmp, 'data');
    const isolated = path.join(tmp, 'isolated');
    fs.mkdirSync(isolated, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: path.join(tmp, 'home'),
      LEAF_DATA_DIR: dataDir,
      LEAF_STATE_DB: path.join(isolated, 'state.db'),
      LEAF_TRACES_DIR: path.join(isolated, 'traces'),
      LEAF_KERNEL_SOCK: path.join(isolated, 'kernel.sock'),
      LEAF_KERNEL_SOCKET: path.join(isolated, 'kernel.socket'),
      LEAF_MODE: 'local',
      LEAF_PROCESS_MODEL: 'multi',
      LEAF_REQUIRE_AUTH: '0',
      LEAF_MODEL_PROVIDER: 'mock',
      LEAF_CONSOLE_DIST_DIR: 'none',
      LEAF_TEST_FAST_SQLITE: '1',
      LEAF_RUNNER_RESTART_BASE_MS: '40',
      LEAF_RUNNER_RESTART_MAX_MS: '120',
      LEAF_RUNNER_RESTART_MAX_ATTEMPTS: '3',
      LEAF_RUNNER_RESTART_WINDOW_MS: '15000',
    };
    fs.mkdirSync(env.HOME!, { recursive: true });

    const stack = await startSupervisorStack(
      {
        mode: 'local',
        processModel: 'multi',
        dataDir,
        stateDbPath: env.LEAF_STATE_DB,
        tracesDir: env.LEAF_TRACES_DIR,
        socketPath: env.LEAF_KERNEL_SOCK,
        gatewayHost: '127.0.0.1',
        gatewayPort: 0,
        runnerCount: 1,
        runnerPollMs: 25,
        startupTimeoutMs: 15_000,
        shutdownTimeoutMs: 5_000,
      },
      env,
    );
    t.after(async () => {
      await stack.stop().catch(() => {});
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const initial = readLocalInlineRuntimeState(dataDir);
    assert.equal(initial?.runners?.recovering, false);

    const firstPid = stack.ready.runners[0]?.pid;
    assert.ok(firstPid && firstPid > 0);
    process.kill(firstPid, 'SIGKILL');

    const secondPid = await waitForValue(async () => {
      const pid = stack.ready.runners[0]?.pid;
      return pid && pid !== firstPid ? pid : null;
    }, 10_000);
    assert.notEqual(secondPid, firstPid);

    const recovered = await waitForValue(() => {
      const state = readLocalInlineRuntimeState(dataDir)?.runners;
      return state &&
        state.active === 1 &&
        state.degraded === false &&
        state.recovering === false &&
        state.nextRecoveryAt === null
        ? state
        : null;
    }, 10_000);
    assert.equal(recovered.recovering, false);
    assert.equal(recovered.nextRecoveryAt, null);

    const statusIo = captureIo();
    const statusCode = await runLeafStatusCli(['--data-dir', dataDir, '--json'], {
      stdout: statusIo.stdoutFn,
      stderr: statusIo.stderrFn,
      env,
    });
    assert.equal(statusCode, 0, statusIo.stderr);
    const status = JSON.parse(statusIo.stdout) as LeafStatusReport;
    assert.equal(status.runners?.recovering, false);

    const healthResponse = await fetch(`${stack.ready.gateway.url}/healthz`);
    assert.equal(healthResponse.status, 200);
    const health = (await healthResponse.json()) as {
      runners?: { recovering?: boolean };
    };
    assert.equal(health.runners?.recovering, false);
  });
});

describe('multi-process Gateway reauth warm-process eviction & local-inline customEnv execd auth token', () => {
  it('evicts warm delegate sessions in real ExecdDaemon and advances runner reauthEpoch in 4-daemon multi-process mode', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-reauth-multi-e2e-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const prevAmbientToken = process.env.LEAF_EXECD_AUTH_TOKEN;
    delete process.env.LEAF_EXECD_AUTH_TOKEN;
    t.after(() => {
      if (prevAmbientToken === undefined) delete process.env.LEAF_EXECD_AUTH_TOKEN;
      else process.env.LEAF_EXECD_AUTH_TOKEN = prevAmbientToken;
    });

    const dataDir = path.join(tmp, 'data');
    const homeDir = path.join(tmp, 'home');
    const binDir = path.join(tmp, 'bin');
    const seed1 = path.join(tmp, 'seeds', 'codex-slot-1');
    const seed2 = path.join(tmp, 'seeds', 'codex-slot-2');
    const wtDir = path.join(tmp, 'wt');
    for (const d of [dataDir, homeDir, seed1, seed2, wtDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    installFastCodexLoginStub(binDir);

    const poolsFile = path.join(tmp, 'slot-pools.json');
    fs.writeFileSync(
      poolsFile,
      JSON.stringify({
        pools: {
          codex: {
            slots: [
              { id: 'codex-slot-1', seedHomeDir: seed1, enabled: true },
              { id: 'codex-slot-2', seedHomeDir: seed2, enabled: true },
            ],
          },
        },
      }),
      'utf8',
    );

    // Pre-existing runtime-state.json where only claude pool was flushed by Runner earlier
    const now = Date.now();
    fs.writeFileSync(
      path.join(dataDir, 'runtime-state.json'),
      JSON.stringify({
        version: 1,
        stateRevision: 1,
        updatedAt: now - 1_000,
        pools: { claude: ['claude-slot-1'] },
        runtimes: {},
      }),
      'utf8',
    );

    const execdSock = makeExecdEndpoint(tmp, 'execd.sock');
    const execdToken = 'reauth-real-execd-secret-token';
    const execdDaemon = createExecdDaemon({
      socketPath: execdSock,
      authToken: execdToken,
      sandboxMode: 'local',
      worktreeGc: false,
      env: {
        HOME: homeDir,
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
        LEAF_DATA_DIR: dataDir,
        LEAF_EXECD_SOCK: execdSock,
        LEAF_EXECD_AUTH_TOKEN: execdToken,
      },
      log: () => {},
    });
    await execdDaemon.start();
    t.after(async () => {
      await execdDaemon.close().catch(() => {});
    });

    let sealedSlot1Idle = 0;
    let sealedSlot1InUse = 0;
    let sealedSlot2Idle = 0;
    const makePoolKey = (actorId: string, runtimeId: string) =>
      JSON.stringify([actorId, 'codex', runtimeId, wtDir, wtDir, 'local', '', '', 'headless', 'codex']);
    const makePoolEntry = (actorId: string, runtimeId: string, onSeal: () => Promise<void>) => ({
      key: makePoolKey(actorId, runtimeId),
      actorId,
      provider: 'codex' as const,
      worktreeRoot: wtDir,
      cwd: wtDir,
      session: {
        isSealed: false,
        status: () => ({ value: { state: 'idle', activeBackgroundTasks: 0 } }),
        seal: onSeal,
      } as never,
      seededHome: null,
      persistedSessionWatermark: `wm-${actorId}`,
      lastUsedAt: Date.now(),
    });

    const pool = execdDaemon.delegateAdapter.persistentPool;
    await pool.retain(makePoolEntry('actor-idle-1', 'codex-slot-1', async () => { sealedSlot1Idle += 1; }));
    const inUseEntry = makePoolEntry('actor-inuse-1', 'codex-slot-1', async () => { sealedSlot1InUse += 1; });
    await pool.retain(inUseEntry);
    assert.equal(
      pool.checkoutReusable(inUseEntry.key, { persistedSessionWatermark: inUseEntry.persistedSessionWatermark }),
      inUseEntry,
    );
    await pool.retain(makePoolEntry('actor-idle-2', 'codex-slot-2', async () => { sealedSlot2Idle += 1; }));

    // Simulate a pre-reauth warm CLI session retained in a leaf-runner process
    const customEnv: NodeJS.ProcessEnv = {
      HOME: homeDir,
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      LEAF_NODE_ID: 'local',
      LEAF_DATA_DIR: dataDir,
      LEAF_STATE_DB: path.join(dataDir, 'state.db'),
      LEAF_TRACES_DIR: path.join(dataDir, 'traces'),
      LEAF_KERNEL_SOCK: path.join(dataDir, 'kernel.sock'),
      LEAF_EXECD_SOCK: execdSock,
      LEAF_EXECD_AUTH_TOKEN: execdToken,
      LEAF_SLOT_POOLS_FILE: poolsFile,
      LEAF_MODE: 'local',
      LEAF_PROCESS_MODEL: 'multi',
      LEAF_REQUIRE_AUTH: '0',
      LEAF_MODEL_PROVIDER: 'mock',
      LEAF_CONSOLE_DIST_DIR: 'none',
      LEAF_SKIP_CLI_AUTH_PROBE: '1',
      LEAF_TEST_FAST_SQLITE: '1',
    };

    const runnerLifecycle = new PersistentWorkerLifecycleManager({ env: customEnv });
    let oldRunnerHandleClosed = false;
    const preReauthHandle: PersistentCliSessionHandle = {
      driverId: 'codex',
      continuationKey: 'codex',
      runtimeId: 'codex-slot-1',
      worktreeRoot: wtDir,
      reauthEpoch: null,
      externalSessionId: 'sess-reauth-1',
      isExited: () => false,
      abortTurn: () => undefined,
      closeProcess: () => {
        oldRunnerHandleClosed = true;
      },
    };
    runnerLifecycle.beginTurn('actor-runner-1', {
      turnId: 't-pre',
      driverId: 'codex',
      continuationKey: 'codex',
      runtimeId: 'codex-slot-1',
      worktreeRoot: wtDir,
      reauthEpoch: null,
    });
    runnerLifecycle.attachSessionHandle('actor-runner-1', preReauthHandle, { turnId: 't-pre' });
    await runnerLifecycle.onTurnEnd('actor-runner-1', {
      turnId: 't-pre',
      sessionId: 'sess-reauth-1',
      sessionHandle: preReauthHandle,
    });

    const stack = await startLeafStack(
      {
        mode: 'local',
        processModel: 'multi',
        gatewayHost: '127.0.0.1',
        gatewayPort: 0,
        runnerCount: 1,
        runnerPollMs: 40,
        startupTimeoutMs: 15_000,
        shutdownTimeoutMs: 5_000,
      },
      customEnv,
    );
    t.after(async () => {
      await stack.stop().catch(() => {});
    });

    const finalJob = await triggerAndAwaitSlotReauth(stack.ready.gateway.url, 'local', 'codex-slot-1');
    assert.equal(finalJob.status, 'succeeded', finalJob.message);
    assert.equal(finalJob.processesRecycled, 1);
    assert.ok(typeof finalJob.reauthEpoch === 'number' && finalJob.reauthEpoch > 0);
    assert.ok(!finalJob.message.includes('常驻进程主动回收失败'), `unexpected recycle error: ${finalJob.message}`);

    // 1. Execd warm session for codex-slot-1 was immediately evicted; in-use marked for release; codex-slot-2 untouched
    assert.equal(sealedSlot1Idle, 1, 'idle warm session on codex-slot-1 must be evicted immediately');
    assert.equal((inUseEntry as { evictOnRelease?: boolean }).evictOnRelease, true);
    assert.equal(sealedSlot1InUse, 0);
    pool.checkin(inUseEntry);
    assert.equal(sealedSlot1InUse, 1, 'in-use session on codex-slot-1 must be sealed upon checkin');
    assert.equal(sealedSlot2Idle, 0, 'unrelated codex-slot-2 warm session must remain untouched');

    // 2. runtime-state.json exposes stamped reauthEpoch even when pre-existing pools lacked codex,
    //    so independent leaf-runner daemons recycle stale warm CLI handles on next turn.
    const snapAfter = readRuntimeStateSnapshotSync({ dataDir });
    const persistedEpoch = snapAfter.pools.get('codex')?.find((e) => e.id === 'codex-slot-1')?.reauthEpoch ?? null;
    assert.equal(persistedEpoch, finalJob.reauthEpoch);

    const nextTurn = runnerLifecycle.beginTurn('actor-runner-1', {
      turnId: 't-post',
      driverId: 'codex',
      continuationKey: 'codex',
      runtimeId: 'codex-slot-1',
      worktreeRoot: wtDir,
      resumeSessionId: 'sess-reauth-1',
      reauthEpoch: persistedEpoch,
    });
    assert.equal(nextTurn.reusedWarmSession, false);
    if (nextTurn.detachedClosePromise) await nextTurn.detachedClosePromise;
    assert.equal(oldRunnerHandleClosed, true);
  });

  it('sends authenticated delegate.evict_runtime in both multi and inline startLeafStack(..., customEnv) when process.env.LEAF_EXECD_AUTH_TOKEN is unset', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-reauth-parity-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const prevAmbientToken = process.env.LEAF_EXECD_AUTH_TOKEN;
    const prevAmbientSock = process.env.LEAF_EXECD_SOCK;
    delete process.env.LEAF_EXECD_AUTH_TOKEN;
    delete process.env.LEAF_EXECD_SOCK;
    t.after(() => {
      if (prevAmbientToken === undefined) delete process.env.LEAF_EXECD_AUTH_TOKEN;
      else process.env.LEAF_EXECD_AUTH_TOKEN = prevAmbientToken;
      if (prevAmbientSock === undefined) delete process.env.LEAF_EXECD_SOCK;
      else process.env.LEAF_EXECD_SOCK = prevAmbientSock;
    });

    const binDir = path.join(tmp, 'bin');
    installFastCodexLoginStub(binDir);

    const execdToken = 'reauth-custom-env-only-secret';
    const execdSock = makeExecdEndpoint(tmp, 'inspect-execd.sock');
    const mockExecd = await startInspectingExecdServer(t, execdSock, execdToken, 2);

    for (const processModel of ['multi', 'inline'] as const) {
      mockExecd.rpcs.length = 0;
      const armDir = path.join(tmp, processModel);
      const dataDir = path.join(armDir, 'data');
      const homeDir = path.join(armDir, 'home');
      const seedDir = path.join(armDir, 'seeds', 'codex-slot-1');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(seedDir, { recursive: true });

      const poolsFile = path.join(armDir, 'slot-pools.json');
      fs.writeFileSync(
        poolsFile,
        JSON.stringify({
          pools: { codex: { slots: [{ id: 'codex-slot-1', seedHomeDir: seedDir, enabled: true }] } },
        }),
        'utf8',
      );

      const customEnv: NodeJS.ProcessEnv = {
        HOME: homeDir,
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
        LEAF_NODE_ID: 'local',
        LEAF_DATA_DIR: dataDir,
        LEAF_STATE_DB: path.join(dataDir, 'state.db'),
        LEAF_TRACES_DIR: path.join(dataDir, 'traces'),
        LEAF_KERNEL_SOCK: path.join(dataDir, 'kernel.sock'),
        LEAF_EXECD_SOCK: execdSock,
        LEAF_EXECD_AUTH_TOKEN: execdToken,
        LEAF_SLOT_POOLS_FILE: poolsFile,
        LEAF_MODE: 'local',
        LEAF_PROCESS_MODEL: processModel,
        LEAF_REQUIRE_AUTH: '0',
        LEAF_MODEL_PROVIDER: 'mock',
        LEAF_CONSOLE_DIST_DIR: 'none',
        LEAF_SKIP_CLI_AUTH_PROBE: '1',
        LEAF_TEST_FAST_SQLITE: '1',
      };

      assert.equal(process.env.LEAF_EXECD_AUTH_TOKEN, undefined);
      const stack = await startLeafStack(
        {
          mode: 'local',
          processModel,
          gatewayHost: '127.0.0.1',
          gatewayPort: 0,
          runnerCount: processModel === 'inline' ? 1 : 0,
          startupTimeoutMs: 15_000,
          shutdownTimeoutMs: 5_000,
        },
        customEnv,
      );
      try {
        const evictsBefore = mockExecd.rpcs.filter((r) => r.method === 'delegate.evict_runtime').length;
        const job = await triggerAndAwaitSlotReauth(stack.ready.gateway.url, 'local', 'codex-slot-1');
        assert.equal(job.status, 'succeeded', `[${processModel}] ${job.message}`);
        assert.equal(job.processesRecycled, 2, `[${processModel}] expected processesRecycled=2`);
        assert.ok(
          !job.message.includes('常驻进程主动回收失败'),
          `[${processModel}] unexpected recycle failure in job message: ${job.message}`,
        );

        const evictsDuringReauth = mockExecd.rpcs
          .slice(evictsBefore)
          .filter((r) => r.method === 'delegate.evict_runtime');
        assert.deepEqual(
          evictsDuringReauth,
          [
            {
              method: 'delegate.evict_runtime',
              hasToken: true,
              authOk: true,
              runtimeId: 'codex-slot-1',
              provider: 'codex',
            },
          ],
          `[${processModel}] expected exactly 1 authenticated delegate.evict_runtime RPC`,
        );
        assert.equal(
          mockExecd.rpcs.filter((r) => !r.authOk).length,
          0,
          `[${processModel}] expected 0 UNAUTHORIZED RPCs`,
        );
      } finally {
        await stack.stop().catch(() => {});
      }
    }
  });

  it('surfaces observable recycle failure when standalone startGateway has an invalid LEAF_EXECD_AUTH_TOKEN', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-reauth-standalone-unauth-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const dataDir = path.join(tmp, 'data');
    const homeDir = path.join(tmp, 'home');
    const seedDir = path.join(tmp, 'seeds', 'codex-slot-1');
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(path.join(dataDir, 'traces'), { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(seedDir, { recursive: true });
    installFastCodexLoginStub(binDir);

    const poolsFile = path.join(tmp, 'slot-pools.json');
    fs.writeFileSync(
      poolsFile,
      JSON.stringify({
        pools: { codex: { slots: [{ id: 'codex-slot-1', seedHomeDir: seedDir, enabled: true }] } },
      }),
      'utf8',
    );

    const execdSock = makeExecdEndpoint(tmp, 'unauth-execd.sock');
    const mockExecd = await startInspectingExecdServer(t, execdSock, 'expected-execd-secret');

    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: path.join(dataDir, 'state.db'),
      tracesDir: path.join(dataDir, 'traces'),
      socketPath: path.join(dataDir, 'kernel.sock'),
      consoleDistDir: null,
      bridge: {
        ping: async () => ({ pong: true, ts: Date.now() }),
        resetEngineAfterSlotAuth: async () => ({ previousState: 'healthy' }),
      } as never,
      store: {
        dbPath: path.join(dataDir, 'state.db'),
        getRootActorId: () => 'agent1',
        getAgent: () => null,
        listNodes: () => [],
      } as never,
      env: {
        HOME: homeDir,
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
        LEAF_NODE_ID: 'local',
        LEAF_DATA_DIR: dataDir,
        LEAF_SLOT_POOLS_FILE: poolsFile,
        LEAF_EXECD_SOCK: execdSock,
        LEAF_EXECD_AUTH_TOKEN: 'wrong-execd-secret',
        LEAF_REQUIRE_AUTH: '0',
      },
    });
    t.after(async () => {
      await gw.close().catch(() => {});
    });

    const job = await triggerAndAwaitSlotReauth(gw.address().url, 'local', 'codex-slot-1');
    assert.equal(job.status, 'succeeded');
    assert.ok(
      job.message.includes('常驻进程主动回收失败'),
      `expected observable UNAUTHORIZED recycle warning in job.message, got: ${job.message}`,
    );
    assert.deepEqual(mockExecd.rpcs, [
      {
        method: 'delegate.evict_runtime',
        hasToken: true,
        authOk: false,
        runtimeId: 'codex-slot-1',
        provider: 'codex',
      },
    ]);
  });
});
