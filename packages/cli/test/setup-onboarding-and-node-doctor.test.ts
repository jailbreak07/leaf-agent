import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startGateway } from '../../gateway/src/index.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import {
  NODE_SETUP_POLICY_FILENAME,
  RuntimeDriverRegistry,
  type DoctorReport,
  type RuntimeDriver,
} from '../../node/src/index.ts';
import { resolveIpcEndpoint, scrubLiveLeafEnv } from '../../platform/src/index.ts';
import { loadCtxEnv } from '../src/ctx/env.ts';
import { runLeafSetup } from '../src/doctor-setup.ts';
import { readLocalInlineRuntimeState } from '../src/local-runtime-state.ts';
import { runLeafNodeCli, type RunLeafNodeCliOptions } from '../src/node-cli.ts';
import { startLeafStack } from '../src/up.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BIN_LEAF = path.join(REPO_ROOT, 'packages/cli/bin', 'leaf.mjs');
const BIN_CTX = path.join(REPO_ROOT, 'packages/cli/bin', 'ctx.mjs');

function makeStrictIsolatedEnv(
  homeDir: string,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const clean = scrubLiveLeafEnv({
    PATH: process.env.PATH ?? '',
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    TMPDIR: os.tmpdir(),
  });
  return { ...clean, ...extra };
}

function makeSignedInCodexFixture(t: TestContext): {
  tmpDir: string;
  homeDir: string;
  binDir: string;
  dataDir: string;
  env: NodeJS.ProcessEnv;
} {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-node-doctor-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const homeDir = path.join(tmpDir, 'home');
  const binDir = path.join(tmpDir, 'bin');
  const dataDir = path.join(tmpDir, 'child-data');
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(homeDir, '.codex', 'auth.json'),
    JSON.stringify({ tokens: { access_token: 'stub-codex-token' } }),
    { mode: 0o600 },
  );
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    fs.writeFileSync(
      path.join(binDir, 'codex.cmd'),
      '@echo off\r\nif "%1"=="--version" (echo codex 0.11.0& exit /b 0)\r\necho READY\r\nexit /b 0\r\n',
      'utf8',
    );
  } else {
    const codexBin = path.join(binDir, 'codex');
    fs.writeFileSync(
      codexBin,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex 0.11.0"; exit 0; fi\necho "READY"\nexit 0\n',
      { mode: 0o755 },
    );
  }
  const env = makeStrictIsolatedEnv(homeDir, {
    PATH: [binDir, process.env.PATH ?? ''].filter(Boolean).join(path.delimiter),
    LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
  });
  return { tmpDir, homeDir, binDir, dataDir, env };
}

function makeFakeExecutable(dir: string, name: string, script: string): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, script, { mode: 0o755 });
  return filePath;
}

function makeStubDriver(id: string): RuntimeDriver {
  return {
    id,
    label: id,
    kind: 'cli',
    async discover() {
      return [{ runtimeId: id, label: id, kind: 'cli', binaryPath: `/fake/bin/${id}` }];
    },
    async inspect(candidate) {
      return {
        runtimeId: candidate.runtimeId,
        label: candidate.label,
        kind: candidate.kind,
        state: 'unverified',
        authenticated: true,
        checkedAt: Date.now(),
        inference: 'untested',
        binaryPath: candidate.binaryPath,
      };
    },
    async *execute() {
      // unused
    },
  };
}

describe('unpaired child node doctor, leaf policy/ctx --data-dir & external terminal routing, and server mode auth preflight', () => {
  it('1. multi-node child flow (`leaf node scan --write` -> `leaf node setup --apply` -> `leaf node doctor`) exits 0 before pairing without local Kernel', async (t) => {
    const { homeDir, dataDir, env } = makeSignedInCodexFixture(t);
    const offlineFetch = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;

    const runNode = async (argv: string[]) => {
      let stdout = '';
      let stderr = '';
      const code = await runLeafNodeCli(argv, {
        env,
        homeDir,
        fetchImpl: offlineFetch,
        stdout: (c) => {
          stdout += c;
        },
        stderr: (c) => {
          stderr += c;
        },
      });
      return { code, stdout, stderr };
    };

    // Step 1: leaf node scan --write --data-dir <dataDir>
    const scan = await runNode(['scan', '--write', '--data-dir', dataDir, '--json']);
    assert.equal(scan.code, 0, scan.stderr);
    assert.equal(fs.existsSync(path.join(dataDir, 'node-capabilities.json')), true);

    // Step 2: leaf node setup --apply --data-dir <dataDir>
    const setup = await runNode(['setup', '--apply', '--data-dir', dataDir, '--json']);
    assert.equal(setup.code, 0, setup.stderr);

    // Step 3: leaf node doctor --data-dir <dataDir> (human & JSON) BEFORE leaf node pair
    const docHuman = await runNode(['doctor', '--data-dir', dataDir]);
    assert.equal(docHuman.code, 0, docHuman.stderr);
    assert.match(docHuman.stdout, /status=configured_unverified exitCode=0 localNode=stopped cloud=disabled defaultRuntime=codex/);
    assert.doesNotMatch(docHuman.stdout, /Start the local Leaf Node runtime/);

    const docJson = await runNode(['doctor', '--data-dir', dataDir, '--json']);
    assert.equal(docJson.code, 0, docJson.stderr);
    const report = JSON.parse(docJson.stdout) as DoctorReport;
    assert.equal(report.exitCode, 0);
    assert.equal(report.status, 'configured_unverified');
    assert.equal(report.localNode, 'stopped');
    assert.equal(report.cloud, 'disabled');
    assert.equal(report.defaultRuntime, 'codex');
    assert.doesNotMatch(docJson.stdout, /\bleaf (?:setup|doctor)\b/);
    const kernelCheck = report.checks.find((c) => c.id === 'local.kernel');
    assert.ok(kernelCheck);
    assert.equal(kernelCheck.status, 'skipped');
    assert.equal(kernelCheck.reasonCode, 'LOCAL_KERNEL_NOT_REQUIRED');
    assert.match(kernelCheck.nextAction ?? '', /^leaf node pair --url <gateway-url> --code <code>$/);
    assert.match(kernelCheck.detail ?? '', /leaf node connect/);

    // Verify recommended `leaf node pair` flags (`--url` & `--code`) genuinely exist on CLI
    const pairHelp = await runNode(['pair', '--help']);
    assert.equal(pairHelp.code, 0);
    assert.match(pairHelp.stdout, /--url <(?:url|http\(s\):\/\/\.\.\.)>/);
    assert.match(pairHelp.stdout, /--code <code>/);
  });

  it('2. leaf policy and leaf ctx accept top-level and subcommand --data-dir, allow external terminal leaf ctx under CODEX_THREAD_ID, and preserve managed worker isolation', { timeout: 45_000 }, async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-ctx-policy-dir-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const homeDir = path.join(tmpDir, 'home');
    const defaultDataDir =
      process.platform === 'win32'
        ? path.join(homeDir, 'AppData', 'Local', 'leaf')
        : process.platform === 'darwin'
          ? path.join(homeDir, '.leaf')
          : path.join(homeDir, '.local', 'share', 'leaf');
    const customDirA = path.join(tmpDir, 'inst-a');
    const customDirB = path.join(tmpDir, 'inst-b');
    fs.mkdirSync(homeDir, { recursive: true });

    const baseEnv = makeStrictIsolatedEnv(homeDir, {
      LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
      LEAF_CONSOLE_DIST_DIR: 'none',
      LEAF_TEST_FAST_SQLITE: '1',
      LEAF_SKIP_CLI_AUTH_PROBE: '1',
      LEAF_MODEL_PROVIDER: 'mock',
    });

    const stackDefault = await startLeafStack(
      { mode: 'local', processModel: 'inline', dataDir: defaultDataDir, gatewayHost: '127.0.0.1', gatewayPort: 0, runnerCount: 0 },
      baseEnv,
    );
    const stackB = await startLeafStack(
      { mode: 'local', processModel: 'inline', dataDir: customDirB, gatewayHost: '127.0.0.1', gatewayPort: 0, runnerCount: 0 },
      baseEnv,
    );

    try {
      const runBin = (
        bin: string,
        args: string[],
        extraEnv: NodeJS.ProcessEnv = {},
      ): Promise<{ status: number | null; stdout: string; stderr: string }> =>
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [bin, ...args], {
            cwd: tmpDir,
            env: makeStrictIsolatedEnv(homeDir, {
              LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
              ...extraEnv,
            }),
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
          }, 15_000);
          child.stdout.setEncoding('utf8');
          child.stderr.setEncoding('utf8');
          child.stdout.on('data', (c) => {
            stdout += c;
          });
          child.stderr.on('data', (c) => {
            stderr += c;
          });
          child.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
          child.on('close', (status) => {
            clearTimeout(timer);
            resolve({ status, stdout, stderr });
          });
        });

      // A. `leaf policy` supports top-level & subcommand `--data-dir` (even when ambient LEAF_DATA_DIR points elsewhere)
      const pollutedAmbient = { LEAF_DATA_DIR: customDirA, LEAF_ROOT_TOKEN_SECRET: 'wrong-ambient-secret' };
      const pSet = await runBin(
        BIN_LEAF,
        ['policy', 'set', 'compactAtTokens', '135000', '--data-dir', customDirB, '--json'],
        pollutedAmbient,
      );
      assert.equal(pSet.status, 0, pSet.stderr);
      assert.equal(JSON.parse(pSet.stdout).policy.compactAtTokens, 135_000);

      for (const policyArgs of [
        ['policy', 'get', '--data-dir', customDirB, '--json'],
        ['policy', '--data-dir', customDirB, 'get', '--json'],
        ['--data-dir', customDirB, 'policy', 'get', '--json'],
        ['--json', `--data-dir=${customDirB}`, 'policy', 'get'],
      ]) {
        const res = await runBin(BIN_LEAF, policyArgs, pollutedAmbient);
        assert.equal(res.status, 0, `failed for ${policyArgs.join(' ')}: ${res.stderr}`);
        const snap = JSON.parse(res.stdout) as { policy: { compactAtTokens?: number }; path: string };
        assert.equal(snap.policy.compactAtTokens, 135_000);
        assert.equal(fs.realpathSync(path.dirname(snap.path)), fs.realpathSync(customDirB));
      }

      // B. `leaf ctx` supports top-level & subcommand `--data-dir` and preserves literal `--data-dir` after `--`
      for (const ctxArgs of [
        ['ctx', 'status', '--data-dir', customDirB, '--json'],
        ['ctx', '--data-dir', customDirB, 'status', '--json'],
        ['--data-dir', customDirB, 'ctx', 'status', '--json'],
        ['--json', 'ctx', 'status', `--data-dir=${customDirB}`],
      ]) {
        const res = await runBin(BIN_LEAF, ctxArgs, pollutedAmbient);
        assert.equal(res.status, 0, `failed for ${ctxArgs.join(' ')}: ${res.stderr}`);
        assert.equal(JSON.parse(res.stdout).actorId, 'root');
      }

      const postLiteral = await runBin(
        BIN_LEAF,
        ['ctx', 'post', '--to', 'root', '--data-dir', customDirB, '--json', '--', '--data-dir', 'literal-body'],
        pollutedAmbient,
      );
      assert.equal(postLiteral.status, 0, postLiteral.stderr);
      const inboxCheck = await runBin(BIN_LEAF, ['ctx', 'inbox', '--history', '--data-dir', customDirB, '--json']);
      assert.equal(inboxCheck.status, 0, inboxCheck.stderr);
      assert.match(inboxCheck.stdout, /--data-dir literal-body/);

      // Missing / duplicate `--data-dir` exits 2
      for (const badArgs of [
        ['ctx', 'status', '--data-dir'],
        ['policy', 'get', '--data-dir='],
        ['--data-dir', customDirB, 'ctx', 'status', '--data-dir', customDirB],
      ]) {
        const bad = await runBin(BIN_LEAF, badArgs);
        assert.equal(bad.status, 2, `expected exit 2 for ${badArgs.join(' ')}`);
      }

      // C. External human terminal WITH ambient CODEX_THREAD_ID / CODEX_SESSION_ID (no worker markers):
      //    - `leaf ctx status` and `leaf policy get` succeed against default local data dir
      //    - `leaf ctx status --data-dir <dir>` succeeds
      const codexTerminalEnv = {
        CODEX_THREAD_ID: 'external-human-codex-shell',
        CODEX_SESSION_ID: 'external-codex-sess-1',
      };
      const extCtxDefault = await runBin(BIN_LEAF, ['ctx', 'status', '--json'], codexTerminalEnv);
      assert.equal(extCtxDefault.status, 0, extCtxDefault.stderr);
      assert.equal(JSON.parse(extCtxDefault.stdout).actorId, 'root');

      const extPolicyDefault = await runBin(BIN_LEAF, ['policy', 'get', '--json'], codexTerminalEnv);
      assert.equal(extPolicyDefault.status, 0, extPolicyDefault.stderr);
      assert.equal(JSON.parse(extPolicyDefault.stdout).policy.compactAtTokens, undefined);

      const extCtxExplicit = await runBin(BIN_LEAF, ['ctx', 'status', '--data-dir', customDirB, '--json'], codexTerminalEnv);
      assert.equal(extCtxExplicit.status, 0, extCtxExplicit.stderr);

      // D. Managed Worker / sandboxed isolation boundary:
      //    1) Bare `ctx` (agent CLI) under CODEX_THREAD_ID without LEAF_DATA_DIR / --data-dir STILL fails closed
      const bareCtxLostRoute = await runBin(BIN_CTX, ['status', '--json'], codexTerminalEnv);
      assert.notEqual(bareCtxLostRoute.status, 0);
      assert.match(bareCtxLostRoute.stderr, /Missing Leaf instance routing/);

      //    2) `leaf ctx` WITH any managed worker/turn/isolated marker and missing route STILL fails closed
      for (const workerMarker of [
        { LEAF_ACTOR_ID: 'del-model-1234' },
        { LEAF_TURN_ID: 'turn-99' },
        { LEAF_WORKTREE_ROOT: tmpDir },
        { LEAF_ISOLATED_INSTANCE: '1' },
      ]) {
        const blocked = await runBin(BIN_LEAF, ['ctx', 'status', '--json'], {
          ...codexTerminalEnv,
          ...workerMarker,
        });
        assert.notEqual(blocked.status, 0);
        assert.match(blocked.stderr, /Missing Leaf instance routing/);
      }

      //    3) Active capability proxy (`LEAF_CTX_PROXY_SOCK`) strictly forbids `--data-dir` bypass
      assert.throws(
        () =>
          loadCtxEnv(
            {
              HOME: homeDir,
              LEAF_CTX_PROXY_SOCK: path.join(tmpDir, 'worker-proxy.sock'),
              LEAF_ACTOR_ID: 'worker-1',
            },
            tmpDir,
            { dataDir: customDirB, invokedViaLeaf: true },
          ),
        /Cannot use --data-dir inside an active capability-proxied Leaf session/,
      );
    } finally {
      await stackB.stop('TEST_CLEANUP');
      await stackDefault.stop('TEST_CLEANUP');
    }
  });

  it('3. passwordless `leaf up --mode server` fails fast before spawning daemons, while passphrase server and zero-passphrase `--mode local` work', { timeout: 45_000 }, async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-server-auth-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const homeDir = path.join(tmpDir, 'home');
    const badServerDir = path.join(tmpDir, 'bad-server');
    const goodServerDir = path.join(tmpDir, 'good-server');
    const localDir = path.join(tmpDir, 'local-zero-pass');
    fs.mkdirSync(homeDir, { recursive: true });

    const baseEnv = makeStrictIsolatedEnv(homeDir, {
      LEAF_CONSOLE_DIST_DIR: 'none',
      LEAF_TEST_FAST_SQLITE: '1',
      LEAF_SKIP_CLI_AUTH_PROBE: '1',
      LEAF_MODEL_PROVIDER: 'mock',
    });

    // A. CLI subprocess `leaf up --mode server` without passphrase fails fast with non-zero exit & clear guidance, 0 files/daemons spawned
    const unauthCli = spawnSync(
      process.execPath,
      [BIN_LEAF, 'up', '--mode', 'server', '--data-dir', badServerDir, '--port', '0', '--runners', '0'],
      { cwd: tmpDir, env: baseEnv, encoding: 'utf8', timeout: 15_000 },
    );
    assert.notEqual(unauthCli.status, 0);
    assert.doesNotMatch(unauthCli.stdout, /leaf\.ready/);
    assert.match(unauthCli.stderr, /LEAF_AUTH_PASSPHRASE/);
    assert.equal(readLocalInlineRuntimeState(badServerDir), null);
    assert.equal(fs.existsSync(path.join(badServerDir, 'state.db')), false);

    // Whitespace passphrase, explicit LAN IP, and loopback with LEAF_REQUIRE_AUTH=1 also fail fast
    await assert.rejects(
      () =>
        startLeafStack(
          { mode: 'server', dataDir: badServerDir, gatewayPort: 0, runnerCount: 0 },
          { ...baseEnv, LEAF_AUTH_PASSPHRASE: '   ' },
        ),
      /LEAF_AUTH_PASSPHRASE/,
    );
    await assert.rejects(
      () =>
        startLeafStack(
          { mode: 'server', dataDir: badServerDir, gatewayHost: '127.0.0.1', gatewayPort: 0, runnerCount: 0 },
          { ...baseEnv, LEAF_REQUIRE_AUTH: '1' },
        ),
      /LEAF_AUTH_PASSPHRASE/,
    );

    // B. Server mode WITH LEAF_AUTH_PASSPHRASE boots and authenticates cleanly
    const serverPass = 'test-strong-passphrase-server-auth';
    const serverStack = await startLeafStack(
      { mode: 'server', dataDir: goodServerDir, gatewayPort: 0, runnerCount: 0 },
      { ...baseEnv, LEAF_AUTH_PASSPHRASE: serverPass },
    );
    try {
      const unauthBoot = await fetch(`${serverStack.ready.gateway.url}/api/bootstrap`);
      assert.equal(unauthBoot.status, 401);
      const loginRes = await fetch(`${serverStack.ready.gateway.url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ passphrase: serverPass }),
      });
      assert.equal(loginRes.status, 200);
    } finally {
      await serverStack.stop('TEST_CLEANUP');
    }

    // C. Default `--mode local` zero-passphrase experience remains 100% intact, and `--data-dir`
    //    strips ambient foreign host LEAF_AUTH_PASSPHRASE / LEAF_EDITOR_TOKEN / LEAF_SESSION_SECRET / LEAF_REQUIRE_AUTH=1
    const localStack = await startLeafStack(
      { mode: 'local', dataDir: localDir, gatewayPort: 0, runnerCount: 0 },
      {
        ...baseEnv,
        LEAF_DATA_DIR: goodServerDir,
        LEAF_REQUIRE_AUTH: '1',
        LEAF_AUTH_PASSPHRASE: 'leaked-host-prod-passphrase',
        LEAF_EDITOR_TOKEN: 'leaked-host-prod-editor-token',
        LEAF_SESSION_SECRET: 'leaked-host-prod-session-secret',
      },
    );
    try {
      const bootRes = await fetch(`${localStack.ready.gateway.url}/api/bootstrap`);
      assert.equal(bootRes.status, 200);
    } finally {
      await localStack.stop('TEST_CLEANUP');
    }
  });
});

describe('CLI setup onboardingCompleted preservation, Web onboarding -> leaf node doctor, and live setup -> Gateway overlay sync', () => {
  it('never pre-writes onboardingCompleted: false on an already-onboarded workspace when CLI readiness probe is unknown/unready, while still writing false on fresh unready workspaces', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-setup-onboard-cli-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const homeDir = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    // Create a fake `claude` binary whose `auth status` fails/returns ambiguous output -> authStatus: 'unknown'
    makeFakeExecutable(
      binDir,
      'claude',
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.0.0"; exit 0; fi\nexit 2\n',
    );
    const settingsPath = path.join(dataDir, 'settings.json');
    fs.writeFileSync(
      settingsPath,
      `${JSON.stringify(
        {
          onboardingCompleted: true,
          rootRuntime: 'api',
          projectRuntime: 'api',
          providerKind: 'openai',
          activeProviderKind: 'openai',
          'model.root': 'gpt-5',
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );

    const env: NodeJS.ProcessEnv = {
      HOME: homeDir,
      PATH: `${binDir}:/usr/bin:/bin`,
      LEAF_DATA_DIR: dataDir,
    };

    // Attempt switching an already-onboarded workspace to a CLI whose auth probe is unconfirmed ('unknown')
    const res = await runLeafSetup({
      runtime: 'claude',
      dataDir,
      homeDir,
      env,
      skipLocalModels: true,
      timeoutMs: 500,
    });
    assert.equal(res.ok, false);
    assert.equal(res.doctor.ready, false);
    const persisted = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    assert.equal(
      persisted.onboardingCompleted,
      true,
      'already-onboarded workspace must preserve onboardingCompleted: true when setup readiness fails/times out',
    );

    // Contrast: fresh non-onboarded workspace with unconfirmed CLI MUST NOT persist half-baked settings.json without policy.json
    const freshDir = path.join(root, 'fresh-data');
    fs.mkdirSync(freshDir, { recursive: true });
    const freshRes = await runLeafSetup({
      runtime: 'claude',
      dataDir: freshDir,
      homeDir,
      env: { ...env, LEAF_DATA_DIR: freshDir },
      skipLocalModels: true,
      timeoutMs: 500,
    });
    assert.equal(freshRes.ok, false);
    assert.equal(freshRes.configured, false);
    assert.deepEqual(freshRes.filesWritten, []);
    assert.equal(freshRes.doctor.ready, false);
    assert.equal(fs.existsSync(path.join(freshDir, 'settings.json')), false);
    assert.equal(fs.existsSync(path.join(freshDir, 'policy.json')), false);
  });

  it('Web setup immediately passes leaf node doctor --data-dir --json, and online leaf setup --force --runtime claude updates live Gateway without restart', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-setup-onboard-e2e-'));
    const homeDir = path.join(root, 'home');
    const dataDir = path.join(root, 'data');
    const tracesDir = path.join(root, 'traces');
    const runDir = path.join(root, 'run');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    // Create a fake authenticated `claude` CLI binary + credential file
    makeFakeExecutable(
      binDir,
      'claude',
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.0.0"; exit 0; fi\nif [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo \'{"loggedIn":true}\'; exit 0; fi\nexit 0\n',
    );
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'fake-token-for-test' } }),
      { mode: 0o600 },
    );

    const dbPath = path.join(dataDir, 'state.db');
    const socketPath = resolveIpcEndpoint({ dataDir, role: 'kernel' }).address;
    const env: NodeJS.ProcessEnv = {
      HOME: homeDir,
      PATH: `${binDir}:/usr/bin:/bin`,
      LEAF_DATA_DIR: dataDir,
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_GATEWAY_AUTH: 'off',
      OPENAI_API_KEY: '',
      ANTHROPIC_API_KEY: '',
      GEMINI_API_KEY: '',
    };

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      env,
      authToken: null,
    });
    await kernel.start();
    const kc = new KernelClient(socketPath, { env, authToken: null });
    await kc.connect();
    await kc.request({
      op: 'actor.upsert',
      actor: { id: 'agent1', kind: 'root', name: 'Leaf', status: 'idle', workDir: homeDir },
    });

    const gw = await startGateway({
      host: '127.0.0.1',
      port: 0,
      socketPath,
      env,
    });
    t.after(async () => {
      await gw.close().catch(() => {});
      await kc.close().catch(() => {});
      await kernel.close().catch(() => {});
      try { db.close(); } catch { /* ignore */ }
      fs.rmSync(root, { recursive: true, force: true });
    });

    const gwUrl = gw.address().url;

    // 1. Web onboarding completes with local_cli claude -> writes node-setup-policy.json
    const cliOnboard = await fetch(`${gwUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ onboardingCompleted: true, rootRuntime: 'claude-cli', 'model.root': 'claude-sonnet-4-5' }),
    });
    assert.equal(cliOnboard.status, 200);
    assert.equal(fs.existsSync(path.join(dataDir, NODE_SETUP_POLICY_FILENAME)), true);

    // 2. `leaf node doctor --data-dir <dir> --json` immediately passes (exitCode: 0)
    let doctorOut = '';
    const cliOpts: RunLeafNodeCliOptions = {
      env,
      homeDir,
      setupDrivers: new RuntimeDriverRegistry([makeStubDriver('claude')]),
      localNodeState: 'running',
      stdout: (chunk) => {
        doctorOut += chunk;
      },
      stderr: () => {},
    };
    const doctorCode = await runLeafNodeCli(['doctor', '--data-dir', dataDir, '--json'], cliOpts);
    assert.equal(doctorCode, 0, doctorOut);
    const doctorJson = JSON.parse(doctorOut) as DoctorReport;
    assert.equal(doctorJson.exitCode, 0);
    assert.equal(doctorJson.defaultRuntime, 'claude');

    // 3. Switch via Web onboarding to OpenAI GPT-5 (populates ctx.settingsOverlay with api / gpt-5)
    const apiOnboard = await fetch(`${gwUrl}/api/settings/provider-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'openai',
        model: 'gpt-5',
        apiKey: 'sk-live-sync-test-1234',
      }),
    });
    assert.equal(apiOnboard.status, 200);

    // 4. Run online `leaf setup --force --runtime claude --gateway-url <url>` against live Gateway
    const setupRes = await runLeafSetup({
      force: true,
      runtime: 'claude',
      dataDir,
      homeDir,
      gatewayUrl: gwUrl,
      env,
      skipLocalModels: true,
    });
    assert.equal(setupRes.ok, true, JSON.stringify(setupRes.warnings));
    assert.equal(setupRes.liveSync, 'applied');

    // 5. Without restarting Gateway, GET /api/settings and GET /api/onboarding/status immediately reflect claude-cli
    const settingsRes = await fetch(`${gwUrl}/api/settings`);
    assert.equal(settingsRes.status, 200);
    const settingsBody = (await settingsRes.json()) as { settings: Record<string, unknown> };
    assert.equal(settingsBody.settings.rootRuntime, 'claude-cli');
    assert.equal(settingsBody.settings.projectRuntime, 'claude-cli');
    assert.equal(settingsBody.settings['model.root'], undefined);
    assert.equal(settingsBody.settings.defaultModel, undefined);

    const statusRes = await fetch(`${gwUrl}/api/onboarding/status`);
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as Record<string, unknown>;
    assert.equal(statusBody.rootRuntime, 'claude-cli');
    assert.equal(statusBody.providerKind, 'local_cli');
  });
});
