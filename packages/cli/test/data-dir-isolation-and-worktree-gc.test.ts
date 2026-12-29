import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { describe, it, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildCleanGitEnv, createWorktreeDriver } from '../../execd/src/index.ts';
import { KernelClient, mintRootToken, openKernelDb } from '../../kernel/src/index.ts';
import { loadNodeTokensFromEnv } from '../../node/src/index.ts';
import { resolveInstanceRootTokenSecretPath } from '../../platform/src/index.ts';
import {
  buildLeafStackEnv,
  EXPLICIT_DATA_DIR_ALLOWED_LEAF_ENV_KEYS,
  hasForeignLeafInstanceEnv,
  loadLeafUpConfig,
  stripExplicitDataDirEnv,
} from '../src/config.ts';
import { EXPLICIT_DATA_DIR_ISOLATED_ENV_KEYS } from './helpers/clean-ctx-env.ts';
import { loadCtxEnv } from '../src/ctx/env.ts';
import { buildLocalInlineEnv } from '../src/local-inline.ts';
import {
  createLocalWorktreePruner,
  isSafeWorktreeContainerDir,
  scanLocalWorktreeLandscape,
} from '../src/local-worktree-gc.ts';
import { startLeafStack } from '../src/up.ts';
import { makeIsolatedHomeEnv } from './helpers/clean-ctx-env.ts';
import { git, initTempGitRepo } from './helpers/git.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BIN_LEAF = path.join(REPO_ROOT, 'packages/cli/bin', 'leaf.mjs');

function backdateTreeSync(targetPath: string, mtimeMs: number): void {
  const date = new Date(mtimeMs);
  const stat = fs.lstatSync(targetPath);
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(targetPath)) {
      backdateTreeSync(path.join(targetPath, entry), mtimeMs);
    }
  }
  if (!stat.isSymbolicLink()) {
    fs.utimesSync(targetPath, date, date);
  }
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  intervalMs = 30,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.equal(await predicate(), true, `Timed out after ${timeoutMs}ms waiting for condition`);
}

function attemptWsNodeUpgrade(
  gatewayUrl: string,
  bearerToken: string,
): Promise<{ upgraded: boolean; statusCode: number }> {
  const parsed = new URL('/ws/node', gatewayUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: parsed.hostname,
      port: Number(parsed.port),
      path: parsed.pathname,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        Authorization: `Bearer ${bearerToken}`,
      },
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve({ upgraded: true, statusCode: 101 });
    });
    req.on('response', (res) => {
      res.resume();
      resolve({ upgraded: false, statusCode: res.statusCode ?? 0 });
    });
    req.on('error', reject);
    req.end();
  });
}

function createHostLeakFixture(t: TestContext) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-datadir-iso-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const homeDir = path.join(tmpDir, 'clean-home');
  const hostProdDir = path.join(tmpDir, 'host-prod');
  const hostDataDir = path.join(hostProdDir, 'data');
  const hostWorkRoot = path.join(hostProdDir, 'work-root');
  const hostWorkspaceDir = path.join(hostProdDir, 'workspace');
  const hostWorktreeBaseDir = path.join(hostProdDir, 'worktrees');
  const hostCmdWorktreeRoot = path.join(hostProdDir, 'cmd-worktrees');
  const hostAgyHomesDir = path.join(hostProdDir, 'agy-homes');
  const hostDelegateHomesDir = path.join(hostProdDir, 'delegate-homes');
  const hostEphemeralHomeRoot = path.join(hostProdDir, 'ephemeral-homes');
  const isolatedDir = path.join(tmpDir, 'isolated');

  for (const dir of [
    homeDir,
    hostDataDir,
    hostWorkRoot,
    hostWorkspaceDir,
    hostWorktreeBaseDir,
    hostCmdWorktreeRoot,
    hostAgyHomesDir,
    hostDelegateHomesDir,
    hostEphemeralHomeRoot,
    isolatedDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Vector 2 seed: secret host files across every work-root env var
  const secretNeedle = 'TOP_SECRET_HOST_PLAN_42';
  fs.writeFileSync(path.join(hostWorkRoot, 'roadmap.md'), `# Host Roadmap\n${secretNeedle}\n`, 'utf8');
  fs.writeFileSync(path.join(hostWorkspaceDir, 'ws-secret.md'), `${secretNeedle}_WS\n`, 'utf8');
  fs.writeFileSync(path.join(hostWorktreeBaseDir, 'wt-secret.md'), `${secretNeedle}_WT\n`, 'utf8');
  fs.writeFileSync(path.join(hostCmdWorktreeRoot, 'cmd-secret.md'), `${secretNeedle}_CMD\n`, 'utf8');

  // Vector 4 seed: backdate both host agy-homes/ephemeral-home AND isolated orphan agy-home by 3 hours
  // (> DEFAULT_ORPHAN_MIN_AGE_MS=10m and > DEFAULT_ONESHOT_EPHEMERAL_MIN_AGE_MS=2h) so GC immediately
  // reaps whichever agy-homes directory it actually targets.
  const threeHoursAgoMs = Date.now() - 3 * 60 * 60 * 1000;
  const hostWorkerHome = path.join(hostAgyHomesDir, 'del-sim-host-worker-001');
  const hostWorkerStateFile = path.join(hostWorkerHome, '.gemini', 'state.json');
  fs.mkdirSync(path.dirname(hostWorkerStateFile), { recursive: true });
  fs.writeFileSync(hostWorkerStateFile, JSON.stringify({ hostWorker: 'must-survive' }), 'utf8');
  backdateTreeSync(hostWorkerHome, threeHoursAgoMs);

  const hostEphemeralOneShot = path.join(hostEphemeralHomeRoot, 'leaf-oneshot-p999999-host');
  fs.mkdirSync(hostEphemeralOneShot, { recursive: true });
  fs.writeFileSync(path.join(hostEphemeralOneShot, 'marker.json'), '{"host":true}', 'utf8');
  backdateTreeSync(hostEphemeralOneShot, threeHoursAgoMs);

  const isolatedOrphanHome = path.join(isolatedDir, 'agy-homes', 'del-sim-isolated-orphan-001');
  const isolatedOrphanStateFile = path.join(isolatedOrphanHome, '.gemini', 'state.json');
  fs.mkdirSync(path.dirname(isolatedOrphanStateFile), { recursive: true });
  fs.writeFileSync(isolatedOrphanStateFile, JSON.stringify({ orphan: 'reap-me' }), 'utf8');
  backdateTreeSync(isolatedOrphanHome, threeHoursAgoMs);

  const hostVaultSecret = 'host-prod-vault-hmac-secret-fedcba9876543210fedcba9876543210';
  const hostRootSecret = 'host-prod-root-token-secret-111122223333444455556666';
  const hostVaultEncKey = crypto.randomBytes(32).toString('hex');
  const hostNodeToken = 'host-prod-node-bearer-token-secret-99887766554433221100';
  const hostNodeTokensJson = JSON.stringify({ 'host-prod-node-01': hostNodeToken });

  // Sanity-check that hostNodeTokensJson is a valid token payload accepted by loadNodeTokensFromEnv
  assert.equal(loadNodeTokensFromEnv({ LEAF_NODE_TOKENS_JSON: hostNodeTokensJson }).length, 1);

  // Clean-room `env -i`-equivalent base environment (zero inherited process.env LEAF_* vars)
  // injected with a simulated foreign host instance environment payload.
  const pollutedHostEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    TMPDIR: os.tmpdir(),
    // Safe test runtime acceleration knobs (explicitly allowlisted)
    LEAF_CONSOLE_DIST_DIR: 'none',
    LEAF_TEST_FAST_SQLITE: '1',
    LEAF_SKIP_CLI_AUTH_PROBE: '1',
    LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
    LEAF_SKIP_SHELL_ENV_HYDRATE: '1',
    LEAF_MODEL_PROVIDER: 'mock',
    LEAF_AGY_HOMES_GC_INITIAL_DELAY_MS: '20',
    LEAF_AGY_HOMES_GC_INTERVAL_MS: '80',
    // Polluted host instance routing, HMAC/vault secrets, work roots, node tokens, agy-homes & auth/IM secrets
    LEAF_DATA_DIR: hostDataDir,
    LEAF_STATE_DB: path.join(hostDataDir, 'state.db'),
    LEAF_TRACES_DIR: path.join(hostDataDir, 'traces'),
    LEAF_KERNEL_SOCK: path.join(hostDataDir, 'kernel.sock'),
    LEAF_VAULT_HMAC_SECRET: hostVaultSecret,
    LEAF_VAULT_ENCRYPTION_KEY: hostVaultEncKey,
    LEAF_ROOT_TOKEN_SECRET: hostRootSecret,
    LEAF_WORK_FILE_ROOTS: hostWorkRoot,
    LEAF_WORK_PATH_ALIASES: JSON.stringify({ '@host-prod': hostWorkRoot }),
    LEAF_WORKSPACE_DIR: hostWorkspaceDir,
    LEAF_WORKTREE_BASE_DIR: hostWorktreeBaseDir,
    LEAF_COMMAND_WORKTREE_ROOT: hostCmdWorktreeRoot,
    LEAF_HOME: hostProdDir,
    LEAF_NODE_TOKENS_JSON: hostNodeTokensJson,
    LEAF_AGY_HOMES_DIR: hostAgyHomesDir,
    LEAF_DELEGATE_HOMES_DIR: hostDelegateHomesDir,
    LEAF_EPHEMERAL_HOME_ROOT: hostEphemeralHomeRoot,
    LEAF_DELEGATE_EPHEMERAL_HOME_ROOT: hostEphemeralHomeRoot,
    LEAF_SESSION_SECRET: 'host-prod-session-cookie-secret-abcdef123456',
    LEAF_AUTH_PASSPHRASE: 'host-prod-owner-passphrase-should-never-leak',
    LEAF_EDITOR_TOKEN: 'host-prod-editor-bearer-token-should-never-leak',
    LEAF_FEISHU_APP_ID: 'cli_host_prod_feishu_app',
    LEAF_FEISHU_APP_SECRET: 'host-prod-feishu-app-secret',
    LEAF_FEISHU_ENCRYPT_KEY: 'host-prod-feishu-encrypt-key',
    LEAF_FEISHU_VERIFICATION_TOKEN: 'host-prod-feishu-verify-token',
    LEAF_FUTURE_UNLISTED_SECRET: 'future-unlisted-secret-must-fail-closed',
  };

  return {
    tmpDir,
    homeDir,
    hostWorkRoot,
    hostWorkerHome,
    hostWorkerStateFile,
    hostEphemeralOneShot,
    isolatedDir,
    isolatedOrphanHome,
    secretNeedle,
    hostRootSecret,
    hostNodeToken,
    pollutedHostEnv,
  };
}

async function assertAllFourAttackVectorsFailClosed(params: {
  gatewayUrl: string;
  kernelSocketPath: string;
  isolatedDir: string;
  isolatedOrphanHome: string;
  hostWorkerStateFile: string;
  hostEphemeralOneShot: string;
  hostWorkRoot: string;
  secretNeedle: string;
  hostRootSecret: string;
  hostNodeToken: string;
}): Promise<void> {
  // ── Vector 1: Fresh root HMAC secret provisioned & host HMAC secret forgery rejected ──
  const rootSecretPath = resolveInstanceRootTokenSecretPath(params.isolatedDir);
  assert.equal(fs.existsSync(rootSecretPath), true, 'expected fresh isolated root-token.secret');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(rootSecretPath).mode & 0o777, 0o600);
  }
  const isolatedRootSecret = fs.readFileSync(rootSecretPath, 'utf8').trim();
  assert.ok(isolatedRootSecret.length >= 32);
  assert.notEqual(isolatedRootSecret, params.hostRootSecret);

  // Zero-passphrase local bootstrap works (host LEAF_AUTH_PASSPHRASE / LEAF_EDITOR_TOKEN did not leak)
  const bootRes = await fetch(`${params.gatewayUrl}/api/bootstrap`);
  assert.equal(bootRes.status, 200);

  // Direct Kernel RPC `policy.get` forged with host LEAF_ROOT_TOKEN_SECRET MUST fail closed,
  // while the isolated instance's own fresh root-token.secret succeeds.
  const kernelClient = new KernelClient(params.kernelSocketPath);
  await kernelClient.connect();
  try {
    await assert.rejects(
      () =>
        kernelClient.request({
          op: 'policy.get',
          actorId: 'root',
          rootToken: mintRootToken('root', params.hostRootSecret, { ttlMs: 60_000 }),
        }),
      /FORBIDDEN|invalid_root_token_signature/i,
    );
    const snap = await kernelClient.request<{ revision: number }>({
      op: 'policy.get',
      actorId: 'root',
      rootToken: mintRootToken('root', isolatedRootSecret, { ttlMs: 60_000 }),
    });
    assert.equal(snap.revision, 0);
  } finally {
    await kernelClient.close();
  }

  // ── Vector 2: Host work file roots & aliases unreadable via /api/search & /api/work-files ──
  const searchRes = await fetch(
    `${params.gatewayUrl}/api/search?q=${encodeURIComponent(params.secretNeedle)}&scope=files`,
  );
  assert.equal(searchRes.status, 200);
  const searchRaw = await searchRes.text();
  assert.equal(
    searchRaw.includes(params.secretNeedle),
    false,
    `expected zero host file leaks in /api/search, got: ${searchRaw}`,
  );
  const explicitHostPathSearch = await fetch(
    `${params.gatewayUrl}/api/search?q=${encodeURIComponent(params.secretNeedle)}&scope=files&path=${encodeURIComponent(params.hostWorkRoot)}`,
  );
  assert.equal(explicitHostPathSearch.status, 403);

  // ── Vector 3: Host LEAF_NODE_TOKENS_JSON Bearer token rejected on /ws/node ──
  const wsAttempt = await attemptWsNodeUpgrade(params.gatewayUrl, params.hostNodeToken);
  assert.equal(wsAttempt.upgraded, false, 'host remote node token must NOT upgrade /ws/node');
  assert.ok(
    wsAttempt.statusCode === 401 || wsAttempt.statusCode === 403,
    `expected 401 or 403 on /ws/node with host node token, got ${wsAttempt.statusCode}`,
  );

  // ── Vector 4: Live agyHomesGcCoordinator reaps isolated orphan while host agy-homes survives ──
  await waitForCondition(() => !fs.existsSync(params.isolatedOrphanHome), 10_000, 30);
  assert.equal(
    fs.existsSync(params.hostWorkerStateFile),
    true,
    'host LEAF_AGY_HOMES_DIR/del-sim-host-worker-001 must remain 100% untouched by isolated GC',
  );
  assert.equal(
    fs.existsSync(params.hostEphemeralOneShot),
    true,
    'host LEAF_EPHEMERAL_HOME_ROOT one-shot dir must remain 100% untouched by isolated GC',
  );
}

describe('fail-closed LEAF_* allowlist & end-to-end --data-dir environment isolation', () => {
  it('enforces a fail-closed LEAF_* allowlist aligned with Desktop instance.rs (including unknown future LEAF_* keys, Windows mixed-case, and shell hydration)', () => {
    const allowedSet = new Set<string>(EXPLICIT_DATA_DIR_ALLOWED_LEAF_ENV_KEYS);
    for (const isolatedKey of EXPLICIT_DATA_DIR_ISOLATED_ENV_KEYS) {
      assert.equal(
        allowedSet.has(isolatedKey),
        false,
        `isolated key ${isolatedKey} must never appear in EXPLICIT_DATA_DIR_ALLOWED_LEAF_ENV_KEYS`,
      );
    }

    // Verify alignment with Desktop's Rust allowlist in apps/desktop/src-tauri/src/instance.rs
    const instanceRs = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'desktop', 'src-tauri', 'src', 'instance.rs'),
      'utf8',
    );
    const rustAllowBlock = instanceRs.slice(
      instanceRs.indexOf('pub(crate) fn configure()'),
      instanceRs.indexOf('#[cfg(test)]'),
    );
    const rustLeafLiterals = [...rustAllowBlock.matchAll(/"(LEAF_[A-Z0-9_]+)"/g)].map((m) => m[1]!);
    assert.ok(rustLeafLiterals.length >= 14);
    const intentionallyPinnedOrScopedByCli = new Set([
      'LEAF_DATA_DIR',
      'LEAF_GATEWAY_HOST',
      'LEAF_GATEWAY_PORT',
      'LEAF_AUTH_PASSPHRASE',
    ]);
    for (const rustKey of rustLeafLiterals) {
      if (intentionallyPinnedOrScopedByCli.has(rustKey)) continue;
      assert.equal(
        allowedSet.has(rustKey),
        true,
        `Desktop instance.rs allowlist key ${rustKey} should be represented in CLI allowlist`,
      );
    }

    const polluted: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      HOME: '/tmp/user-home',
      OPENAI_API_KEY: 'sk-user-non-leaf-key',
      HTTPS_PROXY: 'http://127.0.0.1:8888',
      LEAF_SKIP_SHELL_ENV_HYDRATE: '1',
      LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
      LEAF_MODEL_PROVIDER: 'mock',
      LEAF_MANAGED_RUNTIME: '1',
      LEAF_MANAGED_DAILY_TOKENS: '350000000',
      LEAF_MANAGED_HOURLY_TOKENS: '175000000',
      LEAF_BUILD_ID: 'managed-build',
      LEAF_SHUTDOWN_TIMEOUT_MS: '1234',
      LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
      LEAF_VAULT_HMAC_SECRET: 'host-vault-hmac',
      LEAF_VAULT_HMAC_SECRET_FILE: '/tmp/host-vault-file',
      LEAF_VAULT_ENCRYPTION_KEY: '00'.repeat(32),
      LEAF_WORK_FILE_ROOTS: '/tmp/example-workspace/host/work',
      LEAF_WORK_PATH_ALIASES: '{"@host":"/tmp/example-workspace/host/work"}',
      LEAF_WORKSPACE_DIR: '/tmp/example-workspace/host/workspace',
      LEAF_WORKTREE_BASE_DIR: '/tmp/example-workspace/host/worktrees',
      LEAF_COMMAND_WORKTREE_ROOT: '/tmp/example-workspace/host/cmd-worktrees',
      LEAF_NODE_TOKENS_JSON: '{"n1":"tok"}',
      LEAF_AGY_HOMES_DIR: '/tmp/example-workspace/host/agy-homes',
      LEAF_DELEGATE_HOMES_DIR: '/tmp/example-workspace/host/delegate-homes',
      LEAF_EPHEMERAL_HOME_ROOT: '/dev/shm/host-ephemeral',
      LEAF_SESSION_SECRET: 'host-session-secret',
      LEAF_AUTH_PASSPHRASE: 'host-auth-passphrase',
      LEAF_EDITOR_TOKEN: 'host-editor-token',
      LEAF_FEISHU_APP_ID: 'cli_feishu',
      LEAF_FEISHU_APP_SECRET: 'feishu-secret',
      LEAF_BRAND_NEW_FUTURE_SECRET_2099: 'must-be-stripped-fail-closed',
      leaf_lowercase_sneaky_secret: 'must-be-stripped-on-posix-too',
    };

    const strippedPosix = stripExplicitDataDirEnv(polluted, 'linux');
    assert.equal(strippedPosix.OPENAI_API_KEY, 'sk-user-non-leaf-key');
    assert.equal(strippedPosix.HTTPS_PROXY, 'http://127.0.0.1:8888');
    assert.equal(strippedPosix.LEAF_SKIP_SHELL_ENV_HYDRATE, '1');
    assert.equal(strippedPosix.LEAF_MODEL_PROVIDER, 'mock');
    assert.equal(strippedPosix.LEAF_MANAGED_RUNTIME, '1');
    assert.equal(strippedPosix.LEAF_MANAGED_DAILY_TOKENS, '350000000');
    assert.equal(strippedPosix.LEAF_MANAGED_HOURLY_TOKENS, '175000000');
    assert.equal(strippedPosix.LEAF_BUILD_ID, 'managed-build');
    assert.equal(strippedPosix.LEAF_SHUTDOWN_TIMEOUT_MS, '1234');
    assert.equal(strippedPosix.LEAF_SCAN_SKIP_SYSTEM_DIRS, '1');
    for (const forbidden of [
      'LEAF_VAULT_HMAC_SECRET',
      'LEAF_VAULT_HMAC_SECRET_FILE',
      'LEAF_VAULT_ENCRYPTION_KEY',
      'LEAF_WORK_FILE_ROOTS',
      'LEAF_WORK_PATH_ALIASES',
      'LEAF_WORKSPACE_DIR',
      'LEAF_WORKTREE_BASE_DIR',
      'LEAF_COMMAND_WORKTREE_ROOT',
      'LEAF_NODE_TOKENS_JSON',
      'LEAF_AGY_HOMES_DIR',
      'LEAF_DELEGATE_HOMES_DIR',
      'LEAF_EPHEMERAL_HOME_ROOT',
      'LEAF_SESSION_SECRET',
      'LEAF_AUTH_PASSPHRASE',
      'LEAF_EDITOR_TOKEN',
      'LEAF_FEISHU_APP_ID',
      'LEAF_FEISHU_APP_SECRET',
      'LEAF_BRAND_NEW_FUTURE_SECRET_2099',
      'leaf_lowercase_sneaky_secret',
    ]) {
      assert.equal(strippedPosix[forbidden], undefined, `expected ${forbidden} to be stripped`);
    }

    // Windows mixed-case keys fail closed unless in allowlist
    const strippedWin = stripExplicitDataDirEnv(
      {
        Leaf_Model_Provider: 'mock',
        Leaf_Vault_Hmac_Secret: 'win-host-vault-secret',
        Leaf_Agy_Homes_Dir: 'C:\\host\\agy-homes',
        Leaf_Future_Unknown_Token: 'win-future-secret',
      },
      'win32',
    );
    assert.equal(strippedWin.Leaf_Model_Provider, 'mock');
    assert.equal(strippedWin.Leaf_Vault_Hmac_Secret, undefined);
    assert.equal(strippedWin.Leaf_Agy_Homes_Dir, undefined);
    assert.equal(strippedWin.Leaf_Future_Unknown_Token, undefined);

    // buildLeafStackEnv & buildLocalInlineEnv strip polluted host vars while preserving clean server auth
    const localCfg = loadLeafUpConfig({ dataDir: '/tmp/leaf-datadir-unit-isolated', gatewayPort: 0 }, polluted);
    assert.equal(localCfg.mode, 'local');
    assert.equal(localCfg.gatewayHost, '127.0.0.1');
    for (const built of [buildLeafStackEnv(localCfg, polluted), buildLocalInlineEnv(localCfg, polluted)]) {
      assert.equal(built.LEAF_VAULT_HMAC_SECRET, undefined);
      assert.equal(built.LEAF_VAULT_HMAC_SECRET_FILE, undefined);
      assert.equal(built.LEAF_WORK_FILE_ROOTS, undefined);
      assert.equal(built.LEAF_NODE_TOKENS_JSON, undefined);
      assert.equal(built.LEAF_AGY_HOMES_DIR, undefined);
      assert.equal(built.LEAF_SESSION_SECRET, undefined);
      assert.equal(built.LEAF_AUTH_PASSPHRASE, undefined);
      assert.equal(built.LEAF_EDITOR_TOKEN, undefined);
      assert.equal(built.LEAF_BRAND_NEW_FUTURE_SECRET_2099, undefined);
    }

    // Clean (non-foreign) --mode server --data-dir forwards intentional server auth, session secret,
    // reverse-proxy trust, default model, console URL, and Feishu/outbound config while stripping unknown LEAF_* vars
    const cleanServerEnv: NodeJS.ProcessEnv = {
      HOME: '/tmp/clean-server-home',
      LEAF_AUTH_PASSPHRASE: 'intentional-server-passphrase',
      LEAF_EDITOR_TOKEN: 'intentional-server-editor-token',
      LEAF_SESSION_SECRET: 'intentional-server-session-secret-0123456789abcdef',
      LEAF_TRUST_PROXY: 'true',
      LEAF_DEFAULT_MODEL: 'openai/gpt-5',
      LEAF_MODELS: 'openai/gpt-5,anthropic/claude-sonnet-4-5',
      LEAF_CONSOLE_BASE_URL: 'https://leaf.example.com',
      LEAF_FEISHU_APP_ID: 'cli_clean_feishu',
      LEAF_FEISHU_APP_SECRET: 'clean_feishu_secret',
      LEAF_OUTBOUND_ALLOW_HOSTS: 'api.openai.com',
      LEAF_BRAND_NEW_FUTURE_SECRET_2099: 'still-stripped-fail-closed',
    };
    const serverCfg = loadLeafUpConfig(
      { mode: 'server', dataDir: '/tmp/leaf-clean-server-datadir', gatewayPort: 0 },
      cleanServerEnv,
    );
    const builtServer = buildLeafStackEnv(serverCfg, cleanServerEnv);
    assert.equal(builtServer.LEAF_AUTH_PASSPHRASE, 'intentional-server-passphrase');
    assert.equal(builtServer.LEAF_EDITOR_TOKEN, 'intentional-server-editor-token');
    assert.equal(builtServer.LEAF_SESSION_SECRET, 'intentional-server-session-secret-0123456789abcdef');
    assert.equal(builtServer.LEAF_TRUST_PROXY, 'true');
    assert.equal(builtServer.LEAF_DEFAULT_MODEL, 'openai/gpt-5');
    assert.equal(builtServer.LEAF_MODELS, 'openai/gpt-5,anthropic/claude-sonnet-4-5');
    assert.equal(builtServer.LEAF_CONSOLE_BASE_URL, 'https://leaf.example.com');
    assert.equal(builtServer.LEAF_FEISHU_APP_ID, 'cli_clean_feishu');
    assert.equal(builtServer.LEAF_FEISHU_APP_SECRET, 'clean_feishu_secret');
    assert.equal(builtServer.LEAF_OUTBOUND_ALLOW_HOSTS, 'api.openai.com');
    assert.equal(builtServer.LEAF_BRAND_NEW_FUTURE_SECRET_2099, undefined);
  });

  it('clean `--mode server --data-dir` boots with LEAF_SESSION_SECRET + LEAF_AUTH_PASSPHRASE + LEAF_TRUST_PROXY + LEAF_DEFAULT_MODEL without false foreign-instance rejection', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-clean-server-boot-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dataDir = path.join(dir, 'server-data');
    const homeDir = path.join(dir, 'home');
    fs.mkdirSync(homeDir, { recursive: true });
    const passphrase = 'clean-selfhost-passphrase-0123456789';
    const sessionSecret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    const stack = await startLeafStack(
      {
        mode: 'server',
        processModel: 'inline',
        dataDir,
        gatewayHost: '127.0.0.1',
        gatewayPort: 0,
        runnerCount: 0,
        startupTimeoutMs: 15_000,
        shutdownTimeoutMs: 5_000,
      },
      {
        HOME: homeDir,
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        TMPDIR: dir,
        LEAF_SKIP_CLI_AUTH_PROBE: '1',
        LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
        LEAF_REQUIRE_AUTH: '1',
        LEAF_AUTH_PASSPHRASE: passphrase,
        LEAF_SESSION_SECRET: sessionSecret,
        LEAF_TRUST_PROXY: 'true',
        LEAF_DEFAULT_MODEL: 'openai/gpt-5',
        OPENAI_API_KEY: 'sk-clean-selfhost-key-1234567890',
      },
    );

    try {
      const httpsOrigin = stack.ready.gateway.url.replace(/^http:/, 'https:');
      const loginRes = await fetch(`${stack.ready.gateway.url}/api/session`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: httpsOrigin,
          'x-forwarded-proto': 'https',
        },
        body: JSON.stringify({ passphrase }),
      });
      assert.equal(loginRes.status, 200, 'LEAF_TRUST_PROXY=true and LEAF_AUTH_PASSPHRASE must remain intact under --data-dir');
      const cookie = loginRes.headers.get('set-cookie');
      assert.ok(cookie, 'expected session cookie');
      assert.match(cookie, /;\s*Secure\b/i, 'expected Secure session cookie when LEAF_TRUST_PROXY=true');

      const settingsRes = await fetch(`${stack.ready.gateway.url}/api/settings`, {
        headers: { cookie: cookie.split(';')[0]! },
      });
      assert.equal(settingsRes.status, 200);
      const settingsBody = (await settingsRes.json()) as { file?: { rootModel?: string }; models?: string[] };
      assert.equal(settingsBody.file?.rootModel, 'openai/gpt-5');
      assert.ok(settingsBody.models?.includes('openai/gpt-5'));
    } finally {
      await stack.stop('TEST_CLEANUP');
    }
  });

  it('CLI subprocess `leaf up --data-dir <isolatedDir> --port 0 --json` fails closed across all 4 host leak/attack vectors', async (t) => {
    const fx = createHostLeakFixture(t);

    const child = spawn(
      process.execPath,
      [BIN_LEAF, 'up', '--data-dir', fx.isolatedDir, '--port', '0', '--json'],
      {
        cwd: fx.tmpDir,
        env: fx.pollutedHostEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let stderrBuf = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk;
    });

    try {
      const readyLine = await new Promise<{
        gateway: { url: string };
        kernel: { socketPath: string; stateDbPath: string };
      }>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for leaf.ready (stderr=${stderrBuf})`));
        }, 15_000);
        const rl = readline.createInterface({ input: child.stdout });
        rl.on('line', (line) => {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{')) return;
          try {
            const parsed = JSON.parse(trimmed) as {
              event?: string;
              gateway?: { url: string };
              kernel?: { socketPath: string; stateDbPath: string };
            };
            if (parsed.event === 'leaf.ready' && parsed.gateway?.url && parsed.kernel?.socketPath) {
              clearTimeout(timer);
              rl.close();
              resolve({ gateway: parsed.gateway, kernel: parsed.kernel });
            }
          } catch {
            // ignore non-JSON output lines
          }
        });
        child.once('exit', (code, signal) => {
          clearTimeout(timer);
          rl.close();
          reject(new Error(`leaf up exited early code=${code} signal=${signal} stderr=${stderrBuf}`));
        });
      });

      assert.equal(readyLine.kernel.stateDbPath, path.join(fx.isolatedDir, 'state.db'));

      await assertAllFourAttackVectorsFailClosed({
        gatewayUrl: readyLine.gateway.url,
        kernelSocketPath: readyLine.kernel.socketPath,
        isolatedDir: fx.isolatedDir,
        isolatedOrphanHome: fx.isolatedOrphanHome,
        hostWorkerStateFile: fx.hostWorkerStateFile,
        hostEphemeralOneShot: fx.hostEphemeralOneShot,
        hostWorkRoot: fx.hostWorkRoot,
        secretNeedle: fx.secretNeedle,
        hostRootSecret: fx.hostRootSecret,
        hostNodeToken: fx.hostNodeToken,
      });

      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once('exit', (code, signal) => resolve({ code, signal }));
      });
      child.kill('SIGTERM');
      const exited = await exitPromise;
      assert.ok(
        exited.code === 0 || exited.signal === 'SIGTERM',
        `expected clean SIGTERM shutdown, got code=${exited.code} signal=${exited.signal} stderr=${stderrBuf}`,
      );
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
  });

  it('multi-process topology (`--process-model multi --data-dir <isolatedDir>`) enforces identical fail-closed guarantees across all 4 vectors', async (t) => {
    const fx = createHostLeakFixture(t);

    const stack = await startLeafStack(
      {
        mode: 'local',
        processModel: 'multi',
        dataDir: fx.isolatedDir,
        gatewayHost: '127.0.0.1',
        gatewayPort: 0,
        runnerCount: 1,
        startupTimeoutMs: 15_000,
        shutdownTimeoutMs: 5_000,
      },
      fx.pollutedHostEnv,
    );

    try {
      await assertAllFourAttackVectorsFailClosed({
        gatewayUrl: stack.ready.gateway.url,
        kernelSocketPath: stack.ready.kernel.socketPath,
        isolatedDir: fx.isolatedDir,
        isolatedOrphanHome: fx.isolatedOrphanHome,
        hostWorkerStateFile: fx.hostWorkerStateFile,
        hostEphemeralOneShot: fx.hostEphemeralOneShot,
        hostWorkRoot: fx.hostWorkRoot,
        secretNeedle: fx.secretNeedle,
        hostRootSecret: fx.hostRootSecret,
        hostNodeToken: fx.hostNodeToken,
      });
    } finally {
      await stack.stop('TEST_CLEANUP');
    }
  });
});

describe('explicit data-dir auth and worktree GC isolation', () => {
  it('keeps authentication preflight and Gateway credentials aligned across all data-dir modes', async (t: TestContext) => {
    const tmp = await fsp.mkdtemp(path.join(process.env.TMPDIR || '/tmp', 'leaf-datadir-auth-'));
    t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
    const baseEnv = makeIsolatedHomeEnv(tmp, {
      LEAF_SKIP_CLI_AUTH_PROBE: '1',
      LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
    });

    const lanDir = path.join(tmp, 'lan-editor');
    const editorToken = 'editor-token-datadir-0123456789';
    const lanStack = await startLeafStack(
      {
        mode: 'local',
        gatewayHost: '0.0.0.0',
        dataDir: lanDir,
        gatewayPort: 0,
        runnerCount: 0,
        processModel: 'inline',
      },
      { ...baseEnv, LEAF_EDITOR_TOKEN: editorToken },
    );
    try {
      const unauthenticated = await fetch(`${lanStack.ready.gateway.url}/api/bootstrap`);
      assert.equal(unauthenticated.status, 401);
      const authenticated = await fetch(`${lanStack.ready.gateway.url}/api/bootstrap`, {
        headers: { Authorization: `Bearer ${editorToken}` },
      });
      assert.equal(authenticated.status, 200);
    } finally {
      await lanStack.stop('TEST_CLEANUP');
    }

    const serverDir = path.join(tmp, 'server-passphrase');
    const serverPassphrase = 'server-passphrase-datadir-0123456789';
    const serverEnv = {
      ...baseEnv,
      LEAF_AUTH_PASSPHRASE: serverPassphrase,
      // Same-target legacy alias must not make the explicit instance look foreign.
      LEAF_KERNEL_SOCKET: path.join(serverDir, 'kernel.sock'),
    };
    const serverConfig = loadLeafUpConfig(
      {
        mode: 'server',
        gatewayHost: '127.0.0.1',
        dataDir: serverDir,
        gatewayPort: 0,
        runnerCount: 0,
        processModel: 'inline',
      },
      serverEnv,
    );
    const serverStackEnv = buildLeafStackEnv(serverConfig, serverEnv);
    assert.equal(serverStackEnv.LEAF_AUTH_PASSPHRASE, serverPassphrase);
    assert.equal(serverStackEnv.LEAF_KERNEL_SOCKET, undefined);
    assert.equal(serverStackEnv.LEAF_WORKTREE_BASE_DIR, path.join(serverDir, 'worktrees'));
    const serverStack = await startLeafStack(
      {
        mode: 'server',
        gatewayHost: '127.0.0.1',
        dataDir: serverDir,
        gatewayPort: 0,
        runnerCount: 0,
        processModel: 'inline',
      },
      serverEnv,
    );
    try {
      const unauthenticated = await fetch(`${serverStack.ready.gateway.url}/api/bootstrap`);
      assert.equal(unauthenticated.status, 401);
      const login = await fetch(`${serverStack.ready.gateway.url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ passphrase: serverPassphrase }),
      });
      assert.equal(login.status, 200);
    } finally {
      await serverStack.stop('TEST_CLEANUP');
    }

    const foreignDataDir = path.join(tmp, 'foreign-host');
    const foreignEnv = {
      ...baseEnv,
      LEAF_DATA_DIR: foreignDataDir,
      LEAF_STATE_DB: path.join(foreignDataDir, 'state.db'),
      LEAF_TRACES_DIR: path.join(foreignDataDir, 'traces'),
      LEAF_KERNEL_SOCKET: path.join(foreignDataDir, 'kernel.sock'),
      LEAF_REQUIRE_AUTH: '1',
      LEAF_AUTH_PASSPHRASE: 'foreign-host-passphrase',
    };

    const loopbackDir = path.join(tmp, 'foreign-local-loopback');
    const loopbackStack = await startLeafStack(
      {
        mode: 'local',
        gatewayHost: '127.0.0.1',
        dataDir: loopbackDir,
        gatewayPort: 0,
        runnerCount: 0,
        processModel: 'inline',
      },
      foreignEnv,
    );
    try {
      const boot = await fetch(`${loopbackStack.ready.gateway.url}/api/bootstrap`);
      assert.equal(boot.status, 200);
      const loopbackConfig = loadLeafUpConfig(
        {
          mode: 'local',
          gatewayHost: '127.0.0.1',
          dataDir: loopbackDir,
          gatewayPort: 0,
          runnerCount: 0,
          processModel: 'inline',
        },
        foreignEnv,
      );
      const loopbackEnv = buildLeafStackEnv(loopbackConfig, foreignEnv);
      assert.equal(loopbackEnv.LEAF_REQUIRE_AUTH, undefined);
      assert.equal(loopbackEnv.LEAF_AUTH_PASSPHRASE, undefined);
    } finally {
      await loopbackStack.stop('TEST_CLEANUP');
    }

    const foreignServerDir = path.join(tmp, 'foreign-server-fail-closed');
    await assert.rejects(
      () =>
        startLeafStack(
          {
            mode: 'server',
            gatewayHost: '127.0.0.1',
            dataDir: foreignServerDir,
            gatewayPort: 0,
            runnerCount: 0,
            processModel: 'inline',
          },
          foreignEnv,
        ),
      (err: Error & { code?: string; exitCode?: number }) =>
        err.code === 'LEAF_SERVER_AUTH_REQUIRED' &&
        err.exitCode === 1 &&
        /LEAF_AUTH_PASSPHRASE/.test(err.message),
    );
    assert.equal(fs.existsSync(path.join(foreignServerDir, 'state.db')), false);
  });

  it('does not let an explicit data-dir instance prune an active worktree under another instance HOME/xwt', async (t: TestContext) => {
    const tmp = await fsp.mkdtemp(path.join(process.env.TMPDIR || '/tmp', 'leaf-datadir-gc-'));
    t.after(() => fsp.rm(tmp, { recursive: true, force: true }));
    const baseEnv = makeIsolatedHomeEnv(tmp, {
      LEAF_SKIP_CLI_AUTH_PROBE: '1',
      LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
      LEAF_WORKTREE_GC_INTERVAL_MS: '0',
    });
    const repoDir = path.join(tmp, 'repo');
    await initTempGitRepo(repoDir, { env: buildCleanGitEnv(baseEnv) });

    const hostWorktreeBase = path.join(baseEnv.HOME!, 'xwt', 'demo-repo');
    const driver = createWorktreeDriver('git', hostWorktreeBase);
    const live = await driver.create({
      sourceDir: repoDir,
      id: 'del-live-host-1',
      branch: 'leaf/del-live-host-1/head',
      baseDir: hostWorktreeBase,
    });

    const instanceADataDir = path.join(tmp, 'instance-a');
    const instanceAEnv = { ...baseEnv, LEAF_DATA_DIR: instanceADataDir };
    const stackA = await startLeafStack(
      { mode: 'local', gatewayPort: 0, runnerCount: 0, processModel: 'inline' },
      instanceAEnv,
    );
    let stackB: Awaited<ReturnType<typeof startLeafStack>> | undefined;
    try {
      const db = openKernelDb(stackA.ready.kernel.stateDbPath, { env: instanceAEnv });
      try {
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, work_dir, updated_at)
             VALUES ('del-live-host-1', 'worker', 'del-live-host-1', 'running', ?, ?)`,
          )
          .run(live.worktreeDir, Date.now());
      } finally {
        db.close();
      }

      const instanceBDataDir = path.join(tmp, 'instance-b');
      const instanceBConfig = loadLeafUpConfig(
        { mode: 'local', dataDir: instanceBDataDir, gatewayPort: 0, runnerCount: 0, processModel: 'inline' },
        instanceAEnv,
      );
      const instanceBEnv = buildLeafStackEnv(instanceBConfig, instanceAEnv);
      assert.equal(instanceBEnv.LEAF_WORKTREE_BASE_DIR, path.join(instanceBDataDir, 'worktrees'));
      stackB = await startLeafStack(
        { mode: 'local', dataDir: instanceBDataDir, gatewayPort: 0, runnerCount: 0, processModel: 'inline' },
        instanceAEnv,
      );

      const landscape = await scanLocalWorktreeLandscape({
        dataDir: instanceBDataDir,
        stateDbPath: stackB.ready.kernel.stateDbPath,
        env: instanceBEnv,
      });
      assert.equal(landscape.worktrees.some((worktree) => worktree.path === path.resolve(live.worktreeDir)), false);

      assert.ok(stackB.worktreeGcCoordinator);
      const pass = await stackB.worktreeGcCoordinator!.runOnce({ minAgeMs: 0 });
      assert.equal(pass.ran, true);
      assert.equal(pass.report?.errors.length, 0, JSON.stringify(pass.report?.errors));
      assert.equal(fs.existsSync(live.worktreeDir), true);
      assert.match(
        await git(repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/leaf/'], {
          env: buildCleanGitEnv(baseEnv),
        }),
        /leaf\/del-live-host-1\/head/,
      );
    } finally {
      await stackB?.stop('TEST_CLEANUP');
      await stackA.stop('TEST_CLEANUP');
      await driver
        .cleanup(live, { skipArchive: true, deleteBranch: true, forceDeleteBranch: true, awaitTrashDrain: true })
        .catch(() => {});
    }
  });
});

describe('worktree GC symlink and container isolation', () => {
  it('rejects symlinked containers before realpath and keeps an explicit data-dir fail-closed', async (t: TestContext) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-wt-symlink-gc-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));

    const env = makeIsolatedHomeEnv(root, { LEAF_WORKTREE_GC_INTERVAL_MS: '0' });
    const repo = path.join(root, 'repo');
    const hostBase = path.join(root, 'host-worktrees');
    await initTempGitRepo(repo, { env: buildCleanGitEnv(env) });
    const driver = createWorktreeDriver('git', hostBase);
    const live = await driver.create({
      sourceDir: repo,
      id: 'live-host',
      branch: 'leaf/live-host/head',
      baseDir: hostBase,
    });
    t.after(() =>
      driver
        .cleanup(live, {
          skipArchive: true,
          deleteBranch: true,
          forceDeleteBranch: true,
          awaitTrashDrain: true,
        })
        .catch(() => {}),
    );

    const dataDir = path.join(root, 'instance-b');
    const worktreeBase = path.join(dataDir, 'worktrees');
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.symlink(hostBase, worktreeBase, 'dir');
    const isolatedEnv = {
      ...env,
      LEAF_DATA_DIR: dataDir,
      LEAF_WORKTREE_BASE_DIR: worktreeBase,
    };

    assert.equal(isSafeWorktreeContainerDir(worktreeBase, isolatedEnv), false);
    const landscape = await scanLocalWorktreeLandscape({
      dataDir,
      env: isolatedEnv,
      extraRepos: [repo],
    });
    assert.equal(landscape.containerDirs.includes(fs.realpathSync(hostBase)), false);
    assert.equal(landscape.worktrees.some((item) => item.path === fs.realpathSync(live.worktreeDir)), false);

    const pruner = createLocalWorktreePruner({ dataDir, env: isolatedEnv, extraRepos: [repo] });
    const report = await pruner.pruneWorktrees({ baseDir: worktreeBase, activeWorktrees: [], minAgeMs: 0 });
    assert.equal(fs.existsSync(live.worktreeDir), true);
    assert.equal(report.pruned.length, 0);
    assert.equal(report.skippedReason, 'unsafe_base_dir');
  });

  it('rejects a symlinked extraBaseDirs entry without scanning its target', async (t: TestContext) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-wt-symlink-extra-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const env = makeIsolatedHomeEnv(root);
    const target = path.join(root, 'external-container');
    const alias = path.join(root, 'alias-container');
    await fsp.mkdir(target, { recursive: true });
    await fsp.symlink(target, alias, 'dir');

    assert.equal(isSafeWorktreeContainerDir(alias, env), false);
    const landscape = await scanLocalWorktreeLandscape({ extraBaseDirs: [alias], env });
    assert.equal(landscape.containerDirs.includes(fs.realpathSync(target)), false);
  });

  it('rejects a custom worktree base redirect and derives omitted kernel socket defaults', async (t: TestContext) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-wt-symlink-config-'));
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const dataDir = path.join(root, 'data');
    const target = path.join(root, 'external');
    const redirect = path.join(dataDir, 'custom-worktrees');
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.mkdir(target, { recursive: true });
    await fsp.symlink(target, redirect, 'dir');

    const cfg = loadLeafUpConfig({ mode: 'local', dataDir }, { LEAF_WORKTREE_BASE_DIR: redirect });
    const stackEnv = buildLeafStackEnv(cfg, { LEAF_WORKTREE_BASE_DIR: redirect });
    assert.equal(stackEnv.LEAF_WORKTREE_BASE_DIR, path.join(dataDir, 'worktrees'));

    const socket = path.join(dataDir, 'kernel.sock');
    assert.equal(hasForeignLeafInstanceEnv({ LEAF_KERNEL_SOCK: socket }, { dataDir }), false);

    // Default (non-explicit --data-dir) stack env also pins LEAF_WORKTREE_BASE_DIR to <dataDir>/worktrees
    // while honoring an explicit user LEAF_WORKTREE_BASE_DIR override.
    const defaultCfg = loadLeafUpConfig({ mode: 'local' }, { HOME: root });
    assert.equal(defaultCfg.explicitDataDir, false);
    const defaultStackEnv = buildLeafStackEnv(defaultCfg, { HOME: root });
    assert.equal(defaultStackEnv.LEAF_WORKTREE_BASE_DIR, path.join(defaultCfg.dataDir, 'worktrees'));
    const customWtDir = path.join(root, 'fast-ssd-worktrees');
    const overrideStackEnv = buildLeafStackEnv(defaultCfg, { HOME: root, LEAF_WORKTREE_BASE_DIR: customWtDir });
    assert.equal(overrideStackEnv.LEAF_WORKTREE_BASE_DIR, customWtDir);

    // Explicit LEAF_KERNEL_SOCK / LEAF_KERNEL_SOCKET must remain honored even with explicit --data-dir
    const customSock = path.join(root, 'custom-kernel.sock');
    const ctxWithSock = loadCtxEnv(
      { HOME: root, LEAF_KERNEL_SOCK: customSock },
      root,
      { dataDir },
    );
    assert.equal(ctxWithSock.socketPath, customSock);
    const ctxWithSocketAlias = loadCtxEnv(
      { HOME: root, LEAF_KERNEL_SOCKET: customSock },
      root,
      { dataDir },
    );
    assert.equal(ctxWithSocketAlias.socketPath, customSock);
  });
});
