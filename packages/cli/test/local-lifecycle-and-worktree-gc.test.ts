import assert from 'node:assert/strict';
import { execFile as execFileCb, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { buildCleanGitEnv, createWorktreeDriver } from '../../execd/src/index.ts';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { ControlPlaneWssServer } from '../../node/src/index.ts';
import { isProcessAlive, managedReportWorkspace, readProcessIdentity, resolveDefaultLocalDataDir, resolveIpcEndpoint, resolvePiAiEntrypoint } from '../../platform/src/index.ts';
import { buildLeafStackEnv, loadLeafUpConfig } from '../src/config.ts';
import { runLeafDoctor } from '../src/doctor-setup.ts';
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  probeGatewayHealthz,
  probeGatewayHealthzDetails,
  sharedTempInUse,
  withLocalRuntimeStartup,
} from '../src/local-runtime-state.ts';
import { listenForLocalShutdown } from '../src/local-shutdown.ts';
import type { LocalInlineReadyInfo } from '../src/local-inline.ts';
import {
  formatLeafStopHuman,
  formatLeafUninstallHuman,
  inspectLeafStatus,
  inspectProcessCmdline,
  isLeafDesktopCommandLine,
  isLeafRuntimeCommandLine,
  isSafeUninstallDataDir,
  readDesktopFallbackRuntime,
  readLocalInlineRuntimeState,
  resolveLocalInlineRuntimeStatePath,
  runLeafStatusCli,
  runLeafStopCli,
  runLeafUninstall,
  runLeafUninstallCli,
  stopLeafLocalRuntime,
  verifyLeafDesktopProcess,
  verifyLeafRuntimeProcess,
  writeLocalInlineRuntimeState,
  type LeafStatusReport,
  type LeafStopResult,
  type LeafUninstallReport,
} from '../src/local-lifecycle.ts';
import {
  createLocalWorktreePruner,
  listRepoManagedBranches,
  inspectWorktreeChanges,
  scanLocalWorktreeLandscape,
} from '../src/local-worktree-gc.ts';
import { readDbWorktreeSnapshot } from '../src/local-worktree-gc/metadata.ts';
import { runNodeDaemon, startNodeDaemon, type RunningNodeDaemon } from '../src/node-daemon.ts';
import {
  computeRunnerCircuitCooldownMs,
  evaluateRunnerRestartAttempt,
  resolveRunnerRestartPolicy,
  startLeafStack,
  type ReadyInfo,
} from '../src/supervisor.ts';
import { waitForValue as waitFor } from './helpers/async.ts';
import { cleanCtxTestEnv, makeIsolatedHomeEnv as makeIsolatedEnv } from './helpers/clean-ctx-env.ts';
import {
  backdateTree,
  createArchiveRef as createArchiveRefHelper,
  git as gitHelper,
  initTempGitRepo,
} from './helpers/git.ts';
import { captureIo } from './helpers/stdio.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

const execFile = promisify(execFileCb);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BIN_LEAF_MJS = path.join(REPO_ROOT, 'packages/cli/bin', 'leaf.mjs');
const BIN_LEAF_AGENT = path.join(REPO_ROOT, 'packages/cli/bin', 'leaf-agent.mjs');
const LEAF_ENTRY = path.resolve(import.meta.dirname, '..', 'src', 'leaf.ts');

const git = (cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env) =>
  gitHelper(cwd, args, { env: buildCleanGitEnv(env), maxBuffer: 4 * 1024 * 1024 });

const initGitRepo = (repoDir: string) =>
  initTempGitRepo(repoDir, { env: buildCleanGitEnv(process.env) });

const createArchiveRef = (repoDir: string, refName: string, expiresAtIso?: string, createdAtIso?: string) =>
  createArchiveRefHelper(repoDir, refName, expiresAtIso, createdAtIso, buildCleanGitEnv(process.env));

async function runLifecycleCli<T>(
  runner: (argv: string[], io: { stdout: (s: string) => void; stderr: (s: string) => void; env: NodeJS.ProcessEnv }) => Promise<number>,
  argv: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string; json: () => T }> {
  const io = captureIo();
  const code = await runner(argv, { stdout: io.stdoutFn, stderr: io.stderrFn, env });
  return { code, stdout: io.stdout, stderr: io.stderr, json: () => JSON.parse(io.stdout) as T };
}

function trackChildExit(child: ChildProcess) {
  const exitPromise = new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve([child.exitCode, child.signalCode]);
      return;
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      child.off('error', onError);
      resolve([code, signal]);
    };
    const onError = (err: Error) => {
      child.off('exit', onExit);
      reject(err);
    };
    child.once('exit', onExit);
    child.once('error', onError);
  });
  exitPromise.catch(() => {});
  return async (timeoutMs = 5_000): Promise<[number | null, NodeJS.Signals | null]> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        exitPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Timed out after ${timeoutMs}ms waiting for child PID ${child.pid ?? 'unknown'} exit`)),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

async function launch(tmp: string, env: NodeJS.ProcessEnv, args: string[],
  { nodeFlags = [], portFirst = false, agent = false }: { nodeFlags?: string[]; portFirst?: boolean; agent?: boolean } = {}) {
  const entry = agent ? BIN_LEAF_AGENT : BIN_LEAF_MJS;
  const bin = process.platform === 'win32' ? entry : path.join(tmp, agent ? 'leaf-agent' : 'leaf');
  if (bin !== entry && !fs.existsSync(bin)) await fsp.symlink(entry, bin);
  const relative = agent && process.platform === 'linux';
  const command = process.platform === 'win32' || nodeFlags.length
    ? [process.execPath, ...nodeFlags, bin]
    : [relative ? './leaf-agent' : bin];
  const up = agent ? ['--port', '0'] : portFirst ? ['--port', '0', 'up'] : ['up', '--port', '0'];
  const child = spawn(command[0]!, [...command.slice(1), ...up, ...args, '--json'], {
    cwd: relative ? tmp : REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  try {
    const ready = await new Promise<ReadyInfo>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for leaf up')), 30_000);
      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        try {
          const parsed = JSON.parse(line);
          if (parsed.event === 'leaf.ready') {
            clearTimeout(timer);
            rl.close();
            resolve(parsed);
          }
        } catch {
          // Ignore non-JSON output.
        }
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`leaf up exited prematurely: code=${code}, signal=${signal}`));
      });
    });
    return { child, ready, bin };
  } catch (err) {
    child.kill();
    throw err;
  }
}

async function startHealthyGatewayMock(): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return { server, url: `http://127.0.0.1:${addr.port}` };
}

describe('local inline Worktree GC & lifecycle CLI (status / stop / uninstall)', () => {
  it('1. local inline stack mounts Worktree GC, prunes expired clean orphans/branches/archives, and protects active & unmerged worktrees', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i3781-inline-gc-'));
    const dataDir = path.join(tmp, 'data');
    const projectsDir = path.join(tmp, 'projects');
    const repoDir = path.join(projectsDir, 'demo-app');
    const worktreesDir = path.join(projectsDir, '.leaf-worktrees');
    await initGitRepo(repoDir);

    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir, LEAF_WORKTREE_GC_INTERVAL_MS: '0' });
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({ workspaceDir: repoDir }), 'utf8');

    const driver = createWorktreeDriver('git', worktreesDir);
    const activeWt = await driver.create({ sourceDir: repoDir, id: 'w-active', branch: 'leaf/w-active', baseDir: worktreesDir });
    const leasedWt = await driver.create({ sourceDir: repoDir, id: 'w-leased', branch: 'leaf/w-leased', baseDir: worktreesDir });
    const cleanOrphanWt = await driver.create({ sourceDir: repoDir, id: 'w-clean-done', branch: 'leaf/w-clean-done', baseDir: worktreesDir });
    const dirtyOrphanWt = await driver.create({ sourceDir: repoDir, id: 'w-dirty-unmerged', branch: 'leaf/w-dirty-unmerged', baseDir: worktreesDir });
    const commitOrphanWt = await driver.create({ sourceDir: repoDir, id: 'w-commit-unmerged', branch: 'leaf/w-commit-unmerged', baseDir: worktreesDir });

    await fsp.writeFile(path.join(dirtyOrphanWt.worktreeDir, 'wip.txt'), 'uncommitted draft\n', 'utf8');
    await fsp.writeFile(path.join(commitOrphanWt.worktreeDir, 'feature.txt'), 'unmerged feature\n', 'utf8');
    await git(commitOrphanWt.worktreeDir, ['add', 'feature.txt']);
    await git(commitOrphanWt.worktreeDir, ['commit', '-q', '-m', 'unmerged worker commit']);

    await git(repoDir, ['branch', 'leaf/orphan-merged', 'main']);
    await git(repoDir, ['branch', 'leaf/orphan-unmerged', 'leaf/w-commit-unmerged']);

    const expiredArchiveRef = 'refs/leaf/archive/expired-wt-20200101T000000000Z';
    const freshArchiveRef = 'refs/leaf/archive/fresh-wt-20990101T000000000Z';
    await createArchiveRef(repoDir, expiredArchiveRef, '2020-02-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z');
    await createArchiveRef(repoDir, freshArchiveRef, '2099-02-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z');

    const oldTime = Date.now() - 2 * 60 * 60 * 1000;
    for (const wt of [activeWt, leasedWt, cleanOrphanWt, dirtyOrphanWt, commitOrphanWt]) {
      await backdateTree(wt.worktreeDir, oldTime);
    }

    const stack = await startLeafStack({ mode: 'local', dataDir, gatewayPort: 0, runnerCount: 0 }, env);
    try {
      const ready = stack.ready as LocalInlineReadyInfo;
      assert.equal(ready.worktreeGcMounted, true);
      assert.ok(stack.worktreeGcCoordinator);

      const rtState = readLocalInlineRuntimeState(dataDir);
      assert.ok(rtState);
      assert.equal(rtState!.pid, process.pid);
      assert.equal(rtState!.gatewayUrl, ready.gateway.url);
      assert.equal(rtState!.worktreeGcMounted, true);

      const db = openKernelDb(ready.kernel.stateDbPath, { env });
      try {
        const now = Date.now();
        const insActor = db.raw.prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES (?, 'worker', ?, ?, ?, ?)`);
        insActor.run('w-active', 'w-active', 'running', activeWt.worktreeDir, now);
        insActor.run('w-clean-done', 'w-clean-done', 'closed', cleanOrphanWt.worktreeDir, now);
        insActor.run('w-dirty-unmerged', 'w-dirty-unmerged', 'exited', dirtyOrphanWt.worktreeDir, now);
        insActor.run('w-commit-unmerged', 'w-commit-unmerged', 'exited', commitOrphanWt.worktreeDir, now);
        db.raw
          .prepare(`INSERT INTO worktree_leases (lease_id, node_id, actor_id, worktree_path, status, acquired_at, heartbeat_at, expires_at) VALUES ('lease-local-1', 'local', 'w-leased', ?, 'active', ?, ?, ?)`)
          .run(leasedWt.worktreeDir, now, now, now + 60_000);
      } finally {
        db.close();
      }

      const pass = await stack.worktreeGcCoordinator!.runOnce({ minAgeMs: 30 * 60 * 1000 });
      assert.equal(pass.ran, true);
      assert.equal(pass.report!.errors.length, 0, JSON.stringify(pass.report!.errors));

      assert.equal(fs.existsSync(cleanOrphanWt.worktreeDir), false);
      assert.equal(fs.existsSync(activeWt.worktreeDir), true);
      assert.equal(fs.existsSync(leasedWt.worktreeDir), true);
      assert.equal(fs.existsSync(dirtyOrphanWt.worktreeDir), false);
      assert.equal(fs.existsSync(commitOrphanWt.worktreeDir), false);

      const archivedByDir = new Map(pass.report!.archived.map((entry) => [entry.worktreeDir, entry]));
      const dirtyArchive = archivedByDir.get(fs.realpathSync(worktreesDir) + path.sep + 'w-dirty-unmerged');
      const commitArchive = archivedByDir.get(fs.realpathSync(worktreesDir) + path.sep + 'w-commit-unmerged');
      assert.ok(dirtyArchive, 'dirty orphan worktree must be soft-archived before removal');
      assert.ok(commitArchive, 'unmerged commit orphan worktree must be soft-archived before removal');
      assert.equal(await git(repoDir, ['show', `${dirtyArchive!.archiveRef}:wip.txt`]), 'uncommitted draft');
      assert.equal(await git(repoDir, ['show', `${commitArchive!.archiveRef}:feature.txt`]), 'unmerged feature');

      const remainingBranches = (await git(repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/leaf/'])).split('\n').filter(Boolean).sort();
      assert.ok(!remainingBranches.includes('leaf/w-clean-done'));
      assert.ok(!remainingBranches.includes('leaf/orphan-merged'));
      assert.ok(!remainingBranches.includes('leaf/w-dirty-unmerged'));
      assert.ok(!remainingBranches.includes('leaf/w-commit-unmerged'));
      for (const keep of ['leaf/w-active', 'leaf/w-leased', 'leaf/orphan-unmerged']) {
        assert.ok(remainingBranches.includes(keep), `expected branch ${keep}`);
      }

      const remainingArchives = (await git(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/leaf/archive/'])).split('\n').filter(Boolean);
      assert.ok(!remainingArchives.includes(expiredArchiveRef));
      assert.ok(remainingArchives.includes(freshArchiveRef));
      assert.ok(remainingArchives.includes(dirtyArchive!.archiveRef));
      assert.ok(remainingArchives.includes(commitArchive!.archiveRef));
    } finally {
      await stack.stop('TEST_CLEANUP');
    }

    assert.equal(readLocalInlineRuntimeState(dataDir), null);
    await fsp.rm(tmp, { recursive: true, force: true });
  });

  it('2. respects LEAF_WORKTREE_GC_ENABLED=0 in local inline mode', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i3781-gc-disabled-'));
    const dataDir = path.join(tmp, 'data');
    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir, LEAF_WORKTREE_GC_ENABLED: '0' });
    const stack = await startLeafStack({ mode: 'local', dataDir, gatewayPort: 0, runnerCount: 0 }, env);
    try {
      const ready = stack.ready as LocalInlineReadyInfo;
      assert.equal(ready.worktreeGcMounted, false);
      assert.equal(stack.worktreeGcCoordinator, null);
    } finally {
      await stack.stop('TEST_CLEANUP');
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('probes wildcard URLs over matching loopback addresses and respects degraded health', async t => {
    const targets: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      targets.push(url);
      return Response.json({ ok: targets.length === 1 });
    });
    assert.equal(await probeGatewayHealthz('http://0.0.0.0:43123/', 1000), true);
    assert.equal(await probeGatewayHealthz('https://[::]:43124/leaf', 1000), false);
    assert.deepEqual(targets, ['http://127.0.0.1:43123/healthz', 'https://[::1]:43124/leaf/healthz']);
  });

  it('leaf up --host 0.0.0.0 publishes a usable URL and immediate status also supports old runtime files', async t => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-lan-'));
    t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
    const dataDir = path.join(tmp, 'data');
    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir, LEAF_AUTH_PASSPHRASE: 'test-lan-passphrase' });
    const { child, ready, bin } = await launch(tmp, env, ['--host', '0.0.0.0', '--runners', '0']);
    try {
      const statePath = resolveLocalInlineRuntimeStatePath(dataDir);
      const state = JSON.parse(await fsp.readFile(statePath, 'utf8'));
      const expected = `http://127.0.0.1:${state.port}`;
      assert.equal(state.host, '0.0.0.0');
      assert.equal(state.gatewayUrl, expected);
      assert.equal(ready.gateway.url, expected);
      const checkStatus = async () => {
        const { stdout } = await execFile(process.execPath, [bin, 'status', '--json'], { env });
        const status = JSON.parse(stdout) as LeafStatusReport;
        assert.equal(status.gatewayUrl, expected);
        assert.equal(status.gatewayHealthy, true);
        assert.equal(status.state, 'running');
      };
      await checkStatus();
      state.gatewayUrl = `http://0.0.0.0:${state.port}`;
      await fsp.writeFile(statePath, JSON.stringify(state));
      await checkStatus();
    } finally {
      if (child.exitCode === null) await execFile(process.execPath, [bin, 'stop'], { env }).catch(() => child.kill());
    }
  });

  it('3. leaf status reports stopped vs live inline runtime, port, dataDir, and active/residual worktree stats', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i3781-status-'));
    const dataDir = path.join(tmp, 'data');
    const repoDir = path.join(tmp, 'repos', 'app');
    const worktreesDir = path.join(tmp, 'repos', '.leaf-worktrees');
    await initGitRepo(repoDir);
    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir, LEAF_WORKTREE_GC_INTERVAL_MS: '0' });

    const stopped = await runLifecycleCli<LeafStatusReport>(runLeafStatusCli, ['--data-dir', dataDir, '--json'], {
      ...env,
      LEAF_STATE_DB: '/nonexistent/foreign/state.db',
      LEAF_KERNEL_SOCK: '/nonexistent/foreign/kernel.sock',
    });
    assert.equal(stopped.code, 0);
    const stoppedReport = stopped.json();
    assert.equal(stoppedReport.running, false);
    assert.equal(stoppedReport.state, 'stopped');
    assert.equal(stoppedReport.pid, null);
    assert.equal(stoppedReport.dataDir, path.resolve(dataDir));
    assert.equal(stoppedReport.stateDbPath, path.join(path.resolve(dataDir), 'state.db'));
    assert.ok(stoppedReport.socketPath.includes(path.resolve(dataDir)) || stoppedReport.socketPath.startsWith('\\\\.\\pipe\\'));

    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({ workspaceDir: repoDir }), 'utf8');
    const driver = createWorktreeDriver('git', worktreesDir);
    const activeWt = await driver.create({ sourceDir: repoDir, id: 'w-live', branch: 'leaf/w-live', baseDir: worktreesDir });
    const cleanWt = await driver.create({ sourceDir: repoDir, id: 'w-res-clean', branch: 'leaf/w-res-clean', baseDir: worktreesDir });
    const dirtyWt = await driver.create({ sourceDir: repoDir, id: 'w-res-dirty', branch: 'leaf/w-res-dirty', baseDir: worktreesDir });
    await fsp.writeFile(path.join(dirtyWt.worktreeDir, 'draft.txt'), 'dirty\n', 'utf8');

    const stack = await startLeafStack({ mode: 'local', dataDir, gatewayPort: 0, runnerCount: 0 }, env);
    try {
      const ready = stack.ready as LocalInlineReadyInfo;
      const db = openKernelDb(ready.kernel.stateDbPath, { env });
      try {
        db.raw.prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('w-live', 'worker', 'w-live', 'running', ?, ?)`).run(activeWt.worktreeDir, Date.now());
      } finally {
        db.close();
      }

      const live = await runLifecycleCli<LeafStatusReport>(runLeafStatusCli, ['--data-dir', dataDir, '--json'], env);
      assert.equal(live.code, 0);
      const liveReport = live.json();
      assert.equal(liveReport.running, true);
      assert.equal(liveReport.state, 'running');
      assert.equal(liveReport.pid, process.pid);
      assert.equal(liveReport.gatewayUrl, ready.gateway.url);
      assert.equal(liveReport.gatewayHealthy, true);
      const doctor = await runLeafDoctor({ dataDir, env, skipLocalModels: true });
      assert.equal(doctor.gateway.url, liveReport.gatewayUrl);
      assert.equal(doctor.gateway.running, true);
      assert.equal(liveReport.kernelReachable, true);
      assert.equal(liveReport.worktreeGcMounted, true);
      assert.equal(liveReport.worktrees.activeCount, 1);
      assert.equal(liveReport.worktrees.residualCount, 2);
      assert.equal(liveReport.worktrees.residualCleanCount, 1);
      assert.equal(liveReport.worktrees.residualUnmergedCount, 1);
      assert.equal(liveReport.worktrees.managedBranchCount, 3);
      assert.ok(cleanWt.worktreeDir.length > 0);

      const human = await runLifecycleCli<never>(runLeafStatusCli, ['--data-dir', dataDir], env);
      assert.equal(human.code, 0);
      assert.match(human.stdout, /Leaf Agent Status: running/);
      assert.match(human.stdout, /1 active, 2 residual \(1 clean, 1 unmerged\)/);
    } finally {
      await stack.stop('TEST_CLEANUP');
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('4. leaf stop handles idempotent stopped state, refuses non-Leaf PIDs, and gracefully stops a live leaf up process', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf stop '));
    const dataDir = path.join(tmp, 'data');
    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir });

    try {
      const helpRes = spawnSync(process.execPath, [BIN_LEAF_MJS, '--help'], { cwd: REPO_ROOT, env, encoding: 'utf8' });
      assert.equal(helpRes.status, 0);
      assert.match(helpRes.stdout, /leaf status\b/);
      assert.match(helpRes.stdout, /leaf stop\b/);
      assert.match(helpRes.stdout, /leaf uninstall\b/);

      writeLocalInlineRuntimeState(dataDir, {
        pid: 99999999, mode: 'local', processModel: 'inline', gatewayUrl: 'http://127.0.0.1:3140',
        host: '127.0.0.1', port: 3140, dataDir, stateDbPath: path.join(dataDir, 'state.db'),
        socketPath: path.join(dataDir, 'kernel.sock'), startedAt: Date.now() - 10_000, worktreeGcMounted: true,
      });
      const idemp = await runLifecycleCli<LeafStopResult>(runLeafStopCli, ['--data-dir', dataDir, '--json'], env);
      assert.equal(idemp.code, 0);
      const idempRes = idemp.json();
      assert.equal(idempRes.ok, true);
      assert.equal(idempRes.alreadyStopped, true);
      assert.equal(idempRes.cleanedStaleState, true);
      assert.equal(fs.existsSync(resolveLocalInlineRuntimeStatePath(dataDir)), false);

      if (process.platform !== 'win32') {
        const sleeper = spawn('sleep', ['30'], { stdio: 'ignore' });
        try {
          assert.ok(sleeper.pid);
          writeLocalInlineRuntimeState(dataDir, {
            pid: sleeper.pid!, mode: 'local', processModel: 'inline', gatewayUrl: 'http://127.0.0.1:3140',
            host: '127.0.0.1', port: 3140, dataDir, stateDbPath: path.join(dataDir, 'state.db'),
            socketPath: path.join(dataDir, 'kernel.sock'), startedAt: Date.now(), worktreeGcMounted: true,
          });
          const refuse = await runLifecycleCli<LeafStopResult>(runLeafStopCli, ['--data-dir', dataDir, '--json'], env);
          assert.equal(refuse.code, 0);
          const refuseRes = refuse.json();
          assert.equal(refuseRes.ok, true);
          assert.equal(refuseRes.alreadyStopped, true);
          assert.equal(refuseRes.cleanedStaleState, true);
          assert.equal(isProcessAlive(sleeper.pid!), true);
          assert.equal(fs.existsSync(resolveLocalInlineRuntimeStatePath(dataDir)), false);
        } finally {
          sleeper.kill('SIGKILL');
          await new Promise<void>((resolve) => sleeper.once('exit', () => resolve()));
          fs.rmSync(resolveLocalInlineRuntimeStatePath(dataDir), { force: true });
        }
      }

      const { child } = await launch(tmp, env, ['--runners', '0'], { nodeFlags: ['--no-warnings'] });
      const waitForChildExit = trackChildExit(child);
      try {
        const record = readLocalInlineRuntimeState(dataDir);
        const identity = readProcessIdentity(child.pid!);
        if (process.platform === 'linux') assert.ok(identity?.startTime);
        assert.equal(record?.ownerStartTime, identity?.startTime);
        const stop = await runLifecycleCli<LeafStopResult>(runLeafStopCli, ['--data-dir', dataDir, '--timeout-ms', '8000', '--json'], env);
        assert.equal(stop.code, 0, stop.stdout);
        const stopRes = stop.json();
        assert.equal(stopRes.ok, true);
        assert.equal(stopRes.stopped, true);
        assert.equal(stopRes.forced, false);
        assert.equal(stopRes.pid, child.pid);
        assert.equal(isProcessAlive(child.pid!), false);
        assert.deepEqual(await waitForChildExit(5_000), [0, null]);
        assert.equal(readLocalInlineRuntimeState(dataDir), null);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await waitForChildExit(5_000).catch(() => {});
        }
      }
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('uninstall previews and removes only the selected database’s managed reports, respecting --keep-data', async t => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-report-cleanup-'));
    t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
    const env = makeIsolatedEnv(tmp);
    const dirs = [path.join(tmp, 'one'), path.join(tmp, 'two')];
    const reports = dirs.map(dataDir => {
      const file = path.join(dataDir, 'state.db');
      openKernelDb(file, { env }).close();
      const workspace = managedReportWorkspace(file, env, 'ensure');
      assert.ok(workspace);
      fs.mkdirSync(path.join(workspace, 'deliverables', 'I1'), { recursive: true });
      fs.writeFileSync(path.join(workspace, 'deliverables', 'I1', 'report.md'), 'example');
      return workspace;
    });
    const run = (dataDir: string, ...args: string[]) =>
      runLifecycleCli<LeafUninstallReport>(runLeafUninstallCli, ['--data-dir', dataDir, ...args], env);
    const preview = await run(dirs[0]!);
    assert.ok(preview.stdout.includes(reports[0]!), preview.stdout);
    assert.ok(!preview.stdout.includes(reports[1]!));
    const dry = (await run(dirs[0]!, '--json')).json();
    assert.equal(dry.reportWorkspace?.path, reports[0]);
    assert.equal(dry.reportWorkspace?.removed, false);
    assert.equal((await run(dirs[0]!, '--apply', '--keep-data')).code, 0);
    assert.ok(fs.existsSync(path.join(reports[0]!, 'deliverables', 'I1', 'report.md')));
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const lockedParent = path.dirname(reports[0]!);
      await fsp.chmod(lockedParent, 0o555);
      try {
        const blocked = await run(dirs[0]!, '--apply', '--json');
        assert.equal(blocked.code, 1, blocked.stdout);
        assert.equal(blocked.json().dataDir.action, 'keep');
        assert.ok(fs.existsSync(path.join(dirs[0]!, 'state.db')));
      } finally {
        await fsp.chmod(lockedParent, 0o755);
      }
    }
    const applied = (await run(dirs[0]!, '--apply', '--json')).json();
    assert.equal(applied.ok, true, JSON.stringify(applied.errors));
    assert.equal(applied.reportWorkspace?.removed, true);
    assert.equal(fs.existsSync(reports[0]!), false);
    assert.ok(fs.existsSync(reports[1]!));
    assert.equal((await run(dirs[1]!, '--apply')).code, 0);
    assert.equal(fs.existsSync(path.dirname(reports[1]!)), false);
  });

  it('5. leaf uninstall defaults to --dry-run, lists all artifacts without mutating, and safely executes with --apply / --yes', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i3781-uninstall-'));
    const env = makeIsolatedEnv(tmp, { XDG_DATA_HOME: '', LOCALAPPDATA: path.join(tmp, 'local') });
    const dataDir = resolveDefaultLocalDataDir({ env });
    const repoDir = path.join(tmp, 'workspace', 'sample-repo');
    const worktreesDir = path.join(tmp, 'workspace', '.leaf-worktrees');
    await initGitRepo(repoDir);

    const workersTmpName = typeof process.getuid === 'function' ? `leaf-workers-${process.getuid()}` : 'leaf-workers';
    const workersTmpDir = path.join(env.TMPDIR!, workersTmpName);
    await fsp.mkdir(path.join(workersTmpDir, 'worker-1'), { recursive: true });
    await fsp.writeFile(path.join(workersTmpDir, 'worker-1', 'scratch.log'), 'temp\n', 'utf8');

    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({ workspaceDir: repoDir }), 'utf8');
    await fsp.writeFile(path.join(dataDir, 'dummy.log'), 'local data\n', 'utf8');

    const driver = createWorktreeDriver('git', worktreesDir);
    const cleanWt = await driver.create({ sourceDir: repoDir, id: 'w-clean', branch: 'leaf/w-clean', baseDir: worktreesDir });
    const unmergedWt = await driver.create({ sourceDir: repoDir, id: 'w-unmerged', branch: 'leaf/w-unmerged', baseDir: worktreesDir });
    await fsp.writeFile(path.join(unmergedWt.worktreeDir, 'unsaved.txt'), 'keep me\n', 'utf8');
    await git(repoDir, ['branch', 'leaf/merged-extra', 'main']);
    const mainBeforeUninstall = await git(repoDir, ['rev-parse', 'refs/heads/main']);
    await git(repoDir, ['symbolic-ref', 'refs/leaf/archive/alias', 'refs/heads/main']);
    const archiveRef = 'refs/leaf/archive/sample-20260101T000000000Z';
    await createArchiveRef(repoDir, archiveRef, '2026-02-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');

    try {
      const conflict = await runLifecycleCli<never>(runLeafUninstallCli, ['--dry-run', '--yes', '--data-dir', dataDir], env);
      assert.equal(conflict.code, 2);
      assert.match(conflict.stderr, /Cannot combine --dry-run/);

      const dry = await runLifecycleCli<LeafUninstallReport>(runLeafUninstallCli, ['--data-dir', dataDir, '--json'], env);
      assert.equal(dry.code, 0);
      const dryReport = dry.json();
      assert.equal(dryReport.dryRun, true);
      assert.equal(dryReport.dataDir.action, 'keep');
      assert.equal(dryReport.worktrees.length, 2);
      assert.equal(dryReport.worktrees.find((w) => w.path === fs.realpathSync(cleanWt.worktreeDir))?.action, 'remove');
      assert.equal(dryReport.worktrees.find((w) => w.path === fs.realpathSync(unmergedWt.worktreeDir))?.action, 'skip_dirty');
      assert.ok(dryReport.branches.some((b) => b.branch === 'leaf/w-clean' && b.action === 'delete'));
      assert.ok(dryReport.branches.some((b) => b.branch === 'leaf/merged-extra' && b.action === 'delete'));
      assert.ok(dryReport.archiveRefs.some((a) => a.ref === archiveRef));
      assert.ok(dryReport.tempDirs.some((t) => t.path === fs.realpathSync(workersTmpDir)));

      assert.equal(fs.existsSync(dataDir), true);
      assert.equal(fs.existsSync(cleanWt.worktreeDir), true);
      assert.equal(fs.existsSync(unmergedWt.worktreeDir), true);
      assert.equal(fs.existsSync(workersTmpDir), true);

      const partialCli = await runLifecycleCli<LeafUninstallReport>(runLeafUninstallCli, ['--apply', '--keep-data', '--data-dir', dataDir, '--json'], env);
      assert.equal(partialCli.code, 0, partialCli.stdout);
      const partialReport = partialCli.json();
      assert.equal(partialReport.dryRun, false);
      assert.equal(partialReport.ok, true);
      assert.equal(fs.existsSync(cleanWt.worktreeDir), false);
      assert.equal(fs.existsSync(unmergedWt.worktreeDir), true);
      assert.equal(fs.existsSync(workersTmpDir), false);
      assert.equal(fs.existsSync(dataDir), true);

      assert.equal(await git(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/leaf/archive/']), '');
      assert.equal(await git(repoDir, ['rev-parse', 'refs/heads/main']), mainBeforeUninstall);
      assert.deepEqual((await git(repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/leaf/'])).split('\n').filter(Boolean), ['leaf/w-unmerged']);

      for (const mode of ['--dry-run', '--apply']) {
        if (mode === '--apply') await git(unmergedWt.worktreeDir, ['add', 'unsaved.txt']);
        const { stdout } = await execFile(process.execPath, [BIN_LEAF_MJS, 'uninstall', mode, '--data-dir', dataDir, '--json'], { env });
        const report = JSON.parse(stdout) as LeafUninstallReport;
        assert.equal(report.worktrees[0]?.action, 'skip_dirty');
        assert.equal(report.branches[0]?.action, 'skip_checked_out');
        assert.equal(report.dataDir.action, 'keep');
        assert.equal(await fsp.readFile(path.join(unmergedWt.worktreeDir, 'unsaved.txt'), 'utf8'), 'keep me\n');
      }

      const forcePreview = JSON.parse(
        (await execFile(process.execPath, [BIN_LEAF_MJS, 'uninstall', '--dry-run', '--force', '--data-dir', dataDir, '--json'], { env })).stdout,
      ) as LeafUninstallReport;
      assert.equal(forcePreview.worktrees[0]?.action, 'skip_dirty');
      assert.equal(forcePreview.branches[0]?.action, 'skip_checked_out');
      assert.equal(forcePreview.dataDir.action, 'keep');
      assert.ok(
        forcePreview.skipped.some(
          (s) => s.target === fs.realpathSync(unmergedWt.worktreeDir) && /preserved even with --force/.test(s.reason),
        ),
      );
      assert.equal(await fsp.readFile(path.join(unmergedWt.worktreeDir, 'unsaved.txt'), 'utf8'), 'keep me\n');

      const forceDirtyApply = JSON.parse(
        (await execFile(process.execPath, [BIN_LEAF_MJS, 'uninstall', '--apply', '--force', '--data-dir', dataDir, '--json'], { env })).stdout,
      ) as LeafUninstallReport;
      assert.equal(forceDirtyApply.ok, true, JSON.stringify(forceDirtyApply.errors));
      assert.equal(forceDirtyApply.worktrees[0]?.action, 'skip_dirty');
      assert.equal(forceDirtyApply.branches[0]?.action, 'skip_checked_out');
      assert.equal(forceDirtyApply.dataDir.action, 'keep');
      assert.equal(await fsp.readFile(path.join(unmergedWt.worktreeDir, 'unsaved.txt'), 'utf8'), 'keep me\n');

      await git(unmergedWt.worktreeDir, ['add', 'unsaved.txt']);
      await git(unmergedWt.worktreeDir, ['commit', '-qm', 'unmerged']);
      const partial = await runLeafUninstall({ dataDir, dryRun: false, env });
      assert.equal(partial.dataDir.action, 'keep');
      assert.equal(partial.removed.dataDir, false);
      assert.ok(fs.existsSync(path.join(dataDir, 'settings.json')));
      assert.ok(fs.existsSync(unmergedWt.worktreeDir));

      const finalReport = await runLeafUninstall({ dataDir, dryRun: false, force: true, env });
      assert.equal(finalReport.ok, true, JSON.stringify(finalReport.errors));
      assert.equal(fs.existsSync(unmergedWt.worktreeDir), false);
      assert.equal(fs.existsSync(worktreesDir), false);
      assert.equal(fs.existsSync(dataDir), false);
      assert.equal(await git(repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/leaf/']), '');
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('always protects nested dirty worktrees (even with --force) and unverifiable files from recursive temp cleanup', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-nested-'));
    t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
    const dataDir = path.join(tmp, 'data');
    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir });
    const workers = path.join(env.TMPDIR!, 'leaf-workers');
    const repo = path.join(workers, 'repo');
    await initGitRepo(repo);
    const container = path.join(workers, '.leaf-worktrees');
    const wt = path.join(container, 'draft');
    await git(repo, ['worktree', 'add', '-b', 'leaf/draft', wt]);
    const unknown = path.join(container, 'unknown');
    await fsp.mkdir(unknown);
    for (const dir of [wt, unknown]) await fsp.writeFile(path.join(dir, 'draft.txt'), 'draft');

    const safeReport = await runLeafUninstall({ dataDir, env, extraRepos: [repo], dryRun: false });
    assert.equal(safeReport.ok, true);
    assert.deepEqual(safeReport.worktrees.map((w) => w.action), ['skip_dirty', 'skip_unverified']);
    assert.ok(safeReport.skipped.some((s) => s.target === fs.realpathSync(workers)));
    for (const dir of [wt, unknown]) assert.equal(await fsp.readFile(path.join(dir, 'draft.txt'), 'utf8'), 'draft');

    const forcedReport = await runLeafUninstall({ dataDir, env, extraRepos: [repo], dryRun: false, force: true });
    assert.equal(forcedReport.ok, true);
    assert.deepEqual(forcedReport.worktrees.map((w) => w.action), ['skip_dirty', 'skip_unverified']);
    assert.ok(forcedReport.skipped.some((s) => s.target === fs.realpathSync(workers)));
    assert.equal(await fsp.readFile(path.join(wt, 'draft.txt'), 'utf8'), 'draft');
    assert.equal(await fsp.readFile(path.join(unknown, 'draft.txt'), 'utf8'), 'draft');
  });

  it('leaf-agent startup flags support stop and uninstall, with proxy dispatch in each server process', async t => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i4942-'));
    t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
    const dataDir = path.join(tmp, 'data');
    const hook = path.join(tmp, 'proxy-check.mjs');
    // Inspect each real process at exit, including the runner and gateway which
    // inherit normalized variables but need their own dispatcher.
    await fsp.writeFile(hook, `
      import { writeFileSync } from 'node:fs';
      import { getGlobalDispatcher, EnvHttpProxyAgent } from '${import.meta.resolve('undici')}';
      process.on('exit', () => {
        if (getGlobalDispatcher() instanceof EnvHttpProxyAgent)
          writeFileSync(new URL('./proxy-' + process.pid, import.meta.url), 'ok');
      });
    `);
    const env = makeIsolatedEnv(tmp, {
      LEAF_DATA_DIR: dataDir, NODE_OPTIONS: '--import=' + pathToFileURL(hook).href,
      HTTP_PROXY: 'http://127.0.0.1:1', http_proxy: 'http://127.0.0.1:1', NO_PROXY: '', no_proxy: '',
    });
    for (const multi of [true, false]) {
      const args = multi ? ['--mode', 'server', '--host', '127.0.0.1', '--runners', '1'] : ['--runners', '0'];
      const { child, ready, bin } = await launch(tmp, env, args, { agent: true });
      try {
        const cli = async (...args: string[]) =>
          JSON.parse((await execFile(process.execPath, [bin, '--json', ...args], { env })).stdout);
        assert.equal((await cli('status')).pid, child.pid);
        if (multi) {
          const stop = await cli('stop');
          assert.equal(stop.stopped, true);
          assert.equal(stop.forced, false);
          for (const pid of [child.pid, ready.gateway.pid, ...ready.runners.map(r => r.pid)]) {
            assert.ok(fs.existsSync(path.join(tmp, 'proxy-' + pid)), 'missing dispatcher for PID ' + pid);
          }
        } else {
          assert.equal((await cli('uninstall', '--apply')).runningInstance.stopped, true);
        }
        assert.equal(isProcessAlive(child.pid!), false);
        assert.equal(readLocalInlineRuntimeState(dataDir), null);
      } finally {
        child.kill();
      }
    }
  });

  it('global leaf up --runners 2 exposes the supervisor and ephemeral gateway', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'multi-'));
    const dataDir = path.join(tmp, 'data');
    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir });
    const { child, ready, bin } = await launch(tmp, env, ['--runners', '2']);
    try {
      const { stdout } = await execFile(process.execPath, [bin, 'status', '--json'], { env });
      const status = JSON.parse(stdout) as LeafStatusReport;
      assert.equal(status.state, 'running');
      assert.equal(status.pid, child.pid);
      assert.equal(status.processModel, 'multi');
      assert.equal(status.gatewayUrl, ready.gateway.url);
      const doctor = await runLeafDoctor({ dataDir, env, skipLocalModels: true });
      assert.equal(doctor.gateway.url, ready.gateway.url);
      assert.equal(doctor.gateway.running, true);
      await execFile(process.execPath, [bin, 'stop'], { env });
      assert.equal(isProcessAlive(child.pid!), false);
      assert.equal(readLocalInlineRuntimeState(dataDir), null);
    } finally {
      child.kill();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('server status follows the ephemeral gateway and stop drains the supervisor', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'server-'));
    const dataDir = path.join(tmp, 'data');
    const dir = ['--data-dir', dataDir];
    const env = makeIsolatedEnv(tmp, { LEAF_AUTH_PASSPHRASE: 'test-server-passphrase-123456' });
    const { child, ready, bin } = await launch(tmp, env, ['--mode', 'server', ...dir]);
    try {
      const { stdout } = await execFile(process.execPath, [bin, 'status', ...dir, '--json'], { env });
      const status = JSON.parse(stdout) as LeafStatusReport;
      assert.equal(status.state, 'running');
      assert.equal(status.mode, 'server');
      assert.equal(status.processModel, 'multi');
      assert.equal(status.pid, child.pid);
      assert.equal(status.gatewayHealthy, true);
      assert.equal(new URL(ready.gateway.url).hostname, '127.0.0.1');
      assert.equal(readLocalInlineRuntimeState(dataDir)?.host, '0.0.0.0');
      assert.equal(status.gatewayUrl, ready.gateway.url);
      assert.equal(status.port, Number(new URL(ready.gateway.url).port));
      const human = await execFile(process.execPath, [bin, 'status', ...dir], { env });
      assert.match(human.stdout, /running \(server, multi,/);
      assert.ok(human.stdout.includes(`(port ${status.port}) [healthy]`));
      const stop = await execFile(process.execPath, [bin, 'stop', ...dir], { env });
      assert.match(stop.stdout, /stopped cleanly/);
      assert.equal(isProcessAlive(child.pid!), false);
      for (const service of [ready.gateway, ready.kernel, ...ready.runners]) {
        assert.equal(isProcessAlive(service.pid), false);
      }
      assert.equal(readLocalInlineRuntimeState(dataDir), null);
    } finally {
      child.kill();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('concurrent forced uninstalls serialize discovery, stop and Git cleanup', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'concurrent-'));
    const dataDir = path.join(tmp, 'data');
    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir });
    const repo = path.join(tmp, 'repo');
    await initGitRepo(repo);
    const container = path.join(tmp, '.leaf-worktrees');
    for (let i = 0; i < 6; i++) {
      await git(repo, ['worktree', 'add', '-b', `leaf/wt-${i}`, path.join(container, `wt-${i}`)]);
      await git(repo, ['update-ref', `refs/leaf/archive/test-${i}`, 'HEAD']);
    }
    const workers = path.join(env.TMPDIR!, 'leaf-workers');
    await fsp.mkdir(workers);
    const { child, bin } = await launch(tmp, env, ['--process-model', 'multi', '--runners', '0'], { portFirst: true });
    try {
      const reports = await Promise.all(
        Array.from({ length: 3 }, async () => {
          const { stdout } = await execFile(process.execPath, [bin, 'uninstall', '--apply', '--force', '--repo', repo, '--json'], { env });
          return JSON.parse(stdout) as LeafUninstallReport;
        }),
      );
      assert.ok(reports.every((r) => r.ok && (!r.runningInstance.running || r.runningInstance.stopped)));
      assert.equal(reports.filter((r) => r.runningInstance.stopped).length, 1);
      assert.equal(isProcessAlive(child.pid!), false);
      assert.equal(fs.existsSync(dataDir), false);
      assert.equal(fs.existsSync(container), false);
      assert.equal(fs.existsSync(workers), true);
      assert.equal(await git(repo, ['for-each-ref', 'refs/heads/leaf/', 'refs/leaf/archive/']), '');
    } finally {
      child.kill();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('local worktree GC edge cases & multi-instance isolation', { concurrency: 3 }, () => {
  it('local inspection reports dirty content without running repository filters or fsmonitor', async (t) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-cli-trust-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const repo = path.join(root, 'repo');
    const sentinel = path.join(root, 'ran');
    await initGitRepo(repo);
    const { worktreeDir } = await createWorktreeDriver('git', path.join(root, 'wts')).create({ sourceDir: repo, id: 'worker' });
    await fsp.writeFile(path.join(worktreeDir, '.gitattributes'), '*.md filter=probe\n');
    await fsp.writeFile(path.join(worktreeDir, 'README.md'), 'changed content');
    await git(repo, ['config', 'core.fsmonitor', `touch "${sentinel}"; echo`]);
    await git(repo, ['config', 'filter.probe.clean', `touch "${sentinel}"; cat`]);
    const inspection = await inspectWorktreeChanges(worktreeDir);
    assert.equal(inspection.inspectionError, undefined);
    assert.equal(inspection.hasDirtyChanges, true);
    assert.equal(fs.existsSync(sentinel), false);
  });

  it('local GC requires a named merge target for clean worktrees and orphan branches', async t => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-detached-local-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const repo = path.join(root, 'repo');
    const baseDir = path.join(root, '.leaf-worktrees');
    await initGitRepo(repo);
    const branch = 'leaf/review/head';
    const orphan = 'leaf/no-dir/head';
    const { worktreeDir } = await createWorktreeDriver('git', baseDir).create({ sourceDir: repo, id: 'review', branch });
    await git(worktreeDir, ['commit', '--allow-empty', '-m', 'unmerged']);
    const tip = await git(repo, ['rev-parse', branch]);
    await git(repo, ['branch', orphan, tip]);
    await git(repo, ['switch', '--detach', tip]);
    const env = makeIsolatedEnv(root);
    const pruner = createLocalWorktreePruner({ env, dataDir: path.join(root, 'data'), extraRepos: [repo] });
    const prune = () => pruner.pruneWorktrees({ baseDir, activeWorktrees: [], minAgeMs: 0 });
    assert.equal((await inspectWorktreeChanges(worktreeDir, env)).hasUnmergedCommits, true);
    assert.deepEqual((await listRepoManagedBranches(repo, env)).map(b => b.merged), [false, false]);
    const report = await prune();
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.prunedBranches ?? [], []);
    assert.ok(fs.existsSync(worktreeDir));
    for (const b of [branch, orphan]) assert.equal(await git(repo, ['rev-parse', b]), tip);
    await git(repo, ['switch', 'main']);
    await git(repo, ['merge', '--ff-only', branch]);
    assert.deepEqual((await prune()).prunedBranches?.sort(), [branch, orphan].sort());
    assert.equal(fs.existsSync(worktreeDir), false);
  });

  it('local GC expires an archive symbolic ref without deleting its target branch', async (t) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-archive-symref-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const repo = path.join(root, 'repo');
    const baseDir = path.join(root, '.leaf-worktrees');
    await fsp.mkdir(baseDir);
    await initGitRepo(repo);
    const before = await git(repo, ['rev-parse', 'refs/heads/main']);
    const alias = 'refs/leaf/archive/alias';
    await git(repo, ['symbolic-ref', alias, 'refs/heads/main']);
    const pruner = createLocalWorktreePruner({
      env: { ...cleanCtxTestEnv(), LEAF_WORKTREE_BASE_DIR: baseDir },
      dataDir: path.join(root, 'data'),
      extraRepos: [repo],
      now: () => Date.now() + 40 * 86400_000,
    });
    const report = await pruner.pruneWorktrees({ baseDir, activeWorktrees: [] });
    assert.ok(report.expiredArchiveRefs?.includes(alias));
    assert.equal(await git(repo, ['rev-parse', 'refs/heads/main']), before);
    assert.equal(await git(repo, ['for-each-ref', alias]), '');
  });

  it('prefers the single known repo sibling for GC while still scanning additional roots', async t => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-gc-sibling-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const repo = path.join(root, 'repo');
    await initGitRepo(repo);
    const sibling = path.join(root, '.leaf-worktrees');
    const extra = path.join(root, '.worktrees');
    await fsp.mkdir(sibling);
    await fsp.mkdir(extra);
    const pruner = createLocalWorktreePruner({
      env: makeIsolatedEnv(root), dataDir: path.join(root, 'data'), extraBaseDirs: [extra],
    });
    const report = await pruner.pruneWorktrees({ activeWorktrees: [], sourceRepos: [repo], dryRun: true });
    assert.equal(report.baseDir, fs.realpathSync(sibling));
    assert.ok(report.scannedBaseDirs?.includes(fs.realpathSync(extra)));
  });

  it('local inline GC handles leaf/<actorId>/head, init leases, and clean coordinator shutdown', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i3781-i4277-i4363-'));
    t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
    const dataDir = path.join(tmp, 'data');
    const projectsDir = path.join(tmp, 'projects');
    const repoDir = path.join(projectsDir, 'demo-app');
    const worktreesDir = path.join(projectsDir, '.leaf-worktrees');
    await initGitRepo(repoDir);

    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir, LEAF_WORKTREE_GC_INTERVAL_MS: '0' });
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({ workspaceDir: repoDir }), 'utf8');

    const driver = createWorktreeDriver('git', worktreesDir);
    const liveWt = await driver.create({ sourceDir: repoDir, id: 'w-live', branch: 'leaf/w-live/head', baseDir: worktreesDir });
    const doneWt = await driver.create({ sourceDir: repoDir, id: 'w-done', branch: 'leaf/w-done/head', baseDir: worktreesDir });
    const wipWt = await driver.create({ sourceDir: repoDir, id: 'w-wip', branch: 'leaf/w-wip/head', baseDir: worktreesDir });
    const initLiveWt = await driver.create({ sourceDir: repoDir, id: 'w-init-live', branch: 'leaf/w-init-live/head', baseDir: worktreesDir });
    const initCrashedWt = await driver.create({ sourceDir: repoDir, id: 'w-init-crashed', branch: 'leaf/w-init-crashed/head', baseDir: worktreesDir });

    await fsp.writeFile(path.join(wipWt.worktreeDir, 'wip.txt'), 'unmerged change\n', 'utf8');
    await git(repoDir, ['branch', 'leaf/w-orphan-merged/head', 'main']);

    const oldTime = Date.now() - 2 * 60 * 60 * 1000;
    for (const wt of [liveWt, doneWt, wipWt, initLiveWt, initCrashedWt]) await backdateTree(wt.worktreeDir, oldTime);

    const leasePathFor = (wtDir: string) => path.join(path.dirname(wtDir), `.leaf-init-${createHash('sha256').update(path.basename(wtDir)).digest('hex')}.lock`);
    const liveLeaseFile = leasePathFor(initLiveWt.worktreeDir);
    const crashedLeaseFile = leasePathFor(initCrashedWt.worktreeDir);
    await fsp.writeFile(liveLeaseFile, JSON.stringify({ pid: process.pid, host: os.hostname() }), 'utf8');
    await fsp.writeFile(crashedLeaseFile, JSON.stringify({ pid: 999_999_999, host: os.hostname() }), 'utf8');
    const staleSec = (Date.now() - 10 * 60 * 1000) / 1000;
    await fsp.utimes(crashedLeaseFile, staleSec, staleSec);

    const stack = await startLeafStack({ mode: 'local', dataDir, gatewayPort: 0, runnerCount: 0 }, env);
    const coordinator = stack.worktreeGcCoordinator!;
    try {
      assert.ok(coordinator);
      const ready = stack.ready as LocalInlineReadyInfo;
      const db = openKernelDb(ready.kernel.stateDbPath, { env });
      try {
        const now = Date.now();
        const ins = db.raw.prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES (?, 'worker', ?, ?, ?, ?)`);
        ins.run('w-live', 'w-live', 'running', liveWt.worktreeDir, now);
        ins.run('w-done', 'w-done', 'closed', doneWt.worktreeDir, now);
      } finally {
        db.close();
      }

      const landscape = await scanLocalWorktreeLandscape({ dataDir, stateDbPath: ready.kernel.stateDbPath, settingsPath: path.join(dataDir, 'settings.json'), env });
      const initEntry = landscape.worktrees.find((w) => w.path === fs.realpathSync(initLiveWt.worktreeDir));
      assert.equal(initEntry?.status, 'active');
      assert.equal(initEntry?.actorId, 'initializing');

      const pass = await coordinator.runOnce({ minAgeMs: 30 * 60 * 1000 });
      assert.equal(pass.ran, true);
      assert.equal(pass.report!.errors.length, 0, JSON.stringify(pass.report!.errors));

      assert.equal(fs.existsSync(doneWt.worktreeDir), false);
      assert.equal(fs.existsSync(initCrashedWt.worktreeDir), false);
      assert.equal(fs.existsSync(crashedLeaseFile), false);
      assert.equal(fs.existsSync(liveWt.worktreeDir), true);
      assert.equal(fs.existsSync(wipWt.worktreeDir), false);
      assert.equal(fs.existsSync(initLiveWt.worktreeDir), true);
      assert.equal(fs.existsSync(liveLeaseFile), true);

      const wipArchive = pass.report!.archived.find((a) => path.basename(a.worktreeDir) === 'w-wip');
      assert.ok(wipArchive, 'expired dirty orphan worktree must be soft-archived before removal');
      assert.equal(await git(repoDir, ['show', `${wipArchive!.archiveRef}:wip.txt`]), 'unmerged change');

      const remainingBranches = (await git(repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/leaf/'])).split('\n').filter(Boolean).sort();
      assert.ok(!remainingBranches.includes('leaf/w-done/head'));
      assert.ok(!remainingBranches.includes('leaf/w-init-crashed/head'));
      assert.ok(!remainingBranches.includes('leaf/w-orphan-merged/head'));
      assert.ok(!remainingBranches.includes('leaf/w-wip/head'));
      assert.ok(remainingBranches.includes('leaf/w-live/head'));
      assert.ok(remainingBranches.includes('leaf/w-init-live/head'));
    } finally {
      await stack.stop('TEST_CLEANUP');
    }

    const afterStop = await coordinator.runOnce();
    assert.equal(afterStop.ran, false);
    assert.equal(afterStop.skippedReason, 'stopped');
  });

  it('a separate data directory and socket cannot start a second writer', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'writer-'));
    const env = makeIsolatedEnv(tmp);
    const db = path.join(tmp, 'shared.db');
    const dataDir = path.join(tmp, 'a');
    const { child, ready } = await launch(tmp, env, [
      '--process-model', 'multi', '--runners', '0', '--data-dir', dataDir,
      '--state-db', db, '--socket', path.join(tmp, 'a.sock'),
    ]);
    t.after(async () => {
      await stopLeafLocalRuntime({ dataDir, env, force: true });
      await fsp.rm(tmp, { recursive: true, force: true });
    });
    const second = spawnSync(process.execPath, [
      BIN_LEAF_MJS, 'up', '--port', '0', '--runners', '0', '--data-dir', path.join(tmp, 'b'),
      '--state-db', db, '--socket', path.join(tmp, 'b.sock'),
    ], { env, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' });
    assert.equal(second.status, 1, second.stderr);
    assert.match(second.stderr, /State DB already in use/);
    assert.equal(readLocalInlineRuntimeState(dataDir)?.pid, child.pid);
    assert.equal((await fetch(ready.gateway.url + '/healthz')).status, 200);
  });

  const resolveAvailablePiAiPath = (): string | null => {
    try {
      const resolvedUrl = import.meta.resolve('@earendil-works/pi-ai');
      if (resolvedUrl.startsWith('file:')) {
        const resolvedFile = fileURLToPath(resolvedUrl);
        if (fs.existsSync(resolvedFile)) return resolvedFile;
      }
    } catch {
      // Fall back to explicit env or main worktree resolution below.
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
      // Ignore gitdir lookup errors in standalone non-git checkouts.
    }
    return null;
  };

  describe('leaf stop during a streaming request', { concurrency: 3 }, () => {
    for (const { name, args, outcome, custom, extraEnv } of [
      { name: 'inline', args: ['--shutdown-timeout-ms', '10000'], outcome: 'timeout' },
      { name: 'inline custom socket', args: ['--shutdown-timeout-ms', '10000'], outcome: 'timeout', custom: true },
      // Budget flow check: 1,200ms > 3,000ms / 3 proves unused stage budget flows to runner drain.
      { name: 'multi', args: ['--process-model', 'multi', '--shutdown-timeout-ms', '3000'], outcome: 'drain' },
      { name: 'server', args: ['--mode', 'server', '--host', '127.0.0.1', '--shutdown-timeout-ms', '3000'], outcome: 'drain' },
      // Explicit LEAF_RUNNER_DRAIN_MS > --shutdown-timeout-ms forces supervisor SIGKILL escalation.
      {
        name: 'multi short deadline',
        args: ['--process-model', 'multi', '--shutdown-timeout-ms', '800'],
        outcome: 'forced',
        extraEnv: { LEAF_RUNNER_DRAIN_MS: '5000' },
      },
    ]) {
      it(`leaf stop during a streaming request — ${name}`, async (t) => {
        const resolvedPiAiPath = resolveAvailablePiAiPath();
        if (!resolvedPiAiPath) {
          return t.skip('[CAPABILITY_SKIP] requires optional @earendil-works/pi-ai runtime');
        }
        const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'drain-'));
        const dataDir = path.join(tmp, 'data');
        const env = makeIsolatedEnv(tmp, {
          LEAF_DATA_DIR: dataDir,
          LEAF_PI_AI_PATH: process.env.LEAF_PI_AI_PATH?.trim() || resolvedPiAiPath,
          ...extraEnv,
        });
        delete env.LEAF_MODEL_PROVIDER;
        let calls = 0;
        let completed = false;
        const server = http.createServer((req, res) => {
          req.resume();
          if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
          calls++;
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.flushHeaders();
          if (outcome !== 'drain') return;
          const timer = setTimeout(() => {
            const chunk = { choices: [{ index: 0, delta: { content: 'done' }, finish_reason: 'stop' }] };
            res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
            completed = true;
          }, 1_200);
          res.once('close', () => clearTimeout(timer));
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        t.after(async () => {
          server.closeAllConnections();
          server.close();
          await stopLeafLocalRuntime({ dataDir, env, force: true });
          await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        });
        const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/v1`;
        const setup = spawnSync(process.execPath, [
          BIN_LEAF_MJS, 'setup', '--runtime', 'api', '--provider', 'custom', '--base-url', url,
          '--api-mode', 'chat', '--model', 'test-model', '--api-key-stdin', '--skip-local-models', '--json',
        ], { env, encoding: 'utf8', input: 'sk-local-test-only\n' });
        assert.equal(setup.status, 0, setup.stderr + setup.stdout);

        const socket = path.join(tmp, 'custom.sock');
        const { child, ready } = await launch(tmp, env, custom ? [...args, '--socket', socket] : args);
        const say = await fetch(ready.gateway.url + '/api/say', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'finish before shutdown' }),
        });
        assert.equal(say.status, 200, await say.text());
        await waitFor(() => calls > 0);
        const stop = (...flags: string[]) => execFile(process.execPath, [BIN_LEAF_MJS, 'stop', '--json', ...flags], { env });
        if (outcome === 'timeout') {
          await assert.rejects(stop('--timeout-ms', '250'), (err: { code: number; stdout: string }) =>
            err.code === 1 && /retry with --force/.test(JSON.parse(err.stdout).error));
          assert.equal(readLocalInlineRuntimeState(dataDir)?.pid, child.pid);
          assert.equal(readLocalInlineRuntimeState(dataDir)?.socketPath, ready.kernel.socketPath);
          if (custom) {
            assert.equal(ready.kernel.socketPath, resolveIpcEndpoint({ dataDir, explicit: socket, role: 'kernel' }).address);
            const competing = spawnSync(process.execPath, [BIN_LEAF_MJS, 'up', '--port', '0', '--runners', '0'], {
              env, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL',
            });
            assert.equal(competing.status, 1, competing.stderr);
            assert.match(competing.stderr, /already running/);
            assert.equal(readLocalInlineRuntimeState(dataDir)?.pid, child.pid);
          }
          // Keep well below the 7.68s inline drain grace so this still proves 2nd SIGTERM escalates
          // abort cleanly (forced: false), while leaving headroom for SQLite WAL checkpoint under load.
          const retry = JSON.parse((await stop('--force', '--timeout-ms', '2000')).stdout);
          assert.equal(retry.pid, child.pid);
          assert.equal(retry.ok, true, JSON.stringify(retry));
          assert.equal(retry.stopped, true);
          assert.equal(retry.forced, false);
          assert.equal(fs.existsSync(ready.kernel.socketPath), false, ready.kernel.socketPath);
          // Second SIGTERM escalates inline runner abort and releases the writer lock cleanly before SIGKILL.
          const next = await launch(tmp, env, ['--runners', '0']);
          assert.equal(JSON.parse((await stop()).stdout).pid, next.child.pid);
        } else {
          const result = JSON.parse((await stop()).stdout) as LeafStopResult;
          assert.equal(result.stopped, true);
          assert.equal(result.forced, outcome === 'forced');
          assert.match(formatLeafStopHuman(result), result.forced ? /SIGKILL/ : /stopped cleanly/);
          assert.equal(completed, outcome === 'drain');
          if (outcome === 'drain') {
            const db = new DatabaseSync(ready.kernel.stateDbPath, { readOnly: true });
            try {
              assert.deepEqual(db.prepare('SELECT status FROM turn_attempts').all().map(r => r.status), ['completed']);
              assert.ok(db.prepare('SELECT drained_at FROM inbox WHERE seq=1').get()?.drained_at);
            } finally {
              db.close();
            }
          }
        }
        assert.equal(isProcessAlive(child.pid!), false);
        assert.equal(readLocalInlineRuntimeState(dataDir), null);
        assert.equal(calls, 1);
      });
    }
  });

  it('a second database cannot take over the running directory or its stop target', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i4425-'));
    const env = makeIsolatedEnv(tmp);
    const dataDir = path.join(tmp, 'data');
    const first = path.join(tmp, 'first', 'state.db');
    const second = path.join(tmp, 'second', 'state.db');
    const args = ['--data-dir', dataDir, '--runners', '0'];
    const { child, ready } = await launch(tmp, env, [...args, '--state-db', first]);
    t.after(async () => {
      child.kill();
      await fsp.rm(tmp, { recursive: true, force: true });
    });
    const record = readLocalInlineRuntimeState(dataDir);
    for (const model of ['inline', 'multi']) {
      const result = spawnSync(process.execPath, [BIN_LEAF_MJS, 'up', ...args, '--port', '0', '--state-db', second, '--process-model', model], { env, encoding: 'utf8', timeout: 10_000 });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /already running/);
      for (const value of [String(child.pid), first, ready.gateway.url]) assert.ok(result.stderr.includes(value), result.stderr);
      assert.deepEqual(readLocalInlineRuntimeState(dataDir), record);
      assert.equal(fs.existsSync(second), false);
    }
    const { stdout } = await execFile(process.execPath, [BIN_LEAF_MJS, 'stop', '--data-dir', dataDir, '--json'], { env });
    assert.equal(JSON.parse(stdout).pid, child.pid);
    assert.equal(isProcessAlive(child.pid!), false);
  });

  it('status and uninstall discover the recorded database unless explicitly overridden', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i4426-'));
    const env = makeIsolatedEnv(tmp);
    const dataDir = path.join(tmp, 'data');
    const dbPath = path.join(tmp, 'custom.db');
    const repo = path.join(tmp, 'repo');
    await initGitRepo(repo);
    const wt = path.join(tmp, '.leaf-worktrees', 'sample');
    await git(repo, ['worktree', 'add', '-b', 'leaf/sample', wt]);
    const db = openKernelDb(dbPath);
    db.raw.prepare("INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('sample', 'worker', 'sample', 'closed', ?, ?)").run(wt, Date.now());
    db.close();
    const { child } = await launch(tmp, env, ['--data-dir', dataDir, '--state-db', dbPath, '--runners', '0']);
    t.after(async () => {
      child.kill();
      await fsp.rm(tmp, { recursive: true, force: true });
    });
    const cli = async (verb: string, ...args: string[]) => JSON.parse((await execFile(process.execPath, [BIN_LEAF_MJS, verb, '--data-dir', dataDir, '--json', ...args], { env })).stdout);
    const status = await cli('status');
    assert.equal(status.stateDbPath, dbPath);
    assert.equal(status.stateDbExists, true);
    assert.equal(status.stateDbBytes, fs.statSync(dbPath).size);
    assert.equal((await cli('uninstall')).worktrees[0].path, fs.realpathSync(wt));
    const override = ['--state-db', path.join(tmp, 'missing.db')];
    assert.equal((await cli('status', ...override)).stateDbExists, false);
    assert.deepEqual((await cli('uninstall', ...override)).worktrees, []);
    await cli('stop');
  });

  it('sweeps dead OAR control dirs at runtime startup and on the maintenance timer without a new launch', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-runtime-oar-'));
    t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
    const env = makeIsolatedEnv(tmp);
    const dataDir = resolveDefaultLocalDataDir({ env });
    const candidate = async (name: string, pid = 2147483646) => {
      const dir = path.join(env.TMPDIR!, `leaf-oar-ctrl-${name}`);
      await fsp.mkdir(dir);
      await fsp.writeFile(path.join(dir, 'owner.json'), JSON.stringify({ pid, createdAt: 0 }));
      await fsp.utimes(dir, new Date(0), new Date(0));
      return dir;
    };
    const live = await candidate('live', process.pid);
    const startup = await candidate('startup');
    const exit = Promise.withResolvers<void>();
    t.mock.timers.enable({ apis: ['setInterval'] });
    const stack = await withLocalRuntimeStartup(dataDir, env, async () => ({
      exited: exit.promise,
      stop: async () => exit.resolve(),
    }));
    try {
      await waitFor(() => !fs.existsSync(startup));
      const periodic = await candidate('periodic');
      t.mock.timers.tick(15 * 60 * 1000);
      await waitFor(() => !fs.existsSync(periodic));
      assert.ok(fs.existsSync(live));
    } finally {
      await stack.stop();
    }
    await waitFor(() => !sharedTempInUse(env.TMPDIR!));
    const stale = await candidate('uninstall');
    const report = await runLeafUninstall({ env, dryRun: false });
    assert.equal(report.ok, true, JSON.stringify(report.errors));
    assert.equal(fs.existsSync(stale), false);
    assert.ok(fs.existsSync(live));
  });

  it('only an idle default directory may clean shared worker files', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i4427-'));
    const env = makeIsolatedEnv(tmp, { XDG_DATA_HOME: '', LOCALAPPDATA: path.join(tmp, 'local') });
    const custom = path.join(env.HOME!, 'other', 'leaf');
    const workers = path.join(env.TMPDIR!, process.getuid ? `leaf-workers-${process.getuid()}` : 'leaf-workers');
    await fsp.mkdir(workers);
    const file = path.join(workers, 'live');
    await fsp.writeFile(file, 'keep');
    const { child } = await launch(tmp, env, ['--data-dir', custom, '--runners', '0']);
    t.after(async () => {
      child.kill();
      await fsp.rm(tmp, { recursive: true, force: true });
    });
    for (const dryRun of [true, false]) {
      const report = await runLeafUninstall({ env, dryRun });
      assert.ok(report.skipped.some((s) => s.reason === 'shared_temp_in_use'));
      assert.equal(await fsp.readFile(file, 'utf8'), 'keep');
    }
    for (const dryRun of [true, false]) {
      const report = await runLeafUninstall({ env, dryRun, dataDir: custom });
      assert.ok(report.skipped.some((s) => s.reason === 'shared_temp_non_default_data_dir'));
      assert.equal(await fsp.readFile(file, 'utf8'), 'keep');
    }
    assert.equal(isProcessAlive(child.pid!), false);
    assert.equal(fs.existsSync(custom), false);
    await runLeafUninstall({ env, dryRun: false });
    assert.equal(fs.existsSync(file), false);
  });

  it('uninstalling an isolated directory preserves the default gateway and worker files', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i4427-default-'));
    const env = makeIsolatedEnv(tmp, { XDG_DATA_HOME: '', LOCALAPPDATA: path.join(tmp, 'local') });
    const custom = path.join(env.HOME!, 'other', 'leaf');
    await fsp.mkdir(custom, { recursive: true });
    const { child, ready } = await launch(tmp, env, ['--runners', '0']);
    t.after(async () => {
      child.kill();
      await fsp.rm(tmp, { recursive: true, force: true });
    });
    const workers = path.join(env.TMPDIR!, process.getuid ? `leaf-workers-${process.getuid()}` : 'leaf-workers');
    await fsp.mkdir(workers, { recursive: true });
    const file = path.join(workers, 'live');
    await fsp.writeFile(file, 'keep');
    const { stdout } = await execFile(process.execPath, [BIN_LEAF_MJS, 'uninstall', '--data-dir', custom, '--apply', '--json'], { env });
    const report = JSON.parse(stdout) as LeafUninstallReport;
    assert.ok(report.skipped.some((s) => s.target === fs.realpathSync(workers) && s.reason === 'shared_temp_non_default_data_dir'));
    assert.equal(fs.existsSync(custom), false);
    assert.equal(await fsp.readFile(file, 'utf8'), 'keep');
    assert.equal((await fetch(`${ready.gateway.url}/healthz`)).ok, true);
    await execFile(process.execPath, [BIN_LEAF_MJS, 'stop'], { env });
  });

  it('local GC rechecks a stale coordinator snapshot and repeats safely after lease expiry', async (t) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-local-recheck-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const repo = path.join(root, 'repo');
    const baseDir = path.join(root, '.leaf-worktrees');
    const stateDbPath = path.join(root, 'state.db');
    const env = makeIsolatedEnv(root, {});
    await initGitRepo(repo);
    const driver = createWorktreeDriver('git', baseDir);
    const create = async (id: string) => (await driver.create({ sourceDir: repo, id, branch: `leaf/${id}/head`, baseDir })).worktreeDir;
    const running = await create('running');
    const leased = await create('leased');
    const dirty = await create('dirty');
    const killed = await create('killed');
    await fsp.writeFile(path.join(dirty, 'draft'), 'unfinished');
    const unknown = path.join(baseDir, 'unknown');
    await fsp.mkdir(unknown);
    await fsp.writeFile(path.join(unknown, 'draft'), 'unverified');
    const heldBranch = 'leaf/held/head';
    await git(repo, ['branch', heldBranch]);
    const db = openKernelDb(stateDbPath, { env });
    t.after(() => db.close());
    const actor = db.raw.prepare("INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES (?, 'worker', ?, ?, ?, ?)");
    actor.run('running', 'running', 'running', running, Date.now());
    actor.run('killed', 'killed', 'killed', killed, Date.now());
    const lease = db.raw.prepare(`INSERT INTO worktree_leases (lease_id, node_id, actor_id, worktree_path, branch, status, acquired_at, heartbeat_at, expires_at) VALUES (?, 'local', ?, ?, ?, ?, 1, 1, 2)`);
    lease.run('1', 'leased', leased, 'leaf/leased/head', 'active');
    lease.run('2', 'other', path.join(baseDir, 'other'), heldBranch, 'waiting_node');
    const pruner = createLocalWorktreePruner({ stateDbPath, env, extraRepos: [repo] });
    const run = () => pruner.pruneWorktrees({ activeWorktrees: [], baseDir, minAgeMs: 0 });
    const first = await run();
    assert.deepEqual(first.errors, []);
    assert.deepEqual(first.pruned.sort(), [dirty, killed].sort());
    assert.equal(first.archived.length, 1);
    assert.equal(first.archived[0]!.worktreeDir, dirty);
    assert.equal(await git(repo, ['show', `${first.archived[0]!.archiveRef}:draft`]), 'unfinished');
    assert.deepEqual(first.prunedBranches?.sort(), ['leaf/dirty/head', 'leaf/killed/head']);
    assert.ok(fs.existsSync(leased));
    assert.ok(await git(repo, ['branch', '--list', heldBranch]));
    db.raw.exec("UPDATE worktree_leases SET status = 'expired'");
    const second = await run();
    assert.deepEqual(second.pruned, [leased]);
    assert.deepEqual(second.prunedBranches, [heldBranch, 'leaf/leased/head']);
    const third = await run();
    assert.deepEqual(third.errors, []);
    assert.deepEqual(third.pruned, []);
    assert.deepEqual(third.prunedBranches ?? [], []);
    assert.ok(fs.existsSync(running));
    assert.equal(fs.existsSync(dirty), false);
    assert.equal(await fsp.readFile(path.join(unknown, 'draft'), 'utf8'), 'unverified');
  });

  it('local GC protects recoverable issue sessions and idle archives, then reclaims them after unbinding', async (t) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-local-issue-session-gc-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const repo = path.join(root, 'repo');
    const baseDir = path.join(root, '.leaf-worktrees');
    const stateDbPath = path.join(root, 'state.db');
    const env = makeIsolatedEnv(root, {});
    await initGitRepo(repo);
    const driver = createWorktreeDriver('git', baseDir);
    const createWt = async (id: string, branch = `leaf/${id}/head`) => {
      const wt = await driver.create({ sourceDir: repo, id, branch, baseDir });
      return { id, branch, dir: wt.worktreeDir };
    };
    const leadExited = await createWt('w-lead-exited');
    const candClosed = await createWt('w-cand-closed');
    const idleArchived = await createWt('w-idle-archived');
    const leadKilled = await createWt('w-lead-killed');
    const helperExited = await createWt('w-helper-exited');

    const db = openKernelDb(stateDbPath, { env });
    t.after(() => db.close());
    const now = Date.now();
    const insertActor = db.raw.prepare(
      `INSERT INTO actors (id, kind, name, status, work_dir, workspace_json, updated_at)
       VALUES (?, 'worker', ?, ?, ?, ?, ?)`,
    );
    const register = (wt: { id: string; branch: string; dir: string }, status: string) => {
      insertActor.run(
        wt.id,
        wt.id,
        status,
        wt.dir,
        JSON.stringify({ kind: 'worktree', id: wt.id, root: wt.dir, repo, branch: wt.branch, writeScope: ['.'] }),
        now,
      );
    };
    register(leadExited, 'exited');
    register(candClosed, 'closed');
    register(idleArchived, 'closed');
    register(leadKilled, 'killed');
    register(helperExited, 'exited');

    const insertSession = db.raw.prepare(
      `INSERT INTO actor_issue_sessions (actor_id, issue_id, role, bound_work_dir, created_at)
       VALUES (?, 'issue-1', ?, ?, ?)`,
    );
    insertSession.run(leadExited.id, 'lead', leadExited.dir, now);
    insertSession.run(candClosed.id, 'candidate', candClosed.dir, now);
    insertSession.run(leadKilled.id, 'lead', leadKilled.dir, now);
    insertSession.run(helperExited.id, 'helper', helperExited.dir, now);
    db.raw.prepare('INSERT INTO idle_worker_archives (actor_id, closed_at) VALUES (?, ?)').run(idleArchived.id, now);

    for (const liveOnly of [false, true]) {
      const snap = readDbWorktreeSnapshot(stateDbPath, liveOnly);
      for (const kept of [leadExited, candClosed, idleArchived]) {
        assert.equal(snap.activePaths.has(fs.realpathSync(kept.dir)), true, `liveOnly=${liveOnly} path ${kept.id}`);
        assert.equal(snap.activeBranches.has(kept.branch), true, `liveOnly=${liveOnly} branch ${kept.id}`);
      }
      for (const drop of [leadKilled, helperExited]) {
        assert.equal(snap.activePaths.has(fs.realpathSync(drop.dir)), false, `liveOnly=${liveOnly} path ${drop.id}`);
        assert.equal(snap.activeBranches.has(drop.branch), false, `liveOnly=${liveOnly} branch ${drop.id}`);
      }
    }

    const pruner = createLocalWorktreePruner({ stateDbPath, env, extraRepos: [repo] });
    const run = () => pruner.pruneWorktrees({ activeWorktrees: [], baseDir, minAgeMs: 0 });
    const first = await run();
    assert.deepEqual(first.errors, []);
    assert.deepEqual(
      first.pruned.map((p) => fs.realpathSync(path.dirname(p)) + path.sep + path.basename(p)).sort(),
      [leadKilled.dir, helperExited.dir].map((p) => fs.realpathSync(path.dirname(p)) + path.sep + path.basename(p)).sort(),
    );
    assert.deepEqual(first.prunedBranches?.sort(), [helperExited.branch, leadKilled.branch].sort());
    for (const kept of [leadExited, candClosed, idleArchived]) {
      assert.equal(fs.existsSync(kept.dir), true, `first pass must keep ${kept.id}`);
      assert.ok(await git(repo, ['branch', '--list', kept.branch]), `first pass must keep branch ${kept.branch}`);
    }

    // Archive/unbind sessions and clear idle archive -> next GC pass reclaims disk and branches cleanly.
    db.raw.prepare("UPDATE actor_issue_sessions SET role = 'archived' WHERE actor_id = ?").run(leadExited.id);
    db.raw.prepare('DELETE FROM actor_issue_sessions WHERE actor_id = ?').run(candClosed.id);
    db.raw.prepare('DELETE FROM idle_worker_archives WHERE actor_id = ?').run(idleArchived.id);

    const second = await run();
    assert.deepEqual(second.errors, []);
    assert.equal(second.pruned.length, 3);
    assert.deepEqual(second.prunedBranches?.sort(), [candClosed.branch, idleArchived.branch, leadExited.branch].sort());
    for (const released of [leadExited, candClosed, idleArchived]) {
      assert.equal(fs.existsSync(released.dir), false, `second pass must remove ${released.id}`);
      assert.equal(await git(repo, ['branch', '--list', released.branch]), '');
    }
  });

  it('local GC aborts before removal when the configured state database is unreadable', async (t) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-local-db-error-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const repo = path.join(root, 'repo');
    const baseDir = path.join(root, '.leaf-worktrees');
    const stateDbPath = path.join(root, 'state.db');
    await initGitRepo(repo);
    await fsp.writeFile(stateDbPath, 'invalid database');
    const { worktreeDir } = await createWorktreeDriver('git', baseDir).create({ sourceDir: repo, id: 'held', branch: 'leaf/held/head', baseDir });
    const pruner = createLocalWorktreePruner({ stateDbPath, env: makeIsolatedEnv(root, {}) });
    await assert.rejects(pruner.pruneWorktrees({ activeWorktrees: [], baseDir, minAgeMs: 0 }), /database/i);
    assert.ok(fs.existsSync(worktreeDir));
  });

  it('prunes workspace worktrees under a symlinked temp parent even when dataDir/worktrees does not exist yet', {
    skip: process.platform === 'win32',
  }, async (t) => {
    const outer = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-symlink-tmp-gc-'));
    t.after(() => fsp.rm(outer, { recursive: true, force: true }));
    const realTmp = path.join(outer, 'real-tmp');
    const symlinkTmp = path.join(outer, 'sym-tmp');
    await fsp.mkdir(realTmp, { recursive: true });
    await fsp.symlink(realTmp, symlinkTmp);

    const dataDir = path.join(symlinkTmp, 'data');
    const projectsDir = path.join(symlinkTmp, 'projects');
    const repoDir = path.join(projectsDir, 'demo-app');
    const siblingWorktreesDir = path.join(projectsDir, '.leaf-worktrees');
    await fsp.mkdir(dataDir, { recursive: true });
    await initGitRepo(repoDir);
    await fsp.writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({ workspaceDir: repoDir }), 'utf8');

    const driver = createWorktreeDriver('git', siblingWorktreesDir);
    const orphanWt = await driver.create({
      sourceDir: repoDir,
      id: 'w-sym-orphan',
      branch: 'leaf/w-sym-orphan/head',
      baseDir: siblingWorktreesDir,
    });
    await backdateTree(orphanWt.worktreeDir, Date.now() - 2 * 60 * 60 * 1000);

    const customWorktreeBase = path.join(dataDir, 'custom-worktrees');
    const baseEnv = makeIsolatedEnv(symlinkTmp, {
      LEAF_DATA_DIR: dataDir,
      LEAF_WORKTREE_BASE_DIR: customWorktreeBase,
    });
    const cfg = loadLeafUpConfig({ mode: 'local', dataDir, gatewayPort: 0, runnerCount: 0 }, baseEnv);
    const stackEnv = buildLeafStackEnv(cfg, baseEnv);
    assert.equal(stackEnv.LEAF_WORKTREE_BASE_DIR, path.resolve(customWorktreeBase));
    assert.equal(fs.existsSync(customWorktreeBase), false);

    const pruner = createLocalWorktreePruner({ dataDir, env: stackEnv });
    const report = await pruner.pruneWorktrees({ activeWorktrees: [], minAgeMs: 30 * 60 * 1000 });
    assert.notEqual(report.skippedReason, 'unsafe_base_dir');
    assert.equal(report.errors.length, 0, JSON.stringify(report.errors));
    assert.equal(fs.existsSync(orphanWt.worktreeDir), false);

    // An actual symlinked dataDir/worktrees pointing outside dataDir must still be refused.
    const outsideDir = path.join(outer, 'outside-worktrees');
    await fsp.mkdir(outsideDir, { recursive: true });
    const sneakyWorktrees = path.join(dataDir, 'worktrees');
    await fsp.symlink(outsideDir, sneakyWorktrees);
    const sneakyEnv = makeIsolatedEnv(symlinkTmp, {
      LEAF_DATA_DIR: dataDir,
      LEAF_WORKTREE_BASE_DIR: sneakyWorktrees,
    });
    const sneakyReport = await createLocalWorktreePruner({ dataDir, env: sneakyEnv }).pruneWorktrees({
      activeWorktrees: [],
      minAgeMs: 0,
    });
    assert.equal(sneakyReport.skippedReason, 'unsafe_base_dir');
  });
});

describe('CLI P1 safety fixes: uninstall path depth, leaf up exit code & node-daemon revocation', () => {
  const { makeDir, cleanup } = createTempDirTracker();
  afterEach(cleanup);

  it('refuses root and depth-1 POSIX/Windows directories while allowing depth >= 2 data directories', async () => {
    const testEnv: NodeJS.ProcessEnv = { HOME: '/Users/alice', TMPDIR: '/tmp' };
    for (const unsafePosix of ['/', '/home', '/Users', '/opt', '/var', '/etc', '/tmp', '/usr', '/private/etc', '/private/var', '/private/tmp', '/private/var/tmp']) {
      assert.equal(isSafeUninstallDataDir(unsafePosix, testEnv, 'linux'), false, `expected unsafe on linux: ${unsafePosix}`);
    }
    for (const unsafeDarwin of ['/etc', '/private/etc', '/PRIVATE/ETC', '/private/var', '/private/tmp', '/private/var/tmp', '/System', '/system', '/Library', '/library', '/usr', '/var']) {
      assert.equal(isSafeUninstallDataDir(unsafeDarwin, testEnv, 'darwin'), false, `expected unsafe on darwin: ${unsafeDarwin}`);
    }
    for (const safePosix of ['/tmp/test-leaf-data', '/private/tmp/test-leaf-data', '/Users/alice/.leaf']) {
      assert.equal(isSafeUninstallDataDir(safePosix, testEnv, 'linux'), true, `expected safe on linux: ${safePosix}`);
      assert.equal(isSafeUninstallDataDir(safePosix, testEnv, 'darwin'), true, `expected safe on darwin: ${safePosix}`);
    }
    assert.equal(isSafeUninstallDataDir('/Users/alice', testEnv, 'linux'), false);

    const winEnv: NodeJS.ProcessEnv = { USERPROFILE: 'C:\\Users\\alice', TEMP: 'C:\\Temp' };
    for (const unsafeWin of ['C:\\', 'C:\\Users', 'C:\\Windows', 'D:\\opt']) {
      assert.equal(isSafeUninstallDataDir(unsafeWin, winEnv, 'win32'), false);
    }
    for (const safeWin of ['C:\\Users\\alice\\.leaf', 'C:\\Temp\\test-leaf-data']) {
      assert.equal(isSafeUninstallDataDir(safeWin, winEnv, 'win32'), true);
    }

    const tmp = makeDir('i4195-fs-');
    const gitDir = path.join(tmp, 'some-repo');
    fs.mkdirSync(path.join(gitDir, '.git'), { recursive: true });
    assert.equal(isSafeUninstallDataDir(gitDir, testEnv), false);

    if (process.platform !== 'win32') {
      const sneakyLink = path.join(tmp, 'sneaky-etc-link');
      fs.symlinkSync('/etc', sneakyLink);
      assert.equal(isSafeUninstallDataDir(sneakyLink, testEnv), false);

      const sneakyVarLink = path.join(tmp, 'sneaky-var-link');
      fs.symlinkSync('/var', sneakyVarLink);
      assert.equal(isSafeUninstallDataDir(sneakyVarLink, testEnv), false);

      const isolatedEnv = cleanCtxTestEnv({ HOME: path.join(tmp, 'home') });
      fs.mkdirSync(path.join(tmp, 'home'), { recursive: true });
      const etcReport = await runLeafUninstall({ dataDir: '/etc', dryRun: true, tmpDirs: [path.join(tmp, 'empty-tmp')], env: isolatedEnv });
      assert.equal(etcReport.dataDir.action, 'refused_unsafe');
      assert.ok(etcReport.skipped.some((s) => s.reason === 'unsafe_data_dir_refused'));

      const safeDataDir = path.join(tmp, 'leaf-data');
      fs.mkdirSync(safeDataDir, { recursive: true });
      const safeReport = await runLeafUninstall({ dataDir: safeDataDir, dryRun: true, tmpDirs: [path.join(tmp, 'empty-tmp')], env: isolatedEnv });
      assert.equal(safeReport.dataDir.action, 'remove');
    }
  });

  it('exits with code 1 when leaf-gateway crashes and code 0 on graceful SIGTERM', async () => {
    const spawnLeafUp = async (tag: string) => {
      const tmp = makeDir(`i4203-${tag}-`);
      const homeDir = path.join(tmp, 'home');
      const dataDir = path.join(tmp, 'data');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });
      const env = cleanCtxTestEnv({
        HOME: homeDir, LEAF_MODE: 'server', LEAF_PROCESS_MODEL: 'multi', LEAF_REQUIRE_AUTH: '0',
        LEAF_CONSOLE_DIST_DIR: 'none', LEAF_MODEL_PROVIDER: 'mock', LEAF_SANDBOX_MODE: 'lightweight',
        LEAF_CONTAINER_ISOLATED: '1', LEAF_TEST_FAST_SQLITE: '1',
      });
      const child = spawn(
        process.execPath,
        [LEAF_ENTRY, 'up', '--mode', 'server', '--process-model', 'multi', '--data-dir', dataDir, '--host', '127.0.0.1', '--port', '0', '--runners', '0', '--startup-timeout-ms', '15000', '--shutdown-timeout-ms', '5000', '--json'],
        { env, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const stderrLines: string[] = [];
      const errRl = readline.createInterface({ input: child.stderr! });
      errRl.on('line', (line) => stderrLines.push(line));
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once('exit', (code, signal) => { errRl.close(); resolve({ code, signal }); });
      });
      const ready = await new Promise<{ gateway: { pid: number; url: string }; kernel: { pid: number } }>((resolve, reject) => {
        const rl = readline.createInterface({ input: child.stdout! });
        const timer = setTimeout(() => { rl.close(); reject(new Error(`Timed out waiting for leaf.ready. stderr=${stderrLines.join('\n')}`)); }, 15_000);
        rl.on('line', (line) => {
          try {
            const parsed = JSON.parse(line) as { event?: string; gateway?: { pid: number; url: string }; kernel?: { pid: number } };
            if (parsed.event === 'leaf.ready' && parsed.gateway?.pid && parsed.kernel?.pid) {
              clearTimeout(timer);
              rl.close();
              resolve({ gateway: parsed.gateway, kernel: parsed.kernel });
            }
          } catch {
            // ignore non-JSON line
          }
        });
        void exitPromise.then(({ code, signal }) => { clearTimeout(timer); rl.close(); reject(new Error(`leaf up exited early (code=${code}, signal=${signal})`)); });
      });
      return { child, ready, exitPromise };
    };

    const crashRun = await spawnLeafUp('crash');
    try {
      process.kill(crashRun.ready.gateway.pid, 'SIGKILL');
      assert.equal((await crashRun.exitPromise).code, 1);
    } finally {
      try { crashRun.child.kill('SIGKILL'); } catch { /* already exited */ }
    }

    const cleanRun = await spawnLeafUp('graceful');
    try {
      cleanRun.child.kill('SIGTERM');
      assert.equal((await cleanRun.exitPromise).code, 0);
    } finally {
      try { cleanRun.child.kill('SIGKILL'); } catch { /* already exited */ }
    }
  });

  for (const status of [401, 403] as const) {
    it(`exits cleanly with non-zero exit code on credential_revoked:http_${status} during reconnect`, async () => {
      const tmp = makeDir(`i4204-${status}-`);
      const dataDir = path.join(tmp, 'node-data');
      fs.mkdirSync(dataDir, { recursive: true });
      const nodeId = `node-revoked-${status}`;
      const token = `tok-revoked-${status}`;
      let rejectStatus: 401 | 403 | null = null;

      const wssServer = new ControlPlaneWssServer({ nodeTokens: { [nodeId]: token } });
      const httpServer = http.createServer();
      httpServer.on('upgrade', (req, socket, head) => {
        if (rejectStatus !== null) {
          const label = rejectStatus === 401 ? 'Unauthorized' : 'Forbidden';
          const reasonHeader = rejectStatus === 403 ? 'X-Leaf-Auth-Reason: forbidden\r\n' : 'X-Leaf-Auth-Reason: credential_revoked\r\n';
          socket.end(`HTTP/1.1 ${rejectStatus} ${label}\r\n${reasonHeader}Connection: close\r\nContent-Length: 0\r\n\r\n`);
          return;
        }
        wssServer.handleUpgrade(req, socket, head);
      });
      await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
      const addr = httpServer.address();
      assert.ok(addr && typeof addr === 'object');
      const url = `ws://127.0.0.1:${addr.port}/ws/node`;

      let daemon: RunningNodeDaemon | null = null;
      try {
        const events: Array<Record<string, unknown>> = [];
        const disconnectReasons: string[] = [];
        daemon = await startNodeDaemon({
          nodeId, url, token, mode: 'remote-cas', placement: 'desktop', dataDir,
          capabilitiesConfigPath: false, reconnectBaseMs: 25, reconnectMaxMs: 50, drainGraceMs: 5_000, abortGraceMs: 500,
          emitLogs: false, onEvent: (ev) => events.push(ev), onDisconnected: (r) => disconnectReasons.push(r),
          executeRemoteTurn: async () => ({ outcome: 'ok' }),
        });

        await waitFor(() => wssServer.listNodes().some((n) => n.nodeId === nodeId && n.connected), 3_000);
        rejectStatus = status;
        assert.equal(wssServer.disconnectNode(nodeId, 'server_restart'), true);

        await Promise.race([
          daemon.done,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`daemon.done hung after HTTP ${status}`)), 4_000)),
        ]);
        assert.equal(daemon.exitCode, 1);
        assert.ok(disconnectReasons.includes(`credential_revoked:http_${status}`));
        assert.ok(events.some((e) => e.event === 'node.fatal_disconnect' && e.reason === `credential_revoked:http_${status}` && e.exitCode === 1));
        assert.ok(events.some((e) => e.event === 'node.stopped' && e.exitCode === 1));
        daemon = null;

        rejectStatus = null;
        const runPromise = runNodeDaemon(
          {
            nodeId, url, token, mode: 'remote-cas', transportMode: 'remote-cas', placement: 'desktop',
            runtimes: [{ agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' }],
            explicitAgents: false, json: false, dataDir, drainGraceMs: 5_000,
          },
          cleanCtxTestEnv({ LEAF_DATA_DIR: dataDir }),
        );
        await waitFor(() => wssServer.listNodes().some((n) => n.nodeId === nodeId && n.connected), 5_000);
        rejectStatus = status;
        assert.equal(wssServer.disconnectNode(nodeId, 'server_restart'), true);

        const exitCode = await Promise.race([
          runPromise,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`runNodeDaemon hung after HTTP ${status}`)), 5_000)),
        ]);
        assert.equal(exitCode, 1);
      } finally {
        if (daemon) await daemon.stop();
        await wssServer.close();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
    });
  }
});

describe('leaf uninstall env forwarding, dataDir retention on cleanup failure & Windows PID verification', { concurrency: 3 }, () => {
  it('honors LEAF_STATE_DB and LEAF_KERNEL_SOCK when --data-dir is omitted, while isolating them when --data-dir is explicit', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i4292-env-'));
    const dataDir = path.join(tmp, 'data');
    const externalDir = path.join(tmp, 'external');
    const externalDbPath = path.join(externalDir, 'custom-state.db');
    const externalTracesDir = path.join(externalDir, 'traces');
    const externalSockPath = process.platform === 'win32' ? `\\\\.\\pipe\\leaf-i4292-${process.pid}-${Date.now()}` : path.join(externalDir, 'custom-kernel.sock');
    const repoDir = path.join(tmp, 'workspace', 'ext-repo');
    const worktreesDir = path.join(tmp, 'workspace', '.leaf-worktrees');

    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.mkdir(externalTracesDir, { recursive: true });
    await fsp.writeFile(path.join(dataDir, 'marker.txt'), 'keep while running\n', 'utf8');
    await initGitRepo(repoDir);

    const wt = await createWorktreeDriver('git', worktreesDir).create({ sourceDir: repoDir, id: 'w-ext', branch: 'leaf/w-ext', baseDir: worktreesDir });
    const db = openKernelDb(externalDbPath);
    const server = new KernelServer(db, { socketPath: externalSockPath, tracesDir: externalTracesDir });
    let serverRunning = false;
    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir, LEAF_STATE_DB: externalDbPath, LEAF_KERNEL_SOCK: externalSockPath });

    try {
      const reports = managedReportWorkspace(externalDbPath, env, 'ensure');
      assert.ok(reports);
      db.raw.prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('w-ext', 'worker', 'w-ext', 'closed', ?, ?)`).run(wt.worktreeDir, Date.now());
      await server.start();
      serverRunning = true;

      const dry = await runLifecycleCli<LeafUninstallReport>(runLeafUninstallCli, ['--json'], env);
      assert.equal(dry.code, 0);
      const dryReport = dry.json();
      assert.equal(dryReport.runningInstance.running, true);
      assert.equal(dryReport.reportWorkspace?.path, reports);
      assert.ok(dryReport.knownRepos.includes(fs.realpathSync(repoDir)));
      assert.ok(dryReport.worktrees.some((w) => w.path === fs.realpathSync(wt.worktreeDir)));
      assert.ok(dryReport.branches.some((b) => b.branch === 'leaf/w-ext'));

      const blocked = await runLifecycleCli<LeafUninstallReport>(runLeafUninstallCli, ['--apply', '--json'], env);
      assert.equal(blocked.code, 1);
      const blockedReport = blocked.json();
      assert.equal(blockedReport.ok, false);
      assert.equal(blockedReport.runningInstance.running, true);
      assert.equal(blockedReport.runningInstance.stopped, false);
      assert.ok(blockedReport.errors.some((e) => e.error.includes(externalSockPath)));
      assert.ok(fs.existsSync(reports));
      assert.equal(fs.existsSync(dataDir), true);
      assert.equal(fs.existsSync(wt.worktreeDir), true);

      const isolatedDir = path.join(tmp, 'isolated-data');
      await fsp.mkdir(isolatedDir, { recursive: true });
      const isolated = await runLifecycleCli<LeafUninstallReport>(runLeafUninstallCli, ['--data-dir', isolatedDir, '--json'], env);
      assert.equal(isolated.code, 0);
      assert.equal(isolated.json().runningInstance.running, false);
      assert.equal(isolated.json().worktrees.length, 0);
      assert.equal(isolated.json().reportWorkspace, null);

      await server.close();
      serverRunning = false;

      const apply = await runLifecycleCli<LeafUninstallReport>(runLeafUninstallCli, ['--apply', '--json'], env);
      assert.equal(apply.code, 0, apply.stdout);
      assert.equal(apply.json().ok, true);
      assert.equal(fs.existsSync(reports), false);
      assert.equal(fs.existsSync(wt.worktreeDir), false);
      assert.equal(await git(repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/leaf/']), '');
      assert.equal(fs.existsSync(dataDir), false);
    } finally {
      if (serverRunning) await server.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('retains dataDir index when worktree removal fails so a retry without --repo rediscovers and cleans leftovers', async (t) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      t.skip('[PLATFORM_ONLY] requires non-root POSIX directory permissions to block worktree unlink');
      return;
    }
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i4292-wt-fail-'));
    const dataDir = path.join(tmp, 'data');
    const repoDir = path.join(tmp, 'workspace', 'repo-a');
    const worktreesDir = path.join(tmp, 'workspace', '.leaf-worktrees');
    await initGitRepo(repoDir);
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({ workspaceDir: repoDir }), 'utf8');
    const wt = await createWorktreeDriver('git', worktreesDir).create({ sourceDir: repoDir, id: 'w-locked', branch: 'leaf/w-locked', baseDir: worktreesDir });
    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir });
    let lockedContainer = false;

    try {
      await fsp.chmod(worktreesDir, 0o555);
      lockedContainer = true;

      const fail = await runLifecycleCli<LeafUninstallReport>(runLeafUninstallCli, ['--apply', '--json'], env);
      assert.equal(fail.code, 1);
      const failReport = fail.json();
      assert.equal(failReport.ok, false);
      assert.ok(failReport.errors.length >= 1);
      assert.equal(failReport.dataDir.action, 'keep');
      assert.equal(failReport.dataDir.removed, false);
      assert.ok(failReport.skipped.some((s) => s.target === path.resolve(dataDir) && s.reason.includes('retained_after_cleanup_error')));
      assert.equal(fs.existsSync(path.join(dataDir, 'settings.json')), true);
      assert.equal(fs.existsSync(wt.worktreeDir), true);

      await fsp.chmod(worktreesDir, 0o755);
      lockedContainer = false;

      const retry = await runLifecycleCli<LeafUninstallReport>(runLeafUninstallCli, ['--apply', '--json'], env);
      assert.equal(retry.code, 0, retry.stdout);
      const retryReport = retry.json();
      assert.equal(retryReport.ok, true);
      assert.equal(retryReport.dataDir.action, 'remove');
      assert.equal(retryReport.dataDir.removed, true);
      assert.equal(fs.existsSync(wt.worktreeDir), false);
      assert.equal(fs.existsSync(worktreesDir), false);
      assert.equal(await git(repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/leaf/']), '');
      assert.equal(fs.existsSync(dataDir), false);
    } finally {
      if (lockedContainer) await fsp.chmod(worktreesDir, 0o755).catch(() => {});
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('retains dataDir index when branch or archive ref deletion fails so a retry rediscovers and cleans them', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i4292-ref-fail-'));
    const dataDir = path.join(tmp, 'data');
    const repoDir = path.join(tmp, 'workspace', 'repo-b');
    await initGitRepo(repoDir);
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({ workspaceDir: repoDir }), 'utf8');
    await git(repoDir, ['branch', 'leaf/stuck-branch', 'main']);
    const archiveRef = 'refs/leaf/archive/stuck-20260101T000000000Z';
    await createArchiveRef(repoDir, archiveRef);

    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir });
    const leafRefsDir = path.join(repoDir, '.git', 'refs', 'heads', 'leaf');
    const archiveRefsDir = path.join(repoDir, '.git', 'refs', 'leaf', 'archive');
    const branchLock = path.join(leafRefsDir, 'stuck-branch.lock');
    const archiveLock = path.join(archiveRefsDir, 'stuck-20260101T000000000Z.lock');
    const useChmod = process.platform !== 'win32' && process.getuid?.() !== 0;

    try {
      if (useChmod) {
        await fsp.chmod(leafRefsDir, 0o555);
        await fsp.chmod(archiveRefsDir, 0o555);
      } else {
        await fsp.writeFile(branchLock, 'locked\n', 'utf8');
        await fsp.writeFile(archiveLock, 'locked\n', 'utf8');
      }

      const fail = await runLifecycleCli<LeafUninstallReport>(runLeafUninstallCli, ['--apply', '--json'], env);
      assert.equal(fail.code, 1);
      const failReport = fail.json();
      assert.equal(failReport.ok, false);
      assert.ok(failReport.errors.some((e) => e.target.endsWith(':leaf/stuck-branch')));
      assert.ok(failReport.errors.some((e) => e.target.endsWith(`:${archiveRef}`)));
      assert.equal(failReport.dataDir.action, 'keep');
      assert.equal(failReport.dataDir.removed, false);
      assert.equal(fs.existsSync(path.join(dataDir, 'settings.json')), true);

      if (useChmod) {
        await fsp.chmod(leafRefsDir, 0o755);
        await fsp.chmod(archiveRefsDir, 0o755);
      } else {
        await fsp.rm(branchLock, { force: true });
        await fsp.rm(archiveLock, { force: true });
      }

      const retry = await runLifecycleCli<LeafUninstallReport>(runLeafUninstallCli, ['--apply', '--json'], env);
      assert.equal(retry.code, 0, retry.stdout);
      assert.equal(retry.json().ok, true);
      assert.equal(retry.json().dataDir.removed, true);
      assert.equal(await git(repoDir, ['for-each-ref', 'refs/heads/leaf/', 'refs/leaf/archive/']), '');
      assert.equal(fs.existsSync(dataDir), false);
    } finally {
      if (useChmod) {
        await fsp.chmod(leafRefsDir, 0o755).catch(() => {});
        await fsp.chmod(archiveRefsDir, 0o755).catch(() => {});
      }
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('inspectProcessCmdline queries Win32_Process.CommandLine via hidden PowerShell Base64 UTF-8 on win32 without [Console]::OutputEncoding and fails closed on errors', async () => {
    const calls: Array<{ file: string; args: readonly string[]; windowsHide?: boolean }> = [];
    const expectedCmdline =
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\张三\\AppData\\Roaming\\npm\\node_modules\\leaf-agent\\bin\\leaf.mjs" up';
    const cmdline = await inspectProcessCmdline(4242, 'win32', {
      execFileFn: async (file, args, options) => {
        calls.push({ file, args, windowsHide: options.windowsHide });
        return { stdout: `${Buffer.from(expectedCmdline, 'utf8').toString('base64')}\r\n` };
      },
    });
    assert.equal(cmdline, expectedCmdline);
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.file, /powershell\.exe$/i);
    assert.equal(calls[0]!.windowsHide, true);
    assert.ok(calls[0]!.args.includes('-NoProfile'));
    assert.ok(calls[0]!.args.includes('-NonInteractive'));
    const psCmd = calls[0]!.args[calls[0]!.args.length - 1] ?? '';
    assert.match(psCmd, /Get-CimInstance Win32_Process -Filter "ProcessId=4242"/);
    assert.match(psCmd, /ToBase64String/);
    assert.doesNotMatch(psCmd, /\[Console\]::OutputEncoding/);

    assert.equal(await inspectProcessCmdline(4242, 'win32', { execFileFn: async () => ({ stdout: '   \r\n' }) }), null);
    assert.equal(await inspectProcessCmdline(4242, 'win32', { execFileFn: async () => { throw new Error('WMI unavailable'); } }), null);
    assert.equal(await inspectProcessCmdline(0, 'win32'), null);
    assert.equal(await inspectProcessCmdline(-5, 'win32'), null);
  });

  it('inspectProcessCmdline asks macOS ps for unlimited command width', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const cmdline = await inspectProcessCmdline(4242, 'darwin', {
      execFileFn: async (file, args) => {
        calls.push({ file, args });
        return { stdout: '/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/leaf.mjs up\n' };
      },
    });
    assert.ok(cmdline?.includes('/Applications/Leaf Agent.app/'));
    assert.deepEqual(calls, [{ file: 'ps', args: ['-ww', '-p', '4242', '-o', 'command='] }]);
  });

  it('checks the actual linked Node script with flags before the script or before up', async t => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] POSIX global bin symlinks');
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'global bin '));
    t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
    const script = path.join(tmp, 'leaf');
    await fsp.symlink(BIN_LEAF_MJS, script);
    assert.ok(isLeafRuntimeCommandLine(`node "${script}" --port 3141 up`));
    assert.ok(isLeafRuntimeCommandLine(`"/usr/bin/node" --no-warnings '${script}' up`));
    assert.ok(isLeafRuntimeCommandLine(`node --require ./preload.js "${script}" up`));
    assert.ok(isLeafRuntimeCommandLine(`node -- "${script}" --json --port=3141 "up"`));
    for (const command of [
      `node "${script}" status`, `node app.js "${script}" up`,
      `node "${script}" --data-dir up`, `node "${script}" status --data-dir up`,
      `node --require "${script}" app.js up`, `node -e "0" "${script}" up`,
      `node app.js "${BIN_LEAF_MJS}" up`, `python "${script}" up`,
    ]) assert.equal(isLeafRuntimeCommandLine(command), false, command);
    await fsp.unlink(script);
    await fsp.symlink(path.join(REPO_ROOT, 'packages/cli/bin', 'leaf-agent.mjs'), script);
    assert.ok(isLeafRuntimeCommandLine(`node --no-warnings "${script}" up`));
    const agent = path.join(tmp, 'leaf-agent');
    await fsp.symlink(path.join(REPO_ROOT, 'packages/cli/bin', 'leaf-agent.mjs'), agent);
    assert.ok(isLeafRuntimeCommandLine(`node "${agent}"`));
    assert.ok(isLeafRuntimeCommandLine(`node "${agent}" --port 8080 --json`));
    assert.ok(isLeafRuntimeCommandLine(['node', agent, '--data-dir', 'status', '--port=0'].join('\0')));
    assert.equal(isLeafRuntimeCommandLine(`node "${agent}" --json status`), false);
    await fsp.unlink(script);
    await fsp.writeFile(script, 'unrelated');
    assert.equal(isLeafRuntimeCommandLine(`node "${script}" up`), false);
    assert.equal(isLeafRuntimeCommandLine(`node "${script}" --data-dir "${agent}" up`), false);
  });

  it('isLeafRuntimeCommandLine accepts quoted/unquoted Windows & POSIX Leaf Node runtimes and rejects unrelated apps', () => {
    for (const valid of [
      'node "C:\\Program Files\\bin\\leaf-agent.mjs" --port 8080 --json --runners=1',
      'node /bin/leaf-agent.mjs --json up',
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\leaf-agent\\bin\\leaf.mjs" up --port 3140',
      'C:\\Program Files\\nodejs\\node.exe C:\\repo\\bin\\leaf.mjs up',
      'C:\\nodejs\\node.exe C:\\repo\\packages\\cli\\src\\leaf.ts up',
      '/usr/local/bin/node /tmp/example-workspace/leaf/bin/leaf.mjs up',
      '/Applications/Leaf Agent.app/Contents/Resources/node/bin/node /Applications/Leaf Agent.app/Contents/Resources/runtime/bin/leaf.mjs up',
    ]) {
      assert.equal(isLeafRuntimeCommandLine(valid), true, `expected valid: ${valid}`);
    }
    for (const invalid of [
      'node /bin/leaf-agent.mjs --version', 'node /bin/leaf-agent.mjs -V',
      'node /bin/leaf-agent.mjs --help', 'node /bin/leaf-agent.mjs --json doctor',
      'node /bin/leaf-agent.mjs --unknown foo', 'node /bin/leaf-agent.mjs --port',
      'node /bin/leaf-agent.mjs --data-dir --json', 'node /bin/leaf.mjs --port 8080',
      '"C:\\Program Files\\Mozilla Firefox\\firefox.exe"',
      '"C:\\Windows\\System32\\notepad.exe" "C:\\notes\\leaf-agent.txt"',
      'C:\\Windows\\System32\\notepad.exe C:\\foo\\node.exe C:\\leaf-agent.txt',
      '/usr/bin/vim /tmp/node packages/cli/README.md',
      '"C:\\Program Files\\nodejs\\node.exe" "C:\\my-app\\server.js"',
      '',
    ]) {
      assert.equal(isLeafRuntimeCommandLine(invalid), false, `expected invalid: ${invalid}`);
    }
  });

  it('win32 stop waits for a controlled exit over local IPC without sending a signal', async t => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-stop-'));
    const dataDir = path.join(tmp, 'data');
    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir });
    const control = await listenForLocalShutdown(dataDir);
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { env });
    const waitForChildExit = trackChildExit(child);
    void control.requested.then(() => child.stdin.end());
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
      }
      await waitForChildExit(5_000).catch(() => {});
      await control.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    });
    writeLocalInlineRuntimeState(dataDir, {
      pid: child.pid!, mode: 'local', processModel: 'inline', gatewayUrl: 'http://127.0.0.1:1',
      host: '127.0.0.1', port: 1, dataDir, shutdownToken: control.token,
      stateDbPath: path.join(dataDir, 'state.db'), socketPath: path.join(dataDir, 'kernel.sock'),
      startedAt: Date.now(), worktreeGcMounted: false,
    });
    // Pipe names are public. A valid frame with a different token must not drain the owner.
    await new Promise<void>((resolve, reject) => {
      const socket = net.createConnection(control.address);
      socket.once('error', reject);
      socket.once('close', () => resolve());
      socket.end('0'.repeat(64) + '\n{"cmd":"shutdown","reason":"leaf_stop"}\n');
    });
    assert.equal(child.stdin.writableEnded, false);
    const result = await stopLeafLocalRuntime({
      dataDir, env, platform: 'win32', force: true,
      inspectCmdline: async () => 'node /bin/leaf-agent.mjs --port 8080',
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.forced, false);
    const [exitCode, signal] = await waitForChildExit(5_000);
    assert.deepEqual([exitCode, signal], [0, null]);
    assert.equal(child.exitCode, 0);
    assert.equal(child.signalCode, null);
  });

  it('refuses to signal an unverified or unrelated PID on win32 in both leaf stop and leaf uninstall --apply even when another live instance answers IPC/healthz', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i4271-win-stop-'));
    const dataDir = path.join(tmp, 'data');
    const tracesDir = path.join(tmp, 'traces');
    const dbPath = path.join(dataDir, 'state.db');
    const sockPath = process.platform === 'win32' ? `\\\\.\\pipe\\leaf-i4271-${process.pid}-${Date.now()}` : path.join(tmp, 'kernel.sock');
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.mkdir(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const kernelServer = new KernelServer(db, { socketPath: sockPath, tracesDir });
    const gw = await startHealthyGatewayMock();
    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir });
    const unrelatedProc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const waitForUnrelatedExit = trackChildExit(unrelatedProc);

    try {
      assert.ok(unrelatedProc.pid && unrelatedProc.pid > 1);
      await kernelServer.start();
      writeLocalInlineRuntimeState(dataDir, {
        pid: unrelatedProc.pid, mode: 'local', processModel: 'inline', gatewayUrl: gw.url,
        host: '127.0.0.1', port: Number.parseInt(new URL(gw.url).port, 10), dataDir,
        stateDbPath: dbPath, socketPath: sockPath, startedAt: Date.now() - 60_000, worktreeGcMounted: true,
      });

      assert.equal((await verifyLeafRuntimeProcess(unrelatedProc.pid, { platform: 'win32', inspectCmdline: async () => null })).verified, false);

      const stopNullRes = await stopLeafLocalRuntime({ dataDir, env, platform: 'win32', inspectCmdline: async () => null });
      assert.equal(stopNullRes.ok, false);
      assert.equal(stopNullRes.stopped, false);
      assert.match(stopNullRes.error ?? '', /Refusing to signal PID/i);
      assert.equal(isProcessAlive(unrelatedProc.pid), true);

      const uninstallNullReport = await runLeafUninstall({ dataDir, dryRun: false, env, platform: 'win32', inspectCmdline: async () => null });
      assert.equal(uninstallNullReport.ok, false);
      assert.equal(uninstallNullReport.runningInstance.stopped, false);
      assert.equal(isProcessAlive(unrelatedProc.pid), true);
      assert.equal(fs.existsSync(dataDir), true);

      const unrelatedCmdline = async () => '"C:\\Program Files\\Notepad++\\notepad++.exe" C:\\work\\notes.txt';
      const stopWrongRes = await stopLeafLocalRuntime({ dataDir, env, platform: 'win32', inspectCmdline: unrelatedCmdline });
      assert.equal(stopWrongRes.ok, false);
      assert.equal(stopWrongRes.stopped, false);
      assert.match(stopWrongRes.error ?? '', /does not look like a Leaf Agent runtime/i);
      assert.equal(isProcessAlive(unrelatedProc.pid), true);

      const uninstallWrongReport = await runLeafUninstall({ dataDir, dryRun: false, env, platform: 'win32', inspectCmdline: unrelatedCmdline });
      assert.equal(uninstallWrongReport.ok, false);
      assert.equal(uninstallWrongReport.runningInstance.stopped, false);
      assert.equal(isProcessAlive(unrelatedProc.pid), true);
      assert.equal(fs.existsSync(dataDir), true);

      if (process.platform !== 'win32') {
        const stopNoMockWin = await stopLeafLocalRuntime({ dataDir, env, platform: 'win32' });
        assert.equal(stopNoMockWin.ok, false);
        assert.equal(isProcessAlive(unrelatedProc.pid), true);
      }

      const validWinCmdline = async () => '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\leaf-agent\\bin\\leaf.mjs" up';
      // Legacy state has no control pipe. Even a verified PID must survive
      // without --force, and escalation must wait for the graceful timeout.
      const options = { dataDir, env, platform: 'win32' as const, timeoutMs: 100, inspectCmdline: validWinCmdline };
      const timeout = await stopLeafLocalRuntime(options);
      assert.equal(timeout.ok, false);
      assert.match(timeout.error ?? '', /--force/);
      assert.equal(isProcessAlive(unrelatedProc.pid), true);
      const stopValidRes = await stopLeafLocalRuntime({ ...options, force: true });
      assert.equal(stopValidRes.forced, true);
      assert.ok(stopValidRes.elapsedMs >= options.timeoutMs);
      assert.equal(stopValidRes.ok, true, JSON.stringify(stopValidRes));
      assert.equal(stopValidRes.stopped, true);
      assert.equal(stopValidRes.pid, unrelatedProc.pid);
      assert.equal(isProcessAlive(unrelatedProc.pid), false);
      await waitForUnrelatedExit(5_000);
    } finally {
      if (unrelatedProc.exitCode === null && unrelatedProc.signalCode === null) {
        unrelatedProc.kill('SIGKILL');
        await waitForUnrelatedExit(5_000).catch(() => {});
      }
      await new Promise<void>((resolve) => gw.server.close(() => resolve()));
      await kernelServer.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('uninstall with isolated --data-dir or lease files never removes shared cross-instance temp worktree container', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-r91-shared-wt-'));
    t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
    const env = makeIsolatedEnv(tmp, { XDG_DATA_HOME: '', LOCALAPPDATA: path.join(tmp, 'local') });
    const isolatedDataDir = path.join(tmp, 'isolated-data-dir');
    await fsp.mkdir(isolatedDataDir, { recursive: true });

    const sharedContainerName =
      process.platform === 'linux' && typeof process.getuid === 'function'
        ? `leaf-worktrees-${process.getuid()}`
        : 'leaf-worktrees';
    const sharedContainer = path.join(env.TMPDIR!, sharedContainerName);
    await fsp.mkdir(sharedContainer, { recursive: true });
    const realSharedContainer = fs.realpathSync(sharedContainer);

    // 1. Isolated --data-dir without LEAF_WORKTREE_BASE_DIR must not scan or remove shared temp worktree containers.
    const statusIsolated = await inspectLeafStatus({ dataDir: isolatedDataDir, env });
    assert.equal(statusIsolated.worktrees.containerDirs.includes(realSharedContainer), false);
    const dryIsolated = await runLeafUninstall({ dataDir: isolatedDataDir, env, dryRun: true });
    assert.equal(dryIsolated.emptyContainers.includes(realSharedContainer), false);

    // Even if LEAF_WORKTREE_BASE_DIR explicitly points to the shared temp container, non-default dataDir still refuses removal.
    const dryExplicitShared = await runLeafUninstall({
      dataDir: isolatedDataDir,
      env: { ...env, LEAF_WORKTREE_BASE_DIR: sharedContainer },
      dryRun: true,
    });
    assert.equal(dryExplicitShared.emptyContainers.includes(realSharedContainer), false);
    assert.ok(
      dryExplicitShared.skipped.some(
        (s) => s.target === realSharedContainer && s.reason === 'shared_worktree_container_non_default_data_dir',
      ),
    );

    const applyIsolated = await runLeafUninstall({ dataDir: isolatedDataDir, env, dryRun: false });
    assert.equal(applyIsolated.ok, true);
    assert.equal(applyIsolated.removed.containers.includes(realSharedContainer), false);
    assert.equal(fs.existsSync(sharedContainer), true);
    assert.equal(fs.existsSync(isolatedDataDir), false);

    // 2. Even on the default dataDir, shared container containing port lease/lock files must not be removed.
    const leaseFile = path.join(sharedContainer, '.leaf-port-leases.json');
    const lockFile = path.join(sharedContainer, '.leaf-port-leases.lock');
    await fsp.writeFile(leaseFile, '{"leases":[]}\n');
    await fsp.writeFile(lockFile, '');

    const dryDefaultWithLeases = await runLeafUninstall({ env, dryRun: true });
    assert.equal(dryDefaultWithLeases.emptyContainers.includes(realSharedContainer), false);
    assert.ok(
      dryDefaultWithLeases.skipped.some(
        (s) => s.target === realSharedContainer && s.reason === 'shared_worktree_container_has_leases',
      ),
    );

    const applyDefaultWithLeases = await runLeafUninstall({ env, dryRun: false });
    assert.equal(applyDefaultWithLeases.ok, true);
    assert.equal(applyDefaultWithLeases.removed.containers.includes(realSharedContainer), false);
    assert.equal(fs.existsSync(leaseFile), true);
    assert.equal(fs.existsSync(lockFile), true);
  });

  async function spawnMockResurrectingDesktopSupervisor(
    dataDir: string,
    opts: { ignoreSigterm?: boolean; restartDelayMs?: number } = {},
  ) {
    const runDir = path.join(dataDir, 'run');
    await fsp.mkdir(runDir, { recursive: true });
    const pidFile = path.join(runDir, 'desktop-local-runtime.pid');
    const inlineFile = path.join(runDir, 'local-inline.json');
    const restartLog = path.join(dataDir, 'resurrection-count.txt');
    const ignoreSigterm = opts.ignoreSigterm === true;
    const restartDelayMs = opts.restartDelayMs ?? 120;

    // Mimics Tauri LocalRuntimeManager: spawns a child runtime, writes desktop-local-runtime.pid
    // and local-inline.json, and if the child exits while !shuttingDown, resurrects it after
    // restartDelayMs (recreating dataDir via mkdirSync recursive, just like local_runtime.rs).
    const supervisorScript = `
      const fs = require('node:fs');
      const path = require('node:path');
      const { spawn } = require('node:child_process');
      const dataDir = process.argv[1];
      const pidFile = process.argv[2];
      const inlineFile = process.argv[3];
      const restartLog = process.argv[4];
      const ignoreSigterm = process.argv[5] === '1';
      const restartDelayMs = Number(process.argv[6]);
      let shuttingDown = false;
      let child = null;
      let launches = 0;

      function writeState(runtimePid) {
        fs.mkdirSync(path.dirname(pidFile), { recursive: true });
        fs.writeFileSync(pidFile, JSON.stringify({
          desktopPid: process.pid,
          runtimePid,
          pgid: runtimePid,
          entryScript: '/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/leaf.mjs',
          dataDir,
        }, null, 2) + '\\n');
        fs.writeFileSync(inlineFile, JSON.stringify({
          pid: runtimePid,
          mode: 'local',
          processModel: 'inline',
          gatewayUrl: 'http://127.0.0.1:17820',
          host: '127.0.0.1',
          port: 17820,
          dataDir,
          stateDbPath: path.join(dataDir, 'state.db'),
          socketPath: path.join(dataDir, 'kernel.sock'),
          startedAt: Date.now(),
          worktreeGcMounted: false,
        }, null, 2) + '\\n');
        fs.writeFileSync(restartLog, String(launches));
      }

      function launchChild() {
        if (shuttingDown) return;
        launches += 1;
        child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);'], {
          stdio: 'ignore',
        });
        writeState(child.pid);
        process.stdout.write(JSON.stringify({ event: 'launched', desktopPid: process.pid, runtimePid: child.pid, launches }) + '\\n');
        child.once('exit', () => {
          child = null;
          if (shuttingDown) return;
          setTimeout(() => {
            if (!shuttingDown) launchChild();
          }, restartDelayMs);
        });
      }

      process.on('SIGTERM', () => {
        if (ignoreSigterm) return;
        shuttingDown = true;
        const finish = () => {
          try { fs.unlinkSync(pidFile); } catch {}
          try { fs.unlinkSync(inlineFile); } catch {}
          process.exit(0);
        };
        if (child && child.exitCode === null && child.signalCode === null) {
          child.once('exit', finish);
          try { child.kill('SIGTERM'); } catch { finish(); }
        } else {
          finish();
        }
      });

      launchChild();
    `;

    const desktop = spawn(
      process.execPath,
      ['-e', supervisorScript, dataDir, pidFile, inlineFile, restartLog, ignoreSigterm ? '1' : '0', String(restartDelayMs)],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const waitForDesktopExit = trackChildExit(desktop);
    const launchedPids: number[] = [];
    let firstRuntimePid = 0;
    const rl = readline.createInterface({ input: desktop.stdout! });
    const firstLaunchReady = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for mock desktop supervisor launch')), 5_000);
      rl.on('line', (line) => {
        try {
          const msg = JSON.parse(line) as { event?: string; runtimePid?: number };
          if (msg.event === 'launched' && typeof msg.runtimePid === 'number') {
            launchedPids.push(msg.runtimePid);
            if (!firstRuntimePid) {
              firstRuntimePid = msg.runtimePid;
              clearTimeout(timer);
              resolve(firstRuntimePid);
            }
          }
        } catch {
          // ignore
        }
      });
      desktop.once('exit', (code, signal) => {
        if (!firstRuntimePid) {
          clearTimeout(timer);
          reject(new Error(`Mock desktop supervisor exited early (code=${code}, signal=${signal})`));
        }
      });
    });

    const runtimePid = await firstLaunchReady;
    const desktopPid = desktop.pid!;
    const inspectCmdline = async (pid: number): Promise<string | null> => {
      if (pid === desktopPid) return '/Applications/Leaf Agent.app/Contents/MacOS/leaf-desktop';
      if (launchedPids.includes(pid)) {
        return '"/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/node/bin/node" "/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/leaf.mjs" up --mode local --process-model inline';
      }
      return null;
    };
    const cleanup = async () => {
      rl.close();
      if (desktop.exitCode === null && desktop.signalCode === null) {
        try { desktop.kill('SIGKILL'); } catch {}
      }
      await waitForDesktopExit(5_000).catch(() => {});
      for (const pid of launchedPids) {
        if (isProcessAlive(pid)) {
          try { process.kill(pid, 'SIGKILL'); } catch {}
        }
      }
    };
    return { desktop, desktopPid, runtimePid, launchedPids, pidFile, inlineFile, inspectCmdline, cleanup };
  }

  it('stopLeafLocalRuntime stops supervising desktopPid so Tauri never resurrects the runtime', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i5146-stop-'));
    const dataDir = path.join(tmp, 'data');
    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir });
    const sup = await spawnMockResurrectingDesktopSupervisor(dataDir, { restartDelayMs: 120 });
    t.after(async () => {
      await sup.cleanup();
      await fsp.rm(tmp, { recursive: true, force: true });
    });

    const res = await stopLeafLocalRuntime({
      dataDir,
      env,
      platform: 'darwin',
      timeoutMs: 3_000,
      inspectCmdline: sup.inspectCmdline,
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.stopped, true);
    assert.equal(isProcessAlive(sup.desktopPid), false, 'supervising desktopPid must be stopped');
    assert.equal(isProcessAlive(sup.runtimePid), false, 'child runtimePid must be stopped');

    // Wait past the resurrection backoff window and verify no child was resurrected.
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(sup.launchedPids.length, 1, `runtime must not be resurrected, saw launches: ${sup.launchedPids.join(',')}`);
    assert.equal(isProcessAlive(sup.desktopPid), false);
    assert.equal(fs.existsSync(sup.pidFile), false);
    assert.equal(fs.existsSync(sup.inlineFile), false);
  });

  it('runLeafUninstall --apply stops supervising desktopPid before deleting dataDir so Tauri never recreates ~/.leaf', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i5146-uninstall-'));
    const dataDir = path.join(tmp, 'data');
    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir });
    const sup = await spawnMockResurrectingDesktopSupervisor(dataDir, { restartDelayMs: 120 });
    t.after(async () => {
      await sup.cleanup();
      await fsp.rm(tmp, { recursive: true, force: true });
    });

    const report = await runLeafUninstall({
      dataDir,
      dryRun: false,
      env,
      platform: 'darwin',
      stopTimeoutMs: 3_000,
      inspectCmdline: sup.inspectCmdline,
    });
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.equal(report.runningInstance.stopped, true);
    assert.equal(report.dataDir.removed, true);
    assert.equal(isProcessAlive(sup.desktopPid), false, 'supervising desktopPid must exit before uninstall deletes dataDir');
    assert.equal(fs.existsSync(dataDir), false, 'dataDir must be deleted');

    // Wait past the resurrection backoff window and verify ~/.leaf is never recreated.
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(sup.launchedPids.length, 1, `runtime must not be resurrected after uninstall, saw launches: ${sup.launchedPids.join(',')}`);
    assert.equal(fs.existsSync(dataDir), false, 'dataDir must NOT be recreated by Tauri after uninstall');
  });

  it('isLeafDesktopCommandLine and readDesktopFallbackRuntime verify Desktop identity and dataDir ownership', async (t) => {
    for (const valid of [
      '/usr/bin/leaf-desktop',
      '/usr/bin/leaf-desktop\0--isolated',
      '/Applications/Leaf Agent.app/Contents/MacOS/leaf-desktop',
      '/Applications/Leaf Agent.app/Contents/MacOS/leaf-desktop -psn_0_123456',
      '/Applications/Leaf Agent.app/Contents/MacOS/Leaf Agent -psn_0_123456',
      '/Users/alice/src/leaf/apps/desktop/src-tauri/target/debug/leaf-desktop',
      '/tmp/.mount_Leaf_Agent_1234/usr/bin/leaf-desktop',
      '"C:\\Program Files\\Leaf Agent\\leaf-desktop.exe" --flag',
      'C:\\Users\\alice\\AppData\\Local\\Leaf Agent\\leaf-desktop.exe --flag',
      '"C:\\Program Files\\Leaf Agent\\Leaf Agent.exe"',
      'leaf-desktop',
      'leaf-desktop.exe',
    ]) {
      assert.equal(isLeafDesktopCommandLine(valid), true, `expected valid desktop cmdline: ${valid}`);
    }
    for (const invalid of [
      '/usr/bin/vim /Applications/Leaf Agent.app/Contents/MacOS/leaf-desktop',
      '/usr/bin/vim foo/leaf-desktop',
      '/opt/homebrew/bin/python3 foo/leaf-desktop',
      'C:\\Windows\\System32\\notepad.exe C:\\Program Files\\Leaf Agent\\leaf-desktop.exe',
      'C:\\Windows\\System32\\notepad.exe foo\\leaf-desktop.exe',
      'node /tmp/leaf-desktop.js',
      '/usr/bin/leaf-desktop-helper',
      '',
    ]) {
      assert.equal(isLeafDesktopCommandLine(invalid), false, `expected invalid desktop cmdline: ${invalid}`);
    }

    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i5146-read-'));
    t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
    const dataDir = path.join(tmp, 'data');
    const otherDir = path.join(tmp, 'other-data');
    await fsp.mkdir(path.join(dataDir, 'run'), { recursive: true });
    await fsp.mkdir(otherDir, { recursive: true });
    await fsp.writeFile(path.join(dataDir, 'desktop-port'), '17821\n');
    await fsp.writeFile(
      path.join(dataDir, 'run', 'desktop-local-runtime.pid'),
      JSON.stringify({ desktopPid: 4242, runtimePid: 4243, dataDir, entryScript: '/opt/leaf.mjs' }),
    );
    const matched = readDesktopFallbackRuntime(dataDir);
    assert.equal(matched.desktopPid, 4242);
    assert.equal(matched.pid, 4243);
    assert.equal(matched.port, 17821);

    // Copied PID file pointing to a different dataDir must be ignored to avoid signaling another instance.
    await fsp.writeFile(
      path.join(dataDir, 'run', 'desktop-local-runtime.pid'),
      JSON.stringify({ desktopPid: 4242, runtimePid: 4243, dataDir: otherDir }),
    );
    const mismatched = readDesktopFallbackRuntime(dataDir);
    assert.equal(mismatched.desktopPid, null);
    assert.equal(mismatched.pid, null);
    assert.equal(mismatched.port, 17821);
  });

  it('fails closed when supervising desktopPid refuses SIGTERM, is unverified, or on win32 without --force; escalates with --force', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i5146-edge-'));
    t.after(() => fsp.rm(tmp, { recursive: true, force: true }));

    // 1. Stubborn Desktop ignores SIGTERM: without --force fails closed; with --force kills Desktop AND orphan runtime.
    const stubbornDir = path.join(tmp, 'stubborn');
    const stubbornEnv = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: stubbornDir });
    const stubborn = await spawnMockResurrectingDesktopSupervisor(stubbornDir, { ignoreSigterm: true, restartDelayMs: 120 });
    t.after(() => stubborn.cleanup());

    const noForceStop = await stopLeafLocalRuntime({
      dataDir: stubbornDir,
      env: stubbornEnv,
      platform: 'linux',
      timeoutMs: 150,
      inspectCmdline: stubborn.inspectCmdline,
    });
    assert.equal(noForceStop.ok, false);
    assert.match(noForceStop.error ?? '', /Leaf Desktop.*SIGTERM.*--force/i);
    assert.equal(isProcessAlive(stubborn.desktopPid), true);
    assert.equal(isProcessAlive(stubborn.runtimePid), true);

    const noForceUninstall = await runLeafUninstall({
      dataDir: stubbornDir,
      dryRun: false,
      env: stubbornEnv,
      platform: 'linux',
      stopTimeoutMs: 150,
      inspectCmdline: stubborn.inspectCmdline,
    });
    assert.equal(noForceUninstall.ok, false);
    assert.equal(fs.existsSync(stubbornDir), true, 'dataDir must remain intact when Desktop refuses to stop');

    // 2. Unverified supervising desktopPid (null cmdline OR real parent with unrelated cmdline) fails closed.
    const nullCmdStop = await stopLeafLocalRuntime({
      dataDir: stubbornDir,
      env: stubbornEnv,
      platform: 'linux',
      timeoutMs: 150,
      inspectCmdline: async () => null,
    });
    assert.equal(nullCmdStop.ok, false);
    assert.match(nullCmdStop.error ?? '', /Refusing to signal supervising desktop PID/i);
    assert.equal(isProcessAlive(stubborn.desktopPid), true);
    assert.equal(isProcessAlive(stubborn.runtimePid), true);

    const parentNonDesktopStop = await stopLeafLocalRuntime({
      dataDir: stubbornDir,
      env: stubbornEnv,
      platform: 'linux',
      timeoutMs: 150,
      inspectCmdline: async (pid) =>
        pid === stubborn.desktopPid ? 'node /tmp/custom-wrapper.js' : await stubborn.inspectCmdline(pid),
    });
    assert.equal(parentNonDesktopStop.ok, false);
    assert.match(parentNonDesktopStop.error ?? '', /Refusing to signal supervising desktop PID/i);
    assert.equal(isProcessAlive(stubborn.desktopPid), true);
    assert.equal(isProcessAlive(stubborn.runtimePid), true);

    // 3. Windows without --force fails cleanly with tray guidance; --force terminates Desktop & cleans up.
    const winDir = path.join(tmp, 'win-desktop');
    const winEnv = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: winDir });
    const winSup = await spawnMockResurrectingDesktopSupervisor(winDir, { restartDelayMs: 120 });
    t.after(() => winSup.cleanup());
    const winInspect = async (pid: number) =>
      pid === winSup.desktopPid
        ? '"C:\\Program Files\\Leaf Agent\\leaf-desktop.exe"'
        : await winSup.inspectCmdline(pid);
    const winNoForce = await stopLeafLocalRuntime({
      dataDir: winDir,
      env: winEnv,
      platform: 'win32',
      timeoutMs: 150,
      inspectCmdline: winInspect,
    });
    assert.equal(winNoForce.ok, false);
    assert.match(winNoForce.error ?? '', /system tray|--force/i);
    assert.equal(isProcessAlive(winSup.desktopPid), true);
    assert.equal(isProcessAlive(winSup.runtimePid), true);

    const winUninstallNoForce = await runLeafUninstall({
      dataDir: winDir,
      dryRun: false,
      env: winEnv,
      platform: 'win32',
      stopTimeoutMs: 150,
      inspectCmdline: winInspect,
    });
    assert.equal(winUninstallNoForce.ok, false);
    assert.equal(fs.existsSync(winDir), true);

    const winUninstallForce = await runLeafUninstall({
      dataDir: winDir,
      dryRun: false,
      force: true,
      env: winEnv,
      platform: 'win32',
      stopTimeoutMs: 150,
      inspectCmdline: winInspect,
    });
    assert.equal(winUninstallForce.ok, true, JSON.stringify(winUninstallForce));
    assert.equal(isProcessAlive(winSup.desktopPid), false);
    assert.equal(isProcessAlive(winSup.runtimePid), false);
    assert.equal(fs.existsSync(winDir), false);

    // Force stop kills stubborn Desktop AND reaps the now-orphaned child runtime.
    const forcedStop = await stopLeafLocalRuntime({
      dataDir: stubbornDir,
      env: stubbornEnv,
      platform: 'linux',
      timeoutMs: 150,
      force: true,
      inspectCmdline: stubborn.inspectCmdline,
    });
    assert.equal(forcedStop.ok, true, JSON.stringify(forcedStop));
    assert.equal(forcedStop.forced, true);
    assert.equal(forcedStop.desktopPid, stubborn.desktopPid);
    assert.equal(isProcessAlive(stubborn.desktopPid), false);
    assert.equal(isProcessAlive(stubborn.runtimePid), false);
    assert.equal(fs.existsSync(stubborn.pidFile), false);
    assert.equal(fs.existsSync(stubborn.inlineFile), false);
    assert.match(formatLeafStopHuman(forcedStop), /desktop pid/i);

    // 4. Recycled unrelated desktopPid (not parent of runtime) is NEVER signaled; stale PID file is cleaned.
    const recycledDir = path.join(tmp, 'recycled');
    const recycledEnv = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: recycledDir });
    await fsp.mkdir(path.join(recycledDir, 'run'), { recursive: true });
    const unrelatedProc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    t.after(() => {
      if (unrelatedProc.exitCode === null && unrelatedProc.signalCode === null) {
        try { unrelatedProc.kill('SIGKILL'); } catch {}
      }
    });
    const stalePidFile = path.join(recycledDir, 'run', 'desktop-local-runtime.pid');
    await fsp.writeFile(
      stalePidFile,
      JSON.stringify({ desktopPid: unrelatedProc.pid, runtimePid: 999999, dataDir: recycledDir }),
    );
    const recycledStop = await stopLeafLocalRuntime({
      dataDir: recycledDir,
      env: recycledEnv,
      platform: 'linux',
      inspectCmdline: async () => '/usr/bin/vim notes.txt',
    });
    assert.equal(recycledStop.ok, true, JSON.stringify(recycledStop));
    assert.equal(recycledStop.alreadyStopped, true);
    assert.equal(recycledStop.cleanedStaleState, true);
    assert.equal(isProcessAlive(unrelatedProc.pid!), true, 'recycled unrelated PID must never be signaled');
    assert.equal(fs.existsSync(stalePidFile), false, 'stale desktop-local-runtime.pid should be cleaned');

    // 5. Verified live desktopPid while runtimePid is temporarily dead (mid-restart backoff) is still detected and stopped.
    const midRestartDir = path.join(tmp, 'mid-restart');
    const midRestartEnv = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: midRestartDir });
    await fsp.mkdir(path.join(midRestartDir, 'run'), { recursive: true });
    const liveDesktop = spawn(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);'],
      { stdio: 'ignore' },
    );
    const waitForLiveDesktopExit = trackChildExit(liveDesktop);
    t.after(async () => {
      if (liveDesktop.exitCode === null && liveDesktop.signalCode === null) {
        try { liveDesktop.kill('SIGKILL'); } catch {}
      }
      await waitForLiveDesktopExit(5_000).catch(() => {});
    });
    await fsp.writeFile(
      path.join(midRestartDir, 'run', 'desktop-local-runtime.pid'),
      JSON.stringify({ desktopPid: liveDesktop.pid, runtimePid: 999999, dataDir: midRestartDir }),
    );
    const midInspect = async (pid: number) => (pid === liveDesktop.pid ? '/usr/bin/leaf-desktop' : null);
    assert.equal((await verifyLeafDesktopProcess(liveDesktop.pid!, { platform: 'linux', inspectCmdline: midInspect })).verified, true);
    const midStatus = await inspectLeafStatus({
      dataDir: midRestartDir,
      env: midRestartEnv,
      platform: 'linux',
      inspectCmdline: midInspect,
    });
    assert.equal(midStatus.running, true);
    assert.equal(midStatus.state, 'degraded');
    assert.equal(midStatus.pid, liveDesktop.pid);

    const midUninstall = await runLeafUninstall({
      dataDir: midRestartDir,
      dryRun: false,
      env: midRestartEnv,
      platform: 'linux',
      stopTimeoutMs: 3_000,
      inspectCmdline: midInspect,
    });
    assert.equal(midUninstall.ok, true, JSON.stringify(midUninstall));
    assert.equal(midUninstall.runningInstance.stopped, true);
    assert.equal(isProcessAlive(liveDesktop.pid!), false, 'live desktopPid must be stopped even while runtimePid is dead');
    await waitForLiveDesktopExit(5_000);
    assert.equal(fs.existsSync(midRestartDir), false);
  });
});

describe('multi-process supervisor runner self-healing, circuit breaker & control-plane preservation', () => {
  it('computes exponential backoff, trips circuit breaker within window, and recovers after window elapses', () => {
    const policy = resolveRunnerRestartPolicy({
      LEAF_RUNNER_RESTART_BASE_MS: '50',
      LEAF_RUNNER_RESTART_MAX_MS: '150',
      LEAF_RUNNER_RESTART_MAX_ATTEMPTS: '3',
      LEAF_RUNNER_RESTART_WINDOW_MS: '1000',
    });
    assert.deepEqual(policy, {
      baseBackoffMs: 50,
      maxBackoffMs: 150,
      maxRestartsInWindow: 3,
      restartWindowMs: 1000,
      circuitCooldownMs: 1000,
      maxCircuitCooldownMs: 300_000,
    });

    const customCooldownPolicy = resolveRunnerRestartPolicy({
      LEAF_RUNNER_RESTART_WINDOW_MS: '15000',
      LEAF_RUNNER_CIRCUIT_COOLDOWN_MS: '250',
      LEAF_RUNNER_CIRCUIT_MAX_COOLDOWN_MS: '900',
    });
    assert.equal(customCooldownPolicy.circuitCooldownMs, 250);
    assert.equal(customCooldownPolicy.maxCircuitCooldownMs, 900);
    assert.equal(computeRunnerCircuitCooldownMs(1, customCooldownPolicy), 250);
    assert.equal(computeRunnerCircuitCooldownMs(2, customCooldownPolicy), 500);
    assert.equal(computeRunnerCircuitCooldownMs(3, customCooldownPolicy), 900);
    assert.equal(computeRunnerCircuitCooldownMs(4, customCooldownPolicy), 900);

    const disabledCooldownPolicy = resolveRunnerRestartPolicy({
      LEAF_RUNNER_CIRCUIT_COOLDOWN_MS: '0',
    });
    assert.equal(disabledCooldownPolicy.circuitCooldownMs, 0);
    assert.equal(disabledCooldownPolicy.maxCircuitCooldownMs, 0);
    assert.equal(computeRunnerCircuitCooldownMs(1, disabledCooldownPolicy), 0);

    const d1 = evaluateRunnerRestartAttempt([], 1000, policy);
    assert.equal(d1.action, 'restart');
    assert.equal(d1.attempt, 1);
    assert.equal(d1.backoffMs, 50);

    const d2 = evaluateRunnerRestartAttempt(d1.recentTimestamps, 1100, policy);
    assert.equal(d2.action, 'restart');
    assert.equal(d2.attempt, 2);
    assert.equal(d2.backoffMs, 100);

    const d3 = evaluateRunnerRestartAttempt(d2.recentTimestamps, 1200, policy);
    assert.equal(d3.action, 'restart');
    assert.equal(d3.attempt, 3);
    assert.equal(d3.backoffMs, 150);

    const d4 = evaluateRunnerRestartAttempt(d3.recentTimestamps, 1300, policy);
    assert.equal(d4.action, 'circuit_open');
    assert.equal(d4.restartsInWindow, 3);
    assert.equal(d4.backoffMs, 0);

    const d5 = evaluateRunnerRestartAttempt(d4.recentTimestamps, 2500, policy);
    assert.equal(d5.action, 'restart');
    assert.equal(d5.attempt, 1);
    assert.equal(d5.backoffMs, 50);
  });

  it('auto-restarts crashed sole runner, keeps healthy kernel & gateway alive through temporary 0-runner and circuit-open states', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r62-supervisor-'));
    const capturedEvents: Array<Record<string, unknown>> = [];
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    let stderrBuf = '';
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      stderrBuf += text;
      const lines = stderrBuf.split('\n');
      stderrBuf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          capturedEvents.push(JSON.parse(trimmed) as Record<string, unknown>);
        } catch {
          // ignore non-JSON lines
        }
      }
      return (origStderrWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write;

    try {
      const homeDir = path.join(tmp, 'home');
      const dataDir = path.join(tmp, 'data');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });

      const env = cleanCtxTestEnv({
        HOME: homeDir,
        LEAF_MODE: 'server',
        LEAF_PROCESS_MODEL: 'multi',
        LEAF_REQUIRE_AUTH: '0',
        LEAF_CONSOLE_DIST_DIR: 'none',
        LEAF_MODEL_PROVIDER: 'mock',
        LEAF_SANDBOX_MODE: 'lightweight',
        LEAF_CONTAINER_ISOLATED: '1',
        LEAF_TEST_FAST_SQLITE: '1',
        LEAF_RUNNER_RESTART_BASE_MS: '40',
        LEAF_RUNNER_RESTART_MAX_MS: '120',
        LEAF_RUNNER_RESTART_MAX_ATTEMPTS: '2',
        LEAF_RUNNER_RESTART_WINDOW_MS: '15000',
      });

      const stack = await startLeafStack(
        {
          mode: 'server',
          processModel: 'multi',
          dataDir,
          gatewayHost: '127.0.0.1',
          gatewayPort: 0,
          runnerCount: 1,
          runnerPollMs: 25,
          startupTimeoutMs: 15_000,
          shutdownTimeoutMs: 5_000,
        },
        env,
      );

      let stackExitedSettled = false;
      void stack.exited?.then(() => {
        stackExitedSettled = true;
      });

      try {
        const kernelPid = stack.ready.kernel.pid;
        const gatewayPid = stack.ready.gateway.pid;
        const pid1 = stack.ready.runners[0]!.pid;
        assert.ok(pid1 > 0);

        process.kill(pid1, 'SIGKILL');

        const pid2 = await waitFor(async () => {
          const current = stack.ready.runners[0]?.pid;
          return current && current !== pid1 ? current : null;
        }, 10_000);
        assert.notEqual(pid2, pid1);
        assert.equal(stackExitedSettled, false, 'sole runner crash must not tear down stack');
        assert.equal(isProcessAlive(kernelPid), true, 'kernel must stay alive');
        assert.equal(isProcessAlive(gatewayPid), true, 'gateway must stay alive');

        const health1 = await fetch(`${stack.ready.gateway.url}/healthz`);
        assert.equal(health1.status, 200);
        assert.equal(((await health1.json()) as { ok?: boolean }).ok, true);

        const firstExitEvent = capturedEvents.find(
          (e) => e.event === 'leaf.child_exited' && e.child === 'runner-1' && e.pid === pid1,
        );
        assert.ok(firstExitEvent, 'must emit leaf.child_exited for crashed runner');
        assert.equal(firstExitEvent.fatal, false);
        assert.equal(firstExitEvent.remainingRunners, 0);
        assert.ok(
          capturedEvents.some((e) => e.event === 'leaf.runners_degraded' && e.recovering === true && e.controlPlaneHealthy === true),
          'must emit degraded warning while recovering from 0 runners',
        );
        assert.ok(
          capturedEvents.some((e) => e.event === 'leaf.runner_restarted' && e.child === 'runner-1' && e.pid === pid2),
          'must emit leaf.runner_restarted after respawn',
        );

        const sayRes = await fetch(`${stack.ready.gateway.url}/api/say`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'hello after runner self-heal' }),
        });
        assert.equal(sayRes.status, 200, await sayRes.clone().text());
        const drained = await waitFor(async () => {
          const ro = new DatabaseSync(stack.ready.kernel.stateDbPath, { readOnly: true });
          try {
            const row = ro
              .prepare(`SELECT actor_id FROM messages_meta WHERE actor_id = 'root' AND role = 'assistant' ORDER BY rowid DESC LIMIT 1`)
              .get() as { actor_id: string } | undefined;
            return row ?? null;
          } finally {
            ro.close();
          }
        }, 10_000);
        assert.equal(drained.actor_id, 'root');

        process.kill(pid2, 'SIGKILL');
        const pid3 = await waitFor(async () => {
          const current = stack.ready.runners[0]?.pid;
          return current && current !== pid2 ? current : null;
        }, 10_000);
        assert.notEqual(pid3, pid2);

        process.kill(pid3, 'SIGKILL');
        const circuitEv = await waitFor(
          async () => capturedEvents.find((e) => e.event === 'leaf.runner_circuit_open' && e.child === 'runner-1') ?? null,
          10_000,
        );
        assert.equal(circuitEv.controlPlaneHealthy, true);
        assert.equal(circuitEv.maxRestarts, 2);

        await new Promise((r) => setTimeout(r, 200));
        assert.equal(stack.ready.runners[0]?.pid, pid3, 'circuit breaker must stop further respawns');
        assert.equal(stackExitedSettled, false, 'circuit-open runners must not kill healthy control plane');
        assert.equal(isProcessAlive(kernelPid), true, 'kernel must remain alive after runner circuit breaker trips');
        assert.equal(isProcessAlive(gatewayPid), true, 'gateway must remain alive after runner circuit breaker trips');
        const health2 = await fetch(`${stack.ready.gateway.url}/healthz`);
        assert.equal(health2.status, 200);
        const health2Body = (await health2.json()) as {
          ok?: boolean;
          status?: string;
          degraded?: boolean;
          activeRunners?: number;
          configuredRunners?: number;
          runnerCircuitOpen?: boolean;
        };
        assert.equal(health2Body.ok, true);
        assert.equal(health2Body.status, 'degraded');
        assert.equal(health2Body.degraded, true);
        assert.equal(health2Body.activeRunners, 0);
        assert.equal(health2Body.configuredRunners, 1);
        assert.equal(health2Body.runnerCircuitOpen, true);
      } finally {
        await stack.stop();
      }
      assert.equal(stackExitedSettled, true, 'explicit stop() must settle stack.exited');
    } finally {
      process.stderr.write = origStderrWrite;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('exposes degraded state on /healthz, leaf status, and leaf doctor when sole runner circuit opens, then auto-recovers after cooldown and drains stranded messages', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5038-recovery-'));
    const capturedEvents: Array<Record<string, unknown>> = [];
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    let stderrBuf = '';
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
      const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      stderrBuf += text;
      const lines = stderrBuf.split('\n');
      stderrBuf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          capturedEvents.push(JSON.parse(trimmed) as Record<string, unknown>);
        } catch {
          // ignore non-JSON lines
        }
      }
      return (origStderrWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write;

    const countAssistantMsgs = (dbPath: string): number => {
      const ro = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = ro
          .prepare(`SELECT COUNT(*) AS cnt FROM messages_meta WHERE actor_id = 'root' AND role = 'assistant'`)
          .get() as { cnt: number };
        return Number(row.cnt);
      } finally {
        ro.close();
      }
    };

    const countPendingUserInbox = (dbPath: string): number => {
      const ro = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = ro
          .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE kind = 'user_message' AND drained_at IS NULL`)
          .get() as { cnt: number };
        return Number(row.cnt);
      } finally {
        ro.close();
      }
    };

    try {
      const homeDir = path.join(tmp, 'home');
      const dataDir = path.join(tmp, 'data');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });

      const env = cleanCtxTestEnv({
        HOME: homeDir,
        LEAF_MODE: 'local',
        LEAF_PROCESS_MODEL: 'multi',
        LEAF_REQUIRE_AUTH: '0',
        LEAF_CONSOLE_DIST_DIR: 'none',
        LEAF_MODEL_PROVIDER: 'mock',
        LEAF_TEST_FAST_SQLITE: '1',
        LEAF_RUNNER_RESTART_BASE_MS: '40',
        LEAF_RUNNER_RESTART_MAX_MS: '80',
        LEAF_RUNNER_RESTART_MAX_ATTEMPTS: '1',
        LEAF_RUNNER_RESTART_WINDOW_MS: '15000',
        LEAF_RUNNER_CIRCUIT_COOLDOWN_MS: '800',
        LEAF_RUNNER_CIRCUIT_MAX_COOLDOWN_MS: '3200',
      });

      const stack = await startLeafStack(
        {
          mode: 'local',
          processModel: 'multi',
          dataDir,
          gatewayHost: '127.0.0.1',
          gatewayPort: 0,
          runnerCount: 1,
          runnerPollMs: 25,
          startupTimeoutMs: 15_000,
          shutdownTimeoutMs: 5_000,
        },
        env,
      );

      try {
        // 1. Initial healthy baseline
        const healthInit = await fetch(`${stack.ready.gateway.url}/healthz`);
        assert.equal(healthInit.status, 200);
        const healthInitBody = (await healthInit.json()) as Record<string, unknown>;
        assert.equal(healthInitBody.ok, true);
        assert.equal(healthInitBody.status, 'ok');
        assert.equal(healthInitBody.degraded, false);
        assert.equal(healthInitBody.activeRunners, 1);
        assert.equal(healthInitBody.configuredRunners, 1);
        assert.equal(healthInitBody.runnerCircuitOpen, false);

        const say1 = await fetch(`${stack.ready.gateway.url}/api/say`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'baseline before crash' }),
        });
        assert.equal(say1.status, 200, await say1.clone().text());
        const baselineAssistantCount = await waitFor(async () => {
          const cnt = countAssistantMsgs(stack.ready.kernel.stateDbPath);
          return cnt >= 1 ? cnt : null;
        }, 10_000);
        assert.ok(baselineAssistantCount >= 1);

        // 2. Trip the circuit breaker (1 allowed restart, 2nd crash opens circuit with 800ms cooldown)
        const pid1 = stack.ready.runners[0]!.pid;
        process.kill(pid1, 'SIGKILL');
        const pid2 = await waitFor(async () => {
          const cur = stack.ready.runners[0]?.pid;
          return cur && cur !== pid1 ? cur : null;
        }, 10_000);
        assert.notEqual(pid2, pid1);

        process.kill(pid2, 'SIGKILL');
        const circuitEv = await waitFor(
          async () => capturedEvents.find((e) => e.event === 'leaf.runner_circuit_open' && e.child === 'runner-1') ?? null,
          10_000,
        );
        assert.equal(circuitEv.controlPlaneHealthy, true);
        assert.equal(circuitEv.recoveryScheduled, true);
        assert.equal(circuitEv.cooldownMs, 800);
        assert.equal(circuitEv.cycle, 1);

        // 3. While in circuit-open cooldown: /healthz, leaf status, and leaf doctor must honestly expose degraded state
        const healthDegradedRes = await fetch(`${stack.ready.gateway.url}/healthz`);
        assert.equal(healthDegradedRes.status, 200);
        const healthDegraded = (await healthDegradedRes.json()) as {
          ok: boolean;
          status: string;
          degraded: boolean;
          activeRunners: number;
          configuredRunners: number;
          runnerCircuitOpen: boolean;
          runners: {
            configured: number;
            active: number;
            degraded: boolean;
            circuitOpen: boolean;
            circuitOpenRunners: string[];
            nextRecoveryAt: number | null;
          };
        };
        assert.equal(healthDegraded.ok, true);
        assert.equal(healthDegraded.status, 'degraded');
        assert.equal(healthDegraded.degraded, true);
        assert.equal(healthDegraded.activeRunners, 0);
        assert.equal(healthDegraded.configuredRunners, 1);
        assert.equal(healthDegraded.runnerCircuitOpen, true);
        assert.deepEqual(healthDegraded.runners.circuitOpenRunners, ['runner-1']);
        assert.equal(typeof healthDegraded.runners.nextRecoveryAt, 'number');

        const statusJsonIo = captureIo();
        const statusJsonCode = await runLeafStatusCli(['--data-dir', dataDir, '--json'], {
          stdout: statusJsonIo.stdoutFn,
          stderr: statusJsonIo.stderrFn,
          env,
        });
        assert.equal(statusJsonCode, 0, statusJsonIo.stderr);
        const statusDegraded = JSON.parse(statusJsonIo.stdout) as LeafStatusReport;
        assert.equal(statusDegraded.running, true);
        assert.equal(statusDegraded.state, 'degraded');
        assert.equal(statusDegraded.degraded, true);
        assert.equal(statusDegraded.gatewayHealthy, true);
        assert.equal(statusDegraded.kernelReachable, true);
        assert.equal(statusDegraded.activeRunners, 0);
        assert.equal(statusDegraded.configuredRunners, 1);
        assert.equal(statusDegraded.runnerCircuitOpen, true);
        assert.deepEqual(statusDegraded.runners?.circuitOpenRunners, ['runner-1']);

        const statusHumanIo = captureIo();
        assert.equal(
          await runLeafStatusCli(['--data-dir', dataDir], {
            stdout: statusHumanIo.stdoutFn,
            stderr: statusHumanIo.stderrFn,
            env,
          }),
          0,
        );
        assert.match(statusHumanIo.stdout, /Leaf Agent Status: degraded/);
        assert.match(statusHumanIo.stdout, /Runners:\s+0\/1 active \[degraded; circuit open: runner-1/);

        const doctorDegraded = await runLeafDoctor({ dataDir, env, skipLocalModels: true });
        assert.equal(doctorDegraded.gateway.running, true);
        assert.equal(doctorDegraded.gateway.degraded, true);
        assert.equal(doctorDegraded.checks.find((c) => c.id === 'gateway')?.status, 'warn');

        // 4. Enqueue a message while 0 runners are alive -> queued in inbox (stranded until auto-recovery)
        const say2 = await fetch(`${stack.ready.gateway.url}/api/say`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'stranded message during circuit open' }),
        });
        assert.equal(say2.status, 200, await say2.clone().text());
        assert.ok(countPendingUserInbox(stack.ready.kernel.stateDbPath) >= 1, 'message must be queued while runner is down');

        // 5. Wait for cooldown auto-recovery -> runner respawns and drains the stranded message automatically
        const pid3 = await waitFor(async () => {
          const cur = stack.ready.runners[0]?.pid;
          return cur && cur !== pid2 && isProcessAlive(cur) ? cur : null;
        }, 10_000);
        assert.notEqual(pid3, pid2);
        assert.ok(
          capturedEvents.some((e) => e.event === 'leaf.runner_circuit_recovering' && e.child === 'runner-1' && e.cycle === 1),
          'must emit leaf.runner_circuit_recovering when cooldown elapses',
        );
        assert.ok(
          capturedEvents.some(
            (e) =>
              e.event === 'leaf.runner_restarted' &&
              e.child === 'runner-1' &&
              e.pid === pid3 &&
              e.recoveredFromCircuitOpen === true,
          ),
          'must emit leaf.runner_restarted with recoveredFromCircuitOpen=true',
        );

        await waitFor(async () => {
          const pending = countPendingUserInbox(stack.ready.kernel.stateDbPath);
          const assistantCount = countAssistantMsgs(stack.ready.kernel.stateDbPath);
          return pending === 0 && assistantCount > baselineAssistantCount ? true : null;
        }, 10_000);

        // 6. Health endpoints and CLI status recover cleanly to ok/running
        const healthRecovered = (await (await fetch(`${stack.ready.gateway.url}/healthz`)).json()) as {
          ok: boolean;
          status: string;
          degraded: boolean;
          activeRunners: number;
          runnerCircuitOpen: boolean;
        };
        assert.equal(healthRecovered.ok, true);
        assert.equal(healthRecovered.status, 'ok');
        assert.equal(healthRecovered.degraded, false);
        assert.equal(healthRecovered.activeRunners, 1);
        assert.equal(healthRecovered.runnerCircuitOpen, false);

        const statusRecIo = captureIo();
        assert.equal(
          await runLeafStatusCli(['--data-dir', dataDir, '--json'], {
            stdout: statusRecIo.stdoutFn,
            stderr: statusRecIo.stderrFn,
            env,
          }),
          0,
        );
        const statusRecovered = JSON.parse(statusRecIo.stdout) as LeafStatusReport;
        assert.equal(statusRecovered.state, 'running');
        assert.equal(statusRecovered.degraded, false);
        assert.equal(statusRecovered.activeRunners, 1);
        assert.equal(statusRecovered.runnerCircuitOpen, false);

        const doctorRecovered = await runLeafDoctor({ dataDir, env, skipLocalModels: true });
        assert.equal(doctorRecovered.gateway.running, true);
        assert.equal(doctorRecovered.gateway.degraded, undefined);
        assert.equal(doctorRecovered.checks.find((c) => c.id === 'gateway')?.status, 'ok');
      } finally {
        await stack.stop();
      }
    } finally {
      process.stderr.write = origStderrWrite;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it(
    'freezing leaf-kernel with SIGSTOP transitions Gateway /healthz and leaf status to degraded (even if gatewayHealthy=true), and SIGCONT recovers to ok/running',
    { skip: process.platform === 'win32' && '[PLATFORM_ONLY] SIGSTOP/SIGCONT requires POSIX' },
    async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5385-sigstop-'));
      const homeDir = path.join(tmp, 'home');
      const dataDir = path.join(tmp, 'data');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });

      const env = cleanCtxTestEnv({
        HOME: homeDir,
        TMPDIR: tmp,
        LEAF_DATA_DIR: dataDir,
        LEAF_STATE_DB: path.join(dataDir, 'state.db'),
        LEAF_TRACES_DIR: path.join(dataDir, 'traces'),
        LEAF_MODE: 'local',
        LEAF_PROCESS_MODEL: 'multi',
        LEAF_REQUIRE_AUTH: '0',
        LEAF_CONSOLE_DIST_DIR: 'none',
        LEAF_MODEL_PROVIDER: 'mock',
        LEAF_TEST_FAST_SQLITE: '1',
      });

      const stack = await startLeafStack(
        {
          mode: 'local',
          processModel: 'multi',
          dataDir,
          gatewayHost: '127.0.0.1',
          gatewayPort: 0,
          runnerCount: 0,
          startupTimeoutMs: 15_000,
          shutdownTimeoutMs: 5_000,
        },
        env,
      );

      let kernelPaused = false;
      const kernelPid = stack.ready.kernel.pid;
      const mockHealthyGw = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: 'ok' }));
      });
      await new Promise<void>((resolve) => mockHealthyGw.listen(0, '127.0.0.1', () => resolve()));
      const mockHealthyGwPort = (mockHealthyGw.address() as net.AddressInfo).port;
      const mockHealthyGwUrl = `http://127.0.0.1:${mockHealthyGwPort}`;

      try {
        // 1. Baseline healthy
        const baseStatus = await inspectLeafStatus({ dataDir, timeoutMs: 1_000, env });
        assert.equal(baseStatus.running, true);
        assert.equal(baseStatus.state, 'running');
        assert.equal(baseStatus.degraded, false);
        assert.equal(baseStatus.gatewayHealthy, true);
        assert.equal(baseStatus.kernelReachable, true);

        // 2. Freeze leaf-kernel with SIGSTOP
        process.kill(kernelPid, 'SIGSTOP');
        kernelPaused = true;

        const frozenHealth = await waitFor(async () => {
          const res = await fetch(`${stack.ready.gateway.url}/healthz`);
          const body = (await res.json()) as {
            ok: boolean;
            status: string;
            degraded: boolean;
            kernelSocket: { ok: boolean; outcome: string };
          };
          return body.ok === false ? body : null;
        }, 5_000);
        assert.equal(frozenHealth.ok, false);
        assert.equal(frozenHealth.status, 'degraded');
        assert.equal(frozenHealth.degraded, true);
        assert.deepEqual(frozenHealth.kernelSocket, { ok: false, outcome: 'timeout' });

        const frozenStatusIo = captureIo();
        const frozenCode = await runLeafStatusCli(['--data-dir', dataDir, '--timeout-ms', '800', '--json'], {
          stdout: frozenStatusIo.stdoutFn,
          stderr: frozenStatusIo.stderrFn,
          env,
        });
        assert.equal(frozenCode, 0, frozenStatusIo.stderr);
        const frozenStatus = JSON.parse(frozenStatusIo.stdout) as LeafStatusReport;
        assert.equal(frozenStatus.running, true);
        assert.equal(frozenStatus.state, 'degraded');
        assert.equal(frozenStatus.degraded, true);
        assert.equal(frozenStatus.gatewayHealthy, false);
        assert.equal(frozenStatus.kernelReachable, false);

        // Split-brain invariant: even if gatewayHealthy === true (e.g. cached/external gateway),
        // kernelReachable === false MUST still report state="degraded", degraded=true!
        const splitStatus = await inspectLeafStatus({
          dataDir,
          gatewayUrl: mockHealthyGwUrl,
          timeoutMs: 400,
          env,
        });
        assert.equal(splitStatus.running, true);
        assert.equal(splitStatus.gatewayHealthy, true);
        assert.equal(splitStatus.kernelReachable, false);
        assert.equal(splitStatus.state, 'degraded');
        assert.equal(splitStatus.degraded, true);

        // 3. Resume leaf-kernel with SIGCONT -> both /healthz and leaf status recover cleanly
        process.kill(kernelPid, 'SIGCONT');
        kernelPaused = false;

        const recoveredHealth = await waitFor(async () => {
          const res = await fetch(`${stack.ready.gateway.url}/healthz`);
          const body = (await res.json()) as {
            ok: boolean;
            status: string;
            degraded: boolean;
            kernelSocket: { ok: boolean; outcome: string };
          };
          return body.ok === true ? body : null;
        }, 5_000);
        assert.equal(recoveredHealth.ok, true);
        assert.equal(recoveredHealth.status, 'ok');
        assert.equal(recoveredHealth.degraded, false);
        assert.deepEqual(recoveredHealth.kernelSocket, { ok: true, outcome: 'connected' });

        // Reverse split-brain invariant: when kernelReachable === true but gatewayHealthy === false,
        // inspectLeafStatus also reports state="degraded", degraded=true.
        await new Promise<void>((resolve) => mockHealthyGw.close(() => resolve()));
        const downGwStatus = await inspectLeafStatus({
          dataDir,
          gatewayUrl: mockHealthyGwUrl,
          timeoutMs: 400,
          env,
        });
        assert.equal(downGwStatus.running, true);
        assert.equal(downGwStatus.gatewayHealthy, false);
        assert.equal(downGwStatus.kernelReachable, true);
        assert.equal(downGwStatus.state, 'degraded');
        assert.equal(downGwStatus.degraded, true);

        const recoveredStatusIo = captureIo();
        const recoveredCode = await runLeafStatusCli(['--data-dir', dataDir, '--timeout-ms', '1000', '--json'], {
          stdout: recoveredStatusIo.stdoutFn,
          stderr: recoveredStatusIo.stderrFn,
          env,
        });
        assert.equal(recoveredCode, 0, recoveredStatusIo.stderr);
        const recoveredStatus = JSON.parse(recoveredStatusIo.stdout) as LeafStatusReport;
        assert.equal(recoveredStatus.running, true);
        assert.equal(recoveredStatus.state, 'running');
        assert.equal(recoveredStatus.degraded, false);
        assert.equal(recoveredStatus.gatewayHealthy, true);
        assert.equal(recoveredStatus.kernelReachable, true);
      } finally {
        if (kernelPaused) {
          try {
            process.kill(kernelPid, 'SIGCONT');
          } catch {
            // ignore
          }
        }
        await new Promise<void>((resolve) => mockHealthyGw.close(() => resolve())).catch(() => {});
        await stack.stop();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );
});

describe('desktop-runtime.mjs lifecycle verification and residual unmerged/dangling worktree cleanup', () => {
  it('recognizes desktop-runtime.mjs across macOS, Windows, and Linux command lines while rejecting spoofed arguments', () => {
    for (const valid of [
      '/Applications/Leaf Agent.app/Contents/Resources/node/bin/node /Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/desktop-runtime.mjs up --mode local --process-model inline --host 127.0.0.1 --port 0 --json',
      '/Library/Application Support/fnm/aliases/default/bin/node /Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin/desktop-runtime.mjs up --mode local --process-model inline',
      '"C:\\Program Files\\Leaf Agent\\resources\\runtime\\node\\node.exe" "C:\\Program Files\\Leaf Agent\\resources\\runtime\\bin\\desktop-runtime.mjs" up --mode local --process-model inline --json',
      'C:\\Program Files\\Leaf Agent\\resources\\runtime\\node\\node.exe C:\\Program Files\\Leaf Agent\\resources\\runtime\\bin\\desktop-runtime.mjs up --mode local --process-model inline',
      ['/opt/Leaf Agent/resources/runtime/node/bin/node', '/opt/Leaf Agent/resources/runtime/bin/desktop-runtime.mjs', 'up', '--mode', 'local', '--process-model', 'inline'].join('\0'),
      '/usr/local/bin/node /workspace/repo/apps/desktop/src/desktop-runtime.mjs up --mode local --process-model inline',
    ]) {
      assert.equal(isLeafRuntimeCommandLine(valid), true, `expected valid desktop-runtime cmdline: ${valid}`);
    }
    for (const invalid of [
      'node /opt/runtime/bin/desktop-runtime.mjs',
      'node /opt/runtime/bin/desktop-runtime.mjs --port 8080',
      'node /opt/runtime/bin/desktop-runtime.mjs status',
      'node /opt/runtime/bin/desktop-runtime.mjs --data-dir up',
      'node /opt/runtime/bin/fake-desktop-runtime.mjs up --mode local --process-model inline',
      'node /tmp/other.js /opt/runtime/bin/desktop-runtime.mjs up',
      'node -e "0" /opt/runtime/bin/desktop-runtime.mjs up',
      'python3 /opt/runtime/bin/desktop-runtime.mjs up',
    ]) {
      assert.equal(isLeafRuntimeCommandLine(invalid), false, `expected invalid desktop-runtime cmdline: ${invalid}`);
    }
  });

  it('stops orphaned desktop-runtime.mjs processes cleanly whether kernel.sock is reachable or not, and protects startup and shared temp markers', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX signals and /proc cmdline');
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-desktop-rt-'));
    const dataDir = path.join(tmp, 'data');
    const runDir = path.join(dataDir, 'run');
    const runtimeBinDir = path.join(tmp, 'runtime', 'bin');
    const entryScript = path.join(runtimeBinDir, 'desktop-runtime.mjs');
    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir });
    await fsp.mkdir(runDir, { recursive: true });
    await fsp.mkdir(runtimeBinDir, { recursive: true });
    await fsp.writeFile(
      entryScript,
      `process.on('SIGTERM', () => process.exit(0));\nsetInterval(() => {}, 1000);\n`,
      'utf8',
    );

    const spawnFakeDesktopRuntime = async () => {
      const child = spawn(
        process.execPath,
        [entryScript, 'up', '--mode', 'local', '--process-model', 'inline', '--host', '127.0.0.1', '--port', '0', '--json'],
        { env, stdio: 'ignore' },
      );
      const waitForExit = trackChildExit(child);
      assert.ok(child.pid && child.pid > 1);
      if (process.platform === 'linux') {
        await waitFor(() => {
          try {
            return fs.readFileSync(`/proc/${child.pid!}/cmdline`, 'utf8').includes('desktop-runtime.mjs');
          } catch {
            return false;
          }
        }, 3_000, 10);
      }
      return { child, waitForExit };
    };

    const childrenToKill: ChildProcess[] = [];
    t.after(async () => {
      for (const c of childrenToKill) {
        if (c.exitCode === null && c.signalCode === null) {
          try { c.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }
      await fsp.rm(tmp, { recursive: true, force: true });
    });

    // 1. Live desktop-runtime.mjs WITH reachable kernel.sock -> stopLeafLocalRuntime verifies & stops it.
    const dbPath = path.join(dataDir, 'state.db');
    const tracesDir = path.join(dataDir, 'traces');
    const sockPath = path.join(dataDir, 'kernel.sock');
    await fsp.mkdir(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath, { env });
    const kernelServer = new KernelServer(db, { socketPath: sockPath, tracesDir });
    await kernelServer.start();
    t.after(async () => {
      await kernelServer.close().catch(() => {});
      db.close();
    });

    const rtWithKernel = await spawnFakeDesktopRuntime();
    childrenToKill.push(rtWithKernel.child);
    writeLocalInlineRuntimeState(dataDir, {
      pid: rtWithKernel.child.pid!,
      ownerStartTime: readProcessIdentity(rtWithKernel.child.pid!)?.startTime,
      mode: 'local',
      processModel: 'inline',
      gatewayUrl: 'http://127.0.0.1:17830',
      host: '127.0.0.1',
      port: 17830,
      dataDir,
      stateDbPath: dbPath,
      socketPath: sockPath,
      startedAt: Date.now(),
      worktreeGcMounted: true,
    });
    await fsp.writeFile(
      path.join(runDir, 'desktop-local-runtime.pid'),
      JSON.stringify({ desktopPid: 99999999, runtimePid: rtWithKernel.child.pid!, dataDir, entryScript }),
      'utf8',
    );

    const verifiedWithKernel = await verifyLeafRuntimeProcess(rtWithKernel.child.pid!);
    assert.equal(verifiedWithKernel.verified, true, JSON.stringify(verifiedWithKernel));

    const stopWithKernel = await stopLeafLocalRuntime({ dataDir, env, force: true, timeoutMs: 3_000 });
    assert.equal(stopWithKernel.ok, true, JSON.stringify(stopWithKernel));
    assert.equal(stopWithKernel.stopped, true);
    assert.equal(stopWithKernel.alreadyStopped, false);
    assert.equal(stopWithKernel.pid, rtWithKernel.child.pid);
    await rtWithKernel.waitForExit(5_000);
    assert.equal(isProcessAlive(rtWithKernel.child.pid!), false);
    assert.equal(readLocalInlineRuntimeState(dataDir), null);
    assert.equal(fs.existsSync(path.join(runDir, 'desktop-local-runtime.pid')), false);

    await kernelServer.close();

    // 2. Live desktop-runtime.mjs WITHOUT reachable kernel.sock (and without ownerStartTime):
    //    status reports running/degraded (not stale), startup refuses duplicate instance,
    //    sharedTempInUse protects its temp marker, and stop terminates the live process
    //    instead of deleting local-inline.json and falsely reporting alreadyStopped: true.
    const rtOfflineKernel = await spawnFakeDesktopRuntime();
    childrenToKill.push(rtOfflineKernel.child);
    writeLocalInlineRuntimeState(dataDir, {
      pid: rtOfflineKernel.child.pid!,
      mode: 'local',
      processModel: 'inline',
      gatewayUrl: 'http://127.0.0.1:17831',
      host: '127.0.0.1',
      port: 17831,
      dataDir,
      stateDbPath: dbPath,
      socketPath: path.join(dataDir, 'offline-kernel.sock'),
      startedAt: Date.now(),
      worktreeGcMounted: false,
    });
    await fsp.writeFile(
      path.join(runDir, 'desktop-local-runtime.pid'),
      JSON.stringify({ desktopPid: 99999999, runtimePid: rtOfflineKernel.child.pid!, dataDir, entryScript }),
      'utf8',
    );

    const statusOffline = await inspectLeafStatus({ dataDir, env, timeoutMs: 250 });
    assert.equal(statusOffline.running, true);
    assert.equal(statusOffline.state, 'degraded');
    assert.equal(statusOffline.staleRuntimeFile, false);
    assert.equal(statusOffline.pid, rtOfflineKernel.child.pid);

    await assert.rejects(
      () => withLocalRuntimeStartup(dataDir, env, async () => ({ stop: async () => {} })),
      /already running/i,
    );

    if (process.platform === 'linux') {
      const uidPart = typeof process.getuid === 'function' ? `${process.getuid()}-` : 'user-';
      const markerDir = fs.mkdtempSync(path.join(env.TMPDIR!, `.leaf-runtime-${uidPart}${rtOfflineKernel.child.pid!}-`));
      assert.equal(sharedTempInUse(env.TMPDIR!), true, 'sharedTempInUse must treat live desktop-runtime.mjs marker as active');
      fs.rmSync(markerDir, { recursive: true, force: true });
    }

    const stopOffline = await stopLeafLocalRuntime({ dataDir, env, force: true, timeoutMs: 3_000 });
    assert.equal(stopOffline.ok, true, JSON.stringify(stopOffline));
    assert.equal(stopOffline.stopped, true);
    assert.equal(stopOffline.alreadyStopped, false);
    assert.equal(stopOffline.pid, rtOfflineKernel.child.pid);
    await rtOfflineKernel.waitForExit(5_000);
    assert.equal(isProcessAlive(rtOfflineKernel.child.pid!), false);
    assert.equal(readLocalInlineRuntimeState(dataDir), null);
    assert.equal(fs.existsSync(path.join(runDir, 'desktop-local-runtime.pid')), false);
  });

  it('local worktree GC soft-archives expired residual_unmerged worktrees, removes residual_dangling worktrees, and cleans managed branches while protecting unknown dirs', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-local-res-gc-'));
    t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
    const dataDir = path.join(tmp, 'data');
    const worktreesDir = path.join(dataDir, 'worktrees');
    const repoLive = path.join(tmp, 'repo-live');
    const repoDeleted = path.join(tmp, 'repo-deleted');
    await initGitRepo(repoLive);
    await initGitRepo(repoDeleted);
    await fsp.mkdir(worktreesDir, { recursive: true });

    const driver = createWorktreeDriver('git', worktreesDir);
    const unmergedWt = await driver.create({
      sourceDir: repoLive,
      id: 'del-worker-unmerged',
      branch: 'leaf/del-worker-unmerged/head',
      baseDir: worktreesDir,
    });
    await fsp.writeFile(path.join(unmergedWt.worktreeDir, 'committed.ts'), 'export const committed = 1;\n', 'utf8');
    await git(unmergedWt.worktreeDir, ['add', 'committed.ts']);
    await git(unmergedWt.worktreeDir, ['commit', '-qm', 'worker unmerged commit']);
    await fsp.writeFile(path.join(unmergedWt.worktreeDir, 'uncommitted.txt'), 'wip local edit\n', 'utf8');

    const danglingWt = await driver.create({
      sourceDir: repoDeleted,
      id: 'del-worker-dangling',
      branch: 'leaf/del-worker-dangling/head',
      baseDir: worktreesDir,
    });
    await fsp.mkdir(path.join(danglingWt.worktreeDir, 'build-cache'), { recursive: true });
    await fsp.writeFile(path.join(danglingWt.worktreeDir, 'build-cache', 'artifact.bin'), 'cached\n', 'utf8');
    await fsp.rm(repoDeleted, { recursive: true, force: true });

    const unknownDir = path.join(worktreesDir, 'user-notes');
    await fsp.mkdir(unknownDir, { recursive: true });
    await fsp.writeFile(path.join(unknownDir, 'keep.txt'), 'do not delete\n', 'utf8');

    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir });
    const pruner = createLocalWorktreePruner({ dataDir, env, defaultGracePeriodMs: 0 });
    const report = await pruner.pruneWorktrees({ activeWorktrees: [], minAgeMs: 0 });

    assert.deepEqual(report.errors, []);
    assert.equal(report.scanned, 3);
    assert.equal(report.pruned.length, 2, JSON.stringify(report));
    assert.equal(report.archived.length, 1, JSON.stringify(report));
    assert.equal(report.prunedDangling?.length, 1, JSON.stringify(report));
    assert.deepEqual(report.prunedBranches, ['leaf/del-worker-unmerged/head']);
    assert.deepEqual(report.skippedUnsafe, [fs.realpathSync(unknownDir)]);

    assert.equal(fs.existsSync(unmergedWt.worktreeDir), false);
    assert.equal(fs.existsSync(danglingWt.worktreeDir), false);
    assert.equal(await fsp.readFile(path.join(unknownDir, 'keep.txt'), 'utf8'), 'do not delete\n');
    assert.equal(await git(repoLive, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/leaf/']), '');

    const archRef = report.archived[0]!.archiveRef;
    assert.match(archRef, /^refs\/leaf\/archive\/del-worker-unmerged-/);
    assert.equal(await git(repoLive, ['show', `${archRef}:committed.ts`]), 'export const committed = 1;');
    assert.equal(await git(repoLive, ['show', `${archRef}:uncommitted.txt`]), 'wip local edit');
  });

  it('leaf uninstall --force archives dirty managed worktrees before removing them', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-uninstall-force-res-'));
    t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
    const dataDir = path.join(tmp, 'data');
    const worktreesDir = path.join(dataDir, 'worktrees');
    const repoLive = path.join(tmp, 'repo-live');
    const repoDeleted = path.join(tmp, 'repo-deleted');
    await initGitRepo(repoLive);
    await initGitRepo(repoDeleted);
    await fsp.mkdir(worktreesDir, { recursive: true });
    await fsp.writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({ workspaceDir: repoLive }), 'utf8');

    const driver = createWorktreeDriver('git', worktreesDir);
    const dirtyWt = await driver.create({
      sourceDir: repoLive,
      id: 'del-worker-dirty',
      branch: 'leaf/del-worker-dirty/head',
      baseDir: worktreesDir,
    });
    await fsp.writeFile(path.join(dirtyWt.worktreeDir, 'README.md'), 'unmerged commit\n');
    await git(dirtyWt.worktreeDir, ['commit', '-qam', 'unmerged edit']);
    const dirtyHead = await git(dirtyWt.worktreeDir, ['rev-parse', 'HEAD']);
    await fsp.writeFile(path.join(dirtyWt.worktreeDir, 'README.md'), 'staged edit\n');
    await git(dirtyWt.worktreeDir, ['add', 'README.md']);
    await fsp.writeFile(path.join(dirtyWt.worktreeDir, 'README.md'), 'unstaged edit\n');
    await fsp.writeFile(path.join(dirtyWt.worktreeDir, 'dirty.txt'), 'uncommitted change\n');
    const filteredFiles = ['.env.local', 'private.pem'];
    for (const name of filteredFiles) {
      await fsp.writeFile(path.join(dirtyWt.worktreeDir, name), `excluded contents of ${name}\n`);
    }
    const excludedBlobs = await Promise.all(filteredFiles.map(name => git(dirtyWt.worktreeDir, ['hash-object', name])));
    await fsp.writeFile(path.join(repoLive, 'README.md'), 'source checkout edit\n');
    const sourceHead = await git(repoLive, ['rev-parse', 'HEAD']);
    const sourceIndex = await git(repoLive, ['write-tree']);

    const cleanUnmergedWt = await driver.create({
      sourceDir: repoLive,
      id: 'del-worker-clean-unmerged',
      branch: 'leaf/del-worker-clean-unmerged/head',
      baseDir: worktreesDir,
    });
    await fsp.writeFile(path.join(cleanUnmergedWt.worktreeDir, 'committed.txt'), 'committed change\n', 'utf8');
    await git(cleanUnmergedWt.worktreeDir, ['add', 'committed.txt']);
    await git(cleanUnmergedWt.worktreeDir, ['commit', '-qm', 'unmerged clean commit']);

    const danglingWt = await driver.create({
      sourceDir: repoDeleted,
      id: 'del-worker-dangling',
      branch: 'leaf/del-worker-dangling/head',
      baseDir: worktreesDir,
    });
    await fsp.writeFile(path.join(danglingWt.worktreeDir, 'leftover.txt'), 'stale\n', 'utf8');
    await fsp.rm(repoDeleted, { recursive: true, force: true });

    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir });
    const realDirtyPath = fs.realpathSync(dirtyWt.worktreeDir);
    const realCleanUnmergedPath = fs.realpathSync(cleanUnmergedWt.worktreeDir);
    const realDanglingPath = fs.realpathSync(danglingWt.worktreeDir);

    // Without --force, dirty, clean unmerged, and dangling worktrees stay protected and dataDir is retained.
    const safeDry = await runLeafUninstall({ dataDir, env, dryRun: true, force: false });
    assert.equal(safeDry.ok, true);
    assert.equal(safeDry.worktrees.find((w) => w.path === realDirtyPath)?.action, 'skip_dirty');
    assert.equal(safeDry.worktrees.find((w) => w.path === realCleanUnmergedPath)?.action, 'skip_unmerged');
    assert.equal(safeDry.worktrees.find((w) => w.path === realDanglingPath)?.action, 'skip_unverified');
    assert.equal(safeDry.branches.find((b) => b.branch === 'leaf/del-worker-dirty/head')?.action, 'skip_checked_out');
    assert.equal(safeDry.dataDir.action, 'keep');

    assert.match(formatLeafUninstallHuman(safeDry), /Pass `--force`/);
    const safeApply = await runLeafUninstall({ dataDir, env, dryRun: false });
    assert.equal(safeApply.worktrees.find(w => w.path === realDirtyPath)?.action, 'skip_dirty');
    assert.equal(safeApply.dataDir.action, 'keep');
    assert.equal(await fsp.readFile(path.join(realDirtyPath, 'dirty.txt'), 'utf8'), 'uncommitted change\n');
    const preview = await runLeafUninstall({ dataDir, env, force: true });
    assert.match(formatLeafUninstallHuman(preview), /archive then remove/);
    assert.equal(preview.dataDir.action, 'remove');
    assert.equal(await git(repoLive, ['for-each-ref', '--format=%(refname)', 'refs/leaf/archive/']), '');

    const cli = await runLifecycleCli<LeafUninstallReport>(runLeafUninstallCli,
      ['--data-dir', dataDir, '--apply', '--force', '--json'], env);
    assert.equal(cli.code, 0, cli.stdout);
    const forced = cli.json();
    assert.equal(forced.ok, true, JSON.stringify(forced.errors));
    assert.equal(forced.worktrees.find((w) => w.path === realDirtyPath)?.action, 'remove');
    assert.equal(forced.worktrees.find((w) => w.path === realCleanUnmergedPath)?.action, 'remove');
    assert.equal(forced.worktrees.find((w) => w.path === realDanglingPath)?.action, 'remove');
    assert.equal(forced.branches.find((b) => b.branch === 'leaf/del-worker-dirty/head')?.action, 'delete');
    assert.equal(forced.branches.find((b) => b.branch === 'leaf/del-worker-clean-unmerged/head')?.action, 'delete');
    assert.equal(forced.dataDir.action, 'remove');
    assert.equal(forced.dataDir.removed, true);
    assert.equal(fs.existsSync(dataDir), false);
    assert.equal(await git(repoLive, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/leaf/']), '');
    assert.equal(await git(repoLive, ['rev-parse', 'HEAD']), sourceHead);
    assert.equal(await git(repoLive, ['write-tree']), sourceIndex);
    assert.equal(await fsp.readFile(path.join(repoLive, 'README.md'), 'utf8'), 'source checkout edit\n');

    const archiveRef = forced.worktrees.find(w => w.path === realDirtyPath)?.archiveRef;
    assert.ok(archiveRef && archiveRef.startsWith('refs/leaf/archive/'), 'dirty worktree must have a recovery archive ref');
    assert.ok(formatLeafUninstallHuman(forced).includes(archiveRef));
    assert.equal(await git(repoLive, ['rev-parse', `${archiveRef}^1`]), dirtyHead);
    assert.equal(await git(repoLive, ['show', `${archiveRef}^2:README.md`]), 'staged edit');
    assert.equal(await git(repoLive, ['show', `${archiveRef}:README.md`]), 'unstaged edit');
    assert.equal(await git(repoLive, ['show', `${archiveRef}:dirty.txt`]), 'uncommitted change');
    for (const blob of excludedBlobs) await assert.rejects(git(repoLive, ['cat-file', '-e', blob]));
  });

  it('leaf uninstall --force retains the data directory and branch when a dirty file exceeds the archive limit', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-uninstall-oversize-'));
    t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
    const dataDir = path.join(tmp, 'data');
    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir });
    const repo = path.join(tmp, 'source');
    await initGitRepo(repo);
    const wt = await createWorktreeDriver('git', path.join(dataDir, 'worktrees')).create({
      sourceDir: repo, id: 'draft', branch: 'leaf/draft/head',
    });
    const draft = path.join(wt.worktreeDir, 'large.bin');
    await fsp.writeFile(draft, '');
    await fsp.truncate(draft, 51 * 1024 * 1024);
    const report = await runLeafUninstall({ dataDir, env, force: true, dryRun: false });
    assert.equal(report.ok, false);
    assert.equal(report.dataDir.action, 'keep');
    assert.match(report.errors[0]!.error, /Archive size limit exceeded/);
    assert.equal((await fsp.stat(draft)).size, 51 * 1024 * 1024);
    assert.equal(await git(wt.worktreeDir, ['branch', '--show-current']), 'leaf/draft/head');
  });

  it('explicit custom --data-dir without LEAF_WORKTREE_BASE_DIR isolates status and uninstall from host HOME/xwt and shared temp worktree roots', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-custom-datadir-scope-'));
    t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
    const env = makeIsolatedEnv(tmp, { XDG_DATA_HOME: '', LOCALAPPDATA: path.join(tmp, 'local') });
    const customDataDir = path.join(tmp, 'sandbox-data');
    const customWorktreesDir = path.join(customDataDir, 'worktrees');
    const sharedRepo = path.join(tmp, 'shared-repo');
    await initGitRepo(sharedRepo);
    await fsp.mkdir(customWorktreesDir, { recursive: true });
    await fsp.writeFile(path.join(customDataDir, 'settings.json'), JSON.stringify({ workspaceDir: sharedRepo }), 'utf8');

    // Host-wide worktree roots outside customDataDir: HOME/xwt/<repo> and TMPDIR/leaf-worktrees-<uid>
    const hostXwtContainer = path.join(env.HOME!, 'xwt', 'shared-repo');
    const tempName =
      process.platform === 'linux' && typeof process.getuid === 'function'
        ? `leaf-worktrees-${process.getuid()}`
        : 'leaf-worktrees';
    const hostTempContainer = path.join(env.TMPDIR!, tempName);
    await fsp.mkdir(hostXwtContainer, { recursive: true });
    await fsp.mkdir(hostTempContainer, { recursive: true });

    const hostXwtWt = await createWorktreeDriver('git', hostXwtContainer).create({
      sourceDir: sharedRepo,
      id: 'host-xwt-worker',
      branch: 'leaf/host-xwt-worker/head',
      baseDir: hostXwtContainer,
    });
    const hostTempWt = await createWorktreeDriver('git', hostTempContainer).create({
      sourceDir: sharedRepo,
      id: 'host-tmp-worker',
      branch: 'leaf/host-tmp-worker/head',
      baseDir: hostTempContainer,
    });
    const scopedWt = await createWorktreeDriver('git', customWorktreesDir).create({
      sourceDir: sharedRepo,
      id: 'sandbox-worker',
      branch: 'leaf/sandbox-worker/head',
      baseDir: customWorktreesDir,
    });

    const realHostXwtContainer = fs.realpathSync(hostXwtContainer);
    const realHostTempContainer = fs.realpathSync(hostTempContainer);
    const realHostXwtWt = fs.realpathSync(hostXwtWt.worktreeDir);
    const realHostTempWt = fs.realpathSync(hostTempWt.worktreeDir);
    const realScopedWt = fs.realpathSync(scopedWt.worktreeDir);

    // 1. `leaf status --data-dir <custom>` must not scan HOME/xwt/*, TMPDIR/leaf-worktrees-*, or /var/tmp/leaf-worktrees.
    const status = await inspectLeafStatus({ dataDir: customDataDir, env });
    assert.equal(status.worktrees.containerDirs.includes(realHostXwtContainer), false);
    assert.equal(status.worktrees.containerDirs.includes(realHostTempContainer), false);
    assert.equal(status.worktrees.containerDirs.includes('/var/tmp/leaf-worktrees'), false);
    assert.equal(status.worktrees.items.some((w) => w.path === realHostXwtWt), false);
    assert.equal(status.worktrees.items.some((w) => w.path === realHostTempWt), false);
    assert.equal(status.worktrees.items.some((w) => w.path === realScopedWt), true);

    // 2. `leaf uninstall --apply --data-dir <custom>` must clean only customDataDir's worktree and leave host worktrees untouched.
    const uninstall = await runLeafUninstall({ dataDir: customDataDir, env, dryRun: false, keepData: true });
    assert.equal(uninstall.ok, true, JSON.stringify(uninstall.errors));
    assert.equal(uninstall.worktrees.some((w) => w.path === realHostXwtWt), false);
    assert.equal(uninstall.worktrees.some((w) => w.path === realHostTempWt), false);
    assert.equal(uninstall.removed.worktrees.includes(realScopedWt), true);
    assert.equal(fs.existsSync(scopedWt.worktreeDir), false);
    assert.equal(fs.existsSync(hostXwtWt.worktreeDir), true);
    assert.equal(fs.existsSync(hostTempWt.worktreeDir), true);
  });

  it('leaf uninstall --force removes residual_dangling worktree with read-only nested entries via rmWithRetry', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-uninstall-dangling-retry-'));
    const dataDir = path.join(tmp, 'data');
    const worktreesDir = path.join(dataDir, 'worktrees');
    const repoDeleted = path.join(tmp, 'repo-deleted');
    let lockedSubDir: string | undefined;
    let lockedFile: string | undefined;
    t.after(async () => {
      if (lockedSubDir) await fsp.chmod(lockedSubDir, 0o700).catch(() => {});
      if (lockedFile) await fsp.chmod(lockedFile, 0o600).catch(() => {});
      await fsp.rm(tmp, { recursive: true, force: true });
    });

    await initGitRepo(repoDeleted);
    await fsp.mkdir(worktreesDir, { recursive: true });
    const driver = createWorktreeDriver('git', worktreesDir);
    const danglingWt = await driver.create({
      sourceDir: repoDeleted,
      id: 'del-worker-dangling-ro',
      branch: 'leaf/del-worker-dangling-ro/head',
      baseDir: worktreesDir,
    });
    lockedSubDir = path.join(danglingWt.worktreeDir, 'locked-cache');
    lockedFile = path.join(lockedSubDir, 'readonly.bin');
    await fsp.mkdir(lockedSubDir, { recursive: true });
    await fsp.writeFile(lockedFile, 'readonly-artifact\n', 'utf8');
    await fsp.chmod(lockedFile, 0o444);
    await fsp.chmod(lockedSubDir, 0o555);
    await fsp.rm(repoDeleted, { recursive: true, force: true });

    const env = makeIsolatedEnv(tmp, { LEAF_DATA_DIR: dataDir });
    const realDanglingPath = fs.realpathSync(danglingWt.worktreeDir);
    const result = await runLeafUninstall({ dataDir, env, dryRun: false, force: true, keepData: true });

    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.deepEqual(result.errors, []);
    assert.equal(result.removed.worktrees.includes(realDanglingPath), true);
    assert.equal(fs.existsSync(danglingWt.worktreeDir), false);
  });

  it('background coordinator + local pruner reclaims expired closed unmerged/squash/rebase/switched-branch worktrees with workspace_json while protecting active/held workers and preserving repo gc.auto', async (t) => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-bg-gc-terminal-'));
    t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
    const dataDir = path.join(tmp, 'data');
    const repoDir = path.join(tmp, 'repo');
    const worktreesDir = path.join(dataDir, 'worktrees');
    await initGitRepo(repoDir);
    await fsp.mkdir(worktreesDir, { recursive: true });
    await fsp.writeFile(path.join(dataDir, 'settings.json'), JSON.stringify({ workspaceDir: repoDir }), 'utf8');

    const env = makeIsolatedEnv(tmp, {
      LEAF_DATA_DIR: dataDir,
      LEAF_WORKTREE_BASE_DIR: worktreesDir,
      LEAF_WORKTREE_GC_INTERVAL_MS: '0',
    });

    const driver = createWorktreeDriver('git', worktreesDir);

    // 1. Unmerged closed worker -> soft-archived and removed past grace period.
    const unmergedWt = await driver.create({
      sourceDir: repoDir,
      id: 'w-unmerged',
      branch: 'leaf/w-unmerged/head',
      baseDir: worktreesDir,
    });
    await fsp.writeFile(path.join(unmergedWt.worktreeDir, 'unmerged.ts'), 'export const keep = 42;\n', 'utf8');
    await git(unmergedWt.worktreeDir, ['add', 'unmerged.ts']);
    await git(unmergedWt.worktreeDir, ['commit', '-qm', 'unmerged worker commit']);

    // 2. Squash-merged closed worker (even with a subsequent edit to the same file on main!) -> clean prune, no archive ref.
    const squashWt = await driver.create({
      sourceDir: repoDir,
      id: 'w-squash-merged',
      branch: 'leaf/w-squash-merged/head',
      baseDir: worktreesDir,
    });
    await fsp.writeFile(path.join(squashWt.worktreeDir, 'squash.ts'), 'export const v = 1;\n', 'utf8');
    await git(squashWt.worktreeDir, ['add', 'squash.ts']);
    await git(squashWt.worktreeDir, ['commit', '-qm', 'squash part 1']);
    await fsp.writeFile(path.join(squashWt.worktreeDir, 'squash.ts'), 'export const v = 2;\n', 'utf8');
    await git(squashWt.worktreeDir, ['add', 'squash.ts']);
    await git(squashWt.worktreeDir, ['commit', '-qm', 'squash part 2']);
    await git(repoDir, ['merge', '--squash', 'leaf/w-squash-merged/head']);
    await git(repoDir, ['commit', '-qm', 'squash merge worker']);
    await fsp.writeFile(path.join(repoDir, 'squash.ts'), 'export const v = 2;\nexport const followUp = true;\n', 'utf8');
    await git(repoDir, ['add', 'squash.ts']);
    await git(repoDir, ['commit', '-qm', 'follow-up edit on main']);

    // 3. Rebase/cherry-pick merged closed worker -> clean prune, no archive ref.
    const rebaseWt = await driver.create({
      sourceDir: repoDir,
      id: 'w-rebase-merged',
      branch: 'leaf/w-rebase-merged/head',
      baseDir: worktreesDir,
    });
    await fsp.writeFile(path.join(rebaseWt.worktreeDir, 'rebased.ts'), 'export const r = 1;\n', 'utf8');
    await git(rebaseWt.worktreeDir, ['add', 'rebased.ts']);
    await git(rebaseWt.worktreeDir, ['commit', '-qm', 'rebased change']);
    const rebaseSha = await git(rebaseWt.worktreeDir, ['rev-parse', 'HEAD']);
    await git(repoDir, ['cherry-pick', rebaseSha]);

    // 4. Merged into main (--no-ff), then main repo switched to an unrelated feature branch.
    const switchedWt = await driver.create({
      sourceDir: repoDir,
      id: 'w-merged-switched',
      branch: 'leaf/w-merged-switched/head',
      baseDir: worktreesDir,
    });
    await fsp.writeFile(path.join(switchedWt.worktreeDir, 'switched.ts'), 'export const sw = true;\n', 'utf8');
    await git(switchedWt.worktreeDir, ['add', 'switched.ts']);
    await git(switchedWt.worktreeDir, ['commit', '-qm', 'feature landed on main']);
    await git(repoDir, ['checkout', '-b', 'feature-branch']);
    await git(repoDir, ['checkout', 'main']);
    await git(repoDir, ['merge', '--no-ff', '--no-edit', 'leaf/w-merged-switched/head']);
    await git(repoDir, ['checkout', 'feature-branch']);

    // 5. Running and held workers -> strictly protected from pruning.
    const runningWt = await driver.create({
      sourceDir: repoDir,
      id: 'w-active',
      branch: 'leaf/w-active/head',
      baseDir: worktreesDir,
    });
    const heldWt = await driver.create({
      sourceDir: repoDir,
      id: 'w-held',
      branch: 'leaf/w-held/head',
      baseDir: worktreesDir,
    });

    const oldTime = Date.now() - 48 * 60 * 60 * 1000;
    for (const wt of [unmergedWt, squashWt, rebaseWt, switchedWt, runningWt, heldWt]) {
      await backdateTree(wt.worktreeDir, oldTime);
    }

    const stack = await startLeafStack({ mode: 'local', dataDir, gatewayPort: 0, runnerCount: 0 }, env);
    try {
      const ready = stack.ready as LocalInlineReadyInfo;
      const db = openKernelDb(ready.kernel.stateDbPath, { env });
      try {
        const now = Date.now();
        const ins = db.raw.prepare(
          `INSERT INTO actors (id, kind, name, status, work_dir, workspace_json, updated_at)
           VALUES (?, 'worker', ?, ?, ?, ?, ?)`,
        );
        const addActor = (id: string, status: string, wtPath: string, branch: string) => {
          ins.run(
            id,
            id,
            status,
            wtPath,
            JSON.stringify({ kind: 'worktree', id, root: wtPath, repo: repoDir, branch, writeScope: ['.'] }),
            now,
          );
        };
        addActor('w-unmerged', 'closed', unmergedWt.worktreeDir, 'leaf/w-unmerged/head');
        addActor('w-squash-merged', 'closed', squashWt.worktreeDir, 'leaf/w-squash-merged/head');
        addActor('w-rebase-merged', 'closed', rebaseWt.worktreeDir, 'leaf/w-rebase-merged/head');
        addActor('w-merged-switched', 'closed', switchedWt.worktreeDir, 'leaf/w-merged-switched/head');
        addActor('w-active', 'running', runningWt.worktreeDir, 'leaf/w-active/head');
        addActor('w-held', 'held', heldWt.worktreeDir, 'leaf/w-held/head');
      } finally {
        db.close();
      }

      const pass = await stack.worktreeGcCoordinator!.runOnce({ minAgeMs: 30 * 60 * 1000 });
      assert.equal(pass.ran, true);
      assert.ok(pass.report);
      assert.deepEqual(pass.report.errors, []);
      assert.equal(pass.report.scanned, 6);
      assert.equal(pass.report.pruned.length, 4, JSON.stringify(pass.report));
      assert.equal(pass.report.archived.length, 1, JSON.stringify(pass.report));
      assert.equal(pass.report.skippedActive.length, 2, JSON.stringify(pass.report));

      assert.equal(fs.existsSync(unmergedWt.worktreeDir), false);
      assert.equal(fs.existsSync(squashWt.worktreeDir), false);
      assert.equal(fs.existsSync(rebaseWt.worktreeDir), false);
      assert.equal(fs.existsSync(switchedWt.worktreeDir), false);
      assert.equal(fs.existsSync(runningWt.worktreeDir), true);
      assert.equal(fs.existsSync(heldWt.worktreeDir), true);

      const archiveRef = pass.report.archived[0]!.archiveRef;
      assert.match(archiveRef, /^refs\/leaf\/archive\/w-unmerged-/);
      assert.equal(await git(repoDir, ['show', `${archiveRef}:unmerged.ts`]), 'export const keep = 42;');

      const remainingBranches = (await git(repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/leaf/']))
        .split('\n')
        .filter(Boolean)
        .sort();
      assert.deepEqual(remainingBranches, ['leaf/w-active/head', 'leaf/w-held/head']);

      // User repo gc.auto must remain unset (never permanently mutated to 0).
      await assert.rejects(() => git(repoDir, ['config', '--local', '--get', 'gc.auto']));
    } finally {
      await stack.stop('TEST_CLEANUP');
    }
  });

  it('retries local healthz probe once on timeout under startup load without retrying non-timeout failures', async () => {
    assert.ok(DEFAULT_PROBE_TIMEOUT_MS >= 2_000, `Expected default probe timeout >= 2000ms, got ${DEFAULT_PROBE_TIMEOUT_MS}`);

    let hitCount = 0;
    const stallingServer = http.createServer((req, res) => {
      if (req.url !== '/healthz') {
        res.statusCode = 404;
        res.end();
        return;
      }
      hitCount += 1;
      if (hitCount === 1) {
        // Simulate startup event-loop stall that exceeds the first probe timeout.
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, status: 'ok' }));
          }
        }, 500);
        timer.unref();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'ok' }));
    });
    await new Promise<void>((resolve) => stallingServer.listen(0, '127.0.0.1', () => resolve()));
    const stallingPort = (stallingServer.address() as net.AddressInfo).port;
    const stallingUrl = `http://127.0.0.1:${stallingPort}`;

    let errHitCount = 0;
    const failingServer = http.createServer((_req, res) => {
      errHitCount += 1;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
    });
    await new Promise<void>((resolve) => failingServer.listen(0, '127.0.0.1', () => resolve()));
    const failingPort = (failingServer.address() as net.AddressInfo).port;
    const failingUrl = `http://127.0.0.1:${failingPort}`;

    try {
      const recovered = await probeGatewayHealthzDetails(stallingUrl, 180, {
        retryOnTimeout: true,
        retryDelayMs: 20,
      });
      assert.equal(recovered.ok, true);
      assert.equal(hitCount, 2, 'Should retry once after a timeout and recover');

      const failedFast = await probeGatewayHealthzDetails(failingUrl, 500, {
        retryOnTimeout: true,
        retryDelayMs: 20,
      });
      assert.equal(failedFast.ok, false);
      assert.equal(errHitCount, 1, 'HTTP 503 must fail fast without retrying');
    } finally {
      await new Promise<void>((resolve) => stallingServer.close(() => resolve()));
      await new Promise<void>((resolve) => failingServer.close(() => resolve()));
    }
  });

  it('skips foreign-owned shared temp worktree containers in scanLocalWorktreeLandscape and inspectLeafStatus', async (t) => {
    if (process.platform === 'win32' || typeof process.getuid !== 'function') {
      t.skip('POSIX uid ownership check only applies on Unix');
      return;
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-uid-filter-'));
    try {
      const homeDir = path.join(root, 'home');
      const tmpDir = path.join(root, 'tmp');
      const sharedTempContainer = path.join(tmpDir, 'leaf-worktrees');
      const repoDir = path.join(root, 'repo');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(sharedTempContainer, { recursive: true });
      await initGitRepo(repoDir);

      const wtDir = path.join(sharedTempContainer, 'foreign-worker-wt');
      await git(repoDir, ['worktree', 'add', '-b', 'leaf/foreign-worker/head', wtDir]);

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: homeDir,
        XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
        TMPDIR: tmpDir,
        LEAF_DATA_DIR: undefined,
        LEAF_WORKTREE_BASE_DIR: undefined,
        LEAF_WORKSPACE_DIR: undefined,
        LEAF_REPO_DIR: undefined,
      };
      const defaultDataDir = resolveDefaultLocalDataDir({ env });
      const actualUid = process.getuid();
      const otherUid = actualUid + 12345;
      const realSharedContainer = fs.realpathSync(sharedTempContainer);

      // Owned by currentUid -> discovered normally.
      const ownedScan = await scanLocalWorktreeLandscape({
        dataDir: defaultDataDir,
        env,
        currentUid: actualUid,
      });
      assert.equal(ownedScan.containerDirs.includes(realSharedContainer), true);
      assert.equal(ownedScan.worktrees.some((w) => w.path === fs.realpathSync(wtDir)), true);

      // Owned by another OS uid -> skipped completely (never scanned or reported in containerDirs).
      const foreignStatus = await inspectLeafStatus({
        env,
        currentUid: otherUid,
      });
      assert.equal(foreignStatus.worktrees.containerDirs.includes(realSharedContainer), false);
      assert.equal(foreignStatus.worktrees.items.some((w) => w.path === fs.realpathSync(wtDir)), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
