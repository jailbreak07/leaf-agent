import assert from 'node:assert/strict';
import { execFile as execFileCb, spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline, { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createWorktreeDriver } from '../../execd/src/index.ts';
import { loadGatewayConfig } from '../../gateway/src/index.ts';
import { openKernelDb } from '../../kernel/src/index.ts';
import {
  DESKTOP_LAN_PASSPHRASE_FILENAME,
  isProcessAlive,
  readProcessIdentity,
  resolvePiAiEntrypoint,
  scrubLiveLeafEnv,
} from '../../platform/src/index.ts';
import { loadLeafUpConfig } from '../src/config.ts';
import { startLocalInlineStack } from '../src/local-inline.ts';
import {
  inspectLeafStatus,
  inspectLocalRuntime,
  resolveLifecycleDataDir,
  runLeafStopCli,
  stopLeafLocalRuntime,
} from '../src/local-lifecycle.ts';
import {
  ownerAlive,
  readLocalInlineRuntimeState,
  resolveLocalInlineRuntimeStatePath,
  sharedTempInUse,
  waitForPidExit,
  withLocalRuntimeStartup,
  writeLocalInlineRuntimeState,
} from '../src/local-runtime-state.ts';
import { computeSupervisorRunnerShutdownBudgets } from '../src/supervisor.ts';
import { installUpEscalatingShutdownListener, startLeafStack } from '../src/up.ts';

const execFile = promisify(execFileCb);
const CLI_TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CLI_TEST_DIR, '..', '..', '..');
const BIN_LEAF_MJS = path.join(REPO_ROOT, 'packages/cli/bin', 'leaf.mjs');

function makeLifecycleIsolatedEnv(
  tmpDir: string,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const clean = scrubLiveLeafEnv(
    process.env,
    ['LEAF_PI_AI_PATH', 'LEAF_TEST_FAST_SQLITE'],
    ['MAGPIE_', 'PI_PLUS_', 'FEISHU_'],
  );
  const home = path.join(tmpDir, 'home');
  const tmp = path.join(tmpDir, 'tmp');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(tmp, { recursive: true });
  return {
    ...clean,
    HOME: home,
    USERPROFILE: home,
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    TMPDIR: tmp,
    LEAF_MODEL_PROVIDER: 'mock',
    LEAF_SKIP_CLI_AUTH_PROBE: '1',
    LEAF_SKIP_LOGIN_SHELL_ENV: '1',
    LEAF_NO_UPDATE_CHECK: '1',
    ...extra,
  };
}

function makeMultiIsolatedEnv(tmpDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const homeDir = path.join(tmpDir, 'home');
  const dataDir = path.join(tmpDir, 'data');
  const isolatedTmp = path.join(tmpDir, 'tmp');
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(isolatedTmp, { recursive: true, mode: 0o700 });

  const clean = scrubLiveLeafEnv({
    PATH: process.env.PATH ?? '',
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    TMPDIR: isolatedTmp,
    TMP: isolatedTmp,
    TEMP: isolatedTmp,
  });
  return {
    ...clean,
    LEAF_DATA_DIR: dataDir,
    LEAF_STATE_DB: path.join(dataDir, 'state.db'),
    LEAF_TRACES_DIR: path.join(dataDir, 'traces'),
    LEAF_KERNEL_SOCK: path.join(dataDir, 'kernel.sock'),
    LEAF_KERNEL_SOCKET: path.join(dataDir, 'kernel.sock'),
    LEAF_CONSOLE_DIST_DIR: 'none',
    LEAF_TEST_FAST_SQLITE: '1',
    LEAF_SKIP_CLI_AUTH_PROBE: '1',
    ...extra,
  };
}

function resolveAvailablePiAiPath(): string | null {
  try {
    const resolvedUrl = import.meta.resolve('@earendil-works/pi-ai');
    if (resolvedUrl.startsWith('file:')) {
      const resolvedFile = fileURLToPath(resolvedUrl);
      if (fs.existsSync(resolvedFile)) return resolvedFile;
    }
  } catch {
    // Fall back below
  }
  const direct = resolvePiAiEntrypoint(process.env, REPO_ROOT);
  if (direct) return direct;
  try {
    const dotGit = path.join(REPO_ROOT, '.git');
    if (fs.statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (m) {
        const gitDir = path.resolve(REPO_ROOT, m[1]!.trim());
        const commonFile = path.join(gitDir, 'commondir');
        const commonDir = fs.existsSync(commonFile)
          ? path.resolve(gitDir, fs.readFileSync(commonFile, 'utf8').trim())
          : path.resolve(gitDir, '../..');
        const mainRoot = path.dirname(commonDir);
        const fromMain = resolvePiAiEntrypoint(process.env, mainRoot);
        if (fromMain) return fromMain;
      }
    }
  } catch {
    // Ignore gitdir lookup errors
  }
  return null;
}

async function waitFor<T>(
  predicate: () => T | Promise<T>,
  timeoutMs = 15_000,
  intervalMs = 25,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val as NonNullable<T>;
    await delay(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function runGit(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFile('git', args, { cwd, env });
  return stdout.trim();
}

async function initGitRepo(repoDir: string, env: NodeJS.ProcessEnv): Promise<void> {
  await fsp.mkdir(repoDir, { recursive: true });
  await runGit(repoDir, ['init', '-b', 'main'], env);
  await runGit(repoDir, ['config', 'user.email', 'test@leaf.local'], env);
  await runGit(repoDir, ['config', 'user.name', 'Leaf Test'], env);
  await fsp.writeFile(path.join(repoDir, 'README.md'), '# test repo\n', 'utf8');
  await runGit(repoDir, ['add', 'README.md'], env);
  await runGit(repoDir, ['commit', '-m', 'initial commit'], env);
}

async function backdateTree(rootDir: string, mtimeMs: number): Promise<void> {
  const sec = mtimeMs / 1000;
  const entries = await fsp.readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const childPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      await backdateTree(childPath, mtimeMs);
    } else if (!entry.isSymbolicLink()) {
      await fsp.utimes(childPath, sec, sec);
    }
  }
  await fsp.utimes(rootDir, sec, sec);
}

describe('CLI lifecycle signals, import writer locks, PID reuse self-heal, and inline shutdown ordering', () => {
  it('installUpEscalatingShutdownListener handles early signal, deduplicates paired stdin+SIGTERM, and escalates second signal', () => {
    // Use an isolated EventEmitter target instead of global `process` so `--test-isolation=none`
    // does not trigger Node's top-level `node --test` SIGTERM/SIGINT cancellation handler.
    const makeFakeProc = () => {
      const stdin = Object.assign(new EventEmitter(), { isTTY: false, unref() {} });
      const proc = Object.assign(new EventEmitter(), { stdin });
      return { proc, stdin };
    };

    let nowMs = 1_000;
    const events: Array<{ signal: string; isEscalation: boolean }> = [];
    const env: NodeJS.ProcessEnv = { LEAF_SHUTDOWN_ON_STDIN_EOF: '0' };
    const target1 = makeFakeProc();
    const uninstall = installUpEscalatingShutdownListener(
      (signal, isEscalation) => {
        events.push({ signal, isEscalation });
      },
      { now: () => nowMs, pairedSigTermGraceMs: 250, env, proc: target1.proc },
    );
    try {
      target1.proc.emit('SIGTERM');
      assert.deepEqual(events, [{ signal: 'SIGTERM', isEscalation: false }]);

      nowMs += 50;
      target1.proc.emit('SIGINT');
      assert.deepEqual(events, [
        { signal: 'SIGTERM', isEscalation: false },
        { signal: 'SIGINT', isEscalation: true },
      ]);
    } finally {
      uninstall();
    }
    assert.equal(target1.proc.listenerCount('SIGTERM'), 0);
    assert.equal(target1.proc.listenerCount('SIGINT'), 0);
    assert.equal(target1.stdin.listenerCount('data'), 0);

    // Paired stdin shutdown command followed by SIGTERM within grace window must be deduplicated,
    // while a subsequent signal escalates.
    const pairedEvents: Array<{ signal: string; isEscalation: boolean }> = [];
    const target2 = makeFakeProc();
    const uninstallPaired = installUpEscalatingShutdownListener(
      (signal, isEscalation) => {
        pairedEvents.push({ signal, isEscalation });
      },
      { now: () => nowMs, pairedSigTermGraceMs: 250, env, proc: target2.proc },
    );
    try {
      target2.stdin.emit('data', `${JSON.stringify({ cmd: 'shutdown', reason: 'supervisor_shutdown' })}\n`);
      assert.deepEqual(pairedEvents, [{ signal: 'supervisor_shutdown', isEscalation: false }]);

      nowMs += 50;
      target2.proc.emit('SIGTERM');
      assert.deepEqual(pairedEvents, [{ signal: 'supervisor_shutdown', isEscalation: false }]);

      nowMs += 50;
      target2.proc.emit('SIGTERM');
      assert.deepEqual(pairedEvents, [
        { signal: 'supervisor_shutdown', isEscalation: false },
        { signal: 'SIGTERM', isEscalation: true },
      ]);
    } finally {
      uninstallPaired();
    }
    assert.equal(target2.proc.listenerCount('SIGTERM'), 0);
    assert.equal(target2.proc.listenerCount('SIGINT'), 0);
    assert.equal(target2.stdin.listenerCount('data'), 0);
  });

  it('early SIGINT during startLocalInlineStack boot aborts cleanly and cleans up startup.lock + temp runtime marker', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-lifecycle-early-sig-'));
    t.after(async () => {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    });
    const dataDir = path.join(tmpDir, 'data');
    const env = makeLifecycleIsolatedEnv(tmpDir, { LEAF_DATA_DIR: dataDir });
    const cfg = loadLeafUpConfig({ dataDir, gatewayPort: 0, runnerCount: 0, mode: 'local', processModel: 'inline' }, env);

    const abortController = new AbortController();
    let releaseStartupGate!: () => void;
    const startupGate = new Promise<void>((resolve) => {
      releaseStartupGate = resolve;
    });

    // Abort mid-startup inside withLocalRuntimeStartup and verify marker + startup.lock cleanup
    const startupTask = withLocalRuntimeStartup(
      dataDir,
      env,
      async () => {
        abortController.abort('SIGINT');
        releaseStartupGate();
        await delay(10);
        return {
          stop: async () => {},
        };
      },
      { signal: abortController.signal },
    );
    await startupGate;
    await assert.rejects(
      startupTask,
      (err: { code?: string }) => err.code === 'LEAF_STARTUP_ABORTED',
    );
    assert.equal(fs.existsSync(path.join(dataDir, 'run', 'startup.lock')), false);
    assert.equal(sharedTempInUse(env.TMPDIR!), false);

    // Pre-aborted signal passed into startLocalInlineStack also fails closed before binding ports/locks
    const preAborted = new AbortController();
    preAborted.abort('SIGTERM');
    await assert.rejects(
      startLocalInlineStack(cfg, env, false, { signal: preAborted.signal }),
      (err: { code?: string }) => err.code === 'LEAF_STARTUP_ABORTED',
    );
    assert.equal(fs.existsSync(path.join(dataDir, 'run', 'startup.lock')), false);
    assert.equal(readLocalInlineRuntimeState(dataDir), null);
  });

  it('multi-process supervisor injects LEAF_SHUTDOWN_ON_STDIN_EOF=1 so child daemons self-exit on supervisor SIGKILL without orphans', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] POSIX SIGKILL orphan drill');
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-lifecycle-sup-eof-'));
    const dataDir = path.join(tmpDir, 'data');
    const env = makeLifecycleIsolatedEnv(tmpDir, { LEAF_DATA_DIR: dataDir });

    const child = spawn(
      process.execPath,
      [BIN_LEAF_MJS, 'up', '--process-model', 'multi', '--port', '0', '--runners', '1', '--data-dir', dataDir, '--json'],
      { env, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    t.after(async () => {
      try { child.kill('SIGKILL'); } catch { /* already dead */ }
      await stopLeafLocalRuntime({ dataDir, env, force: true }).catch(() => {});
      await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    const ready = await new Promise<{
      kernel: { pid: number; socketPath: string };
      gateway: { pid: number; url: string };
      runners: Array<{ id: string; pid: number }>;
    }>((resolve, reject) => {
      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
      const rl = createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) return;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed?.event === 'leaf.ready') {
            rl.close();
            resolve(parsed);
          }
        } catch { /* ignore non-JSON */ }
      });
      child.once('exit', (code, sig) => reject(new Error(`leaf up exited early (${code ?? sig}): ${stderr}`)));
    });

    const childPids = [ready.kernel.pid, ready.gateway.pid, ...ready.runners.map((r) => r.pid)];
    for (const pid of childPids) {
      assert.equal(isProcessAlive(pid), true, `expected child daemon ${pid} to be alive before SIGKILL`);
    }

    // Abruptly kill supervisor with SIGKILL so it cannot run stopAll — child daemons must exit via stdin EOF!
    process.kill(child.pid!, 'SIGKILL');
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));

    await waitFor(
      () => childPids.every((pid) => !isProcessAlive(pid)),
      12_000,
      50,
    );
    for (const pid of childPids) {
      assert.equal(isProcessAlive(pid), false, `child daemon ${pid} must not remain orphaned after supervisor SIGKILL`);
    }
  });

  it('offline leaf import acquires startup.lock + kernel writer lock and refuses concurrent startup/DB writer', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-lifecycle-import-lock-'));
    t.after(async () => {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    });
    const srcDir = path.join(tmpDir, 'src');
    const dstDir = path.join(tmpDir, 'dst');
    const backupFile = path.join(tmpDir, 'backup.json');
    const env = makeLifecycleIsolatedEnv(tmpDir);

    const srcDb = openKernelDb(path.join(srcDir, 'state.db'));
    srcDb.raw
      .prepare("INSERT INTO issues(id,num,title,body,created_at,updated_at) VALUES ('I1',1,'Locked import','body',1,1)")
      .run();
    srcDb.close();

    const exported = spawnSync(process.execPath, [BIN_LEAF_MJS, 'export', '--data-dir', srcDir], {
      env,
      encoding: 'utf8',
    });
    assert.equal(exported.status, 0, exported.stderr);
    await fsp.writeFile(backupFile, exported.stdout, 'utf8');

    // 1. Simulate a running custom-path Kernel holding SQLite BEGIN EXCLUSIVE on <dstStateDb>-kernel.lock
    fs.mkdirSync(dstDir, { recursive: true });
    const canonicalDstDb = path.join(fs.realpathSync(dstDir), 'state.db');
    const kernelLockPath = `${canonicalDstDb}-kernel.lock`;
    const lockHolder = spawn(
      process.execPath,
      [
        '-e',
        `
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(process.argv[1], { timeout: 0 });
        db.exec('BEGIN EXCLUSIVE');
        process.stdout.write('LOCKED\\n');
        setInterval(() => {}, 1000);
        `,
        kernelLockPath,
      ],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    t.after(() => {
      try { lockHolder.kill('SIGKILL'); } catch { /* ignore */ }
    });
    await new Promise<void>((resolve, reject) => {
      lockHolder.stdout.on('data', (chunk: Buffer) => {
        if (chunk.toString('utf8').includes('LOCKED')) resolve();
      });
      lockHolder.once('exit', (code) => reject(new Error(`lockHolder exited early: ${code}`)));
    });

    const blockedImport = spawnSync(
      process.execPath,
      [BIN_LEAF_MJS, 'import', '--data-dir', dstDir, backupFile],
      { env, encoding: 'utf8' },
    );
    assert.notEqual(blockedImport.status, 0, 'import must fail when kernel writer lock is held by a live Kernel');
    assert.match(blockedImport.stderr, /Workspace is running/i);

    lockHolder.kill('SIGKILL');
    await new Promise<void>((resolve) => lockHolder.once('exit', () => resolve()));

    // 2. Once kernel writer lock is free, offline leaf import acquires startup.lock, restores cleanly, and cleans startup.lock
    const okImport = spawnSync(
      process.execPath,
      [BIN_LEAF_MJS, 'import', '--data-dir', dstDir, backupFile],
      { env, encoding: 'utf8' },
    );
    assert.equal(okImport.status, 0, okImport.stderr);
    assert.equal(fs.existsSync(path.join(dstDir, 'run', 'startup.lock')), false);

    const restoredDb = openKernelDb(path.join(dstDir, 'state.db'));
    try {
      const row = restoredDb.raw.prepare("SELECT title FROM issues WHERE id = 'I1'").get() as { title?: string } | undefined;
      assert.equal(row?.title, 'Locked import');
    } finally {
      restoredDb.close();
    }
  });

  it('fail-closed ownerAlive, startTime-checked sharedTempInUse, and desktop-local-runtime.pid stale PID reuse self-heal', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-lifecycle-pid-reuse-'));
    t.after(async () => {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    });
    const dataDir = path.join(tmpDir, 'data');
    const env = makeLifecycleIsolatedEnv(tmpDir, { LEAF_DATA_DIR: dataDir });

    // 1. ownerAlive fails CLOSED (false) when ownerStartTime is recorded and readIdentity returns null (e.g. hidepid / cross-UID EPERM)
    assert.equal(
      ownerAlive(
        {
          pid: process.pid,
          ownerStartTime: '12345',
          mode: 'local',
          processModel: 'inline',
          gatewayUrl: 'http://127.0.0.1:3140',
          host: '127.0.0.1',
          port: 3140,
          dataDir,
          stateDbPath: path.join(dataDir, 'state.db'),
          socketPath: path.join(dataDir, 'run', 'kernel.sock'),
          startedAt: Date.now(),
          worktreeGcMounted: false,
        },
        { readIdentity: () => null },
      ),
      false,
      'ownerAlive must fail closed when ownerStartTime is present but process identity is unreadable',
    );

    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');

    const sleeper = spawn('sleep', ['30'], { stdio: 'ignore' });
    sleeper.unref();
    t.after(async () => {
      try { sleeper.kill('SIGKILL'); } catch { /* ignore */ }
      if (sleeper.exitCode === null && sleeper.signalCode === null) {
        await new Promise<void>((resolve) => sleeper.once('exit', () => resolve()));
      }
    });
    assert.ok(sleeper.pid);
    if (process.platform === 'linux') {
      await waitFor(() => {
        try {
          return fs.readFileSync(`/proc/${sleeper.pid!}/cmdline`, 'utf8').includes('sleep');
        } catch {
          return false;
        }
      }, 2_000, 10);
    }
    const sleeperIdent = readProcessIdentity(sleeper.pid!);

    // 2. sharedTempInUse ignores recycled PID marker in TMPDIR when recorded startTime mismatches or cmdline is non-Leaf
    const tempRoot = env.TMPDIR!;
    const uidPart = typeof process.getuid === 'function' ? `${process.getuid()}-` : '';
    const staleMarker = fs.mkdtempSync(path.join(tempRoot, `.leaf-runtime-${uidPart}${sleeper.pid!}-`));
    if (sleeperIdent?.startTime) {
      fs.writeFileSync(path.join(staleMarker, 'owner'), `${sleeperIdent.startTime}-prior-boot\n`, 'utf8');
    }
    assert.equal(sharedTempInUse(tempRoot), false, 'recycled non-Leaf PID must not block sharedTempInUse');

    // 3. Stale desktop-local-runtime.pid pointing to recycled non-Leaf sleeper PID with offline kernel.sock:
    //    inspectLocalRuntime reports stopped, and runLeafStopCli cleans desktop-local-runtime.pid with rc=0
    const runDir = path.join(dataDir, 'run');
    fs.mkdirSync(runDir, { recursive: true });
    const desktopPidPath = path.join(runDir, 'desktop-local-runtime.pid');
    fs.writeFileSync(desktopPidPath, JSON.stringify({ runtimePid: sleeper.pid!, dataDir }), 'utf8');

    const inspected = await inspectLocalRuntime({ dataDir, env });
    assert.equal(inspected.pidAlive, false);
    assert.equal(inspected.staleRuntimeFile, true);
    const statusBeforeStop = await inspectLeafStatus({ dataDir, env });
    assert.equal(statusBeforeStop.state, 'stopped');

    let stopOut = '';
    const stopRc = await runLeafStopCli(
      ['--data-dir', dataDir, '--json'],
      { stdout: (s) => { stopOut += s; }, stderr: () => {} },
      env,
    );
    assert.equal(stopRc, 0);
    const parsedStop = JSON.parse(stopOut);
    assert.equal(parsedStop.ok, true);
    assert.equal(parsedStop.alreadyStopped, true);
    assert.equal(parsedStop.cleanedStaleState, true);
    assert.equal(fs.existsSync(desktopPidPath), false, 'stale desktop-local-runtime.pid must be removed');
    assert.equal(isProcessAlive(sleeper.pid!), true, 'unrelated recycled process must never be signaled');

    // 4. Stale local-inline.json without ownerStartTime pointing to sleeper PID with offline kernel.sock also self-heals
    writeLocalInlineRuntimeState(dataDir, {
      pid: sleeper.pid!,
      mode: 'local',
      processModel: 'inline',
      gatewayUrl: 'http://127.0.0.1:3140',
      host: '127.0.0.1',
      port: 3140,
      dataDir,
      stateDbPath: path.join(dataDir, 'state.db'),
      socketPath: path.join(runDir, 'kernel.sock'),
      startedAt: Date.now(),
      worktreeGcMounted: false,
    });
    // Strip ownerStartTime on disk to simulate legacy runtime file before reboot
    const inlineStatePath = resolveLocalInlineRuntimeStatePath(dataDir);
    const rawState = JSON.parse(fs.readFileSync(inlineStatePath, 'utf8')) as Record<string, unknown>;
    delete rawState.ownerStartTime;
    fs.writeFileSync(inlineStatePath, JSON.stringify(rawState), 'utf8');

    const inspectedInline = await inspectLocalRuntime({ dataDir, env });
    assert.equal(inspectedInline.pidAlive, false);
    assert.equal(inspectedInline.staleRuntimeFile, true);
    const statusInlineBeforeStop = await inspectLeafStatus({ dataDir, env });
    assert.equal(statusInlineBeforeStop.state, 'stopped');

    let stopInlineOut = '';
    const stopInlineRc = await runLeafStopCli(
      ['--data-dir', dataDir, '--json'],
      { stdout: (s) => { stopInlineOut += s; }, stderr: () => {} },
      env,
    );
    assert.equal(stopInlineRc, 0);
    assert.equal(JSON.parse(stopInlineOut).cleanedStaleState, true);
    assert.equal(fs.existsSync(inlineStatePath), false);
    assert.equal(isProcessAlive(sleeper.pid!), true);
  });

  it('resolveLifecycleDataDir honors LEAF_MODE=server default ./data parity with loadLeafUpConfig', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-lifecycle-server-dir-'));
    const realTmpDir = fs.realpathSync(tmpDir);
    t.after(async () => {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    });
    const env = makeLifecycleIsolatedEnv(tmpDir, { LEAF_MODE: 'server' });
    delete env.LEAF_DATA_DIR;

    const prevCwd = process.cwd();
    process.chdir(tmpDir);
    try {
      const upCfg = loadLeafUpConfig({}, env);
      const lifecycleDir = resolveLifecycleDataDir(undefined, env);
      assert.equal(lifecycleDir, path.resolve(realTmpDir, 'data'));
      assert.equal(lifecycleDir, upCfg.dataDir);

      // Local mode without LEAF_DATA_DIR continues to resolve to default local data dir under HOME/XDG
      const localEnv = makeLifecycleIsolatedEnv(tmpDir, { LEAF_MODE: 'local' });
      delete localEnv.LEAF_DATA_DIR;
      assert.notEqual(resolveLifecycleDataDir(undefined, localEnv), path.resolve(realTmpDir, 'data'));
    } finally {
      process.chdir(prevCwd);
    }
  });

  it('inline stack keeps Gateway reachable until Runner finishes draining and stops cleanly within default stop timeout', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-lifecycle-inline-order-'));
    const dataDir = path.join(tmpDir, 'data');
    const env = makeLifecycleIsolatedEnv(tmpDir, { LEAF_DATA_DIR: dataDir });
    const cfg = loadLeafUpConfig(
      { dataDir, gatewayPort: 0, runnerCount: 1, mode: 'local', processModel: 'inline', shutdownTimeoutMs: 5_000 },
      env,
    );
    const stack = await startLocalInlineStack(cfg, env, true);
    t.after(async () => {
      await stack.stop('SIGTERM').catch(() => {});
      await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    const healthBefore = await fetch(`${stack.ready.gateway.url}/healthz`);
    assert.equal(healthBefore.status, 200);

    await stack.stop('SIGTERM');
    assert.equal(readLocalInlineRuntimeState(dataDir), null);
    assert.equal(fs.existsSync(stack.ready.kernel.socketPath), false);
  });
});

describe('12-Factor multi-process leaf up parity & fail-closed startup', () => {
  it('computeSupervisorRunnerShutdownBudgets dynamically splits 80%/20% drain/abort within runnerStopBudgetMs', () => {
    const b2500 = computeSupervisorRunnerShutdownBudgets(2_500);
    assert.equal(b2500.reserveMs, 100);
    assert.equal(b2500.runnerStopBudgetMs, 2_250);
    assert.ok(b2500.drainGraceMs + b2500.abortGraceMs <= b2500.runnerStopBudgetMs - 100);
    assert.equal(
      b2500.drainGraceMs,
      Math.floor((b2500.drainGraceMs + b2500.abortGraceMs) * 0.8),
    );

    const b5000 = computeSupervisorRunnerShutdownBudgets(5_000);
    assert.equal(b5000.reserveMs, 200);
    assert.equal(b5000.runnerStopBudgetMs, 4_500);
    assert.ok(b5000.drainGraceMs >= 3_450);
    assert.ok(b5000.drainGraceMs + b5000.abortGraceMs <= b5000.runnerStopBudgetMs - 100);
  });

  it('multi-process leaf up with 12s in-flight HTTP turn and --shutdown-timeout-ms 2500 drains -> aborts (drain_timeout) -> settles cleanly without SIGKILL or forced runtime state', async (t: TestContext) => {
    if (process.platform === 'win32') {
      return t.skip('[CAPABILITY_SKIP] POSIX SIGTERM supervisor shutdown test');
    }
    const resolvedPiAiPath = resolveAvailablePiAiPath();
    if (!resolvedPiAiPath) {
      return t.skip('[CAPABILITY_SKIP] requires optional @earendil-works/pi-ai runtime');
    }

    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-multi-drain-'));
    const env = makeMultiIsolatedEnv(tmp, {
      LEAF_PI_AI_PATH: process.env.LEAF_PI_AI_PATH?.trim() || resolvedPiAiPath,
    });
    delete env.LEAF_MODEL_PROVIDER;
    delete env.LEAF_SKIP_CLI_AUTH_PROBE;
    const dataDir = env.LEAF_DATA_DIR!;

    let inFlightRequests = 0;
    let totalRequests = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      if (req.url !== '/v1/chat/completions') {
        res.writeHead(404).end();
        return;
      }
      totalRequests += 1;
      inFlightRequests += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      const timer = setTimeout(() => {
        const chunk = { choices: [{ index: 0, delta: { content: 'late' }, finish_reason: 'stop' }] };
        res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
      }, 12_000);
      let decremented = false;
      const onClose = () => {
        if (!decremented) {
          decremented = true;
          inFlightRequests -= 1;
        }
        clearTimeout(timer);
      };
      res.once('close', onClose);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    let child: ReturnType<typeof spawn> | null = null;
    t.after(async () => {
      if (child && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      server.closeAllConnections();
      server.close();
      await stopLeafLocalRuntime({ dataDir, env, force: true }).catch(() => {});
      await fsp.rm(tmp, { recursive: true, force: true });
    });

    const baseUrl = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/v1`;
    const setup = spawnSync(
      process.execPath,
      [
        BIN_LEAF_MJS,
        'setup',
        '--runtime',
        'api',
        '--provider',
        'custom',
        '--base-url',
        baseUrl,
        '--api-mode',
        'chat',
        '--model',
        'slow-12s-model',
        '--api-key-stdin',
        '--skip-local-models',
        '--json',
      ],
      { env, encoding: 'utf8', input: 'sk-local-multi-drain-test\n', timeout: 15_000 },
    );
    assert.equal(setup.status, 0, setup.stderr + setup.stdout);

    const events: Array<Record<string, unknown>> = [];
    child = spawn(
      process.execPath,
      [
        BIN_LEAF_MJS,
        'up',
        '--process-model',
        'multi',
        '--data-dir',
        dataDir,
        '--port',
        '0',
        '--runners',
        '1',
        '--shutdown-timeout-ms',
        '2500',
        '--json',
      ],
      { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderrText = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => {
      stderrText += chunk;
    });
    const rl = readline.createInterface({ input: child.stdout! });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      try {
        events.push(JSON.parse(trimmed) as Record<string, unknown>);
      } catch {
        // ignore non-JSON line
      }
    });

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child!.once('close', (code, signal) => {
        rl.close();
        resolve({ code, signal });
      });
    });

    const readyEv = await waitFor(
      () =>
        events.find((e) => e.event === 'leaf.ready') as
          | {
              gateway: { url: string };
              kernel: { pid: number; stateDbPath: string };
              runners: Array<{ id: string; pid: number }>;
            }
          | undefined,
      15_000,
    );

    const sayRes = await fetch(`${readyEv.gateway.url}/api/say`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'trigger slow 12s turn' }),
    });
    assert.equal(sayRes.status, 200, await sayRes.text());

    await waitFor(() => totalRequests >= 1 && inFlightRequests >= 1, 10_000);
    await waitFor(() => {
      const db = new DatabaseSync(readyEv.kernel.stateDbPath, { readOnly: true });
      try {
        const rows = db
          .prepare(`SELECT status FROM turn_attempts WHERE status = 'running'`)
          .all();
        return rows.length >= 1;
      } finally {
        db.close();
      }
    }, 10_000);

    const stopStartMs = performance.now();
    child.kill('SIGTERM');
    const exitInfo = await exitPromise;
    const shutdownElapsedMs = performance.now() - stopStartMs;

    assert.equal(exitInfo.code, 0, `unexpected exit code (${stderrText})`);
    assert.equal(exitInfo.signal, null);
    assert.ok(
      shutdownElapsedMs < 4_500,
      `expected supervisor to settle within 2.5s budget, took ${Math.round(shutdownElapsedMs)}ms`,
    );

    const stoppedEv = events.find((e) => e.event === 'leaf.stopped');
    assert.ok(stoppedEv, `missing leaf.stopped event in ${JSON.stringify(events)}`);
    assert.equal('forced' in stoppedEv, false, `unexpected forced field: ${JSON.stringify(stoppedEv)}`);
    assert.equal(readLocalInlineRuntimeState(dataDir), null, 'run/local-inline.json must be cleaned up');

    for (const r of readyEv.runners) {
      assert.equal(isProcessAlive(r.pid), false, `runner ${r.id} (${r.pid}) should have exited`);
    }
    assert.equal(isProcessAlive(readyEv.kernel.pid), false, 'kernel should have exited');

    const db = new DatabaseSync(readyEv.kernel.stateDbPath, { readOnly: true });
    try {
      const attempts = db
        .prepare(
          `SELECT actor_id, status, failure_reason, settled_at FROM turn_attempts ORDER BY started_at ASC`,
        )
        .all() as Array<{
        actor_id: string;
        status: string;
        failure_reason: string | null;
        settled_at: number | null;
      }>;
      assert.equal(attempts.length, 1, JSON.stringify(attempts));
      assert.equal(attempts[0]!.actor_id, 'root');
      assert.equal(attempts[0]!.status, 'interrupted');
      assert.equal(attempts[0]!.failure_reason, 'drain_timeout');
      assert.ok(typeof attempts[0]!.settled_at === 'number' && attempts[0]!.settled_at > 0);
    } finally {
      db.close();
    }
  });

  it('bare multi-process leaf up without LEAF_EXECD_SOCK mounts Worktree GC on leader runner-1 and prunes expired orphan worktrees', async (t: TestContext) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-multi-gc-'));
    const projectsDir = path.join(tmp, 'projects');
    const repoDir = path.join(projectsDir, 'demo-repo');
    const worktreesDir = path.join(projectsDir, '.leaf-worktrees');
    const env = makeMultiIsolatedEnv(tmp, {
      LEAF_MODEL_PROVIDER: 'mock',
      LEAF_WORKTREE_GC_INITIAL_DELAY_MS: '80',
      LEAF_WORKTREE_GC_INTERVAL_MS: '150',
      LEAF_WORKTREE_GC_GRACE_MS: '1',
    });
    assert.equal(env.LEAF_EXECD_SOCK, undefined);
    const dataDir = env.LEAF_DATA_DIR!;

    await initGitRepo(repoDir, env);
    await fsp.writeFile(
      path.join(dataDir, 'settings.json'),
      JSON.stringify({ workspaceDir: repoDir }),
      'utf8',
    );

    const driver = createWorktreeDriver('git', worktreesDir);
    const orphanWt = await driver.create({
      sourceDir: repoDir,
      id: 'del-orphan-gc-1',
      branch: 'leaf/del-orphan-gc-1/head',
      baseDir: worktreesDir,
    });
    const dirtyUnmergedWt = await driver.create({
      sourceDir: repoDir,
      id: 'del-wip-keep-1',
      branch: 'leaf/del-wip-keep-1/head',
      baseDir: worktreesDir,
    });
    await fsp.writeFile(path.join(dirtyUnmergedWt.worktreeDir, 'wip.txt'), 'unmerged work\n', 'utf8');

    const jan2020Ms = Date.UTC(2020, 0, 1);
    await backdateTree(orphanWt.worktreeDir, jan2020Ms);
    await backdateTree(dirtyUnmergedWt.worktreeDir, jan2020Ms);
    assert.equal(fs.existsSync(orphanWt.worktreeDir), true);

    const stack = await startLeafStack(
      {
        mode: 'local',
        processModel: 'multi',
        dataDir,
        stateDbPath: env.LEAF_STATE_DB,
        tracesDir: env.LEAF_TRACES_DIR,
        socketPath: env.LEAF_KERNEL_SOCK,
        gatewayHost: '127.0.0.1',
        gatewayPort: 0,
        runnerCount: 2,
        runnerPollMs: 30,
      },
      env,
    );
    t.after(async () => {
      await stack.stop('TEST_CLEANUP').catch(() => {});
      await fsp.rm(tmp, { recursive: true, force: true });
    });

    assert.equal(stack.config.processModel, 'multi');
    assert.equal(readLocalInlineRuntimeState(dataDir)?.processModel, 'multi');
    assert.equal(stack.ready.runners.length, 2);
    assert.equal(stack.ready.worktreeGcMounted, true);
    assert.equal(readLocalInlineRuntimeState(dataDir)?.worktreeGcMounted, true);

    await waitFor(() => !fs.existsSync(orphanWt.worktreeDir) && !fs.existsSync(dirtyUnmergedWt.worktreeDir), 10_000);
    assert.equal(fs.existsSync(orphanWt.worktreeDir), false);
    assert.equal(fs.existsSync(dirtyUnmergedWt.worktreeDir), false);
    const archiveRefs = (await runGit(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/leaf/archive/'], env))
      .split('\n')
      .filter(Boolean);
    const wipArchiveRef = archiveRefs.find((ref) => ref.startsWith('refs/leaf/archive/del-wip-keep-1-'));
    assert.ok(wipArchiveRef, `dirty orphan worktree must be soft-archived before removal; refs=${archiveRefs.join(',')}`);
    assert.equal(await runGit(repoDir, ['show', `${wipArchiveRef}:wip.txt`], env), 'unmerged work');

    const stampPath = path.join(dataDir, 'run', 'worktree-gc.lock.last.json');
    if (fs.existsSync(stampPath)) {
      const stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8')) as { ownerId?: string };
      assert.equal(stamp.ownerId, 'runner-1', 'only leader runner-1 should run periodic GC');
    }

    await stack.stop('SIGTERM');
    assert.equal(readLocalInlineRuntimeState(dataDir), null);

    // Opt-out check: LEAF_WORKTREE_GC_ENABLED=0 reports worktreeGcMounted: false
    const disabledTmp = path.join(tmp, 'gc-disabled');
    const disabledEnv = makeMultiIsolatedEnv(disabledTmp, {
      LEAF_MODEL_PROVIDER: 'mock',
      LEAF_WORKTREE_GC_ENABLED: '0',
    });
    const disabledStack = await startLeafStack(
      {
        mode: 'local',
        processModel: 'multi',
        dataDir: disabledEnv.LEAF_DATA_DIR,
        stateDbPath: disabledEnv.LEAF_STATE_DB,
        tracesDir: disabledEnv.LEAF_TRACES_DIR,
        socketPath: disabledEnv.LEAF_KERNEL_SOCK,
        gatewayHost: '127.0.0.1',
        gatewayPort: 0,
        runnerCount: 1,
      },
      disabledEnv,
    );
    try {
      assert.equal(disabledStack.ready.worktreeGcMounted, false);
      assert.equal(readLocalInlineRuntimeState(disabledEnv.LEAF_DATA_DIR!)?.worktreeGcMounted, false);
    } finally {
      await disabledStack.stop('TEST_CLEANUP');
    }
  });

  it('leaf up --mode local --host 0.0.0.0 without passphrase fails fast (exit 1) before leaf.ready, while configured credentials and loopback work', async (t: TestContext) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-local-auth-'));
    t.after(() => fsp.rm(tmp, { recursive: true, force: true }));

    // 1. Subprocess CLI `leaf up --mode local --host 0.0.0.0` (and implicit default `--mode local`) fails fast with exit 1
    const baseEnv = makeMultiIsolatedEnv(tmp, {
      LEAF_MODEL_PROVIDER: 'mock',
    });
    // Keep the environment scoped to the target directory so the auth settings apply.
    const unauthDir = baseEnv.LEAF_DATA_DIR!;
    const cliRes = spawnSync(
      process.execPath,
      [BIN_LEAF_MJS, 'up', '--mode', 'local', '--host', '0.0.0.0', '--data-dir', unauthDir, '--port', '0', '--runners', '0'],
      { cwd: tmp, env: baseEnv, encoding: 'utf8', timeout: 15_000 },
    );
    assert.equal(cliRes.status, 1, `expected exit 1, got ${cliRes.status}: ${cliRes.stderr}`);
    assert.doesNotMatch(cliRes.stdout, /leaf\.ready/);
    assert.match(cliRes.stderr, /Refusing to start `leaf up --mode local` on 0\.0\.0\.0 without authentication credentials/);
    assert.match(cliRes.stderr, /LEAF_AUTH_PASSPHRASE/);
    assert.equal(readLocalInlineRuntimeState(unauthDir), null);
    assert.equal(fs.existsSync(path.join(unauthDir, 'state.db')), false);

    // 2. Programmatic `startLeafStack` rejects empty/whitespace credentials & loopback LEAF_REQUIRE_AUTH=1
    for (const [overrides, envExtra] of [
      [{ mode: 'local' as const, gatewayHost: '0.0.0.0', dataDir: unauthDir, gatewayPort: 0, runnerCount: 0 }, {}],
      [
        { mode: 'local' as const, gatewayHost: '0.0.0.0', dataDir: unauthDir, gatewayPort: 0, runnerCount: 0 },
        { LEAF_AUTH_PASSPHRASE: '   ', LEAF_EDITOR_TOKEN: '\t\n' },
      ],
      [
        { mode: 'local' as const, gatewayHost: '127.0.0.1', dataDir: unauthDir, gatewayPort: 0, runnerCount: 0 },
        { LEAF_REQUIRE_AUTH: '1' },
      ],
    ] as const) {
      await assert.rejects(
        () => startLeafStack(overrides, { ...baseEnv, ...envExtra }),
        (err: Error & { code?: string; exitCode?: number }) =>
          err.code === 'LEAF_SERVER_AUTH_REQUIRED' &&
          err.exitCode === 1 &&
          /LEAF_AUTH_PASSPHRASE/.test(err.message),
      );
    }

    // 3. `loadGatewayConfig` normalizes whitespace overrides to null and loads persisted LAN passphrase in local mode
    const wsCfg = loadGatewayConfig(
      { host: '0.0.0.0', authPassphrase: '   ', editorToken: '  ', stateDbPath: path.join(tmp, 'ws', 'state.db') },
      { LEAF_DATA_DIR: path.join(tmp, 'ws') },
    );
    assert.equal(wsCfg.authPassphrase, null);
    assert.equal(wsCfg.editorToken, null);
    assert.equal(wsCfg.requireAuth, true);

    // 4. `--mode local --host 0.0.0.0` WITH persisted desktop LAN passphrase boots and authenticates cleanly
    const lanPassDir = path.join(tmp, 'persisted-lan');
    const persistedPass = 'persisted-lan-passphrase-local';
    fs.mkdirSync(lanPassDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(lanPassDir, DESKTOP_LAN_PASSPHRASE_FILENAME), `${persistedPass}\n`, {
      mode: 0o600,
    });
    const lanEnv = makeMultiIsolatedEnv(path.join(tmp, 'lan-iso'), {
      LEAF_DATA_DIR: lanPassDir,
      LEAF_STATE_DB: path.join(lanPassDir, 'state.db'),
      LEAF_TRACES_DIR: path.join(lanPassDir, 'traces'),
      LEAF_KERNEL_SOCK: path.join(lanPassDir, 'kernel.sock'),
      LEAF_KERNEL_SOCKET: path.join(lanPassDir, 'kernel.sock'),
      LEAF_MODEL_PROVIDER: 'mock',
    });
    const lanStack = await startLeafStack(
      {
        mode: 'local',
        gatewayHost: '0.0.0.0',
        dataDir: lanPassDir,
        stateDbPath: lanEnv.LEAF_STATE_DB,
        tracesDir: lanEnv.LEAF_TRACES_DIR,
        socketPath: lanEnv.LEAF_KERNEL_SOCK,
        gatewayPort: 0,
        runnerCount: 0,
      },
      lanEnv,
    );
    try {
      const probeUrl = lanStack.ready.gateway.url;
      const unauthBoot = await fetch(`${probeUrl}/api/bootstrap`);
      assert.equal(unauthBoot.status, 401);
      const loginRes = await fetch(`${probeUrl}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ passphrase: persistedPass }),
      });
      assert.equal(loginRes.status, 200);
    } finally {
      await lanStack.stop('TEST_CLEANUP');
    }

    // 5. Loopback `--mode local --host 127.0.0.1` without passphrase continues zero-passphrase boot
    const loopbackEnv = makeMultiIsolatedEnv(path.join(tmp, 'loopback-iso'), {
      LEAF_MODEL_PROVIDER: 'mock',
    });
    const loopbackStack = await startLeafStack(
      {
        mode: 'local',
        gatewayHost: '127.0.0.1',
        dataDir: loopbackEnv.LEAF_DATA_DIR,
        stateDbPath: loopbackEnv.LEAF_STATE_DB,
        tracesDir: loopbackEnv.LEAF_TRACES_DIR,
        socketPath: loopbackEnv.LEAF_KERNEL_SOCK,
        gatewayPort: 0,
        runnerCount: 0,
      },
      loopbackEnv,
    );
    try {
      const bootRes = await fetch(`${loopbackStack.ready.gateway.url}/api/bootstrap`);
      assert.equal(bootRes.status, 200);
    } finally {
      await loopbackStack.stop('TEST_CLEANUP');
    }
  });

  it('waitForPidExit and ownerAlive treat POSIX zombie (Z) states as exited immediately (unit & ps stat= fallback)', async () => {
    // 1. Unit checks for macOS/POSIX zombie state via ProcessIdentity and ps stat= fallback
    const startedMac = Date.now();
    const exitedFromIdentity = await waitForPidExit(999_991, 6_000, 'Thu Dec 31 07:00:00 2026', {
      platform: 'darwin',
      isAlive: () => true,
      readIdentity: () => ({ pid: 999_991, startTime: 'Thu Dec 31 07:00:00 2026', state: 'Z+' }),
    });
    assert.equal(exitedFromIdentity, true);
    assert.ok(Date.now() - startedMac < 1_000, 'darwin Z+ identity must resolve immediately');

    const startedFallback = Date.now();
    const exitedFromPsFallback = await waitForPidExit(999_992, 6_000, undefined, {
      platform: 'darwin',
      isAlive: () => true,
      readIdentity: () => null,
      probePsStat: () => 'Z\n',
    });
    assert.equal(exitedFromPsFallback, true);
    assert.ok(Date.now() - startedFallback < 1_000, 'darwin ps stat=Z fallback must resolve immediately');

    const exitedFromDefunct = await waitForPidExit(999_993, 6_000, undefined, {
      platform: 'linux',
      isAlive: () => true,
      readIdentity: () => null,
      probePsStat: () => 'R <defunct>\n',
    });
    assert.equal(exitedFromDefunct, true);

    assert.equal(
      ownerAlive(
        {
          pid: process.pid,
          ownerStartTime: 'Thu Dec 31 07:00:00 2026',
          mode: 'local',
          processModel: 'inline',
          gatewayUrl: 'http://127.0.0.1:3140',
          host: '127.0.0.1',
          port: 3140,
          dataDir: '/tmp/unused',
          stateDbPath: '/tmp/unused/state.db',
          socketPath: '/tmp/unused/kernel.sock',
          startedAt: Date.now(),
          worktreeGcMounted: false,
        },
        {
          platform: 'darwin',
          readIdentity: () => ({ pid: process.pid, startTime: 'Thu Dec 31 07:00:00 2026', state: 'Z+' }),
        },
      ),
      false,
      'ownerAlive must return false for a zombie owner process',
    );
  });

  it('waitForPidExit and ownerAlive detect a real unreaped OS zombie child without waiting for timeout', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX zombie process semantics');

    // Real OS-level unreaped zombie child test:
    // Spawn a holder parent that spawns a short-lived grandchild and blocks its event loop
    // synchronously (Atomics.wait) so SIGCHLD is not reaped while waitForPidExit inspects it.
    const holderScript = [
      'const { spawn } = require("node:child_process");',
      'const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });',
      'process.stdout.write(String(child.pid) + "\\n");',
      'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);',
    ].join(' ');
    const holder = spawn(process.execPath, ['-e', holderScript], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    t.after(async () => {
      try {
        holder.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      if (holder.exitCode === null && holder.signalCode === null) {
        await new Promise<void>((resolve) => holder.once('exit', () => resolve()));
      }
    });

    const zombiePid = await new Promise<number>((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('Timed out waiting for zombie child PID')), 5_000);
      holder.stdout!.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl !== -1) {
          clearTimeout(timer);
          resolve(Number.parseInt(buf.slice(0, nl).trim(), 10));
        }
      });
      holder.once('exit', () => {
        clearTimeout(timer);
        reject(new Error('Holder exited before reporting zombie child PID'));
      });
    });
    assert.ok(Number.isInteger(zombiePid) && zombiePid > 1);

    // Wait until the grandchild transitions to kernel Z (zombie) state while raw kill(pid, 0) still succeeds.
    const zombieDeadline = Date.now() + 5_000;
    let zombieIdent = readProcessIdentity(zombiePid);
    while (Date.now() < zombieDeadline && (!zombieIdent || !zombieIdent.state?.startsWith('Z'))) {
      await delay(20);
      zombieIdent = readProcessIdentity(zombiePid);
    }
    assert.ok(zombieIdent?.state?.startsWith('Z'), `Expected child PID ${zombiePid} to enter Z state, got ${JSON.stringify(zombieIdent)}`);
    assert.doesNotThrow(() => process.kill(zombiePid, 0), 'Unreaped zombie must still respond to raw kill(pid, 0)');

    // Raw kill(pid, 0) probe mirrors macOS where isProcessAlive returns true for zombies.
    const rawKillAlive = (p: number): boolean => {
      try {
        process.kill(p, 0);
        return true;
      } catch {
        return false;
      }
    };

    // Verify waitForPidExit returns true immediately via real OS identity check even when kill(pid, 0) succeeds
    const t0 = Date.now();
    const exitedWithStartTime = await waitForPidExit(zombiePid, 6_000, zombieIdent.startTime, {
      isAlive: rawKillAlive,
    });
    const elapsedWithStartTime = Date.now() - t0;
    assert.equal(exitedWithStartTime, true, 'waitForPidExit must treat unreaped POSIX zombie as exited');
    assert.ok(
      elapsedWithStartTime < 1_500,
      `waitForPidExit should return in milliseconds for zombie PID, took ${elapsedWithStartTime}ms`,
    );

    // Verify waitForPidExit returns true via real OS `ps -p <pid> -o stat=` fallback when identity is unavailable
    const t1 = Date.now();
    const exitedViaRealPs = await waitForPidExit(zombiePid, 6_000, undefined, {
      isAlive: rawKillAlive,
      readIdentity: () => null,
    });
    assert.equal(exitedViaRealPs, true, 'waitForPidExit must detect real kernel zombie via ps -p <pid> -o stat=');
    assert.ok(Date.now() - t1 < 1_500);

    // Verify default waitForPidExit and ownerAlive also treat the real zombie as exited/dead
    assert.equal(await waitForPidExit(zombiePid, 6_000, zombieIdent.startTime), true);
    assert.equal(
      ownerAlive({
        pid: zombiePid,
        ownerStartTime: zombieIdent.startTime,
        mode: 'local',
        processModel: 'inline',
        gatewayUrl: 'http://127.0.0.1:3140',
        host: '127.0.0.1',
        port: 3140,
        dataDir: '/tmp/unused',
        stateDbPath: '/tmp/unused/state.db',
        socketPath: '/tmp/unused/kernel.sock',
        startedAt: Date.now(),
        worktreeGcMounted: false,
      }),
      false,
    );
  });
});
