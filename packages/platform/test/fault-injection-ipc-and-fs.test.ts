// SQLite / DO-178B style fault-injection suite for @leaf/platform primitives:
//   1. Concurrent stale Unix socket reclamation races in `bindIpcServer` (in-process + cross-process),
//      plus symlinked & stale `.bind.lock` fault injection.
//   2. `writeAtomicPrivateFileSync` mid-write ENOSPC, fsync EIO, rename EACCES/EXDEV, and crash-residual
//      `.tmp-*` tolerance with byte-level target integrity and zero dirty-temp guarantees.
//   3. `withFileLock` / `withFileLockSync` ENOSPC during lock-metadata write (zero 0-byte orphan wedge),
//      callback exception release guarantees, and corrupt orphan lock recovery under contention.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it, mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  PrivateFileError,
  bindIpcServer,
  probeUnixSocket,
  readRegularFileStrictSync,
  scrubLiveLeafEnv,
  withFileLock,
  withFileLockSync,
  writeAtomicPrivateFileSync,
  type BoundIpcHandle,
} from '../src/index.ts';
import { makeErrno } from './helpers/process.ts';
import { useTempDirs } from './helpers/tmp.ts';

const skipPosix = process.platform === 'win32' && '[PLATFORM_ONLY] requires POSIX Unix sockets/permissions';

async function createStaleUnixSocket(dir: string, name: string): Promise<string> {
  const target = path.join(dir, name);
  const ephemeral = path.join(dir, `.seed-${process.pid}-${Math.random().toString(16).slice(2, 10)}.sock`);
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(ephemeral, () => resolve());
  });
  try {
    fs.linkSync(ephemeral, target);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    try { fs.unlinkSync(ephemeral); } catch { /* already unlinked */ }
  }
  assert.equal(await probeUnixSocket(target, 300), 'refused');
  return target;
}

function dialAndReadBanner(socketPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let data = '';
    sock.setEncoding('utf8');
    sock.once('error', reject);
    sock.on('data', (chunk: string) => { data += chunk; });
    sock.once('end', () => resolve(data));
  });
}

function buildIsolatedChildEnv(tmpDir: string, sockPath: string): NodeJS.ProcessEnv {
  const clean = scrubLiveLeafEnv(process.env);
  delete clean.NODE_TEST_CONTEXT;
  return {
    ...clean,
    HOME: tmpDir,
    LEAF_DATA_DIR: tmpDir,
    LEAF_STATE_DB: path.join(tmpDir, 'state.db'),
    LEAF_TRACES_DIR: path.join(tmpDir, 'traces'),
    LEAF_KERNEL_SOCK: sockPath,
    LEAF_KERNEL_SOCKET: sockPath,
    LEAF_EXECD_SOCK: path.join(tmpDir, 'execd.sock'),
  };
}

describe('fault-injection (@leaf/platform): IPC stale-socket race, atomic private writes, and file-lock resilience', () => {
  const { makeTempDir } = useTempDirs('leaf-fi-platform-');

  it('prevents concurrent stale Unix socket overwrite races across 10 in-process rounds of 4 contenders', { skip: skipPosix }, async () => {
    const dir = makeTempDir('leaf-fi-ipc-inproc-');
    const sockPath = path.join(dir, 'kernel.sock');

    for (let round = 0; round < 10; round += 1) {
      await createStaleUnixSocket(dir, 'kernel.sock');
      const staleInode = fs.lstatSync(sockPath, { bigint: true }).ino;

      const contenders = Array.from({ length: 4 }, (_, idx) => {
        const srv = net.createServer((conn) => {
          conn.on('error', () => {});
          conn.end(`round=${round}:winner=${idx}\n`);
        });
        return bindIpcServer(srv, { address: sockPath, runtimeMode: 'local', socketMode: 0o600 })
          .then((handle) => ({ ok: true as const, idx, handle }))
          .catch((err: unknown) => ({ ok: false as const, idx, err }));
      });

      const outcomes = await Promise.all(contenders);
      const winners = outcomes.filter((o): o is { ok: true; idx: number; handle: BoundIpcHandle } => o.ok);
      const losers = outcomes.filter((o): o is { ok: false; idx: number; err: unknown } => !o.ok);

      try {
        assert.equal(
          winners.length,
          1,
          `round ${round}: expected exactly 1 winner on stale socket race, got ${winners.length}`,
        );
        assert.equal(losers.length, 3, `round ${round}: expected 3 EADDRINUSE losers`);
        for (const loser of losers) {
          assert.equal(
            (loser.err as NodeJS.ErrnoException)?.code,
            'EADDRINUSE',
            `round ${round}: loser ${loser.idx} failed with unexpected error: ${String(loser.err)}`,
          );
        }

        const winner = winners[0]!;
        const liveStat = fs.lstatSync(sockPath, { bigint: true });
        assert.notEqual(liveStat.ino, staleInode);
        assert.equal(winner.handle.boundInode, fs.statSync(sockPath).ino);
        assert.equal(await dialAndReadBanner(sockPath), `round=${round}:winner=${winner.idx}\n`);
      } finally {
        for (const w of winners) {
          await w.handle.close();
        }
      }

      // No leftover socket, temp `.p*` socket, or `.bind.lock` files after clean close.
      assert.deepEqual(fs.readdirSync(dir), []);
    }
  });

  it('prevents cross-process concurrent stale Unix socket overwrite races across 4 synchronized Node processes', { skip: skipPosix }, async () => {
    const dir = makeTempDir('leaf-fi-ipc-xproc-');
    const sockPath = path.join(dir, 'kernel.sock');
    const goFile = path.join(dir, 'go.flag');
    const releaseFile = path.join(dir, 'release.flag');
    const statusDir = path.join(dir, 'status');
    fs.mkdirSync(statusDir, { recursive: true });
    await createStaleUnixSocket(dir, 'kernel.sock');

    const moduleUrl = new URL('../src/index.ts', import.meta.url).href;
    const workerScript = path.join(dir, 'ipc-racer.mjs');
    fs.writeFileSync(
      workerScript,
      `import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
const { bindIpcServer } = await import(${JSON.stringify(moduleUrl)});
const [id, sockPath, goFile, releaseFile, statusDir] = process.argv.slice(2);
fs.writeFileSync(path.join(statusDir, \`ready-\${id}\`), '1');
while (!fs.existsSync(goFile)) await new Promise((r) => setTimeout(r, 2));
const srv = net.createServer((c) => { c.on('error', () => {}); c.end(\`winner=\${id}\\n\`); });
try {
  const handle = await bindIpcServer(srv, { address: sockPath, runtimeMode: 'local', socketMode: 0o600 });
  fs.writeFileSync(path.join(statusDir, \`result-\${id}.json\`), JSON.stringify({ ok: true, id, inode: handle.boundInode }));
  while (!fs.existsSync(releaseFile)) await new Promise((r) => setTimeout(r, 10));
  await handle.close();
} catch (err) {
  fs.writeFileSync(path.join(statusDir, \`result-\${id}.json\`), JSON.stringify({ ok: false, id, code: err?.code ?? null, msg: err?.message ?? String(err) }));
}
`,
      'utf8',
    );

    const total = 4;
    const childEnv = buildIsolatedChildEnv(dir, sockPath);
    const children = Array.from({ length: total }, (_, idx) =>
      spawn(process.execPath, [workerScript, String(idx), sockPath, goFile, releaseFile, statusDir], {
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
    const exits = children.map(
      (child, idx) =>
        new Promise<{ idx: number; code: number | null; stderr: string }>((resolve) => {
          let stderr = '';
          child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
          child.once('exit', (code) => resolve({ idx, code, stderr }));
        }),
    );

    try {
      const readyDeadline = Date.now() + 8_000;
      while (Date.now() < readyDeadline) {
        if (fs.readdirSync(statusDir).filter((f) => f.startsWith('ready-')).length === total) break;
        await delay(10);
      }
      assert.equal(fs.readdirSync(statusDir).filter((f) => f.startsWith('ready-')).length, total);

      fs.writeFileSync(goFile, 'go');

      const resultDeadline = Date.now() + 8_000;
      while (Date.now() < resultDeadline) {
        if (fs.readdirSync(statusDir).filter((f) => f.startsWith('result-')).length === total) break;
        await delay(10);
      }
      assert.equal(fs.readdirSync(statusDir).filter((f) => f.startsWith('result-')).length, total);

      const results = Array.from({ length: total }, (_, idx) =>
        JSON.parse(fs.readFileSync(path.join(statusDir, `result-${idx}.json`), 'utf8')) as {
          ok: boolean;
          id: string;
          inode?: number;
          code?: string | null;
          msg?: string;
        },
      );
      const winners = results.filter((r) => r.ok);
      const losers = results.filter((r) => !r.ok);
      assert.equal(winners.length, 1, `expected exactly 1 cross-process winner, got: ${JSON.stringify(results)}`);
      assert.equal(losers.length, total - 1);
      for (const loser of losers) {
        assert.equal(loser.code, 'EADDRINUSE', `unexpected loser error: ${JSON.stringify(loser)}`);
      }

      const winner = winners[0]!;
      assert.equal(fs.statSync(sockPath).ino, winner.inode);
      assert.equal(await dialAndReadBanner(sockPath), `winner=${winner.id}\n`);
    } finally {
      fs.writeFileSync(releaseFile, 'done');
      for (const r of await Promise.all(exits)) {
        assert.equal(r.code, 0, `worker ${r.idx} exited ${r.code}: ${r.stderr}`);
      }
    }

    assert.equal(fs.existsSync(sockPath), false);
    assert.equal(fs.existsSync(path.join(dir, '.kernel.sock.bind.lock')), false);
  });

  it('rejects symlinked .bind.lock fail-closed and self-heals dead-PID stale .bind.lock during bindIpcServer', { skip: skipPosix }, async () => {
    const dir = makeTempDir('leaf-fi-ipc-lock-');
    const sockPath = path.join(dir, 'kernel.sock');
    const bindLockPath = path.join(dir, '.kernel.sock.bind.lock');
    const victimPath = path.join(dir, 'victim.txt');
    fs.writeFileSync(victimPath, 'precious-victim', 'utf8');

    // 1. Symlinked .bind.lock must fail closed immediately without touching victimPath
    fs.symlinkSync(victimPath, bindLockPath);
    await assert.rejects(
      () => bindIpcServer(net.createServer(), { address: sockPath, runtimeMode: 'local' }),
      /unsafe IPC bind lock/i,
    );
    assert.equal(fs.readFileSync(victimPath, 'utf8'), 'precious-victim');
    assert.equal(fs.lstatSync(bindLockPath).isSymbolicLink(), true);
    fs.unlinkSync(bindLockPath);

    // 2. Dead-PID stale .bind.lock + stale socket must both self-heal cleanly
    await createStaleUnixSocket(dir, 'kernel.sock');
    fs.writeFileSync(
      bindLockPath,
      JSON.stringify({ pid: 99999997, host: os.hostname(), token: 'dead-binder', acquiredAt: Date.now() - 60_000 }),
      { mode: 0o600 },
    );
    const srv = net.createServer((c) => { c.on('error', () => {}); c.end('healed\n'); });
    const handle = await bindIpcServer(srv, { address: sockPath, runtimeMode: 'local', socketMode: 0o600 });
    try {
      assert.equal(await dialAndReadBanner(sockPath), 'healed\n');
      assert.equal(fs.existsSync(bindLockPath), false);
    } finally {
      await handle.close();
    }
  });

  it('writeAtomicPrivateFileSync leaves zero partial dirty files on mid-write ENOSPC, fsync EIO, rename EACCES/EXDEV, and tolerates residual .tmp-* files', () => {
    const dir = makeTempDir('leaf-fi-atomic-');
    const target = path.join(dir, 'credentials.json');
    const originalPayload = JSON.stringify({ version: 1, token: 'original-intact-secret' }) + '\n';
    writeAtomicPrivateFileSync(target, originalPayload, { mode: 0o600 });
    assert.equal(readRegularFileStrictSync(target), originalPayload);

    // Seed residual stale .tmp-* file from an earlier hard power-loss crash
    const staleTmp = path.join(dir, '.credentials.json.tmp-99999-deadbeef0001');
    fs.writeFileSync(staleTmp, '{"half_written":', { mode: 0o600 });

    const assertOriginalUntouchedAndNoNewTmp = (label: string) => {
      assert.equal(fs.readFileSync(target, 'utf8'), originalPayload, `${label}: original file corrupted`);
      if (process.platform !== 'win32') {
        assert.equal(fs.lstatSync(target).mode & 0o777, 0o600, `${label}: mode drifted`);
      }
      const tmps = fs.readdirSync(dir).filter((f) => f.includes('.tmp-'));
      assert.deepEqual(tmps, [path.basename(staleTmp)], `${label}: leaked dirty temp files: ${JSON.stringify(tmps)}`);
    };

    // Fault 1: Partial write followed by ENOSPC on second chunk
    {
      const origWriteSync = fs.writeSync;
      let calls = 0;
      const stub = mock.method(fs, 'writeSync', (...args: Parameters<typeof fs.writeSync>) => {
        const buf = args[1];
        if (Buffer.isBuffer(buf) && buf.toString('utf8').includes('enospc-update')) {
          calls += 1;
          if (calls === 1) {
            // Write only first 12 bytes to simulate a half-written disk block before ENOSPC
            return origWriteSync(args[0], buf, 0, 12);
          }
          throw makeErrno('ENOSPC', 'No space left on device');
        }
        return origWriteSync(...args);
      });
      try {
        assert.throws(
          () => writeAtomicPrivateFileSync(target, '{"version":2,"tag":"enospc-update","pad":"' + 'x'.repeat(256) + '"}\n'),
          (err: unknown) => err instanceof PrivateFileError && err.code === 'IO_ERROR' && err.errnoCode === 'ENOSPC',
        );
      } finally {
        stub.mock.restore();
      }
      assert.equal(calls, 2);
      assertOriginalUntouchedAndNoNewTmp('mid-write ENOSPC');
    }

    // Fault 2: fsyncSync throws EIO after full write to temp file
    {
      const origFsyncSync = fs.fsyncSync;
      let faulted = false;
      const stub = mock.method(fs, 'fsyncSync', (fd: number) => {
        if (!faulted) {
          faulted = true;
          throw makeErrno('EIO', 'Input/output error during fsync');
        }
        return origFsyncSync(fd);
      });
      try {
        assert.throws(
          () => writeAtomicPrivateFileSync(target, '{"version":3,"tag":"fsync-eio"}\n'),
          (err: unknown) => err instanceof PrivateFileError && err.code === 'IO_ERROR' && err.errnoCode === 'EIO',
        );
      } finally {
        stub.mock.restore();
      }
      assertOriginalUntouchedAndNoNewTmp('fsync EIO');
    }

    // Fault 3: renameSync throws EXDEV / EACCES
    for (const errno of ['EXDEV', 'EACCES'] as const) {
      const origRenameSync = fs.renameSync;
      const stub = mock.method(fs, 'renameSync', (oldPath: fs.PathLike, newPath: fs.PathLike) => {
        if (String(newPath) === target) {
          throw makeErrno(errno, `Simulated ${errno} on rename`);
        }
        return origRenameSync(oldPath, newPath);
      });
      try {
        assert.throws(
          () => writeAtomicPrivateFileSync(target, `{"version":4,"tag":"${errno}"}\n`),
          (err: unknown) => err instanceof PrivateFileError && err.code === 'IO_ERROR' && err.errnoCode === errno,
        );
      } finally {
        stub.mock.restore();
      }
      assertOriginalUntouchedAndNoNewTmp(`rename ${errno}`);
    }

    // Recovery: subsequent healthy write succeeds cleanly despite residual stale `.tmp-*` file
    const nextPayload = JSON.stringify({ version: 5, token: 'recovered-cleanly' }) + '\n';
    writeAtomicPrivateFileSync(target, nextPayload, { mode: 0o600 });
    assert.equal(readRegularFileStrictSync(target), nextPayload);
    assert.deepEqual(
      fs.readdirSync(dir).filter((f) => f.includes('.tmp-')),
      [path.basename(staleTmp)],
    );
  });

  it('withFileLock & withFileLockSync clean up 0-byte lockfiles on ENOSPC metadata write, release on callback throw, and recover corrupt orphans under contention', async () => {
    const dir = makeTempDir('leaf-fi-lock-');
    const lockPath = path.join(dir, 'critical.lock');

    // 1. ENOSPC during tryAcquireLockOnce writeFileSync must NOT leave a 0-byte orphan lock that wedges callers for staleMs
    {
      const origWriteFileSync = fs.writeFileSync;
      let injected = false;
      const stub = mock.method(fs, 'writeFileSync', (...args: Parameters<typeof fs.writeFileSync>) => {
        if (!injected && typeof args[0] === 'number' && typeof args[1] === 'string' && args[1].includes('"token"')) {
          injected = true;
          throw makeErrno('ENOSPC', 'No space left on device while writing lock metadata');
        }
        return origWriteFileSync(...args);
      });
      try {
        await assert.rejects(
          () => withFileLock(lockPath, async () => 'never', { timeoutMs: 2_000, staleMs: 60_000, pollMs: 5 }),
          (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOSPC',
        );
      } finally {
        stub.mock.restore();
      }
      assert.equal(injected, true);
      assert.equal(fs.existsSync(lockPath), false, 'ENOSPC lock metadata write must unlink half-initialized 0-byte lockfile');

      // Immediate re-acquisition must succeed in << staleMs (60s)
      const t0 = Date.now();
      const val = withFileLockSync(lockPath, () => 'immediate-after-enospc', { timeoutMs: 2_000, staleMs: 60_000, pollMs: 5 });
      assert.equal(val, 'immediate-after-enospc');
      assert.ok(Date.now() - t0 < 500, `lock acquisition after ENOSPC took too long: ${Date.now() - t0}ms`);
      assert.equal(fs.existsSync(lockPath), false);
    }

    // 2. Callback exceptions in both async and sync variants must always release lock cleanly
    await assert.rejects(
      () => withFileLock(lockPath, async () => {
        assert.equal(fs.existsSync(lockPath), true);
        throw new Error('boom-async');
      }, { timeoutMs: 1_000, pollMs: 5 }),
      /boom-async/,
    );
    assert.equal(fs.existsSync(lockPath), false);

    assert.throws(
      () => withFileLockSync(lockPath, () => {
        assert.equal(fs.existsSync(lockPath), true);
        throw new Error('boom-sync');
      }, { timeoutMs: 1_000, pollMs: 5 }),
      /boom-sync/,
    );
    assert.equal(fs.existsSync(lockPath), false);

    // 3. Pre-existing 0-byte corrupt orphan lock from an abrupt SIGKILL recovers via orphanGraceMs
    //    and serializes 6 concurrent in-process contenders updating a shared counter atomically.
    const counterPath = path.join(dir, 'counter.json');
    writeAtomicPrivateFileSync(counterPath, JSON.stringify({ count: 0 }) + '\n');
    fs.writeFileSync(lockPath, '', { mode: 0o600 });
    const oldTime = new Date(Date.now() - 2_000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    let inCritical = 0;
    let maxConcurrent = 0;
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        withFileLock(
          lockPath,
          async () => {
            inCritical += 1;
            maxConcurrent = Math.max(maxConcurrent, inCritical);
            try {
              const cur = JSON.parse(readRegularFileStrictSync(counterPath)) as { count: number };
              await delay(5);
              writeAtomicPrivateFileSync(counterPath, JSON.stringify({ count: cur.count + 1, last: i }) + '\n');
            } finally {
              inCritical -= 1;
            }
          },
          { timeoutMs: 5_000, staleMs: 60_000, orphanGraceMs: 100, pollMs: 5 },
        ),
      ),
    );
    assert.equal(maxConcurrent, 1, 'withFileLock must guarantee strict mutual exclusion');
    assert.equal((JSON.parse(readRegularFileStrictSync(counterPath)) as { count: number }).count, 6);
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(`${lockPath}.reclaim.lock`), false);
  });
});
