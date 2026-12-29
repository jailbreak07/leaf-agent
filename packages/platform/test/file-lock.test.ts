import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  isProcessAlive,
  isZombieState,
  readProcessIdentity,
  withFileLock,
  withFileLockSync,
  withOrderedFileLocks,
} from '../src/index.ts';
import { makeErrno } from './helpers/process.ts';
import { useTempDirs } from './helpers/tmp.ts';

async function spawnLinuxZombie(): Promise<{ zombiePid: number; cleanup: () => Promise<void> } | null> {
  if (process.platform !== 'linux') return null;
  const py = spawn(
    'python3',
    [
      '-c',
      [
        'import os, sys, time',
        'pid = os.fork()',
        'if pid == 0:',
        '    os._exit(0)',
        'sys.stdout.write(str(pid) + "\\n")',
        'sys.stdout.flush()',
        'time.sleep(30)',
      ].join('\n'),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const zombiePid = await new Promise<number>((resolve, reject) => {
    let buf = '';
    const onError = (err: Error) => reject(err);
    py.once('error', onError);
    py.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const line = buf.split('\n')[0]?.trim();
      if (line && /^\d+$/.test(line)) {
        py.off('error', onError);
        resolve(Number.parseInt(line, 10));
      }
    });
  });

  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const ident = readProcessIdentity(zombiePid, { platform: 'linux' });
    if (ident && isZombieState(ident.state)) break;
    await delay(10);
  }

  const cleanup = async () => {
    try { py.kill('SIGKILL'); } catch { /* already exited */ }
    await new Promise<void>((resolve) => {
      if (py.exitCode !== null || py.signalCode !== null) return resolve();
      py.once('exit', () => resolve());
    });
  };
  return { zombiePid, cleanup };
}

describe('file-lock (@leaf/platform): stale-reclaim concurrency, symlink guards, zombie detection, and host-aware staleness', () => {
  const { makeTempDir } = useTempDirs('leaf-file-lock-');

  it('retries Windows EPERM from a delete-pending lock while failing a missing parent immediately', () => {
    const tmpDir = makeTempDir('leaf-lock-delete-pending-');
    const lockPath = path.join(tmpDir, 'pending.lock');
    const originalOpenSync = fs.openSync;
    let injected = true;
    fs.openSync = ((filePath: fs.PathLike, ...args: any[]) => {
      if (filePath === lockPath && injected) {
        injected = false;
        throw Object.assign(new Error('STATUS_DELETE_PENDING'), { code: 'EPERM' });
      }
      return originalOpenSync.call(fs, filePath, ...args);
    }) as typeof fs.openSync;
    try {
      assert.equal(withFileLockSync(lockPath, () => 'acquired', {
        platform: 'win32',
        timeoutMs: 100,
        pollMs: 5,
      }), 'acquired');
      assert.equal(injected, false);
    } finally {
      fs.openSync = originalOpenSync;
    }

    const originalAccessSync = fs.accessSync;
    const originalOpenSyncForFailure = fs.openSync;
    const unwritablePath = path.join(tmpDir, 'unwritable.lock');
    fs.openSync = ((filePath: fs.PathLike, ...args: any[]) => {
      if (filePath === unwritablePath) throw Object.assign(new Error('directory is not writable'), { code: 'EACCES' });
      return originalOpenSyncForFailure.call(fs, filePath, ...args);
    }) as typeof fs.openSync;
    fs.accessSync = (() => {
      throw Object.assign(new Error('directory is not writable'), { code: 'EACCES' });
    }) as typeof fs.accessSync;
    try {
      assert.throws(() => withFileLockSync(unwritablePath, () => undefined, {
        platform: 'win32',
        timeoutMs: 50,
        pollMs: 5,
      }), /directory is not writable/);
    } finally {
      fs.accessSync = originalAccessSync;
      fs.openSync = originalOpenSyncForFailure;
    }
  });

  it('prevents concurrent multi-process stale-reclaim double-eviction races and recovers from abandoned .reclaim.lock', async () => {
    const tmpDir = makeTempDir('leaf-lock-race-');
    const lockPath = path.join(tmpDir, 'shared.lock');
    const reclaimLockPath = `${lockPath}.reclaim.lock`;
    const goFile = path.join(tmpDir, 'go.flag');
    const activeSentinel = path.join(tmpDir, 'active.sentinel');
    const logDir = path.join(tmpDir, 'logs');
    await fsp.mkdir(logDir, { recursive: true });

    await fsp.writeFile(lockPath, JSON.stringify({ pid: 99999991, token: 'stale-main', acquiredAt: Date.now() - 10_000 }), 'utf8');
    await fsp.writeFile(reclaimLockPath, JSON.stringify({ pid: 99999992, token: 'stale-reclaim', acquiredAt: Date.now() - 10_000 }), 'utf8');
    const recoveredVal = await withFileLock(
      lockPath,
      async () => {
        assert.equal(fs.existsSync(lockPath), true);
        return 'recovered';
      },
      { timeoutMs: 2_000, staleMs: 1_000, pollMs: 10 },
    );
    assert.equal(recoveredVal, 'recovered');
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(reclaimLockPath), false);

    await fsp.writeFile(lockPath, JSON.stringify({ pid: 99999993, token: 'initial-dead', acquiredAt: Date.now() - 10_000 }), 'utf8');
    const moduleUrl = new URL('../src/index.ts', import.meta.url).href;
    const workerScript = path.join(tmpDir, 'lock-worker.mjs');
    await fsp.writeFile(
      workerScript,
      `import fs from 'node:fs';
import path from 'node:path';
const { withFileLock } = await import(${JSON.stringify(moduleUrl)});
const [workerId, mode, lockPath, goFile, activeSentinel, logDir] = process.argv.slice(2);
fs.writeFileSync(path.join(logDir, \`ready-\${workerId}\`), '1');
while (!fs.existsSync(goFile)) await new Promise((r) => setTimeout(r, 2));
await withFileLock(
  lockPath,
  async () => {
    if (mode === 'crash') process.exit(0);
    const fd = fs.openSync(activeSentinel, 'wx', 0o600);
    fs.writeFileSync(fd, workerId);
    fs.closeSync(fd);
    try {
      const beforeMeta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (beforeMeta.pid !== process.pid) throw new Error(\`Lock owner PID mismatch: expected \${process.pid}, got \${beforeMeta.pid}\`);
      await new Promise((r) => setTimeout(r, 25));
      const afterMeta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (afterMeta.pid !== process.pid || afterMeta.token !== beforeMeta.token) throw new Error('Live lock file was clobbered');
    } finally {
      fs.unlinkSync(activeSentinel);
    }
    fs.writeFileSync(path.join(logDir, \`done-\${workerId}\`), 'ok');
  },
  { timeoutMs: 10_000, staleMs: 1_000, pollMs: 5 },
);
`,
      'utf8',
    );

    const totalWorkers = 10;
    const crashWorkers = new Set([0, 4]);
    const children = Array.from({ length: totalWorkers }, (_, idx) =>
      spawn(process.execPath, [workerScript, String(idx), crashWorkers.has(idx) ? 'crash' : 'normal', lockPath, goFile, activeSentinel, logDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
    const exitPromises = children.map(
      (child, idx) =>
        new Promise<{ idx: number; code: number | null; stderr: string }>((resolve) => {
          let stderr = '';
          child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
          child.once('exit', (code) => resolve({ idx, code, stderr }));
        }),
    );

    const readyDeadline = Date.now() + 8_000;
    while (Date.now() < readyDeadline) {
      if (fs.readdirSync(logDir).filter((n) => n.startsWith('ready-')).length === totalWorkers) break;
      await delay(10);
    }
    assert.equal(fs.readdirSync(logDir).filter((n) => n.startsWith('ready-')).length, totalWorkers);

    await fsp.writeFile(goFile, 'go');
    for (const r of await Promise.all(exitPromises)) {
      assert.equal(r.code, 0, `Worker ${r.idx} failed (code=${r.code}): ${r.stderr}`);
    }
    assert.equal(fs.readdirSync(logDir).filter((n) => n.startsWith('done-')).length, totalWorkers - crashWorkers.size);
    assert.equal(fs.existsSync(activeSentinel), false);
    assert.equal(fs.existsSync(reclaimLockPath), false);

    assert.equal(await withFileLock(lockPath, async () => 'clean', { timeoutMs: 2_000, staleMs: 1_000, pollMs: 10 }), 'clean');
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(reclaimLockPath), false);
  });

  it('never follows or unlinks symlinked lockPath or .reclaim.lock in withFileLock/withFileLockSync', async () => {
    const tmpDir = makeTempDir('leaf-lock-sym-');
    const oldDate = new Date(Date.now() - 120_000);

    const victimPath = path.join(tmpDir, 'victim.txt');
    const victimContent = JSON.stringify({ pid: 99999991, token: 'dead', acquiredAt: Date.now() - 120_000 });
    fs.writeFileSync(victimPath, victimContent, 'utf8');
    fs.utimesSync(victimPath, oldDate, oldDate);

    const symLockPath = path.join(tmpDir, 'target.lock');
    fs.symlinkSync(victimPath, symLockPath);

    await assert.rejects(() => withFileLock(symLockPath, async () => 'no', { timeoutMs: 120, staleMs: 1_000, pollMs: 10 }), /Timed out/);
    assert.equal(fs.lstatSync(symLockPath).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(victimPath, 'utf8'), victimContent);

    assert.throws(() => withFileLockSync(symLockPath, () => 'no', { timeoutMs: 120, staleMs: 1_000, pollMs: 10 }), /Timed out/);
    assert.equal(fs.lstatSync(symLockPath).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(victimPath, 'utf8'), victimContent);

    const mainLockPath = path.join(tmpDir, 'main.lock');
    fs.writeFileSync(mainLockPath, JSON.stringify({ pid: 99999992, token: 'stale-main', acquiredAt: Date.now() - 120_000 }), 'utf8');
    const reclaimVictimPath = path.join(tmpDir, 'reclaim-victim.txt');
    const reclaimVictimContent = JSON.stringify({ pid: 99999993, token: 'dead-reclaim', acquiredAt: Date.now() - 120_000 });
    fs.writeFileSync(reclaimVictimPath, reclaimVictimContent, 'utf8');
    fs.utimesSync(reclaimVictimPath, oldDate, oldDate);

    const reclaimLockPath = `${mainLockPath}.reclaim.lock`;
    fs.symlinkSync(reclaimVictimPath, reclaimLockPath);
    await assert.rejects(() => withFileLock(mainLockPath, async () => 'no', { timeoutMs: 150, staleMs: 1_000, pollMs: 10 }), /Timed out/);
    assert.equal(fs.lstatSync(reclaimLockPath).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(reclaimVictimPath, 'utf8'), reclaimVictimContent);

    fs.unlinkSync(reclaimLockPath);
    assert.equal(await withFileLock(mainLockPath, async () => 'acquired', { timeoutMs: 1_000, staleMs: 1_000, pollMs: 10 }), 'acquired');
    assert.equal(fs.existsSync(mainLockPath), false);
    assert.equal(fs.existsSync(reclaimLockPath), false);
  });

  it('treats a real Linux Z-state zombie PID as dead in isProcessAlive and immediately reclaims its lock', async (t) => {
    if (process.platform !== 'linux') {
      t.skip('[PLATFORM_ONLY] Linux /proc/<pid>/stat zombie test requires linux');
      return;
    }
    const zombie = await spawnLinuxZombie();
    assert.ok(zombie);
    const tmpDir = makeTempDir('leaf-lock-zombie-');
    try {
      const ident = readProcessIdentity(zombie.zombiePid, { platform: 'linux' });
      assert.ok(ident && isZombieState(ident.state));
      assert.doesNotThrow(() => process.kill(zombie.zombiePid, 0));
      assert.equal(isProcessAlive(zombie.zombiePid), false);

      const lockPath = path.join(tmpDir, 'zombie.lock');
      await fsp.writeFile(lockPath, JSON.stringify({ pid: zombie.zombiePid, host: os.hostname(), token: 'zombie-owner', acquiredAt: Date.now() }), 'utf8');

      const t0 = Date.now();
      assert.equal(await withFileLock(lockPath, async () => 'reclaimed-zombie', { timeoutMs: 2_000, staleMs: 60_000, pollMs: 10 }), 'reclaimed-zombie');
      assert.ok(Date.now() - t0 < 1_500);
      assert.equal(fs.existsSync(lockPath), false);
    } finally {
      await zombie.cleanup();
    }
  });

  it('never steals a lock owned by a live local PID even past staleMs, while reclaiming expired remote-host locks', async () => {
    const tmpDir = makeTempDir('leaf-lock-host-');
    const lockPath = path.join(tmpDir, 'host-aware.lock');
    const oldDate = new Date(Date.now() - 120_000);

    await fsp.writeFile(lockPath, JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'live-local', acquiredAt: Date.now() - 120_000 }), 'utf8');
    await fsp.utimes(lockPath, oldDate, oldDate);
    await assert.rejects(() => withFileLock(lockPath, async () => 'stolen', { timeoutMs: 120, staleMs: 100, pollMs: 10 }), /Timed out/);
    assert.equal((JSON.parse(await fsp.readFile(lockPath, 'utf8')) as { token: string }).token, 'live-local');

    await fsp.writeFile(lockPath, JSON.stringify({ pid: process.pid, host: 'remote-host.invalid', token: 'expired-remote', acquiredAt: Date.now() - 120_000 }), 'utf8');
    await fsp.utimes(lockPath, oldDate, oldDate);
    assert.equal(await withFileLock(lockPath, async () => 'remote-reclaimed', { timeoutMs: 1_000, staleMs: 100, pollMs: 10 }), 'remote-reclaimed');
    assert.equal(fs.existsSync(lockPath), false);
  });

  it('F-03: records startTime in lock metadata and immediately reclaims recycled-PID locks without waiting for staleMs', async () => {
    const tmpDir = makeTempDir('leaf-lock-starttime-');
    const lockPath = path.join(tmpDir, 'starttime.lock');
    const selfIdent = readProcessIdentity(process.pid);

    await withFileLock(lockPath, async () => {
      const raw = JSON.parse(await fsp.readFile(lockPath, 'utf8')) as { pid: number; startTime?: string };
      assert.equal(raw.pid, process.pid);
      if (selfIdent?.startTime) {
        assert.equal(raw.startTime, selfIdent.startTime);
      }
    });
    assert.equal(fs.existsSync(lockPath), false);

    if (!selfIdent?.startTime) return;

    // 1. Live local PID with MATCHING startTime must NEVER be stolen even past staleMs
    const oldDate = new Date(Date.now() - 120_000);
    await fsp.writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        startTime: selfIdent.startTime,
        host: os.hostname(),
        token: 'live-matching-starttime',
        acquiredAt: Date.now() - 120_000,
      }),
      'utf8',
    );
    await fsp.utimes(lockPath, oldDate, oldDate);
    await assert.rejects(
      () => withFileLock(lockPath, async () => 'stolen', { timeoutMs: 120, staleMs: 100, pollMs: 10 }),
      /Timed out/,
    );
    assert.equal((JSON.parse(await fsp.readFile(lockPath, 'utf8')) as { token: string }).token, 'live-matching-starttime');

    // 2. Live local PID with MISMATCHED startTime (recycled PID after reboot/container restart)
    //    must be reclaimed IMMEDIATELY even when staleMs is 60_000ms and acquiredAt is recent!
    await fsp.writeFile(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        startTime: `${selfIdent.startTime}-recycled-prior-boot`,
        host: os.hostname(),
        token: 'recycled-pid-lock',
        acquiredAt: Date.now(),
      }),
      'utf8',
    );
    const t0 = Date.now();
    assert.equal(
      await withFileLock(lockPath, async () => 'reclaimed-recycled-async', {
        timeoutMs: 2_000,
        staleMs: 60_000,
        pollMs: 10,
      }),
      'reclaimed-recycled-async',
    );
    assert.ok(Date.now() - t0 < 1_500, 'recycled-PID lock must be reclaimed immediately without waiting for staleMs');
    assert.equal(fs.existsSync(lockPath), false);

    // 3. Synchronous withFileLockSync also reclaims recycled-PID lock and recycled .reclaim.lock immediately
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        startTime: `${selfIdent.startTime}-recycled-sync`,
        host: os.hostname(),
        token: 'recycled-sync-lock',
        acquiredAt: Date.now(),
      }),
      'utf8',
    );
    fs.writeFileSync(
      `${lockPath}.reclaim.lock`,
      JSON.stringify({
        pid: process.pid,
        startTime: `${selfIdent.startTime}-recycled-reclaim`,
        host: os.hostname(),
        token: 'recycled-reclaim-lock',
        acquiredAt: Date.now(),
      }),
      'utf8',
    );
    assert.equal(
      withFileLockSync(lockPath, () => 'reclaimed-recycled-sync', {
        timeoutMs: 2_000,
        staleMs: 60_000,
        pollMs: 10,
      }),
      'reclaimed-recycled-sync',
    );
    assert.equal(fs.existsSync(lockPath), false);
    assert.equal(fs.existsSync(`${lockPath}.reclaim.lock`), false);
  });

  it('enforces cross-process file lock mutual exclusion, lexical ordering, and dead-PID stale lock recovery', async () => {
    const tmpDir = makeTempDir('leaf-plat-lock-');
    const lockA = path.join(tmpDir, 'a.lock');
    const lockB = path.join(tmpDir, 'b.lock');

    // Seed a stale lock with an unreachable dead PID
    fs.writeFileSync(lockA, JSON.stringify({ pid: 99999999, token: 'dead', acquiredAt: 1 }), 'utf8');

    let active = 0;
    let maxActive = 0;
    await Promise.all([
      withFileLock(lockA, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await delay(40);
        active -= 1;
      }),
      withFileLock(lockA, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await delay(40);
        active -= 1;
      }),
    ]);
    assert.equal(maxActive, 1);
    assert.equal(fs.existsSync(lockA), false);

    // Lexical multi-lock ordering prevents AB/BA deadlock
    const [r1, r2] = await Promise.all([
      withOrderedFileLocks([lockB, lockA], async () => 'ok1'),
      withOrderedFileLocks([lockA, lockB], async () => 'ok2'),
    ]);
    assert.equal(r1, 'ok1');
    assert.equal(r2, 'ok2');
  });
});

const quick = { timeoutMs: 180, pollMs: 5, staleMs: 60_000 };
const skipChmod = (process.platform === 'win32' || process.getuid?.() === 0) &&
  '[PLATFORM_ONLY] requires unprivileged POSIX directory permissions';

describe('file-lock (@leaf/platform): failed file lock release recovery', () => {
  const { makeTempDir } = useTempDirs('leaf-file-lock-release-');

  for (const lock of [withFileLock, withFileLockSync]) {
    it(`${lock.name} recovers immediately after directory EACCES clears`, { skip: skipChmod }, async () => {
      const dir = makeTempDir();
      const file = path.join(dir, 'runtime-state.lock');
      try {
        assert.equal(await lock(file, () => {
          fs.chmodSync(dir, 0o500);
          return 'committed';
        }), 'committed');
        assert.ok(fs.existsSync(file), 'unlink should have been denied');
      } finally {
        fs.chmodSync(dir, 0o700);
      }

      assert.equal(await lock(file, () => 'next', quick), 'next');
      assert.deepEqual(fs.readdirSync(dir), []);
    });

    it(`${lock.name} retries a single EPERM before returning`, async (t) => {
      const file = path.join(makeTempDir(), 'runtime-state.lock');
      let injected = false;
      const fail = (target: fs.PathLike) => {
        assert.equal(target, file);
        injected = true;
        throw makeErrno('EPERM', 'transient unlink failure');
      };
      if (lock === withFileLock) t.mock.method(fsp, 'unlink', async (target: fs.PathLike) => fail(target), { times: 1 });
      else t.mock.method(fs, 'unlinkSync', fail, { times: 1 });

      assert.equal(await lock(file, () => 4), 4);
      assert.ok(injected);
      assert.equal(fs.existsSync(file), false);
      assert.equal(await lock(file, () => 5, quick), 5);
    });
  }

  it('lets another process reclaim the released generation while its PID is alive', { skip: skipChmod }, () => {
    const dir = makeTempDir();
    const file = path.join(dir, 'runtime-state.lock');
    try {
      withFileLockSync(file, () => fs.chmodSync(dir, 0o500));
      assert.ok(fs.existsSync(file));
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    const moduleUrl = new URL('../src/file-lock.ts', import.meta.url).href;
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { withFileLock } from ${JSON.stringify(moduleUrl)};
      await withFileLock(process.argv[1], () => {}, ${JSON.stringify(quick)});
    `, file], { timeout: 10_000 });
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it('retains the callback error and local release if the file is also read-only', { skip: skipChmod }, async (t) => {
    const dir = makeTempDir();
    const file = path.join(dir, 'runtime-state.lock');
    const warning = t.mock.method(process, 'emitWarning', () => {});
    const failure = new Error('callback failed');
    try {
      await assert.rejects(withFileLock(file, () => {
        fs.chmodSync(file, 0o400);
        fs.chmodSync(dir, 0o500);
        throw failure;
      }), (err) => err === failure);
      assert.ok(warning.mock.calls.some(({ arguments: args }) => String(args[0]).includes(file)));
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, process.pid);
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    assert.equal(withFileLockSync(file, () => 'next', quick), 'next');
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it('rechecks the token before retrying unlink even on the same inode', async (t) => {
    const file = path.join(makeTempDir(), 'runtime-state.lock');
    const replacement = JSON.stringify({ pid: process.pid, token: 'next-owner', acquiredAt: Date.now() });
    t.mock.method(fsp, 'unlink', async () => {
      fs.writeFileSync(file, replacement);
      throw makeErrno('EBUSY', 'lock replaced during release');
    }, { times: 1 });
    await withFileLock(file, () => {});
    assert.equal(fs.readFileSync(file, 'utf8'), replacement);
    assert.throws(() => withFileLockSync(file, () => assert.fail('stolen'), quick), /Timed out/);
  });

  it('never evicts a live callback even past staleMs with process probes unavailable', async (t) => {
    const file = path.join(makeTempDir(), 'runtime-state.lock');
    const impatient = { ...quick, staleMs: 100 };
    await withFileLock(file, async () => {
      const original = fs.readFileSync(file, 'utf8');
      const read = fs.readFileSync;
      t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
        if (args[0] === `/proc/${process.pid}/stat`) throw makeErrno('EACCES', 'process probe unavailable');
        return read(...args);
      });
      const fail = () => assert.fail('entered an active critical section');
      await assert.rejects(withFileLock(file, fail, impatient), /Timed out/);
      assert.throws(() => withFileLockSync(file, fail, impatient), /Timed out/);
      assert.equal(fs.readFileSync(file, 'utf8'), original);
    }, { metadata: { released: true } });
  });
});
