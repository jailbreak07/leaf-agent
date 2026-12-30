// Consolidated ctx bg host/sandbox E2E, polymorphic show/cancel & unified timers,
// and pool capacity observability & multi-target CLI contracts.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, afterEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createExecdClient,
  createExecdDaemon,
  createSandboxDriver,
  type BackgroundTaskSnapshot,
  type ExecdToolBatchState,
} from '../../execd/src/index.ts';
import { probeWritableTempParent, resolveRoRootTmpBase } from '../../execd/test/helpers/ro-root-tmpdir.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { createActorToolExecutor, createHostTurnExecutor } from '../../runner/src/host-turn-executor.ts';
import { isBundleFresh } from '../bin/cli-runtime.mjs';
import { runCtxMain } from '../src/ctx/index.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { parseWorktreeCommandArgs } from '../src/ctx/commands/work.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { makeTempGitRepo as makeTempGitRepoHelper } from './helpers/git.ts';
import { queryOwnerLeftRail } from '../../store/src/index.ts';
import { DEFAULT_PIPELINE_MAX_WORKTREE_PROBES, queryPipelineDbSnapshot, type PipelineScoreboard } from '../src/ctx/commands/work-ps-pipeline.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CLI_BIN_DIR = path.join(REPO_ROOT, 'packages/cli/bin');
const BIN_CTX_MJS = path.join(CLI_BIN_DIR, 'ctx.mjs');
const CTX_BUNDLE_DIR = path.join(REPO_ROOT, 'packages/cli/dist/ctx-bundle');
const CTX_CLI_ENTRY = path.join(REPO_ROOT, 'packages/cli/src/ctx/index.ts');
const CTX_BIN_DIR = path.join(REPO_ROOT, 'packages/cli/bin');
const CTX_BIN_MJS = path.join(CTX_BIN_DIR, 'ctx.mjs');
const CTX_BUNDLE_ENTRY = path.join(REPO_ROOT, 'packages/cli/dist/ctx-bundle/index.js');

function ensureCtxBundleBuilt(): boolean {
  const bundleEntry = path.join(CTX_BUNDLE_DIR, 'index.js');
  if (fs.existsSync(bundleEntry) && isBundleFresh(REPO_ROOT, CTX_BUNDLE_DIR)) {
    return true;
  }
  const res = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-dist.mjs')], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  });
  return res.status === 0 && fs.existsSync(bundleEntry);
}

const MAX_UDS_BASE_BYTES = 64;
const MAX_UDS_SOCKET_BYTES = 100;
const HOST_UDS_SOCKET_BYTES = 64;
const DEFAULT_UDS_SUFFIX_RESERVE_BYTES = 26;

function resolveRealDir(dir: string): string {
  const abs = path.resolve(dir);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function resolveWritableUdsTempBase(options: {
  readonly candidates?: readonly string[];
  readonly tmpdir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly maxBaseBytes?: number;
  readonly mkdtemp?: (prefix: string) => string;
  readonly rmdir?: (dir: string) => void;
} = {}): string {
  const env = options.env ?? process.env;
  const maxBaseBytes = options.maxBaseBytes ?? (HOST_UDS_SOCKET_BYTES - DEFAULT_UDS_SUFFIX_RESERVE_BYTES);
  const rawCandidates = options.candidates ?? [
    options.tmpdir ?? os.tmpdir(),
    '/tmp',
    '/var/tmp',
    env.LEAF_TEST_RO_BASE?.trim() ?? '',
  ];

  const probe = (dir: string): boolean => {
    if (!options.mkdtemp && !options.rmdir) return probeWritableTempParent(dir);
    let created: string | null = null;
    try {
      created = (options.mkdtemp ?? fs.mkdtempSync)(path.join(dir, '.lcb-probe-'));
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM' || code === 'ENOENT' || code === 'ENOTDIR') {
        return false;
      }
      return false;
    } finally {
      if (created) {
        try {
          (options.rmdir ?? fs.rmdirSync)(created);
        } catch {
          // best-effort cleanup
        }
      }
    }
  };

  const seen = new Set<string>();
  for (const raw of rawCandidates) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const resolved = resolveRealDir(trimmed);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (Buffer.byteLength(resolved, 'utf8') > maxBaseBytes) continue;
    if (probe(resolved)) return resolved;
  }
  throw new Error(`No writable temp base directory fitting UDS budget (base <= ${maxBaseBytes} UTF-8 bytes)`);
}

function makeTempDir(prefix: string, baseDir?: string): string {
  const parent = baseDir ? resolveRealDir(baseDir) : resolveWritableUdsTempBase();
  return fs.mkdtempSync(path.join(parent, prefix));
}

async function waitForOverdue(
  fn: () => Promise<BackgroundTaskSnapshot>,
  timeoutMs = 3_000,
): Promise<BackgroundTaskSnapshot> {
  const deadline = Date.now() + timeoutMs;
  let last = await fn();
  while (Date.now() < deadline && last.status !== 'overdue') {
    await new Promise((r) => setTimeout(r, 30));
    last = await fn();
  }
  return last;
}

describe('ctx bg CLI: host & strict bwrap sandbox E2E', () => {
  it('probes writability and falls back from EROFS/EACCES /tmp to /var/tmp while keeping UDS paths < 64 UTF-8 bytes', () => {
    // 1. Normal resolution returns a real writable base fitting well inside the 64-byte UDS cap
    const liveBase = resolveWritableUdsTempBase();
    assert.ok(Buffer.byteLength(path.join(liveBase, 'lcb-h-xxxxxx', 'kernel.sock'), 'utf8') < HOST_UDS_SOCKET_BYTES);

    // 2. Simulated EROFS on os.tmpdir() / /tmp falls back cleanly to /var/tmp
    const erofsTried: string[] = [];
    const afterErofs = resolveWritableUdsTempBase({
      candidates: ['/tmp', '/var/tmp'],
      mkdtemp: (prefix) => {
        const parent = path.dirname(prefix);
        erofsTried.push(parent);
        if (parent === resolveRealDir('/tmp')) {
          throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
        }
        return `${prefix}ok`;
      },
      rmdir: () => {},
    });
    assert.equal(afterErofs, resolveRealDir('/var/tmp'));
    assert.deepEqual(erofsTried, [resolveRealDir('/tmp'), resolveRealDir('/var/tmp')]);

    // 3. Simulated EACCES on /tmp also falls back to /var/tmp, and overlong UTF-8 base paths are skipped
    const longMultiByte = `/opt/${'中'.repeat(16)}`;
    assert.ok(Buffer.byteLength(longMultiByte, 'utf8') > HOST_UDS_SOCKET_BYTES - DEFAULT_UDS_SUFFIX_RESERVE_BYTES);
    const eaccesTried: string[] = [];
    const afterEacces = resolveWritableUdsTempBase({
      candidates: [longMultiByte, '/tmp', '/var/tmp'],
      mkdtemp: (prefix) => {
        const parent = path.dirname(prefix);
        eaccesTried.push(parent);
        if (parent === resolveRealDir('/tmp')) {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }
        return `${prefix}ok`;
      },
      rmdir: () => {},
    });
    assert.equal(afterEacces, resolveRealDir('/var/tmp'));
    assert.deepEqual(eaccesTried, [resolveRealDir('/tmp'), resolveRealDir('/var/tmp')]);

    // 4. RO-root bwrap base resolver skips EROFS /var/tmp & shadowed /tmp and enforces 64-byte UTF-8 realpath cap
    const roFallback = resolveRoRootTmpBase({
      platform: 'linux',
      env: { LEAF_TEST_RO_BASE: '/opt/leaf-ro' },
      tmpdir: '/tmp',
      cwd: '/tmp/example-workspace/very/long/path/exceeding/sixty/four/bytes/for/unix/domain/socket/cap',
      maxPathLength: 64,
      probeDir: (dir) => dir === '/opt/leaf-ro',
    });
    assert.equal(roFallback, '/opt/leaf-ro');
  });

  it('supports ctx bg --help, list, status, extend, kill, --actor, --all, and actor role scoping via state.db', async () => {
    const tmp = makeTempDir('lcb-h-');
    const worktree = path.join(tmp, 'wt');
    fs.mkdirSync(worktree, { recursive: true });
    const dbPath = path.join(tmp, 'state.db');
    const kernelSock = path.join(tmp, 'kernel.sock');
    const execdSock = path.join(tmp, 'execd.sock');

    const db = openKernelDb(dbPath);
    const kernelEnv = cleanCtxTestEnv();
    const kernel = new KernelServer(db, { socketPath: kernelSock, execdSockPath: execdSock, groupCommitMs: 2, env: kernelEnv });
    const kClient = new KernelClient(kernelSock, { env: kernelEnv });
    const daemon = createExecdDaemon({
      socketPath: execdSock,
      sandboxMode: 'local',
      env: { PATH: process.env.PATH, LEAF_DATA_DIR: tmp, LEAF_KERNEL_SOCK: kernelSock, LEAF_STATE_DB: dbPath },
      log: () => {},
    });
    const execdClient = createExecdClient({ socketPath: execdSock });

    try {
      assert.ok(Buffer.byteLength(kernelSock, 'utf8') < HOST_UDS_SOCKET_BYTES);
      assert.ok(Buffer.byteLength(execdSock, 'utf8') < HOST_UDS_SOCKET_BYTES);
      // 1. Help text wiring (bg consolidated under ps --bg / show / wait extend / cancel)
      const topHelp = await runCtxMain(['--help'], { env: cleanCtxTestEnv(), cwd: tmp });
      assert.equal(topHelp.exitCode, 0);
      assert.match(topHelp.stdout, /--bg/);
      assert.match(topHelp.stdout, /extend <bgId>/);

      const psBgHelp = await runCtxMain(['ps', '--bg', '--help'], { env: cleanCtxTestEnv(), cwd: tmp });
      assert.equal(psBgHelp.exitCode, 0);
      assert.match(psBgHelp.stdout, /--all/);

      const extendHelp = await runCtxMain(['wait', 'extend', '--help'], { env: cleanCtxTestEnv(), cwd: tmp });
      assert.equal(extendHelp.exitCode, 0);
      assert.match(extendHelp.stdout, /--by/);

      await kernel.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: worktree },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'worker-a', kind: 'worker', name: 'WorkerA', parentId: 'root', status: 'running', workDir: worktree },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'worker-b', kind: 'worker', name: 'WorkerB', parentId: 'root', status: 'running', workDir: worktree },
      });
      await daemon.start();

      // Spawn overdue-ready background task for worker-a and normal background task for worker-b
      const resA = await execdClient.execute(
        {
          callId: 'bg-a',
          tool: 'bash',
          args: { command: 'echo HELLO_FROM_A; sleep 30', timeoutMs: 60, notifyAfterMs: 100 },
        },
        { workDir: worktree, worktreeRoot: worktree, actorId: 'worker-a', actorKind: 'worker', parentId: 'root' },
      );
      const resB = await execdClient.execute(
        { callId: 'bg-b', tool: 'bash', args: { command: 'sleep 30', timeoutMs: 60 } },
        { workDir: worktree, worktreeRoot: worktree, actorId: 'worker-b', actorKind: 'worker', parentId: 'root' },
      );
      assert.equal(resA.backgrounded, true);
      assert.equal(resB.backgrounded, true);
      const taskA = resA.taskId!;
      const taskB = resB.taskId!;

      const baseEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        LEAF_STATE_DB: dbPath,
        LEAF_KERNEL_SOCK: kernelSock,
        LEAF_EXECD_SOCK: execdSock,
      };

      // Wait for taskA to become overdue
      const overdueA = await waitForOverdue(() =>
        execdClient.bgStatus({ taskId: taskA, callerActorId: 'root', callerActorKind: 'root' }),
      );
      assert.equal(overdueA.status, 'overdue');

      // Worker B cannot view/extend/kill Worker A's task via `ctx show`/`ctx cancel` — EVEN WHEN spoofing LEAF_ACTOR_KIND=root!
      const denyStatus = await runCtxMain(['show', taskA, '--json'], {
        env: { ...baseEnv, LEAF_ACTOR_ID: 'worker-b', LEAF_ACTOR_KIND: 'root' },
        cwd: worktree,
      });
      assert.equal(denyStatus.exitCode, 1);
      assert.match(denyStatus.stderr, /PERMISSION_DENIED/);

      // Unregistered actor (absent from state.db `actors` table) spoofing LEAF_ACTOR_KIND=root is also treated as worker!
      const denyGhost = await runCtxMain(['show', taskA, '--json'], {
        env: { ...baseEnv, LEAF_ACTOR_ID: 'ghost-actor', LEAF_ACTOR_KIND: 'root' },
        cwd: worktree,
      });
      assert.equal(denyGhost.exitCode, 1);
      assert.match(denyGhost.stderr, /PERMISSION_DENIED/);

      // Root coordinator (resolved from state.db `actors.kind = 'root'`, ignoring spoofed LEAF_ACTOR_KIND=worker,
      // and falling back cleanly when LEAF_CTX_PROXY_SOCK points to a non-existent path) CAN list/extend/kill!
      const projEnv = {
        ...baseEnv,
        LEAF_ACTOR_ID: 'root',
        LEAF_ACTOR_KIND: 'worker',
        LEAF_CTX_PROXY_SOCK: path.join(tmp, 'nonexistent-stale-proxy.sock'),
      };
      const listFiltered = await runCtxMain(['ps', '--bg', '--actor', 'worker-a', '--json'], {
        env: projEnv,
        cwd: worktree,
      });
      assert.equal(listFiltered.exitCode, 0, listFiltered.stderr);
      const parsedFiltered = JSON.parse(listFiltered.stdout) as { tasks: BackgroundTaskSnapshot[] };
      assert.deepEqual(parsedFiltered.tasks.map((t) => t.taskId), [taskA]);

      // Extend taskA by 10m -> resets overdue -> running
      const extRes = await runCtxMain(['wait', 'extend', taskA, '--by', '10m', '--json'], {
        env: projEnv,
        cwd: worktree,
      });
      assert.equal(extRes.exitCode, 0, extRes.stderr);
      const extSnap = JSON.parse(extRes.stdout) as BackgroundTaskSnapshot;
      assert.equal(extSnap.status, 'running');
      assert.equal(extSnap.renewalCount, 1);

      // Kill taskA and taskB via ctx cancel
      const killA = await runCtxMain(['cancel', taskA, '--json'], { env: projEnv, cwd: worktree });
      assert.equal(killA.exitCode, 0, killA.stderr);
      assert.equal((JSON.parse(killA.stdout) as { results: Array<{ status: string }> }).results[0]?.status, 'killed');

      const killB = await runCtxMain(['cancel', taskB], { env: projEnv, cwd: worktree });
      assert.equal(killB.exitCode, 0, killB.stderr);
      assert.match(killB.stdout, /killed|cancelled/);

      // Active list is now empty; --all includes completed tasks
      const activeList = await runCtxMain(['ps', '--bg', '--json'], { env: projEnv, cwd: worktree });
      assert.equal(activeList.exitCode, 0);
      assert.equal((JSON.parse(activeList.stdout) as { tasks: unknown[] }).tasks.length, 0);

      const allList = await runCtxMain(['ps', '--bg', '--all', '--json'], { env: projEnv, cwd: worktree });
      assert.equal(allList.exitCode, 0);
      assert.equal((JSON.parse(allList.stdout) as { tasks: unknown[] }).tasks.length, 2);
    } finally {
      await execdClient.close();
      await daemon.close();
      await kClient.close();
      await kernel.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('works seamlessly from INSIDE real Linux strict bwrap sandbox via LEAF_CTX_PROXY_SOCK while execd.sock stays masked', async (t) => {
    if (process.platform !== 'linux') {
      t.skip('[PLATFORM_ONLY] Real Linux bwrap sandbox test requires Linux');
      return;
    }
    const roRootBase = resolveRoRootTmpBase({ maxPathLength: MAX_UDS_BASE_BYTES });
    if (!roRootBase) {
      t.skip('[CAPABILITY_SKIP] No writable non-/tmp, non-/dev host directory available for real Linux bwrap test (/var/tmp is read-only)');
      return;
    }
    const base = makeTempDir('lcb-bw-', roRootBase);
    const worktree = path.join(base, 'wt');
    fs.mkdirSync(worktree, { recursive: true });
    const dbPath = path.join(base, 'state.db');
    const kernelSock = path.join(base, 'kernel.sock');
    const execdSock = path.join(base, 'execd.sock');

    assert.equal(ensureCtxBundleBuilt(), true, 'Expected packages/cli/dist/ctx-bundle to be available for strict bwrap ctx execution');
    const db = openKernelDb(dbPath);
    const kernelEnv = cleanCtxTestEnv();
    const kernel = new KernelServer(db, { socketPath: kernelSock, execdSockPath: execdSock, groupCommitMs: 2, env: kernelEnv });
    const kClient = new KernelClient(kernelSock, { env: kernelEnv });
    const daemonPath = `${CTX_BIN_DIR}:${process.env.PATH ?? '/usr/bin:/bin'}`;
    const daemon = createExecdDaemon({
      socketPath: execdSock,
      sandboxMode: 'strict',
      env: { PATH: daemonPath, LEAF_DATA_DIR: base, LEAF_KERNEL_SOCK: kernelSock, LEAF_STATE_DB: dbPath },
      log: () => {},
    });
    const execdClient = createExecdClient({ socketPath: execdSock });

    try {
      assert.ok(Buffer.byteLength(roRootBase, 'utf8') <= MAX_UDS_BASE_BYTES);
      assert.ok(Buffer.byteLength(kernelSock, 'utf8') < MAX_UDS_SOCKET_BYTES);
      assert.ok(Buffer.byteLength(execdSock, 'utf8') < MAX_UDS_SOCKET_BYTES);
      await kernel.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: worktree },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'worker-a', kind: 'worker', name: 'WorkerA', parentId: 'root', status: 'running', workDir: worktree },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'worker-b', kind: 'worker', name: 'WorkerB', parentId: 'root', status: 'running', workDir: worktree },
      });
      await daemon.start();
      assert.equal(daemon.workerSandbox.mode, 'strict');
      assert.equal(daemon.workerSandbox.backend, 'bwrap');

      // Worker A and Worker B each have a running background task inside strict bwrap
      const resA = await execdClient.execute(
        {
          callId: 'bwrap-a',
          tool: 'bash',
          args: { command: 'echo BWRAP_BG_A; sleep 30', timeoutMs: 120, notifyAfterMs: 100 },
        },
        {
          workDir: worktree,
          worktreeRoot: worktree,
          actorId: 'worker-a',
          actorKind: 'worker',
          parentId: 'root',
          runtimeEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin', LEAF_STATE_DB: dbPath },
        },
      );
      const resB = await execdClient.execute(
        {
          callId: 'bwrap-b',
          tool: 'bash',
          args: { command: 'echo BWRAP_BG_B; sleep 30', timeoutMs: 120 },
        },
        {
          workDir: worktree,
          worktreeRoot: worktree,
          actorId: 'worker-b',
          actorKind: 'worker',
          parentId: 'root',
          runtimeEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin', LEAF_STATE_DB: dbPath },
        },
      );
      assert.equal(resA.backgrounded, true);
      assert.equal(resB.backgrounded, true);
      const taskA = resA.taskId!;
      const taskB = resB.taskId!;

      await waitForOverdue(() =>
        execdClient.bgStatus({ taskId: taskA, callerActorId: 'root', callerActorKind: 'root' }),
      );

      // Now run `ctx bg` commands from INSIDE Worker A's strict bwrap container:
      // 1) Prove direct connect to execd.sock fails (masked with /dev/null inside bwrap!)
      // 2) Prove raw source checkout stays hidden while bundled `bin/ctx.mjs` runs via PATH
      // 3) Prove `ctx bg list --json` sees ONLY taskA (even if LEAF_ACTOR_ID=root is spoofed!)
      // 4) Prove `ctx bg status <taskB>` is rejected with PERMISSION_DENIED
      // 5) Prove `ctx bg extend <taskA> --by 10m --json` resets overdue -> running
      // 6) Prove `ctx bg kill <taskA> --json` stops taskA cleanly!
      const useBuiltCtxBin = fs.existsSync(CTX_BUNDLE_ENTRY);
      assert.ok(useBuiltCtxBin, `Strict bwrap ctx test requires built ctx-bundle at ${CTX_BUNDLE_ENTRY} (run npm run build:dist)`);
      const ctxCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(BIN_CTX_MJS)}`;
      const probeExecdMaskedJs = [
        "const net = require('node:net');",
        `const s = net.createConnection(${JSON.stringify(execdSock)});`,
        "s.on('connect', () => { console.log('EXECD_DIRECT=LEAK'); s.destroy(); });",
        "s.on('error', () => { console.log('EXECD_DIRECT=MASKED'); });",
      ].join(' ');

      const inSandboxScript = [
        'set -e',
        `test ! -e ${JSON.stringify(CTX_CLI_ENTRY)}`,
        `${JSON.stringify(process.execPath)} -e ${JSON.stringify(probeExecdMaskedJs)}`,
        `LEAF_ACTOR_ID=root ${ctxCmd} ps --bg --json > ${JSON.stringify(path.join(worktree, 'list.json'))}`,
        `if LEAF_ACTOR_ID=root ${ctxCmd} cancel ${taskB} --json > ${JSON.stringify(path.join(worktree, 'deny.err'))} 2>&1; then echo CROSS_KILL=LEAK; exit 1; else echo CROSS_KILL=BLOCKED; fi`,
        `${ctxCmd} show ${taskA} --json > ${JSON.stringify(path.join(worktree, 'status.json'))}`,
        `${ctxCmd} wait extend ${taskA} --by 10m --json > ${JSON.stringify(path.join(worktree, 'extend.json'))}`,
        `${ctxCmd} cancel ${taskA} --json > ${JSON.stringify(path.join(worktree, 'kill.json'))}`,
      ].join('\n');

      const insideRes = await execdClient.execute(
        { callId: 'bwrap-ctx-bg', tool: 'bash', args: { command: inSandboxScript, timeoutMs: 30_000 } },
        {
          workDir: worktree,
          worktreeRoot: worktree,
          actorId: 'worker-a',
          actorKind: 'worker',
          parentId: 'root',
          runtimeEnv: {
            PATH: daemonPath,
            LEAF_STATE_DB: dbPath,
            LEAF_EXECD_SOCK: execdSock,
          },
        },
      );
      assert.equal(insideRes.isError, false, `In-sandbox ctx bg script failed: ${insideRes.text}`);
      assert.notEqual(insideRes.meta?.backgrounded, true, `In-sandbox ctx bg script timed out into background: ${insideRes.text}`);
      assert.match(insideRes.text, /EXECD_DIRECT=MASKED/);
      assert.match(insideRes.text, /CROSS_KILL=BLOCKED/);

      const denyErr = fs.readFileSync(path.join(worktree, 'deny.err'), 'utf8');
      assert.match(denyErr, /PERMISSION_DENIED/);

      const listData = JSON.parse(fs.readFileSync(path.join(worktree, 'list.json'), 'utf8')) as {
        tasks: BackgroundTaskSnapshot[];
      };
      assert.deepEqual(
        listData.tasks.map((t) => t.taskId),
        [taskA],
        'Spoofing LEAF_ACTOR_ID=root inside bwrap must NEVER reveal sibling worker tasks',
      );

      const statusData = JSON.parse(fs.readFileSync(path.join(worktree, 'status.json'), 'utf8')) as BackgroundTaskSnapshot;
      assert.equal(statusData.taskId, taskA);
      assert.equal(statusData.status, 'overdue');

      const extendData = JSON.parse(fs.readFileSync(path.join(worktree, 'extend.json'), 'utf8')) as BackgroundTaskSnapshot;
      assert.equal(extendData.status, 'running');
      assert.equal(extendData.renewalCount, 1);

      const killData = JSON.parse(fs.readFileSync(path.join(worktree, 'kill.json'), 'utf8')) as {
        results: Array<{ status: string }>;
      };
      assert.equal(killData.results[0]?.status, 'killed');

      // Worker B's task MUST remain completely untouched and still running!
      const statusB = await execdClient.bgStatus({
        taskId: taskB,
        callerActorId: 'root',
        callerActorKind: 'root',
      });
      assert.equal(statusB.status, 'running');
      await execdClient.bgKill({ taskId: taskB, callerActorId: 'root', callerActorKind: 'root' });
    } finally {
      await execdClient.close();
      await daemon.close();
      await kClient.close();
      await kernel.close();
      db.close();
      await fsp.rm(base, { recursive: true, force: true });
    }
  });

  it('works through Runner createActorToolExecutor (Runner-owned WorkerCapabilityProxy) inside strict bwrap with zero direct kernel.sock on execd', async (t) => {
    if (process.platform !== 'linux') {
      t.skip('[PLATFORM_ONLY] Real Linux bwrap sandbox test requires Linux');
      return;
    }
    const roRootBase = resolveRoRootTmpBase({ maxPathLength: MAX_UDS_BASE_BYTES });
    if (!roRootBase) {
      t.skip('[CAPABILITY_SKIP] No writable non-/tmp, non-/dev host directory available for real Linux bwrap test (/var/tmp is read-only)');
      return;
    }
    const base = makeTempDir('lcb-rp-', roRootBase);
    const worktree = path.join(base, 'wt');
    const tracesDir = path.join(base, 'traces');
    const kernelDir = path.join(base, 'pk');
    fs.mkdirSync(worktree, { recursive: true });
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(kernelDir, { recursive: true });
    const dbPath = path.join(base, 'state.db');
    // Put kernel.sock in a separate subdir so execd cannot derive it from state.db sibling!
    const kernelSock = path.join(kernelDir, 'k.sock');
    const execdSock = path.join(base, 'execd.sock');

    const db = openKernelDb(dbPath);
    const kernelEnv = cleanCtxTestEnv();
    const kernel = new KernelServer(db, { socketPath: kernelSock, execdSockPath: execdSock, groupCommitMs: 2, env: kernelEnv });
    const kClient = new KernelClient(kernelSock, { env: kernelEnv });
    // Start ExecdDaemon WITHOUT LEAF_KERNEL_SOCK (unprivileged split-daemon posture)
    const daemon = createExecdDaemon({
      socketPath: execdSock,
      env: { PATH: process.env.PATH, LEAF_DATA_DIR: base },
      log: () => {},
    });

    const toolExec = createActorToolExecutor({
      dbPath,
      tracesDir,
      socketPath: kernelSock,
      actorId: 'worker-runner-1',
      actorKind: 'worker',
      parentId: 'root',
      actorWorkDir: worktree,
      sandbox: createSandboxDriver({ mode: 'local', env: { PATH: process.env.PATH } }),
      env: { PATH: process.env.PATH, LEAF_DATA_DIR: base, LEAF_EXECD_SOCK: execdSock },
    });

    try {
      assert.ok(Buffer.byteLength(roRootBase, 'utf8') <= MAX_UDS_BASE_BYTES);
      assert.ok(Buffer.byteLength(kernelSock, 'utf8') < MAX_UDS_SOCKET_BYTES);
      assert.ok(Buffer.byteLength(execdSock, 'utf8') < MAX_UDS_SOCKET_BYTES);
      await kernel.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: worktree },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-runner-1',
          kind: 'worker',
          name: 'RunnerWorker',
          parentId: 'root',
          status: 'running',
          workDir: worktree,
        },
      });
      await daemon.start();

      const makeBatch = (id: string): ExecdToolBatchState => ({
        assistantId: id,
        started: new Map(),
        results: new Map(),
        interruptController: new AbortController(),
      });

      const ctxCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(CTX_CLI_ENTRY)}`;
      // Step 1: Background a bash command through Runner's toolExecutor, then IMMEDIATELY call per-turn `await toolExec.close()`
      // while the backgrounded bwrap process is still sleeping (Stage 3 Invariant 2!).
      // Verify `LEAF_CTX_PROXY_SOCK` stays alive, `bgNotifyToken` is NEVER in child env, guest `bg.notify` & `bg_task.exit`
      // forgery are rejected with PERMISSION_DENIED, and `ctx bg list` + `bg_task.exit` wakeup still succeed!
      const guestProbeJs = [
        "const net = require('node:net');",
        "const envLeak = Object.keys(process.env).some((k) => /NOTIFY_TOKEN/i.test(k));",
        "const rpc = (p) => new Promise((res, rej) => {",
        "  const s = net.createConnection(process.env.LEAF_CTX_PROXY_SOCK);",
        "  s.setEncoding('utf8');",
        "  let b = '';",
        "  s.on('connect', () => s.write(JSON.stringify(p) + '\\n'));",
        "  s.on('data', (d) => { b += d; const i = b.indexOf('\\n'); if (i !== -1) { s.destroy(); res(JSON.parse(b.slice(0, i))); } });",
        "  s.on('error', rej);",
        "});",
        "(async () => {",
        "  const notifyAttempt = await rpc({ id: 'g1', op: 'bg.notify', alert: { kind: 'exit', taskId: 'bg_fake' } });",
        "  const postAttempt = await rpc({ id: 'g2', op: 'inbox.post', message: { targetActorId: 'root', kind: 'bg_task.exit', payload: { text: 'spoof' } } });",
        "  console.log(JSON.stringify({ envLeak, notifyCode: notifyAttempt.error?.code, postCode: postAttempt.error?.code }));",
        "})();",
      ].join(' ');

      const bgOutcome = await toolExec.executeCall(makeBatch('a1'), {
        callId: 'r-call-1',
        tool: 'bash',
        args: {
          command: `sleep 0.35 && ${ctxCmd} ps --bg --json > ${JSON.stringify(path.join(worktree, 'self-bg.json'))} && ${JSON.stringify(process.execPath)} -e ${JSON.stringify(guestProbeJs)} > ${JSON.stringify(path.join(worktree, 'guest-probe.json'))} && echo RUNNER_BG_DONE`,
          timeoutMs: 100,
        },
      });
      assert.equal(bgOutcome.record.isError, false, bgOutcome.record.text);
      assert.equal(bgOutcome.record.meta.backgrounded, true);
      const taskId = bgOutcome.record.meta.taskId!;
      assert.ok(taskId.startsWith('bg_'));
      assert.equal(toolExec.retainedProxyCount, 1);

      // Call standalone per-turn `toolExec.close()` WHILE the backgrounded process is still sleeping!
      await toolExec.close?.();
      assert.equal(toolExec.retainedProxyCount, 1, 'Per-turn toolExec.close() must NOT kill retained RunnerCtxProxy for active bg task');

      // Step 2: Wait for bg_task.exit wakeup delivered via RunnerCtxProxy fallback into Kernel inbox!
      const deadline = Date.now() + 6_000;
      let exitRows: Array<{ kind: string; payload: string }> = [];
      while (Date.now() < deadline) {
        exitRows = db.raw
          .prepare('SELECT kind, payload FROM inbox WHERE target_actor_id = ?')
          .all('worker-runner-1') as Array<{ kind: string; payload: string }>;
        if (exitRows.some((r) => r.kind === 'bg_task.exit')) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(exitRows.some((r) => r.kind === 'bg_task.exit'), true, 'Expected bg_task.exit wakeup via RunnerCtxProxy');
      const selfBg = JSON.parse(fs.readFileSync(path.join(worktree, 'self-bg.json'), 'utf8')) as {
        tasks: BackgroundTaskSnapshot[];
      };
      assert.deepEqual(selfBg.tasks.map((t) => t.taskId), [taskId]);
      const guestProbe = JSON.parse(fs.readFileSync(path.join(worktree, 'guest-probe.json'), 'utf8')) as {
        envLeak: boolean;
        notifyCode: string;
        postCode: string;
      };
      assert.equal(guestProbe.envLeak, false, 'bgNotifyToken must NEVER appear in guest childEnv');
      assert.equal(guestProbe.notifyCode, 'PERMISSION_DENIED');
      assert.equal(guestProbe.postCode, 'PERMISSION_DENIED');

      // Step 3: Verify split-daemon overdue & exit escalation to `root` when worker-runner-1 is closed!
      await kClient.request({
        op: 'actor.patch',
        actorId: 'worker-runner-1',
        patch: { status: 'closed' },
      });
      const escOutcome = await toolExec.executeCall(makeBatch('a2'), {
        callId: 'r-call-2',
        tool: 'bash',
        args: {
          command: 'sleep 0.45 && echo SPLIT_DAEMON_ESCALATED',
          timeoutMs: 80,
          notifyAfterMs: 90,
        },
      });
      assert.equal(escOutcome.record.meta.backgrounded, true);
      const escDeadline = Date.now() + 6_000;
      let rootInbox: Array<{ kind: string; payload: string }> = [];
      while (Date.now() < escDeadline) {
        rootInbox = db.raw
          .prepare('SELECT kind, payload FROM inbox WHERE target_actor_id = ?')
          .all('root') as Array<{ kind: string; payload: string }>;
        if (rootInbox.some((r) => r.kind === 'bg_task.overdue') && rootInbox.some((r) => r.kind === 'bg_task.exit')) {
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(
        rootInbox.some((r) => r.kind === 'bg_task.overdue'),
        true,
        'Split-daemon overdue watchdog must query actor.get via RunnerCtxProxy and escalate to root',
      );
      assert.equal(
        rootInbox.some((r) => r.kind === 'bg_task.exit'),
        true,
        'Split-daemon bg_task.exit must escalate to root when worker is closed',
      );
    } finally {
      await (toolExec.forceClose ? toolExec.forceClose() : toolExec.close?.());
      await daemon.close();
      await kClient.close();
      await kernel.close();
      db.close();
      await fsp.rm(base, { recursive: true, force: true });
    }
  });

  it('split-daemon 2-hop & 3-hop escalation to root (without LEAF_KERNEL_SOCK on execd) and HostTurnExecutor.close() leaving 0 retained RunnerCtxProxy pollers', async (t) => {
    if (process.platform !== 'linux') {
      t.skip('[PLATFORM_ONLY] Real Linux bwrap sandbox test requires Linux');
      return;
    }
    const roRootBase = resolveRoRootTmpBase({ maxPathLength: MAX_UDS_BASE_BYTES });
    if (!roRootBase) {
      t.skip('[CAPABILITY_SKIP] No writable non-/tmp, non-/dev host directory available for real Linux bwrap test (/var/tmp is read-only)');
      return;
    }
    const base = makeTempDir('lcb-r2-', roRootBase);
    const worktree = path.join(base, 'wt');
    const tracesDir = path.join(base, 'traces');
    const kernelDir = path.join(base, 'pk');
    fs.mkdirSync(worktree, { recursive: true });
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(kernelDir, { recursive: true });
    const dbPath = path.join(base, 'state.db');
    const kernelSock = path.join(kernelDir, 'hk.sock');
    const execdSock = path.join(base, 'execd.sock');

    const db = openKernelDb(dbPath);
    const kernelEnv = cleanCtxTestEnv();
    const kernel = new KernelServer(db, { socketPath: kernelSock, execdSockPath: execdSock, groupCommitMs: 2, env: kernelEnv });
    const kClient = new KernelClient(kernelSock, { env: kernelEnv });
    // Split-daemon posture: execd has ZERO knowledge of kernelSock!
    const daemon = createExecdDaemon({
      socketPath: execdSock,
      env: { PATH: process.env.PATH, LEAF_DATA_DIR: base },
      log: () => {},
    });

    const toolExec2Hop = createActorToolExecutor({
      dbPath,
      tracesDir,
      socketPath: kernelSock,
      actorId: 'worker-2hop',
      actorKind: 'worker',
      parentId: 'proj-closed',
      projectId: 'proj-closed',
      actorWorkDir: worktree,
      sandbox: createSandboxDriver({ mode: 'local', env: { PATH: process.env.PATH } }),
      env: { PATH: process.env.PATH, LEAF_DATA_DIR: base, LEAF_EXECD_SOCK: execdSock },
    });
    const toolExec3Hop = createActorToolExecutor({
      dbPath,
      tracesDir,
      socketPath: kernelSock,
      actorId: 'sub-3hop',
      actorKind: 'worker',
      parentId: 'lead-closed',
      projectId: 'proj-closed',
      actorWorkDir: worktree,
      sandbox: createSandboxDriver({ mode: 'local', env: { PATH: process.env.PATH } }),
      env: { PATH: process.env.PATH, LEAF_DATA_DIR: base, LEAF_EXECD_SOCK: execdSock },
    });
    let host: Awaited<ReturnType<typeof createHostTurnExecutor>> | null = null;

    try {
      assert.ok(Buffer.byteLength(roRootBase, 'utf8') <= MAX_UDS_BASE_BYTES);
      assert.ok(Buffer.byteLength(kernelSock, 'utf8') < MAX_UDS_SOCKET_BYTES);
      assert.ok(Buffer.byteLength(execdSock, 'utf8') < MAX_UDS_SOCKET_BYTES);
      await kernel.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: worktree },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-closed', kind: 'worker', name: 'ClosedLeadParent', parentId: 'root', status: 'closed', workDir: worktree },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-2hop',
          kind: 'worker',
          name: 'ExitedWorker',
          parentId: 'proj-closed',
          projectId: 'proj-closed',
          status: 'exited',
          workDir: worktree,
        },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'lead-closed',
          kind: 'worker',
          name: 'ClosedLead',
          parentId: 'proj-closed',
          projectId: 'proj-closed',
          status: 'closed',
          workDir: worktree,
        },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'sub-3hop',
          kind: 'worker',
          name: 'ClosedSub',
          parentId: 'lead-closed',
          projectId: 'proj-closed',
          status: 'closed',
          workDir: worktree,
        },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-host-turn',
          kind: 'worker',
          name: 'HostTurnWorker',
          parentId: 'root',
          status: 'idle',
          workDir: worktree,
        },
      });
      await daemon.start();

      const makeBatch = (id: string): ExecdToolBatchState => ({
        assistantId: id,
        started: new Map(),
        results: new Map(),
        interruptController: new AbortController(),
      });

      // 1. 2-hop split-daemon (`root -> proj-closed (closed) -> worker-2hop (exited)`):
      // Both bg_task.overdue and bg_task.exit MUST reach "root" via RunnerCtxProxy `bg.notify`!
      const out2Hop = await toolExec2Hop.executeCall(makeBatch('b2h'), {
        callId: 'split-2hop',
        tool: 'bash',
        args: { command: 'sleep 0.4 && echo SPLIT_2HOP_OK', timeoutMs: 80, notifyAfterMs: 80 },
      });
      assert.equal(out2Hop.record.meta.backgrounded, true);
      const task2Hop = out2Hop.record.meta.taskId!;

      // 2. 3-hop split-daemon (`root -> proj-closed (closed) -> lead-closed (closed) -> sub-3hop (closed)`):
      // Both bg_task.overdue and bg_task.exit MUST reach "root" via RunnerCtxProxy `bg.notify`!
      const out3Hop = await toolExec3Hop.executeCall(makeBatch('b3h'), {
        callId: 'split-3hop',
        tool: 'bash',
        args: { command: 'sleep 0.4 && echo SPLIT_3HOP_OK', timeoutMs: 80, notifyAfterMs: 80 },
      });
      assert.equal(out3Hop.record.meta.backgrounded, true);
      const task3Hop = out3Hop.record.meta.taskId!;

      const waitDeadline = Date.now() + 7_000;
      let rootMessages: Array<{ kind: string; payload: string }> = [];
      while (Date.now() < waitDeadline) {
        rootMessages = db.raw
          .prepare('SELECT kind, payload FROM inbox WHERE target_actor_id = ?')
          .all('root') as Array<{ kind: string; payload: string }>;
        const parsed = rootMessages.map((r) => ({ kind: r.kind, payload: JSON.parse(r.payload) as { taskId?: string } }));
        const has2HopOverdue = parsed.some((m) => m.kind === 'bg_task.overdue' && m.payload.taskId === task2Hop);
        const has2HopExit = parsed.some((m) => m.kind === 'bg_task.exit' && m.payload.taskId === task2Hop);
        const has3HopOverdue = parsed.some((m) => m.kind === 'bg_task.overdue' && m.payload.taskId === task3Hop);
        const has3HopExit = parsed.some((m) => m.kind === 'bg_task.exit' && m.payload.taskId === task3Hop);
        if (has2HopOverdue && has2HopExit && has3HopOverdue && has3HopExit) break;
        await new Promise((r) => setTimeout(r, 40));
      }
      const parsedRoot = rootMessages.map((r) => ({ kind: r.kind, payload: JSON.parse(r.payload) as { taskId?: string } }));
      assert.equal(parsedRoot.some((m) => m.kind === 'bg_task.overdue' && m.payload.taskId === task2Hop), true);
      assert.equal(parsedRoot.some((m) => m.kind === 'bg_task.exit' && m.payload.taskId === task2Hop), true);
      assert.equal(parsedRoot.some((m) => m.kind === 'bg_task.overdue' && m.payload.taskId === task3Hop), true);
      assert.equal(parsedRoot.some((m) => m.kind === 'bg_task.exit' && m.payload.taskId === task3Hop), true);

      // Verify zero buried notifications on closed/exited intermediate actors
      const buried = db.raw
        .prepare("SELECT target_actor_id FROM inbox WHERE target_actor_id IN ('proj-closed', 'worker-2hop', 'lead-closed', 'sub-3hop')")
        .all();
      assert.deepEqual(buried, []);

      // 3. B3.3 & Stage 3 Invariant 2: HostTurnExecutor retains proxy while bg task runs after executeTurn,
      // and HostTurnExecutor.close() force-closes ALL retained RunnerCtxProxy pollers & sockets (retainedProxyCount === 0)!
      let capturedProxySock = '';
      host = await createHostTurnExecutor({
        dbPath,
        tracesDir,
        socketPath: kernelSock,
        workerId: 'runner-r2-test',
        mode: 'local',
        env: { PATH: process.env.PATH, LEAF_DATA_DIR: base, LEAF_EXECD_SOCK: execdSock },
        runTurn: (async (turnOpts) => {
          const te = (turnOpts.toolExecutor ?? turnOpts.createToolExecutor?.()) as unknown as ReturnType<typeof createActorToolExecutor>;
          assert.ok(te, 'HostTurnExecutor must provide toolExecutor or createToolExecutor');
          const outcome = await te.executeCall(makeBatch('ht1'), {
            callId: 'host-bg-1',
            tool: 'bash',
            args: {
              command: `printf '%s' "$LEAF_CTX_PROXY_SOCK" > ${JSON.stringify(path.join(worktree, 'host-proxy.path'))} && sleep 30`,
              timeoutMs: 120,
            },
          });
          assert.equal(outcome.record.meta.backgrounded, true);
          return {
            actorId: turnOpts.actorId,
            sessionId: turnOpts.sessionId,
            status: 'completed',
            stepsCompleted: 1,
          };
        }) as Parameters<typeof createHostTurnExecutor>[0]['runTurn'],
      });
      await host.connect();
      await host.executeTurn({ actorId: 'worker-host-turn', sessionId: 'sess-bg-1' });

      // Right after executeTurn finishes, the background task is still running so 1 proxy remains retained!
      assert.equal(host.retainedProxyCount, 1);
      const pathDeadline = Date.now() + 2_000;
      while (Date.now() < pathDeadline && !fs.existsSync(path.join(worktree, 'host-proxy.path'))) {
        await new Promise((r) => setTimeout(r, 25));
      }
      capturedProxySock = fs.readFileSync(path.join(worktree, 'host-proxy.path'), 'utf8').trim();
      assert.ok(capturedProxySock.length > 0 && fs.existsSync(capturedProxySock));

      // Daemon shutdown: HostTurnExecutor.close() MUST force-close all retained proxies & pollers immediately!
      await host.close();
      assert.equal(host.retainedProxyCount, 0, 'HostTurnExecutor.close() must leave 0 active RunnerCtxProxy pollers');
      assert.equal(fs.existsSync(capturedProxySock), false, 'HostTurnExecutor.close() must unlink retained proxy socket');
      host = null;
    } finally {
      await host?.close().catch(() => {});
      await (toolExec2Hop.forceClose ? toolExec2Hop.forceClose() : toolExec2Hop.close?.());
      await (toolExec3Hop.forceClose ? toolExec3Hop.forceClose() : toolExec3Hop.close?.());
      await daemon.close();
      await kClient.close();
      await kernel.close();
      db.close();
      await fsp.rm(base, { recursive: true, force: true });
    }
  });
});

describe('First-principles ctx CLI (polymorphic show/cancel, fixed-arity --worktree/--worktree-glob, unified timers)', () => {
  const tempDirs: string[] = [];

  function makeDir(prefix = 'leaf-i3618-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  const makeTempGitRepo = (prefix = 'leaf-i3618-repo-'): string =>
    makeTempGitRepoHelper(prefix, { dir: makeDir(prefix), files: { 'README.md': '# test\n' } });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function startMockBgProxy(
    sockPath: string,
    tasks: Map<
      string,
      {
        taskId: string;
        actorId: string;
        status: string;
        command: string;
        cwd: string;
        pid: number | null;
        elapsedMs: number;
        startedAt: number;
        finishedAt: number | null;
        notifyAt: number;
        notifyAfterMs: number;
        renewalCount: number;
        exitCode: number | null;
        signal: string | null;
        stdoutTail: string;
        stderrTail: string;
        stdoutBytes: number;
        stderrBytes: number;
        outputTruncated: boolean;
      }
    >,
    deniedTaskIds = new Set<string>(),
  ): Promise<{ server: net.Server; calls: Array<{ op: string; taskId?: string; reason?: string }> }> {
    const calls: Array<{ op: string; taskId?: string; reason?: string }> = [];
    const server = net.createServer((sock) => {
      let buf = '';
      sock.setEncoding('utf8');
      sock.on('data', (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            const req = JSON.parse(line) as { id: string; op: string; taskId?: string; reason?: string };
            calls.push({ op: req.op, taskId: req.taskId, reason: req.reason });
            if (req.taskId && deniedTaskIds.has(req.taskId)) {
              sock.write(
                `${JSON.stringify({
                  id: req.id,
                  ok: false,
                  error: { code: 'FORBIDDEN', message: `Permission denied for bg task ${req.taskId}` },
                })}\n`,
              );
            } else if (req.op === 'bg.status' && req.taskId && tasks.has(req.taskId)) {
              sock.write(`${JSON.stringify({ id: req.id, ok: true, data: tasks.get(req.taskId) })}\n`);
            } else if (req.op === 'bg.kill' && req.taskId && tasks.has(req.taskId)) {
              const t = tasks.get(req.taskId)!;
              t.status = 'killed';
              t.signal = 'SIGTERM';
              t.finishedAt = Date.now();
              sock.write(`${JSON.stringify({ id: req.id, ok: true, data: t })}\n`);
            } else {
              sock.write(
                `${JSON.stringify({
                  id: req.id,
                  ok: false,
                  error: { code: 'NOT_FOUND', message: `Background task not found: ${req.taskId ?? ''}` },
                })}\n`,
              );
            }
          }
          nl = buf.indexOf('\n');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    return { server, calls };
  }

  async function createFullHarness() {
    const dir = makeDir();
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const now = Date.now();
    const insActor = db.raw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insActor.run('root', 'root', 'Root', null, null, 'idle', 'agy/neon', dir, -1, 0, now);
    insActor.run('proj-1', 'worker', 'Platform', 'root', 'proj-1', 'idle', 'agy/neon', dir, -1, 0, now);
    insActor.run('proj-2', 'worker', 'Growth', 'root', 'proj-2', 'idle', 'agy/neon', dir, -1, 0, now);
    insActor.run('worker-a', 'worker', 'Worker A', 'proj-1', 'proj-1', 'running', 'delegate:agy', dir, -1, 0, now);
    insActor.run('worker-a-sub', 'worker', 'Worker A Child', 'worker-a', 'proj-1', 'idle', 'delegate:agy', dir, -1, 0, now);
    insActor.run('worker-b', 'worker', 'Worker B', 'proj-1', 'proj-1', 'idle', 'delegate:agy', dir, -1, 0, now);
    insActor.run('worker-p2', 'worker', 'Worker P2', 'proj-2', 'proj-2', 'idle', 'delegate:agy', dir, -1, 0, now);

    const server = new KernelServer(db, {
      socketPath,
      tracesDir,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
      env: cleanCtxTestEnv(),
    });
    await server.start();

    const envFor = (actorId: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
      cleanCtxTestEnv({
        LEAF_STATE_DB: dbPath,
        LEAF_TRACES_DIR: tracesDir,
        LEAF_KERNEL_SOCK: socketPath,
        LEAF_ACTOR_ID: actorId,
        ...extra,
      });

    return { dir, db, server, now, envFor };
  }

  it('routes polymorphic ctx show across wait-*, bg-*/task-*, ap-*/apr_*, inbox:<seq>, cmd-*, issues, actors, and notes with RBAC', async () => {
    const { dir, db, server, now, envFor } = await createFullHarness();
    const bgProxySock = path.join(dir, 'bg-proxy.sock');
    const bgTasks = new Map([
      [
        'bg_abc123',
        {
          taskId: 'bg_abc123',
          actorId: 'worker-a',
          status: 'running',
          command: 'npm test',
          cwd: dir,
          pid: 4242,
          elapsedMs: 12_000,
          startedAt: now - 12_000,
          finishedAt: null,
          notifyAt: now + 60_000,
          notifyAfterMs: 72_000,
          renewalCount: 1,
          exitCode: null,
          signal: null,
          stdoutTail: 'running tests\n',
          stderrTail: '',
          stdoutBytes: 14,
          stderrBytes: 0,
          outputTruncated: false,
        },
      ],
      [
        'task-execd99',
        {
          taskId: 'task-execd99',
          actorId: 'worker-a',
          status: 'exited',
          command: 'echo hi',
          cwd: dir,
          pid: 9999,
          elapsedMs: 250,
          startedAt: now - 500,
          finishedAt: now - 250,
          notifyAt: now + 10_000,
          notifyAfterMs: 10_500,
          renewalCount: 0,
          exitCode: 0,
          signal: null,
          stdoutTail: 'hi\n',
          stderrTail: '',
          stdoutBytes: 3,
          stderrBytes: 0,
          outputTruncated: false,
        },
      ],
    ]);
    const bgProxy = await startMockBgProxy(bgProxySock, bgTasks, new Set(['bg-forbidden']));

    try {
      // Seed issue + note + waits + inbox
      db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, meta)
           VALUES ('I77', 77, 'Polymorphic show issue', 'Issue body', 'doing', 1, 'root', ?, ?, '{}')`,
        )
        .run(now, now);
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, token_count, created_at, meta)
           VALUES ('note77', 'root', 'assistant', 'note', 'Note summary', NULL, 5, ?, ?)`,
        )
        .run(now, JSON.stringify({ content: 'note77 body text' }));

      const insWait = db.raw.prepare(
        `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at, fired_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insWait.run('wait-a1', 'worker-a', 'until', null, now + 600_000, 'resume build', 'waiting', now - 10_000, null);
      insWait.run('wait-b1', 'worker-b', 'issue', 'I77', null, 'SECRET_WORKER_B_HINT', 'waiting', now - 5_000, null);

      const insInbox = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const seqA = Number(
        insInbox.run(
          'worker-a',
          'proj-1',
          'message',
          'I77',
          JSON.stringify({ body: 'Scheduled check for worker-a' }),
          now + 300_000,
          'k-show-a',
          null,
          now,
        ).lastInsertRowid,
      );
      const seqB = Number(
        insInbox.run(
          'worker-b',
          'proj-1',
          'message',
          null,
          JSON.stringify({ body: 'SECRET_INBOX_B' }),
          now,
          null,
          null,
          now,
        ).lastInsertRowid,
      );

      // 1. Existing issue / actor / note still work
      const showIssue = await runCtxMain(['show', 'I77'], { env: envFor('root'), cwd: dir });
      assert.equal(showIssue.exitCode, 0, showIssue.stderr);
      assert.match(showIssue.stdout, /Polymorphic show issue/);

      const showActor = await runCtxMain(['show', 'worker-a'], { env: envFor('root'), cwd: dir });
      assert.equal(showActor.exitCode, 0, showActor.stderr);
      assert.match(showActor.stdout, /worker-a \[worker\] \((?:running|idle)\)/);

      const showNote = await runCtxMain(['show', 'note77'], { env: envFor('root'), cwd: dir });
      assert.equal(showNote.exitCode, 0, showNote.stderr);
      assert.match(showNote.stdout, /note77 body text/);

      // 2. wait-* (text + json + RBAC)
      const showWaitTxt = await runCtxMain(['show', 'wait-a1'], { env: envFor('worker-a'), cwd: dir });
      assert.equal(showWaitTxt.exitCode, 0, showWaitTxt.stderr);
      assert.match(showWaitTxt.stdout, /wait-a1 \[waiting\] actor=worker-a target=until:/);
      assert.match(showWaitTxt.stdout, /next: resume build/);

      const showWaitJson = await runCtxMain(['show', 'wait-a1', '--json'], { env: envFor('proj-1'), cwd: dir });
      assert.equal(showWaitJson.exitCode, 0, showWaitJson.stderr);
      const waitObj = JSON.parse(showWaitJson.stdout) as { id: string; status: string; next_hint: string };
      assert.equal(waitObj.id, 'wait-a1');
      assert.equal(waitObj.status, 'waiting');
      assert.equal(waitObj.next_hint, 'resume build');

      const showWaitPeer = await runCtxMain(['show', 'wait-b1', '--json'], { env: envFor('worker-a'), cwd: dir });
      assert.equal(showWaitPeer.exitCode, 0, showWaitPeer.stderr);
      assert.equal((JSON.parse(showWaitPeer.stdout) as { id: string }).id, 'wait-b1');

      const showWaitDenied = await runCtxMain(['show', 'wait-b1'], { env: envFor('ghost-worker'), cwd: dir });
      assert.equal(showWaitDenied.exitCode, 1);
      assert.match(showWaitDenied.stderr, /Permission denied/);
      assert.doesNotMatch(showWaitDenied.stdout + showWaitDenied.stderr, /SECRET_WORKER_B_HINT/);

      // 3. bg_* and task-* -> routes to bg status & respects RBAC
      const bgEnv = envFor('worker-a', { LEAF_BG_PROXY_SOCK: bgProxySock });
      const showBgTxt = await runCtxMain(['show', 'bg_abc123'], { env: bgEnv, cwd: dir });
      assert.equal(showBgTxt.exitCode, 0, showBgTxt.stderr);
      assert.match(showBgTxt.stdout, /bg_abc123 \[running\] actor=worker-a pid=4242/);
      assert.match(showBgTxt.stdout, /command: npm test/);

      const showTaskBgJson = await runCtxMain(['show', 'task-execd99', '--json'], { env: bgEnv, cwd: dir });
      assert.equal(showTaskBgJson.exitCode, 0, showTaskBgJson.stderr);
      assert.equal((JSON.parse(showTaskBgJson.stdout) as { taskId: string }).taskId, 'task-execd99');

      const showBgDenied = await runCtxMain(['show', 'bg-forbidden'], { env: bgEnv, cwd: dir });
      assert.equal(showBgDenied.exitCode, 1);
      assert.match(showBgDenied.stderr, /Permission denied/);

      // 4. inbox:<seq> and inbox:<actor>:<seq> -> displays metadata + payload & enforces RBAC
      const showInboxTxt = await runCtxMain(['show', `inbox:${seqA}`], { env: envFor('worker-a'), cwd: dir });
      assert.equal(showInboxTxt.exitCode, 0, showInboxTxt.stderr);
      assert.match(showInboxTxt.stdout, /proj-1 -> worker-a/);
      assert.match(showInboxTxt.stdout, /kind=message/);
      assert.match(showInboxTxt.stdout, /status=scheduled/);
      assert.match(showInboxTxt.stdout, /ref=I77/);
      assert.match(showInboxTxt.stdout, /key=k-show-a/);
      assert.match(showInboxTxt.stdout, /deliver=/);
      assert.match(showInboxTxt.stdout, /Scheduled check for worker-a/);

      const showInbox3Part = await runCtxMain(['show', `inbox:worker-a:${seqA}`, '--json'], {
        env: envFor('proj-1'),
        cwd: dir,
      });
      assert.equal(showInbox3Part.exitCode, 0, showInbox3Part.stderr);
      const inboxObj = JSON.parse(showInbox3Part.stdout) as { seq: number; key: string; refId: string; body: string };
      assert.equal(inboxObj.seq, seqA);
      assert.equal(inboxObj.key, 'k-show-a');
      assert.equal(inboxObj.refId, 'I77');
      assert.equal(inboxObj.body, 'Scheduled check for worker-a');

      const showInboxPeer = await runCtxMain(['show', `inbox:${seqB}`, '--json'], { env: envFor('worker-a'), cwd: dir });
      assert.equal(showInboxPeer.exitCode, 0, showInboxPeer.stderr);
      assert.equal((JSON.parse(showInboxPeer.stdout) as { seq: number }).seq, seqB);

      const showInboxDenied = await runCtxMain(['show', `inbox:${seqB}`], { env: envFor('ghost-worker'), cwd: dir });
      assert.equal(showInboxDenied.exitCode, 1);
      assert.match(showInboxDenied.stderr, /Permission denied/);
      assert.doesNotMatch(showInboxDenied.stdout + showInboxDenied.stderr, /SECRET_INBOX_B/);

      // 7. [B2] Actors named ap-payments, bg-indexer, wait-monitor are NEVER hijacked by prefix routing
      const insPrefixActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, 'root', NULL, 'idle', 'agy/neon', ?, -1, 0, ?)`,
      );
      insPrefixActor.run('ap-payments', 'worker', 'Payments', dir, now);
      insPrefixActor.run('bg-indexer', 'worker', 'Indexer', dir, now);
      insPrefixActor.run('wait-monitor', 'worker', 'Monitor', dir, now);

      // Even from worker-a pointing LEAF_CTX_PROXY_SOCK at a proxy that rejects bg.status,
      // ctx show ap-payments / bg-indexer / wait-monitor reads state.db and shows the actor cleanly.
      const strictWorkerProxyEnv = envFor('worker-a', { LEAF_CTX_PROXY_SOCK: bgProxySock });
      for (const actorId of ['ap-payments', 'bg-indexer', 'wait-monitor']) {
        const res = await runCtxMain(['show', actorId], { env: strictWorkerProxyEnv, cwd: dir });
        assert.equal(res.exitCode, 0, `ctx show ${actorId} failed: ${res.stderr}`);
        assert.match(res.stdout, new RegExp(`^${actorId} \\[worker\\]`));
      }

      // 8. ctx show inbox:<seq> --lines / -n forwards to cmdCat for line slicing
      const multiLineSeq = Number(
        insInbox.run(
          'worker-a',
          'proj-1',
          'message',
          null,
          JSON.stringify({ body: 'line-one\nline-two\nline-three\nline-four' }),
          now,
          null,
          null,
          now,
        ).lastInsertRowid,
      );
      const sliced = await runCtxMain(['show', `inbox:${multiLineSeq}`, '--lines', '2-3'], {
        env: envFor('worker-a'),
        cwd: dir,
      });
      assert.equal(sliced.exitCode, 0, sliced.stderr);
      assert.equal(sliced.stdout.trim(), 'line-two\nline-three');

      const numbered = await runCtxMain(['show', `inbox:${multiLineSeq}`, '-n', '--lines', '2-2'], {
        env: envFor('worker-a'),
        cwd: dir,
      });
      assert.equal(numbered.exitCode, 0, numbered.stderr);
      assert.equal(numbered.stdout.trim(), '2: line-two');
    } finally {
      await new Promise<void>((resolve) => bgProxy.server.close(() => resolve()));
      await server.close();
      db.close();
    }
  });

  it('routes polymorphic ctx cancel across wait-*, inbox timers, and bg-*/task-* with RBAC', async () => {
    const { dir, db, server, now, envFor } = await createFullHarness();
    const bgProxySock = path.join(dir, 'bg-cancel.sock');
    const bgTasks = new Map([
      [
        'bg_killme',
        {
          taskId: 'bg_killme',
          actorId: 'root',
          status: 'running',
          command: 'sleep 300',
          cwd: dir,
          pid: 7777,
          elapsedMs: 5_000,
          startedAt: now - 5_000,
          finishedAt: null,
          notifyAt: now + 60_000,
          notifyAfterMs: 65_000,
          renewalCount: 0,
          exitCode: null,
          signal: null,
          stdoutTail: '',
          stderrTail: '',
          stdoutBytes: 0,
          stderrBytes: 0,
          outputTruncated: false,
        },
      ],
    ]);
    const bgProxy = await startMockBgProxy(bgProxySock, bgTasks);

    try {
      // 1. Register two waits (one for worker-a, one for worker-b)
      const wA = await runCtxMain(['wait', 'until:1h', '--register-only', '--next', 'check A', '--json'], {
        env: envFor('worker-a'),
        cwd: dir,
      });
      assert.equal(wA.exitCode, 0, wA.stderr);
      const waitAId = (JSON.parse(wA.stdout) as { id: string }).id;

      const wB = await runCtxMain(['wait', 'until:1h', '--register-only', '--next', 'check B', '--json'], {
        env: envFor('worker-b'),
        cwd: dir,
      });
      assert.equal(wB.exitCode, 0, wB.stderr);
      const waitBId = (JSON.parse(wB.stdout) as { id: string }).id;

      // Worker-a CANNOT cancel sibling worker-b's wait
      const cancelDeniedWait = await runCtxMain(['cancel', waitBId], { env: envFor('worker-a'), cwd: dir });
      assert.equal(cancelDeniedWait.exitCode, 1);
      assert.match(cancelDeniedWait.stderr, /Permission denied/);

      // Worker-a CAN cancel its own wait, AND proj-1 CAN cancel worker-b's wait (direct kernel subtree)
      const cancelOwnWait = await runCtxMain(['cancel', waitAId, '--json'], { env: envFor('worker-a'), cwd: dir });
      assert.equal(cancelOwnWait.exitCode, 0, cancelOwnWait.stderr);
      const wACancelJson = JSON.parse(cancelOwnWait.stdout) as {
        cancelled: string[];
        results: Array<{ kind: string; cancelled: boolean }>;
      };
      assert.deepEqual(wACancelJson.cancelled, [waitAId]);
      assert.equal(wACancelJson.results[0]?.kind, 'wait');
      assert.equal(wACancelJson.results[0]?.cancelled, true);

      const waitARow = db.raw.prepare('SELECT status FROM actor_waits WHERE id = ?').get(waitAId) as { status: string };
      assert.equal(waitARow.status, 'cancelled');

      // [B3] Re-cancelling an already-cancelled wait sets cancelled=false and omits it from top-level `cancelled`
      const repeatWaitCancel = await runCtxMain(['cancel', waitAId, '--json'], { env: envFor('worker-a'), cwd: dir });
      assert.equal(repeatWaitCancel.exitCode, 0, repeatWaitCancel.stderr);
      const repeatWaitJson = JSON.parse(repeatWaitCancel.stdout) as {
        cancelled: string[];
        results: Array<{ id: string; cancelled: boolean }>;
      };
      assert.deepEqual(repeatWaitJson.cancelled, []);
      assert.equal(repeatWaitJson.results[0]?.cancelled, false);

      // Register a third wait for worker-b: legacy proj-1 has worker least privilege (cannot cancel
      // worker-b's wait), while root CAN cancel worker-b's wait directly; waitBId stays waiting for multi-target cancel below.
      const wBSubtree = await runCtxMain(['wait', 'until:2h', '--register-only', '--next', 'subtree B', '--json'], {
        env: envFor('worker-b'),
        cwd: dir,
      });
      assert.equal(wBSubtree.exitCode, 0, wBSubtree.stderr);
      const waitBSubtreeId = (JSON.parse(wBSubtree.stdout) as { id: string }).id;
      const projCancelChildWaitDenied = await runCtxMain(['cancel', waitBSubtreeId, '--json'], {
        env: envFor('proj-1'),
        cwd: dir,
      });
      assert.equal(projCancelChildWaitDenied.exitCode, 1);
      assert.equal(projCancelChildWaitDenied.stderr, '');
      assert.match(JSON.parse(projCancelChildWaitDenied.stdout).failed[0].error, /PERMISSION_DENIED/i);

      const rootCancelChildWait = await runCtxMain(['cancel', waitBSubtreeId, '--json'], {
        env: envFor('root'),
        cwd: dir,
      });
      assert.equal(rootCancelChildWait.exitCode, 0, rootCancelChildWait.stderr);
      assert.deepEqual((JSON.parse(rootCancelChildWait.stdout) as { cancelled: string[] }).cancelled, [waitBSubtreeId]);
      assert.equal(
        (db.raw.prepare('SELECT status FROM actor_waits WHERE id = ?').get(waitBSubtreeId) as { status: string }).status,
        'cancelled',
      );

      // 2. Schedule inbox timers (by seq, inbox:<seq>, and dedup_key)
      const t1 = await runCtxMain(
        ['post', '--to', 'worker-a', '--body', 'Timer one', '--when', '1h', '--key', 'k-cancel-1', '--json'],
        { env: envFor('root'), cwd: dir },
      );
      assert.equal(t1.exitCode, 0, t1.stderr);
      const seq1 = (JSON.parse(t1.stdout) as { posted: { inboxSeq: number } }).posted.inboxSeq;

      const t2 = await runCtxMain(
        ['post', '--to', 'worker-a', '--body', 'Timer two', '--when', '1h', '--key', 'k-cancel-2', '--json'],
        { env: envFor('root'), cwd: dir },
      );
      assert.equal(t2.exitCode, 0, t2.stderr);

      // Worker-a cannot cancel root's timer
      const cancelDeniedTimer = await runCtxMain(['cancel', `inbox:${seq1}`], { env: envFor('worker-a'), cwd: dir });
      assert.equal(cancelDeniedTimer.exitCode, 1);
      assert.match(cancelDeniedTimer.stderr, /only the sender/i);

      // 4. Heterogeneous multi-target CSV cancel as root: wait + inbox:<seq> + dedup_key + bg_killme
      const multiCancel = await runCtxMain(
        [
          'cancel',
          `${waitBId},inbox:${seq1},k-cancel-2,bg_killme`,
          '--reason',
          'wave cleanup',
          '--json',
        ],
        { env: envFor('root', { LEAF_BG_PROXY_SOCK: bgProxySock }), cwd: dir },
      );
      assert.equal(multiCancel.exitCode, 0, multiCancel.stderr);
      const multiJson = JSON.parse(multiCancel.stdout) as {
        cancelled: string[];
        results: Array<{ kind: string; id: string; cancelled: boolean }>;
      };
      assert.deepEqual(
        multiJson.results.map((r) => r.kind),
        ['wait', 'inbox', 'inbox', 'bg'],
      );
      assert.ok(multiJson.results.every((r) => r.cancelled));

      // Verify DB state and bg kill RPC call
      assert.equal(
        (db.raw.prepare('SELECT status FROM actor_waits WHERE id = ?').get(waitBId) as { status: string }).status,
        'cancelled',
      );
      assert.notEqual(
        (db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(seq1) as { drained_at: number | null })
          .drained_at,
        null,
      );
      assert.ok(bgProxy.calls.some((c) => c.op === 'bg.kill' && c.taskId === 'bg_killme' && c.reason === 'wave cleanup'));

      // 6. [B3] Multi-target partial failure continues remaining targets, reports `failed`, and exits 1
      const wP1 = await runCtxMain(['wait', 'until:1h', '--register-only', '--json'], {
        env: envFor('worker-a'),
        cwd: dir,
      });
      const wP2 = await runCtxMain(['wait', 'until:2h', '--register-only', '--json'], {
        env: envFor('worker-a'),
        cwd: dir,
      });
      const waitP1Id = (JSON.parse(wP1.stdout) as { id: string }).id;
      const waitP2Id = (JSON.parse(wP2.stdout) as { id: string }).id;

      const partialJsonRes = await runCtxMain(
        ['cancel', `${waitP1Id},wait-nonexistent-999,${waitP2Id}`, '--json'],
        { env: envFor('worker-a'), cwd: dir },
      );
      assert.equal(partialJsonRes.exitCode, 1);
      assert.equal(partialJsonRes.stderr, '');
      const partialJson = JSON.parse(partialJsonRes.stdout) as {
        cancelled: string[];
        results: Array<{ id: string; cancelled: boolean }>;
        failed: Array<{ target: string; error: string }>;
      };
      assert.deepEqual(partialJson.cancelled, [waitP1Id, waitP2Id]);
      assert.equal(partialJson.failed.length, 1);
      assert.equal(partialJson.failed[0]?.target, 'wait-nonexistent-999');
      assert.match(partialJson.failed[0]?.error ?? '', /Wait not found/);
      assert.equal(
        (db.raw.prepare('SELECT status FROM actor_waits WHERE id = ?').get(waitP1Id) as { status: string }).status,
        'cancelled',
      );
      assert.equal(
        (db.raw.prepare('SELECT status FROM actor_waits WHERE id = ?').get(waitP2Id) as { status: string }).status,
        'cancelled',
      );

      // Text-mode partial failure also continues and exits 1 with stdout + stderr
      const wP3 = await runCtxMain(['wait', 'until:3h', '--register-only', '--json'], {
        env: envFor('worker-a'),
        cwd: dir,
      });
      const waitP3Id = (JSON.parse(wP3.stdout) as { id: string }).id;
      const partialTxtRes = await runCtxMain(['cancel', `wait-missing-txt,${waitP3Id}`], {
        env: envFor('worker-a'),
        cwd: dir,
      });
      assert.equal(partialTxtRes.exitCode, 1);
      assert.match(partialTxtRes.stdout, new RegExp(`${waitP3Id} cancelled \\(wait\\)`));
      assert.match(partialTxtRes.stderr, /failed wait-missing-txt: Wait not found/);

      // 7. Cross-project dedup_key probe returns generic `Timer not found` without leaking sender_id.
      // Under RBAC, non-root legacy proj-2 cannot post to worker-p2 (only self/parent/project);
      // verify that denial first, then schedule proj-2's own self-timer so sender_id remains 'proj-2'.
      const p2PostToWorkerDenied = await runCtxMain(
        ['post', '--to', 'worker-p2', '--body', 'Denied cross-actor timer', '--when', '1h', '--key', 'denied-p2-dedup', '--json'],
        { env: envFor('proj-2'), cwd: dir },
      );
      assert.equal(p2PostToWorkerDenied.exitCode, 1);
      assert.match(p2PostToWorkerDenied.stderr, /PERMISSION_DENIED/i);

      const p2Timer = await runCtxMain(
        ['post', '--to', 'proj-2', '--body', 'Secret P2 timer', '--when', '1h', '--key', 'secret-p2-dedup', '--json'],
        { env: envFor('proj-2'), cwd: dir },
      );
      assert.equal(p2Timer.exitCode, 0, p2Timer.stderr);

      // registered proj-1 can view workspace timers but CANNOT cancel proj-2's timer;
      // unregistered actors still get generic `Timer not found` without leaking sender_id.
      for (const probeArgs of [
        ['cancel', 'secret-p2-dedup'],
      ]) {
        const proj1Deny = await runCtxMain(probeArgs, { env: envFor('proj-1'), cwd: dir });
        assert.equal(proj1Deny.exitCode, 1);
        assert.match(proj1Deny.stderr, /only the sender/i);

        const ghostProbe = await runCtxMain(probeArgs, { env: envFor('ghost-worker'), cwd: dir });
        assert.equal(ghostProbe.exitCode, 1);
        assert.match(ghostProbe.stderr, /Timer not found/i);
        assert.doesNotMatch(ghostProbe.stdout + ghostProbe.stderr, /proj-2|only the sender/i);
      }

      // 8. wait-* dedup_key fallback when absent from actor_waits
      const wtKeyTimer = await runCtxMain(
        ['post', '--to', 'worker-a', '--body', 'Wait-prefixed timer', '--when', '1h', '--key', 'wait-timer-key', '--json'],
        { env: envFor('worker-a'), cwd: dir },
      );
      assert.equal(wtKeyTimer.exitCode, 0, wtKeyTimer.stderr);
      const fallbackCancel = await runCtxMain(['cancel', 'wait-timer-key', '--json'], {
        env: envFor('worker-a'),
        cwd: dir,
      });
      assert.equal(fallbackCancel.exitCode, 0, fallbackCancel.stderr);
      const fbJson = JSON.parse(fallbackCancel.stdout) as {
        cancelled: string[];
        results: Array<{ target: string; kind: string; cancelled: boolean }>;
      };
      assert.equal(fbJson.cancelled.length, 1);
      assert.deepEqual(
        fbJson.results.map((r) => [r.target, r.kind, r.cancelled]),
        [['wait-timer-key', 'inbox', true]],
      );
    } finally {
      await new Promise<void>((resolve) => bgProxy.server.close(() => resolve()));
      await server.close();
      db.close();
    }
  });

  it('enforces fixed-arity --worktree and --worktree-glob across delegate, spawn, and fork without swallowing <goal>', async () => {
    // Unit checks on parseWorktreeCommandArgs
    const pLead = parseWorktreeCommandArgs(['--worktree', 'agy', 'Build feature X'], {
      booleanFlags: ['isolate', 'read-only'],
    });
    assert.equal(pLead.flags.get('worktree'), true);
    assert.deepEqual(pLead.positionals, ['agy', 'Build feature X']);

    const pGlob = parseWorktreeCommandArgs(['agy', '--worktree-glob', 'packages/cli/**', 'Build feature X'], {
      booleanFlags: ['isolate', 'read-only'],
    });
    assert.equal(pGlob.flags.get('worktree-glob'), 'packages/cli/**');
    assert.deepEqual(pGlob.positionals, ['agy', 'Build feature X']);

    assert.throws(
      () => parseWorktreeCommandArgs(['agy', '--worktree=packages/cli/**', 'Build feature X'], {
        booleanFlags: ['isolate', 'read-only'],
      }),
      /Flag --worktree takes no glob value; use --worktree --worktree-glob <GLOB>/,
    );

    assert.throws(
      () => parseWorktreeCommandArgs(['agy', '--worktree-glob']),
      /Missing value for --worktree-glob/,
    );

    // End-to-end tests against live Kernel + real git repo
    const repoDir = makeTempGitRepo();
    const dataDir = makeDir('leaf-i3618-wt-data-');
    const wtRoot = makeDir('leaf-i3618-wt-root-');
    const dbPath = path.join(dataDir, 'state.db');
    const tracesDir = path.join(dataDir, 'traces');
    const socketPath = path.join(dataDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    db.raw
      .prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at) VALUES ('agent1', 'root', 'agent1', 'idle', ?, ?)`)
      .run(repoDir, Date.now());
    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
      env: cleanCtxTestEnv(),
    });
    await kernel.start();

    const env = cleanCtxTestEnv({
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_ACTOR_ID: 'agent1',
      LEAF_WORKTREE_BASE_DIR: wtRoot,
    });
    const realWtRoot = fs.realpathSync(wtRoot);

    const readGoal = (actorId: string) => {
      const row = db.raw
        .prepare('SELECT payload FROM inbox WHERE target_actor_id = ? ORDER BY seq DESC LIMIT 1')
        .get(actorId) as { payload: string };
      return JSON.parse(row.payload) as { cli?: string; goal: string; worktree?: { writeScope: string[] } };
    };

    try {
      db.raw
        .prepare(
          `INSERT OR IGNORE INTO issues (id, num, title, status, priority, created_at, updated_at)
           VALUES ('I3618', 3618, 'First principles CLI test', 'doing', 2, ?, ?)`,
        )
        .run(Date.now(), Date.now());

      // 1. delegate: --worktree BEFORE <cli> and BEFORE <goal>
      const d1 = await runCtxMain(['delegate', '--worktree', 'agy', 'Build feature X', '--issue', 'I3618', '--json'], { env, cwd: repoDir });
      assert.equal(d1.exitCode, 0, d1.stderr);
      const j1 = JSON.parse(d1.stdout) as { id: string; cli: string; worktree: { worktreePath: string; writeScope: string[] } };
      assert.equal(j1.cli, 'agy');
      assert.ok(
        fs.realpathSync(j1.worktree.worktreePath).startsWith(`${realWtRoot}${path.sep}`),
        `expected worktree under ${realWtRoot}, got ${j1.worktree.worktreePath}`,
      );
      assert.deepEqual(j1.worktree.writeScope, ['.']);
      assert.equal(readGoal(j1.id).goal, 'Build feature X');

      // 2. delegate: --worktree-glob <glob>
      const d2 = await runCtxMain(
        ['delegate', 'agy', '--worktree-glob', 'packages/cli/**', 'Build feature Y', '--issue', 'I3618', '--json'],
        { env, cwd: repoDir },
      );
      assert.equal(d2.exitCode, 0, d2.stderr);
      const j2 = JSON.parse(d2.stdout) as { id: string; worktree: { writeScope: string[] } };
      assert.deepEqual(j2.worktree.writeScope, ['packages/cli/**']);
      assert.equal(readGoal(j2.id).goal, 'Build feature Y');

      // 3. delegate: --worktree-glob=GLOB and combined --worktree --worktree-glob
      const d3 = await runCtxMain(
        ['delegate', 'agy', '--worktree-glob=packages/cli/src/**', 'Build feature Z', '--issue', 'I3618', '--json'],
        { env, cwd: repoDir },
      );
      assert.equal(d3.exitCode, 0, d3.stderr);
      assert.deepEqual((JSON.parse(d3.stdout) as { worktree: { writeScope: string[] } }).worktree.writeScope, [
        'packages/cli/src/**',
      ]);

      // 4. delegate: combined `--worktree --worktree-glob <glob> "<goal>"`
      const d4 = await runCtxMain(
        ['delegate', 'agy', '--worktree', '--worktree-glob', 'packages/cli/**', 'Build compat', '--issue', 'I3618', '--json'],
        { env, cwd: repoDir },
      );
      assert.equal(d4.exitCode, 0, d4.stderr);
      const j4 = JSON.parse(d4.stdout) as { id: string; worktree: { writeScope: string[] } };
      assert.deepEqual(j4.worktree.writeScope, ['packages/cli/**']);
      assert.equal(readGoal(j4.id).goal, 'Build compat');

      // 5. delegate: error cases (missing goal with --worktree-glob, removed --read-only flag)
      const dMissingGoal = await runCtxMain(['delegate', 'agy', '--worktree-glob', 'packages/cli/**'], { env, cwd: repoDir, stdin: '' });
      assert.equal(dMissingGoal.exitCode, 1);
      assert.match(dMissingGoal.stderr, /Usage: ctx delegate/);

      const dRoRemoved = await runCtxMain(
        ['delegate', 'agy', '--read-only', 'Build X', '--issue', 'I3618'],
        { env, cwd: repoDir },
      );
      assert.equal(dRoRemoved.exitCode, 1);
      assert.match(dRoRemoved.stderr, /Unknown flag --read-only for "ctx delegate"/);
    } finally {
      await kernel.close();
      db.close();
    }
  });

  it('unifies scheduled inbox and active waits in ctx ps --timers [--all] with RBAC', async () => {
    const { dir, db, server, now, envFor } = await createFullHarness();
    try {
      // Seed scheduled inbox + active wait
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, dedup_key, drained_at, created_at)
           VALUES ('worker-a', 'root', 'message', '{"body":"ping worker-a"}', ?, 'k-t1', NULL, ?)`,
        )
        .run(now + 3_600_000, now);
      db.raw
        .prepare(
          `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at, fired_at)
           VALUES ('wait-u1', 'worker-a', 'issue', 'I3618', NULL, 'ship wave 10C', 'waiting', ?, NULL)`,
        )
        .run(now - 5_000);

      // 1. Worker-a default view: own timer and own wait
      const waTxt = await runCtxMain(['ps', '--timers'], { env: envFor('worker-a'), cwd: dir });
      assert.equal(waTxt.exitCode, 0, waTxt.stderr);
      assert.match(waTxt.stdout, /ping worker-a/);
      assert.match(waTxt.stdout, /^waits:\nwait-u1/m);

      // 2. Registered worker-a `--all --json` vs unregistered actor failing closed
      const waAll = await runCtxMain(['ps', '--timers', '--all', '--json'], { env: envFor('worker-a'), cwd: dir });
      assert.equal(waAll.exitCode, 0, waAll.stderr);
      const waAllData = JSON.parse(waAll.stdout) as {
        timers: Array<{ key?: string }>;
        waits: Array<{ id: string }>;
      };
      assert.equal(waAllData.timers.length, 1);
      assert.equal(waAllData.waits.length, 1);

      const ghostAll = await runCtxMain(['ps', '--timers', '--all', '--json'], { env: envFor('ghost-worker'), cwd: dir });
      assert.equal(ghostAll.exitCode, 0, ghostAll.stderr);
      assert.deepEqual(JSON.parse(ghostAll.stdout), { timers: [], waits: [] });

      // 3. Root `--all --json`
      const rootAll = await runCtxMain(['ps', '--timers', '--all', '--json'], { env: envFor('root'), cwd: dir });
      assert.equal(rootAll.exitCode, 0, rootAll.stderr);
      const rootData = JSON.parse(rootAll.stdout) as { timers: unknown[]; waits: unknown[] };
      assert.equal(rootData.timers.length, 1);
      assert.equal(rootData.waits.length, 1);

      // 4. Concise help check (<= 26 lines, surfaces cancel and --worktree-glob)
      const helpRes = await runCtxMain(['--help'], { env: envFor('root'), cwd: dir });
      assert.equal(helpRes.exitCode, 0, helpRes.stderr);
      assert.ok(helpRes.stdout.trimEnd().split('\n').length <= 26);
      assert.match(helpRes.stdout, /\bcancel\b/);
      assert.match(helpRes.stdout, /--worktree-glob/);
    } finally {
      await server.close();
      db.close();
    }

    // 5. Minimal DB returns clean `{ timers: [], waits: [] }`
    const minDir = makeDir('leaf-i3618-min-');
    const minDbPath = path.join(minDir, 'state.db');
    const minDb = new DatabaseSync(minDbPath);
    minDb.exec(`
      CREATE TABLE actors (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, parent_id TEXT, project_id TEXT, status TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE inbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, target_actor_id TEXT NOT NULL, sender_id TEXT NOT NULL, kind TEXT NOT NULL, ref_id TEXT, payload TEXT NOT NULL DEFAULT '{}', deliver_at INTEGER NOT NULL, dedup_key TEXT, drained_at INTEGER, created_at INTEGER NOT NULL);
      INSERT INTO actors VALUES ('root', 'root', 'Root', NULL, NULL, 'idle', 1);
    `);
    minDb.close();
    const minTimers = await runCtxMain(['ps', '--timers', '--all', '--json'], {
      env: cleanCtxTestEnv({ LEAF_STATE_DB: minDbPath, LEAF_ACTOR_ID: 'root' }),
      cwd: minDir,
    });
    assert.equal(minTimers.exitCode, 0, minTimers.stderr);
    assert.deepEqual(JSON.parse(minTimers.stdout), { timers: [], waits: [] });
  });
});

const makeTempGitRepo = (prefix: string) =>
  makeTempGitRepoHelper(prefix, { files: { 'packages/cli/index.ts': 'export const v = 1;\n' } });

describe('pool capacity observability, multi-target kill/close, handoff owner_requests, and worktree warning', () => {
  it('A1: surfaces online nodes.runtimes_json capacity + false-healthy held(circuit_breaker) warnings in ctx ps --pipeline & ctx status, raises probe cap to 48, and collapses >2h circuit_breaker held workers in ctx ps', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4301-a1-'));
    const validDir = path.join(tmpDir, 'wt-valid');
    fs.mkdirSync(validDir, { recursive: true });
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const now = Date.now();
    const hourMs = 3_600_000;
    const db = openKernelDb(dbPath);
    try {
      // Online, draining, and offline nodes: only online nodes contribute live pool capacity.
      const insNode = db.raw.prepare(`
        INSERT INTO nodes (node_id, os, arch, status, runtimes_json, last_heartbeat_at, updated_at)
        VALUES (?, 'linux', 'x64', ?, ?, ?, ?)
      `);
      insNode.run(
        'node-a',
        'online',
        JSON.stringify([
          { agentType: 'agy', maxConcurrency: 12, availableConcurrency: 10, health: 'healthy' },
          { agentType: 'codex', maxConcurrency: 6, availableConcurrency: 6, health: 'healthy' },
        ]),
        now,
        now,
      );
      insNode.run(
        'node-b',
        'online',
        JSON.stringify([
          { agentType: 'agy', maxConcurrency: 10, availableConcurrency: 6, health: 'healthy' },
          { agentType: 'claude', maxConcurrency: 4, availableConcurrency: 2, health: 'degraded' },
        ]),
        now,
        now,
      );
      insNode.run(
        'node-offline',
        'offline',
        JSON.stringify([
          { agentType: 'agy', maxConcurrency: 100, availableConcurrency: 100, health: 'healthy' },
        ]),
        now - 10 * hourMs,
        now - 10 * hourMs,
      );

      const insActor = db.raw.prepare(`
        INSERT INTO actors (id, kind, name, parent_id, status, hold_reason, status_line, model, work_dir, workspace_json, budget_cents, spent_cents, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, -1, 0, ?)
      `);
      insActor.run('agent1', 'root', 'Master', null, 'idle', null, null, 'agy-cli', tmpDir, null, now - 5_000);
      insActor.run(
        'w-active-cli-1',
        'worker',
        'w-active-cli-1',
        'agent1',
        'running',
        null,
        null,
        'delegate:agy',
        validDir,
        JSON.stringify({ kind: 'worktree', id: 'w-active-cli-1', repo: tmpDir, root: validDir, branch: 'leaf/w-active-cli-1', writeScope: ['packages/cli/**'] }),
        now - 60_000,
      );
      insActor.run(
        'w-active-cli-2',
        'worker',
        'w-active-cli-2',
        'agent1',
        'running',
        null,
        null,
        'delegate:agy',
        validDir,
        JSON.stringify({ kind: 'worktree', id: 'w-active-cli-2', repo: tmpDir, root: validDir, branch: 'leaf/w-active-cli-2', writeScope: ['packages/cli/**'] }),
        now - 60_000,
      );
      insActor.run(
        'w-active-unscoped',
        'worker',
        'w-active-unscoped',
        'agent1',
        'running',
        null,
        null,
        'delegate:agy',
        validDir,
        JSON.stringify({ kind: 'worktree', id: 'w-active-unscoped', repo: tmpDir, root: validDir, branch: 'leaf/w-active-unscoped', writeScope: ['.'] }),
        now - 60_000,
      );

      // 3 stale (>2h) codex circuit_breaker held workers with auth_required -> triggers false-healthy warning AND collapses in default ctx ps
      for (let i = 1; i <= 3; i += 1) {
        const cid = `del-model-0000000${i}`;
        insActor.run(
          cid,
          'worker',
          `codex:${cid}`,
          'agent1',
          'held',
          'circuit_breaker',
          '[circuit_open] delegate_auth_required:codex',
          'delegate:codex',
          validDir,
          null,
          now - 6 * hourMs,
        );
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at)
             VALUES (?, 'agent1', 'delegate', '{"goal":"x"}', ?, NULL, ?)`,
          )
          .run(cid, now - 6 * hourMs, now - 6 * hourMs);
      }

      // 1 recent (<2h) circuit_breaker held worker on claude -> remains visible in default ctx ps
      insActor.run(
        'del-claude-recent',
        'worker',
        'claude:recent',
        'agent1',
        'held',
        'circuit_breaker',
        '[circuit_open] upstream outage',
        'delegate:claude',
        validDir,
        null,
        now - 30 * 60_000,
      );

      const envRoot = cleanCtxTestEnv({
        LEAF_STATE_DB: dbPath,
        LEAF_TRACES_DIR: tracesDir,
        LEAF_KERNEL_SOCK: sockPath,
        LEAF_ACTOR_ID: 'agent1',
      });
      const envWorker = cleanCtxTestEnv({
        LEAF_STATE_DB: dbPath,
        LEAF_TRACES_DIR: tracesDir,
        LEAF_KERNEL_SOCK: sockPath,
        LEAF_ACTOR_ID: 'w-active-cli-1',
      });

      // 1. ctx ps --pipeline text + json
      const pipeJson = await runCtxMain(['ps', '--pipeline', '--json'], { env: envRoot, cwd: tmpDir });
      assert.equal(pipeJson.exitCode, 0, pipeJson.stderr);
      const board = JSON.parse(pipeJson.stdout) as PipelineScoreboard;
      assert.equal(board.poolCapacity.length, 3);
      const agyPool = board.poolCapacity.find((p) => p.agentType === 'agy');
      assert.ok(agyPool);
      assert.equal(agyPool.availableConcurrency, 16);
      assert.equal(agyPool.maxConcurrency, 22);
      assert.equal(agyPool.reportedHealth, 'healthy');
      assert.equal(agyPool.effectiveHealth, 'healthy');
      assert.equal(agyPool.onlineNodes, 2);
      assert.equal(agyPool.falseHealthyWarning, null);

      const codexPool = board.poolCapacity.find((p) => p.agentType === 'codex');
      assert.ok(codexPool);
      assert.equal(codexPool.availableConcurrency, 6);
      assert.equal(codexPool.maxConcurrency, 6);
      assert.equal(codexPool.reportedHealth, 'healthy');
      assert.equal(codexPool.effectiveHealth, 'degraded');
      assert.equal(codexPool.heldCircuitBreakerCount, 3);
      assert.equal(codexPool.heldAuthRequiredCount, 3);
      assert.equal(codexPool.falseHealthyWarning, '3 held auth_required');

      const pipeText = await runCtxMain(['ps', '--pipeline'], { env: envRoot, cwd: tmpDir });
      assert.equal(pipeText.exitCode, 0, pipeText.stderr);
      const firstLine = pipeText.stdout.split('\n')[0]!;
      assert.match(firstLine, /^pool: /);
      assert.match(firstLine, /agy 16\/22 free \(healthy\)/);
      assert.match(firstLine, /codex 6\/6 reported \(WARN: 3 held auth_required\)/);
      assert.match(firstLine, /claude 2\/4 free \(degraded; WARN: 1 held circuit_breaker\)/);
      assert.match(pipeText.stdout, /  scopes: packages\/cli\(2\), unscoped=\.\(1\)/);

      // 2. ctx status appends pool: line for root, omits for workers
      const rootStatusText = await runCtxMain(['status'], { env: envRoot, cwd: tmpDir });
      assert.equal(rootStatusText.exitCode, 0, rootStatusText.stderr);
      assert.match(rootStatusText.stdout, /^pool: agy 16\/22 free \(healthy\)/m);
      assert.match(rootStatusText.stdout, /codex 6\/6 reported \(WARN: 3 held auth_required\)/);

      const rootStatusJson = await runCtxMain(['status', '--json'], { env: envRoot, cwd: tmpDir });
      assert.equal(rootStatusJson.exitCode, 0, rootStatusJson.stderr);
      const rootStatusObj = JSON.parse(rootStatusJson.stdout) as { poolCapacity?: unknown[] };
      assert.equal(rootStatusObj.poolCapacity?.length, 3);

      const workerStatusText = await runCtxMain(['status'], { env: envWorker, cwd: tmpDir });
      assert.equal(workerStatusText.exitCode, 0, workerStatusText.stderr);
      assert.doesNotMatch(workerStatusText.stdout, /^pool: /m);

      // 3. ctx ps collapses stale (>2h) circuit_breaker held workers into footer while keeping recent ones & --status held visible
      const psDefault = await runCtxMain(['ps'], { env: envRoot, cwd: tmpDir });
      assert.equal(psDefault.exitCode, 0, psDefault.stderr);
      assert.doesNotMatch(psDefault.stdout, /del-model-00000001/);
      assert.doesNotMatch(psDefault.stdout, /del-model-00000003/);
      assert.match(psDefault.stdout, /\bdel-claude-recent\b/);
      assert.match(psDefault.stdout, /\(\+3 held\(circuit_breaker >2h\) — pass --all or --status held to list\)/);

      const psHeld = await runCtxMain(['ps', '--status', 'held'], { env: envRoot, cwd: tmpDir });
      assert.equal(psHeld.exitCode, 0, psHeld.stderr);
      assert.match(psHeld.stdout, /del-model-00000001/);
      assert.match(psHeld.stdout, /del-model-00000003/);

      // 4. DEFAULT_PIPELINE_MAX_WORKTREE_PROBES raised from 24 -> 48
      assert.equal(DEFAULT_PIPELINE_MAX_WORKTREE_PROBES, 48);
      for (let i = 1; i <= 30; i += 1) {
        const wid = `w-wt-${String(i).padStart(2, '0')}`;
        insActor.run(
          wid,
          'worker',
          wid,
          'agent1',
          'idle',
          null,
          null,
          'delegate:agy',
          validDir,
          JSON.stringify({ kind: 'worktree', id: wid, repo: tmpDir, root: validDir, branch: `leaf/${wid}`, writeScope: ['packages/cli/**'] }),
          now - 10_000,
        );
      }
      const snap = queryPipelineDbSnapshot(db.raw, { nowMs: now });
      assert.equal(snap.worktreeCandidates.length, 33, 'must probe >24 worktrees up to 48 cap');
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('A2: supports orthogonal multi-target ctx actor kill and ctx issue close with single-ID backward compatibility and partial-failure exit code 1', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4301-a2-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const kernelEnv = cleanCtxTestEnv();
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, env: kernelEnv });
    await server.start();
    const client = new KernelClient(sockPath, { env: kernelEnv });
    await client.connect();

    const env = cleanCtxTestEnv({
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: sockPath,
      LEAF_ACTOR_ID: 'agent1',
    });

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      for (const wid of ['w-1', 'w-2', 'w-3', 'w-4', 'w-5']) {
        await client.request({
          op: 'actor.upsert',
          actor: { id: wid, kind: 'worker', name: wid, parentId: 'agent1', status: 'idle' },
        });
      }
      for (let n = 1; n <= 7; n += 1) {
        await client.request({
          op: 'issue.create',
          issue: { id: `I${n}`, num: n, title: `Issue ${n}`, status: 'doing', assigneeId: 'agent1' },
        });
      }

      // 1. Single-ID ctx actor kill keeps exact legacy JSON shape
      const singleKill = await runCtxMain(['actor', 'kill', 'w-1', '--json'], { env, cwd: tmpDir });
      assert.equal(singleKill.exitCode, 0, singleKill.stderr);
      const singleKillObj = JSON.parse(singleKill.stdout) as { actorId: string; results?: unknown };
      assert.equal(singleKillObj.actorId, 'w-1');
      assert.equal(singleKillObj.results, undefined);

      // 2. Multi-ID ctx actor kill (all succeed)
      const multiKillOk = await runCtxMain(['actor', 'kill', 'w-2', 'w-3', '--json'], { env, cwd: tmpDir });
      assert.equal(multiKillOk.exitCode, 0, multiKillOk.stderr);
      const multiKillOkObj = JSON.parse(multiKillOk.stdout) as {
        ok: boolean;
        succeeded: string[];
        failed: string[];
        results: Array<{ ok: boolean; targetId: string }>;
      };
      assert.equal(multiKillOkObj.ok, true);
      assert.deepEqual(multiKillOkObj.succeeded, ['w-2', 'w-3']);
      assert.deepEqual(multiKillOkObj.failed, []);
      assert.equal(multiKillOkObj.results.length, 2);

      // 3. Multi-ID ctx actor kill (partial failure: protected branch refuses --delete-branch, continues killing w-5, exits 1)
      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-protected-branch',
          kind: 'worker',
          name: 'w-protected-branch',
          parentId: 'agent1',
          status: 'idle',
          workDir: tmpDir,
          workspace: {
            kind: 'worktree',
            id: 'w-protected-branch',
            repo: tmpDir,
            root: tmpDir,
            branch: 'main',
            writeScope: ['.'],
          },
        },
      });
      const multiKillPartial = await runCtxMain(
        ['actor', 'kill', 'w-4', 'w-protected-branch', 'w-5', '--delete-branch', '--json'],
        { env, cwd: tmpDir },
      );
      assert.equal(multiKillPartial.exitCode, 1);
      const multiKillPartialObj = JSON.parse(multiKillPartial.stdout) as {
        ok: boolean;
        succeeded: string[];
        failed: string[];
      };
      assert.equal(multiKillPartialObj.ok, false);
      assert.deepEqual(multiKillPartialObj.succeeded, ['w-4', 'w-5']);
      assert.deepEqual(multiKillPartialObj.failed, ['w-protected-branch']);

      const w5Status = (db.raw.prepare(`SELECT status FROM actors WHERE id = 'w-5'`).get() as { status: string }).status;
      assert.equal(w5Status, 'killed', 'must continue killing w-5 after w-protected-branch fails');

      // 4. Single-ID ctx issue close keeps exact legacy JSON shape
      const singleClose = await runCtxMain(['issue', 'close', 'I1', '--summary', 'single done', '--json'], {
        env,
        cwd: tmpDir,
      });
      assert.equal(singleClose.exitCode, 0, singleClose.stderr);
      const singleCloseObj = JSON.parse(singleClose.stdout) as { id: string; status: string; results?: unknown };
      assert.equal(singleCloseObj.id, 'I1');
      assert.equal(singleCloseObj.status, 'done');
      assert.equal(singleCloseObj.results, undefined);

      // 5. Multi-ID ctx issue close (all succeed)
      const multiCloseOk = await runCtxMain(['issue', 'close', 'I2', 'I3', '--summary', 'batch done', '--json'], {
        env,
        cwd: tmpDir,
      });
      assert.equal(multiCloseOk.exitCode, 0, multiCloseOk.stderr);
      const multiCloseOkObj = JSON.parse(multiCloseOk.stdout) as {
        ok: boolean;
        succeeded: string[];
        failed: string[];
      };
      assert.equal(multiCloseOkObj.ok, true);
      assert.deepEqual(multiCloseOkObj.succeeded, ['I2', 'I3']);
      assert.deepEqual(multiCloseOkObj.failed, []);

      // 6. Multi-ID ctx issue close (partial failure: text mode prints per-ID summary and exits 1)
      const multiClosePartial = await runCtxMain(
        ['issue', 'close', 'I4', 'I99999', 'I5', '--cancel', '--reason', 'not_planned'],
        { env, cwd: tmpDir },
      );
      assert.equal(multiClosePartial.exitCode, 1);
      assert.match(multiClosePartial.stdout, /^closed I4 \(cancelled\)$/m);
      assert.match(multiClosePartial.stdout, /^failed I99999:/m);
      assert.match(multiClosePartial.stdout, /^closed I5 \(cancelled\)$/m);
      assert.match(multiClosePartial.stdout, /^summary: 2\/3 closed, 1 failed$/m);

      const i5Status = (db.raw.prepare(`SELECT status FROM issues WHERE id = 'I5'`).get() as { status: string }).status;
      assert.equal(i5Status, 'cancelled', 'must continue closing I5 after I99999 fails');

      // 7. Multi-ID ctx issue close rejects --idempotency-key upfront without mutating issues
      const badIdem = await runCtxMain(
        ['issue', 'close', 'I6', 'I7', '--idempotency-key', 'shared-key'],
        { env, cwd: tmpDir },
      );
      assert.equal(badIdem.exitCode, 1);
      assert.match(badIdem.stderr, /--idempotency-key/);
      const i6Status = (db.raw.prepare(`SELECT status FROM issues WHERE id = 'I6'`).get() as { status: string }).status;
      assert.equal(i6Status, 'doing');
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('A3: ctx issue say --needs-reply records owner_requests (unless --notify/--quiet) and ctx delegate --worktree emits 1-line warning alongside existing active worktrees', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4301-a3-'));
    const repoDir = makeTempGitRepo('leaf-i4301-repo-');
    const wtBaseDir = path.join(tmpDir, 'worktrees');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(wtBaseDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const kernelEnv = cleanCtxTestEnv();
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2, env: kernelEnv });
    await server.start();
    const client = new KernelClient(sockPath, { env: kernelEnv });
    await client.connect();

    const env = cleanCtxTestEnv({
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: sockPath,
      LEAF_ACTOR_ID: 'agent1',
      LEAF_WORKTREE_BASE_DIR: wtBaseDir,
    });

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      for (const [id, num] of [
        ['I10', 10],
        ['I11', 11],
        ['I12', 12],
      ] as const) {
        await client.request({
          op: 'issue.create',
          issue: { id, num, title: `A3 Issue ${id}`, status: 'doing', assigneeId: 'agent1' },
        });
      }

      // 1. ctx issue say --needs-reply (without --needs-reply) MUST create an open owner_requests row
      const handoffRes = await runCtxMain(
        ['issue', 'say', 'I10', '请拍板：今晚发布还是明早？', '--needs-reply', '--json'],
        { env, cwd: repoDir },
      );
      assert.equal(handoffRes.exitCode, 0, handoffRes.stderr);
      const reqRows = db.raw
        .prepare(`SELECT issue_id, request_num, resolved_at FROM owner_requests WHERE issue_id = 'I10'`)
        .all() as Array<{ issue_id: string; request_num: number; resolved_at: number | null }>;
      assert.equal(reqRows.length, 1, 'ctx issue say --needs-reply must record an owner_requests entry');
      assert.equal(reqRows[0]!.request_num, 1);
      assert.equal(reqRows[0]!.resolved_at, null);

      const rail = queryOwnerLeftRail(db.raw);
      const pendingI10 = rail.pending.find((i) => i.id === 'I10');
      assert.ok(pendingI10, 'I10 must appear in Owner pending rail');
      assert.equal(pendingI10.openRequestCount, 1);
      assert.equal(pendingI10.openRequests[0]!.requestRef, 'Q1');

      // 2. Plain --to user without --needs-reply sends FYI without creating owner_requests
      const handoffNotify = await runCtxMain(
        ['issue', 'say', 'I11', '进度已移交，仅供参考', '--to', 'user', '--json'],
        { env, cwd: repoDir },
      );
      assert.equal(handoffNotify.exitCode, 0, handoffNotify.stderr);
      const i11Reqs = (
        db.raw.prepare(`SELECT COUNT(*) AS c FROM owner_requests WHERE issue_id = 'I11'`).get() as { c: number }
      ).c;
      assert.equal(i11Reqs, 0, '--to user without --needs-reply must NOT create owner_requests');

      // 3. ctx delegate --worktree emits clean actor ID with zero narrowing warnings or slot tails
      const d1 = await runCtxMain(
        ['delegate', 'agy', 'First worktree task', '--issue', 'I12', '--id', 'w-wt-1', '--worktree'],
        { env, cwd: repoDir },
      );
      assert.equal(d1.exitCode, 0, d1.stderr);
      assert.equal(
        d1.stdout,
        'w-wt-1\n',
        'ctx delegate stdout must stay a single clean actor ID line',
      );
      assert.equal(d1.stderr, '');

      const d2 = await runCtxMain(
        ['delegate', 'agy', 'Second unscoped task', '--issue', 'I12', '--id', 'w-wt-2', '--worktree'],
        { env, cwd: repoDir },
      );
      assert.equal(d2.exitCode, 0, d2.stderr);
      assert.equal(d2.stdout, 'w-wt-2\n', 'ctx delegate stdout must stay a single clean actor ID line');
      assert.equal(d2.stderr, '');

      // 4. --json mode stays pure JSON with zero stderr pollution
      const d3Json = await runCtxMain(
        ['delegate', 'agy', 'Third unscoped json', '--issue', 'I12', '--id', 'w-wt-3', '--worktree', '--json'],
        { env, cwd: repoDir },
      );
      assert.equal(d3Json.exitCode, 0, d3Json.stderr);
      const d3Obj = JSON.parse(d3Json.stdout) as { id: string };
      assert.equal(d3Obj.id, 'w-wt-3');
      assert.equal(d3Json.stderr, '');

      // 5. Scoped --worktree-glob also emits clean actor ID and empty stderr
      const d4Scoped = await runCtxMain(
        ['delegate', 'agy', 'Fourth scoped task', '--issue', 'I12', '--id', 'w-wt-4', '--worktree', '--worktree-glob', 'packages/cli/**'],
        { env, cwd: repoDir },
      );
      assert.equal(d4Scoped.exitCode, 0, d4Scoped.stderr);
      assert.equal(
        d4Scoped.stdout,
        'w-wt-4\n',
        'scoped worktree stdout must stay a single clean actor ID line',
      );
      assert.equal(d4Scoped.stderr, '');
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
