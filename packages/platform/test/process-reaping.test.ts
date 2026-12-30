import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  readProcessIdentity,
  reapExitedProcessGroup,
  reapProcessTree,
  spawnProcessEnvelope,
  sweepProcessEnvelopeFallback,
} from '../src/index.ts';
import {
  getLinuxEnvelopeScanStats,
  resetLinuxEnvelopeScanStats,
} from '../src/process-table-probe.ts';
import { isPidAlive, waitForAllDead, waitForFileText } from './helpers/process.ts';

it('empty exit sweeps enumerate /proc once off-main-thread and pre-cancelled sweeps never scan', {
  skip: process.platform !== 'linux' && '[PLATFORM_ONLY] requires Linux /proc process reaping',
}, async (t) => {
  resetLinuxEnvelopeScanStats();
  const reads = t.mock.method(fs, 'readdirSync');
  const opts = { envelopeId: 'reap-empty-' + process.pid, reason: 'child-exit' as const };
  await sweepProcessEnvelopeFallback({ ...opts, signal: AbortSignal.abort() });
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(getLinuxEnvelopeScanStats().asyncProcScans, 0);

  const report = await sweepProcessEnvelopeFallback({
    ...opts, rootIdentity: { pid: 0x7fffffff, startTime: 'gone' },
  });
  assert.deepEqual(report.remainingPids, []);
  assert.equal(
    reads.mock.calls.filter((call) => call.arguments[0] === '/proc').length,
    0,
    'main thread must never call fs.readdirSync("/proc")',
  );
  assert.equal(getLinuxEnvelopeScanStats().asyncProcScans, 1);
});

it('cancelling an envelope immediately or during TERM grace stops escalation and further scans', {
  skip: process.platform !== 'linux' && '[PLATFORM_ONLY] requires Linux /proc process reaping',
}, async (t) => {
  const child = spawn(
    process.execPath,
    ['-e', "process.on('SIGTERM', () => { console.log('term'); }); console.log('ready'); setTimeout(() => {}, 10000)"],
    { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const exit = once(child, 'exit');
  try {
    const firstChunk = (await once(child.stdout!, 'data'))[0] as Buffer;
    assert.match(firstChunk.toString('utf8'), /ready/);

    // 1. Immediate synchronous cancel aborts before any off-main-thread scan dispatches.
    resetLinuxEnvelopeScanStats();
    const reads = t.mock.method(fs, 'readdirSync');
    const cancelImmediate = reapProcessTree(child.pid, {
      envelopeId: 'reap-imm-' + child.pid,
      graceMs: 80,
    });
    cancelImmediate();
    await delay(60);
    assert.equal(reads.mock.calls.filter((call) => call.arguments[0] === '/proc').length, 0);
    assert.equal(getLinuxEnvelopeScanStats().asyncProcScans, 0);
    assert.equal(child.signalCode, null);
    assert.equal(child.exitCode, null);

    // 2. Cancelling mid-grace (after initial off-main-thread scan + SIGTERM) prevents SIGKILL and rescans.
    resetLinuxEnvelopeScanStats();
    const termSeen = once(child.stdout!, 'data');
    const cancelGrace = reapProcessTree(child.pid, {
      envelopeId: 'reap-grace-' + child.pid,
      graceMs: 120,
    });
    await termSeen;
    cancelGrace();
    await delay(200);
    assert.equal(reads.mock.calls.filter((call) => call.arguments[0] === '/proc').length, 0);
    assert.equal(getLinuxEnvelopeScanStats().asyncProcScans, 1);
    assert.equal(child.signalCode, null);
    assert.equal(child.exitCode, null);
  } finally {
    child.kill('SIGKILL');
    await exit;
  }
});

it('reapProcessTree with exited leader (capturedIdentity === null) reaps verified survivors without blind kill(-pid, SIGKILL)', {
  skip: process.platform === 'win32' && '[PLATFORM_ONLY] requires POSIX process-group semantics',
}, async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-reap-f2-null-leader-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const survivorPidFile = path.join(tmpDir, 'survivor.pid');

  // Detached leader spawns a same-pgid child that ignores SIGTERM, then leader exits immediately.
  const survivorCode = [
    'const fs = require("node:fs");',
    'process.on("SIGTERM", () => {});',
    'fs.writeFileSync(process.argv[1], String(process.pid));',
    'setInterval(() => {}, 10000);',
  ].join(' ');
  const leaderCode = [
    'const { spawn } = require("node:child_process");',
    `const c = spawn(process.execPath, ["-e", ${JSON.stringify(survivorCode)}, process.argv[1]], { stdio: "ignore" });`,
    'c.unref();',
    'process.exit(0);',
  ].join(' ');

  const leader = spawn(process.execPath, ['-e', leaderCode, survivorPidFile], {
    detached: true,
    stdio: 'ignore',
  });
  const leaderPid = leader.pid!;
  await once(leader, 'exit');
  const survivorPid = Number.parseInt((await waitForFileText(survivorPidFile)).trim(), 10);

  try {
    assert.equal(readProcessIdentity(leaderPid), null, 'leader must already be exited/reaped before reapProcessTree');
    assert.equal(isPidAlive(survivorPid), true, 'same-pgid survivor must be alive');

    const killSpy = t.mock.method(process, 'kill');
    const cancel = reapProcessTree(leaderPid, { detached: true, graceMs: 80 });
    t.after(() => cancel());

    await waitForAllDead([survivorPid], 3_000);

    const negativeSigkills = killSpy.mock.calls.filter(
      (c) => c.arguments[0] === -leaderPid && c.arguments[1] === 'SIGKILL',
    );
    const bareLeaderSigkills = killSpy.mock.calls.filter(
      (c) => c.arguments[0] === leaderPid && c.arguments[1] === 'SIGKILL',
    );
    assert.equal(
      negativeSigkills.length,
      0,
      'must NEVER send blind process.kill(-leaderPid, SIGKILL) after graceMs when capturedIdentity === null',
    );
    assert.equal(
      bareLeaderSigkills.length,
      0,
      'must NEVER send bare process.kill(leaderPid, SIGKILL) when capturedIdentity === null',
    );
  } finally {
    if (survivorPid > 1 && isPidAlive(survivorPid)) {
      try { process.kill(survivorPid, 'SIGKILL'); } catch {}
    }
  }
});

it('20-way concurrent lightweight child-exit sweeps coalesce off-main-thread with 0 main-thread /proc reads, minStartTime environ filtering, and 0 orphan survivors', {
  skip: process.platform !== 'linux' && '[PLATFORM_ONLY] requires Linux /proc process reaping',
}, async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-reap-f3-burst-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // Pre-existing same-UID process started BEFORE our envelopes (even with a matching
  // LEAF_ENVELOPE_ID); minStartTime must skip its /proc/<pid>/environ and leave it alive.
  const preExistingEnvId = `reap-burst-env-${process.pid}-0`;
  const preExisting = spawn(
    process.execPath,
    ['-e', 'console.log("pre-ready"); setInterval(() => {}, 30000);'],
    {
      env: { ...process.env, LEAF_ENVELOPE_ID: preExistingEnvId },
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  const preExit = once(preExisting, 'exit');
  const orphanPids: number[] = [];

  try {
    await once(preExisting.stdout!, 'data');
    const preIdent = readProcessIdentity(preExisting.pid!);
    assert.ok(preIdent && /^\d+$/.test(preIdent.startTime));
    // Advance past preExisting's kernel start-time tick (10ms at USER_HZ=100) so burstMinStart is strictly greater.
    await delay(30);

    // Spawn 4 real detached setsid() orphans tagged with distinct LEAF_ENVELOPE_IDs among 20 concurrent exits.
    const taggedIndices = [2, 7, 13, 18];
    const minStartCandidates: bigint[] = [];
    for (const idx of taggedIndices) {
      const pidFile = path.join(tmpDir, `orphan-${idx}.pid`);
      const envId = `reap-burst-env-${process.pid}-${idx}`;
      const launcher = spawn(
        process.execPath,
        [
          '-e',
          `const { spawn } = require('node:child_process');
           const fs = require('node:fs');
           const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
           gc.unref();
           fs.writeFileSync(process.argv[1], String(gc.pid));
           process.exit(0);`,
          pidFile,
        ],
        {
          env: { ...process.env, LEAF_ENVELOPE_ID: envId },
          stdio: 'ignore',
        },
      );
      await once(launcher, 'exit');
      const orphanPid = Number.parseInt((await waitForFileText(pidFile)).trim(), 10);
      orphanPids.push(orphanPid);
      const orphanIdent = readProcessIdentity(orphanPid);
      assert.ok(orphanIdent && /^\d+$/.test(orphanIdent.startTime));
      minStartCandidates.push(BigInt(orphanIdent.startTime));
    }

    const burstMinStart = minStartCandidates.reduce((a, b) => (a < b ? a : b)).toString();
    assert.ok(
      BigInt(preIdent.startTime) < BigInt(burstMinStart),
      `pre-existing process startTime (${preIdent.startTime}) must precede envelope minStartTime (${burstMinStart})`,
    );

    // Verify (euid, minStartTime) filtering deterministically against the live process table,
    // without assuming a fixed ceiling on unrelated same-UID test processes on the host.
    resetLinuxEnvelopeScanStats();
    await sweepProcessEnvelopeFallback({
      envelopeId: `reap-burst-unfiltered-${process.pid}`,
      rootIdentity: { pid: 0x7fffffff, startTime: '0' },
      reason: 'child-exit',
    });
    const unfilteredReads = getLinuxEnvelopeScanStats().asyncEnvironReads;

    resetLinuxEnvelopeScanStats();
    await sweepProcessEnvelopeFallback({
      envelopeId: `reap-burst-filtered-${process.pid}`,
      rootIdentity: { pid: 0x7fffffff, startTime: burstMinStart },
      minStartTime: burstMinStart,
      reason: 'child-exit',
    });
    const filteredReads = getLinuxEnvelopeScanStats().asyncEnvironReads;
    assert.ok(
      filteredReads < unfilteredReads,
      `expected minStartTime filter to skip pre-existing same-UID environs (filtered=${filteredReads}, unfiltered=${unfilteredReads})`,
    );

    resetLinuxEnvelopeScanStats();
    await sweepProcessEnvelopeFallback({
      envelopeId: `reap-burst-future-${process.pid}`,
      rootIdentity: { pid: 0x7fffffff, startTime: burstMinStart },
      minStartTime: (BigInt(burstMinStart) + 1_000_000n).toString(),
      reason: 'child-exit',
    });
    assert.equal(
      getLinuxEnvelopeScanStats().asyncEnvironReads,
      0,
      'future minStartTime must perform 0 /proc/<pid>/environ reads',
    );

    resetLinuxEnvelopeScanStats();
    const readdirSpy = t.mock.method(fs, 'readdirSync');
    const openSpy = t.mock.method(fs, 'openSync');

    // Measure event-loop responsiveness across all 20 concurrent child-exit sweeps.
    let maxLagMs = 0;
    let lastTick = performance.now();
    const lagTimer = setInterval(() => {
      const now = performance.now();
      const lag = Math.max(0, now - lastTick - 10);
      if (lag > maxLagMs) maxLagMs = lag;
      lastTick = now;
    }, 10);

    let reports;
    try {
      const sweeps = Array.from({ length: 20 }, (_, idx) => {
        const envId = `reap-burst-env-${process.pid}-${idx}`;
        return sweepProcessEnvelopeFallback({
          envelopeId: envId,
          rootPid: 0x7fff0000 + idx,
          rootPgid: 0x7fff0000 + idx,
          rootIdentity: { pid: 0x7fff0000 + idx, startTime: burstMinStart },
          minStartTime: burstMinStart,
          reason: 'child-exit',
          graceMs: 60,
          drainTimeoutMs: 1_500,
        });
      });
      reports = await Promise.all(sweeps);
    } finally {
      clearInterval(lagTimer);
    }

    for (const r of reports) {
      assert.deepEqual(r.remainingPids, []);
    }
    for (const pid of orphanPids) {
      assert.equal(isPidAlive(pid), false, `detached setsid orphan ${pid} must be reaped`);
    }
    assert.equal(
      isPidAlive(preExisting.pid!),
      true,
      'pre-existing process older than minStartTime must not be matched or reaped even with matching LEAF_ENVELOPE_ID',
    );

    const mainThreadProcReaddirs = readdirSpy.mock.calls.filter((c) => c.arguments[0] === '/proc').length;
    const mainThreadEnvironOpens = openSpy.mock.calls.filter(
      (c) => typeof c.arguments[0] === 'string' && c.arguments[0].startsWith('/proc/') && c.arguments[0].endsWith('/environ'),
    ).length;
    assert.equal(mainThreadProcReaddirs, 0, 'main thread must perform 0 fs.readdirSync("/proc") calls');
    assert.equal(mainThreadEnvironOpens, 0, 'main thread must perform 0 synchronous /proc/<pid>/environ opens');

    const stats = getLinuxEnvelopeScanStats();
    assert.ok(
      stats.coalescedQueries >= 15,
      `expected 20 concurrent exit sweeps to coalesce onto shared worker batch (got coalescedQueries=${stats.coalescedQueries}, asyncProcScans=${stats.asyncProcScans})`,
    );
    assert.ok(
      maxLagMs < 250,
      `expected main event loop to stay responsive during 20-way exit burst, got maxLagMs=${maxLagMs.toFixed(1)}ms`,
    );
  } finally {
    preExisting.kill('SIGKILL');
    await preExit;
    for (const pid of orphanPids) {
      if (pid > 1 && isPidAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
  }
});

it('cgroupPath sweeps cgroup.procs subtree directly with 0 /proc directory scans', {
  skip: process.platform !== 'linux' && '[PLATFORM_ONLY] requires Linux cgroup process reaping',
}, async (t) => {
  const fakeCgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-reap-cgroup-'));
  t.after(() => fs.rmSync(fakeCgDir, { recursive: true, force: true }));

  const target = spawn(
    process.execPath,
    ['-e', 'console.log("cg-ready"); setInterval(() => {}, 30000);'],
    { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const exit = once(target, 'exit');
  try {
    await once(target.stdout!, 'data');
    const nestedDir = path.join(fakeCgDir, 'sub-leaf');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(fakeCgDir, 'cgroup.procs'), '\n', 'utf8');
    fs.writeFileSync(path.join(nestedDir, 'cgroup.procs'), `${target.pid}\n`, 'utf8');

    resetLinuxEnvelopeScanStats();
    const report = await sweepProcessEnvelopeFallback({
      envelopeId: 'reap-cgroup-sweep',
      cgroupPath: fakeCgDir,
      reason: 'child-exit',
      graceMs: 60,
      drainTimeoutMs: 1_500,
    });
    assert.deepEqual(report.remainingPids, []);
    assert.equal(isPidAlive(target.pid!), false);

    const stats = getLinuxEnvelopeScanStats();
    assert.ok(stats.asyncCgroupScans >= 1, 'expected cgroup.procs fast-path scan');
    assert.equal(stats.asyncProcScans, 0, 'cgroupPath fast-path must not enumerate /proc');
  } finally {
    if (target.pid && isPidAlive(target.pid)) {
      try { process.kill(target.pid, 'SIGKILL'); } catch {}
    }
    await exit;
  }
});

it('leaf-proc-native clean exit skips redundant JS /proc fallback sweep while abnormal signal crash still triggers fallback sweep', {
  skip: process.platform !== 'linux' && '[PLATFORM_ONLY] requires Linux /proc process reaping',
}, async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-reap-native-skip-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const cleanFakeBin = path.join(tmpDir, 'fake-leaf-proc-clean');
  fs.writeFileSync(
    cleanFakeBin,
    `#!/bin/sh
exit 0
`,
    { mode: 0o755 },
  );

  resetLinuxEnvelopeScanStats();
  const cleanEnv = spawnProcessEnvelope({
    bin: process.execPath,
    args: ['-e', 'process.exit(0)'],
    nativeBinaryPath: cleanFakeBin,
    preferNative: true,
    sweepOnNaturalExit: true,
    stdio: 'ignore',
  });
  assert.equal(cleanEnv.backend, 'leaf-proc-native');
  await cleanEnv.waitForExit();
  const cleanReport = await cleanEnv.waitForTeardown();
  assert.equal(cleanReport.backend, 'leaf-proc-native');
  assert.equal(
    getLinuxEnvelopeScanStats().asyncProcScans,
    0,
    'clean leaf-proc-native exit must skip redundant JS /proc fallback scan',
  );

  // If leaf-proc itself dies abnormally via signal (e.g. SIGKILL), JS fallback sweep must still run.
  const crashFakeBin = path.join(tmpDir, 'fake-leaf-proc-crash');
  fs.writeFileSync(
    crashFakeBin,
    `#!/bin/sh
kill -KILL "$$"
`,
    { mode: 0o755 },
  );

  resetLinuxEnvelopeScanStats();
  const crashEnv = spawnProcessEnvelope({
    bin: process.execPath,
    args: ['-e', 'process.exit(0)'],
    nativeBinaryPath: crashFakeBin,
    preferNative: true,
    sweepOnNaturalExit: true,
    stdio: 'ignore',
  });
  assert.equal(crashEnv.backend, 'leaf-proc-native');
  const crashExit = await crashEnv.waitForExit();
  assert.equal(crashExit.signal, 'SIGKILL');
  await crashEnv.waitForTeardown();
  assert.equal(
    getLinuxEnvelopeScanStats().asyncProcScans,
    1,
    'abnormal leaf-proc-native crash must still run JS fallback sweep',
  );
});

it('Windows exit follows orphan PPIDs asynchronously, rechecks creation times and skips empty rescans', {
  skip: process.platform === 'win32' && '[PLATFORM_ONLY] requires POSIX shell shims',
}, async (t) => {
  // POSIX shims for CIM and taskkill. No real process is signaled.
  // Pass `platform: 'win32'` explicitly instead of mutating global `process.platform` so
  // `--test-isolation=none` reporters (leafTapReporter) never drift path-case normalization.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-win-reap-'));
  const oldPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = oldPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, 'powershell.exe'), `#!/bin/sh
cd "${dir}"
case "$*" in
  *ProcessId=9000002*) echo '9000002,9000001,T2' ;;
  *ProcessId=9000003*) echo '9000003,9000002,reused' ;;
  *)
    echo scan >> scans
    if [ ! -f killed ]; then
      echo '9000002,9000001,T2'
      echo '9000003,9000002,T3'
    fi ;;
esac
`, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'taskkill'), `#!/bin/sh
echo "$*" >> "${dir}/killed"
`, { mode: 0o700 });
  process.env.PATH = dir;
  reapExitedProcessGroup(9000001, { envelopeId: 'reap-win', platform: 'win32' });
  assert.equal(fs.existsSync(path.join(dir, 'killed')), false, 'taskkill must not block the caller');
  const scans = () => fs.readFileSync(path.join(dir, 'scans'), 'utf8');
  for (let i = 0; i < 200; i++) {
    await delay(10);
    if (fs.existsSync(path.join(dir, 'scans')) && scans() === 'scan\nscan\n') break;
  }
  assert.equal(scans(), 'scan\nscan\n');
  assert.equal(fs.readFileSync(path.join(dir, 'killed'), 'utf8'), '/PID 9000002 /T /F\n');
  await sweepProcessEnvelopeFallback({
    envelopeId: 'empty', rootPid: 9000001, rootIdentity: { pid: 9000001, startTime: 'T1' }, reason: 'child-exit', platform: 'win32',
  });
  assert.equal(scans(), 'scan\nscan\nscan\n');

  // With CIM unavailable, only an explicit stop without an expected identity can use the direct fallback.
  fs.unlinkSync(path.join(dir, 'powershell.exe'));
  const stop = await sweepProcessEnvelopeFallback({ envelopeId: 'stop', rootPid: 9000004, platform: 'win32' });
  assert.deepEqual(stop.killedPids, [9000004]);
  const exited = await sweepProcessEnvelopeFallback({ envelopeId: 'gone', rootPid: 9000005, reason: 'child-exit', platform: 'win32' });
  assert.deepEqual(exited.signaledPids, []);
});
