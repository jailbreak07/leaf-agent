import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSandboxDriver } from '../../execd/src/index.ts';
import { KernelClient } from '../../kernel/src/index.ts';
import { loadLeafUpConfig } from '../src/config.ts';
import { resolveModelProviderFromEnv } from '../src/runner-daemon.ts';
import { startLeafStack } from '../src/supervisor.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function runNodeCommand(
  args: string[],
  env: NodeJS.ProcessEnv = cleanCtxTestEnv(),
  timeoutMs = 10_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Command timed out after ${timeoutMs}ms: node ${args.join(' ')}`));
    }, timeoutMs);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    // 'exit' can precede the last data events on the two pipes.
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe('CLI regressions', { concurrency: true }, () => {
  it('A-/B-/C-LEAF_SANDBOX_MODE contract is unified across config.ts, the container template, and @leaf/execd', () => {
    const localCfg = loadLeafUpConfig({ mode: 'local' }, {});
    const bareServerCfg = loadLeafUpConfig({ mode: 'server' }, {});
    const execdServerCfg = loadLeafUpConfig({ mode: 'server' }, { LEAF_EXECD_SOCK: '/run/leaf/execd.sock' });
    const containerServerCfg = loadLeafUpConfig({ mode: 'server' }, { LEAF_CONTAINER_ISOLATED: '1' });
    const lightweightCfg = loadLeafUpConfig({ mode: 'server' }, { LEAF_SANDBOX_MODE: 'lightweight' });

    assert.equal(localCfg.sandboxMode, 'local');
    assert.equal(bareServerCfg.sandboxMode, 'local');
    assert.equal(bareServerCfg.worktreeDriver, undefined);
    assert.equal(execdServerCfg.sandboxMode, 'lightweight');
    assert.equal(containerServerCfg.sandboxMode, 'lightweight');
    assert.equal(lightweightCfg.sandboxMode, 'lightweight');

    // explicit strict mode must be preserved (never silently downgraded to lightweight)
    const strictCfg = loadLeafUpConfig({ mode: 'server' }, { LEAF_SANDBOX_MODE: 'strict' });
    assert.equal(strictCfg.sandboxMode, 'strict');

    // Local and lightweight modes must initialize SandboxDriver without throwing
    const localDriver = createSandboxDriver({ env: { LEAF_SANDBOX_MODE: localCfg.sandboxMode } });
    assert.equal(localDriver.mode, 'local');
    const lightweightDriver = createSandboxDriver({ env: { LEAF_SANDBOX_MODE: lightweightCfg.sandboxMode } });
    assert.equal(lightweightDriver.mode, 'lightweight');

    // Legacy invalid enum values must be rejected up front
    assert.throws(() => loadLeafUpConfig({ mode: 'local' }, { LEAF_SANDBOX_MODE: 'auto' }), /Invalid LEAF_SANDBOX_MODE/);
    assert.throws(() => loadLeafUpConfig({ mode: 'server' }, { LEAF_SANDBOX_MODE: 'srt' }), /Invalid LEAF_SANDBOX_MODE/);

    const envExample = fs.readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf8');
    assert.match(envExample, /^LEAF_SANDBOX_MODE=lightweight$/m);
  });

  it('A-/B-/C-runner-daemon filters user & future deliver_at messages without spin-loop and dispatches ready actors', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-daemon-reg-'));
    const stackEnv = cleanCtxTestEnv({ LEAF_MODEL_PROVIDER: 'mock' });
    const stack = await startLeafStack(
      { mode: 'local', dataDir: tmp, gatewayPort: 0, runnerCount: 0 },
      stackEnv,
    );
    const dbPath = stack.ready.kernel.stateDbPath;
    const tracesDir = stack.ready.kernel.tracesDir;
    const socketPath = stack.ready.kernel.socketPath;

    const client = new KernelClient(socketPath, { env: stackEnv, authToken: null });
    await client.connect();

    const daemon = spawn(
      process.execPath,
      [path.join(REPO_ROOT, 'packages/cli/src/runner-daemon.ts')],
      {
        env: { ...cleanCtxTestEnv(),
          LEAF_MODE: 'local',
          LEAF_SANDBOX_MODE: 'local',
          LEAF_STATE_DB: dbPath,
          LEAF_TRACES_DIR: tracesDir,
          LEAF_KERNEL_SOCK: socketPath,
          LEAF_RUNNER_AUTO_DISPATCH: '1',
          LEAF_RUNNER_POLL_MS: '20',
          LEAF_MODEL_PROVIDER: 'mock',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'actor-future', kind: 'worker', name: 'future', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'actor-ready', kind: 'worker', name: 'ready', status: 'idle' },
      });

      // seq=1: user message (must never be dispatched as an actor turn)
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'root', kind: 'message', payload: { text: 'hi owner' } },
      });
      // seq=2: future scheduled message (deliverAt +1h)
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'actor-future',
          senderId: 'user',
          kind: 'user_message',
          deliverAt: Date.now() + 3_600_000,
          payload: { text: 'later' },
        },
      });
      // seq=3: immediately ready actor
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'actor-ready',
          senderId: 'user',
          kind: 'user_message',
          deliverAt: Date.now() - 1000,
          payload: { text: 'run now' },
        },
      });

      // Wait up to 3s for actor-ready to be drained
      const deadline = Date.now() + 3000;
      let readyDrained = false;
      while (Date.now() < deadline) {
        const ro = new DatabaseSync(dbPath, { readOnly: true });
        const row = ro
          .prepare("SELECT drained_at FROM inbox WHERE target_actor_id = 'actor-ready' LIMIT 1")
          .get() as { drained_at: number | null } | undefined;
        ro.close();
        if (row?.drained_at != null) {
          readyDrained = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }

      // Let daemon sit idle for 150ms (7.5x pollMs) to confirm zero IPC spin-loop
      await new Promise((r) => setTimeout(r, 150));

      const metrics = (await client.request({ op: 'scheduler.metrics' })) as { totalAcquires: number };

      const ro = new DatabaseSync(dbPath, { readOnly: true });
      const rows = ro
        .prepare('SELECT seq, target_actor_id, drained_at FROM inbox ORDER BY seq ASC')
        .all() as Array<{ seq: number; target_actor_id: string; drained_at: number | null }>;
      ro.close();

      assert.equal(readyDrained, true, 'actor-ready must be dispatched and drained');
      assert.equal(rows.find((r) => r.target_actor_id === 'user')?.drained_at, null);
      assert.equal(rows.find((r) => r.target_actor_id === 'actor-future')?.drained_at, null);
      assert.ok(rows.find((r) => r.target_actor_id === 'actor-ready')?.drained_at !== null);
      assert.ok(
        metrics.totalAcquires <= 10,
        `expected no spin-loop IPC storm, got totalAcquires=${metrics.totalAcquires}`,
      );
    } finally {
      daemon.kill('SIGTERM');
      await new Promise((r) => daemon.once('exit', r));
      await client.close();
      await stack.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('B-/C-startLeafStack (`leaf up`) enables autoDispatch by default and resolves real providers from env', async () => {
    // Provider resolution from env
    assert.equal(resolveModelProviderFromEnv({}).providerKind, 'mock');
    assert.equal(resolveModelProviderFromEnv({ OPENAI_API_KEY: 'sk-test' }).providerKind, 'openai');
    assert.equal(resolveModelProviderFromEnv({ ANTHROPIC_API_KEY: 'sk-' + 'ant-test' }).providerKind, 'anthropic');
    assert.equal(resolveModelProviderFromEnv({ GEMINI_API_KEY: 'gm-test' }).providerKind, 'gemini');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-up-auto-'));
    const stack = await startLeafStack(
      { mode: 'local', dataDir: tmp, gatewayPort: 0, runnerCount: 1, runnerPollMs: 15 },
      cleanCtxTestEnv({ LEAF_MODEL_PROVIDER: 'mock' }),
    );
    const client = new KernelClient(stack.ready.kernel.socketPath);
    try {
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-1', kind: 'worker', name: 'w1', status: 'idle' },
      });
      await client.request({
        op: 'inbox.post',
        message: { targetActorId: 'worker-1', senderId: 'user', kind: 'user_message', payload: { text: 'hello' } },
      });

      const deadline = Date.now() + 3000;
      let drained = false;
      while (Date.now() < deadline) {
        const ro = new DatabaseSync(stack.ready.kernel.stateDbPath, { readOnly: true });
        const row = ro
          .prepare("SELECT drained_at FROM inbox WHERE target_actor_id = 'worker-1' LIMIT 1")
          .get() as { drained_at: number | null } | undefined;
        ro.close();
        if (row?.drained_at != null) {
          drained = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(drained, true, 'leaf up must auto-dispatch pending inbox messages by default');
    } finally {
      await client.close();
      await stack.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('C-F10: CLI and runner-daemon entrypoints execute normally when invoked via symlinks', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-symlink-reg-'));
    try {
      const currentLink = path.join(tmp, 'current');
      const leafBin = path.join(tmp, 'leaf-bin');
      const ctxBin = path.join(tmp, 'ctx-bin');
      fs.symlinkSync(REPO_ROOT, currentLink);
      fs.symlinkSync(path.join(REPO_ROOT, 'packages/cli/src/leaf.ts'), leafBin);
      fs.symlinkSync(path.join(REPO_ROOT, 'packages/cli/src/ctx/index.ts'), ctxBin);

      const [leafViaDir, leafViaBin, ctxViaBin, daemonViaDir] = await Promise.all([
        runNodeCommand([path.join(currentLink, 'packages/cli/src/leaf.ts'), '--help']),
        runNodeCommand([leafBin, '--help']),
        runNodeCommand([ctxBin, '--help']),
        // runner-daemon via symlink without required env vars must run main and exit 2 with JSON error (not silent no-op 0)
        runNodeCommand([path.join(currentLink, 'packages/cli/src/runner-daemon.ts')], {
          PATH: process.env.PATH ?? '',
        }),
      ]);
      assert.equal(leafViaDir.code, 0);
      assert.match(leafViaDir.stdout, /Usage:/);

      assert.equal(leafViaBin.code, 0);
      assert.match(leafViaBin.stdout, /Usage:/);

      assert.equal(ctxViaBin.code, 0);
      assert.match(ctxViaBin.stdout, /ctx - Leaf Agent CLI/);

      assert.equal(daemonViaDir.code, 2);
      assert.match(daemonViaDir.stderr, /runner\.error/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
