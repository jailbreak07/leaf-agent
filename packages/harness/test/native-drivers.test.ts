import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ChildProcess } from 'node:child_process';
import {
  UnsupportedOptionError,
  createHarnessSession,
  type DriverInstallation,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessEvent,
  type ProcessSpawnRequest,
  type ProcessSpawner,
  type SpawnedProcessHandle,
} from '../src/index.ts';
import {
  AGY_STREAM_JSON_CAPABILITIES,
  AgyStreamJsonDriver,
  LocalProcessSpawner,
  MockHarnessDriver,
  StreamJsonSessionSpi,
  buildAgyCliArgs,
  createHarnessDriverRegistry,
  createLocalProcessSpawner,
  createNdjsonLineParser,
  isMockDriverRequested,
  normalizeAgyUsage,
  parseAgyStreamLine,
  resolveLaunchCommand,
} from '../src/drivers/index.ts';
import { isPidAlive, waitForEvent } from './_test-helpers.ts';
import {
  formatForegroundGroupMarkerName,
  parseForegroundGroupMarkerName,
  resolveInlineForegroundGroupsDir,
  scrubLiveLeafEnv,
} from '../../platform/src/index.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');
const REPLAY_AGENT = path.join(REPO_ROOT, 'test/harness-conformance/replay-agent.mjs');
const GOLDEN_DIR = path.join(REPO_ROOT, 'test/harness-conformance/golden');

function createHoldServer(): Promise<{
  port: number;
  connected: Promise<net.Socket>;
  closed: Promise<void>;
  close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    let resolveConn!: (sock: net.Socket) => void;
    let resolveClosed!: () => void;
    const connected = new Promise<net.Socket>((r) => { resolveConn = r; });
    const closed = new Promise<void>((r) => { resolveClosed = r; });
    const server = net.createServer((sock) => {
      resolveConn(sock);
      sock.once('close', () => resolveClosed());
      sock.on('error', () => {});
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind ephemeral hold server'));
        return;
      }
      resolve({
        port: addr.port,
        connected,
        closed,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Timed out after ${ms}ms: ${label}`)), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

describe('spawner/local-spawner: LocalProcessSpawner & process-tree cleanup', () => {
  it('spawns process, invokes onSpawn, kills process tree including grandchildren, and is idempotent', async () => {
    const spawner = createLocalProcessSpawner({ defaultGraceMs: 200, orphanSweepGraceMs: 150 });
    assert.equal(spawner.kind, 'local');

    // Pre-aborted signal must fail fast without spawning
    const aborted = new AbortController();
    aborted.abort('pre-aborted');
    await assert.rejects(
      () =>
        spawner.spawn({
          bin: process.execPath,
          args: ['-e', 'process.exit(0)'],
          cwd: REPO_ROOT,
          env: process.env,
          stdio: 'stdin-ignore',
          signal: aborted.signal,
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );

    const hold = await createHoldServer();
    try {
      // Spawn leader that spawns a long-lived grandchild holding a TCP socket to hold.port
      const spawnedPids: number[] = [];
      const gcCode = `const net = require('node:net'); const s = net.connect(${hold.port}, '127.0.0.1'); s.on('error', () => {}); setInterval(() => {}, 1000);`;
      const script = [
        "const { spawn } = require('node:child_process');",
        `const gc = spawn(process.execPath, ['-e', ${JSON.stringify(gcCode)}], { stdio: 'ignore' });`,
        "process.stdout.write(String(gc.pid) + '\\n');",
        'setInterval(() => {}, 1000);',
      ].join(' ');

      const handle = await spawner.spawn({
        bin: process.execPath,
        args: ['-e', script],
        cwd: REPO_ROOT,
        env: process.env,
        stdio: 'pipe-all',
        onSpawn: (pid) => {
          spawnedPids.push(pid);
        },
      });

      assert.ok(handle.pid && handle.pid > 0);
      assert.deepEqual(spawnedPids, [handle.pid]);
      assert.equal(handle.effectiveCwd, REPO_ROOT);

      const grandchildPid = await new Promise<number>((resolve, reject) => {
        let buf = '';
        handle.child.stdout?.on('data', (c: Buffer) => {
          buf += c.toString('utf8');
          const nl = buf.indexOf('\n');
          if (nl !== -1) resolve(Number(buf.slice(0, nl).trim()));
        });
        handle.child.once('error', reject);
      });
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
      await withTimeout(hold.connected, 3_000, 'grandchild connected');
      assert.equal(isPidAlive(grandchildPid), true);

      const leaderExited = new Promise<void>((r) => handle.child.once('exit', () => r()));
      await handle.killTree(200);
      // Repeated killTree + cleanup must be ESRCH-safe and idempotent
      await handle.killTree(100);
      await handle.cleanup();

      await withTimeout(leaderExited, 3_000, 'leader exit');
      await withTimeout(hold.closed, 3_000, 'grandchild socket close on killTree');
    } finally {
      await hold.close();
    }
  });

  it('sweeps surviving grandchildren in detached process group upon natural leader exit', async () => {
    const spawner = new LocalProcessSpawner({ orphanSweepGraceMs: 150 });
    const hold = await createHoldServer();
    try {
      const gcCode = `const net = require('node:net'); const s = net.connect(${hold.port}, '127.0.0.1'); s.on('error', () => {}); setInterval(() => {}, 1000);`;
      const script = [
        "const { spawn } = require('node:child_process');",
        `const gc = spawn(process.execPath, ['-e', ${JSON.stringify(gcCode)}], { stdio: 'ignore' });`,
        "process.stdout.write(String(gc.pid) + '\\n');",
        // Wait briefly for grandchild to open its socket, then exit leader naturally
        'setTimeout(() => process.exit(0), 120);',
      ].join(' ');

      const handle = await spawner.spawn({
        bin: process.execPath,
        args: ['-e', script],
        cwd: REPO_ROOT,
        env: process.env,
        stdio: 'stdin-ignore',
      });

      const grandchildPid = await new Promise<number>((resolve) => {
        let buf = '';
        handle.child.stdout?.on('data', (c: Buffer) => {
          buf += c.toString('utf8');
          const nl = buf.indexOf('\n');
          if (nl !== -1) resolve(Number(buf.slice(0, nl).trim()));
        });
      });
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
      await withTimeout(hold.connected, 3_000, 'orphan grandchild connected');
      await withTimeout(hold.closed, 3_000, 'orphan grandchild socket close after leader exit');
      await handle.cleanup();
    } finally {
      await hold.close();
    }
  });

  it('resolves Windows DirectLaunchSpec using .bin for both .cmd shims and direct binaries', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-win-launch-'));
    try {
      const targetJs = path.join(tmpDir, 'cli.js');
      const shimCmd = path.join(tmpDir, 'agy.cmd');
      await fsp.writeFile(targetJs, 'console.log("ok");\n', 'utf8');
      await fsp.writeFile(shimCmd, '@ECHO off\r\n"%~dp0\\cli.js" %*\r\n', 'utf8');

      const fromShim = resolveLaunchCommand(shimCmd, ['--version'], {}, 'win32');
      assert.equal(fromShim.command, process.execPath);
      assert.deepEqual(fromShim.args, [targetJs, '--version']);

      const fromDirectExe = resolveLaunchCommand('C:\\tools\\agy.exe', ['--help'], {}, 'win32');
      assert.equal(fromDirectExe.command, 'C:\\tools\\agy.exe');
      assert.deepEqual(fromDirectExe.args, ['--help']);
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('registers detached POSIX child in <dataDir>/run/foreground and removes marker on killTree & natural exit', async (t) => {
    const linuxMarker = formatForegroundGroupMarkerName({
      pid: 4242,
      startTime: '987654',
      bootId: '11111111-2222-3333-4444-555555555555',
      platform: 'linux',
    });
    assert.equal(linuxMarker, '4242.987654.11111111-2222-3333-4444-555555555555');
    assert.deepEqual(parseForegroundGroupMarkerName(linuxMarker), {
      pid: 4242,
      startTime: '987654',
      bootId: '11111111-2222-3333-4444-555555555555',
      platform: 'linux',
    });
    const darwinMarker = formatForegroundGroupMarkerName({
      pid: 4242,
      startTime: 'Mon Dec 22 02:56:30 2026',
      bootId: 'darwin:uuid:AAAA-BBBB',
      platform: 'darwin',
    });
    assert.deepEqual(parseForegroundGroupMarkerName(darwinMarker), {
      pid: 4242,
      startTime: 'Mon Dec 22 02:56:30 2026',
      bootId: 'darwin:uuid:AAAA-BBBB',
      platform: 'darwin',
    });
    assert.equal(
      resolveInlineForegroundGroupsDir({ LEAF_PROCESS_MODEL: 'inline', LEAF_DATA_DIR: '/var/lib/leaf/v4' }, { platform: 'linux' }),
      undefined,
      'must never target production dataDir during test runs',
    );

    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX detached foreground marker registration runs on Linux/macOS');
      return;
    }

    const tmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-posix-fg-'));
    const fgDir = path.join(tmpDataDir, 'run', 'foreground');
    try {
      const spawner = createLocalProcessSpawner({ defaultGraceMs: 200, orphanSweepGraceMs: 100 });
      const isolatedEnv = {
        ...scrubLiveLeafEnv(process.env),
        LEAF_PROCESS_MODEL: 'inline',
        LEAF_DATA_DIR: tmpDataDir,
      };

      // 1. Long-lived detached child (simulating persistent `agy stream-json` ignoring stdin EOF)
      const longHandle = await spawner.spawn({
        bin: process.execPath,
        args: ['-e', 'process.stdin.resume(); process.stdin.on("end", () => {}); setInterval(() => {}, 1000);'],
        cwd: REPO_ROOT,
        env: isolatedEnv,
        stdio: 'pipe-all',
      });
      try {
        assert.ok(longHandle.pid && longHandle.pid > 1);
        const markers = fs.readdirSync(fgDir);
        assert.equal(markers.length, 1, `expected 1 foreground marker in ${fgDir}, got ${JSON.stringify(markers)}`);
        const parsed = parseForegroundGroupMarkerName(markers[0]!);
        assert.ok(parsed, `marker ${markers[0]} must parse cleanly`);
        assert.equal(parsed.pid, longHandle.pid);
        await longHandle.killTree(200);
        await longHandle.cleanup();
        assert.deepEqual(fs.readdirSync(fgDir), [], 'foreground marker must be removed after killTree + cleanup');
      } finally {
        await longHandle.cleanup();
      }

      // 2. Short-lived child exiting naturally after emitting ready token
      const shortHandle = await spawner.spawn({
        bin: process.execPath,
        args: ['-e', 'process.stdout.write("ready\\n"); process.stdin.once("data", () => process.exit(0));'],
        cwd: REPO_ROOT,
        env: isolatedEnv,
        stdio: 'pipe-all',
      });
      try {
        assert.ok(shortHandle.pid && shortHandle.pid > 1);
        await new Promise<void>((resolve, reject) => {
          shortHandle.child.stdout?.once('data', () => resolve());
          shortHandle.child.once('error', reject);
        });
        const liveMarkers = fs.readdirSync(fgDir);
        assert.equal(liveMarkers.length, 1);
        assert.equal(parseForegroundGroupMarkerName(liveMarkers[0]!)?.pid, shortHandle.pid);
        const exited = new Promise<void>((resolve) => shortHandle.child.once('exit', () => resolve()));
        shortHandle.child.stdin?.end('go\n');
        await withTimeout(exited, 3_000, 'natural exit of short child');
        await shortHandle.cleanup();
        assert.deepEqual(fs.readdirSync(fgDir), [], 'foreground marker must be removed after natural exit');
      } finally {
        await shortHandle.cleanup();
      }
    } finally {
      await fsp.rm(tmpDataDir, { recursive: true, force: true });
    }
  });
});

describe('drivers/stream-json-session: async spawn lock & dispose race protection', () => {
  it('returns busy on concurrent prompt() during spawn and kills+cleans up handle if disposed mid-spawn', async () => {
    let spawnCount = 0;
    let resolveSpawn!: (handle: SpawnedProcessHandle) => void;
    const delayedSpawner: ProcessSpawner = {
      kind: 'local',
      spawn(): Promise<SpawnedProcessHandle> {
        spawnCount += 1;
        return new Promise<SpawnedProcessHandle>((resolve) => {
          resolveSpawn = resolve;
        });
      },
    };

    const spi = new StreamJsonSessionSpi({
      driverId: 'stream-race-test',
      capabilities: AGY_STREAM_JSON_CAPABILITIES,
      spawner: delayedSpawner,
      cancelGraceMs: 50,
      buildTurnSpawn: () => ({
        bin: process.execPath,
        args: ['-e', ''],
        cwd: REPO_ROOT,
        env: {},
        stdio: 'pipe-all',
        stdinPayload: '{"hello":true}\n',
      }),
      createLineAdapter: () => ({ parseLine: () => ({ events: [] }) }),
    });

    const p1 = spi.prompt({ inputId: 'in-1', text: 'first' });
    const p2 = await spi.prompt({ inputId: 'in-2', text: 'concurrent' });
    assert.equal(p2.ok, false);
    assert.equal(p2.code, 'busy');
    assert.equal(spawnCount, 1);

    // Dispose while spawn() is still pending
    await spi.dispose();

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let stdinWritten = false;
    stdin.on('data', () => { stdinWritten = true; });
    const fakeChild = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      pid: 999_999,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
    }) as unknown as ChildProcess;

    let killTreeCalls = 0;
    let cleanupCalls = 0;
    resolveSpawn({
      child: fakeChild,
      pid: 999_999,
      effectiveCwd: REPO_ROOT,
      async killTree() { killTreeCalls += 1; },
      async cleanup() { cleanupCalls += 1; },
    });

    const outcome1 = await p1;
    assert.equal(outcome1.ok, false);
    assert.equal(outcome1.code, 'closed');
    assert.equal(killTreeCalls, 1);
    assert.equal(cleanupCalls, 1);
    assert.equal(stdinWritten, false);
  });

  for (const persistentStdin of [false, true] as const) {
    it(`waits for in-flight child termination before deleting seededHome on concurrent dispose during startup (persistentStdin=${persistentStdin})`, async () => {
      const homeDir = await fsp.mkdtemp(path.join(os.tmpdir(), `leaf-native-home-${persistentStdin ? 'p' : 'o'}-`));
      let spawnedPid: number | null = null;
      let pidAliveWhenHomeCleanedUp: boolean | null = null;
      let homeCleanedUp = false;
      let resolveOnSpawnEntered!: () => void;
      const onSpawnEntered = new Promise<void>((resolve) => { resolveOnSpawnEntered = resolve; });
      let releaseOnSpawn!: () => void;
      const onSpawnGate = new Promise<void>((resolve) => { releaseOnSpawn = resolve; });

      const spawner = createLocalProcessSpawner({ defaultGraceMs: 200, orphanSweepGraceMs: 100 });
      const spi = new StreamJsonSessionSpi({
        driverId: `stream-dispose-startup-race-${persistentStdin ? 'persistent' : 'oneshot'}`,
        capabilities: AGY_STREAM_JSON_CAPABILITIES,
        spawner,
        persistentStdin,
        cancelGraceMs: 800,
        seededHome: {
          mode: 'ephemeral',
          homeDir,
          env: { HOME: homeDir },
          attachProcess: () => {},
          cleanup: async () => {
            if (spawnedPid !== null) {
              pidAliveWhenHomeCleanedUp = isPidAlive(spawnedPid);
            }
            homeCleanedUp = true;
            await fsp.rm(homeDir, { recursive: true, force: true });
          },
        },
        buildTurnSpawn: () => ({
          bin: process.execPath,
          args: ['-e', 'process.on("SIGTERM", () => setTimeout(() => process.exit(0), 60)); setInterval(() => {}, 1000);'],
          cwd: REPO_ROOT,
          env: { ...process.env, HOME: homeDir },
          stdio: 'pipe-all',
          stdinPayload: '{"hello":true}\n',
          onSpawn: async (pid: number) => {
            spawnedPid = pid;
            resolveOnSpawnEntered();
            await onSpawnGate;
          },
        }),
        createLineAdapter: () => ({ parseLine: () => ({ events: [] }) }),
      });

      try {
        const promptP = spi.prompt({ inputId: 'in-startup-race', text: 'start' });
        await withTimeout(onSpawnEntered, 5_000, 'onSpawnEntered');
        assert.ok(spawnedPid !== null && spawnedPid > 0, 'child pid should be captured during startup');
        assert.equal(isPidAlive(spawnedPid), true, 'child should be alive while startup is in-flight');

        // Concurrently dispose while prompt() is awaiting spawnWithScopedSignal()
        const disposeP = spi.dispose();
        const concurrentDisposeP = spi.dispose();
        setTimeout(() => releaseOnSpawn(), 30);

        await withTimeout(Promise.all([disposeP, concurrentDisposeP]), 5_000, 'dispose during startup');

        const pidAliveRightAfterDispose = isPidAlive(spawnedPid);
        assert.equal(pidAliveRightAfterDispose, false, 'child must already be dead when dispose() resolves');
        assert.equal(pidAliveWhenHomeCleanedUp, false, 'child must be dead BEFORE seededHome.cleanup() deletes $HOME');
        assert.equal(homeCleanedUp, true, 'seededHome.cleanup() must have run');
        assert.equal(fs.existsSync(homeDir), false, '$HOME should be cleaned up after child exit');

        const outcome = await withTimeout(promptP, 5_000, 'prompt outcome after dispose');
        assert.equal(outcome.ok, false);
        assert.equal(outcome.code, 'closed');
      } finally {
        releaseOnSpawn();
        if (spawnedPid !== null && isPidAlive(spawnedPid)) {
          try { process.kill(spawnedPid, 'SIGKILL'); } catch { /* ignore */ }
        }
        await fsp.rm(homeDir, { recursive: true, force: true }).catch(() => {});
      }
    });
  }
});

describe('drivers/stream-json-session: createNdjsonLineParser UTF-8 & bounds', () => {
  it('handles 1-byte and 2-byte UTF-8 CJK + emoji chunk splits, CRLF, and bounded oversized lines', () => {
    const expectedLine1 = JSON.stringify({
      text: '检查完成：工作区核心模块状态正常 🚀，多字节中文与表情切分回放验证通过。',
    });
    const expectedLine2 = JSON.stringify({ text: 'second-line-ok-你好世界' });
    const raw = Buffer.from(`${expectedLine1}\r\n${expectedLine2}`, 'utf8');

    for (const chunkSize of [1, 2, 3, 5]) {
      const lines: string[] = [];
      const parser = createNdjsonLineParser((l) => lines.push(l));
      for (let i = 0; i < raw.length; i += chunkSize) {
        parser.push(raw.subarray(i, Math.min(i + chunkSize, raw.length)));
      }
      parser.flush();
      assert.deepEqual(lines, [expectedLine1, expectedLine2]);
      assert.equal(lines.join('').includes('\uFFFD'), false);
    }

    // Bounded line buffer drops oversized lines and recovers on next valid line
    const dropped: number[] = [];
    const recovered: string[] = [];
    const bounded = createNdjsonLineParser((l) => recovered.push(l), {
      maxLineBytes: 1024,
      onOversizedLine: (bytes) => dropped.push(bytes),
    });
    bounded.push(`${'x'.repeat(2048)}\n{"ok":true}\n`);
    bounded.flush();
    assert.equal(dropped.length, 1);
    assert.ok(dropped[0] >= 2048);
    assert.deepEqual(recovered, ['{"ok":true}']);
  });
});

describe('drivers/agy-stream-json: golden trace conformance via replay-agent.mjs', () => {
  it('passes stream-json-basic-and-tools.jsonl with 2-byte CJK split and Wave 1.1 warm-cache contextTokens', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-harness-golden1-'));
    const statusFile = path.join(tmpDir, 'status.json');
    const tracePath = path.join(GOLDEN_DIR, 'stream-json-basic-and-tools.jsonl');

    try {
      const driver = new AgyStreamJsonDriver({
        bin: process.execPath,
        baseArgs: [
          REPLAY_AGENT,
          '--mode', 'stream-json',
          '--trace', tracePath,
          '--status-file', statusFile,
          '--workspace', REPO_ROOT,
          '--chunk-split-bytes', '2',
        ],
        contextWindow: 200_000,
      });

      const spi = await driver.open({ cwd: REPO_ROOT, model: 'agy/mock-model-v1', effort: 'high' });
      const session = createHarnessSession(spi, { cwd: REPO_ROOT, continuationKey: driver.continuationKey });

      const events: HarnessEvent[] = [];
      const unsub = session.events((ev) => events.push(ev), { afterSeq: 0 });
      const donePromise = waitForEvent(session, (ev) => ev.type === 'turn_ended');

      const delivered = await session.deliver({ inputId: 'turn-basic-1', text: 'Inspect workspace and summarize.' });
      assert.deepEqual(delivered, { landed: 'prompted', inputId: 'turn-basic-1' });

      const turnEnd = await donePromise;
      assert.equal(turnEnd.type, 'turn_ended');
      assert.equal(turnEnd.outcome, 'completed');

      const expectedText = '检查完成：工作区核心模块状态正常 🚀，多字节中文与表情切分回放验证通过。';
      assert.equal(session.externalSessionId, 'sess-golden-stream-001');
      assert.equal(session.model().value, 'mock-model-v1');

      const folded = session.foldedState().value;
      assert.equal(folded.finalText, expectedText);
      assert.equal(folded.finalText.includes('\uFFFD'), false);
      assert.equal(folded.thinkingText, 'Inspecting workspace layout before answering.');
      assert.equal(folded.completedToolsCount, 2);
      assert.equal(Object.keys(folded.activeTools).length, 0);

      // Verify both step_update tool and top-level tool_use/tool_result were emitted
      const toolStarts = events.filter((e) => e.type === 'tool_started');
      const toolEnds = events.filter((e) => e.type === 'tool_ended');
      assert.deepEqual(
        toolStarts.map((e) => [e.callId, e.toolName]),
        [['call-step-001', 'read_file'], ['call-direct-002', 'list_dir']],
      );
      assert.deepEqual(
        toolEnds.map((e) => [e.callId, e.toolName, e.output?.isError]),
        [['call-step-001', 'read_file', false], ['call-direct-002', 'list_dir', false]],
      );

      // Wave 1.1 warm-cache contextTokens = 180 + 4096 + 128 = 4404, zero double counting across step_update + result
      const rootUsage = session.usage().value.root;
      assert.equal(rootUsage.inputTokens, 180);
      assert.equal(rootUsage.outputTokens, 64);
      assert.equal(rootUsage.cacheReadTokens, 4096);
      assert.equal(rootUsage.cacheWriteTokens, 128);
      assert.equal(rootUsage.thinkingTokens, 32);
      assert.equal(rootUsage.contextTokens, 4404);
      assert.deepEqual(session.contextUsage().value, { used: 4404, window: 200_000 });

      const summary = await session.seal();
      assert.equal(summary.outcome, 'completed');
      assert.equal(summary.finalText, expectedText);
      assert.equal(summary.danglingToolsCount, 0);

      const status = JSON.parse(await fsp.readFile(statusFile, 'utf8'));
      assert.equal(status.failure, null);
      assert.equal(status.exitCode, 0);
      unsub();
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('passes stream-json-resume-and-cancel.jsonl with cross-process --resume and clean SIGTERM cancel', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-harness-golden2-'));
    const statusFile = path.join(tmpDir, 'status.json');
    const tracePath = path.join(GOLDEN_DIR, 'stream-json-resume-and-cancel.jsonl');
    const spawnedArgs: string[][] = [];

    const innerSpawner = new LocalProcessSpawner({ defaultGraceMs: 1_500 });
    const spySpawner: ProcessSpawner = {
      kind: 'local',
      spawn(req: ProcessSpawnRequest): Promise<SpawnedProcessHandle> {
        spawnedArgs.push([...req.args]);
        return innerSpawner.spawn(req);
      },
    };

    try {
      const driver = new AgyStreamJsonDriver({
        bin: process.execPath,
        baseArgs: [
          REPLAY_AGENT,
          '--mode', 'stream-json',
          '--trace', tracePath,
          '--status-file', statusFile,
          '--workspace', REPO_ROOT,
        ],
        spawner: spySpawner,
        cancelGraceMs: 1_500,
      });

      // Turn 1: fresh process establishes sess-golden-resume-001
      const spi1 = await driver.open({ cwd: REPO_ROOT });
      const sess1 = createHarnessSession(spi1, { cwd: REPO_ROOT });
      const turn1Done = waitForEvent(sess1, (e) => e.type === 'turn_ended');
      await sess1.deliver({ inputId: 'resume-t1', text: 'Establish session context.' });
      const end1 = await turn1Done;
      assert.equal(end1.type, 'turn_ended');
      assert.equal(end1.outcome, 'completed');
      assert.equal(sess1.externalSessionId, 'sess-golden-resume-001');
      assert.equal(sess1.usage().value.root.inputTokens, 95);
      assert.equal(sess1.usage().value.root.cacheWriteTokens, 1024);
      assert.equal(sess1.usage().value.root.contextTokens, undefined); // result-only cumulative without step usage or explicit context_tokens must not synthesize contextTokens
      await sess1.dispose();

      // Turn 2: brand-new session instance resumes via --resume sess-golden-resume-001, then aborts via SIGTERM
      const spi2 = await driver.open({ cwd: REPO_ROOT, sessionId: 'sess-golden-resume-001' });
      const sess2 = createHarnessSession(spi2, { cwd: REPO_ROOT });
      const stderrChunks: string[] = [];
      const unsubErr = sess2.events((e) => {
        if (e.type === 'stderr_chunk') stderrChunks.push(e.text);
      }, { afterSeq: 0 });

      const toolStartedPromise = waitForEvent(
        sess2,
        (e) => e.type === 'tool_started' && e.callId === 'call-resume-001',
      );
      const turn2Done = waitForEvent(sess2, (e) => e.type === 'turn_ended');

      await sess2.deliver({ inputId: 'resume-t2', text: 'Run long task and cancel.' });
      await toolStartedPromise;

      // Verify --resume <sessionId> was passed on Turn 2 argv
      assert.equal(spawnedArgs.length, 2);
      const resumeFlagIdx = spawnedArgs[1].indexOf('--resume');
      assert.ok(resumeFlagIdx !== -1 && spawnedArgs[1][resumeFlagIdx + 1] === 'sess-golden-resume-001');

      const abortOutcome = await sess2.abort('stop');
      assert.equal(abortOutcome.ok, true);

      const end2 = await turn2Done;
      assert.equal(end2.type, 'turn_ended');
      assert.equal(end2.outcome, 'cancelled');
      assert.equal(sess2.status().value.turnState, 'cancelled');
      assert.equal(sess2.foldedState().value.resumed, true);
      assert.equal(sess2.usage().value.root.inputTokens, 60);
      assert.equal(sess2.usage().value.root.cacheReadTokens, 1024);
      assert.equal(sess2.usage().value.root.contextTokens, undefined); // resumed result-only cancelled turn must not synthesize contextTokens
      assert.ok(stderrChunks.join('').includes('Received SIGTERM'));

      const summary2 = await sess2.seal();
      assert.equal(summary2.outcome, 'cancelled');

      const status = JSON.parse(await fsp.readFile(statusFile, 'utf8'));
      assert.equal(status.failure, null);
      assert.ok(status.matchedLabels.includes('turn2.sigterm:SIGTERM'));
      unsubErr();
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('passes stream-json-errors.jsonl classifying 429 rate_limited, 403 account_fatal, and session_not_found', async () => {
    const tracePath = path.join(GOLDEN_DIR, 'stream-json-errors.jsonl');

    const runErrorScenario = async (scenario: string) => {
      const driver = new AgyStreamJsonDriver({
        bin: process.execPath,
        baseArgs: [
          REPLAY_AGENT,
          '--mode', 'stream-json',
          '--trace', tracePath,
          '--scenario', scenario,
          '--workspace', REPO_ROOT,
        ],
      });
      const spi = await driver.open({ cwd: REPO_ROOT });
      const session = createHarnessSession(spi, { cwd: REPO_ROOT });
      const done = waitForEvent(session, (e) => e.type === 'turn_ended');
      await session.deliver({ text: `trigger ${scenario}` });
      const endEv = await done;
      const summary = await session.seal();
      return { endEv, summary };
    };

    const r429 = await runErrorScenario('rate_limit_429');
    assert.equal(r429.endEv.type, 'turn_ended');
    assert.equal(r429.endEv.outcome, 'failed');
    assert.equal(r429.endEv.failure?.kind, 'rate_limited');
    assert.equal(r429.endEv.failure?.retryable, true);
    assert.equal(r429.endEv.failure?.httpStatus, 429);
    assert.equal(r429.endEv.failure?.retryAfterMs, 30_000);
    assert.equal(r429.summary.outcome, 'failed');

    const r403 = await runErrorScenario('auth_403');
    assert.equal(r403.endEv.type, 'turn_ended');
    assert.equal(r403.endEv.outcome, 'failed');
    assert.equal(r403.endEv.failure?.kind, 'account_fatal');
    assert.equal(r403.endEv.failure?.retryable, false);
    assert.equal(r403.endEv.failure?.httpStatus, 403);

    const rSess = await runErrorScenario('session_not_found');
    assert.equal(rSess.endEv.type, 'turn_ended');
    assert.equal(rSess.endEv.outcome, 'failed');
    assert.equal(rSess.endEv.failure?.kind, 'session_lost');
    assert.equal(rSess.endEv.failure?.retryable, false);
    assert.equal(rSess.endEv.failure?.needsHandoff, true);
  });
});

describe('drivers/agy-stream-json: pure helpers, isolated HOME, and refused options', () => {
  it('builds args, normalizes warm-cache usage, parses Claude/agy envelopes, and enforces guardrails', () => {
    assert.deepEqual(
      buildAgyCliArgs({
        resumeSessionId: 'sess-42',
        model: 'agy-cli/gemini-2.5-pro',
        effort: 'xhigh',
        permissionMode: 'auto',
      }),
      [
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--resume', 'sess-42',
        '--model', 'gemini-2.5-pro',
        '--effort', 'xhigh',
        '--mode', 'auto',
        '--dangerously-skip-permissions',
      ],
    );
    // Pinned-effort agy models (e.g. gemini-4-carbon-high, claude-opus-5-5-high) must omit --effort so agy CLI never rejects conflicting flags
    assert.deepEqual(
      buildAgyCliArgs({
        model: 'agy-cli/gemini-4-carbon-high',
        effort: 'low',
        permissionMode: 'auto',
      }),
      [
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--model', 'gemini-4-carbon-high',
        '--mode', 'auto',
        '--dangerously-skip-permissions',
      ],
    );
    assert.deepEqual(
      buildAgyCliArgs({
        model: 'agy-cli/gemini-4-neon',
        effort: 'xhigh',
        permissionMode: 'auto',
      }),
      [
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--model', 'gemini-4-neon',
        '--effort', 'xhigh',
        '--mode', 'auto',
        '--dangerously-skip-permissions',
      ],
    );
    assert.equal(
      buildAgyCliArgs({
        baseArgs: ['--model', 'gemini-4-neon-high', '--effort', 'high', '--output-format', 'stream-json'],
        model: 'agy-cli/gemini-4-neon-high',
        effort: 'xhigh',
      }).includes('--effort'),
      false,
    );
    assert.throws(
      () => buildAgyCliArgs({ extraArgs: ['--agent', 'custom'] }),
      /Forbidden agy flag "--agent"/,
    );

    // Warm-cache contextTokens calculation vs explicit context_tokens
    const warm = normalizeAgyUsage({
      prompt_token_count: 120,
      candidates_token_count: 45,
      cached_content_token_count: 2048,
      cache_creation_input_tokens: 64,
      thoughtTokens: 16,
      total_cost_usd: 0.05,
    });
    assert.deepEqual(warm, {
      inputTokens: 120,
      outputTokens: 45,
      thinkingTokens: 16,
      cacheReadTokens: 2048,
      cacheWriteTokens: 64,
      totalTokens: 2293,
      contextTokens: 2232,
      costCents: 5,
    });

    const explicit = normalizeAgyUsage({ input_tokens: 50, output_tokens: 10, context_tokens: 999 });
    assert.equal(explicit?.contextTokens, 999);

    // Claude-style assistant + user tool_result parsing
    const assistantParsed = parseAgyStreamLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'thinking', thinking: 'Checking file' },
            { type: 'tool_use', id: 'tu-1', name: 'edit_file', input: { file_path: 'a.ts' } },
            { type: 'text', text: 'Updated a.ts' },
          ],
          usage: { input_tokens: 30, output_tokens: 12, cache_read_input_tokens: 100 },
        },
      }),
    );
    assert.deepEqual(
      assistantParsed.events.map((e) => e.type),
      ['thinking_delta', 'tool_started', 'text_delta', 'usage_updated'],
    );
    const userParsed = parseAgyStreamLine(
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok', is_error: false }] },
      }),
    );
    assert.equal(userParsed.events[0].type, 'tool_ended');
    assert.equal(userParsed.events[0].callId, 'tu-1');
  });

  it('seeds ephemeral isolated HOME when requested, injects HOME env, and refuses unsupported options', async () => {
    const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-agy-home-'));
    const seedDir = path.join(tmpBase, 'seed');
    const ephRoot = path.join(tmpBase, 'ephemeral');
    await fsp.mkdir(seedDir, { recursive: true });
    await fsp.writeFile(path.join(seedDir, 'prefs.json'), '{"ok":true}', 'utf8');

    const observedEnv: NodeJS.ProcessEnv[] = [];
    const inner = new LocalProcessSpawner();
    const spySpawner: ProcessSpawner = {
      kind: 'local',
      spawn(req) {
        observedEnv.push(req.env);
        return inner.spawn(req);
      },
    };

    try {
      const driver = new AgyStreamJsonDriver({
        bin: process.execPath,
        baseArgs: [
          '-e',
          `process.stdin.resume(); process.stdout.write(JSON.stringify({ event: 'result', result: { response: process.env.HOME || '' } }) + '\\n'); process.exit(0);`,
        ],
        spawner: spySpawner,
      });

      // Fail-closed refused options
      await assert.rejects(
        () => driver.open({ cwd: REPO_ROOT, fork: true }),
        (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'fork',
      );
      await assert.rejects(
        () => driver.open({ cwd: REPO_ROOT, systemPrompt: 'nope' }),
        (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'systemPrompt',
      );
      await assert.rejects(
        () => driver.open({ cwd: REPO_ROOT, permissionMode: 'full_access', maxRuntimeMode: 'supervised' }),
        (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'nativePermissions',
      );

      // Ephemeral HOME isolation
      const spi = await driver.open({
        cwd: REPO_ROOT,
        homeIsolation: { mode: 'ephemeral', seedHomeDir: seedDir, ephemeralRootDir: ephRoot },
      });
      const session = createHarnessSession(spi, { cwd: REPO_ROOT });
      const done = waitForEvent(session, (e) => e.type === 'turn_ended');
      await session.deliver({ text: 'check home' });
      await done;

      const isolatedHome = observedEnv[0]?.HOME;
      assert.ok(isolatedHome && isolatedHome.startsWith(fs.realpathSync.native(ephRoot)));
      assert.equal(fs.existsSync(path.join(isolatedHome, 'prefs.json')), true);

      await session.dispose();
      assert.equal(fs.existsSync(isolatedHome), false, 'ephemeral HOME must be removed on dispose()');
    } finally {
      await fsp.rm(tmpBase, { recursive: true, force: true });
    }
  });

  it('preserves latest step_update contextTokens instead of cumulative multi-step result sum when total_cost_usd arrives', async () => {
    const frames = [
      { event: 'init', session_id: 'sess-multistep-1', model: 'mock-pro' },
      { event: 'step_update', step_update: { step_type: 'thinking', text_delta: 'Step 1', usage: { input_tokens: 1_000, output_tokens: 50, cache_read_tokens: 40_000 } } },
      { event: 'step_update', step_update: { step_type: 'thinking', text_delta: 'Step 2', usage: { input_tokens: 1_500, output_tokens: 75, cache_read_tokens: 42_000 } } },
      { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Done!', usage: { input_tokens: 2_000, output_tokens: 100, cache_read_tokens: 45_000 } } },
      {
        event: 'result',
        result: {
          response: 'Done!',
          usage: { input_tokens: 4_500, output_tokens: 225, cache_read_tokens: 127_000 },
          total_cost_usd: 0.05,
        },
      },
    ];
    const emitScript = `process.stdin.resume(); for (const f of ${JSON.stringify(frames)}) { process.stdout.write(JSON.stringify(f) + '\\n'); } process.exit(0);`;

    const driver = new AgyStreamJsonDriver({
      bin: process.execPath,
      baseArgs: ['-e', emitScript, '--'],
      contextWindow: 200_000,
    });
    const session = createHarnessSession(await driver.open({ cwd: REPO_ROOT }), { cwd: REPO_ROOT });
    try {
      const done = waitForEvent(session, (e) => e.type === 'turn_ended');
      await session.deliver({ inputId: 'multi-step-1', text: 'run 3 steps' });
      const endEv = await done;
      assert.equal(endEv.type, 'turn_ended');
      assert.equal(endEv.outcome, 'completed');

      const rootUsage = session.usage().value.root;
      assert.equal(rootUsage.inputTokens, 4_500);
      assert.equal(rootUsage.outputTokens, 225);
      assert.equal(rootUsage.cacheReadTokens, 127_000);
      assert.equal(rootUsage.costCents, 5);
      // Must remain the latest step's context size (2_000 + 45_000 = 47_000), NOT the 3-step cumulative sum (131_500)!
      assert.equal(rootUsage.contextTokens, 47_000);
      assert.deepEqual(session.contextUsage().value, { used: 47_000, window: 200_000 });
    } finally {
      await session.dispose();
    }
  });
});

describe('drivers/mock-driver: MockHarnessDriver', () => {
  it('supports scripted turns, tools, usage, multi-turn resume, cancel, queue/withdraw, and mock/* detection', async () => {
    assert.equal(isMockDriverRequested({ model: 'mock/fast' }), true);
    assert.equal(isMockDriverRequested({ env: { LEAF_TEST_FORCE_DRIVER: 'mock' } }), true);
    assert.equal(isMockDriverRequested({ env: { LEAF_MODEL_PROVIDER: 'mock' } }), false);
    assert.equal(isMockDriverRequested({ model: 'agy/pro', env: {} }), false);

    const driver = new MockHarnessDriver({
      scripts: [
        {
          thinking: 'Planning step 1',
          toolCalls: [{ callId: 'mc-1', toolName: 'read_file', input: { path: 'x' }, output: 'contents' }],
          chunks: ['Hello ', 'from mock!'],
          usage: { inputTokens: 40, outputTokens: 20, cacheReadTokens: 100, cacheWriteTokens: 10 },
        },
        {
          text: 'Resumed turn 2 response.',
        },
        {
          delayMs: 2_000,
          text: 'Should be cancelled before finishing',
        },
      ],
    });

    const install = await driver.probe();
    assert.equal(install.available, true);
    assert.equal(install.transport, 'in-process');

    const spi1 = await driver.open({ cwd: REPO_ROOT, model: 'mock/test' });
    const sess1 = createHarnessSession(spi1, { cwd: REPO_ROOT });
    const done1 = waitForEvent(sess1, (e) => e.type === 'turn_ended');
    await sess1.deliver({ inputId: 'm1', text: 'first prompt' });
    const end1 = await done1;
    assert.equal(end1.type, 'turn_ended');
    assert.equal(end1.outcome, 'completed');
    assert.equal(sess1.foldedState().value.finalText, 'Hello from mock!');
    assert.equal(sess1.foldedState().value.completedToolsCount, 1);
    assert.equal(sess1.usage().value.root.contextTokens, 150);
    const sid = sess1.externalSessionId!;
    assert.ok(sid.startsWith('mock-sess-'));
    await sess1.dispose();

    // Resume existing mock session ID
    const spi2 = await driver.open({ cwd: REPO_ROOT, sessionId: sid, model: 'mock/test' });
    const sess2 = createHarnessSession(spi2, { cwd: REPO_ROOT });
    assert.equal(sess2.foldedState().value.resumed, true);
    const done2 = waitForEvent(sess2, (e) => e.type === 'turn_ended');
    await sess2.deliver({ inputId: 'm2', text: 'second prompt' });
    await done2;
    assert.equal(sess2.foldedState().value.finalText, 'Resumed turn 2 response.');

    // Cancel slow turn 3 + withdraw queued item
    const beforeTurn3Seq = sess2.status().seq;
    const done3 = waitForEvent(sess2, (e) => e.type === 'turn_ended' && e.seq > beforeTurn3Seq);
    await sess2.deliver({ inputId: 'm3', text: 'slow turn' });
    const q = await sess2.deliver({ inputId: 'm4', text: 'queued turn', when: 'after_turn' });
    assert.deepEqual(q, { landed: 'queued', inputId: 'm4' });
    const w = await sess2.withdraw('m4');
    assert.equal(w.ok, true);

    await sess2.abort('stop');
    const end3 = await done3;
    assert.equal(end3.type, 'turn_ended');
    assert.equal(end3.outcome, 'cancelled');
    await sess2.dispose();
  });
});

describe('drivers/registry: HarnessDriverRegistry', () => {
  it('resolves built-in aliases, mock/* & env overrides, dynamic drivers, and lists capabilities', async () => {
    const registry = createHarnessDriverRegistry({
      agy: { bin: process.execPath },
    });

    assert.equal(registry.resolve('agy')?.id, 'oar-agy');
    assert.equal(registry.resolve('agy-stream-json')?.id, 'agy-stream-json');
    assert.equal(registry.resolve('agy-cli')?.id, 'oar-agy');
    assert.equal(registry.resolve('mock')?.id, 'mock');
    assert.equal(registry.resolve('mock/echo')?.id, 'mock');
    assert.equal(registry.resolve({ model: 'mock/v1', env: {} })?.id, 'mock');
    assert.equal(registry.resolve({ model: 'mock/fast', env: {} })?.id, 'mock');
    assert.equal(registry.resolve({ env: { LEAF_TEST_FORCE_DRIVER: 'mock' } })?.id, 'mock');
    assert.equal(registry.resolve({ env: { LEAF_MODEL_PROVIDER: 'mock' } })?.id, 'oar-agy');
    assert.equal(
      registry.resolve({ env: { LEAF_HARNESS_DRIVER: 'agy-stream-json' } })?.id,
      'agy-stream-json',
    );
    assert.equal(
      registry.resolve({ model: 'agy-stream-json/gemini-4-neon', env: {} })?.id,
      'agy-stream-json',
    );
    assert.equal(
      registry.resolve({ model: 'agy/gemini-4-neon', env: { LEAF_HARNESS_DRIVER: 'agy-stream-json' } })?.id,
      'agy-stream-json',
    );
    assert.equal(
      registry.resolve({ model: 'agy-cli/gemini-4-neon', env: { LEAF_HARNESS_DRIVER: 'agy-stream-json' } })?.id,
      'agy-stream-json',
    );
    assert.equal(
      registry.resolve({ model: 'oar-agy/gemini-4-neon', env: { LEAF_HARNESS_DRIVER: 'agy-stream-json' } })?.id,
      'oar-agy',
    );
    assert.equal(
      registry.resolve({ env: { LEAF_HARNESS_DRIVER: 'codex', LEAF_MODEL_PROVIDER: 'mock' } })?.id,
      'oar-codex',
    );
    assert.equal(
      registry.resolve({ model: 'agy-cli/gemini-4-neon', env: { LEAF_MODEL_PROVIDER: 'mock' } })?.id,
      'oar-agy',
    );
    assert.equal(
      registry.resolve({ model: 'agy/pro', env: { LEAF_MODEL_PROVIDER: 'mock' } })?.id,
      'oar-agy',
    );
    assert.equal(
      registry.resolve({ model: 'codex/gpt-5', env: { LEAF_MODEL_PROVIDER: 'mock' } })?.id,
      'oar-codex',
    );
    assert.equal(
      registry.resolve({ model: 'claude/claude-opus-4-6', env: { LEAF_MODEL_PROVIDER: 'mock' } })?.id,
      'oar-claude',
    );
    assert.equal(
      registry.resolve({ model: 'opencode/gpt-5', env: { LEAF_MODEL_PROVIDER: 'mock' } })?.id,
      'oar-opencode',
    );
    assert.equal(registry.resolve({ model: 'agy/default', env: {} })?.id, 'oar-agy');
    assert.throws(() => registry.require('nonexistent'), /Unknown harness driver/);

    // Dynamically register a custom driver with an alias
    const customDriver: HarnessDriver = {
      id: 'custom-driver',
      transport: 'stdio',
      continuationKey: 'custom',
      async probe(): Promise<DriverInstallation> {
        return { driverId: 'custom-driver', transport: 'stdio', available: true, binPath: '/usr/bin/custom' };
      },
      capabilities(): HarnessCapabilities {
        return AGY_STREAM_JSON_CAPABILITIES;
      },
      async open() {
        throw new Error('not invoked in registry test');
      },
    };
    registry.register(customDriver, { aliases: ['custom-alias'] });
    assert.equal(registry.resolve('custom-driver')?.id, 'custom-driver');
    assert.equal(registry.resolve('custom-alias')?.id, 'custom-driver');
    assert.deepEqual((await registry.describe('custom-driver'))?.aliases, ['custom-alias']);

    const caps = (
      await Promise.all(registry.list().map((driver) => registry.describe(driver.id, process.env)))
    ).filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
    assert.equal(caps.length, 11);
    assert.ok(caps.some((c) => c.driverId === 'oar-claude'));
    assert.ok(caps.some((c) => c.driverId === 'oar-codex'));
    assert.ok(caps.some((c) => c.driverId === 'oar-agy'));
    assert.ok(caps.some((c) => c.driverId === 'oar-opencode'));
    assert.ok(caps.some((c) => c.driverId === 'oar-devin'));
    assert.ok(caps.some((c) => c.driverId === 'oar-kimi'));
    assert.ok(caps.some((c) => c.driverId === 'oar-pi'));
    assert.ok(caps.some((c) => c.driverId === 'cli-custom'));
    const agyEntry = caps.find((c) => c.driverId === 'agy-stream-json');
    assert.ok(agyEntry);
    assert.equal(agyEntry.installation.available, true);
    assert.equal(agyEntry.capabilities.supportsResume, true);

    assert.equal(registry.unregister('custom-alias'), true);
    assert.equal(registry.has('custom-driver'), false);
    assert.equal(registry.has('custom-alias'), false);
  });
});
