// Domain contract suite: IPC socket inode watchdog & fresh dial probe, GroupCommitQueue hook isolation,
// KernelClient/KernelServer JSON framing & size cap, cross-platform command executors, and writeScope enforcement.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  bindIpcServer,
  probeKernelSocketCached,
  probeUnixSocket,
  startSocketInodeWatchdog,
  type SocketInodeMismatchInfo,
} from '../../platform/src/index.ts';
import {
  GroupCommitQueue, KernelClient, KernelDb, NodeRegistry, readEffectiveCapacityFromDb, startKernel,
  type WorktreeLeaseAcquireResponse,
} from '../src/index.ts';
import { DEFAULT_MAX_FRAME_BYTES, KernelTransport } from '../src/protocol/transport.ts';
import {
  assertWithinWriteScope,
  createLocalCommandExecutor,
  resolveCommandShellSpec,
} from '../src/scheduler/command-executors.ts';
import {
  createTempEnv,
  makeTmpDir,
  openTempKernelDb,
  seedRootActor,
  sleep,
  startTestKernel,
  waitFor,
} from './helpers.ts';

async function createDeadUnixSocket(dir: string, name: string): Promise<string> {
  const bindPath = path.join(dir, `.bind-${name}`);
  const deadPath = path.join(dir, name);
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(bindPath, () => resolve());
  });
  fs.linkSync(bindPath, deadPath);
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  try {
    fs.unlinkSync(bindPath);
  } catch {
    // Already unlinked by server.close()
  }
  return deadPath;
}

function listenMockUds(
  sockPath: string,
  onConnection: (socket: net.Socket) => void,
): Promise<{ server: net.Server; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      onConnection(socket);
    });
    server.once('error', reject);
    server.listen(sockPath, () => {
      server.off('error', reject);
      resolve({
        server,
        close: () =>
          new Promise<void>((res) => {
            for (const s of sockets) {
              if (!s.destroyed) s.destroy();
            }
            server.close(() => res());
          }),
      });
    });
  });
}

function sendRawAndReadLines(
  sockPath: string,
  writes: string[],
  expectedLines: number,
  waitClose = false,
): Promise<{ lines: string[]; closed: boolean }> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(sockPath);
    sock.setEncoding('utf8');
    let buf = '';
    const lines: string[] = [];
    let closed = false;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!sock.destroyed) sock.destroy();
      resolve({ lines, closed });
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new Error(`Timed out waiting for server response (got ${lines.length} lines, closed=${closed})`));
    }, 5_000);

    sock.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) lines.push(line);
        nl = buf.indexOf('\n');
      }
      if (!waitClose && lines.length >= expectedLines) finish();
    });
    sock.on('close', () => {
      closed = true;
      if (waitClose) finish();
    });
    sock.on('connect', () => {
      for (const w of writes) sock.write(w);
    });
  });
}


describe('Socket inode watchdog & fresh dial probe', () => {
  it('exposes boundInode on bindIpcServer and keeps healthy socket running with zero false triggers', async () => {
    const dir = makeTmpDir('leaf-ipc-healthy-');
    const socketPath = path.join(dir, 'kernel.sock');
    const mismatches: SocketInodeMismatchInfo[] = [];

    const transport = new KernelTransport(
      socketPath,
      0o600,
      { handleRequest: async () => ({ ok: true }), onConnectionClosed: () => {} },
      'local',
      { socketWatchdogIntervalMs: 25, onSocketInodeMismatch: (info) => mismatches.push(info) },
    );

    try {
      await transport.start();
      const expectedInode = fs.statSync(transport.socketPath).ino;
      assert.equal(transport.boundInode, expectedInode);
      assert.equal(typeof transport.boundInode, 'number');
      assert.equal(await probeUnixSocket(transport.socketPath, 300), 'connected');

      await sleep(140);
      assert.equal(mismatches.length, 0, 'Healthy socket must not trigger inode mismatch');
    } finally {
      await transport.closeServer();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('triggers onSocketInodeMismatch ONCE with reason="missing" when socketPath is unlinked', async () => {
    const env = createTempEnv('leaf-ipc-missing-');
    const mismatches: SocketInodeMismatchInfo[] = [];
    const kernel = await startKernel({
      stateDbPath: env.dbPath,
      tracesDir: env.tracesDir,
      socketPath: env.sockPath,
      socketWatchdogIntervalMs: 25,
      onSocketInodeMismatch: (info) => mismatches.push(info),
    });

    try {
      const boundInode = fs.statSync(kernel.server.socketPath).ino;
      fs.unlinkSync(kernel.server.socketPath);

      await waitFor(() => mismatches.length >= 1, 1_500);
      await sleep(100);
      assert.equal(mismatches.length, 1);
      assert.equal(mismatches[0]!.reason, 'missing');
      assert.equal(mismatches[0]!.socketPath, kernel.server.socketPath);
      assert.equal(mismatches[0]!.expectedInode, boundInode);
      assert.equal(mismatches[0]!.observedInode, null);
      assert.equal(mismatches[0]!.error?.code, 'ENOENT');
    } finally {
      await kernel.stop();
      fs.rmSync(env.dir, { recursive: true, force: true });
    }
  });

  it('triggers onSocketInodeMismatch ONCE with reason="inode_mismatch" and exact inodes when socketPath is replaced', async () => {
    const env = createTempEnv('leaf-ipc-replace-');
    const mismatches: SocketInodeMismatchInfo[] = [];
    const kernel = await startKernel({
      stateDbPath: env.dbPath,
      tracesDir: env.tracesDir,
      socketPath: env.sockPath,
      socketWatchdogIntervalMs: 25,
      onSocketInodeMismatch: (info) => mismatches.push(info),
    });

    const replacementPath = path.join(path.dirname(kernel.server.socketPath), `r-${path.basename(env.dir).slice(-6)}.sock`);
    const rogueServer = net.createServer();
    try {
      const originalInode = fs.statSync(kernel.server.socketPath).ino;
      await new Promise<void>((resolve, reject) => {
        rogueServer.once('error', reject);
        rogueServer.listen(replacementPath, () => resolve());
      });
      const replacementInode = fs.statSync(replacementPath).ino;
      assert.notEqual(replacementInode, originalInode);
      fs.renameSync(replacementPath, kernel.server.socketPath);

      await waitFor(() => mismatches.length >= 1, 1_500);
      await sleep(100);

      assert.equal(mismatches.length, 1);
      assert.equal(mismatches[0]!.reason, 'inode_mismatch');
      assert.equal(mismatches[0]!.socketPath, kernel.server.socketPath);
      assert.equal(mismatches[0]!.expectedInode, originalInode);
      assert.equal(mismatches[0]!.observedInode, replacementInode);
      assert.notEqual(mismatches[0]!.expectedInode, mismatches[0]!.observedInode);
    } finally {
      await kernel.stop();
      await new Promise<void>((resolve) => rogueServer.close(() => resolve()));
      fs.rmSync(kernel.server.socketPath, { force: true });
      fs.rmSync(env.dir, { recursive: true, force: true });
    }
  });

  it('stops watchdog cleanly on server.close() / kernel.stop() with zero post-close triggers', async () => {
    const env = createTempEnv('leaf-ipc-close-');
    const mismatches: SocketInodeMismatchInfo[] = [];
    const kernel = await startKernel({
      stateDbPath: env.dbPath,
      tracesDir: env.tracesDir,
      socketPath: env.sockPath,
      socketWatchdogIntervalMs: 20,
      onSocketInodeMismatch: (info) => mismatches.push(info),
    });

    try {
      assert.equal(fs.existsSync(kernel.server.socketPath), true);
      await kernel.stop();
      assert.equal(fs.existsSync(kernel.server.socketPath), false);

      fs.writeFileSync(kernel.server.socketPath, 'post-close-file', { flag: 'wx' });
      await sleep(120);
      fs.unlinkSync(kernel.server.socketPath);
      assert.equal(mismatches.length, 0, 'Closed server must not emit post-close watchdog triggers');
    } finally {
      fs.rmSync(env.dir, { recursive: true, force: true });
    }
  });

  it('startSocketInodeWatchdog and probeUnixSocket / probeKernelSocketCached handle connected, refused, and missing outcomes accurately', async () => {
    const dir = makeTmpDir('leaf-ipc-probe-');
    const liveSock = path.join(dir, 'live.sock');
    const missingSock = path.join(dir, 'missing.sock');
    const srv = net.createServer((sock) => {
      sock.on('data', (chunk) => {
        for (const line of chunk.toString('utf8').split('\n')) {
          if (!line.trim()) continue;
          try {
            const req = JSON.parse(line) as { id?: string; op?: string };
            if (req.op === 'ping') {
              sock.write(`${JSON.stringify({ id: req.id ?? 'healthz-ping', ok: true, result: { pong: true } })}\n`);
            }
          } catch {
            // ignore malformed test probes
          }
        }
      });
    });

    try {
      const handle = await bindIpcServer(srv, { address: liveSock, runtimeMode: 'local' });
      assert.equal(handle.isWindowsPipe, false);
      assert.equal(handle.boundInode, fs.statSync(liveSock).ino);

      let stoppedFired = 0;
      const wd = startSocketInodeWatchdog({
        socketPath: liveSock,
        expectedInode: handle.boundInode!,
        intervalMs: 20,
        onMismatch: () => {
          stoppedFired += 1;
        },
      });
      wd.stop();

      assert.equal(await probeUnixSocket(liveSock, 300), 'connected');
      const liveHealth = await probeKernelSocketCached(liveSock, { timeoutMs: 300, ttlMs: 50 });
      assert.equal(liveHealth.ok, true);
      assert.equal(liveHealth.outcome, 'connected');
      assert.equal(liveHealth.healthy, true);

      await handle.close();
      await sleep(70);
      const afterCloseHealth = await probeKernelSocketCached(liveSock, { timeoutMs: 300, ttlMs: 50 });
      assert.equal(afterCloseHealth.ok, false);
      assert.equal(afterCloseHealth.outcome, 'missing');
      assert.equal(afterCloseHealth.healthy, false);

      const deadSock = await createDeadUnixSocket(dir, 'dead.sock');
      assert.equal(await probeUnixSocket(deadSock, 300), 'refused');
      const deadHealth = await probeKernelSocketCached(deadSock, { timeoutMs: 300, ttlMs: 50 });
      assert.equal(deadHealth.ok, false);
      assert.equal(deadHealth.outcome, 'refused');
      assert.equal(deadHealth.healthy, false);

      assert.equal(await probeUnixSocket(missingSock, 300), 'missing');
      const prodMissingHealth = await probeKernelSocketCached(missingSock, { timeoutMs: 300, ttlMs: 0, env: {} });
      assert.equal(prodMissingHealth.ok, false);
      assert.equal(prodMissingHealth.outcome, 'missing');
      assert.equal(prodMissingHealth.healthy, false);

      const testEnvMissingHealth = await probeKernelSocketCached(missingSock, {
        timeoutMs: 300,
        ttlMs: 0,
        env: { NODE_TEST_CONTEXT: '1', LEAF_TEST_FAST_SQLITE: '1' },
      });
      assert.equal(testEnvMissingHealth.ok, false);
      assert.equal(testEnvMissingHealth.outcome, 'missing');
      assert.equal(testEnvMissingHealth.healthy, false);

      await sleep(60);
      assert.equal(stoppedFired, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('KernelTransport enables socket inode watchdog by default under NODE_TEST_CONTEXT and respects explicit disable options', async () => {
    const dir = makeTmpDir('leaf-ipc-wd-default-');
    const defaultSock = path.join(dir, 'default.sock');
    const disabledByFlagSock = path.join(dir, 'disabled-flag.sock');
    const disabledByZeroSock = path.join(dir, 'disabled-zero.sock');

    const defaultTransport = new KernelTransport(
      defaultSock,
      0o600,
      { handleRequest: async () => ({ ok: true }), onConnectionClosed: () => {} },
      'local',
    );
    const disabledByFlagTransport = new KernelTransport(
      disabledByFlagSock,
      0o600,
      { handleRequest: async () => ({ ok: true }), onConnectionClosed: () => {} },
      'local',
      { enableSocketWatchdog: false },
    );
    const disabledByZeroTransport = new KernelTransport(
      disabledByZeroSock,
      0o600,
      { handleRequest: async () => ({ ok: true }), onConnectionClosed: () => {} },
      'local',
      { socketWatchdogIntervalMs: 0 },
    );

    try {
      await defaultTransport.start();
      assert.equal(defaultTransport.isSocketWatchdogActive, true);

      await disabledByFlagTransport.start();
      assert.equal(disabledByFlagTransport.isSocketWatchdogActive, false);

      await disabledByZeroTransport.start();
      assert.equal(disabledByZeroTransport.isSocketWatchdogActive, false);
    } finally {
      await defaultTransport.closeServer();
      assert.equal(defaultTransport.isSocketWatchdogActive, false);
      await disabledByFlagTransport.closeServer();
      await disabledByZeroTransport.closeServer();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('competing kernels with different sockets share a crash-released database lock', async (t) => {
    const dir = makeTmpDir('leaf-writer-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const stateDbPath = path.join(dir, 'state.db');
    const config = { stateDbPath, tracesDir: path.join(dir, 'traces'), disableTimers: true };
    const other = { ...config, socketPath: path.join(dir, 'second.sock') };
    const kernel = await startKernel({ ...config, socketPath: path.join(dir, 'first.sock') });
    try {
      await assert.rejects(startKernel(other), { code: 'EBUSY' });
      if (process.platform !== 'win32') {
        const uri = pathToFileURL(stateDbPath).href + '?mode=rw';
        await assert.rejects(startKernel({ ...other, stateDbPath: uri }), { code: 'EBUSY' });
        const alias = path.join(dir, 'alias.db');
        fs.symlinkSync(stateDbPath, alias);
        await assert.rejects(startKernel({ ...other, stateDbPath: alias }), { code: 'EBUSY' });
      }
      assert.equal(fs.existsSync(other.socketPath), false);
    } finally {
      await kernel.stop();
    }
    await (await startKernel(other)).stop();
  });

  it('startKernel fails fast with EADDRINUSE before opening or migrating state.db when IPC socket is held by a live server', async () => {
    const dir = makeTmpDir('leaf-ipc-i4623-');
    const dbPath = path.join(dir, 'state.db');
    const missingDbPath = path.join(dir, 'never-created.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');

    // Seed an older-schema SQLite DB (user_version=1, legacy 'review' issue status)
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE issues (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('todo', 'doing', 'review', 'done', 'cancelled'))
      );
      INSERT INTO issues (id, status) VALUES ('I1', 'review');
      PRAGMA user_version = 1;
    `);
    legacyDb.close();

    const livePeer = await listenMockUds(sockPath, () => {});
    try {
      await assert.rejects(
        () =>
          startKernel({
            stateDbPath: dbPath,
            tracesDir,
            socketPath: sockPath,
          }),
        (err: unknown) => {
          const e = err as NodeJS.ErrnoException;
          assert.equal(e.code, 'EADDRINUSE');
          assert.match(e.message, /IPC endpoint already in use by a live server/);
          return true;
        },
      );

      // Verify state.db was never opened or migrated
      const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const versionRow = inspectDb.prepare('PRAGMA user_version').get() as { user_version: number };
        assert.equal(versionRow.user_version, 1, 'user_version must remain unchanged when IPC is already in use');
        const issueRow = inspectDb.prepare(`SELECT status FROM issues WHERE id = 'I1'`).get() as { status: string };
        assert.equal(issueRow.status, 'review', 'legacy issue row must remain untouched');
      } finally {
        inspectDb.close();
      }

      // Also verify a non-existent DB file is never created when IPC is already held
      await assert.rejects(
        () =>
          startKernel({
            stateDbPath: missingDbPath,
            tracesDir,
            socketPath: sockPath,
          }),
        (err: unknown) => (err as NodeJS.ErrnoException).code === 'EADDRINUSE',
      );
      assert.equal(fs.existsSync(missingDbPath), false, 'state.db must not be created on ipc_in_use');
    } finally {
      await livePeer.close();
    }

    // Stale/dead socket must still allow startKernel to recover and start normally
    const deadSockPath = await createDeadUnixSocket(dir, 'stale-kernel.sock');
    const freshDbPath = path.join(dir, 'fresh.db');
    const recovered = await startKernel({
      stateDbPath: freshDbPath,
      tracesDir,
      socketPath: deadSockPath,
    });
    try {
      assert.equal(fs.existsSync(freshDbPath), true);
      assert.equal(await probeUnixSocket(deadSockPath, 300), 'connected');
    } finally {
      await recovered.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('GroupCommitQueue post-commit hook isolation', () => {
  it('never re-runs committed batch writes or rejects callers when an onCommit hook throws', async () => {
    const tmp = openTempKernelDb('leaf-gc-batch-');
    const hookErrors: unknown[] = [];
    const queue = new GroupCommitQueue(tmp.db, { windowMs: 5, onHookError: (err) => hookErrors.push(err) });

    try {
      const execCounts = [0, 0, 0];
      const hooksRan: string[] = [];

      const p1 = queue.enqueue((kdb, tx) => {
        execCounts[0] += 1;
        tx.onCommit(() => hooksRan.push('h1-before'));
        tx.onCommit(() => {
          throw new Error('hook-1b-boom');
        });
        return kdb.appendSyncAction('issue', 'I1', 'upsert', { n: 1 });
      });
      const p2 = queue.enqueue((kdb, tx) => {
        execCounts[1] += 1;
        tx.onCommit(() => hooksRan.push('h2'));
        return kdb.appendSyncAction('issue', 'I2', 'upsert', { n: 2 });
      });
      const p3 = queue.enqueue((kdb, tx) => {
        execCounts[2] += 1;
        tx.onCommit(() => hooksRan.push('h3'));
        return kdb.appendSyncAction('issue', 'I3', 'upsert', { n: 3 });
      });

      const [s1, s2, s3] = await Promise.all([p1, p2, p3]);
      assert.deepEqual([s1, s2, s3], [1, 2, 3]);
      assert.deepEqual(execCounts, [1, 1, 1], 'each batch fn must execute exactly once');
      assert.equal(tmp.db.getLatestSyncSeq(), 3, 'SQLite must have exactly 3 committed rows (no double-write)');
      assert.deepEqual(hooksRan, ['h1-before', 'h2', 'h3'], 'sibling hooks must still run');
      assert.equal(hookErrors.length, 1);
      assert.match((hookErrors[0] as Error).message, /hook-1b-boom/);
      assert.equal(queue.getMetrics().fallbackRetries, 0);
      assert.equal(queue.getMetrics().totalBatches, 1);
    } finally {
      await queue.close();
      tmp.cleanup();
    }
  });

  it('never rejects committed callers or aborts sibling hooks when an onCommit hook throws in fallback mode', async () => {
    const tmp = openTempKernelDb('leaf-gc-fallback-');
    const hookErrors: unknown[] = [];
    const queue = new GroupCommitQueue(tmp.db, { windowMs: 5, onHookError: (err) => hookErrors.push(err) });

    try {
      const hooksRan: string[] = [];
      let singleItemExecs = 0;

      const singleSeq = await queue.enqueue((kdb, tx) => {
        singleItemExecs += 1;
        tx.onCommit(() => {
          throw new Error('single-hook-boom');
        });
        tx.onCommit(() => hooksRan.push('single-sibling'));
        return kdb.appendSyncAction('issue', 'I0', 'upsert', { n: 0 });
      });
      assert.equal(singleSeq, 1);
      assert.equal(singleItemExecs, 1);
      assert.deepEqual(hooksRan, ['single-sibling']);
      assert.equal(queue.getMetrics().fallbackRetries, 0);

      const p1 = queue.enqueue((kdb, tx) => {
        tx.onCommit(() => {
          throw new Error('fallback-hook-boom');
        });
        tx.onCommit(() => hooksRan.push('fb-1-after'));
        return kdb.appendSyncAction('issue', 'I1', 'upsert', { n: 1 });
      });
      const pBad = queue.enqueue(() => {
        throw new Error('simulated-tx-failure');
      });
      const p3 = queue.enqueue((kdb, tx) => {
        tx.onCommit(() => hooksRan.push('fb-3'));
        return kdb.appendSyncAction('issue', 'I3', 'upsert', { n: 3 });
      });

      const [r1, rBad, r3] = await Promise.allSettled([p1, pBad, p3]);
      assert.equal(r1.status, 'fulfilled');
      assert.equal(r3.status, 'fulfilled');
      assert.equal(rBad.status, 'rejected');
      assert.match((rBad as PromiseRejectedResult).reason.message, /simulated-tx-failure/);

      assert.equal(tmp.db.getLatestSyncSeq(), 3, 'exact row count: I0 + I1 + I3 (no double-write)');
      assert.deepEqual(hooksRan, ['single-sibling', 'fb-1-after', 'fb-3']);
      assert.equal(hookErrors.length, 2);
      assert.match((hookErrors[1] as Error).message, /fallback-hook-boom/);
      assert.equal(queue.getMetrics().fallbackRetries, 1);
    } finally {
      await queue.close();
      tmp.cleanup();
    }
  });

  it('survives a throwing custom onHookError callback without aborting sibling hooks or rejecting callers', async () => {
    const tmp = openTempKernelDb('leaf-gc-hookerr-');
    const reported: unknown[] = [];
    const queue = new GroupCommitQueue(tmp.db, {
      windowMs: 5,
      onHookError: (err) => {
        reported.push(err);
        throw new Error('onHookError-reporter-boom');
      },
    });

    try {
      const hooksRan: string[] = [];
      const p1 = queue.enqueue((kdb, tx) => {
        tx.onCommit(() => {
          throw new Error('first-hook-boom');
        });
        tx.onCommit(() => hooksRan.push('h1-sibling'));
        return kdb.appendSyncAction('issue', 'I10', 'upsert', { n: 10 });
      });
      const p2 = queue.enqueue((kdb, tx) => {
        tx.onCommit(() => hooksRan.push('h2-sibling'));
        return kdb.appendSyncAction('issue', 'I11', 'upsert', { n: 11 });
      });

      const [s1, s2] = await Promise.all([p1, p2]);
      assert.deepEqual([s1, s2], [1, 2]);
      assert.deepEqual(hooksRan, ['h1-sibling', 'h2-sibling']);
      assert.equal(reported.length, 1);
      assert.match((reported[0] as Error).message, /first-hook-boom/);
      assert.equal(tmp.db.getLatestSyncSeq(), 2);
      assert.equal(queue.getMetrics().fallbackRetries, 0);
    } finally {
      await queue.close();
      tmp.cleanup();
    }
  });
});

describe('KernelClient & KernelServer malformed JSON & frame size cap', () => {
  it('bounds silent RPCs and cleans up callback and synchronous write errors', async () => {
    const dir = makeTmpDir('leaf-uds-timeout-');
    const sockPath = path.join(dir, 'silent.sock');
    const mock = await listenMockUds(sockPath, (sock) => sock.resume());
    const client = new KernelClient(sockPath, { timeoutMs: 80 });
    try {
      assert.equal(client.isConnected(), false);
      await client.connect();
      assert.equal(client.isConnected(), true);
      const state = client as unknown as { socket: net.Socket; inflight: Map<string, unknown> };
      const { socket: stale, inflight } = state;
      await assert.rejects(client.request({ op: 'ping' }), /timed out after 80ms/);
      assert.equal(inflight.size, 0);
      assert.equal(client.isConnected(), false);
      assert.ok(stale.destroyed);
      await client.connect();
      const { socket } = state;
      assert.notEqual(socket, stale);
      const write = socket.write;
      try {
        socket.write = ((_line: string, cb: (err: Error) => void) => {
          queueMicrotask(() => cb(new Error('callback write error')));
          return false;
        }) as typeof write;
        await assert.rejects(client.request({ op: 'ping' }), /callback write error/);
        assert.equal(inflight.size, 0);
        socket.write = () => { throw new Error('sync write error'); };
        await assert.rejects(client.request({ op: 'ping' }), /sync write error/);
        assert.equal(inflight.size, 0);
      } finally {
        socket.write = write;
      }
    } finally {
      await client.close();
      await mock.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(client.isConnected(), false);
  });

  it('accepts exactly 16 MiB in either direction and rejects one extra UTF-8 byte', async () => {
    const dir = makeTmpDir('leaf-frame-cap-');
    const sockPath = path.join(dir, 'frames.sock');
    const request = JSON.stringify({ id: 'q', op: 'ping', text: '你好' });
    const padding = ' '.repeat(DEFAULT_MAX_FRAME_BYTES - Buffer.byteLength(request));
    const envelope = JSON.stringify({ id: 'r1', ok: true, data: '界' });
    const data = 'x'.repeat(DEFAULT_MAX_FRAME_BYTES - Buffer.byteLength(envelope)) + '界';
    const transport = new KernelTransport(sockPath, 0o600, {
      handleRequest: async (req) => {
        if (req.id === 'q') return 'accepted';
        return req.id === 'r1' ? data : data + '!';
      },
      onConnectionClosed: () => {},
    });
    const client = new KernelClient(sockPath);
    try {
      await transport.start();
      const exact = await sendRawAndReadLines(transport.socketPath, [request, padding, '\n'], 1);
      assert.equal(JSON.parse(exact.lines[0]!).data, 'accepted');
      // Count trailing whitespace before trim, even without a terminating LF.
      const over = await sendRawAndReadLines(transport.socketPath, [request, padding, ' '], 1, true);
      assert.equal(JSON.parse(over.lines[0]!).error.code, 'FRAME_TOO_LARGE');
      assert.equal(transport.requestsHandled, 1);

      await client.connect();
      const response = await client.request<string>({ op: 'ping' });
      assert.equal(response.length, data.length);
      assert.equal(response.at(-1), '界');
      await assert.rejects(client.request({ op: 'ping' }), { code: 'FRAME_TOO_LARGE' });
    } finally {
      await client.close();
      await transport.closeServer();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles malformed JSON and non-object JSON frames safely without uncaught SyntaxError', async () => {
    const dir = makeTmpDir('leaf-uds-json-');
    const sockPath = path.join(dir, 'mock-malformed.sock');
    let mode: 'syntax' | 'primitive' = 'syntax';
    const mock = await listenMockUds(sockPath, (socket) => {
      socket.once('data', () => {
        socket.write(mode === 'syntax' ? '{not valid json\n' : '"just-a-string"\n');
      });
    });

    try {
      const client1 = new KernelClient(sockPath);
      let closed1 = false;
      client1.onClose(() => {
        closed1 = true;
      });
      await client1.connect();
      await assert.rejects(
        () => client1.request({ op: 'ping' }),
        (err: Error & { code?: string }) => {
          assert.equal(err.code, 'INVALID_JSON');
          assert.match(err.message, /malformed JSON/i);
          return true;
        },
      );
      await sleep(20);
      assert.equal(closed1, true, 'client socket should close cleanly after malformed JSON');

      mode = 'primitive';
      const client2 = new KernelClient(sockPath);
      await client2.connect();
      await assert.rejects(
        () => client2.request({ op: 'ping' }),
        (err: Error & { code?: string }) => {
          assert.equal(err.code, 'INVALID_JSON');
          assert.match(err.message, /non-object JSON/i);
          return true;
        },
      );
    } finally {
      await mock.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects oversized newline-terminated frames and unbounded newline-less streams with FRAME_TOO_LARGE', async () => {
    assert.equal(DEFAULT_MAX_FRAME_BYTES, 16 * 1024 * 1024);

    const dir = makeTmpDir('leaf-uds-size-');
    const sockPath = path.join(dir, 'mock-oversized.sock');
    let scenario: 'no-newline' | 'huge-line' | 'coalesced-ok' = 'no-newline';

    const mock = await listenMockUds(sockPath, (socket) => {
      let buf = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        buf += chunk;
        if (scenario === 'no-newline') {
          socket.write('A'.repeat(600));
          socket.write('B'.repeat(600));
        } else if (scenario === 'huge-line') {
          socket.write(`${JSON.stringify({ id: 'r1', ok: true, data: 'X'.repeat(1500) })}\n`);
        } else {
          const lines = buf.split('\n').filter(Boolean);
          if (lines.length === 4) {
            const payload =
              lines
                .map((l) => {
                  const req = JSON.parse(l) as { id: string };
                  return JSON.stringify({ id: req.id, ok: true, data: 'Y'.repeat(300) });
                })
                .join('\n') + '\n';
            socket.write(payload);
          }
        }
      });
    });

    try {
      scenario = 'no-newline';
      const c1 = new KernelClient(sockPath, { maxFrameBytes: 1024 });
      await c1.connect();
      await assert.rejects(() => c1.request({ op: 'ping' }), (err: Error & { code?: string }) => err.code === 'FRAME_TOO_LARGE');

      scenario = 'huge-line';
      const c2 = new KernelClient(sockPath, { maxFrameBytes: 1024 });
      await c2.connect();
      await assert.rejects(() => c2.request({ op: 'ping' }), (err: Error & { code?: string }) => err.code === 'FRAME_TOO_LARGE');

      scenario = 'coalesced-ok';
      const c3 = new KernelClient(sockPath, { maxFrameBytes: 1024 });
      await c3.connect();
      const results = await Promise.all([
        c3.request<string>({ op: 'ping' }),
        c3.request<string>({ op: 'ping' }),
        c3.request<string>({ op: 'ping' }),
        c3.request<string>({ op: 'ping' }),
      ]);
      assert.equal(results.length, 4);
      for (const r of results) assert.equal(r.length, 300);
      await c3.close();
    } finally {
      await mock.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not let stale socket close/error clobber an immediately reconnected socket after failProtocolError', async () => {
    const dir = makeTmpDir('leaf-uds-reconnect-');
    const sockPath = path.join(dir, 'mock-reconnect.sock');
    let connCount = 0;
    let sock3Ref: net.Socket | null = null;
    let sock3PartialSent!: () => void;
    const sock3PartialPromise = new Promise<void>((r) => {
      sock3PartialSent = r;
    });

    const mock = await listenMockUds(sockPath, (socket) => {
      const idx = ++connCount;
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        if (idx === 1) {
          socket.write('{broken-json\n');
          return;
        }
        const line = chunk.trim();
        if (!line) return;
        const req = JSON.parse(line) as { id: string };
        if (idx === 2) {
          setTimeout(() => {
            if (!socket.destroyed) {
              socket.write(`${JSON.stringify({ id: req.id, ok: true, data: 'reconnected-ok' })}\n`);
            }
          }, 30);
          return;
        }
        sock3Ref = socket;
        socket.write(`{"id":"${req.id}","ok":true,`);
        sock3PartialSent();
      });
    });

    const client = new KernelClient(sockPath);
    try {
      await client.connect();
      await assert.rejects(() => client.request({ op: 'ping' }), (err: Error & { code?: string }) => err.code === 'INVALID_JSON');
      await client.connect();
      assert.equal(await client.request<string>({ op: 'ping' }), 'reconnected-ok');

      let closeEventsAfterReconnect = 0;
      const closeP = client.close();
      await client.connect();
      client.onClose(() => {
        closeEventsAfterReconnect += 1;
      });
      const req3 = client.request<string>({ op: 'ping' });
      await sock3PartialPromise;
      await closeP;
      sock3Ref!.write(`"data":"stale-close-survived"}\n`);
      assert.equal(await req3, 'stale-close-survived');
      assert.equal(closeEventsAfterReconnect, 0, 'stale socket close must not fire onClose after reconnect');
    } finally {
      await client.close();
      await mock.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('normalizes fractional maxFrameBytes (< 1) to default and isolates throwing live/notify handlers', async () => {
    const dir = makeTmpDir('leaf-uds-polish-');
    const sockPath = path.join(dir, 'mock-polish.sock');
    const mock = await listenMockUds(sockPath, (socket) => {
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        const line = chunk.trim();
        if (!line) return;
        const req = JSON.parse(line) as { id: string };
        socket.write(`${JSON.stringify({ push: 'live', event: { type: 'test' } })}\n`);
        socket.write(`${JSON.stringify({ event: 'wakeup', actorId: 'a1', reason: 'inbox' })}\n`);
        socket.write(`${JSON.stringify({ id: req.id, ok: true, data: 'still-alive' })}\n`);
      });
    });

    const client = new KernelClient(sockPath, { maxFrameBytes: 0.5 });
    try {
      let liveCount = 0;
      let notifyCount = 0;
      client.onLive(() => {
        throw new Error('bad-live-listener');
      });
      client.onLive(() => {
        liveCount += 1;
      });
      client.onNotify(() => {
        throw new Error('bad-notify-listener');
      });
      client.onNotify(() => {
        notifyCount += 1;
      });

      await client.connect();
      assert.equal(await client.request<string>({ op: 'ping' }), 'still-alive');
      assert.equal(liveCount, 1);
      assert.equal(notifyCount, 1);
    } finally {
      await client.close();
      await mock.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('KernelServer rejects null, [], 123, and oversized UTF-8/unbounded frames without crashing', async () => {
    const h = await startTestKernel({
      prefix: 'leaf-kserver-frame-',
      connectClient: false,
      serverOptions: { maxFrameBytes: 128, env: { ...process.env, LEAF_MODE: 'local' } },
    });

    try {
      const badJson = await sendRawAndReadLines(
        h.server.socketPath,
        ['null\n', '[]\n', '123\n', '{"id":42,"op":"not.a.real.op"}\n'],
        4,
      );
      assert.equal(badJson.lines.length, 4);
      for (let i = 0; i < 3; i += 1) {
        const resp = JSON.parse(badJson.lines[i]!) as { id: string; ok: boolean; error?: { code: string; message: string } };
        assert.equal(resp.id, '');
        assert.equal(resp.ok, false);
        assert.equal(resp.error?.code, 'INVALID_JSON');
        assert.match(resp.error?.message ?? '', /JSON object/i);
      }
      const badOpResp = JSON.parse(badJson.lines[3]!) as { id: string; ok: boolean; error?: { code: string } };
      assert.equal(badOpResp.id, '');
      assert.equal(badOpResp.ok, false);
      assert.ok(badOpResp.error?.code);

      const utf8Line = `{"id":"u1","op":"ping","x":"${'😀'.repeat(35)}"}\n`;
      assert.ok(utf8Line.length < 128, 'test precondition: JS string length < 128');
      assert.ok(Buffer.byteLength(utf8Line, 'utf8') > 128, 'test precondition: UTF-8 byte length > 128');
      const utf8Res = await sendRawAndReadLines(h.server.socketPath, [utf8Line], 1, true);
      assert.equal(utf8Res.closed, true, 'server must close socket after oversized UTF-8 frame');
      assert.equal(utf8Res.lines.length, 1);
      const utf8Err = JSON.parse(utf8Res.lines[0]!) as { id: string; ok: boolean; error?: { code: string } };
      assert.equal(utf8Err.id, '');
      assert.equal(utf8Err.ok, false);
      assert.equal(utf8Err.error?.code, 'FRAME_TOO_LARGE');

      const streamRes = await sendRawAndReadLines(h.server.socketPath, ['😀'.repeat(20), '😀'.repeat(20)], 1, true);
      assert.equal(streamRes.closed, true, 'server must close socket after unbounded newline-less frame');
      assert.equal(streamRes.lines.length, 1);
      const streamErr = JSON.parse(streamRes.lines[0]!) as { id: string; ok: boolean; error?: { code: string } };
      assert.equal(streamErr.id, '');
      assert.equal(streamErr.ok, false);
      assert.equal(streamErr.error?.code, 'FRAME_TOO_LARGE');

      const client = await h.connectClient();
      assert.ok(await client.request<{ pong?: boolean }>({ op: 'ping' }));
    } finally {
      await h.cleanup();
    }
  });
});

describe('Cross-platform command executors & writeScope enforcement', () => {
  it('resolveCommandShellSpec selects pwsh.exe -> powershell.exe -> ComSpec/cmd.exe on win32 and /bin/sh on POSIX', () => {
    const tmp = makeTmpDir('leaf-cmd-win-bins-');
    try {
      const pwshDir = path.join(tmp, 'pwsh-bin');
      const psDir = path.join(tmp, 'ps-bin');
      fs.mkdirSync(pwshDir, { recursive: true });
      fs.mkdirSync(psDir, { recursive: true });
      const pwshExe = path.join(pwshDir, 'pwsh.exe');
      const psExe = path.join(psDir, 'powershell.exe');
      fs.writeFileSync(pwshExe, 'stub');
      fs.writeFileSync(psExe, 'stub');

      const specPwsh = resolveCommandShellSpec('Write-Output hi', {
        platform: 'win32',
        env: { PATH: `${pwshDir};${psDir}`, PATHEXT: '.EXE;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      });
      assert.equal(specPwsh.bin, fs.realpathSync(pwshExe));
      assert.deepEqual(specPwsh.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
      assert.match(specPwsh.args[3]!, /UTF8Encoding.*\nWrite-Output hi$/);

      const specPs = resolveCommandShellSpec('Get-Date', {
        platform: 'win32',
        env: { PATH: psDir, PATHEXT: '.EXE;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      });
      assert.equal(specPs.bin, fs.realpathSync(psExe));
      assert.deepEqual(specPs.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
      assert.match(specPs.args[3]!, /UTF8Encoding.*\nGet-Date$/);

      const specCmd = resolveCommandShellSpec('echo hello', {
        platform: 'win32',
        env: { PATH: '', PATHEXT: '.EXE;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
      });
      assert.equal(specCmd.bin, 'C:\\Windows\\System32\\cmd.exe');
      assert.deepEqual(specCmd.args, ['/d', '/s', '/c', '"echo hello"']);
      assert.equal(specCmd.windowsVerbatimArguments, true);

      const explicitCmd = resolveCommandShellSpec('dir', {
        platform: 'win32',
        shell: 'cmd.exe',
        env: { PATH: pwshDir },
      });
      assert.equal(explicitCmd.bin, 'cmd.exe');
      assert.deepEqual(explicitCmd.args, ['/d', '/s', '/c', '"dir"']);
      assert.equal(explicitCmd.windowsVerbatimArguments, true);

      const posixDefault = resolveCommandShellSpec('echo ok', { platform: 'linux', env: {} });
      assert.equal(posixDefault.bin, '/bin/sh');
      assert.deepEqual(posixDefault.args, ['-c', 'echo ok']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('createLocalCommandExecutor executes via resolved cross-platform shell without hardcoded /bin/sh', async () => {
    const tmp = makeTmpDir('leaf-cmd-local-exec-');
    try {
      const executor = createLocalCommandExecutor(process.env, { platform: 'linux', shell: process.execPath });
      const sampleJs = path.join(tmp, 'check.js');
      fs.writeFileSync(sampleJs, 'const x = 42;\n');
      const res = await executor.exec({
        command: sampleJs,
        cwd: tmp,
        policy: { worktreeRoot: tmp, writeScope: ['.'] },
        ownerActorId: 'root',
      });
      assert.equal(res.exitCode, 0, `expected exit 0, got stderr=${res.stderr}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects empty/whitespace writeScope entries and does not escalate to full worktree', () => {
    const wt = makeTmpDir('leaf-cmd-scope-');
    try {
      fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
      const realWt = fs.realpathSync(wt);

      assert.throws(() => assertWithinWriteScope(wt, path.join(wt, 'anything.txt'), ['']), /read-only|writeScope/i);
      assert.throws(() => assertWithinWriteScope(wt, path.join(wt, 'anything.txt'), ['   ', '\t']), /read-only|writeScope/i);
      assert.throws(() => assertWithinWriteScope(wt, path.join(wt, 'anything.txt'), ['src', '']), /outside allowed writeScope/i);
      assert.throws(() => assertWithinWriteScope(wt, path.join(wt, 'anything.txt'), ['src', '   ']), /outside allowed writeScope/i);
      assert.equal(assertWithinWriteScope(wt, path.join(wt, 'src', 'ok.ts'), ['src', '']), path.join(realWt, 'src', 'ok.ts'));
    } finally {
      fs.rmSync(wt, { recursive: true, force: true });
    }
  });

  it('allows legitimate ..-prefixed filenames and directories inside worktree while still blocking .. traversal', () => {
    const wt = makeTmpDir('leaf-cmd-dotdot-');
    try {
      const realWt = fs.realpathSync(wt);
      fs.mkdirSync(path.join(wt, '..notes-dir'), { recursive: true });

      assert.equal(assertWithinWriteScope(wt, path.join(wt, '..notes.md'), ['.']), path.join(realWt, '..notes.md'));
      assert.equal(assertWithinWriteScope(wt, '..notes.md', ['.']), path.join(realWt, '..notes.md'));
      assert.equal(
        assertWithinWriteScope(wt, path.join(wt, '..notes-dir', 'entry.txt'), ['..notes-dir']),
        path.join(realWt, '..notes-dir', 'entry.txt'),
      );
      assert.throws(() => assertWithinWriteScope(wt, '..', ['.']), /escapes worktree root/i);
      assert.throws(() => assertWithinWriteScope(wt, '../outside.txt', ['.']), /escapes worktree root/i);
    } finally {
      fs.rmSync(wt, { recursive: true, force: true });
    }
  });

});

describe('Local runner worktree lease cleanup', () => {
  it('releases orphaned local leases on kernel restart and preserves remote leases', async () => {
    const h = await startTestKernel({
      prefix: 'leaf-local-lease-restart-',
      seed(db, { dir }) {
        const registry = new NodeRegistry(db);
        registry.registerNode({ nodeId: 'remote', os: process.platform, arch: process.arch, runtimes: [] });
        for (const nodeId of ['local', 'remote']) {
          const res = registry.acquireWorktreeLease({ nodeId, actorId: nodeId, worktreePath: path.join(dir, nodeId) });
          assert.ok(res.ok);
        }
      },
    });
    try {
      const { leases } = h.server.nodeRegistry.listWorktreeLeases();
      assert.equal(leases.find(l => l.nodeId === 'local')?.status, 'released');
      assert.equal(leases.find(l => l.nodeId === 'remote')?.status, 'active');
      const next = await h.client.request<WorktreeLeaseAcquireResponse>({
        op: 'worktree_lease.acquire', nodeId: 'local', actorId: 'local', worktreePath: path.join(h.dir, 'local'),
      });
      assert.ok(next.ok);
      assert.equal(next.lease.leaseEpoch, 2);
    } finally {
      await h.cleanup();
    }
  });

  it('replays runner disconnect cleanup when a sibling actor.patch rolls back the write batch', async () => {
    // Fill each two-op batch explicitly, without depending on the default 2 ms window.
    const h = await startTestKernel({
      prefix: 'leaf-disconnect-replay-',
      serverOptions: { disableTimers: true, groupCommitMs: 10_000, groupCommitMaxBatch: 2 },
    });
    try {
      const drop = await h.connectClient();
      const worktreePath = path.join(h.dir, 'wt');
      const slots = () => readEffectiveCapacityFromDb(h.db.raw).runnerSlots;
      const queue = h.server.queue;
      await Promise.all([
        drop.request({ op: 'runner.hello', runnerId: 'drop', maxConcurrency: 8 }),
        h.client.request({ op: 'runner.hello', runnerId: 'live', maxConcurrency: 3 }),
      ]);
      const [dropped, live] = await Promise.all([
        drop.request<WorktreeLeaseAcquireResponse>({
          op: 'worktree_lease.acquire', nodeId: 'local', actorId: 'drop', worktreePath,
        }),
        h.client.request<WorktreeLeaseAcquireResponse>({
          op: 'worktree_lease.acquire', nodeId: 'local', actorId: 'live', worktreePath: path.join(h.dir, 'other'),
        }),
      ]);
      assert.ok(dropped.ok && live.ok);
      assert.equal(slots(), 11);
      const before = queue.getMetrics();
      await drop.close();
      await waitFor(() => queue.getMetrics().pendingOps === 1);
      await assert.rejects(
        h.client.request({ op: 'actor.patch', actorId: 'missing', patch: { name: 'invalid' } }),
        { code: 'ACTOR_NOT_FOUND' },
      );
      assert.equal(queue.getMetrics().fallbackRetries, before.fallbackRetries + 1);
      const { leases } = h.server.nodeRegistry.listWorktreeLeases();
      assert.deepEqual({
        dropped: leases.find(l => l.leaseId === dropped.lease.leaseId)?.status,
        live: leases.find(l => l.leaseId === live.lease.leaseId)?.status,
        slots: slots(),
      }, { dropped: 'released', live: 'active', slots: 3 });
      const [takeover, heartbeat] = await Promise.all([
        h.client.request<WorktreeLeaseAcquireResponse>({
          op: 'worktree_lease.acquire', nodeId: 'local', actorId: 'next', worktreePath,
        }),
        h.client.request<{ ok: boolean }>({
          op: 'worktree_lease.heartbeat', leaseId: live.lease.leaseId, leaseEpoch: live.lease.leaseEpoch,
        }),
      ]);
      assert.ok(heartbeat.ok);
      assert.ok(takeover.ok);
      assert.equal(takeover.lease.leaseEpoch, dropped.lease.leaseEpoch + 1);
    } finally {
      await h.cleanup();
    }
  });

  it('immediately releases local worktree_leases owned by a disconnected runner without touching live connections or remote nodes', async () => {
    const h = await startTestKernel('leaf-i4631-wt-lease-');
    const wtRoot = makeTmpDir('leaf-i4631-wts-');
    const wtDrop = path.join(wtRoot, 'wt-drop');
    const wtLive = path.join(wtRoot, 'wt-live');
    const wtRemote = path.join(wtRoot, 'wt-remote');
    fs.mkdirSync(wtDrop, { recursive: true });
    fs.mkdirSync(wtLive, { recursive: true });
    fs.mkdirSync(wtRemote, { recursive: true });

    const runnerDrop = new KernelClient(h.server.socketPath);
    const runnerLive = new KernelClient(h.server.socketPath);
    const gatewayClient = new KernelClient(h.server.socketPath);

    try {
      seedRootActor(h.db, 'root', wtRoot);
      for (const [id, workDir] of [
        ['w-drop', wtDrop],
        ['w-live', wtLive],
        ['w-remote', wtRemote],
      ] as const) {
        await h.client.request({
          op: 'actor.upsert',
          actor: {
            id,
            kind: 'worker',
            name: id,
            parentId: 'root',
            status: 'idle',
            workDir,
          },
        });
      }

      await h.client.request({
        op: 'node.register',
        nodeId: 'node-remote-1',
        os: process.platform,
        arch: process.arch,
        runtimes: [{ agentType: 'leaf', models: ['*'], maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
        status: 'online',
        placement: 'server',
        transportMode: 'remote-cas',
      });

      await runnerDrop.connect();
      await runnerLive.connect();
      await gatewayClient.connect();

      const acqDrop = await runnerDrop.request<{
        ok: boolean;
        lease?: { leaseId: string; leaseEpoch: number; status: string };
      }>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-local-drop',
        nodeId: 'local',
        actorId: 'w-drop',
        turnId: 'turn-drop-1',
        worktreePath: wtDrop,
        ttlMs: 120_000,
      });
      assert.equal(acqDrop.ok, true);
      assert.equal(acqDrop.lease?.status, 'active');

      const claimDrop = await runnerDrop.request<{ ok: boolean }>({
        op: 'turn.acquire',
        actorId: 'w-drop',
        turnId: 'turn-drop-1',
      });
      assert.equal(claimDrop.ok, true);

      const acqLive = await runnerLive.request<{
        ok: boolean;
        lease?: { leaseId: string; leaseEpoch: number; status: string };
      }>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-local-live',
        nodeId: 'local',
        actorId: 'w-live',
        turnId: 'turn-live-1',
        worktreePath: wtLive,
        ttlMs: 120_000,
      });
      assert.equal(acqLive.ok, true);
      assert.equal(acqLive.lease?.status, 'active');

      const claimLive = await runnerLive.request<{ ok: boolean }>({
        op: 'turn.acquire',
        actorId: 'w-live',
        turnId: 'turn-live-1',
      });
      assert.equal(claimLive.ok, true);

      const acqRemote = await gatewayClient.request<{
        ok: boolean;
        lease?: { leaseId: string; leaseEpoch: number; status: string };
      }>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-remote-1',
        nodeId: 'node-remote-1',
        actorId: 'w-remote',
        turnId: 'turn-remote-1',
        worktreePath: wtRemote,
        ttlMs: 120_000,
      });
      assert.equal(acqRemote.ok, true);
      assert.equal(acqRemote.lease?.status, 'active');

      // Disconnect the crashed local runner mid-turn AND disconnect the gateway client holding a remote-node lease.
      runnerDrop.close();
      gatewayClient.close();

      await waitFor(async () => {
        const list = await h.client.request<{
          leases: Array<{ leaseId: string; status: string; releasedAt: number | null }>;
        }>({ op: 'worktree_lease.list' });
        const dropRow = list.leases.find((l) => l.leaseId === 'wl-local-drop');
        return dropRow?.status === 'released' && h.server.scheduler.getActiveTurn('w-drop') === undefined;
      }, 2_000);

      const after = await h.client.request<{
        leases: Array<{ leaseId: string; nodeId: string; status: string; releasedAt: number | null }>;
      }>({ op: 'worktree_lease.list' });
      const byId = new Map(after.leases.map((l) => [l.leaseId, l]));

      assert.equal(byId.get('wl-local-drop')?.status, 'released', 'disconnected local runner lease must be released immediately');
      assert.notEqual(byId.get('wl-local-drop')?.releasedAt, null);
      assert.equal(byId.get('wl-local-live')?.status, 'active', 'live local runner lease must remain active');
      assert.equal(byId.get('wl-remote-1')?.status, 'active', 'remote node lease must not be released on local IPC close');

      // Another node/actor must be able to immediately take over the freed worktree without hitting worktree_locked:local.
      const takeover = await h.client.request<{
        ok: boolean;
        reason?: string;
        lease?: { leaseId: string; nodeId: string; status: string; leaseEpoch: number };
      }>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-takeover-1',
        nodeId: 'node-remote-1',
        actorId: 'w-remote',
        turnId: 'turn-takeover-1',
        worktreePath: wtDrop,
        ttlMs: 120_000,
      });
      assert.equal(takeover.ok, true, `expected immediate takeover after runner disconnect, got ${JSON.stringify(takeover)}`);
      assert.equal(takeover.lease?.status, 'active');
      assert.equal(takeover.lease?.leaseEpoch, 2);
    } finally {
      runnerDrop.close();
      runnerLive.close();
      gatewayClient.close();
      await h.cleanup();
      fs.rmSync(wtRoot, { recursive: true, force: true });
    }
  });

  it('canonicalizes symlinked host worktree paths consistently across local <-> remote-cas lease exclusivity and takeovers', async () => {
    const h = await startTestKernel('leaf-symlink-wt-lease-');
    const base = makeTmpDir('leaf-symlink-wt-base-');
    const realRoot = path.join(base, 'real-root');
    const symRoot = path.join(base, 'sym-root');
    const realWt = path.join(realRoot, 'wt-shared');
    const symWt = path.join(symRoot, 'wt-shared');
    fs.mkdirSync(realWt, { recursive: true });
    fs.symlinkSync(realRoot, symRoot, process.platform === 'win32' ? 'junction' : 'dir');
    const canonicalWt = fs.realpathSync(realWt);

    try {
      await h.client.request({
        op: 'node.register',
        nodeId: 'node-remote-sym',
        os: process.platform,
        arch: process.arch,
        runtimes: [{ agentType: 'leaf', models: ['*'], maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        status: 'online',
        placement: 'server',
        transportMode: 'remote-cas',
      });

      // 1. local acquires via symlinked path -> remote-cas is fenced while active, then takes over at epoch 2.
      const localFirst = await h.client.request<WorktreeLeaseAcquireResponse>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-sym-local-1',
        nodeId: 'local',
        actorId: 'actor-local',
        turnId: 'turn-local-1',
        worktreePath: symWt,
        ttlMs: 120_000,
      });
      assert.equal(localFirst.ok, true);
      assert.equal(localFirst.lease.worktreePath, canonicalWt);
      assert.equal(localFirst.lease.leaseEpoch, 1);

      const blockedRemote = await h.client.request<WorktreeLeaseAcquireResponse>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-sym-remote-blocked',
        nodeId: 'node-remote-sym',
        actorId: 'actor-remote',
        turnId: 'turn-remote-blocked',
        worktreePath: symWt,
        ttlMs: 120_000,
      });
      assert.deepEqual(blockedRemote, {
        ok: false,
        reason: 'worktree_locked',
        holderLeaseId: 'wl-sym-local-1',
        holderNodeId: 'local',
      });

      await h.client.request({ op: 'worktree_lease.release', leaseId: 'wl-sym-local-1', leaseEpoch: 1 });

      const remoteTakeover = await h.client.request<WorktreeLeaseAcquireResponse>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-sym-remote-2',
        nodeId: 'node-remote-sym',
        actorId: 'actor-remote',
        turnId: 'turn-remote-2',
        worktreePath: symWt,
        ttlMs: 120_000,
      });
      assert.equal(remoteTakeover.ok, true);
      assert.equal(remoteTakeover.lease.worktreePath, canonicalWt);
      assert.equal(remoteTakeover.lease.leaseEpoch, 2);

      // 2. Reverse direction (remote-cas -> local) enforces lock and monotonically increments to epoch 3.
      const blockedLocal = await h.client.request<WorktreeLeaseAcquireResponse>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-sym-local-blocked',
        nodeId: 'local',
        actorId: 'actor-local',
        turnId: 'turn-local-blocked',
        worktreePath: realWt,
        ttlMs: 120_000,
      });
      assert.deepEqual(blockedLocal, {
        ok: false,
        reason: 'worktree_locked',
        holderLeaseId: 'wl-sym-remote-2',
        holderNodeId: 'node-remote-sym',
      });

      await h.client.request({ op: 'worktree_lease.release', leaseId: 'wl-sym-remote-2', leaseEpoch: 2 });

      const localTakeover = await h.client.request<WorktreeLeaseAcquireResponse>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-sym-local-3',
        nodeId: 'local',
        actorId: 'actor-local',
        turnId: 'turn-local-3',
        worktreePath: symWt,
        ttlMs: 120_000,
      });
      assert.equal(localTakeover.ok, true);
      assert.equal(localTakeover.lease.worktreePath, canonicalWt);
      assert.equal(localTakeover.lease.leaseEpoch, 3);

      // 3. Remote-only non-existent path falls back safely to normalized lexical path.
      const remoteOnlyPath = '/nonexistent-remote-host-root/./workspace/repo/';
      const remoteOnly = await h.client.request<WorktreeLeaseAcquireResponse>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-sym-remote-only',
        nodeId: 'node-remote-sym',
        actorId: 'actor-remote-only',
        turnId: 'turn-remote-only',
        worktreePath: remoteOnlyPath,
        ttlMs: 120_000,
      });
      assert.equal(remoteOnly.ok, true);
      assert.equal(remoteOnly.lease.worktreePath, '/nonexistent-remote-host-root/workspace/repo');
      assert.equal(remoteOnly.lease.leaseEpoch, 1);
    } finally {
      await h.cleanup();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
