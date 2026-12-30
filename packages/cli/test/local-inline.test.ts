import assert from 'node:assert/strict';
import { execFile as execFileCb, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { KernelRpcBridge, UnixKernelBridge, type KernelRpcPayload, type KernelWriteBridge } from '../../gateway/src/kernel-bridge.ts';
import { clearCliModelsCacheForTests } from '../../gateway/src/routes/onboarding-cli-models.ts';
import { KernelClient, type ActorRecord, type KernelRequest, type LiveEvent } from '../../kernel/src/index.ts';
import { readCliProbeDiskCache, hydrateProcessEnvIfNeeded, hydrateUserEnvironment, mergeHydratedEnvironment } from '../../node/src/index.ts';
import {
  resolveInstanceRootTokenSecretPath,
  resolveShellCommand,
  resolveShortPosixSocketPath,
} from '../../platform/src/index.ts';
import { createRunnerHarnessRegistry, provisionActorIssueDeliverablesDir, ReadOnlyLocalStore } from '../../runner/src/index.ts';
import { discoverSkills } from '../../runner/src/prompt-builder.ts';
import { loadLeafUpConfig } from '../src/config.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { runLeafSetupCli } from '../src/doctor-setup.ts';
import { InProcessKernelBridge } from '../src/in-process-bridge.ts';
import { runLeafPolicyCli } from '../src/leaf-policy.ts';
import {
  DEFAULT_INLINE_DISCOVERY_DELAY_MS,
  buildEnrichedLocalInlinePath,
  buildLocalInlineEnv,
  isAddrInUse,
  materializeDesktopBundledSkillsDir,
  startGatewayWithPortProbe,
  startLocalInlineStack,
  syncBundledSkillsToDataDir,
} from '../src/local-inline.ts';
import { startLeafStack } from '../src/up.ts';
import { waitForCondition } from './helpers/async.ts';
import { installAuthenticatedCli } from './helpers/authenticated-cli.ts';
import { cleanCtxTestEnv, makeIsolatedHomeEnv } from './helpers/clean-ctx-env.ts';
import { startCtxKernel } from './helpers/kernel.ts';
import { createOfflineFetch } from './helpers/stubs.ts';

function createInlineFixture(
  t: TestContext,
  opts: { prefix: string; runnerCount?: number; extraEnv?: Record<string, string>; dataSubdir?: string; fastSqlite?: boolean } = { prefix: 'leaf-inline-' },
) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), opts.prefix));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dataDir = opts.dataSubdir ? path.join(home, opts.dataSubdir) : home;
  const env: Record<string, string> = {
    HOME: home,
    LEAF_MODEL_PROVIDER: 'mock',
    ...(opts.fastSqlite !== false ? { LEAF_TEST_FAST_SQLITE: '1' } : {}),
    LEAF_SKIP_CLI_AUTH_PROBE: '1',
    PATH: path.dirname(process.execPath),
    ...opts.extraEnv,
  };
  const config = loadLeafUpConfig(
    { mode: 'local', processModel: 'inline', dataDir, gatewayPort: 0, runnerCount: opts.runnerCount ?? 1 },
    env,
  );
  return { home, dataDir, env, config };
}

function installCodexStub(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const win = process.platform === 'win32';
  const binary = path.join(dir, win ? 'leaf-test-codex.cmd' : 'leaf-test-codex');
  fs.writeFileSync(binary, win ? '@echo ok\r\n' : '#!/bin/sh\necho ok\n', { mode: 0o755 });
  return fs.realpathSync(binary);
}

describe('local inline stack startup, live-sync, and env hydration contracts', () => {
  it('persists desktop autopilot across restart and forwards one-shot requests through the inline bridge', async t => {
    // Leave the one-shot event pending so a fast mock turn cannot consume it before the assertions.
    const { home, config, env } = createInlineFixture(t, { prefix: 'leaf-auto-', extraEnv: { LEAF_RUNNER_AUTO_DISPATCH: '0' } });
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ onboardingCompleted: true }));
    let stack = await startLocalInlineStack(config, env, true);
    const mode = async (action?: string) => {
      const res = await fetch(stack.ready.gateway.url + '/api/autopilot', action ? {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action }),
      } : {});
      const body = await res.json() as { mode: string; autopilotUntil: number | null; inboxSeq?: number };
      assert.equal(res.status, 200, JSON.stringify(body));
      return body;
    };
    try {
      assert.equal((await mode()).mode, 'daily');
      const timed = await mode('2h');
      assert.equal(timed.mode, 'timed');
      assert.ok(timed.autopilotUntil && timed.autopilotUntil > Date.now());
      await stack.stop();
      stack = await startLocalInlineStack(config, env, true);
      assert.equal((await mode()).autopilotUntil, timed.autopilotUntil);
      assert.equal((await mode('stop')).mode, 'daily');
      const once = await mode('once');
      assert.equal(once.mode, 'once');
      assert.ok(once.inboxSeq);
      assert.deepEqual(await mode(), once);
      assert.equal((await mode('stop')).mode, 'daily');
      assert.equal((await mode()).mode, 'daily');
    } finally {
      await stack.stop();
    }
  });

  it('warms only authorized installed catalogs after ready with a sanitized environment and reuses fresh probes', async t => {
    const { home, env, config } = createInlineFixture(t, { prefix: 'leaf-warm-', runnerCount: 0 });
    delete env.LEAF_MODEL_PROVIDER;
    delete env.LEAF_SKIP_CLI_AUTH_PROBE;
    env.OPENAI_API_KEY = 'host-secret';
    env.LEAF_TEST_SECRET = 'secret';
    env.PATH = home;
    installAuthenticatedCli(home, 'codex');
    const binaryPath = path.join(home, process.platform === 'win32' ? 'codex.cmd' : 'codex');
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({
      'desktop.imports': { codingCliIds: ['cli-codex', 'cli-pi'] },
    }));
    const calls: string[] = [];
    const received = Promise.withResolvers<NodeJS.ProcessEnv>();
    const release = Promise.withResolvers<void>();
    for (let pass = 0; pass < 2; pass++) {
      const stack = await startLocalInlineStack(config, env, true, {
        hydrate: async () => env,
        probe: async () => ({
          harnesses: [
            { found: true, name: 'codex', path: binaryPath },
            { found: true, name: 'claude', path: binaryPath },
            { found: false, name: 'pi', path: null },
          ],
          missingPi: false,
        }),
        probeCliModels: async req => {
          calls.push(req.cliId);
          received.resolve(req.env!);
          await release.promise;
          return { authState: 'authenticated', source: 'live', defaultModel: 'gpt-5.4',
            models: [{ id: 'gpt-5.4', source: 'live', effortLevels: ['high', 'max'] }] };
        },
      });
      try {
        if (!pass) {
          assert.equal(calls.length, 0);
          const probeEnv = await received.promise;
          // Local unsandboxed mode preserves ambient developer provider keys while stripping LEAF_* secrets.
          assert.equal(probeEnv.OPENAI_API_KEY, 'host-secret');
          assert.equal(probeEnv.LEAF_TEST_SECRET, undefined);
          assert.equal((await fetch(stack.ready.gateway.url + '/healthz')).status, 200);
          release.resolve();
        }
        await stack.discoveryDone;
        assert.deepEqual(calls, ['cli-codex']);
        const entry = readCliProbeDiskCache<{ defaultModel: string }>({
          cliId: 'cli-codex', cwd: home, binaryPath, env: { ...env, LEAF_DATA_DIR: home },
        }).entry;
        assert.equal(entry?.data.defaultModel, 'gpt-5.4');
      } finally {
        release.resolve();
        await stack.stop();
      }
    }
  });

  it('serves ready and bootstrap before shell, then discovers shell-only tools on the first scan', { timeout: 15000 }, async (t) => {
    const { config, env } = createInlineFixture(t, { prefix: 'leaf-i4380-' });
    const shell = Promise.withResolvers<NodeJS.ProcessEnv>();
    const binary = path.join(env.HOME, process.platform === 'win32' ? 'codex.cmd' : 'codex');
    fs.writeFileSync(binary, '', { mode: 0o755 });
    let calls = 0;
    const stack = await startLocalInlineStack(config, env, true, {
      hydrate: () => { calls++; return shell.promise; },
    });
    try {
      const { ready } = stack;
      const url = ready.gateway.url;
      assert.equal(JSON.parse(JSON.stringify(ready)).event, 'leaf.ready');
      assert.equal(ready.discoveryStatus, 'pending');
      assert.equal(ready.runners.length, 0);
      assert.equal(ready.runnerPending, true);
      assert.equal(calls, 0, 'shell provider must not load on the ready path');
      const say = await fetch(url + '/api/say', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'first turn' }),
      });
      assert.equal(say.status, 200);
      const scan = fetch(url + '/api/onboarding/local-tools');
      assert.equal((await fetch(url + '/api/bootstrap')).status, 200);
      shell.resolve({ ...env, PATH: env.HOME + path.delimiter + env.PATH });
      const tools = await (await scan).json() as { codingClis: { binaryPath: string }[] };
      assert.ok(tools.codingClis.some((cli) => cli.binaryPath === fs.realpathSync(binary)));
      await stack.discoveryDone;
      assert.equal(ready.discoveryStatus, 'complete');
      assert.ok(ready.harnesses.some((h) => h.found && h.path === fs.realpathSync(binary)));
      for (;;) {
        const boot = await (await fetch(url + '/api/bootstrap')).json() as {
          recentMessages: { text: string; receipt?: { readerId?: string } }[];
        };
        if (boot.recentMessages.some((msg) => msg.text === 'first turn' && msg.receipt?.readerId === 'root')) break;
        if (t.signal.aborted) throw new Error('first turn timed out');
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      assert.equal(ready.runnerPending, false);
      assert.equal(ready.runners.length, 1);
      assert.equal(calls, 1);
    } finally {
      shell.resolve(env);
      await stack.stop();
    }
  });

  it('keeps HTTP live during slow discovery and falls back on hydration and probe errors', { timeout: 15000 }, async (t) => {
    const { config, env } = createInlineFixture(t, { prefix: 'leaf-i4380-' });
    const started = Promise.withResolvers<NodeJS.ProcessEnv>();
    const probe = Promise.withResolvers<never>();
    const stack = await startLocalInlineStack(config, env, true, {
      hydrate: async () => { throw new Error('shell failed'); },
      probe: (effective) => { started.resolve(effective); return probe.promise; },
    });
    try {
      assert.equal(stack.ready.discoveryStatus, 'pending');
      assert.equal((await started.promise).PATH?.split(path.delimiter)[0], env.PATH);
      assert.equal((await fetch(stack.ready.gateway.url + '/healthz')).status, 200);
      probe.reject(new Error('probe failed'));
      await stack.discoveryDone;
      assert.equal(stack.ready.discoveryStatus, 'failed');
      assert.ok(stack.ready.warnings.some((w) => w.includes('inherited environment')));
      assert.ok(stack.ready.warnings.some((w) => w.includes('leaf doctor')));
      await waitForCondition(() => !stack.ready.runnerPending);
      assert.equal(stack.ready.runners.length, 1);
    } finally {
      await stack.stop();
    }
  });

  it('gives the first console request a turn after fast hydration and starts even without HTTP', async (t) => {
    for (const request of [true, false]) {
      const { config, env, home } = createInlineFixture(t, { prefix: 'leaf-first-http-' });
      env.LEAF_CONSOLE_DIST_DIR = path.join(home, 'console');
      fs.mkdirSync(env.LEAF_CONSOLE_DIST_DIR);
      fs.writeFileSync(path.join(env.LEAF_CONSOLE_DIST_DIR, 'index.html'), '<html>console</html>');
      const stack = await startLocalInlineStack(config, env, true, { hydrate: async () => env });
      try {
        if (request) {
          const res = await fetch(stack.ready.gateway.url + '/');
          await res.text();
          assert.equal(res.status, 200);
          assert.equal(stack.ready.runnerPending, true);
        }
        await waitForCondition(() => !stack.ready.runnerPending);
        assert.equal(stack.ready.runners.length, 1);
      } finally {
        await stack.stop();
      }
    }
  });

  it('never launches a late runner or probe after shutdown', async (t) => {
    const { config, env } = createInlineFixture(t, { prefix: 'leaf-i4380-' });
    const shell = Promise.withResolvers<NodeJS.ProcessEnv>();
    let probed = false;
    const stack = await startLocalInlineStack(config, env, true, {
      hydrate: () => shell.promise,
      probe: async () => { probed = true; throw new Error(); },
    });
    await stack.stop();
    shell.resolve(env);
    await stack.discoveryDone;
    assert.equal(probed, false);
    assert.deepEqual(stack.ready.runners, []);
  });

  it('Stop revokes accepted input before the inline runner starts, then accepts new work', { timeout: 15_000 }, async (t) => {
    const { config, env } = createInlineFixture(t, { prefix: 'leaf-i4380-' });
    const shell = Promise.withResolvers<NodeJS.ProcessEnv>();
    const stack = await startLocalInlineStack(config, env, true, { hydrate: () => shell.promise });
    const api = async <T>(route: string, body?: object): Promise<T> => {
      const res = await fetch(stack.ready.gateway.url + '/api/' + route, body && {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
      return res.json() as Promise<T>;
    };
    try {
      const say = (text: string) => api<{ inboxSeq: number }>('say', { text });
      const { inboxSeq } = await say('cancel me');
      assert.equal(stack.ready.runnerPending, true);
      const active = () => api<{ total: number; agents: { id: string; hasQueuedInput?: number }[] }>('agents?activeOnly=1');
      assert.ok((await active()).agents.some((actor) => actor.id === 'root' && actor.hasQueuedInput));
      const stop = await api<{ data: unknown }>('agents/root/interrupt', { text: 'owner_stop' });
      assert.deepEqual(stop.data, { interrupted: false, cancelled: 1, reason: 'cancelled' });
      assert.equal((await active()).total, 0);
      shell.resolve(env);
      await stack.discoveryDone;
      const next = await say('new work');
      const db = new DatabaseSync(config.stateDbPath, { readOnly: true });
      try {
        const attempts = db.prepare('SELECT status FROM turn_attempt_inbox WHERE inbox_seq = ?');
        while (attempts.get(next.inboxSeq)?.status !== 'completed') {
          t.signal.throwIfAborted();
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        assert.equal(attempts.get(inboxSeq), undefined);
        assert.ok(db.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(inboxSeq)?.drained_at);
      } finally {
        db.close();
      }
    } finally {
      shell.resolve(env);
      await stack.stop();
    }
  });

  function createSetupSyncFixture(t: TestContext) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4412-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const dataDir = path.join(home, 'data');
    const workspace = path.join(home, 'work');
    fs.mkdirSync(workspace);
    const env = { HOME: home, PATH: path.join(home, 'bin'), LEAF_MODE: 'local', LEAF_TEST_FAST_SQLITE: '1' };
    installAuthenticatedCli(env.PATH, 'codex');
    async function setup(fetchFn?: ReturnType<typeof createOfflineFetch>, extraArgs: string[] = []) {
      let output = '';
      const code = await runLeafSetupCli([
        '--data-dir', dataDir, '--home', home, '--runtime', 'codex', '--workspace', workspace, '--skip-local-models',
        ...extraArgs,
      ], { env, fetchFn, stdout: (chunk) => { output += chunk; }, stderr: (chunk) => { output += chunk; } });
      assert.equal(code, 0, output);
      return output;
    }
    return { dataDir, env, workspace, setup };
  }

  it('setup updates the running inline root workspace and runtime without restarting', async (t) => {
    const { dataDir, env, workspace, setup } = createSetupSyncFixture(t);
    execFileSync('git', ['init', '-q', workspace]);
    const config = loadLeafUpConfig({ mode: 'local', processModel: 'inline', dataDir, gatewayPort: 0, runnerCount: 0 }, env);
    const stack = await startLocalInlineStack(config, env, true);
    const client = new KernelClient(config.socketPath);
    try {
      await client.connect();
      await client.request({ op: 'actor.patch', actorId: 'root', patch: { model: 'claude-cli/default' } });
      const output = await setup();
      assert.match(output, /running root actor updated live/i);
      const { actors } = await client.request<{ actors: ActorRecord[] }>({ op: 'actor.list', filter: { kind: 'root' } });
      const root = actors.find((actor) => actor.id === 'root');
      assert.equal(root?.workDir, workspace);
      assert.equal(root?.model, 'codex-cli/default');

      const store = new ReadOnlyLocalStore({ dbPath: config.stateDbPath, tracesDir: config.tracesDir });
      try {
        const actor = { id: 'child', kind: 'worker', issueId: 'I1', parentId: 'root', projectId: null } as const;
        const dir = provisionActorIssueDeliverablesDir({ actor, store, env });
        assert.ok(dir && fs.statSync(dir).isDirectory());
        assert.equal(execFileSync('git', ['-C', workspace, 'status', '--porcelain']).toString(), '');
        assert.equal(fs.existsSync(path.join(workspace, 'deliverables')), false);
      } finally {
        store.close();
      }

      // A scoped runtime wins over rootRuntime. Keep it intact and report partial application.
      fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ 'runtimeMode::root': 'claude-cli' }));
      await client.request({ op: 'actor.patch', actorId: 'root', patch: { model: 'claude-cli/default', workDir: dataDir } });
      const partial = await setup();
      assert.match(partial, /RESTART REQUIRED/);
      assert.doesNotMatch(partial, /CONFIGURED & READY|updated live/);
      const after = await client.request<{ actors: ActorRecord[] }>({ op: 'actor.list', filter: { kind: 'root' } });
      const preserved = after.actors.find((actor) => actor.id === 'root');
      assert.equal(preserved?.workDir, workspace);
      assert.equal(preserved?.model, 'claude-cli/default');
    } finally {
      await client.close();
      await stack.stop();
    }
  });

  it('setup reports saved settings and restart instructions when only the local gateway responds', async (t) => {
    const { setup, dataDir, workspace } = createSetupSyncFixture(t);
    const output = await setup(
      createOfflineFetch({ 'http://127.0.0.1:3140/healthz': { status: 200, body: { ok: true } } }),
      ['--gateway-url', 'http://127.0.0.1:3140'],
    );
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8')).workspaceDir, workspace);
    assert.match(output, /saved to disk.*restart `leaf up` or Leaf Desktop/i);
    assert.doesNotMatch(output, /CONFIGURED & READY|updated live/);
  });

  it('setup keeps the normal readiness output when offline', async (t) => {
    const output = await createSetupSyncFixture(t).setup(createOfflineFetch());
    assert.match(output, /CONFIGURED & READY/);
    assert.match(output, /Local Gateway: Not running/);
    assert.doesNotMatch(output, /restart|updated live/i);
  });

  it('an existing Runner driver finds a CLI installed into a new standard directory', async (t) => {
    const { env, config } = createInlineFixture(t, {
      prefix: 'leaf-i4591-',
      extraEnv: { LEAF_SCAN_SKIP_SYSTEM_DIRS: '1', LEAF_CODEX_BIN: 'leaf-test-codex' },
    });
    env.USERPROFILE = env.HOME;
    const inline = buildLocalInlineEnv(config, env);
    const driver = createRunnerHarnessRegistry(inline).get('codex')!;
    assert.equal((await driver.probe({})).available, false);
    const dir = path.join(env.HOME, '.gemini', 'bin');
    const binary = installCodexStub(dir);
    assert.equal((await driver.probe({})).binPath, binary);
    if (process.platform !== 'win32') {
      fs.unlinkSync(binary);
      const versioned = installCodexStub(path.join(env.HOME, '.nvm', 'versions', 'node', 'v24.0.0', 'bin'));
      assert.equal((await driver.probe({})).binPath, versioned);
    }
  });

  it('a timed-out login shell recovers for Gateway and Runner, and unsubscribes on stop', { timeout: 15000 }, async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] POSIX background shell retry');
    const { env, config } = createInlineFixture(t, {
      prefix: 'leaf-i4591-',
      fastSqlite: false,
      extraEnv: { LEAF_SCAN_SKIP_SYSTEM_DIRS: '1', LEAF_CODEX_BIN: 'leaf-test-codex' },
    });
    env.USERPROFILE = env.HOME;
    const dir = path.join(env.HOME, 'profile-only');
    const binary = installCodexStub(dir);
    fs.copyFileSync(binary, path.join(dir, 'codex'));
    const retry = Promise.withResolvers<Record<string, string>>();
    const recovered = Promise.withResolvers<void>();
    let inline!: NodeJS.ProcessEnv;
    let attempts = 0;
    const stack = await startLocalInlineStack(config, env, true, {
      hydrate: (base, options) => hydrateProcessEnvIfNeeded(base, {
        ...options,
        timeoutMs: 60, bypassCache: true,
        posixShellCapture: () => (++attempts === 1 ? new Promise<null>(() => {}) : retry.promise),
        launchctlPathProbe: async () => null,
        backgroundRetry: { delayMs: 10, maxAttempts: 1, onHydrated: () => recovered.resolve() },
      }),
      probe: async (shared) => {
        inline = shared;
        return { harnesses: [], missingPi: false };
      },
    });
    t.after(() => stack.stop());
    await stack.discoveryDone;
    const driver = createRunnerHarnessRegistry(inline).get('codex')!;
    assert.equal((await driver.probe({})).available, false);
    retry.resolve({ PATH: dir, CODEX_HOME: dir, LEAF_ROOT_TOKEN: 'forbidden' });
    await recovered.promise;
    assert.equal(inline.CODEX_HOME, dir);
    assert.notEqual(inline.LEAF_ROOT_TOKEN, 'forbidden');
    assert.equal((await driver.probe({})).binPath, binary);
    const tools = await (await fetch(stack.ready.gateway.url + '/api/onboarding/local-tools')).json();
    assert.ok(tools.codingClis.some((cli: { binaryPath: string }) => cli.binaryPath === fs.realpathSync(path.join(dir, 'codex'))));
    await stack.stop();
    const done = Promise.withResolvers<void>();
    let first = true;
    await hydrateUserEnvironment({
      baseEnv: env, bypassCache: true,
      posixShellCapture: async () => {
        if (!first) return { PATH: '/after-stop', CODEX_HOME: '/after-stop' };
        first = false;
        return null;
      },
      launchctlPathProbe: async () => null,
      backgroundRetry: { delayMs: 10, maxAttempts: 1, onHydrated: () => done.resolve() },
    });
    await done.promise;
    assert.equal(inline.CODEX_HOME, dir);
  });

  it('Mac P0-3: appends bundled Node 24 at the end of PATH after standard CLI dirs when LEAF_NODE_SOURCE=bundled', () => {
    const bundledBin = '/Applications/Leaf.app/Contents/Resources/runtime/node/bin';
    const bundledNode = `${bundledBin}/node`;

    // Even when bundledBin is already present in baseEnv.PATH, LEAF_NODE_SOURCE=bundled moves it to the end
    const macPath = buildEnrichedLocalInlinePath(
      {
        HOME: '/Users/ada',
        PATH: `/usr/bin:/bin:${bundledBin}`,
        LEAF_NODE_SOURCE: 'bundled',
      },
      {
        platform: 'darwin',
        homeDir: '/Users/ada',
        nodeExecPath: bundledNode,
        includeSystemDirs: true,
      },
    );
    const macParts = macPath.split(':');
    const bundledIdx = macParts.indexOf(bundledBin);
    const homebrewIdx = macParts.indexOf('/opt/homebrew/bin');
    const localBinIdx = macParts.indexOf('/Users/ada/.local/bin');
    assert.equal(bundledIdx, macParts.length - 1, 'bundled Node 24 must be placed at the very end of PATH');
    assert.ok(homebrewIdx >= 0 && homebrewIdx < bundledIdx, 'Homebrew must outrank bundled Node 24');
    assert.ok(localBinIdx >= 0 && localBinIdx < bundledIdx, '~/.local/bin must outrank bundled Node 24');

    // Also recognizes /resources/runtime/node/ path even without LEAF_NODE_SOURCE
    const byPathOnly = buildEnrichedLocalInlinePath(
      { HOME: '/Users/ada', PATH: '/usr/bin:/bin' },
      { platform: 'darwin', homeDir: '/Users/ada', nodeExecPath: bundledNode, includeSystemDirs: true },
    ).split(':');
    assert.equal(byPathOnly[byPathOnly.length - 1], bundledBin);

    // Non-bundled system Node remains ahead of standard fallback CLI dirs
    const systemNodeDir = '/custom/node24/bin';
    const systemParts = buildEnrichedLocalInlinePath(
      { HOME: '/Users/ada', PATH: '/usr/bin:/bin', LEAF_NODE_SOURCE: 'system' },
      { platform: 'darwin', homeDir: '/Users/ada', nodeExecPath: `${systemNodeDir}/node`, includeSystemDirs: true },
    ).split(':');
    assert.ok(
      systemParts.indexOf(systemNodeDir) < systemParts.indexOf('/opt/homebrew/bin'),
      'system Node should remain before fallback CLI dirs',
    );
  });

  it('static import of local-inline.ts never loads packages/execd, local-worktree-gc, or local-lifecycle', { timeout: 15_000 }, async () => {
    const execFile = promisify(execFileCb);
    const localInlineUrl = new URL('../src/local-inline.ts', import.meta.url).href;
    const probeScript = [
      'import module from "node:module";',
      'const forbidden = [];',
      'module.registerHooks({',
      '  resolve(specifier, context, nextResolve) {',
      '    const res = nextResolve(specifier, context);',
      '    if (res.url.includes("/execd/") || res.url.includes("local-worktree-gc") || res.url.includes("local-lifecycle")) {',
      '      forbidden.push(res.url);',
      '    }',
      '    return res;',
      '  },',
      '});',
      `await import(${JSON.stringify(localInlineUrl)});`,
      'process.stdout.write(JSON.stringify(forbidden));',
    ].join('\n');
    const { stdout } = await execFile(process.execPath, ['--input-type=module', '-e', probeScript], {
      cwd: path.dirname(fileURLToPath(import.meta.url)),
      timeout: 10_000,
    });
    assert.deepEqual(JSON.parse(stdout), [], 'local-inline.ts cold-start graph must not statically load execd or worktree-gc');
  });

  it('Windows local-inline hydration with identical Path preserves system32/PowerShell through buildLocalInlineEnv and resolveShellCommand', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4640-inline-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const psDir = path.join(tmp, 'WindowsPowerShell', 'v1.0');
    fs.mkdirSync(psDir, { recursive: true });
    const psExe = path.join(psDir, 'powershell.exe');
    fs.writeFileSync(psExe, '');

    const winBasePath = [
      'C:\\Users\\leaf\\AppData\\Local\\Leaf Agent\\resources\\runtime\\bin',
      'C:\\WINDOWS\\system32',
      'C:\\WINDOWS',
      psDir,
    ].join(';');

    const baseEnv: NodeJS.ProcessEnv = {
      Path: winBasePath,
      USERPROFILE: 'C:\\Users\\leaf',
      APPDATA: 'C:\\Users\\leaf\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\leaf\\AppData\\Local',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      LEAF_NODE_SOURCE: 'bundled',
    };
    const config = loadLeafUpConfig({ mode: 'local', processModel: 'inline', dataDir: tmp, gatewayPort: 0, runnerCount: 0 }, baseEnv);

    // Simulate post-boot hydration returning identical PATH as inherited `Path`
    const hydrated = mergeHydratedEnvironment(baseEnv, { PATH: winBasePath }, 'win32').env;
    const inlineEnv = buildLocalInlineEnv(config, hydrated, {
      platform: 'win32',
      runtimeBinDir: 'C:\\Users\\leaf\\AppData\\Local\\Leaf Agent\\resources\\runtime\\bin',
      nodeExecPath: 'C:\\Users\\leaf\\AppData\\Local\\Leaf Agent\\resources\\runtime\\node\\node.exe',
    });

    assert.equal('Path' in inlineEnv, false, 'inlineEnv must not carry duplicate Path key on win32');
    const parts = (inlineEnv.PATH ?? '').split(';');
    assert.ok(parts.includes('C:\\WINDOWS\\system32'), 'C:\\WINDOWS\\system32 must survive hydration');
    assert.ok(parts.includes('C:\\WINDOWS'), 'C:\\WINDOWS must survive hydration');
    assert.ok(parts.includes(psDir), 'PowerShell directory must survive hydration');
    assert.equal(
      parts[parts.length - 1],
      'C:\\Users\\leaf\\AppData\\Local\\Leaf Agent\\resources\\runtime\\node',
      'bundled node dir stays at the end as fallback',
    );

    const shell = resolveShellCommand('Get-Location', { platform: 'win32', env: inlineEnv });
    assert.equal(shell.bin, fs.realpathSync(psExe), 'resolveShellCommand must find powershell.exe instead of falling back to cmd.exe');
  });
});

it('reaps foreground bash before inline recovery after SIGKILL', {
  skip: process.platform !== 'linux', timeout: 20000,
}, async (t) => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { isProcessAlive } = await import('../../platform/src/index.ts');
  const { home, config, env } = createInlineFixture(t, { prefix: 'leaf-fg-', runnerCount: 0 });
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { startLocalInlineStack, buildLocalInlineEnv } from './src/local-inline.ts';
    import { createSandboxDriver } from '../execd/src/index.ts';
    import { executeBuiltinTool } from '../runner/src/index.ts';
    const config = ${JSON.stringify(config)};
    const base = ${JSON.stringify(env)};
    await startLocalInlineStack(config, base, true);
    const env = buildLocalInlineEnv(config, base);
    const sandbox = createSandboxDriver({ env });
    const result = await executeBuiltinTool('bash', {
      command: '/bin/sleep 15 & sleeper=$!; echo $$ $sleeper > launched; wait "$sleeper"; echo old > report.txt',
    }, {
      env, sandbox, worktreeRoot: base.HOME, writeScope: ['.'],
      actorKind: 'root', actorId: 'agent1', useWorkerCapabilityProxy: false,
    });
    throw new Error(JSON.stringify(result));
  `], { cwd: fileURLToPath(new URL('..', import.meta.url)), env, stdio: ['ignore', 'ignore', 'inherit'] });
  const exited = once(child, 'exit');
  t.after(() => { child.kill('SIGKILL'); });
  const launched = path.join(home, 'launched');
  await waitForCondition(() => child.exitCode !== null ||
    (fs.existsSync(launched) && /^\d+ \d+\n$/.test(fs.readFileSync(launched, 'utf8'))),
    10_000, 20, 'foreground shell and child PIDs');
  const [pid, sleeper] = fs.readFileSync(launched, 'utf8').trim().split(' ').map(Number);
  assert.ok(pid && pid > 1);
  assert.ok(sleeper && sleeper > 1 && isProcessAlive(sleeper));
  child.kill('SIGKILL');
  assert.equal((await exited)[1], 'SIGKILL');
  assert.ok(isProcessAlive(pid));
  const stack = await startLocalInlineStack(config, env, true);
  t.after(() => stack.stop());
  assert.equal(isProcessAlive(pid), false);
  assert.deepEqual(fs.readdirSync(path.join(home, 'run', 'foreground')), []);
  const report = path.join(home, 'report.txt');
  fs.writeFileSync(report, 'recovered');
  // Neither the shell nor the child it was waiting for can resume the old write.
  await waitForCondition(() => !isProcessAlive(sleeper), 3000, 10, 'foreground child reaped');
  assert.equal(isProcessAlive(pid), false);
  assert.equal(fs.readFileSync(report, 'utf8'), 'recovered');
});

it('isolated inline shell keeps its own ctx route and refuses a missing Codex binding', async t => {
  const { loadCtxEnv } = await import('../src/ctx/env.ts');
  const { home, dataDir, config, env } = createInlineFixture(t, {
    prefix: 'leaf-isolated-ctx-', dataSubdir: 'isolated', runnerCount: 0,
    extraEnv: {
      LEAF_ISOLATED_INSTANCE: '1', LEAF_CTX_PROXY_SOCK: '/daily/proxy.sock',
      LEAF_STATE_DB: '/daily/state.db', LEAF_KERNEL_SOCK: '/daily/kernel.sock',
      LEAF_GATEWAY_URL: 'http://127.0.0.1:17820',
    },
  });
  const runtimeBinDir = path.join(home, 'runtime', 'bin');
  const inline = buildLocalInlineEnv(config, env, { runtimeBinDir });
  assert.equal(inline.PATH?.split(path.delimiter)[0], runtimeBinDir);
  const shell = { ...inline, CODEX_THREAD_ID: 'fixture' };
  assert.equal(inline.LEAF_GATEWAY_URL, undefined);
  assert.equal(inline.LEAF_CTX_PROXY_SOCK, undefined);
  assert.equal(loadCtxEnv(shell).stateDbPath, path.join(dataDir, 'state.db'));
  assert.equal(loadCtxEnv(shell).socketPath, config.socketPath);
  assert.throws(() => loadCtxEnv({ ...shell, LEAF_KERNEL_SOCK: env.LEAF_KERNEL_SOCK }), /Conflicting Leaf/);
  assert.throws(() => loadCtxEnv({ ...shell, LEAF_STATE_DB: env.LEAF_STATE_DB }), /Conflicting Leaf/);
  const bare = { HOME: home, USERPROFILE: home };
  assert.notEqual(loadCtxEnv(bare).socketPath, config.socketPath);
  assert.throws(() => loadCtxEnv({ ...bare, LEAF_ISOLATED_INSTANCE: '1' }), /Missing Leaf instance routing/);
  const { runCtxMain } = await import('../src/ctx/index.ts');
  const lost = await runCtxMain(['post', '--to', 'root', '-m', 'fixture'], {
    env: { ...bare, CODEX_THREAD_ID: 'fixture' }, cwd: home,
  });
  assert.notEqual(lost.exitCode, 0);
  assert.match(lost.stderr, /Missing Leaf instance routing/);

  const stack = await startLocalInlineStack(config, env, true);
  try {
    const { gateway, kernel } = stack.ready;
    assert.equal(gateway.pid, process.pid);
    assert.equal(kernel.pid, process.pid);
    assert.equal(kernel.stateDbPath, path.join(dataDir, 'state.db'));
    assert.equal(kernel.socketPath, config.socketPath);
    assert.match(gateway.url, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
    const boot = await (await fetch(gateway.url + '/api/bootstrap')).json() as { actors: ActorRecord[] };
    const onboarding = await (await fetch(gateway.url + '/api/onboarding/status')).json() as { suggestedWorkspaceDir: string };
    const workspace = path.join(dataDir, 'workspace');
    assert.equal(onboarding.suggestedWorkspaceDir, workspace);
    assert.equal(boot.actors.find(a => a.id === 'root')?.workDir, fs.realpathSync(workspace));
    assert.equal(fs.existsSync(path.join(home, 'LeafAgent')), false);
  } finally {
    await stack.stop();
  }
});

describe('local-inline fetch proxy hot-reload and Windows non-privileged EACCES port fallback', () => {
  it('isAddrInUse treats Windows non-privileged (>=1024) EACCES as port-in-use without masking privileged or POSIX EACCES', () => {
    const eaddrinuse = Object.assign(new Error('in use'), { code: 'EADDRINUSE' });
    const eacces = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const eperm = Object.assign(new Error('eperm'), { code: 'EPERM' });

    assert.equal(isAddrInUse(eaddrinuse, 17820, 'linux'), true);
    assert.equal(isAddrInUse(eaddrinuse, 80, 'win32'), true);

    assert.equal(isAddrInUse(eacces, 1024, 'win32'), true);
    assert.equal(isAddrInUse(eacces, 17820, 'win32'), true);
    assert.equal(isAddrInUse(eacces, 1023, 'win32'), false);
    assert.equal(isAddrInUse(eacces, 443, 'win32'), false);
    assert.equal(isAddrInUse(eacces, 0, 'win32'), false);

    assert.equal(isAddrInUse(eacces, 17820, 'linux'), false);
    assert.equal(isAddrInUse(eacces, 17820, 'darwin'), false);
    assert.equal(isAddrInUse(eperm, 17820, 'win32'), false);
    assert.equal(isAddrInUse(null, 17820, 'win32'), false);
  });

  it('startGatewayWithPortProbe advances past Windows EACCES on non-privileged ports and stops on privileged/POSIX EACCES', async (t) => {
    const { config, env } = createInlineFixture(t, { prefix: 'leaf-win-port-' });
    const baseCfg = { ...config, gatewayPort: 17820 };
    const fakeBridge = {} as Parameters<typeof startGatewayWithPortProbe>[0]['bridge'];
    const fakeServer = { address: () => ({ host: '127.0.0.1', port: 17822, url: 'http://127.0.0.1:17822' }) } as unknown as Awaited<
      ReturnType<typeof startGatewayWithPortProbe>
    >;

    // 1. Windows: 17820 EACCES (Hyper-V excluded range) -> 17821 EADDRINUSE -> 17822 succeeds
    const probedWin: number[] = [];
    const srv = await startGatewayWithPortProbe({
      config: baseCfg,
      bridge: fakeBridge,
      explicitPort: false,
      env,
      environmentReady: Promise.resolve(),
      platform: 'win32',
      startGatewayImpl: async (opts) => {
        assert.ok(opts?.bridge === fakeBridge);
        probedWin.push(opts.port ?? -1);
        if (opts.port === 17820) throw Object.assign(new Error('listen EACCES'), { code: 'EACCES' });
        if (opts.port === 17821) throw Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' });
        return fakeServer;
      },
    });
    assert.equal(srv, fakeServer);
    assert.deepEqual(probedWin, [17820, 17821, 17822]);

    // 2. Windows: all preferred ports 17820..17829 EACCES -> falls back to ephemeral port 0
    const probedAll: number[] = [];
    await startGatewayWithPortProbe({
      config: baseCfg,
      bridge: fakeBridge,
      explicitPort: false,
      env,
      environmentReady: Promise.resolve(),
      platform: 'win32',
      startGatewayImpl: async (opts) => {
        assert.ok(opts?.bridge === fakeBridge);
        probedAll.push(opts.port ?? -1);
        if (opts.port !== 0) throw Object.assign(new Error('listen EACCES'), { code: 'EACCES' });
        return fakeServer;
      },
    });
    assert.deepEqual(probedAll, [17820, 17821, 17822, 17823, 17824, 17825, 17826, 17827, 17828, 17829, 0]);

    // 3. Windows privileged port (< 1024): EACCES must NOT silently probe port 444
    const probedPriv: number[] = [];
    await assert.rejects(
      () =>
        startGatewayWithPortProbe({
          config: { ...baseCfg, gatewayPort: 443 },
          bridge: fakeBridge,
          explicitPort: false,
          env,
          environmentReady: Promise.resolve(),
          platform: 'win32',
          startGatewayImpl: async (opts) => {
            assert.ok(opts?.bridge === fakeBridge);
            probedPriv.push(opts.port ?? -1);
            throw Object.assign(new Error('listen EACCES'), { code: 'EACCES' });
          },
        }),
      (err: unknown) => (err as { code?: string }).code === 'EACCES',
    );
    assert.deepEqual(probedPriv, [443]);

    // 4. Linux non-privileged port: EACCES must NOT advance
    const probedLinux: number[] = [];
    await assert.rejects(
      () =>
        startGatewayWithPortProbe({
          config: baseCfg,
          bridge: fakeBridge,
          explicitPort: false,
          env,
          environmentReady: Promise.resolve(),
          platform: 'linux',
          startGatewayImpl: async (opts) => {
            assert.ok(opts?.bridge === fakeBridge);
            probedLinux.push(opts.port ?? -1);
            throw Object.assign(new Error('listen EACCES'), { code: 'EACCES' });
          },
        }),
      (err: unknown) => (err as { code?: string }).code === 'EACCES',
    );
    assert.deepEqual(probedLinux, [17820]);
  });

  it('startLocalInlineStack hot-reloads global fetch proxy on startup and login-shell hydration while keeping loopback direct', async (t) => {
    const http = await import('node:http');
    const { applyGlobalFetchProxyFromEnv, resetGlobalFetchProxyStateForTests } = await import('../../platform/src/index.ts');
    const proxyHits: string[] = [];
    const proxy = http.createServer((req, res) => {
      proxyHits.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('inline-proxy-ok');
    });
    const proxyPort = await new Promise<number>((resolve, reject) => {
      proxy.once('error', reject);
      proxy.listen(0, '127.0.0.1', () => {
        const addr = proxy.address();
        if (!addr || typeof addr === 'string') return reject(new Error('Expected TCP address'));
        resolve(addr.port);
      });
    });

    const { config, env } = createInlineFixture(t, { prefix: 'leaf-inline-proxy-', runnerCount: 0 });
    const inlineWithProxy = buildLocalInlineEnv(config, { ...env, HTTP_PROXY: `http://127.0.0.1:${proxyPort}` });
    assert.equal(inlineWithProxy.NO_PROXY, '127.0.0.1,localhost,::1');
    assert.equal(inlineWithProxy.no_proxy, '127.0.0.1,localhost,::1');

    const proxyApplies: Array<{ httpProxy?: string; noProxy?: string }> = [];
    resetGlobalFetchProxyStateForTests();
    t.after(async () => {
      await applyGlobalFetchProxyFromEnv({}, { force: true, syncProcessEnv: false });
      resetGlobalFetchProxyStateForTests();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    });

    const stack = await startLocalInlineStack(config, env, true, {
      hydrate: async (base) => ({
        ...base,
        HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
        NO_PROXY: 'corp.internal',
      }),
      probe: async () => ({ harnesses: [], missingPi: false }),
      applyFetchProxy: async (sourceEnv, opts) => {
        const result = await applyGlobalFetchProxyFromEnv(sourceEnv, { ...opts, syncProcessEnv: false });
        proxyApplies.push({ httpProxy: result.config.httpProxy, noProxy: result.config.noProxy });
        return result;
      },
    });
    try {
      await stack.discoveryDone;
      assert.ok(proxyApplies.length >= 2, `expected startup + hydration proxy apply, got ${proxyApplies.length}`);
      assert.equal(proxyApplies.at(-1)?.httpProxy, `http://127.0.0.1:${proxyPort}`);
      assert.equal(proxyApplies.at(-1)?.noProxy, 'corp.internal,127.0.0.1,localhost,::1');

      // External request goes through hydrated proxy
      const extRes = await fetch('http://example.invalid/check-update');
      assert.equal(await extRes.text(), 'inline-proxy-ok');
      assert.deepEqual(proxyHits, ['http://example.invalid/check-update']);

      // Loopback Gateway request bypasses proxy directly
      const healthRes = await fetch(`${stack.ready.gateway.url}/healthz`);
      assert.equal(healthRes.status, 200);
      assert.equal(proxyHits.length, 1);
    } finally {
      await stack.stop();
    }
  });
});

it('inline boot reports a foreground unlink failure and clears the next stale marker', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const { home, config, env } = createInlineFixture(t, { prefix: 'leaf-fg-retry-', runnerCount: 0 });
  const dir = path.join(home, 'run', 'foreground');
  const stale = (pid: number) => path.join(dir, `${pid}.10.00000000-0000-0000-0000-000000000000`);
  fs.mkdirSync(stale(101), { recursive: true }); // unlink fails with EISDIR even under root.
  fs.writeFileSync(stale(102), '');
  const stack = await startLocalInlineStack(config, env, true);
  t.after(() => stack.stop());
  assert.equal((await fetch(stack.ready.gateway.url + '/healthz')).status, 200);
  const warning = stack.ready.warnings.find((line) => line.includes('execd.foreground_groups.reap_failed'));
  assert.ok(warning);
  const entry = JSON.parse(warning);
  assert.equal(entry.pid, 101);
  assert.equal(entry.phase, 'unlink');
  assert.match(entry.error, /EISDIR/);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(stale(101))]);
});

describe('Desktop bundled skills materialization across macOS/Windows/Linux', () => {
  it('materializes bundled skills from space/parentheses app bundles into <dataDir>/bundled-skills, excludes private files, prunes upgrades, survives hydration, and serves Linux XDG ~/.local/share/leaf', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4971-skills-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // Simulate macOS `/Applications/Leaf Agent.app/Contents/Resources/resources/runtime` (with space!)
    const macRuntimeRoot = path.join(tmp, 'Applications', 'Leaf Agent.app', 'Contents', 'Resources', 'resources', 'runtime');
    const macSkillsSrc = path.join(macRuntimeRoot, 'skills');
    const macConsoleDist = path.join(macRuntimeRoot, 'apps', 'console', 'dist');
    fs.mkdirSync(macConsoleDist, { recursive: true });
    fs.writeFileSync(path.join(macConsoleDist, 'index.html'), '<!doctype html>');
    for (const [skill, desc] of [['compact', 'Compact context'], ['discovery', 'Run discovery'], ['issue', 'Manage issues'], ['desktop-probe', 'Bundled desktop probe']] as const) {
      fs.mkdirSync(path.join(macSkillsSrc, skill), { recursive: true });
      fs.writeFileSync(
        path.join(macSkillsSrc, skill, 'SKILL.md'),
        `---\nname: ${skill}\ndescription: ${desc}\n---\n# ${skill}\n`,
      );
    }
    fs.writeFileSync(path.join(macSkillsSrc, 'discovery', 'worker-guide.md'), '# Worker Guide\n');
    // Even if dev source contains `.optional/host-ops` or `discovery/examples.md`, materialization must exclude them
    fs.mkdirSync(path.join(macSkillsSrc, '.optional', 'host-ops'), { recursive: true });
    fs.writeFileSync(path.join(macSkillsSrc, '.optional', 'host-ops', 'SKILL.md'), '# host-ops\n');
    fs.writeFileSync(path.join(macSkillsSrc, 'discovery', 'examples.md'), '# private taste card\n');

    // Simulate Linux XDG_DATA_HOME = `$HOME/.local/share/leaf` (hidden `.local` segment!)
    const fakeHome = path.join(tmp, 'home-linux-user');
    const xdgDataDir = path.join(fakeHome, '.local', 'share', 'leaf');
    fs.mkdirSync(xdgDataDir, { recursive: true });

    // Pre-seed a stale file in `<dataDir>/bundled-skills` to verify upgrade pruning
    const staleSkillDir = path.join(xdgDataDir, 'bundled-skills', 'retired-skill');
    fs.mkdirSync(staleSkillDir, { recursive: true });
    fs.writeFileSync(path.join(staleSkillDir, 'SKILL.md'), '# retired\n');

    const desktopBaseEnv: NodeJS.ProcessEnv = {
      HOME: fakeHome,
      LEAF_MODE: 'local',
      LEAF_DATA_DIR: xdgDataDir,
      LEAF_CONSOLE_DIST_DIR: macConsoleDist,
      LEAF_SKILLS_DIR: macSkillsSrc,
      LEAF_DESKTOP_BUILD_SHA: 'testsha123',
      LEAF_MODEL_PROVIDER: 'mock',
      LEAF_TEST_FAST_SQLITE: '1',
      LEAF_SKIP_CLI_AUTH_PROBE: '1',
      PATH: path.dirname(process.execPath),
    };

    // 1. Direct materialization check (including idempotent mtime preservation & stale pruning)
    const mat1 = materializeDesktopBundledSkillsDir(xdgDataDir, desktopBaseEnv);
    const expectedBundledDir = path.join(xdgDataDir, 'bundled-skills');
    assert.equal(mat1.materializedSkillsDir, expectedBundledDir);
    assert.equal(fs.existsSync(path.join(expectedBundledDir, 'discovery', 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(expectedBundledDir, 'discovery', 'worker-guide.md')), true);
    assert.equal(fs.existsSync(path.join(expectedBundledDir, 'discovery', 'examples.md')), false, 'examples.md must never materialize');
    assert.equal(fs.existsSync(path.join(expectedBundledDir, '.optional')), false, '.optional must never materialize');
    assert.equal(fs.existsSync(staleSkillDir), false, 'stale retired skill must be pruned on upgrade');

    const mtimeBefore = fs.statSync(path.join(expectedBundledDir, 'issue', 'SKILL.md')).mtimeMs;
    assert.equal(syncBundledSkillsToDataDir(macSkillsSrc, expectedBundledDir), expectedBundledDir);
    const mtimeAfter = fs.statSync(path.join(expectedBundledDir, 'issue', 'SKILL.md')).mtimeMs;
    assert.equal(mtimeAfter, mtimeBefore, 'unchanged SKILL.md files must not be needlessly rewritten');

    // 2. Explicit custom user LEAF_SKILLS_DIR override is respected untouched
    const customUserSkills = path.join(fakeHome, 'my-custom-skills');
    fs.mkdirSync(customUserSkills, { recursive: true });
    const customMat = materializeDesktopBundledSkillsDir(xdgDataDir, {
      ...desktopBaseEnv,
      LEAF_SKILLS_DIR: customUserSkills,
    });
    assert.equal(customMat.materializedSkillsDir, null);

    // 3. Windows Program Files (x86) path matching & mixed-case Leaf_Skills_Dir replacement
    const winCfg = loadLeafUpConfig(
      { mode: 'local', processModel: 'inline', dataDir: 'C:\\Users\\Ada\\AppData\\Local\\leaf', gatewayPort: 0, runnerCount: 0 },
      { USERPROFILE: 'C:\\Users\\Ada' },
    );
    const winBuilt = buildLocalInlineEnv(
      winCfg,
      {
        USERPROFILE: 'C:\\Users\\Ada',
        Leaf_Skills_Dir: 'C:\\Program Files (x86)\\Leaf Agent\\resources\\runtime\\skills\\',
      },
      {
        platform: 'win32',
        materializedSkillsDir: 'C:\\Users\\Ada\\AppData\\Local\\leaf\\bundled-skills',
        bundledSourceSkillsDir: 'C:\\Program Files (x86)\\Leaf Agent\\resources\\runtime\\skills',
      },
    );
    assert.equal(winBuilt.LEAF_SKILLS_DIR, 'C:\\Users\\Ada\\AppData\\Local\\leaf\\bundled-skills');
    assert.equal('Leaf_Skills_Dir' in winBuilt, false);

    // 4. End-to-end startLocalInlineStack boot + login-shell hydration under ~/.local/share/leaf
    const cfg = loadLeafUpConfig(
      { mode: 'local', processModel: 'inline', dataDir: xdgDataDir, gatewayPort: 0, runnerCount: 0 },
      desktopBaseEnv,
    );
    const stack = await startLocalInlineStack(cfg, desktopBaseEnv, true, {
      hydrate: async (env) => ({ ...env, EXTRA_SHELL_VAR: '1' }),
    });
    try {
      await stack.discoveryDone;
      const healthRes = await fetch(`${stack.ready.gateway.url}/healthz`);
      assert.equal(healthRes.status, 200);
      const discovered = discoverSkills({
        env: { ...desktopBaseEnv, LEAF_SKILLS_DIR: expectedBundledDir },
        workDir: null,
      });
      const names = discovered.map((s) => s.name);
      for (const expected of ['compact', 'discovery', 'issue', 'desktop-probe']) {
        assert.ok(names.includes(expected), `expected materialized skill ${expected}, got ${JSON.stringify(names)}`);
      }
      assert.equal(fs.existsSync(path.join(expectedBundledDir, 'discovery', 'worker-guide.md')), true);
      assert.equal(fs.existsSync(path.join(expectedBundledDir, 'discovery', 'examples.md')), false);
    } finally {
      await stack.stop();
    }
  });
});

for (const mode of ['local', 'server'] as const) {
  it(`${mode} stack resumes held chat explicitly and processes queued input on a model switch`, { timeout: 30_000 }, async (t) => {
    // The Gateway model probe cache is process-global. Reset it before this
    // isolated fixture so a prior stack cannot leak an unsupported Codex
    // observation into the runtime-switch guard.
    clearCliModelsCacheForTests();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5374-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = makeIsolatedHomeEnv(dir, {
      LEAF_TEST_FORCE_DRIVER: 'mock', LEAF_SKIP_CLI_AUTH_PROBE: '1', LEAF_TEST_FAST_SQLITE: '1',
      LEAF_SANDBOX_MODE: 'lightweight', LEAF_CONTAINER_ISOLATED: '1',
    });
    const stack = await startLeafStack({
      mode, dataDir: path.join(dir, 'data'), gatewayHost: '127.0.0.1', gatewayPort: 0, runnerCount: 1, runnerPollMs: 25,
    }, env);
    const { socketPath, authToken } = stack.ready.kernel;
    const client = new KernelClient(socketPath, { authToken });
    const db = new DatabaseSync(stack.ready.kernel.stateDbPath, { readOnly: true });
    const sendJson = async (method: 'POST' | 'PUT', route: string, body: object = {}) => {
      const res = await fetch(stack.ready.gateway.url + route, {
        method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const result = await res.json() as Record<string, unknown>;
      assert.equal(res.status, 200, JSON.stringify(result));
      return result;
    };
    const post = (route: string, body: object = {}) => sendJson('POST', route, body);
    const put = (route: string, body: object = {}) => sendJson('PUT', route, body);
    try {
      assert.equal(stack.ready.gateway.pid === stack.ready.kernel.pid, mode === 'local');
      assert.ok(authToken);
      assert.equal(JSON.stringify(stack.ready).includes(authToken), false);
      await client.connect();
      const root = db.prepare("SELECT status, hold_reason, model FROM actors WHERE id = 'root'");
      await client.request({ op: 'actor.hold', actorId: 'root', holdReason: 'user' });
      await put('/api/settings', { rootRuntime: 'agy', 'model.root': '' });
      assert.equal(root.get()?.hold_reason, 'user');
      assert.partialDeepStrictEqual(await post('/api/actors/root/resume', { resetCircuit: true }), {
        ok: true, resumed: true, previousStatus: 'held', previousHoldReason: 'user', status: 'idle', circuitReset: true,
      });
      assert.partialDeepStrictEqual(await post('/api/actors/root/resume'), { ok: true, resumed: false, status: 'idle' });

      await client.request({ op: 'actor.hold', actorId: 'root', holdReason: 'circuit_breaker' });
      const { inboxSeq } = await post('/api/say', { text: 'queued while held' });
      assert.ok(typeof inboxSeq === 'number');
      const pending = db.prepare("SELECT drained_at FROM inbox WHERE seq = ? AND target_actor_id = 'root'");
      const attempt = db.prepare("SELECT status FROM turn_attempt_inbox WHERE actor_id = 'root' AND inbox_seq = ?");
      assert.equal(pending.get(inboxSeq)?.drained_at, null);
      assert.equal(attempt.get(inboxSeq), undefined);
      await put('/api/settings', { rootRuntime: 'codex', 'model.root': '' });
      const actor = root.get();
      assert.equal(actor?.model, 'codex-cli/default');
      assert.equal(actor?.hold_reason, null);
      await waitForCondition(() => attempt.get(inboxSeq)?.status === 'completed', 10_000, 25, 'queued chat turn');
      assert.ok(pending.get(inboxSeq)?.drained_at);
      assert.ok(db.prepare("SELECT 1 FROM messages_meta WHERE actor_id = 'root' AND role = 'assistant'").get());
    } finally {
      db.close();
      await client.close();
      await stack.stop();
    }
  });
}

describe('leaf up auto-provisions instance HMAC secrets for leaf policy & Secret Vault and aligns ctx status --diag port', () => {
  async function runPolicy(argv: string[], env: NodeJS.ProcessEnv, cwd: string) {
    let stdout = '';
    let stderr = '';
    const exitCode = await runLeafPolicyCli(argv, {
      env,
      cwd,
      stdout: (chunk) => { stdout += chunk; },
      stderr: (chunk) => { stderr += chunk; },
    });
    return { exitCode, stdout, stderr };
  }

  it('local inline leaf up auto-provisions persistent 0600 HMAC secrets, enables leaf policy & Secret Vault out-of-the-box, and ctx status --diag probes local-inline.json port', { timeout: 30_000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4978-local-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const baseEnv = cleanCtxTestEnv({
      HOME: dir,
      LEAF_CONSOLE_DIST_DIR: 'none',
      LEAF_TEST_FAST_SQLITE: '1',
      LEAF_SKIP_CLI_AUTH_PROBE: '1',
      LEAF_MODEL_PROVIDER: 'mock',
    });

    const stack1 = await startLeafStack(
      { mode: 'local', processModel: 'inline', dataDir: dir, gatewayHost: '127.0.0.1', gatewayPort: 0, runnerCount: 0 },
      baseEnv,
    );
    const rootSecretPath = resolveInstanceRootTokenSecretPath(dir);
    let persistedRootSecret = '';
    try {
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(rootSecretPath).mode & 0o777, 0o600);
      }
      persistedRootSecret = fs.readFileSync(rootSecretPath, 'utf8').trim();
      assert.match(persistedRootSecret, /^[0-9a-f]{64}$/);

      // 1. `leaf policy get` & `set` work with zero manually-configured LEAF_ROOT_TOKEN_SECRET
      const cliEnv = cleanCtxTestEnv({
        HOME: dir,
        LEAF_DATA_DIR: dir,
      });
      const policyGet = await runPolicy(['get', '--json'], cliEnv, dir);
      assert.equal(policyGet.exitCode, 0, policyGet.stderr);
      const snap0 = JSON.parse(policyGet.stdout) as { revision: number };
      assert.equal(snap0.revision, 0);

      const policySet = await runPolicy(
        ['set', 'compactAtTokens', '128000', '--expected-revision', '0', '--json'],
        cliEnv,
        dir,
      );
      assert.equal(policySet.exitCode, 0, policySet.stderr);
      assert.equal((JSON.parse(policySet.stdout) as { revision: number }).revision, 1);

      // 2. Proxied session must NEVER read <dataDir>/run/root-token.secret
      const proxiedDeny = await runPolicy(
        ['get', '--json'],
        { ...cliEnv, LEAF_CTX_PROXY_SOCK: stack1.ready.kernel.socketPath },
        dir,
      );
      assert.equal(proxiedDeny.exitCode, 1);
      assert.match(proxiedDeny.stderr, /missing_root_token|FORBIDDEN|restricted to root/i);

      // 3. `ctx status --diag --json` reads actual ephemeral port from local-inline.json (never 8790)
      const diagRes = await runCtxMain(['status', '--diag', '--json'], { env: cliEnv, cwd: dir });
      assert.equal(diagRes.exitCode, 0, diagRes.stderr);
      const diagReport = JSON.parse(diagRes.stdout) as {
        ok: boolean;
        kernel: { available: boolean };
        gateway: { available: boolean; url: string };
      };
      assert.equal(diagReport.ok, true);
      assert.equal(diagReport.kernel.available, true);
      assert.equal(diagReport.gateway.available, true);
      assert.equal(diagReport.gateway.url, `${stack1.ready.gateway.url}/api/diagnostics`);
    } finally {
      await stack1.stop();
    }

    // 4. Restarting on the same dataDir reuses the exact same persisted root HMAC secret
    const stack2 = await startLeafStack(
      { mode: 'local', processModel: 'inline', dataDir: dir, gatewayHost: '127.0.0.1', gatewayPort: 0, runnerCount: 0 },
      baseEnv,
    );
    try {
      assert.equal(fs.readFileSync(rootSecretPath, 'utf8').trim(), persistedRootSecret);
      const policyGet2 = await runPolicy(['get', '--json'], cleanCtxTestEnv({ HOME: dir, LEAF_DATA_DIR: dir }), dir);
      assert.equal(policyGet2.exitCode, 0, policyGet2.stderr);
      assert.equal((JSON.parse(policyGet2.stdout) as { revision: number }).revision, 1);
    } finally {
      await stack2.stop();
    }
  });

  it('server multi-process leaf up auto-provisions root HMAC secret so leaf policy and ctx status --diag succeed out-of-the-box', { timeout: 45_000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4978-server-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const passphrase = 'i4978-server-owner-passphrase';
    const baseEnv = cleanCtxTestEnv({
      HOME: dir,
      LEAF_AUTH_PASSPHRASE: passphrase,
      LEAF_CONSOLE_DIST_DIR: 'none',
      LEAF_TEST_FAST_SQLITE: '1',
      LEAF_SKIP_CLI_AUTH_PROBE: '1',
      LEAF_MODEL_PROVIDER: 'mock',
    });

    const stack = await startLeafStack(
      { mode: 'server', processModel: 'multi', dataDir: dir, gatewayHost: '127.0.0.1', gatewayPort: 0, runnerCount: 0 },
      baseEnv,
    );
    t.after(() => stack.stop());

    const rootSecretPath = resolveInstanceRootTokenSecretPath(dir);
    assert.ok(fs.existsSync(rootSecretPath));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(rootSecretPath).mode & 0o777, 0o600);
    }

    // 1. `leaf policy get` works out-of-the-box without manually configuring LEAF_ROOT_TOKEN_SECRET
    const cliEnv = cleanCtxTestEnv({ HOME: dir, LEAF_DATA_DIR: dir });
    const policyGet = await runPolicy(['get', '--json'], cliEnv, dir);
    assert.equal(policyGet.exitCode, 0, policyGet.stderr);
    assert.equal((JSON.parse(policyGet.stdout) as { revision: number }).revision, 0);

    // 2. `ctx status --diag --json` without token hydrates via Kernel system.diagnostics using local-inline.json port
    const diagRes = await runCtxMain(['status', '--diag', '--json'], { env: cliEnv, cwd: dir });
    assert.equal(diagRes.exitCode, 0, diagRes.stderr);
    const diagReport = JSON.parse(diagRes.stdout) as {
      ok: boolean;
      kernel: { available: boolean };
      gateway: { available: boolean; url: string };
    };
    assert.equal(diagReport.ok, true);
    assert.equal(diagReport.kernel.available, true);
    assert.equal(diagReport.gateway.available, true);
    assert.equal(diagReport.gateway.url, `${stack.ready.gateway.url}/api/diagnostics`);
  });

  it('strictly honors external LEAF_ROOT_TOKEN_SECRET over auto-provisioning when configured via env', { timeout: 30_000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4978-external-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const externalRootSecret = 'explicit-external-root-secret-i4978';

    const env = cleanCtxTestEnv({
      HOME: dir,
      LEAF_DATA_DIR: dir,
      LEAF_ROOT_TOKEN_SECRET: externalRootSecret,
      LEAF_CONSOLE_DIST_DIR: 'none',
      LEAF_TEST_FAST_SQLITE: '1',
      LEAF_SKIP_CLI_AUTH_PROBE: '1',
      LEAF_MODEL_PROVIDER: 'mock',
    });

    const stack = await startLeafStack(
      { mode: 'local', processModel: 'inline', gatewayHost: '127.0.0.1', gatewayPort: 0, runnerCount: 0 },
      env,
    );
    t.after(() => stack.stop());

    // Auto-provisioned root secret file should not be created when external env is supplied
    assert.equal(fs.existsSync(resolveInstanceRootTokenSecretPath(dir)), false);

    // `leaf policy get` succeeds with the external secret and fails with a wrong secret
    const okRes = await runPolicy(['get', '--json'], env, dir);
    assert.equal(okRes.exitCode, 0, okRes.stderr);

    const badRes = await runPolicy(
      ['get', '--json'],
      { ...env, LEAF_ROOT_TOKEN_SECRET: 'wrong-secret' },
      dir,
    );
    assert.equal(badRes.exitCode, 1);
    assert.match(badRes.stderr, /invalid_root_token_signature|FORBIDDEN/i);
  });
});

it('reaps detached LocalProcessSpawner CLI child on inline restart after SIGKILL', {
  skip: process.platform === 'win32', timeout: 20000,
}, async (t) => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { isProcessAlive, parseForegroundGroupMarkerName } = await import('../../platform/src/index.ts');
  const { home, config, env } = createInlineFixture(t, { prefix: 'leaf-i4981-spawner-', runnerCount: 0 });
  const launched = path.join(home, 'agy-child.pid');
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { startLocalInlineStack, buildLocalInlineEnv } from './src/local-inline.ts';
    import { DEFAULT_LOCAL_SPAWNER } from '../harness/src/index.ts';
    const config = ${JSON.stringify(config)};
    const base = ${JSON.stringify(env)};
    await startLocalInlineStack(config, base, true);
    const inlineEnv = buildLocalInlineEnv(config, base);
    const handle = await DEFAULT_LOCAL_SPAWNER.spawn({
      bin: process.execPath,
      // Simulate agy --input-format stream-json staying alive even after stdin EOF
      args: ['-e', 'process.stdin.resume(); process.stdin.on("end", () => {}); setInterval(() => {}, 1000);'],
      cwd: base.HOME,
      env: inlineEnv,
      stdio: 'pipe-all',
    });
    fs.writeFileSync(${JSON.stringify(launched)}, String(handle.pid));
    await new Promise(() => {});
  `], { cwd: fileURLToPath(new URL('..', import.meta.url)), env, stdio: ['ignore', 'ignore', 'inherit'] });
  const exited = once(child, 'exit');
  let orphanPid = 0;
  t.after(() => {
    child.kill('SIGKILL');
    if (orphanPid > 1) {
      try { process.kill(-orphanPid, 'SIGKILL'); } catch { /* already reaped */ }
    }
  });
  await waitForCondition(() => {
    if (fs.existsSync(launched)) orphanPid = Number(fs.readFileSync(launched, 'utf8'));
    return child.exitCode !== null || (Number.isInteger(orphanPid) && orphanPid > 1);
  }, 10_000, 20, 'detached CLI PID');
  assert.ok(Number.isInteger(orphanPid) && orphanPid > 1);
  const fgDir = path.join(home, 'run', 'foreground');
  const markersBeforeKill = fs.readdirSync(fgDir);
  assert.equal(markersBeforeKill.length, 1);
  assert.equal(parseForegroundGroupMarkerName(markersBeforeKill[0]!)?.pid, orphanPid);

  // Force-kill leaf up with SIGKILL: detached child ignores stdin EOF and stays alive as an orphan.
  child.kill('SIGKILL');
  assert.equal((await exited)[1], 'SIGKILL');
  assert.equal(isProcessAlive(orphanPid), true);

  // Next leaf up startup must reap the orphaned detached CLI process group and clear the marker.
  const stack = await startLocalInlineStack(config, env, true);
  t.after(() => stack.stop());
  assert.equal(isProcessAlive(orphanPid), false);
  assert.deepEqual(fs.readdirSync(fgDir), []);
});

it('PUT /api/desktop/update-drain pauses runner-inline-1 turn claims while draining and resumes on cancel', { timeout: 20000 }, async (t) => {
  const { setTimeout: delay } = await import('node:timers/promises');
  const { config, env } = createInlineFixture(t, {
    prefix: 'leaf-i5177-drain-',
    runnerCount: 1,
    extraEnv: {
      LEAF_RUNNER_AUTO_DISPATCH: '1',
      LEAF_MODEL_PROVIDER: 'mock',
      LEAF_RUNNER_POLL_MS: '30',
    },
  });
  const stack = await startLocalInlineStack({ ...config, runnerPollMs: 30 }, env, true);
  t.after(() => stack.stop());
  const url = stack.ready.gateway.url;

  const roundCount = async (): Promise<number> => {
    const res = await fetch(`${url}/api/agents/root/rounds`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { rounds?: unknown[] };
    return Array.isArray(body.rounds) ? body.rounds.length : 0;
  };

  // Baseline turn runs normally before drain
  assert.equal(
    (await fetch(`${url}/api/say`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'pre-drain' }),
    })).status,
    200,
  );
  // Wait until at least one baseline turn has executed before enabling drain
  let preDrainRounds = 0;
  for (let i = 0; i < 150; i++) {
    const act = (await (await fetch(`${url}/api/agents?activeOnly=1&view=activity`)).json()) as {
      agents: Array<{ id: string; status: string }>;
    };
    preDrainRounds = await roundCount();
    if (preDrainRounds > 0 && !act.agents.some((a) => a.id === 'root' && a.status !== 'idle')) break;
    await delay(30);
  }
  assert.ok(preDrainRounds > 0, 'expected baseline turn to complete');

  // Enable update drain via Gateway endpoint
  const beginRes = await fetch(`${url}/api/desktop/update-drain`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ draining: true, reason: 'update_drain' }),
  });
  assert.equal(beginRes.status, 200);
  let beginJson = (await beginRes.json()) as { ok: boolean; draining: boolean; activeTurnCount?: number };
  assert.equal(beginJson.ok, true);
  assert.equal(beginJson.draining, true);

  // If a follow-up turn (e.g. delivery_hint after mock turn) was already in flight when drain began,
  // let it finish cleanly so activeTurnCount reaches 0 before snapshotting baselineRounds.
  for (let i = 0; i < 150; i++) {
    const act = (await (await fetch(`${url}/api/agents?activeOnly=1&view=activity`)).json()) as {
      agents: Array<{ id: string; status: string }>;
    };
    const rootIdle = !act.agents.some((a) => a.id === 'root' && a.status !== 'idle');
    if ((beginJson.activeTurnCount ?? 0) === 0 && rootIdle) break;
    await delay(30);
    const pollRes = await fetch(`${url}/api/desktop/update-drain`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ draining: true, reason: 'update_drain' }),
    });
    assert.equal(pollRes.status, 200);
    beginJson = (await pollRes.json()) as { ok: boolean; draining: boolean; activeTurnCount?: number };
    assert.equal(beginJson.draining, true);
  }
  assert.equal(beginJson.activeTurnCount ?? 0, 0, 'expected in-flight turns to drain to zero before queued check');
  const baselineRounds = await roundCount();
  assert.ok(baselineRounds >= preDrainRounds && baselineRounds > 0, 'expected baseline turn rounds to persist');

  // New /api/say message stays queued while draining; runner-inline-1 does not start a new turn
  assert.equal(
    (await fetch(`${url}/api/say`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'during-drain' }),
    })).status,
    200,
  );
  await delay(400);
  assert.equal(await roundCount(), baselineRounds);

  // Cancel drain -> runner-inline-1 immediately claims and completes the queued turn
  const cancelRes = await fetch(`${url}/api/desktop/update-drain`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ draining: false }),
  });
  assert.equal(cancelRes.status, 200);
  assert.deepEqual(await cancelRes.json(), { ok: true, draining: false, activeTurnCount: 0 });

  let resumedRounds = baselineRounds;
  for (let i = 0; i < 150; i++) {
    resumedRounds = await roundCount();
    if (resumedRounds > baselineRounds) break;
    await delay(30);
  }
  assert.ok(resumedRounds > baselineRounds, 'expected queued turn to run after drain cancellation');
});

it('staggers local-inline-probe & warmCliCatalogs 300-500ms past ready window and cleans up stagger timer immediately on stop', async (t) => {
  assert.ok(
    DEFAULT_INLINE_DISCOVERY_DELAY_MS >= 300 && DEFAULT_INLINE_DISCOVERY_DELAY_MS <= 500,
    `Expected DEFAULT_INLINE_DISCOVERY_DELAY_MS in [300, 500], got ${DEFAULT_INLINE_DISCOVERY_DELAY_MS}`,
  );

  // 1. Default stagger keeps the initial /api/agents Brotli compression window free of probe/warmCliCatalogs contention
  {
    const { home, env, config } = createInlineFixture(t, { prefix: 'leaf-i5192-stagger-', runnerCount: 0 });
    delete env.LEAF_MODEL_PROVIDER;
    delete env.LEAF_SKIP_CLI_AUTH_PROBE;
    env.PATH = home;
    installAuthenticatedCli(home, 'codex');
    const binaryPath = path.join(home, process.platform === 'win32' ? 'codex.cmd' : 'codex');
    fs.writeFileSync(
      path.join(home, 'settings.json'),
      JSON.stringify({ 'desktop.imports': { codingCliIds: ['cli-codex'] } }),
    );

    let probeStartedAt: number | null = null;
    let warmStartedAt: number | null = null;
    const stack = await startLocalInlineStack(config, env, true, {
      hydrate: async () => env,
      probe: async () => {
        probeStartedAt = performance.now();
        return {
          harnesses: [{ found: true, name: 'codex', path: binaryPath }],
          missingPi: false,
        };
      },
      probeCliModels: async () => {
        warmStartedAt = performance.now();
        return {
          authState: 'authenticated',
          source: 'live',
          defaultModel: 'gpt-5.4',
          models: [{ id: 'gpt-5.4', source: 'live', effortLevels: ['high'] }],
        };
      },
    });
    const readyAt = performance.now();
    try {
      // Immediately hit /api/agents with Brotli compression inside the ready window
      const agentsRes = await fetch(`${stack.ready.gateway.url}/api/agents`, {
        headers: { 'Accept-Encoding': 'br, gzip' },
      });
      assert.equal(agentsRes.status, 200);
      await agentsRes.arrayBuffer();
      if (performance.now() - readyAt < 180) {
        assert.equal(probeStartedAt, null, 'probe must not contend during initial ready window');
        assert.equal(warmStartedAt, null, 'warmCliCatalogs must not contend during initial ready window');
      }

      await stack.discoveryDone;
      assert.notEqual(probeStartedAt, null);
      assert.notEqual(warmStartedAt, null);
      assert.ok(
        probeStartedAt! - readyAt >= DEFAULT_INLINE_DISCOVERY_DELAY_MS - 80,
        `Expected probe staggered ~${DEFAULT_INLINE_DISCOVERY_DELAY_MS}ms after ready, got ${(probeStartedAt! - readyAt).toFixed(1)}ms`,
      );
      assert.ok(warmStartedAt! >= probeStartedAt!);
    } finally {
      await stack.stop();
    }
  }

  // 2. Injecting a long discoveryDelayMs (60s) and calling stack.stop() aborts & clears the timer immediately (<1s, zero dangling handle)
  {
    const { env, config } = createInlineFixture(t, { prefix: 'leaf-i5192-timer-abort-', runnerCount: 0 });
    let probed = false;
    const stack = await startLocalInlineStack(config, env, true, {
      hydrate: async () => env,
      discoveryDelayMs: 60_000,
      probe: async () => {
        probed = true;
        return { harnesses: [], missingPi: false };
      },
    });
    const stopStart = performance.now();
    await stack.stop();
    await stack.discoveryDone;
    const stopElapsed = performance.now() - stopStart;
    assert.equal(probed, false, 'aborted stagger timer must never launch probe after stop()');
    assert.ok(stopElapsed < 1_500, `Expected immediate timer cleanup on stop(), took ${stopElapsed.toFixed(1)}ms`);
  }
});

it('pauses runner-inline-1 across live and restarted desktop.panicEngaged / desktop.paused holds without polluting software update-drain state', { timeout: 25_000 }, async (t) => {
  const { home, dataDir, env } = createInlineFixture(t, {
    prefix: 'leaf-i5276-inline-',
    extraEnv: { LEAF_RUNNER_AUTO_DISPATCH: '1', LEAF_RUNNER_POLL_MS: '25' },
  });
  const settingsPath = path.join(dataDir, 'settings.json');
  fs.writeFileSync(
    settingsPath,
    JSON.stringify({
      workspaceDir: home,
      onboardingCompleted: true,
      'desktop.panicEngaged': true,
      'desktop.panicEngagedAt': '2026-12-25T00:00:00.000Z',
    }),
  );

  const mkConfig = () =>
    loadLeafUpConfig(
      { mode: 'local', processModel: 'inline', dataDir, gatewayPort: 0, runnerCount: 1, runnerPollMs: 25 },
      env,
    );

  // 1. Cold start / restart with persisted desktop.panicEngaged=true keeps runner-inline-1 paused from boot
  let stack = await startLocalInlineStack(mkConfig(), env, true, { hydrate: async () => env });
  let client: KernelClient | null = null;
  try {
    await waitForCondition(() => !stack.ready.runnerPending);
    const url = stack.ready.gateway.url;

    client = new KernelClient(stack.ready.kernel.socketPath);
    await client.connect();
    // The endpoint reports the Kernel gate independently of the inline runner's settings hold.
    const gate = await client.request<Awaited<ReturnType<KernelWriteBridge['getExecutionGate']>>>({ op: 'execution.gate.get' });
    const drainInitial = await (await fetch(`${url}/api/desktop/update-drain`)).json();
    assert.deepEqual(drainInitial, { ok: true, draining: false, nodePaused: false, panicEngaged: gate.panicEngaged });

    const listRounds = async (baseUrl: string): Promise<number> => {
      const res = await fetch(`${baseUrl}/api/agents/root/rounds`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { rounds?: unknown[] };
      return Array.isArray(body.rounds) ? body.rounds.length : 0;
    };

    // Enqueue /api/say + due timer wakeup while booted in persisted panic hold -> 0 rounds executed
    const say1 = await fetch(`${url}/api/say`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'queued while booted in persisted panic' }),
    });
    assert.equal(say1.status, 200);

    await client.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'root',
        senderId: 'harness',
        kind: 'timer',
        readUrgency: 'now',
        deliverAt: Date.now() + 40,
        payload: { text: 'timer wakeup during persisted panic' },
      },
    });
    await client.close();
    client = null;

    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await listRounds(url), 0, 'runner-inline-1 must stay paused when booted with desktop.panicEngaged=true');

    // 2. Clearing panic while desktop.paused=true remains set MUST keep runner-inline-1 paused
    const putPaused = await fetch(`${url}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: { 'desktop.panicEngaged': false, 'desktop.panicEngagedAt': null, 'desktop.paused': true },
      }),
    });
    assert.equal(putPaused.status, 200);
    const gateAttempt = await fetch(`${url}/api/desktop/update-drain`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ draining: false, reason: 'desktop_execution_gate' }),
    });
    assert.equal(gateAttempt.status, 200);
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(await listRounds(url), 0, 'runner-inline-1 must stay paused while desktop.paused=true');

    // 3. Restarting stack while desktop.paused=true is persisted also keeps runner-inline-1 paused
    await stack.stop();
    stack = await startLocalInlineStack(mkConfig(), env, true, { hydrate: async () => env });
    await waitForCondition(() => !stack.ready.runnerPending);
    const url2 = stack.ready.gateway.url;
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(await listRounds(url2), 0, 'restarted stack must keep runner-inline-1 paused on desktop.paused=true');

    // 4. Orthogonal software update drain + desktop resume: cancelling desktop hold must not override active update_drain
    await fetch(`${url2}/api/desktop/update-drain`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ draining: true, reason: 'update_drain' }),
    });
    await fetch(`${url2}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { 'desktop.paused': false } }),
    });
    const resumeDuringUpdate = (await (
      await fetch(`${url2}/api/desktop/update-drain`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ draining: false, reason: 'desktop_execution_gate' }),
      })
    ).json()) as { ok: boolean; draining: boolean; activeTurnCount?: number };
    assert.equal(resumeDuringUpdate.ok, true);
    assert.equal(resumeDuringUpdate.draining, true);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await listRounds(url2), 0, 'active software update drain must still hold dispatch');

    // 5. Cancelling software update drain now allows the queued messages to execute cleanly
    await fetch(`${url2}/api/desktop/update-drain`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ draining: false, reason: 'update_drain' }),
    });
    await waitForCondition(async () => (await listRounds(url2)) > 0, 8_000);
  } finally {
    await client?.close().catch(() => {});
    await stack.stop().catch(() => {});
  }
});

it('update_drain lets in-flight worker -> root handoffs settle while blocking new /api/say and timers, without weakening desktopHoldReason', { timeout: 25_000 }, async (t) => {
  const { setTimeout: delay } = await import('node:timers/promises');
  const { config, env } = createInlineFixture(t, {
    prefix: 'leaf-i5287-handoff-',
    runnerCount: 1,
    extraEnv: {
      LEAF_RUNNER_AUTO_DISPATCH: '1',
      LEAF_MODEL_PROVIDER: 'mock',
      LEAF_RUNNER_POLL_MS: '25',
    },
  });
  const stack = await startLocalInlineStack({ ...config, runnerPollMs: 25 }, env, true);
  let client: KernelClient | null = null;
  try {
    await waitForCondition(() => !stack.ready.runnerPending, 8_000);
    const url = stack.ready.gateway.url;

    const listRounds = async (): Promise<number> => {
      const res = await fetch(`${url}/api/agents/root/rounds`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { rounds?: unknown[] };
      return Array.isArray(body.rounds) ? body.rounds.length : 0;
    };

    client = new KernelClient(stack.ready.kernel.socketPath);
    await client.connect();
    await client.request({
      op: 'actor.upsert',
      actor: {
        id: 'del-i5287-worker',
        kind: 'worker',
        name: 'I5287 Worker',
        parentId: 'root',
        status: 'idle',
      },
    });

    // 1. Engage update_drain while idle -> new user /api/say and timer MUST stay blocked
    const beginRes = await fetch(`${url}/api/desktop/update-drain`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ draining: true, reason: 'update_drain' }),
    });
    assert.equal(beginRes.status, 200);
    assert.deepEqual(await beginRes.json(), { ok: true, draining: true, activeTurnCount: 0 });
    const readGate = () => client!.request<Awaited<ReturnType<KernelWriteBridge['getExecutionGate']>>>({ op: 'execution.gate.get' });
    assert.equal((await readGate()).updateDraining, false, 'inline drain must still allow Kernel claims for handoffs');
    assert.deepEqual(await (await fetch(`${url}/api/desktop/update-drain`)).json(), {
      ok: true, draining: true, nodePaused: false, panicEngaged: false,
    });

    assert.equal(
      (await fetch(`${url}/api/say`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'new user turn during update drain' }),
      })).status,
      200,
    );
    await client.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'root',
        senderId: 'harness',
        kind: 'timer',
        readUrgency: 'now',
        deliverAt: Date.now(),
        payload: { text: 'timer wakeup during update drain' },
      },
    });
    await delay(300);
    assert.equal(await listRounds(), 0, 'new user / timer work must remain blocked during update_drain');

    // 2. Worker completion report -> root MUST still wake root to settle even while update_drain=true
    await client.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'root',
        senderId: 'del-i5287-worker',
        kind: 'message',
        readUrgency: 'now',
        payload: { text: 'worker finished and reporting to parent during update_drain' },
      },
    });
    await waitForCondition(async () => (await listRounds()) > 0, 8_000);
    // Let the settling turn finish completely
    await waitForCondition(async () => {
      const st = (await (
        await fetch(`${url}/api/desktop/update-drain`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ draining: true, reason: 'update_drain' }),
        })
      ).json()) as { ok: boolean; draining: boolean; activeTurnCount?: number };
      return st.draining === true && st.activeTurnCount === 0;
    }, 8_000);
    const roundsAfterHandoff = await listRounds();
    assert.ok(roundsAfterHandoff > 0, 'worker completion handoff must wake root during update_drain');

    // 3. Another new user /api/say sent AFTER handoff settled must still stay blocked while draining
    assert.equal(
      (await fetch(`${url}/api/say`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'second user turn after handoff' }),
      })).status,
      200,
    );
    await delay(300);
    assert.equal(
      await listRounds(),
      roundsAfterHandoff,
      'brand-new /api/say after handoff must remain blocked while update_drain is active',
    );

    // 4. Orthogonal desktopHoldReason (panic_stop) MUST still hard-block even worker handoffs
    await fetch(`${url}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: { 'desktop.panicEngaged': true, 'desktop.panicEngagedAt': '2026-12-25T05:00:00.000Z' },
      }),
    });
    await fetch(`${url}/api/desktop/update-drain`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ draining: true, reason: 'panic_stop' }),
    });
    assert.equal((await readGate()).panicEngaged, true);
    assert.deepEqual(await (await fetch(`${url}/api/desktop/update-drain`)).json(), {
      ok: true, draining: true, nodePaused: false, panicEngaged: true,
    });
    const claim = await client.request<{ ok: boolean; reason?: string }>({
      op: 'turn.acquire', actorId: 'root', turnId: 'during-panic',
    });
    assert.equal(claim.reason, 'scheduler_draining', 'panic must block even direct Kernel claims');
    await client.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'root',
        senderId: 'del-i5287-worker',
        kind: 'message',
        readUrgency: 'now',
        payload: { text: 'worker report during panic_stop must stay hard-blocked' },
      },
    });
    await delay(300);
    assert.equal(
      await listRounds(),
      roundsAfterHandoff,
      'panic_stop desktopHoldReason must still hard-block worker handoffs',
    );

    // 5. Clearing panic_stop while update_drain=true stays active lets the pending worker handoff settle
    await fetch(`${url}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: { 'desktop.panicEngaged': false, 'desktop.panicEngagedAt': null },
      }),
    });
    const gateClear = (await (
      await fetch(`${url}/api/desktop/update-drain`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ draining: false, reason: 'desktop_execution_gate' }),
      })
    ).json()) as { ok: boolean; draining: boolean };
    assert.equal(gateClear.draining, true, 'clearing desktop_execution_gate must preserve active update_drain');
    assert.equal((await readGate()).panicEngaged, false);
    await waitForCondition(async () => (await listRounds()) > roundsAfterHandoff, 8_000);
    await waitForCondition(async () => {
      const st = (await (
        await fetch(`${url}/api/desktop/update-drain`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ draining: true, reason: 'update_drain' }),
        })
      ).json()) as { ok: boolean; draining: boolean; activeTurnCount?: number };
      return st.draining === true && st.activeTurnCount === 0;
    }, 8_000);
    const roundsAfterPanicClear = await listRounds();

    // 6. Cancelling update_drain resumes queued user messages cleanly
    assert.equal(
      (await fetch(`${url}/api/say`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'queued user turn waiting for cancelUpdateDrain' }),
      })).status,
      200,
    );
    await delay(250);
    assert.equal(await listRounds(), roundsAfterPanicClear);

    const cancelRes = await fetch(`${url}/api/desktop/update-drain`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ draining: false, reason: 'update_drain' }),
    });
    assert.equal(cancelRes.status, 200);
    await waitForCondition(async () => (await listRounds()) > roundsAfterPanicClear, 8_000);
  } finally {
    await client?.close().catch(() => {});
    await stack.stop().catch(() => {});
  }
});

it('forwards customEnv LEAF_EXECD_AUTH_TOKEN into ExecdClient on slot reauth when ambient process.env has no token', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-inline-i5413-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const prevToken = process.env.LEAF_EXECD_AUTH_TOKEN;
  delete process.env.LEAF_EXECD_AUTH_TOKEN;
  t.after(() => {
    if (prevToken === undefined) delete process.env.LEAF_EXECD_AUTH_TOKEN;
    else process.env.LEAF_EXECD_AUTH_TOKEN = prevToken;
  });

  const expectedToken = 'inline-custom-env-execd-secret';
  const execdSock =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\leaf-inline-i5413-${process.pid}-${Date.now()}`
      : resolveShortPosixSocketPath({
          canonical: path.join(tmp, 'execd.sock'),
          shortPrefix: 'e',
          reserveSiblingTemp: true,
        }).address;

  const rpcs: Array<{ method: string; hasToken: boolean; authOk: boolean }> = [];
  const sockets = new Set<net.Socket>();
  const execdServer = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
        if (!line) continue;
        const req = JSON.parse(line) as { id?: string; method?: string; token?: string; params?: { runtimeId?: string } };
        const hasToken = typeof req.token === 'string' && req.token.length > 0;
        const authOk = req.token === expectedToken;
        rpcs.push({ method: req.method ?? '', hasToken, authOk });
        if (!authOk) {
          sock.write(`${JSON.stringify({ id: req.id ?? 'unknown', ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid or missing execd auth token' } })}\n`);
        } else {
          sock.write(`${JSON.stringify({ id: req.id ?? 'unknown', ok: true, result: { runtimeId: req.params?.runtimeId ?? '', evictedImmediate: 1, markedInUse: 0, total: 1 } })}\n`);
        }
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    execdServer.once('error', reject);
    execdServer.listen(execdSock, () => resolve());
  });
  t.after(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => execdServer.close(() => resolve()));
  });

  const dataDir = path.join(tmp, 'data');
  const homeDir = path.join(tmp, 'home');
  const binDir = path.join(tmp, 'bin');
  const seedDir = path.join(tmp, 'seeds', 'codex-slot-1');
  for (const d of [dataDir, homeDir, binDir, seedDir]) fs.mkdirSync(d, { recursive: true });
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'codex.cmd'), '@echo off\r\necho ok\r\nexit /b 0\r\n');
  } else {
    fs.writeFileSync(path.join(binDir, 'codex'), '#!/bin/sh\necho ok\nexit 0\n', { mode: 0o755 });
  }
  const poolsFile = path.join(tmp, 'slot-pools.json');
  fs.writeFileSync(
    poolsFile,
    JSON.stringify({ pools: { codex: { slots: [{ id: 'codex-slot-1', seedHomeDir: seedDir, enabled: true }] } } }),
  );

  const customEnv: NodeJS.ProcessEnv = {
    HOME: homeDir,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    LEAF_NODE_ID: 'local',
    LEAF_DATA_DIR: dataDir,
    LEAF_STATE_DB: path.join(dataDir, 'state.db'),
    LEAF_TRACES_DIR: path.join(dataDir, 'traces'),
    LEAF_KERNEL_SOCK: path.join(dataDir, 'kernel.sock'),
    LEAF_EXECD_SOCK: execdSock,
    LEAF_EXECD_AUTH_TOKEN: expectedToken,
    LEAF_SLOT_POOLS_FILE: poolsFile,
    LEAF_MODEL_PROVIDER: 'mock',
    LEAF_CONSOLE_DIST_DIR: 'none',
    LEAF_SKIP_CLI_AUTH_PROBE: '1',
    LEAF_TEST_FAST_SQLITE: '1',
  };

  const stack = await startLeafStack(
    { mode: 'local', processModel: 'inline', gatewayHost: '127.0.0.1', gatewayPort: 0, runnerCount: 0 },
    customEnv,
  );
  try {
    const startRes = await fetch(`${stack.ready.gateway.url}/api/runtime-pools/local/codex-slot-1/reauth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(startRes.status, 200);
    const { job } = (await startRes.json()) as { job: { jobId: string } };

    let terminalJob: { status: string; processesRecycled?: number; message: string } | null = null;
    await waitForCondition(async () => {
      const poll = (await (
        await fetch(`${stack.ready.gateway.url}/api/runtime-pools/reauth/${encodeURIComponent(job.jobId)}`)
      ).json()) as { job: { status: string; processesRecycled?: number; message: string } };
      if (poll.job.status !== 'running') {
        terminalJob = poll.job;
        return true;
      }
      return false;
    }, 8_000);

    assert.equal(terminalJob!.status, 'succeeded');
    assert.equal(terminalJob!.processesRecycled, 1);
    assert.deepEqual(
      rpcs.filter((r) => r.method === 'delegate.evict_runtime'),
      [{ method: 'delegate.evict_runtime', hasToken: true, authOk: true }],
    );
    assert.equal(rpcs.filter((r) => !r.authOk).length, 0);
  } finally {
    await stack.stop().catch(() => {});
  }
});

// Plain assignability misses dropped optional fields. Compare every signature exactly,
// allowing only the inline CLI version added to ping responses.
type BridgeSignatures<B extends Required<KernelWriteBridge>> = {
  [K in keyof KernelWriteBridge]: [
    Parameters<B[K]>,
    K extends 'ping' ? Omit<Awaited<ReturnType<B[K]>>, 'version'> : ReturnType<B[K]>,
  ];
};
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type CheckedBridge<B extends Required<KernelWriteBridge>> = {
  [K in keyof KernelWriteBridge]: Equal<BridgeSignatures<B>[K], BridgeSignatures<KernelWriteBridge>[K]> extends true
    ? B[K]
    : never;
};

it('both KernelWriteBridge transports send every RPC with the same payload', async (t) => {
  const kernel = await startCtxKernel({ prefix: 'leaf-bridge-' });
  const unix = new UnixKernelBridge(kernel.socketPath, {});
  const inline = new InProcessKernelBridge(kernel.server, 'inproc:gateway', {});
  const bridges = [unix, inline] satisfies [CheckedBridge<UnixKernelBridge>, CheckedBridge<InProcessKernelBridge>];
  t.after(async () => {
    await Promise.all(bridges.map(bridge => bridge.close()));
    await kernel.close();
    fs.rmSync(kernel.dir, { recursive: true, force: true });
  });

  const actor = { id: 'root', kind: 'root', name: 'Root' } as const;
  const workspace = { kind: 'dir', root: kernel.dir } as const;
  const message = { targetActorId: actor.id, senderId: 'user', kind: 'message', payload: { text: 'reply' } };
  // Exercise the formerly divergent signatures on the concrete classes and real Kernel.
  await unix.upsertActor(actor);
  for (const bridge of bridges) {
    assert.equal((await bridge.ping()).pong, true);
    const patch = await bridge.patchActor(actor.id, { workspace });
    assert.ok(patch.updatedFields.includes('workspace'));
    assert.equal((await bridge.postInbox(message)).targetActorId, actor.id);
    await bridge.patchActor(actor.id, { workspace: null });
    assert.equal((await bridge.setExecutionGate({ draining: true })).updateDraining, true);
    assert.equal((await bridge.setExecutionGate({ draining: false })).updateDraining, false);
  }

  const issue = { id: 'I1', title: 'Test' };
  const state = { issueId: issue.id, manualUnread: false };
  const restore = { workspace: kernel.dir, token: 'test' };
  const reset = { workspace: kernel.dir, confirm: true } as const;
  const deletion = { ...reset, kind: 'issue', key: issue.id } as const;
  const cliImport = { segments: [] };
  const cliDelete = { source: 'claude' as const, projectPath: kernel.dir };
  const once = { clientMutationId: 'once' };
  const boundary = { actorId: actor.id, drainInboxSeqs: [4] };
  const lease = { leaseId: 'lease', leaseEpoch: 0 };
  const cancelPending = { issueId: null, throughInboxSeq: 7 };
  const note = { actorId: actor.id, content: 'note' };
  const traceAnnotation = {
    actor_id: actor.id,
    message_id: 'msg-1',
    issue_id: issue.id,
    section: 'history' as const,
    severity: 'info' as const,
    tag: 'check',
    summary: 'summary',
    evidence_refs: ['message:msg-1'],
    created_by: 'owner' as const,
  };
  const pairing = { deviceLabel: null, createdBy: actor.id, ttlMs: 1000 };
  const exchange = { code: 'code', publicKeyPem: 'key', nodeId: 'node', os: 'linux', arch: 'arm64', deviceLabel: null };

  // Require one typed example per RPC. Subscription and close are exercised separately below.
  type Rpc = Exclude<keyof KernelWriteBridge, 'subscribeLive' | 'close'>;
  const cases = {
    ping: [[], { op: 'ping' }],
    getExecutionGate: [[], { op: 'execution.gate.get' }],
    setExecutionGate: [[{ draining: false, reason: 'panic_stop' }], { op: 'execution.gate', draining: false, reason: 'panic_stop' }],
    createIssue: [[issue], { op: 'issue.create', issue }],
    updateIssue: [[issue], { op: 'issue.update', issue }],
    updateIssueOwnerState: [[state], { op: 'issue.owner_state', state }],
    addIssueDep: [['I1', 'I2'], { op: 'issue.dep.add', issueId: 'I1', blockedById: 'I2' }],
    removeIssueDep: [['I1', 'I2'], { op: 'issue.dep.remove', issueId: 'I1', blockedById: 'I2' }],
    restoreHistory: [[restore], { op: 'history.restore', target: restore }],
    resetHistory: [[reset], { op: 'history.reset', target: reset }],
    deleteHistory: [[deletion], { op: 'history.delete', target: deletion }],
    createTraceAnnotation: [[traceAnnotation], { op: 'trace_annotation.create', input: traceAnnotation }],
    deleteTraceAnnotation: [['ann-1'], { op: 'trace_annotation.delete', annotationId: 'ann-1' }],
    importCliHistory: [[cliImport], { op: 'cli_history.import', input: cliImport }],
    deleteCliHistory: [[cliDelete], { op: 'cli_history.delete', input: cliDelete }],
    setAutopilot: [[null, once], { op: 'autopilot.set', autopilotUntil: null, once }],
    postInbox: [[message], { op: 'inbox.post', message }],
    commitBoundary: [[boundary], { op: 'boundary.commit', boundary }],
    drainInbox: [[[1, 2], 'root'], { op: 'inbox.drain', seqs: [1, 2], ownerActorId: 'root' }],
    cancelInboxTimer: [[2], { op: 'inbox.cancelTimer', seq: 2 }],
    markInboxSeen: [[[3, 4]], { op: 'inbox.seen', seqs: [3, 4] }],
    upsertActor: [[actor], { op: 'actor.upsert', actor }],
    patchActor: [['root', { workspace }], { op: 'actor.patch', actorId: 'root', patch: { workspace } }],
    releaseWorktreeLease: [[lease], { op: 'worktree_lease.release', ...lease }],
    interruptActor: [['a', 'stop', cancelPending], { op: 'actor.interrupt', actorId: 'a', reason: 'stop', cancelPending }],
    killActor: [['a', 'stop'], { op: 'actor.kill', actorId: 'a', reason: 'stop' }],
    resetEngineAfterSlotAuth: [['codex', 'slot_reauth'], { op: 'engine.reset', engine: 'pool:codex', reason: 'slot_reauth', slotAuthRecovered: true }],
    resumeActor: [['a', { resetCircuit: false }], { op: 'actor.resume', actorId: 'a', resetCircuit: false }],
    unpinNote: [['n', 'a'], { op: 'note.unpin', noteId: 'n', actorId: 'a' }],
    createNote: [[note, 'root'], { op: 'note.create', note, callerActorId: 'root' }],
    cancelWait: [['wait-1'], { op: 'wait.cancel', waitId: 'wait-1' }],
    createNodePairing: [[pairing], { op: 'node_pair.create', ...pairing }],
    exchangeNodePairing: [[exchange], { op: 'node_pair.exchange', ...exchange }],
    listNodeCredentials: [['active'], { op: 'node_credential.list', status: 'active' }],
    revokeNodeCredential: [['node', null], { op: 'node_credential.revoke', nodeId: 'node', reason: null }],
    deleteNode: [['node'], { op: 'node.delete', nodeId: 'node' }],
    listNodes: [['offline'], { op: 'node.list', status: 'offline' }],
  } satisfies { [K in Rpc]: [Parameters<KernelWriteBridge[K]>, KernelRpcPayload] };

  // Node's test runner strips types, so check coverage at runtime too.
  const methods = Object.getOwnPropertyNames(KernelRpcBridge.prototype).filter(name => name !== 'constructor');
  assert.deepEqual(methods.sort(), Object.keys(cases).sort());

  // Capture at the server so the Unix requests really cross the socket, but destructive
  // operations (e.g. history.reset) never reach the dispatcher.
  const received: KernelRpcPayload[] = [];
  const handle = kernel.server.handleRequest.bind(kernel.server);
  const subscribed = Promise.withResolvers<void>();
  t.mock.method(kernel.server, 'handleRequest', async (request: KernelRequest, connId?: string) => {
    if (request.op === 'live.subscribe') {
      const result = await handle(request, connId);
      subscribed.resolve();
      return result;
    }
    if (request.op === 'live.publish') return handle(request, connId);
    const { id, ...payload } = request;
    assert.ok(id);
    received.push(payload);
    return { ts: 42 };
  });
  for (const name of Object.keys(cases) as Rpc[]) {
    const [args, expected] = cases[name];
    for (const bridge of bridges) {
      await Reflect.apply(bridge[name], bridge, args);
      assert.deepEqual(received.splice(0), [expected], `${bridge.constructor.name}.${name}`);
    }
  }

  // JSON omits undefined properties. Inline requests must also omit absent options.
  for (const bridge of bridges) {
    await bridge.setAutopilot(null);
    await bridge.interruptActor('a');
    await bridge.killActor('a');
    await bridge.createNote(note);
    assert.deepEqual(received.splice(0), [
      { op: 'autopilot.set', autopilotUntil: null },
      { op: 'actor.interrupt', actorId: 'a' },
      { op: 'actor.kill', actorId: 'a' },
      { op: 'note.create', note },
    ]);
  }

  const events = bridges.map(() => Promise.withResolvers<LiveEvent>());
  const unsubscribe = bridges.map((bridge, i) => bridge.subscribeLive(events[i].resolve));
  await subscribed.promise;
  const event = { actorId: actor.id, kind: 'status', ts: Date.now(), text: 'ready' } as const;
  await kernel.client.request({ op: 'live.publish', event });
  assert.deepEqual(await Promise.all(events.map(e => e.promise)), [event, event]);
  for (const stop of unsubscribe) stop();
});

it('emits an explicit unconfigured execution backend warning in leaf.ready on a fresh unconfigured profile', async (t) => {
  const { env, config } = createInlineFixture(t, { prefix: 'leaf-unconfigured-ready-', runnerCount: 0 });
  delete env.LEAF_MODEL_PROVIDER;
  const stack = await startLocalInlineStack(config, env, true, {
    hydrate: async () => env,
    probe: async () => ({ harnesses: [], missingPi: false }),
    discoveryDelayMs: 0,
  });
  try {
    assert.equal(stack.ready.configured, false);
    assert.ok(
      stack.ready.warnings.some((w) =>
        w.includes('Run "leaf setup" or open ') && w.includes(stack.ready.gateway.url) && w.includes('to connect a local CLI or API key'),
      ),
      `expected unconfigured backend warning in ready.warnings, got: ${JSON.stringify(stack.ready.warnings)}`,
    );
    await stack.discoveryDone;
  } finally {
    await stack.stop();
  }
});
