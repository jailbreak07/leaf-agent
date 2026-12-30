import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  LEAF_ENVELOPE_ID_ENV,
  ProcessEnvelope,
  createUtf8LineDecoder,
  getActiveEnvelopeCount,
  isExemptMacosLaunchServicesEnv,
  isZombieState,
  normalizeNativeStdio,
  normalizeReadlinkTarget,
  parseLinuxProcStat,
  parseMacosPsArgvOutput,
  parseMacosPsEnvOutput,
  parseMacosPsOutput,
  parseWindowsCreationDateOutput,
  readLinuxProcessChildren,
  readProcessIdentity,
  reapExitedProcessGroup,
  removeDirViaAtomicTrash,
  resolveLeafProcBinary,
  resolveWindowsPowerShellPath,
  selectEnvelopeMembersFromTable,
  signalPidVerified,
  spawnProcessEnvelope,
  sweepProcessEnvelopeFallback,
  toWindowsExtendedPath,
  verifyProcessIdentity,
  type AtomicTrashFsOps,
  type ProcessIdentity,
} from '../src/index.ts';
import { flushPendingAtomicTrashDrains } from '../src/fs-retry.ts';
import type { AtomicTrashFsOps } from '../src/fs-retry.ts';
import { reapProcessTree } from '../src/process-tree.ts';
import { isPidAlive, makeErrno, waitForAllDead, waitForFileJson, waitForFileText as waitForFile } from './helpers/process.ts';

it('registers a Darwin foreground group even with an empty PATH', t => {
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    return t.skip('[PLATFORM_ONLY] requires POSIX ps with lstart');
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-darwin-group-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  // Import in the child so the environment captured for ps also has an empty PATH.
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import cp from 'node:child_process';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    if (process.platform === 'linux') {
      // Only the Darwin sysctl keys need a stand-in. Use the real ps and process group.
      const spawn = cp.spawnSync;
      cp.spawnSync = (bin, args, opts) => {
        if (bin === '/usr/sbin/sysctl' || bin === '/sbin/sysctl') {
          return { status: 0, stdout: 'boot-session' };
        }
        return spawn(bin, args, opts);
      };
      syncBuiltinESMExports();
    }
    const { registerForegroundGroup } = await import('${import.meta.resolve('../src/foreground-groups.ts')}');
    const child = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
      detached: true, stdio: 'ignore',
    });
    try {
      const dir = process.argv[1];
      const unregister = registerForegroundGroup(dir, child.pid, { platform: 'darwin' });
      assert.equal(fs.readdirSync(dir).length, 1);
      unregister();
      assert.deepEqual(fs.readdirSync(dir), []);
    } finally {
      child.kill();
    }
  `, tmp], { encoding: 'utf8', env: { ...process.env, PATH: '' }, timeout: 10_000 });
  assert.equal(result.status, 0, result.stderr);
});

it(
  'pthread_exit can leave a Z leader with live CPU alongside a sleeping child',
  { skip: process.platform !== 'linux' && '[PLATFORM_ONLY] requires Linux /proc/<pid>/stat' },
  async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-pthread-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const bin = path.join(tmp, 'busy');
  const build = spawnSync('cc', ['-pthread', '-x', 'c', '-', '-o', bin], {
    encoding: 'utf8',
    input: `
      #include <pthread.h>
      #include <unistd.h>
      static void *busy(void *unused) { for (;;) {} }
      int main(void) {
        pthread_t thread;
        alarm(10);
        if (pthread_create(&thread, NULL, busy, NULL)) return 1;
        pthread_exit(NULL);
      }
    `,
  });
  if (build.error?.code === 'ENOENT') {
    t.skip('[CAPABILITY_SKIP] pthread fixture needs a C compiler');
    return;
  }
  assert.equal(build.status, 0, build.stderr);
  const worker = spawn(bin, [], { stdio: 'ignore' });
  const sleeper = spawn('sleep', ['10'], { stdio: 'ignore' });
  const done = Promise.all([once(worker, 'exit'), once(sleeper, 'exit')]);
  try {
    const parent = readProcessIdentity(process.pid)!;
    let initial: number | undefined;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      await delay(25);
      const live = readProcessIdentity(worker.pid!);
      if (live?.state !== 'Z' || live.cpuTicks === undefined) continue;
      initial ??= live.cpuTicks;
      if (live.cpuTicks <= initial) continue;
      assert.equal(readProcessIdentity(sleeper.pid!)?.ppid, parent.pid);
      assert.equal(readLinuxProcessChildren(parent), null, 'discard the incomplete sample, including the sleeper');
      return;
    }
    assert.fail('expected increasing CPU ticks on the Z leader');
  } finally {
    worker.kill();
    sleeper.kill();
    await done;
  }
});

describe('ProcessEnvelope (real detached setsid grandchildren + identity guards + atomic trash)', () => {
  it('explicit stop() sweeps detached setsid() grandchildren in a separate process group to 0 survivors', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-proc-env-stop-'));
    const gcPidFile = path.join(tmpDir, 'grandchild.pid');
    let gcPid = 0;

    try {
      // Root spawns a detached grandchild (setsid on POSIX -> new session & pgid != rootPid)
      // and stays alive until explicitly stopped.
      const envelope = spawnProcessEnvelope({
        bin: process.execPath,
        args: [
          '-e',
          `const { spawn } = require('node:child_process');
           const fs = require('node:fs');
           const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
             detached: true,
             stdio: 'ignore',
           });
           gc.unref();
           fs.writeFileSync(process.argv[1], String(gc.pid));
           setInterval(() => {}, 10000);`,
          gcPidFile,
        ],
        preferNative: false,
        stdio: 'ignore',
        graceMs: 150,
        drainTimeoutMs: 2_500,
      });

      assert.ok(envelope instanceof ProcessEnvelope);
      assert.equal(envelope.backend, 'node-fallback');
      assert.ok(envelope.pid && envelope.pid > 0);

      gcPid = Number.parseInt(await waitForFile(gcPidFile), 10);
      assert.ok(gcPid > 0 && isPidAlive(gcPid), 'detached setsid grandchild must be alive before stop');

      if (process.platform === 'linux') {
        const gcIdent = readProcessIdentity(gcPid);
        assert.ok(gcIdent, 'should read grandchild /proc/<pid>/stat identity');
        assert.notEqual(
          gcIdent.pgid,
          envelope.pid,
          'detached grandchild must have its own pgid (proving naive -pgid kill alone would miss it)',
        );
      }

      const report = await envelope.stop({ graceMs: 150, drainTimeoutMs: 2_500 });
      assert.equal(report.reason, 'explicit-stop');
      assert.deepEqual(report.remainingPids, [], '0 surviving envelope members after explicit stop');
      assert.equal(isPidAlive(envelope.pid), false, 'root process must be dead');
      assert.equal(isPidAlive(gcPid), false, 'detached setsid grandchild must be dead (0 survivors)');
    } finally {
      if (gcPid > 0 && isPidAlive(gcPid)) {
        try {
          process.kill(gcPid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('natural root exit automatically sweeps detached setsid() grandchildren (including SIGTERM-ignoring orphans) to 0 survivors', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-proc-env-natural-'));
    const gcPidFile = path.join(tmpDir, 'grandchild.pid');
    let gcPid = 0;

    try {
      // Root spawns a detached grandchild that IGNORES SIGTERM, writes its PID, and exits 0 naturally!
      const envelope = spawnProcessEnvelope({
        bin: process.execPath,
        args: [
          '-e',
          `const { spawn } = require('node:child_process');
           const fs = require('node:fs');
           const gc = spawn(
             process.execPath,
             ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);"],
             { detached: true, stdio: 'ignore' }
           );
           gc.unref();
           fs.writeFileSync(process.argv[1], String(gc.pid));
           setTimeout(() => process.exit(0), 60);`,
          gcPidFile,
        ],
        preferNative: false,
        stdio: 'ignore',
        graceMs: 120,
        drainTimeoutMs: 2_500,
      });

      gcPid = Number.parseInt(await waitForFile(gcPidFile), 10);
      assert.ok(gcPid > 0 && isPidAlive(gcPid), 'detached grandchild should be alive when root starts');

      const exitInfo = await envelope.waitForExit();
      assert.equal(exitInfo.code, 0, 'root process should exit naturally with code 0');

      const teardown = await envelope.waitForTeardown();
      assert.equal(teardown.reason, 'child-exit');
      assert.deepEqual(teardown.remainingPids, [], 'natural exit must drain detached grandchildren to 0');
      assert.equal(
        isPidAlive(gcPid),
        false,
        'SIGTERM-ignoring detached setsid grandchild must be escalated to SIGKILL and dead',
      );
      assert.equal(envelope.isStopped(), true);
    } finally {
      if (gcPid > 0 && isPidAlive(gcPid)) {
        try {
          process.kill(gcPid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('PID-starttime mismatch refuses to signal recycled PIDs (both signalPidVerified and reapProcessTree)', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
      stdio: 'ignore',
    });
    const pid = child.pid!;
    assert.ok(pid > 0);

    try {
      const liveIdentity = readProcessIdentity(pid);
      assert.ok(liveIdentity, 'should read live (pid, startTime) for real child');
      assert.equal(verifyProcessIdentity(liveIdentity, liveIdentity), true);

      // Simulate PID recycling: same PID, completely different startTime!
      const staleRecycledIdentity = {
        ...liveIdentity,
        startTime: `${liveIdentity.startTime}-stale-recycled`,
      };
      assert.equal(verifyProcessIdentity(staleRecycledIdentity, liveIdentity), false);

      let killCalled = false;
      const verifiedRes = signalPidVerified(staleRecycledIdentity, 'SIGKILL', {
        killFn: () => {
          killCalled = true;
        },
      });
      assert.equal(verifiedRes, 'recycled');
      assert.equal(killCalled, false, 'signalPidVerified MUST NOT invoke kill on startTime mismatch');
      assert.equal(isPidAlive(pid), true, 'live process with different startTime must remain untouched');

      // reapProcessTree with mismatched expectedStartTime must also refuse to signal the process
      const cancelReap = reapProcessTree(pid, {
        detached: false,
        graceMs: 60,
        expectedStartTime: staleRecycledIdentity.startTime,
      });
      await delay(120);
      cancelReap();
      assert.equal(isPidAlive(pid), true, 'reapProcessTree must refuse to signal PID with mismatched startTime');

      // Matching (pid, startTime) succeeds cleanly
      const matchRes = signalPidVerified(liveIdentity, 'SIGKILL');
      assert.equal(matchRes, 'signaled');

      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });
      assert.equal(isPidAlive(pid), false);
    } finally {
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }
  });

  it('parses Linux /proc/stat after last ), macOS ps lstart + XPC LaunchServices exemption, Windows CIM CreationDate, and CRT argv quoting', () => {
    assert.equal(
      resolveWindowsPowerShellPath({ SystemRoot: 'C:\\Windows' }),
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    );
    // 1. Linux /proc/<pid>/stat with spaces AND nested parentheses inside comm
    const weirdStat =
      '4242 (weird (proc) name ) ) S 100 4242 4242 0 -1 4194304 10 0 0 0 1 2 3 4 20 0 1 0 987654321 12345 100';
    const parsedLinux = parseLinuxProcStat(4242, weirdStat);
    assert.deepEqual(parsedLinux, {
      pid: 4242,
      ppid: 100,
      pgid: 4242,
      state: 'S',
      startTime: '987654321',
      cpuTicks: 10,
    });

    // 2. macOS ps table + env exemption for XPC_SERVICE_NAME=application.*
    const macPs = [
      '  501     1   501 Sun Dec 13 05:50:55 2026',
      '  502   501   501 Sun Dec 13 05:50:56 2026',
      '  503   501   503 Sun Dec 13 05:50:57 2026',
    ].join('\n');
    const parsedMac = parseMacosPsOutput(macPs);
    assert.equal(parsedMac.length, 3);
    assert.equal(parsedMac[1]?.pid, 502);
    assert.equal(Object.hasOwn(parsedMac[1], 'lstart'), false);
    assert.equal(parsedMac[1]?.startTime, 'Sun Dec 13 05:50:56 2026');

    const envId = 'env-mac-test-1';
    const macEnvPs = [
      `502 /usr/bin/node worker.js ${LEAF_ENVELOPE_ID_ENV}=${envId} PATH=/usr/bin`,
      `503 /Applications/Docker.app/Contents/MacOS/Docker ${LEAF_ENVELOPE_ID_ENV}=${envId} XPC_SERVICE_NAME=application.com.docker.docker.12345`,
      `504 /usr/bin/sleep 60 ${LEAF_ENVELOPE_ID_ENV}=${envId}0`,
    ].join('\n');
    const { taggedPids, exemptPids } = parseMacosPsEnvOutput(macEnvPs, envId);
    assert.equal(taggedPids.has(502), true);
    assert.equal(taggedPids.has(503), true);
    assert.equal(taggedPids.has(504), false, 'must match exact envelope ID without prefix collision');
    assert.equal(exemptPids.has(503), true, 'macOS LaunchServices desktop app must be marked exempt');
    assert.equal(exemptPids.has(502), false);

    assert.equal(
      isExemptMacosLaunchServicesEnv({ XPC_SERVICE_NAME: 'application.com.google.Chrome.999' }),
      true,
    );
    assert.equal(
      isExemptMacosLaunchServicesEnv({ XPC_SERVICE_NAME: 'com.apple.xpc.launchd.oneshot.0x1.Terminal' }),
      false,
    );

    // signalPidVerified must refuse to kill exempt processes
    let exemptKillCalled = false;
    const exemptRes = signalPidVerified(
      { pid: 503, startTime: 'Sun Dec 13 05:50:57 2026', exempt: true },
      'SIGKILL',
      {
        readIdentity: () => ({ pid: 503, startTime: 'Sun Dec 13 05:50:57 2026' }),
        killFn: () => {
          exemptKillCalled = true;
        },
      },
    );
    assert.equal(exemptRes, 'exempt');
    assert.equal(exemptKillCalled, false);

    // 3. Windows CIM CreationDate parsing
    const winOut = '8800\t1200\t2026-12-13T05:50:55.1234567Z\r\n8801\t8800\t2026-12-13T05:50:56.0000000Z\r\n';
    const parsedWin = parseWindowsCreationDateOutput(winOut);
    assert.equal(parsedWin.length, 2);
    assert.deepEqual(parsedWin[0], {
      pid: 8800,
      ppid: 1200,
      startTime: '2026-12-13T05:50:55.1234567Z',
    });
  });

  it('removeDirViaAtomicTrash atomically renames to sibling .leaf-trash-<uuid>, retries simulated EBUSY/EPERM/ENOTEMPTY, drains out-of-band, and normalizes Windows \\\\?\\ paths', async () => {
    // 1. Windows \\?\ extended-length path normalization
    assert.equal(
      toWindowsExtendedPath('C:\\Users\\Dev\\worktree\\deep', 'win32'),
      '\\\\?\\C:\\Users\\Dev\\worktree\\deep',
    );
    assert.equal(
      toWindowsExtendedPath('\\\\server\\share\\dir\\sub', 'win32'),
      '\\\\?\\UNC\\server\\share\\dir\\sub',
    );
    assert.equal(
      toWindowsExtendedPath('\\\\?\\C:\\Already\\Prefixed', 'win32'),
      '\\\\?\\C:\\Already\\Prefixed',
    );
    assert.equal(toWindowsExtendedPath('/tmp/posix/path', 'linux'), '/tmp/posix/path');

    // 2. Root-deletion safety guards
    await assert.rejects(() => removeDirViaAtomicTrash('/', { platform: 'linux' }), /Refusing to remove/);
    await assert.rejects(() => removeDirViaAtomicTrash('C:\\', { platform: 'win32' }), /Refusing to remove/);

    // 3. ENOENT missing path returns cleanly
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-proc-env-trash-'));
    try {
      const missingRes = await removeDirViaAtomicTrash(path.join(tmpBase, 'does-not-exist'));
      assert.equal(missingRes.existed, false);
      assert.equal(missingRes.renamed, false);
      assert.equal(missingRes.trashedPath, null);
      const missingStats = await missingRes.drainPromise;
      assert.equal(missingStats.completed, true);

      // 4. Real nested tree with simulated transient EBUSY on rename + EBUSY/EPERM/ENOTEMPTY during drain
      const targetDir = path.join(tmpBase, 'worktree-to-remove');
      const nestedDir = path.join(targetDir, 'sub', 'deep');
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'locked-once.txt'), 'alpha');
      fs.writeFileSync(path.join(nestedDir, 'locked-twice.txt'), 'beta');
      fs.writeFileSync(path.join(nestedDir, 'normal.txt'), 'gamma');

      let renameAttempts = 0;
      const unlinkAttempts = new Map<string, number>();
      let rmdirEnotemptyInjected = false;

      const simulatedOps: Partial<AtomicTrashFsOps> = {
        rename: async (src, dst) => {
          renameAttempts += 1;
          if (renameAttempts <= 2) {
            throw makeErrno('EBUSY', 'Simulated Windows AV scanner lock on rename');
          }
          await fsp.rename(src, dst);
        },
        unlink: async (filePath) => {
          const base = path.basename(filePath);
          const count = (unlinkAttempts.get(base) ?? 0) + 1;
          unlinkAttempts.set(base, count);
          if (base === 'locked-once.txt' && count === 1) {
            throw makeErrno('EBUSY', 'Simulated EBUSY on locked-once.txt');
          }
          if (base === 'locked-twice.txt' && count <= 2) {
            throw makeErrno('EPERM', 'Simulated EPERM on locked-twice.txt');
          }
          await fsp.unlink(filePath);
        },
        rmdir: async (dirPath) => {
          if (path.basename(dirPath) === 'deep' && !rmdirEnotemptyInjected) {
            rmdirEnotemptyInjected = true;
            throw makeErrno('ENOTEMPTY', 'Simulated transient ENOTEMPTY on rmdir');
          }
          await fsp.rmdir(dirPath);
        },
      };

      const res = await removeDirViaAtomicTrash(targetDir, {
        fsOps: simulatedOps,
        baseDelayMs: 10,
        maxDelayMs: 50,
        maxRenameAttempts: 5,
        maxDrainPasses: 6,
        yieldEveryEntries: 2,
        backgroundDrain: true,
      });

      assert.equal(renameAttempts, 3, 'should retry rename through 2 simulated EBUSY failures');
      assert.equal(res.existed, true);
      assert.equal(res.renamed, true);
      assert.ok(res.trashedPath, 'should return sibling .leaf-trash-<uuid> path');
      assert.equal(path.dirname(res.trashedPath), tmpBase);
      assert.match(path.basename(res.trashedPath), /^\.leaf-trash-[0-9a-f-]{36}$/);

      // Immediately after atomic rename returns, original path is already free for reuse!
      assert.equal(fs.existsSync(targetDir), false, 'targetDir must be immediately gone after atomic rename');
      fs.mkdirSync(targetDir);
      fs.writeFileSync(path.join(targetDir, 'fresh.txt'), 'recreated-while-draining');

      // Wait for out-of-band async drain to complete all whole-pass retries
      const stats = await res.drainPromise;
      assert.equal(stats.completed, true, 'whole-pass retry drain must complete cleanly');
      assert.ok(stats.passes >= 3, `expected >= 3 drain passes, got ${stats.passes}`);
      assert.ok(stats.retriedErrors >= 3, `expected >= 3 retried transient errors, got ${stats.retriedErrors}`);
      assert.equal(fs.existsSync(res.trashedPath), false, 'sibling trash dir must be completely removed');
      assert.equal(
        fs.readFileSync(path.join(targetDir, 'fresh.txt'), 'utf8'),
        'recreated-while-draining',
        'newly recreated targetDir must be completely untouched by out-of-band trash drain',
      );
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('normalizes Windows realpath prefixes, case, and short-name expansion for removal-directory checks', async () => {
    const openDirectory = (removeDirViaAtomicTrash as unknown as {
      openDirectory: (target: string, parent: undefined, platform: NodeJS.Platform, ops: Pick<AtomicTrashFsOps, 'lstat'>) => Promise<{ check(): Promise<void>; close(): Promise<void> }>
    }).openDirectory;
    const originalRealpath = fsp.realpath;
    let replaced = false;
    const ops: Pick<AtomicTrashFsOps, 'lstat'> = {
      lstat: async () => ({
        ino: 1,
        isDirectory: () => true,
        isSymbolicLink: () => replaced,
      }),
    };
    fsp.realpath = (async () => Buffer.from('\\\\?\\C:\\Users\\李明\\worktree', 'utf8')) as typeof fsp.realpath;
    try {
      const directory = await openDirectory('C:\\Users\\LI~1\\worktree', undefined, 'win32', ops);
      await directory.check();
      replaced = true;
      await assert.rejects(() => directory.check(), /Removal directory changed/);
    } finally {
      fsp.realpath = originalRealpath;
    }
  });

  it('reapExitedProcessGroup kills grandchildren forked during SIGTERM teardown (both same-pgid after child exit and detached ppid descendants)', async (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX process-group SIGTERM/SIGKILL reaping test requires POSIX');
      return;
    }
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-reap-pgid-'));
    const runSubcase = async (name: string, detachedGc: boolean, childExitsOnTerm: boolean) => {
      const childReady = path.join(tmpDir, `child-${name}-ready.json`);
      const gcReady = path.join(tmpDir, `gc-${name}-ready.json`);
      const gcCode = 'const fs = require("node:fs"); process.on("SIGTERM", () => {}); const t = process.argv[1] + ".tmp"; fs.writeFileSync(t, JSON.stringify({ pid: process.pid })); fs.renameSync(t, process.argv[1]); setInterval(() => {}, 10000);';
      const childCode = [
        'const { spawn } = require("node:child_process"); const fs = require("node:fs");',
        'let spawned = false;',
        `process.on("SIGTERM", () => { if (spawned) return; spawned = true; const gc = spawn(process.execPath, ["-e", ${JSON.stringify(gcCode)}, process.argv[2]], { detached: ${detachedGc}, stdio: "ignore" }); gc.unref(); ${childExitsOnTerm ? 'setTimeout(() => process.exit(0), 20);' : ''} });`,
        'const t = process.argv[1] + ".tmp"; fs.writeFileSync(t, JSON.stringify({ pid: process.pid })); fs.renameSync(t, process.argv[1]); setInterval(() => {}, 10000);',
      ].join('\n');
      const leaderCode = `const { spawn } = require("node:child_process"); const c = spawn(process.execPath, ["-e", ${JSON.stringify(childCode)}, process.argv[1], process.argv[2]], { stdio: "ignore" }); c.unref(); process.exit(0);`;
      const leader = spawn(process.execPath, ['-e', leaderCode, childReady, gcReady], { detached: true, stdio: 'ignore' });
      const pgid = leader.pid!;
      await new Promise<void>((resolve) => leader.once('exit', () => resolve()));
      const childInfo = await waitForFileJson<{ pid: number }>(childReady);
      let gcPid = 0;
      try {
        assert.equal(isPidAlive(childInfo.pid), true);
        reapExitedProcessGroup(pgid, { graceMs: 600 });
        gcPid = (await waitForFileJson<{ pid: number }>(gcReady)).pid;
        await waitForAllDead([childInfo.pid, gcPid], 4_000);
      } finally {
        for (const p of [pgid, childInfo.pid, gcPid]) {
          if (p > 1) {
            try { process.kill(-p, 'SIGKILL'); } catch {}
            try { process.kill(p, 'SIGKILL'); } catch {}
          }
        }
      }
    };
    try {
      await runSubcase('same-pgid', false, true);
      await runSubcase('detached-gc', true, false);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('blocks PID-reuse on rootPid and omitted-rootPid recycled rootPgid while sweeping verified tagged orphans', async () => {
    const table = new Map<number, ProcessIdentity>([
      [500, { pid: 500, ppid: 1, pgid: 500, state: 'S', startTime: 'T2-recycled' }],
      [501, { pid: 501, ppid: 500, pgid: 500, state: 'S', startTime: 'T2-recycled-child' }],
      [600, { pid: 600, ppid: 1, pgid: 600, state: 'S', startTime: 'T1-orphan' }],
      [601, { pid: 601, ppid: 600, pgid: 600, state: 'S', startTime: 'T1-orphan-child' }],
    ]);
    const selected = selectEnvelopeMembersFromTable({
      all: table,
      rootPid: 500,
      rootPgid: 500,
      rootIdentity: { pid: 500, startTime: 'T1-original' },
      taggedPids: new Set([600]),
      selfPid: 10,
    });
    assert.deepEqual(selected.targets.map((t) => t.pid).sort((a, b) => a - b), [600, 601]);
    assert.deepEqual(selected.skippedRecycledPids, [500]);

    const resOmittedRootPid = selectEnvelopeMembersFromTable({
      all: new Map<number, ProcessIdentity>([
        [500, { pid: 500, ppid: 1, pgid: 500, state: 'S', startTime: 'new-start-time' }],
        [501, { pid: 501, ppid: 500, pgid: 500, state: 'S', startTime: 'new-child-time' }],
        [502, { pid: 502, ppid: 1, pgid: 777, state: 'S', startTime: 'tagged-survivor-time' }],
      ]),
      rootPgid: 500,
      rootIdentity: { pid: 500, startTime: 'old-start-time' },
      taggedPids: new Set([502]),
      selfPid: 10,
    });
    assert.deepEqual(resOmittedRootPid.skippedRecycledPids, [500]);
    assert.deepEqual(resOmittedRootPid.targets.map((t) => t.pid), [502]);

    const resDistinctPgid = selectEnvelopeMembersFromTable({
      all: new Map<number, ProcessIdentity>([
        [500, { pid: 500, ppid: 1, pgid: 500, state: 'S', startTime: 'new-start-time' }],
        [601, { pid: 601, ppid: 1, pgid: 600, state: 'S', startTime: 'pgid-member-time' }],
      ]),
      rootPgid: 600,
      rootIdentity: { pid: 500, startTime: 'old-start-time' },
      selfPid: 10,
    });
    assert.deepEqual(resDistinctPgid.skippedRecycledPids, [500]);
    assert.deepEqual(resDistinctPgid.targets.map((t) => t.pid), [601]);

    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { detached: true, stdio: 'ignore' });
    const pid = child.pid!;
    try {
      const live = readProcessIdentity(pid);
      assert.ok(live);
      const staleIdentity: ProcessIdentity = { pid, startTime: `${live.startTime}-old` };

      const report = await sweepProcessEnvelopeFallback({
        envelopeId: 'env-recycled-test-none',
        rootPid: pid,
        rootPgid: pid,
        rootIdentity: staleIdentity,
        graceMs: 50,
        drainTimeoutMs: 200,
      });
      assert.ok(report.skippedRecycledPids.includes(pid));
      assert.equal(report.killedPids.includes(pid), false);
      assert.equal(isPidAlive(pid), true);

      const cancel = reapProcessTree(pid, {
        detached: true,
        graceMs: 50,
        drainTimeoutMs: 200,
        envelopeId: 'env-recycled-test-none',
        expectedStartTime: staleIdentity.startTime,
      });
      await delay(150);
      cancel();
      assert.equal(isPidAlive(pid), true);
    } finally {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    }
  });

  it('strips inherited XPC_SERVICE_NAME, propagates transitive GUI helper exemptions, blocks CLI argv spoofing, handles whitespace env continuations, and excludes macOS Z* zombies', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-env-xpc-'));
    const outFile = path.join(tmpDir, 'xpc.txt');
    try {
      const env = spawnProcessEnvelope({
        bin: process.execPath,
        args: [
          '-e',
          `require('node:fs').writeFileSync(process.argv[1], JSON.stringify({ xpc: process.env.XPC_SERVICE_NAME ?? null, envId: process.env.${LEAF_ENVELOPE_ID_ENV} ?? null }));`,
          outFile,
        ],
        env: { ...process.env, XPC_SERVICE_NAME: 'application.com.leaf.desktop.12345' },
        preferNative: false,
        stdio: 'ignore',
      });
      await env.waitForExit();
      await env.waitForTeardown();
      const recorded = JSON.parse(fs.readFileSync(outFile, 'utf8')) as { xpc: string | null; envId: string | null };
      assert.equal(recorded.xpc, null);
      assert.equal(recorded.envId, env.id);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    const macPs = [
      '  500     1   500 Ss   Sun Dec 13 05:50:55 2026',
      '  501   500   500 S    Sun Dec 13 05:50:56 2026',
      '  502   501   500 S    Sun Dec 13 05:50:57 2026',
      '  503   500   500 Z+   Sun Dec 13 05:50:58 2026',
      '  504   500   500 S    Sun Dec 13 05:50:59 2026',
    ].join('\n');
    const parsed = parseMacosPsOutput(macPs);
    assert.equal(parsed.length, 5);
    assert.equal(parsed[3]?.state, 'Z+');
    assert.equal(isZombieState(parsed[3]?.state), true);
    assert.equal(verifyProcessIdentity(parsed[3]!, parsed[3]!), false);
    assert.equal(signalPidVerified(parsed[3]!, 'SIGKILL', { readIdentity: () => parsed[3]! }), 'exited');

    const selected = selectEnvelopeMembersFromTable({
      all: new Map(parsed.map((p) => [p.pid, p])),
      rootPid: 500,
      rootPgid: 500,
      exemptPids: new Set([501]),
      selfPid: 10,
    });
    assert.deepEqual(selected.targets.map((t) => t.pid).sort((a, b) => a - b), [500, 504]);
    assert.deepEqual(selected.exemptPids.sort((a, b) => a - b), [501, 502]);

    const argvOut = [
      '700 /usr/bin/node worker.js XPC_SERVICE_NAME=application.com.spoof.evil',
      '701 /Applications/Chrome.app/Contents/MacOS/Chrome --new-window',
    ].join('\n');
    const envOut = [
      `700 /usr/bin/node worker.js XPC_SERVICE_NAME=application.com.spoof.evil ${LEAF_ENVELOPE_ID_ENV}=env-1 PATH=/usr/bin`,
      `701 /Applications/Chrome.app/Contents/MacOS/Chrome --new-window ${LEAF_ENVELOPE_ID_ENV}=env-1 XPC_SERVICE_NAME=application.com.google.Chrome.99`,
    ].join('\n');
    const parsedEnv = parseMacosPsEnvOutput(envOut, 'env-1', parseMacosPsArgvOutput(argvOut));
    assert.equal(parsedEnv.taggedPids.has(700), true);
    assert.equal(parsedEnv.exemptPids.has(700), false);
    assert.equal(parsedEnv.exemptPids.has(701), true);

    const macPsWhitespace = [
      `503 /Applications/Safari.app/Contents/MacOS/Safari --flag XPC_SERVICE_NAME=application.com.apple.Safari.123 ${LEAF_ENVELOPE_ID_ENV}=env-mac-1 PATH=/usr/bin TERM_PROGRAM=Apple Terminal`,
      `504 /Applications/Mail.app/Contents/MacOS/Mail XPC_SERVICE_NAME=application.com.apple.mail.456 TERM_PROGRAM=Apple Terminal ${LEAF_ENVELOPE_ID_ENV}=env-mac-1 DISPLAY_NAME=My Mail App`,
      `505 /usr/bin/node worker.js XPC_SERVICE_NAME=application.com.spoof.evil --port 8080 ${LEAF_ENVELOPE_ID_ENV}=env-mac-1 PATH=/usr/bin`,
      `506 /usr/bin/node worker.js XPC_SERVICE_NAME=application.com.spoof.evil arg2 PATH=/usr/bin`,
    ].join('\n');
    const parsedWs = parseMacosPsEnvOutput(macPsWhitespace, 'env-mac-1');
    assert.equal(parsedWs.exemptPids.has(503), true);
    assert.equal(parsedWs.taggedPids.has(503), true);
    assert.equal(parsedWs.exemptPids.has(504), true);
    assert.equal(parsedWs.taggedPids.has(504), true);
    assert.equal(parsedWs.exemptPids.has(505), false);
    assert.equal(parsedWs.taggedPids.has(505), true);
    assert.equal(parsedWs.exemptPids.has(506), false);
  });

  it('appends --owner-fd after caller stdio, unregisters activeEnvelopes on sweepOnNaturalExit=false, and re-raises host SIGTERM', async () => {
    assert.equal(normalizeNativeStdio(undefined).ownerFd, 3);
    const nFour = normalizeNativeStdio(['pipe', 'pipe', 'pipe', 'ipc']);
    assert.equal(nFour.ownerFd, 4);
    assert.ok(Array.isArray(nFour.stdio));
    assert.equal(nFour.stdio[3], 'ipc');
    assert.equal(nFour.stdio[4], 'pipe');

    const beforeCount = getActiveEnvelopeCount();
    const shortEnv = spawnProcessEnvelope({
      bin: process.execPath,
      args: ['-e', 'process.exit(0)'],
      preferNative: false,
      stdio: 'ignore',
      sweepOnNaturalExit: false,
    });
    assert.equal(getActiveEnvelopeCount(), beforeCount + 1);
    await shortEnv.waitForExit();
    assert.equal(getActiveEnvelopeCount(), beforeCount);

    if (process.platform !== 'win32') {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-env-sigterm-'));
      const childPidFile = path.join(tmpDir, 'inner.pid');
      const modulePath = path.resolve(import.meta.dirname, '../src/index.ts');
      const host = spawn(
        process.execPath,
        [
          '-e',
          `import(${JSON.stringify(`file://${modulePath}`)}).then(({ spawnProcessEnvelope }) => {
             const fs = require('node:fs');
             const env = spawnProcessEnvelope({
               bin: process.execPath,
               args: ['-e', 'setInterval(() => {}, 10000)'],
               preferNative: false,
               stdio: 'ignore',
             });
             fs.writeFileSync(process.argv[1], String(env.pid));
             setInterval(() => {}, 10000);
           });`,
          childPidFile,
        ],
        { stdio: 'ignore' },
      );

      let innerPid = 0;
      try {
        const deadline = Date.now() + 4_000;
        while (Date.now() < deadline && !fs.existsSync(childPidFile)) await delay(25);
        innerPid = Number.parseInt(fs.readFileSync(childPidFile, 'utf8').trim(), 10);
        assert.ok(innerPid > 0 && isPidAlive(innerPid));

        const hostExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
          host.once('exit', (code, signal) => resolve({ code, signal }));
        });
        process.kill(host.pid!, 'SIGTERM');
        const res = await Promise.race([hostExit, delay(2_000).then(() => null)]);
        assert.ok(res !== null, 'host process MUST NOT hang/swallow SIGTERM');
        assert.equal(res.signal, 'SIGTERM');
        await delay(100);
        assert.equal(isPidAlive(innerPid), false);
      } finally {
        try { if (host.pid && isPidAlive(host.pid)) process.kill(host.pid, 'SIGKILL'); } catch {}
        try { if (innerPid > 0 && isPidAlive(innerPid)) process.kill(innerPid, 'SIGKILL'); } catch {}
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  it('hardens removeDirViaAtomicTrash (DT_UNKNOWN, junction rmdir, 0444/0555 chmod, background fatal catch, sync !renamed, bare UNC guard) and realpath \\\\?\\', async () => {
    assert.equal(normalizeReadlinkTarget('\\\\?\\C:\\Users\\dev\\worktree\\sub'), 'C:\\Users\\dev\\worktree\\sub');
    assert.equal(normalizeReadlinkTarget('\\\\?\\UNC\\server\\share\\sub'), '\\\\server\\share\\sub');
    const overMaxPath = `\\\\?\\C:\\${'a'.repeat(270)}`;
    assert.equal(normalizeReadlinkTarget(overMaxPath), overMaxPath);

    for (const badRoot of ['\\\\', '\\\\server', '\\\\server\\', '\\\\server\\share', '\\\\?\\UNC\\server', 'C:']) {
      await assert.rejects(() => removeDirViaAtomicTrash(badRoot, { platform: 'win32' }), /Refusing to remove/);
    }

    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-trash-hardened-'));
    try {
      const target1 = path.join(tmpBase, 't1');
      const subDir = path.join(target1, 'sub');
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(subDir, 'ro-obj'), 'git-object', { mode: 0o444 });
      let chmodCalledForRo = false;
      let roWritable = false;
      const res1 = await removeDirViaAtomicTrash(target1, {
        backgroundDrain: false,
        baseDelayMs: 5,
        fsOps: {
          lstat: async (p) => {
            if (path.basename(p) === 'ro-obj') {
              return { isDirectory: () => false, isSymbolicLink: () => false, mode: roWritable ? 0o666 : 0o444 };
            }
            return fsp.lstat(p);
          },
          readdir: async (dir) =>
            (await fsp.readdir(dir, { withFileTypes: true })).map((e) => ({
              name: e.name,
              isDirectory: () => false,
              isSymbolicLink: () => false,
            })),
          chmod: async (p, mode) => {
            if (path.basename(p) === 'ro-obj' && mode === 0o666) {
              chmodCalledForRo = true;
              roWritable = true;
            }
            await fsp.chmod(p, mode);
          },
          unlink: async (p) => {
            if (path.basename(p) === 'ro-obj' && !roWritable) throw makeErrno('EPERM', 'Windows read-only .git/objects file');
            await fsp.unlink(p);
          },
        },
      });
      assert.equal((await res1.drainPromise).completed, true);
      assert.equal(chmodCalledForRo, true);
      assert.equal(fs.existsSync(target1), false);
      assert.equal(res1.trashedPath && fs.existsSync(res1.trashedPath), false);

      let rmdirCalledForJunction = false;
      let winJunctionRemoved = false;
      const winOps: AtomicTrashFsOps = {
        rename: async () => undefined,
        lstat: async (p) => {
          if (p.endsWith('\\junction-placeholder')) {
            if (winJunctionRemoved) throw makeErrno('ENOENT', 'removed');
            return { isDirectory: () => false, isSymbolicLink: () => true, mode: 0o777 };
          }
          return { isDirectory: () => true, isSymbolicLink: () => false, mode: 0o777 };
        },
        readdir: async () =>
          winJunctionRemoved ? [] : [{ name: 'junction-placeholder', isDirectory: () => false, isSymbolicLink: () => true }],
        unlink: async (p) => {
          if (p.endsWith('\\junction-placeholder')) throw makeErrno('EPERM', 'Windows NTFS junction cannot be unlinked');
        },
        rmdir: async (p) => {
          if (p.endsWith('\\junction-placeholder')) {
            rmdirCalledForJunction = true;
            winJunctionRemoved = true;
          }
        },
        chmod: async () => undefined,
      };
      const winRes = await removeDirViaAtomicTrash('C:\\Users\\dev\\worktree-junction', {
        platform: 'win32',
        fsOps: winOps,
        backgroundDrain: false,
        baseDelayMs: 5,
      });
      assert.equal((await winRes.drainPromise).completed, true);
      assert.equal(rmdirCalledForJunction, true);

      const target2 = path.join(tmpBase, 't2');
      fs.mkdirSync(target2);
      fs.writeFileSync(path.join(target2, 'bad.txt'), 'x');
      let capturedDrainErr: unknown = null;
      const res2 = await removeDirViaAtomicTrash(target2, {
        backgroundDrain: true,
        onDrainError: (err) => { capturedDrainErr = err; },
        fsOps: { unlink: async () => { throw makeErrno('EIO', 'Fatal I/O error'); } },
      });
      assert.equal((await res2.drainPromise).completed, false);
      assert.ok(capturedDrainErr && (capturedDrainErr as NodeJS.ErrnoException).code === 'EIO');

      const target3 = path.join(tmpBase, 't3');
      fs.mkdirSync(target3);
      fs.writeFileSync(path.join(target3, 'in-place.txt'), 'y');
      const res3 = await removeDirViaAtomicTrash(target3, {
        backgroundDrain: true,
        fsOps: { rename: async () => { throw makeErrno('EXDEV', 'Simulated cross-device rename'); } },
      });
      assert.equal(res3.renamed, false);
      assert.equal(fs.existsSync(target3), false);
      assert.equal((await res3.drainPromise).completed, true);

      if (process.platform !== 'win32') {
        const targetRo = path.join(tmpBase, 'ro-tree');
        const roDir = path.join(targetRo, 'locked-555');
        const outsideFile = path.join(tmpBase, 'outside-keep.txt');
        fs.writeFileSync(outsideFile, 'must-not-touch');
        fs.mkdirSync(roDir, { recursive: true });
        fs.writeFileSync(path.join(roDir, 'child.txt'), 'hello');
        fs.symlinkSync(outsideFile, path.join(roDir, 'link-out'));
        fs.chmodSync(roDir, 0o555);
        const rmdirCalls: string[] = [];
        const chmodCalls: Array<{ target: string; mode: number }> = [];
        const resRo = await removeDirViaAtomicTrash(targetRo, {
          backgroundDrain: false,
          baseDelayMs: 5,
          fsOps: {
            rmdir: async (p) => { rmdirCalls.push(path.basename(p)); await fsp.rmdir(p); },
            chmod: async (p, mode) => { chmodCalls.push({ target: path.basename(p), mode }); await fsp.chmod(p, mode); },
          },
        });
        assert.equal((await resRo.drainPromise).completed, true);
        assert.equal(fs.existsSync(targetRo), false);
        assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'must-not-touch');
        assert.equal(rmdirCalls.includes('link-out'), false);
        assert.equal(chmodCalls.some((c) => c.target === 'link-out'), false);
      }

      const targetMock = path.join(tmpBase, 'reactive-555');
      fs.mkdirSync(targetMock, { recursive: true });
      fs.writeFileSync(path.join(targetMock, 'file.txt'), 'abc');
      fs.writeFileSync(path.join(targetMock, 'sym-mock'), 'sym');
      let parentWritable = false;
      let rmdirCalledOnSym = false;
      let chmodCalledOnSym = false;
      const resMock = await removeDirViaAtomicTrash(targetMock, {
        platform: 'linux',
        backgroundDrain: false,
        maxDrainPasses: 2,
        baseDelayMs: 5,
        fsOps: {
          lstat: async (p) => {
            if (path.basename(p) === 'sym-mock') return { isDirectory: () => false, isSymbolicLink: () => true };
            const real = await fsp.lstat(p);
            return { isDirectory: () => real.isDirectory(), isSymbolicLink: () => false };
          },
          chmod: async (p, mode) => {
            if (path.basename(p) === 'sym-mock') chmodCalledOnSym = true;
            if (mode === 0o700) parentWritable = true;
            await fsp.chmod(p, mode);
          },
          unlink: async (p) => {
            if (!parentWritable) throw makeErrno('EACCES', 'Parent directory is 0o555');
            await fsp.unlink(p);
          },
          rmdir: async (p) => {
            if (path.basename(p) === 'sym-mock') {
              rmdirCalledOnSym = true;
              throw makeErrno('ENOTDIR', 'Not a directory');
            }
            await fsp.rmdir(p);
          },
        },
      });
      assert.equal((await resMock.drainPromise).completed, true);
      assert.equal(parentWritable, true);
      assert.equal(rmdirCalledOnSym, false);
      assert.equal(chmodCalledOnSym, false);
      assert.equal(fs.existsSync(targetMock), false);
    } finally {
      try {
        const ro = path.join(tmpBase, 'ro-tree', 'locked-555');
        if (fs.existsSync(ro)) fs.chmodSync(ro, 0o700);
      } catch {
        // ignore
      }
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('clears/unrefs native stop() grace timer on fast exit and guards activeEnvelope unregister when teardown is in flight', async (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX native leaf-proc shell shim test requires POSIX');
      return;
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-env-native-stop-'));
    try {
      const fakeNativeBin = path.join(tmpDir, 'fake-leaf-proc.sh');
      fs.writeFileSync(
        fakeNativeBin,
        `#!/bin/sh
trap 'exit 0' TERM INT
owner_fd=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--owner-fd" ]; then
    owner_fd="$2"
    shift 2
    continue
  fi
  if [ "$1" = "--" ]; then
    shift
    break
  fi
  shift
done
if [ -n "$owner_fd" ]; then
  eval "read _line <&$owner_fd"
fi
exit 0
`,
        { mode: 0o755 },
      );

      const modulePath = path.resolve(import.meta.dirname, '../src/index.ts');
      const host = spawn(
        process.execPath,
        [
          '-e',
          `import(${JSON.stringify(`file://${modulePath}`)}).then(async ({ spawnProcessEnvelope, getActiveEnvelopeCount }) => {
             const env = spawnProcessEnvelope({
               bin: process.execPath,
               args: ['-e', 'setTimeout(() => {}, 60000)'],
               nativeBinaryPath: process.argv[1],
               preferNative: true,
               graceMs: 60000,
               drainTimeoutMs: 60000,
               stdio: 'ignore',
             });
             if (env.backend !== 'leaf-proc-native') process.exit(11);
             await new Promise((r) => setTimeout(r, 80));
             const report = await env.stop({ graceMs: 60000, drainTimeoutMs: 60000 });
             if (report.backend !== 'leaf-proc-native' || getActiveEnvelopeCount() !== 0) process.exit(12);
           });`,
          fakeNativeBin,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );

      const startedAt = Date.now();
      const exitResult = await Promise.race([
        new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
          host.once('exit', (code, signal) => resolve({ code, signal }));
        }),
        delay(4_000).then(() => null),
      ]);
      const elapsedMs = Date.now() - startedAt;
      if (exitResult === null) host.kill('SIGKILL');
      assert.ok(exitResult !== null, 'Node host hung for >4s after fast native stop()');
      assert.equal(exitResult.code, 0);
      assert.ok(elapsedMs < 3_500, `expected fast natural exit without waiting for 120s grace timer, took ${elapsedMs}ms`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('decodes multi-byte UTF-8 Chinese/emoji split byte-by-byte with zero U+FFFD corruption and drops oversized lines', () => {
    const lines: string[] = [];
    const dropped: number[] = [];
    const decoder = createUtf8LineDecoder((l) => lines.push(l), {
      maxLineBytes: 1024,
      onOversizedLine: (n) => dropped.push(n),
    });

    const sample = '{"text":"中文多字节流式不乱码🚀✅"}\n';
    const raw = Buffer.from(sample, 'utf8');
    // Feed literally 1 byte at a time across every UTF-8 sequence boundary
    for (let i = 0; i < raw.length; i += 1) {
      decoder.push(raw.subarray(i, i + 1));
    }

    // Feed an oversized >1024B line followed by a valid recovery line
    decoder.push(Buffer.from(`${'x'.repeat(2048)}\n{"ok":true}\r\n`, 'utf8'));
    decoder.flush();

    assert.equal(lines.length, 2);
    assert.equal(lines[0], '{"text":"中文多字节流式不乱码🚀✅"}');
    assert.equal(lines[0]!.includes('\uFFFD'), false);
    assert.equal(lines[1], '{"ok":true}');
    assert.equal(dropped.length, 1);
    assert.ok(dropped[0]! >= 2048);
  });

  it('reaps detached process tree and surviving grandchildren cleanly without orphans', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-plat-reap-'));
    const childPidFile = path.join(tmpDir, 'grandchild.pid');
    try {
      const child = spawn(
        process.execPath,
        [
          '-e',
          `const { spawn } = require('node:child_process');
           const fs = require('node:fs');
           const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
           fs.writeFileSync(process.argv[1], String(gc.pid));
           setInterval(() => {}, 10000);`,
          childPidFile,
        ],
        { detached: true, stdio: 'ignore' },
      );
      const pgid = child.pid!;
      const deadline = Date.now() + 5_000;
      while (!fs.existsSync(childPidFile) && Date.now() < deadline) {
        await delay(20);
      }
      const gcPid = Number.parseInt(fs.readFileSync(childPidFile, 'utf8').trim(), 10);
      assert.ok(gcPid > 0 && isPidAlive(gcPid), 'grandchild should be alive before reap');

      const cancel = reapProcessTree(pgid, { graceMs: 200, detached: true });
      await new Promise<void>((resolve) => {
        child.once('exit', () => {
          reapExitedProcessGroup(pgid, { graceMs: 200 });
          resolve();
        });
      });
      cancel();

      const waitGone = Date.now() + 3_000;
      while (isPidAlive(gcPid) && Date.now() < waitGone) {
        await delay(30);
      }
      assert.equal(isPidAlive(gcPid), false, 'grandchild must be reaped (0 orphans)');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolveLeafProcBinary() resolves staged <runtimeRoot>/bin/leaf-proc(.exe) on Linux/macOS/Windows and rejects non-executable POSIX files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-proc-bin-resolve-'));
    try {
      const stagedRoot = path.join(tmpDir, 'staged-runtime');
      const binDir = path.join(stagedRoot, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(path.join(stagedRoot, 'packages'), { recursive: true });
      fs.writeFileSync(path.join(stagedRoot, 'package.json'), '{"name":"leaf-agent-desktop-runtime"}\n');

      // Missing binaries -> returns null across all platforms
      assert.equal(resolveLeafProcBinary(undefined, { LEAF_RUNTIME_ROOT: stagedRoot }, 'linux'), null);
      assert.equal(resolveLeafProcBinary(undefined, { LEAF_RUNTIME_ROOT: stagedRoot }, 'darwin'), null);
      assert.equal(resolveLeafProcBinary(undefined, { LEAF_RUNTIME_ROOT: stagedRoot }, 'win32'), null);

      const posixBin = path.join(binDir, 'leaf-proc');
      const winBin = path.join(binDir, 'leaf-proc.exe');
      fs.writeFileSync(posixBin, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
      fs.writeFileSync(winBin, 'MZ-fake-leaf-proc-exe');

      // Non-executable POSIX file is rejected on POSIX hosts; Windows .exe resolves cleanly
      if (process.platform !== 'win32') {
        assert.equal(resolveLeafProcBinary(undefined, { LEAF_RUNTIME_ROOT: stagedRoot }, 'linux'), null);
        assert.equal(resolveLeafProcBinary(undefined, { LEAF_RUNTIME_ROOT: stagedRoot }, 'darwin'), null);
        fs.chmodSync(posixBin, 0o755);
      }

      assert.equal(resolveLeafProcBinary(undefined, { LEAF_RUNTIME_ROOT: stagedRoot }, 'linux'), posixBin);
      assert.equal(resolveLeafProcBinary(undefined, { LEAF_RUNTIME_ROOT: stagedRoot }, 'darwin'), posixBin);
      assert.equal(resolveLeafProcBinary(undefined, { LEAF_RUNTIME_ROOT: stagedRoot }, 'win32'), winBin);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('removeDirViaAtomicTrash batched drain preserves external symlink targets, relaxes owned 0o555/0o000 dirs without per-file POSIX lstat, and bounds/flushes lazy background drains', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-atomic-native-trash-'));
    try {
      const outside = path.join(tmpDir, 'outside-precious');
      fs.mkdirSync(path.join(outside, 'deep'), { recursive: true });
      fs.writeFileSync(path.join(outside, 'keep.txt'), 'must-survive-100%\n');
      fs.writeFileSync(path.join(outside, 'deep', 'nested.txt'), 'deep-survives\n');

      // 1. Real batched drain (no fsOps) with thousands of files + symlinks to external directory/file + 0o555/0o000 owned dirs
      const target1 = path.join(tmpDir, 'wt-native-1');
      const nm = path.join(target1, 'node_modules');
      fs.mkdirSync(nm, { recursive: true });
      for (let p = 0; p < 40; p += 1) {
        const pkgDir = path.join(nm, `pkg-${p}`, 'dist');
        fs.mkdirSync(pkgDir, { recursive: true });
        for (let f = 0; f < 30; f += 1) {
          fs.writeFileSync(path.join(pkgDir, `m-${f}.js`), 'export const v = 1;\n');
        }
      }
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      fs.symlinkSync(outside, path.join(target1, 'ext-dir-link'), linkType);
      fs.symlinkSync(outside, path.join(nm, 'pkg-0', 'nested-dir-link'), linkType);
      fs.symlinkSync(path.join(outside, 'keep.txt'), path.join(nm, 'pkg-1', 'ext-file-link'));

      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        const dir555 = path.join(target1, 'ro-555');
        const dir000 = path.join(target1, 'sealed-000');
        fs.mkdirSync(dir555, { recursive: true });
        fs.mkdirSync(dir000, { recursive: true });
        fs.writeFileSync(path.join(dir555, 'ro.js'), 'ro\n', { mode: 0o444 });
        fs.symlinkSync(outside, path.join(dir555, 'ro-ext-link'), 'dir');
        fs.writeFileSync(path.join(dir000, 'sealed.js'), 'sealed\n');
        fs.chmodSync(dir555, 0o555);
        fs.chmodSync(dir000, 0o000);
      }

      const res1 = await removeDirViaAtomicTrash(target1, { backgroundDrain: false });
      const stats1 = await res1.drainPromise;
      assert.equal(stats1.completed, true);
      assert.equal(fs.existsSync(target1), false);
      assert.equal(res1.trashedPath ? fs.existsSync(res1.trashedPath) : false, false);
      assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'must-survive-100%\n');
      assert.equal(fs.readFileSync(path.join(outside, 'deep', 'nested.txt'), 'utf8'), 'deep-survives\n');

      // 2. lazyDrain + bounded concurrent background drains + flushPendingAtomicTrashDrains()
      let gateOpen = false;
      let resolveGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        resolveGate = () => {
          gateOpen = true;
          resolve();
        };
      });

      const lazyResults = [];
      for (let i = 0; i < 4; i += 1) {
        const dir = path.join(tmpDir, `lazy-${i}`);
        fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
        for (let f = 0; f < 50; f += 1) {
          fs.writeFileSync(path.join(dir, 'sub', `f-${f}.txt`), 'payload');
        }
        fs.symlinkSync(outside, path.join(dir, 'ext-link'), linkType);
        const r = await removeDirViaAtomicTrash(dir, {
          backgroundDrain: true,
          lazyDrain: true,
          beforeBackgroundDrain: () => gate,
        });
        assert.equal(fs.existsSync(dir), false, 'lazyDrain must still atomically vacate targetDir immediately');
        assert.ok(r.trashedPath && fs.existsSync(r.trashedPath), 'trashedPath should not drain before startDrain/gate');
        lazyResults.push(r);
      }

      assert.ok(removeDirViaAtomicTrash.getPendingCount() >= 4);
      assert.equal(gateOpen, false);
      resolveGate();
      await flushPendingAtomicTrashDrains();
      assert.equal(removeDirViaAtomicTrash.getPendingCount(), 0);
      for (const r of lazyResults) {
        assert.equal((await r.drainPromise).completed, true);
        assert.equal(r.trashedPath ? fs.existsSync(r.trashedPath) : false, false);
      }
      assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'must-survive-100%\n');
    } finally {
      await removeDirViaAtomicTrash.flushPending();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
