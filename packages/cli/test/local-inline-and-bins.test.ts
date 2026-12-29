import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { capturePosixLoginShellEnv, clearEnvDiscoveryCache } from '../../platform/src/index.ts';
import { KernelClient } from '../../kernel/src/index.ts';
import { resolveLocalRuntimeEnv } from '../../runner/src/index.ts';
import { loadLeafUpConfig } from '../src/config.ts';
import type { LocalInlineReadyInfo } from '../src/local-inline.ts';
import { startLeafStack } from '../src/supervisor.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BIN_LEAF_MJS = path.join(REPO_ROOT, 'packages/cli/bin', 'leaf.mjs');
const BIN_LEAF_AGENT_MJS = path.join(REPO_ROOT, 'packages/cli/bin', 'leaf-agent.mjs');
const BIN_CTX_MJS = path.join(REPO_ROOT, 'packages/cli/bin', 'ctx.mjs');

function zeroConfigLocalEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'PATH',
    'Path',
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'XDG_DATA_HOME',
    'TEMP',
    'TMP',
    'TMPDIR',
    'SystemRoot',
    'ComSpec',
    'PATHEXT',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...overrides };
}

describe('cross-platform bin/*.mjs & --mode local single-process inline daemon', () => {
  it('leaf-agent sets the package root before import, defaults to up and only formats fatal errors as JSON on request', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-bin-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const root = path.join(fs.realpathSync(dir), 'node_modules', 'leaf-agent');
    const bin = path.join(root, 'bin');
    const dist = path.join(root, 'packages', 'cli', 'dist');
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(dist, { recursive: true });
    for (const file of [BIN_LEAF_MJS, BIN_LEAF_AGENT_MJS, path.join(REPO_ROOT, 'packages/cli/bin/cli-runtime.mjs')]) {
      fs.copyFileSync(file, path.join(bin, path.basename(file)));
    }
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(dist, 'leaf.js'), `
      export { shouldDefaultToUp } from '${new URL('../src/leaf.ts', import.meta.url).href}';
      const root = process.env.LEAF_RUNTIME_ROOT;
      export function runCli(args) {
        process.stdout.write(JSON.stringify({ root, args }));
        throw new Error('启动失败');
      }
    `);
    const run = (args: string[], env: NodeJS.ProcessEnv) =>
      spawnSync(process.execPath, [path.join(bin, 'leaf-agent.mjs'), ...args], {
        cwd: dir, env: zeroConfigLocalEnv(env), encoding: 'utf8',
      });
    const human = run([], {});
    assert.equal(human.status, 1, human.stderr);
    assert.deepEqual(JSON.parse(human.stdout), { root, args: ['up'] });
    assert.equal(human.stderr.trim(), 'leaf: 启动失败');

    for (const flags of [['--port', '8080'], ['--json'], ['--data-dir', dir, '--json'], ['--data-dir', 'status']]) {
      assert.deepEqual(JSON.parse(run(flags, {}).stdout).args, ['up', ...flags]);
    }
    for (const flags of [
      ['--help'], ['-h'], ['--version'], ['-v'], ['-V'], ['doctor', '--json'],
      ...['doctor', 'status', 'setup', 'stop', 'uninstall', 'node', 'up'].map(cmd => ['--json', cmd]),
    ]) {
      assert.deepEqual(JSON.parse(run(flags, {}).stdout).args, flags);
    }

    const args = ['up', '--json'];
    const json = run(args, { LEAF_RUNTIME_ROOT: dir });
    assert.equal(json.status, 1, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout), { root: dir, args });
    const fatal = JSON.parse(json.stderr);
    assert.equal(fatal.event, 'cli.fatal');
    assert.equal(fatal.error, '启动失败');

    fs.unlinkSync(path.join(dist, 'leaf.js'));
    const missing = run(args, {});
    assert.equal(missing.status, 1);
    assert.match(JSON.parse(missing.stderr).error, /entrypoint not found/);
  });

  it('runs bin/leaf.mjs, bin/leaf-agent.mjs, and bin/ctx.mjs directly via process.execPath on all OSes', () => {
    const leafRes = spawnSync(process.execPath, [BIN_LEAF_MJS, '--help'], {
      cwd: REPO_ROOT,
      env: cleanCtxTestEnv(),
      encoding: 'utf8',
    });
    assert.equal(leafRes.status, 0, leafRes.stderr);
    assert.match(leafRes.stdout, /leaf — Leaf Agent cross-platform runtime launcher & CLI/);
    assert.match(leafRes.stdout, /--process-model/);

    const leafAgentRes = spawnSync(process.execPath, [BIN_LEAF_AGENT_MJS, '--help'], {
      cwd: REPO_ROOT,
      env: cleanCtxTestEnv(),
      encoding: 'utf8',
    });
    assert.equal(leafAgentRes.status, 0, leafAgentRes.stderr);
    assert.match(leafAgentRes.stdout, /leaf — Leaf Agent cross-platform runtime launcher & CLI/);

    const ctxRes = spawnSync(process.execPath, [BIN_CTX_MJS, '--help'], {
      cwd: REPO_ROOT,
      env: cleanCtxTestEnv(),
      encoding: 'utf8',
    });
    assert.equal(ctxRes.status, 0, ctxRes.stderr);
    assert.match(ctxRes.stdout, /ctx - Leaf Agent CLI/);
  });

  it('defaults --mode local to inline process model and OS user data dir', () => {
    const localCfg = loadLeafUpConfig({ mode: 'local' }, {});
    assert.equal(localCfg.processModel, 'inline');
    assert.equal(localCfg.buildId, 'leaf-agent');
    assert.ok(localCfg.dataDir.endsWith('.leaf') || localCfg.dataDir.endsWith('leaf'));

    const multiCfg = loadLeafUpConfig({ mode: 'local', runnerCount: 2 }, {});
    assert.equal(multiCfg.processModel, 'multi');

    const serverCfg = loadLeafUpConfig({ mode: 'server' }, {});
    assert.equal(serverCfg.processModel, 'multi');
  });

  it('boots --mode local single-process inline stack with zero config, InProcessKernelBridge, root bootstrap, and live Kernel IPC', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-inline-local-'));
    const stack = await startLeafStack(
      { mode: 'local', dataDir: tmp, gatewayPort: 0, runnerCount: 1, runnerPollMs: 15 },
      zeroConfigLocalEnv({ LEAF_MODEL_PROVIDER: 'mock' }),
    );
    try {
      const ready = stack.ready as LocalInlineReadyInfo;
      assert.equal(ready.processModel, 'inline');
      assert.equal(ready.kernel.pid, process.pid);
      assert.equal(ready.gateway.pid, process.pid);
      assert.equal(ready.runners.length, 1);
      assert.equal(ready.runners[0]?.pid, process.pid);
      assert.equal(ready.discoveryStatus, 'pending');
      assert.ok('discoveryDone' in stack);
      await stack.discoveryDone;
      assert.ok(Array.isArray(ready.harnesses) && ready.harnesses.length > 0);

      // 1. /healthz and /api/bootstrap work through InProcessKernelBridge
      const healthRes = await fetch(`${ready.gateway.url}/healthz`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as { ok: boolean };
      assert.equal(health.ok, true);

      const bootRes = await fetch(`${ready.gateway.url}/api/bootstrap`);
      assert.equal(bootRes.status, 200);
      const boot = (await bootRes.json()) as { actors?: Array<{ id: string }> };
      assert.ok(
        Array.isArray(boot.actors) && boot.actors.some((a) => a.id === 'root'),
        'fresh local DB must auto-bootstrap a default root actor',
      );

      // 2. Kernel IPC socket is live for `ctx` CLI and local runtime env stays unconfigured (null) with zero env vars
      const client = new KernelClient(ready.kernel.socketPath);
      await client.connect();
      try {
        const pong = (await client.request({ op: 'ping' } as never)) as { ts: number; seq: number };
        assert.equal(typeof pong.ts, 'number', 'local mode Kernel IPC socket must respond to ping with ts');
        assert.equal(typeof pong.seq, 'number', 'local mode Kernel IPC socket must respond to ping with seq');
        assert.equal(resolveLocalRuntimeEnv('agy', {}), null, 'zero-config local env resolves to null without Kernel slot.* RPC');
      } finally {
        await client.close();
      }
    } finally {
      await stack.stop('TEST_CLEANUP');
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('captures POSIX login shell env via leaf.mjs __print-env over a private UDS', async (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX login shell env capture requires POSIX');
      return;
    }
    clearEnvDiscoveryCache();
    const captured = await capturePosixLoginShellEnv({
      leafEntryPath: BIN_LEAF_MJS,
      shellPath: '/bin/sh',
      env: { ...process.env, LEAF_TEST_KEEP: 'preserved-value' },
      timeoutMs: 5_000,
    });
    assert.ok(captured !== null, 'expected successful __print-env UDS capture');
    assert.equal(captured!.LEAF_TEST_KEEP, 'preserved-value');
  });

  it('honors baseEnv overrides (e.g. LEAF_CONSOLE_DIST_DIR=none) and cleans up Gateway resources on EADDRINUSE port probe', async () => {
    const net = await import('node:net');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-inline-probe-'));
    // Occupy an ephemeral loopback port, then let startLeafStack start at that exact port without explicit override
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const busyPort = (blocker.address() as { port: number }).port;
    const origPort = process.env.LEAF_GATEWAY_PORT;
    try {
      // Explicit port=busyPort must reject cleanly without leaking handles (startGateway closes on listen error)
      await assert.rejects(
        () =>
          startLeafStack(
            { mode: 'local', dataDir: tmp, gatewayPort: busyPort, runnerCount: 0 },
            zeroConfigLocalEnv({ LEAF_CONSOLE_DIST_DIR: 'none' }),
          ),
        (err: NodeJS.ErrnoException) => err.code === 'EADDRINUSE',
      );
      // Subsequent boot on ephemeral port 0 with LEAF_CONSOLE_DIST_DIR='none' must honor baseEnv override
      const stack = await startLeafStack(
        { mode: 'local', dataDir: tmp, gatewayPort: 0, runnerCount: 0 },
        zeroConfigLocalEnv({ LEAF_CONSOLE_DIST_DIR: 'none' }),
      );
      try {
        const ready = stack.ready as LocalInlineReadyInfo;
        assert.equal(ready.consoleDistAvailable, false);
        assert.ok(ready.warnings.some((w) => /build:console/i.test(w)));
        const res = await fetch(`${ready.gateway.url}/`);
        assert.equal(res.status, 503);
        const html = await res.text();
        assert.ok(html.includes('npm run build:console'), 'LEAF_CONSOLE_DIST_DIR=none must return diagnostic HTML instead of blank 200');
      } finally {
        await stack.stop('TEST_CLEANUP');
      }
    } finally {
      if (origPort === undefined) delete process.env.LEAF_GATEWAY_PORT;
      else process.env.LEAF_GATEWAY_PORT = origPort;
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
