import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { resolveWindowsStandardCliDirs } from '../../node/src/index.ts';
import {
  ensureShortPrivateSocketDir,
  resolveIpcEndpoint,
  resolveTurnExecutionPlan,
} from '../../platform/src/index.ts';
import { stripNativeEngineModelPrefix } from '../../runner/src/harness-turn-settlement.ts';
import {
  createRunnerHarnessRegistry,
  readRuntimeSettings,
  resolveActorModel,
  resolveNativeHarnessTarget,
} from '../../runner/src/index.ts';
import { resolveConfiguredProviderModel } from '../../runner/src/provider-keys-resolver.ts';
import {
  buildLeafStackEnv,
  loadLeafUpConfig,
} from '../src/config.ts';
import { EXPLICIT_DATA_DIR_ISOLATED_ENV_KEYS } from './helpers/clean-ctx-env.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import {
  buildEnrichedLocalInlinePath,
  buildLocalInlineEnv,
  startLocalInlineStack,
} from '../src/local-inline.ts';
import { readLocalInlineRuntimeState } from '../src/local-lifecycle.ts';
import { runNodeScanCli, type NodeScanCliJsonOutput } from '../src/node-scan.ts';
import { startLeafStack } from '../src/supervisor.ts';
import { waitForValue as waitFor } from './helpers/async.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { captureIo } from './helpers/stdio.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BIN_LEAF_MJS = path.join(REPO_ROOT, 'packages/cli/bin', 'leaf.mjs');

function makePollutedHostEnv(hostDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return cleanCtxTestEnv({
    HOME: hostDir,
    LEAF_DATA_DIR: hostDir,
    LEAF_STATE_DB: path.join(hostDir, 'host-state.db'),
    LEAF_TRACES_DIR: path.join(hostDir, 'host-traces'),
    LEAF_KERNEL_SOCK: path.join(hostDir, 'host-kernel.sock'),
    LEAF_EXECD_SOCK: path.join(hostDir, 'host-execd.sock'),
    LEAF_EXECD_AUTH_TOKEN: 'host-execd-secret',
    LEAF_EXECD_AUTH_TOKEN_FILE: path.join(hostDir, 'execd.token'),
    LEAF_CTX_PROXY_SOCK: path.join(hostDir, 'host-ctx-proxy.sock'),
    LEAF_CTX_PROXY_DIR: path.join(hostDir, 'host-ctx-proxy-dir'),
    LEAF_CTX_PROXY_TOKEN: 'host-proxy-token',
    LEAF_BG_PROXY_SOCK: path.join(hostDir, 'host-bg-proxy.sock'),
    LEAF_SETTINGS_PATH: path.join(hostDir, 'settings.json'),
    LEAF_PROVIDER_KEYS_FILE: path.join(hostDir, 'provider-keys.json'),
    LEAF_POLICY_FILE: path.join(hostDir, 'policy.json'),
    LEAF_POLICY_PATH: path.join(hostDir, 'legacy-policy.json'),
    LEAF_CONFIG: path.join(hostDir, 'config.json'),
    LEAF_CONFIG_DIR: path.join(hostDir, 'config-dir'),
    LEAF_NODE_SETUP_POLICY_PATH: path.join(hostDir, 'node-setup-policy.json'),
    LEAF_PLUGINS_CONFIG: path.join(hostDir, 'plugins.json'),
    LEAF_SLOT_POOLS_FILE: path.join(hostDir, 'slot-pools.json'),
    LEAF_RUNTIME_SHIFT_SCHEDULE_FILE: path.join(hostDir, 'shift-schedule.json'),
    LEAF_ATTACHMENTS_DIR: path.join(hostDir, 'attachments'),
    LEAF_UPLOADS_DIR: path.join(hostDir, 'uploads'),
    LEAF_STATE_DIR: path.join(hostDir, 'state-dir'),
    LEAF_RUNTIME_STATE_PATH: path.join(hostDir, 'runtime-state.json'),
    LEAF_GATEWAY_URL: 'http://127.0.0.1:3140',
    LEAF_GATEWAY_BASE_URL: 'http://127.0.0.1:3140',
    LEAF_ACTOR_ID: 'agent-host-parent',
    LEAF_PARENT_ID: 'root',
    LEAF_PROJECT_ID: 'P_HOST',
    LEAF_TURN_ID: 'turn-host',
    LEAF_SESSION_ID: 'sess-host',
    LEAF_DELIVERABLES_DIR: path.join(hostDir, 'deliverables'),
    LEAF_WORKTREE_ROOT: path.join(hostDir, 'worktree'),
    LEAF_WORKTREE_BASE_DIR: path.join(hostDir, 'worktrees'),
    LEAF_CONSOLE_DIST_DIR: 'none',
    LEAF_TEST_FAST_SQLITE: '1',
    LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
    OPENAI_API_KEY: 'sk-preserved-non-path-key',
    ...extra,
  });
}

async function listenDummyUnixSocket(sockPath: string): Promise<net.Server> {
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(sockPath, () => resolve());
  });
  return srv;
}

describe('Desktop cold-start, --data-dir isolation, LAN defaults, and legacy project compatibility contracts', () => {
  const tmp = createTempDirTracker('leaf-coldstart-iso-');
  afterEach(() => tmp.cleanup());

  // ── Desktop Cold-Start P0 Fixes ──

  it('buildEnrichedLocalInlinePath preserves user PATH precedence and appends runtime bin (including spaces) and node bin under Finder minimal PATH', () => {
    const runtimeBin = '/Applications/Leaf Agent.app/Contents/Resources/resources/runtime/bin';
    const nodeExec = '/opt/homebrew/opt/node@24/bin/node';
    const fakeHomebrew = '/opt/homebrew/bin';
    const fakeLocalBin = '/Users/ada/.local/bin';

    const enriched = buildEnrichedLocalInlinePath(
      { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: '/Users/ada' },
      { runtimeBinDir: runtimeBin, nodeExecPath: nodeExec, platform: 'darwin', homeDir: '/Users/ada' },
    );
    const parts = enriched.split(':');
    assert.equal(parts[0], '/usr/bin');
    assert.equal(parts[1], '/bin');
    assert.ok(parts.indexOf(runtimeBin) > parts.indexOf('/sbin'));
    assert.ok(parts.indexOf('/opt/homebrew/opt/node@24/bin') > parts.indexOf(runtimeBin));
    assert.ok(parts.includes(fakeHomebrew));
    assert.ok(parts.includes(fakeLocalBin));

    const dir = tmp.makeDir('leaf-i3727-env-');
    const cfg = loadLeafUpConfig({ mode: 'local', dataDir: dir, gatewayPort: 0, runnerCount: 0 }, { LEAF_MODE: 'local' });
    const env = buildLocalInlineEnv(cfg, { PATH: '/custom/bin:/usr/bin:/bin' }, { runtimeBinDir: runtimeBin, nodeExecPath: nodeExec });
    assert.equal(env.LEAF_NODE_BIN, nodeExec);
    assert.equal(env.LEAF_SETTINGS_PATH, path.join(dir, 'settings.json'));
    assert.equal(env.LEAF_PROVIDER_KEYS_FILE, path.join(dir, 'provider-keys.json'));
    assert.ok(env.PATH?.startsWith('/custom/bin:/usr/bin:/bin:'));
    assert.ok(env.PATH?.includes(`${runtimeBin}:/opt/homebrew/opt/node@24/bin`));
  });

  it('appends Windows CLI dirs after user PATH, runtime and Node in discovery order', () => {
    const root = tmp.makeDir('leaf-i3727-win-dirs-');
    const home = path.join(root, 'Users', 'Ada');
    const roaming = path.join(home, 'AppData', 'Roaming');
    const local = path.join(home, 'AppData', 'Local');
    const programs = path.join(root, 'Program Files');
    const programsX86 = path.join(root, 'Program Files (x86)');
    const nativePrograms = path.join(root, 'Native Programs');
    const nodeDir = path.join(programs, 'nodejs');
    const desktopBin = path.join(local, 'Programs', 'OpenAI', 'Codex', 'bin');
    const desktopBuild = path.join(desktopBin, 'a1b2c3d4');
    const msixResources = path.join(
      nativePrograms, 'WindowsApps', 'OpenAI.Codex_1.5.1.0_x64__2p2nqsd0c76g0', 'app', 'resources',
    );
    const msixBin = path.join(msixResources, 'codex-cli', 'bin');
    fs.mkdirSync(desktopBuild, { recursive: true });
    fs.mkdirSync(msixBin, { recursive: true });

    const winEnv = {
      Path: 'C:\\Users\\Ada\\my-custom-cli;C:\\Windows\\System32',
      UserProfile: home,
      AppData: roaming,
      LocalAppData: local,
      ProgramFiles: programs,
      'ProgramFiles(x86)': programsX86,
      ProgramW6432: nativePrograms,
      KIMI_INSTALL_DIR: 'C:\\Kimi',
      CODEX_INSTALL_DIR: 'C:\\Codex',
      NVM_SYMLINK: 'C:\\nvm\\nodejs',
      FNM_DIR: 'C:\\fnm',
    };
    const standardDirs = resolveWindowsStandardCliDirs(winEnv, home);
    const orderedDirs = [
      path.join(roaming, 'npm'),
      path.join(roaming, 'fnm', 'aliases', 'default'),
      path.join(local, 'agy', 'bin'),
      path.join(local, 'devin', 'cli', 'bin'),
      desktopBin,
      path.join(local, 'OpenAI', 'Codex', 'bin'),
      path.join(local, 'Microsoft', 'WinGet', 'Links'),
      path.join(local, 'Microsoft', 'WindowsApps'),
      nodeDir,
      path.join(programsX86, 'Ollama'),
      path.join(home, '.gemini', 'bin'),
      path.join(home, '.kimi-code', 'bin'),
      path.join(home, '.pi', 'agent', 'install'),
      path.join(home, '.pi', 'agent', 'install', 'bin'),
      'C:\\Kimi\\bin',
      winEnv.KIMI_INSTALL_DIR,
      path.join(home, 'scoop', 'shims'),
      winEnv.CODEX_INSTALL_DIR,
      winEnv.NVM_SYMLINK,
      'C:\\fnm\\aliases\\default',
      desktopBuild,
      msixBin,
      msixResources,
    ];
    assert.deepEqual(standardDirs.filter((dir) => orderedDirs.includes(dir)), orderedDirs);

    const runtimeBinDir = 'C:\\Leaf\\runtime\\bin';
    const enrichedWinPath = buildEnrichedLocalInlinePath(winEnv, {
      runtimeBinDir,
      nodeExecPath: path.join(nodeDir, 'node.exe'),
      platform: 'win32',
    });
    assert.deepEqual(enrichedWinPath.split(';'), [
      ...winEnv.Path.split(';'),
      runtimeBinDir,
      nodeDir,
      ...standardDirs.filter((dir) => dir !== nodeDir),
    ]);
  });

  it('derives Windows AppData defaults, normalizes inline env keys and applies scan paths in leaf node scan', async () => {
    const fallbackWinPath = buildEnrichedLocalInlinePath(
      { PATH: 'C:\\CustomBin', USERPROFILE: 'C:\\Users\\Ada' },
      { runtimeBinDir: null, nodeExecPath: '', platform: 'win32' },
    );
    const fallbackParts = fallbackWinPath.split(';');
    assert.equal(fallbackParts[0], 'C:\\CustomBin');
    assert.ok(fallbackParts.includes('C:\\Users\\Ada\\AppData\\Roaming\\npm'));
    assert.ok(fallbackParts.includes('C:\\Users\\Ada\\AppData\\Local\\Programs\\claude'));
    assert.ok(fallbackParts.includes('C:\\Users\\Ada\\AppData\\Local\\Microsoft\\WinGet\\Links'));
    assert.ok(fallbackParts.includes('C:\\Users\\Ada\\.claude\\local'));

    const tmpEnvCfg = tmp.makeDir('leaf-i3727-win-inline-env-');
    const cfg = loadLeafUpConfig({ mode: 'local', dataDir: tmpEnvCfg, gatewayPort: 0, runnerCount: 0 }, { LEAF_MODE: 'local' });
    const winInlineEnv = buildLocalInlineEnv(
      cfg,
      { Path: 'C:\\Users\\Ada\\my-custom-cli', Pathext: '.EXE;.CMD', USERPROFILE: 'C:\\Users\\Ada' },
      { runtimeBinDir: null, nodeExecPath: '', platform: 'win32' },
    );
    assert.equal('Path' in winInlineEnv, false, 'duplicate case-variant Path key must be removed');
    assert.equal('Pathext' in winInlineEnv, false, 'duplicate case-variant Pathext key must be removed');
    assert.equal(winInlineEnv.PATHEXT, '.EXE;.CMD;.PS1');
    assert.ok(winInlineEnv.PATH?.startsWith('C:\\Users\\Ada\\my-custom-cli'));

    const dir = tmp.makeDir('leaf-i3727-win-nodescan-');
    const userProfile = path.join(dir, 'Users', 'Ada');
    const appData = path.join(userProfile, 'AppData', 'Roaming');
    const localAppData = path.join(userProfile, 'AppData', 'Local');
    const claudeDir = path.join(localAppData, 'Programs', 'claude');
    const wingetDir = path.join(localAppData, 'Microsoft', 'WinGet', 'Links');
    const ideDir = path.join(localAppData, 'Programs', 'Antigravity');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(wingetDir, { recursive: true });
    fs.mkdirSync(ideDir, { recursive: true });
    fs.writeFileSync(path.join(claudeDir, 'claude.exe'), 'MZ');
    fs.writeFileSync(path.join(wingetDir, 'codex.exe'), 'MZ');
    fs.writeFileSync(path.join(ideDir, 'Antigravity.exe'), 'MZ');
    fs.mkdirSync(path.join(appData, 'Antigravity'), { recursive: true });
    fs.writeFileSync(path.join(appData, 'Antigravity', 'Local State'), '{}');

    const simWinEnv: NodeJS.ProcessEnv = {
      PATH: '',
      USERPROFILE: userProfile,
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
    };

    const jsonIo = captureIo();
    const codeJson = await runNodeScanCli(['--json', '--skip-local-models', '--home', userProfile], {
      stdout: jsonIo.stdoutFn,
      stderr: jsonIo.stderrFn,
      scanOverrides: { platform: 'win32', env: simWinEnv },
    });
    assert.equal(codeJson, 0, `runNodeScanCli failed: ${jsonIo.stderr}`);
    const parsed = JSON.parse(jsonIo.stdout) as NodeScanCliJsonOutput;
    const byId = new Map(parsed.scan.codingClis.map((c) => [c.id, c]));
    assert.equal(byId.get('claude')?.found, true);
    assert.equal(byId.get('codex')?.found, true);
    assert.equal(byId.get('agy')?.found, false);
    assert.equal(byId.get('agy')?.hasCredentialFile, false);
    assert.equal(byId.get('agy')?.ideDetected, true);

    const humanIo = captureIo();
    const codeHuman = await runNodeScanCli(['--skip-local-models', '--home', userProfile], {
      stdout: humanIo.stdoutFn,
      stderr: humanIo.stderrFn,
      scanOverrides: { platform: 'win32', env: simWinEnv },
    });
    assert.equal(codeHuman, 0, `runNodeScanCli human failed: ${humanIo.stderr}`);
    assert.ok(humanIo.stdout.includes('Companion IDE detected (standalone agy CLI missing)'));
  });

  it('unconfigured local-inline never executes MockProvider echo steps and replies clearly to user', async () => {
    const dir = tmp.makeDir('leaf-i3727-unconf-');
    const dataDir = path.join(dir, 'data');
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: dir,
      LEAF_MODE: 'local',
      LEAF_TEST_FAST_SQLITE: '1',
    };
    const config = loadLeafUpConfig(
      { mode: 'local', processModel: 'inline', dataDir, gatewayPort: 0, runnerCount: 1, runnerPollMs: 25 },
      baseEnv,
    );
    const stack = await startLocalInlineStack(config, baseEnv, true);
    try {
      const bootRes = await fetch(`${stack.ready.gateway.url}/api/bootstrap`);
      assert.equal(bootRes.status, 200);
      assert.equal(((await bootRes.json()) as { onboardingDone?: boolean }).onboardingDone, false);

      const sayRes = await fetch(`${stack.ready.gateway.url}/api/say`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '哈喽?' }),
      });
      assert.equal(sayRes.status, 200);

      const messages = await waitFor(async () => {
        const res = await fetch(`${stack.ready.gateway.url}/api/bootstrap`);
        const body = (await res.json()) as {
          recentMessages?: Array<{ role?: string; text?: string; receipt?: { failed?: boolean; readAt?: number } }>;
        };
        return body.recentMessages?.some(
          (m) => m.role !== 'user' && typeof m.text === 'string' && m.text.includes('尚未完成模型或编程助手配置'),
        ) ? body.recentMessages : undefined;
      });
      const receipt = messages.find(m => m.role === 'user' && m.text === '哈喽?')?.receipt;
      assert.equal(receipt?.readAt, undefined);
      assert.equal(receipt?.failed, undefined);
      assert.ok(messages.some(m => m.role !== 'user' && m.text?.includes('完成配置或登录')));
    } finally {
      await stack.stop();
    }
  });

  it('post-onboarding settings (custom API model.root AND native CLI runtime) resolve cleanly with zero disconnect', async () => {
    const dir = tmp.makeDir('leaf-i3727-onboard-');
    const dataDir = path.join(dir, 'data');
    const workDir = path.join(dir, 'workspace');
    fs.mkdirSync(workDir, { recursive: true });
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: dir,
      LEAF_MODE: 'local',
      LEAF_TEST_FAST_SQLITE: '1',
    };
    const config = loadLeafUpConfig(
      { mode: 'local', processModel: 'inline', dataDir, gatewayPort: 0, runnerCount: 0 },
      baseEnv,
    );
    const stack = await startLocalInlineStack(config, baseEnv, true);
    try {
      const putCli = await fetch(`${stack.ready.gateway.url}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          settings: {
            workspaceDir: workDir,
            onboardingCompleted: true,
            providerKind: 'local_cli',
            rootRuntime: 'claude-cli',
            projectRuntime: 'claude-cli',
            'desktop.imports': { codingCliIds: ['cli-claude-code'], mcpServerIds: [], modelRuntimeIds: [], gitRepoIds: [], browserProfileIds: [] },
          },
        }),
      });
      assert.equal(putCli.status, 200);

      const settingsAfterCli = readRuntimeSettings({ dbPath: config.stateDbPath, env: baseEnv });
      assert.equal(settingsAfterCli.rootRuntime, 'claude-cli');
      const modelAfterCli = resolveActorModel(null, baseEnv, { dbPath: config.stateDbPath });
      const planCli = resolveTurnExecutionPlan({
        actor: { id: 'root', kind: 'root', model: null },
        resolvedModel: modelAfterCli,
        settings: settingsAfterCli,
        env: baseEnv,
      });
      assert.equal(planCli.transport, 'native-cli');
      assert.equal(planCli.rawCli, 'claude');
      assert.equal(stripNativeEngineModelPrefix(modelAfterCli, planCli.rawCli), undefined);

      const unconfiguredPutApi = await fetch(`${stack.ready.gateway.url}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          settings: {
            workspaceDir: workDir,
            onboardingCompleted: true,
            providerKind: 'openai',
            providerBaseUrl: 'https://api.openai.com/v1',
            rootRuntime: 'api',
            projectRuntime: 'api',
            'model.root': 'gpt-4o',
          },
        }),
      });
      assert.equal(unconfiguredPutApi.status, 400);
      assert.equal(((await unconfiguredPutApi.json()) as { code?: string }).code, 'PROVIDER_NOT_CONFIGURED');

      const stageApi = await fetch(`${stack.ready.gateway.url}/api/settings/provider-keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-i3727-onboard-test-1234',
          model: 'gpt-4o',
          setAsRuntime: false,
          stage: true,
        }),
      });
      assert.equal(stageApi.status, 200);
      const stagedApiJson = (await stageApi.json()) as { staged?: boolean; stagingId?: string };
      assert.equal(stagedApiJson.staged, true);
      assert.ok(stagedApiJson.stagingId);

      const putApi = await fetch(`${stack.ready.gateway.url}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          settings: {
            workspaceDir: workDir,
            onboardingCompleted: true,
            providerKind: 'openai',
            providerBaseUrl: 'https://api.openai.com/v1',
            rootRuntime: 'api',
            projectRuntime: 'api',
            'model.root': 'gpt-4o',
            providerKeyStagingId: stagedApiJson.stagingId,
          },
        }),
      });
      assert.equal(putApi.status, 200);

      const modelAfterApi = resolveActorModel(null, baseEnv, { dbPath: config.stateDbPath });
      assert.equal(modelAfterApi, 'gpt-4o');
      const settingsAfterApi = readRuntimeSettings({ dbPath: config.stateDbPath, env: baseEnv });
      const planApi = resolveTurnExecutionPlan({
        actor: { id: 'root', kind: 'root', model: null },
        resolvedModel: modelAfterApi,
        settings: settingsAfterApi,
        env: baseEnv,
      });
      assert.equal(planApi.transport, 'http-api');
      assert.equal(planApi.strippedModel, 'gpt-4o');

      const bootRes = await fetch(`${stack.ready.gateway.url}/api/bootstrap`);
      const boot = (await bootRes.json()) as {
        onboardingDone?: boolean;
        actors?: Array<{ id: string; model?: string | null; workDir?: string | null }>;
      };
      assert.equal(boot.onboardingDone, true);
      assert.equal(boot.actors?.find((a) => a.id === 'root')?.model, 'gpt-4o');
    } finally {
      await stack.stop();
    }
  });

  it('all 4 native CLIs (agy-cli, claude-cli, codex-cli, opencode) with null root.model resolve real CLI drivers (never mock)', () => {
    const cleanEnv: NodeJS.ProcessEnv = { PATH: process.env.PATH };
    const registry = createRunnerHarnessRegistry(cleanEnv);
    const cases = [
      { runtime: 'agy-cli', expectedCli: 'agy', expectedDriverId: 'oar-agy', expectedResolvedId: 'oar-agy' },
      { runtime: 'claude-cli', expectedCli: 'claude', expectedDriverId: 'claude', expectedResolvedId: 'oar-claude' },
      { runtime: 'codex-cli', expectedCli: 'codex', expectedDriverId: 'codex', expectedResolvedId: 'oar-codex' },
      { runtime: 'opencode', expectedCli: 'opencode', expectedDriverId: 'opencode', expectedResolvedId: 'oar-opencode' },
    ] as const;

    for (const { runtime, expectedCli, expectedDriverId, expectedResolvedId } of cases) {
      const resolvedModelRaw = resolveActorModel(null, cleanEnv);
      assert.equal(resolvedModelRaw, 'mock/leaf-agent');
      const plan = resolveTurnExecutionPlan({
        actor: { id: 'root', kind: 'root', model: null },
        resolvedModel: resolvedModelRaw,
        settings: { rootRuntime: runtime },
        env: cleanEnv,
      });
      assert.equal(plan.transport, 'native-cli', `${runtime} must route to native-cli`);
      assert.equal(plan.rawCli, expectedCli);

      const target = resolveNativeHarnessTarget({
        runtimeMode: plan.runtimeMode,
        resolvedModelRaw,
        actorModel: null,
        harnessRegistry: registry,
        env: cleanEnv,
      });
      assert.equal(target.rawCli, expectedCli);
      assert.equal(target.driverId, expectedDriverId, `${runtime} must emit explicit driverId=${expectedDriverId}`);

      const driver = registry.require({ driverId: target.driverId, model: resolvedModelRaw, env: cleanEnv });
      assert.notEqual(driver.id, 'mock', `${runtime} must NEVER resolve MockHarnessDriver`);
      assert.equal(driver.id, expectedResolvedId);
      assert.equal(driver.continuationKey, expectedCli);
      assert.equal(stripNativeEngineModelPrefix(resolvedModelRaw, target.rawCli), undefined);
    }

    const explicitMockTarget = resolveNativeHarnessTarget({
      runtimeMode: 'harness',
      resolvedModelRaw: 'mock/test-unit',
      actorModel: 'mock/test-unit',
      harnessRegistry: registry,
      env: cleanEnv,
    });
    assert.equal(explicitMockTarget.rawCli, 'mock');
  });

  it('blank optional model on official Custom API defaults cleanly, custom relay without model returns Chinese hint, and Ollama discovers real model', async () => {
    let ollamaModels: Array<{ name: string }> = [{ name: 'qwen3:8b' }];
    const upstreamRequests: Array<{ url: string; body: string }> = [];
    const fakeServer = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c.toString(); });
      req.on('end', () => {
        upstreamRequests.push({ url: req.url ?? '', body: raw });
        if (req.url === '/api/tags') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ models: ollamaModels }));
          return;
        }
        if (req.url === '/v1/models') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: ollamaModels.map((m) => ({ id: m.name })) }));
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unexpected upstream call' }));
      });
    });
    await new Promise<void>((resolve) => fakeServer.listen(0, '127.0.0.1', () => resolve()));
    const serverAddr = fakeServer.address();
    const port = typeof serverAddr === 'object' && serverAddr ? serverAddr.port : 0;

    const dir = tmp.makeDir('leaf-i3727-b3-');
    try {
      const dataDirA = path.join(dir, 'data-a');
      const envA: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: dir, LEAF_MODE: 'local', LEAF_TEST_FAST_SQLITE: '1' };
      const cfgA = loadLeafUpConfig({ mode: 'local', processModel: 'inline', dataDir: dataDirA, gatewayPort: 0, runnerCount: 0 }, envA);
      const stackA = await startLocalInlineStack(cfgA, envA, true);
      try {
        const res = await fetch(`${stackA.ready.gateway.url}/api/settings/provider-keys`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-blank-model-12345678' }),
        });
        assert.equal(res.status, 200);
        assert.equal(resolveActorModel(null, envA, { dbPath: cfgA.stateDbPath }), 'gpt-6.2-sol');
      } finally {
        await stackA.stop();
      }

      const dataDirB = path.join(dir, 'data-b');
      const envB: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: dir,
        LEAF_MODE: 'local',
        LEAF_TEST_FAST_SQLITE: '1',
        LEAF_PROVIDER_KEYS_FILE: path.join(dataDirB, 'provider-keys.json'),
      };
      const cfgB = loadLeafUpConfig({ mode: 'local', processModel: 'inline', dataDir: dataDirB, gatewayPort: 0, runnerCount: 0 }, envB);
      const stackB = await startLocalInlineStack(cfgB, envB, true);
      try {
        const res = await fetch(`${stackB.ready.gateway.url}/api/settings/provider-keys`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider: 'custom', baseUrl: `http://127.0.0.1:${port}/v1`, setAsRuntime: false }),
        });
        assert.equal(res.status, 200);
        assert.equal(resolveConfiguredProviderModel('custom', envB, true), 'qwen3:8b');
      } finally {
        await stackB.stop();
      }

      ollamaModels = [];
      upstreamRequests.length = 0;
      const dataDirC = path.join(dir, 'data-c');
      const envC: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: dir, LEAF_MODE: 'local', LEAF_TEST_FAST_SQLITE: '1' };
      const cfgC = loadLeafUpConfig({ mode: 'local', processModel: 'inline', dataDir: dataDirC, gatewayPort: 0, runnerCount: 1, runnerPollMs: 25 }, envC);
      const stackC = await startLocalInlineStack(cfgC, envC, true);
      try {
        const keyRes = await fetch(`${stackC.ready.gateway.url}/api/settings/provider-keys`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider: 'custom', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'ollama', setAsRuntime: true }),
        });
        assert.equal(keyRes.status, 200);
        upstreamRequests.length = 0;

        const sayRes = await fetch(`${stackC.ready.gateway.url}/api/say`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: '哈喽?' }),
        });
        assert.equal(sayRes.status, 200);

        const hintMsg = await waitFor(async () => {
          const boot = (await (await fetch(`${stackC.ready.gateway.url}/api/bootstrap`)).json()) as {
            recentMessages?: Array<{ role?: string; text?: string }>;
          };
          return boot.recentMessages?.find(
            (m) => m.role !== 'user' && typeof m.text === 'string' && m.text.includes('尚未设置具体模型名称'),
          );
        });
        assert.ok(hintMsg.text?.includes('设置'));
        assert.equal(
          upstreamRequests.some((r) => r.url.includes('completions') || r.body.includes('mock/leaf-agent')),
          false,
        );
      } finally {
        await stackC.stop();
      }
    } finally {
      await new Promise<void>((resolve) => fakeServer.close(() => resolve()));
    }
  });


  it('keeps historical actor lineage readable and rejects unsupported actor kinds', async () => {
    const dir = tmp.makeDir('leaf-i3751-s5-compat-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const now = Date.now();
    {
      const seedDb = openKernelDb(dbPath);
      const insActor = seedDb.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, description, status_line, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, -1, 0, ?, ?, ?)`,
      );
      insActor.run('agent1', 'root', 'Master', null, null, 'idle', 'agy-cli/gemini-4', dir, 'Root coordinator', 'Idle', now);
      insActor.run('proj-legacy-closed', 'worker', 'OldPlatform', 'agent1', 'proj-legacy-closed', 'closed', 'agy-cli/gemini-4', dir, 'Retired platform project', 'Archived', now - 10_000);
      insActor.run('proj-legacy-held', 'worker', 'OldGrowth', 'agent1', 'proj-legacy-held', 'held', 'agy-cli/gemini-4', dir, 'Legacy held project', 'Held', now - 5_000);
      insActor.run('worker-agent1-42', 'worker', 'Worker #42', 'agent1', null, 'running', null, dir, 'Worker consolidation worker', 'Consolidating', now);
      insActor.run('w-legacy-1', 'worker', 'LegacyWorker', 'proj-legacy-closed', 'proj-legacy-closed', 'exited', 'delegate:agy', dir, 'Historical worker', 'Done', now - 9_000);

      seedDb.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, created_at, updated_at, meta)
           VALUES ('I501', 501, 'Historical closed-project backlog', 'Legacy body', 'todo', 1, NULL, 'agent1', ?, ?, '{}'),
                  ('I502', 502, 'Done legacy issue', 'Done body', 'done', 2, 'w-legacy-1', 'proj-legacy-closed', ?, ?, '{}')`,
        )
        .run(now - 8_000, now - 8_000, now - 9_000, now - 9_000);
      seedDb.close();
    }

    const db = openKernelDb(dbPath);
    const kernelEnv = cleanCtxTestEnv();
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0,
      env: kernelEnv,
    });
    await server.start();
    const client = new KernelClient(sockPath, { env: kernelEnv });
    await client.connect();

    const envFor = (actorId = 'agent1'): NodeJS.ProcessEnv =>
      cleanCtxTestEnv({
        LEAF_STATE_DB: dbPath,
        LEAF_TRACES_DIR: tracesDir,
        LEAF_KERNEL_SOCK: sockPath,
        LEAF_ACTOR_ID: actorId,
      });

    try {
      await client.request({ op: 'actor.patch', actorId: 'worker-agent1-42', patch: { status: 'running' } });

      const psAll = await runCtxMain(['ps', '--all', '--json'], { env: envFor('agent1'), cwd: dir });
      assert.equal(psAll.exitCode, 0, psAll.stderr);
      const allActors = (JSON.parse(psAll.stdout) as { actors: Array<{ id: string; kind: string; status: string }> }).actors;
      assert.ok(allActors.some((a) => a.id === 'proj-legacy-closed' && a.kind === 'worker'));
      assert.ok(allActors.some((a) => a.id === 'proj-legacy-held' && a.kind === 'worker'));
      assert.ok(allActors.some((a) => a.id === 'worker-agent1-42' && a.kind === 'worker' && a.status === 'running'));

      const psParent = await runCtxMain(['ps', '--all', '--parent', 'proj-legacy-closed', '--json'], { env: envFor('agent1'), cwd: dir });
      assert.equal(psParent.exitCode, 0, psParent.stderr);
      assert.ok((JSON.parse(psParent.stdout) as { actors: Array<{ id: string }> }).actors.some((a) => a.id === 'w-legacy-1'));

      const psDeadProjectFlag = await runCtxMain(['ps', '--all', '--project', 'proj-legacy-closed', '--json'], { env: envFor('agent1'), cwd: dir });
      assert.notEqual(psDeadProjectFlag.exitCode, 0);
      assert.match(psDeadProjectFlag.stderr, /Unknown flag --project/i);

      const showLegacyProj = await runCtxMain(['show', 'proj-legacy-closed'], { env: envFor('agent1'), cwd: dir });
      assert.equal(showLegacyProj.exitCode, 0, showLegacyProj.stderr);
      assert.match(showLegacyProj.stdout, /proj-legacy-closed/);
      assert.match(showLegacyProj.stdout, /worker/i);

      const listProjIssues = await runCtxMain(['issue', 'list', '--all', '--json'], { env: envFor('agent1'), cwd: dir });
      assert.equal(listProjIssues.exitCode, 0, listProjIssues.stderr);
      const parsedIssues = JSON.parse(listProjIssues.stdout) as Array<{ id: string }> | { issues: Array<{ id: string }> };
      const projIssues = Array.isArray(parsedIssues) ? parsedIssues : parsedIssues.issues;
      assert.ok(projIssues.some((i) => i.id === 'I501'));
      assert.ok(projIssues.some((i) => i.id === 'I502'));

      for (const req of [
        { op: 'actor.upsert', actor: { id: 'proj-brand-new', kind: 'project', name: 'BrandNew', parentId: 'agent1', projectId: 'proj-brand-new', status: 'idle' } },
        { op: 'actor.upsert', actor: { id: 'proj-legacy-held', kind: 'project', name: 'OldGrowth', parentId: 'agent1', projectId: 'proj-legacy-held', status: 'idle' } },
      ] as const) {
        await assert.rejects(
          () => client.request(req),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.equal((err as { code?: string }).code, 'INVALID_ARGUMENT');
            return true;
          },
        );
      }

      const patchedLegacyMeta = await client.request<{ id: string; actor: { status: string; statusLine: string | null } }>({
        op: 'actor.patch',
        actorId: 'proj-legacy-held',
        patch: { statusLine: 'Held metadata updated' },
      });
      assert.equal(patchedLegacyMeta.id, 'proj-legacy-held');
      assert.equal(patchedLegacyMeta.actor.status, 'held');
      assert.equal(patchedLegacyMeta.actor.statusLine, 'Held metadata updated');

      const upsertClosed = await client.request<{ id: string; seq: number }>({
        op: 'actor.upsert',
        actor: {
          id: 'proj-legacy-held',
          kind: 'worker',
          name: 'OldGrowth',
          parentId: 'agent1',
          projectId: 'proj-legacy-held',
          status: 'closed',
          statusLine: 'Retired in S5',
        },
      });
      assert.equal(upsertClosed.id, 'proj-legacy-held');
      assert.ok(upsertClosed.seq > 0);

      const patchedLegacy = await client.request<{ id: string; actor: { status: string; statusLine: string | null } }>({
        op: 'actor.patch',
        actorId: 'proj-legacy-held',
        patch: { status: 'exited', statusLine: 'Terminated cleanly' },
      });
      assert.equal(patchedLegacy.id, 'proj-legacy-held');
      assert.equal(patchedLegacy.actor.status, 'exited');
      assert.equal(patchedLegacy.actor.statusLine, 'Terminated cleanly');

      await assert.rejects(
        () => client.request({ op: 'actor.move', actorId: 'worker-agent1-42', targetParentId: 'agent1' }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal((err as { code?: string }).code, 'RETIRED_OP');
          return true;
        },
      );

      const setRoot = await runCtxMain(
        ['actor', 'set', 'root', '--description', 'Updated root desc', '--status-line', 'S5 verified', '--json'],
        { env: envFor('agent1'), cwd: dir },
      );
      assert.equal(setRoot.exitCode, 0, setRoot.stderr);
      const rootAfterSet = db.raw
        .prepare(`SELECT description, status_line FROM actors WHERE id = 'agent1'`)
        .get() as { description: string | null; status_line: string | null };
      assert.equal(rootAfterSet.description, 'Updated root desc');
      assert.equal(rootAfterSet.status_line, 'S5 verified');

      const workerPlan = resolveTurnExecutionPlan({
        actor: { id: 'worker-agent1-42', kind: 'worker', model: null },
        resolvedModel: 'gemini-4-neon',
        settings: { rootRuntime: 'api', projectRuntime: 'agy-cli' },
        env: {},
      });
      assert.equal(workerPlan.transport, 'http-api');
      assert.equal(workerPlan.runtimeMode, 'api');

      db.raw.prepare("INSERT INTO kernel_meta(key, val, updated_at) VALUES ('autopilotUntil', ?, ?)").run(String(Number.MAX_SAFE_INTEGER), Date.now());
      const sweepWhileWorkerRunning = await server.timers.sweepIdleProjects(now + 1_000);
      assert.deepEqual(sweepWhileWorkerRunning.wokenProjects, []);

      await client.request({ op: 'actor.patch', actorId: 'worker-agent1-42', patch: { status: 'exited' } });
      const sweepAfterWorkerExit = await server.timers.sweepIdleProjects(now + 2_000);
      assert.deepEqual(sweepAfterWorkerExit.wokenProjects, ['agent1']);
      const legacyInboxCount = Number(
        (
          db.raw
            .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id IN ('proj-legacy-closed', 'proj-legacy-held')`)
            .get() as { c: number }
        ).c,
      );
      assert.equal(legacyInboxCount, 0);
    } finally {
      await client.close();
      await server.close();
      db.close();
    }
  });

  // ── leaf up --data-dir isolation & LAN defaults ──

  it('loadLeafUpConfig, buildLeafStackEnv, and buildLocalInlineEnv isolate --data-dir while preserving Twelve-Factor fallback without --data-dir', () => {
    const dir = tmp.makeDir('leaf-i4289-unit-');
    const hostDir = path.join(dir, 'host');
    const sandboxDir = path.join(dir, 'sandbox');
    const pollutedEnv = makePollutedHostEnv(hostDir);

    const cfg = loadLeafUpConfig({ mode: 'local', dataDir: sandboxDir, gatewayPort: 0 }, pollutedEnv);
    assert.equal(cfg.explicitDataDir, true);
    assert.equal(cfg.dataDir, path.resolve(sandboxDir));
    assert.equal(cfg.stateDbPath, path.join(path.resolve(sandboxDir), 'state.db'));
    assert.equal(cfg.tracesDir, path.join(path.resolve(sandboxDir), 'traces'));
    const hostSocket = resolveIpcEndpoint({
      role: 'kernel', dataDir: hostDir, explicit: pollutedEnv.LEAF_KERNEL_SOCK,
    }).address;
    assert.notEqual(cfg.socketPath, hostSocket);

    const stackEnv = buildLeafStackEnv(cfg, pollutedEnv);
    const inlineEnv = buildLocalInlineEnv(cfg, pollutedEnv);

    for (const built of [stackEnv, inlineEnv]) {
      assert.equal(built.LEAF_DATA_DIR, path.resolve(sandboxDir));
      assert.equal(built.LEAF_STATE_DB, path.join(path.resolve(sandboxDir), 'state.db'));
      assert.equal(built.LEAF_TRACES_DIR, path.join(path.resolve(sandboxDir), 'traces'));
      assert.equal(built.LEAF_KERNEL_SOCK, cfg.socketPath);
      assert.equal(built.LEAF_SETTINGS_PATH, path.join(path.resolve(sandboxDir), 'settings.json'));
      assert.equal(built.LEAF_PROVIDER_KEYS_FILE, path.join(path.resolve(sandboxDir), 'provider-keys.json'));
      assert.equal(built.LEAF_POLICY_FILE, path.join(path.resolve(sandboxDir), 'policy.json'));
      assert.equal(built.LEAF_WORKTREE_BASE_DIR, path.join(path.resolve(sandboxDir), 'worktrees'));

      const pinnedKeys = new Set([
        'LEAF_DATA_DIR',
        'LEAF_STATE_DB',
        'LEAF_TRACES_DIR',
        'LEAF_KERNEL_SOCK',
        'LEAF_SETTINGS_PATH',
        'LEAF_PROVIDER_KEYS_FILE',
        'LEAF_POLICY_FILE',
        'LEAF_WORKTREE_BASE_DIR',
      ]);
      for (const key of EXPLICIT_DATA_DIR_ISOLATED_ENV_KEYS) {
        if (pinnedKeys.has(key)) continue;
        assert.equal(built[key], undefined, `expected ${key} to be stripped under explicit --data-dir`);
      }

      assert.equal(built.LEAF_CONSOLE_DIST_DIR, 'none');
      assert.equal(built.LEAF_TEST_FAST_SQLITE, '1');
      assert.equal(built.OPENAI_API_KEY, 'sk-preserved-non-path-key');
    }

    const customDb = path.join(dir, 'custom-db', 'my.db');
    const customTraces = path.join(dir, 'custom-traces');
    const customSock = path.join(dir, 'custom.sock');
    const explicitFlagsCfg = loadLeafUpConfig(
      { mode: 'local', dataDir: sandboxDir, stateDbPath: customDb, tracesDir: customTraces, socketPath: customSock },
      pollutedEnv,
    );
    assert.equal(explicitFlagsCfg.explicitDataDir, true);
    assert.equal(explicitFlagsCfg.stateDbPath, path.resolve(customDb));
    assert.equal(explicitFlagsCfg.tracesDir, path.resolve(customTraces));
    assert.equal(explicitFlagsCfg.socketPath, resolveIpcEndpoint({ role: 'kernel', dataDir: sandboxDir, explicit: customSock }).address);

    const envOnlyCfg = loadLeafUpConfig({ mode: 'local', gatewayPort: 0 }, pollutedEnv);
    assert.equal(envOnlyCfg.explicitDataDir, false);
    assert.equal(envOnlyCfg.dataDir, path.resolve(hostDir));
    assert.equal(envOnlyCfg.stateDbPath, path.resolve(pollutedEnv.LEAF_STATE_DB!));
    assert.equal(envOnlyCfg.tracesDir, path.resolve(pollutedEnv.LEAF_TRACES_DIR!));
    assert.equal(envOnlyCfg.socketPath, hostSocket);
    const envOnlyStackEnv = buildLeafStackEnv(envOnlyCfg, pollutedEnv);
    assert.equal(envOnlyStackEnv.LEAF_SETTINGS_PATH, pollutedEnv.LEAF_SETTINGS_PATH);
    assert.equal(envOnlyStackEnv.LEAF_PROVIDER_KEYS_FILE, pollutedEnv.LEAF_PROVIDER_KEYS_FILE);
    assert.equal(envOnlyStackEnv.LEAF_POLICY_FILE, pollutedEnv.LEAF_POLICY_FILE);
    assert.equal(envOnlyStackEnv.LEAF_EXECD_SOCK, pollutedEnv.LEAF_EXECD_SOCK);
    assert.equal(envOnlyStackEnv.LEAF_WORKTREE_BASE_DIR, pollutedEnv.LEAF_WORKTREE_BASE_DIR);

    const winPolluted: NodeJS.ProcessEnv = {
      Path: 'C:\\Windows\\System32',
      leaf_policy_file: 'C:\\host\\policy.json',
      Leaf_Execd_Sock: '\\\\.\\pipe\\host-execd',
      Leaf_Settings_Path: 'C:\\host\\settings.json',
      leaf_provider_keys_file: 'C:\\host\\provider-keys.json',
      LEAF_CONFIG: 'C:\\host\\config.json',
    };
    const winInlineEnv = buildLocalInlineEnv(cfg, winPolluted, {
      platform: 'win32',
      runtimeBinDir: null,
      nodeExecPath: 'C:\\node\\node.exe',
    });
    assert.equal(winInlineEnv.leaf_policy_file, undefined);
    assert.equal(winInlineEnv.Leaf_Execd_Sock, undefined);
    assert.equal(winInlineEnv.Leaf_Settings_Path, undefined);
    assert.equal(winInlineEnv.leaf_provider_keys_file, undefined);
    assert.equal(winInlineEnv.LEAF_CONFIG, undefined);
    assert.equal(winInlineEnv.LEAF_POLICY_FILE, path.join(path.resolve(sandboxDir), 'policy.json'));
    assert.equal(winInlineEnv.LEAF_SETTINGS_PATH, path.join(path.resolve(sandboxDir), 'settings.json'));
    assert.equal(winInlineEnv.LEAF_PROVIDER_KEYS_FILE, path.join(path.resolve(sandboxDir), 'provider-keys.json'));
  });

  it('startLeafStack (inline & multi-process) isolates DB, socket, settings, policy, and provider-keys under polluted host env', async () => {
    const dir = tmp.makeDir('leaf-i4289-e2e-');
    let hostSockServer: net.Server | null = null;
    try {
      const hostDir = path.join(dir, 'host');
      const hostWorkspace = path.join(dir, 'host-ws');
      const sandboxInlineDir = path.join(dir, 'sandbox-inline');
      const sandboxMultiDir = path.join(dir, 'sandbox-multi');
      const sandboxWorkspace = path.join(dir, 'sandbox-ws');
      for (const d of [hostDir, hostWorkspace, sandboxInlineDir, sandboxMultiDir, sandboxWorkspace]) {
        fs.mkdirSync(d, { recursive: true });
      }

      const hostEndpoint = resolveIpcEndpoint({
        role: 'kernel', dataDir: hostDir, explicit: path.join(hostDir, 'host-kernel.sock'),
      });
      const hostSockPath = hostEndpoint.address;
      if (hostEndpoint.shortenedFrom) ensureShortPrivateSocketDir(path.dirname(hostSockPath));
      if (process.platform !== 'win32') {
        hostSockServer = await listenDummyUnixSocket(hostSockPath);
      }

      const hostSettingsPath = path.join(hostDir, 'settings.json');
      const hostKeysPath = path.join(hostDir, 'provider-keys.json');
      const hostPolicyPath = path.join(hostDir, 'policy.json');
      const hostSettingsRaw = `${JSON.stringify({ rootRuntime: 'api', workspaceDir: hostWorkspace })}\n`;
      const hostKeysRaw = `${JSON.stringify({ providers: { anthropic: { apiKey: 'sk-ant-' + 'host-sentinel' } } })}\n`;
      const hostPolicyRaw = `${JSON.stringify({ schemaVersion: 1, defaultModel: 'api:custom/host-sentinel-model' })}\n`;
      fs.writeFileSync(hostSettingsPath, hostSettingsRaw, { mode: 0o600 });
      fs.writeFileSync(hostKeysPath, hostKeysRaw, { mode: 0o600 });
      fs.writeFileSync(hostPolicyPath, hostPolicyRaw, { mode: 0o600 });

      for (const sandboxDir of [sandboxInlineDir, sandboxMultiDir]) {
        fs.writeFileSync(
          path.join(sandboxDir, 'settings.json'),
          `${JSON.stringify({ rootRuntime: 'api', workspaceDir: sandboxWorkspace })}\n`,
          { mode: 0o600 },
        );
        fs.writeFileSync(
          path.join(sandboxDir, 'policy.json'),
          `${JSON.stringify({ schemaVersion: 1, defaultModel: 'api:custom/sandbox-isolated-model' })}\n`,
          { mode: 0o600 },
        );
      }

      const pollutedEnv = makePollutedHostEnv(hostDir, {
        LEAF_KERNEL_SOCK: hostSockPath,
        LEAF_REQUIRE_AUTH: '0',
      });

      for (const [processModel, sandboxDir] of [
        ['inline', sandboxInlineDir],
        ['multi', sandboxMultiDir],
      ] as const) {
        const stack = await startLeafStack(
          {
            mode: 'local',
            processModel,
            dataDir: sandboxDir,
            gatewayHost: '127.0.0.1',
            gatewayPort: 0,
            runnerCount: 0,
            startupTimeoutMs: 15_000,
            shutdownTimeoutMs: 5_000,
          },
          pollutedEnv,
        );

        try {
          const canonicalPath = (p: string): string =>
            fs.existsSync(p) ? fs.realpathSync(p) : path.join(fs.realpathSync(path.dirname(p)), path.basename(p));
          assert.equal(canonicalPath(stack.ready.kernel.stateDbPath), canonicalPath(path.join(sandboxDir, 'state.db')));
          assert.equal(canonicalPath(stack.ready.kernel.tracesDir), canonicalPath(path.join(sandboxDir, 'traces')));
          assert.notEqual(stack.ready.kernel.socketPath, hostSockPath);
          assert.equal(fs.existsSync(path.join(sandboxDir, 'state.db')), true);
          assert.equal(fs.existsSync(path.join(hostDir, 'host-state.db')), false);

          const runtimeState = readLocalInlineRuntimeState(sandboxDir);
          assert.ok(runtimeState, `${processModel}: runtime state must be written inside sandboxDir`);
          assert.equal(canonicalPath(runtimeState.dataDir), canonicalPath(sandboxDir));
          assert.equal(canonicalPath(runtimeState.stateDbPath), canonicalPath(path.join(sandboxDir, 'state.db')));
          assert.notEqual(runtimeState.socketPath, hostSockPath);

          const bootRes = await fetch(`${stack.ready.gateway.url}/api/bootstrap`);
          assert.equal(bootRes.status, 200);
          const boot = (await bootRes.json()) as { actors?: Array<{ id: string; workDir?: string }> };
          const rootWorkDir = boot.actors?.find((a) => a.id === 'root')?.workDir;
          assert.ok(rootWorkDir);
          assert.equal(
            canonicalPath(rootWorkDir),
            canonicalPath(sandboxWorkspace),
            `${processModel}: root actor workspace must come from sandbox settings.json, not host settings.json`,
          );

          const settingsRes = await fetch(`${stack.ready.gateway.url}/api/settings`);
          assert.equal(settingsRes.status, 200);
          const settingsPayload = (await settingsRes.json()) as {
            settings?: { workspaceDir?: string };
            file?: { rootModel?: string };
            credentials?: Array<{ provider?: string; configured?: boolean }>;
          };
          assert.equal(settingsPayload.file?.rootModel, 'sandbox-isolated-model');
          assert.ok(settingsPayload.settings?.workspaceDir);
          assert.equal(canonicalPath(settingsPayload.settings.workspaceDir), canonicalPath(sandboxWorkspace));
          assert.equal(
            settingsPayload.credentials?.some((c) => c.provider === 'anthropic' && c.configured === true),
            false,
            `${processModel}: gateway must not read host provider-keys.json`,
          );

          const keyRes = await fetch(`${stack.ready.gateway.url}/api/settings/provider-keys`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              provider: 'openai',
              apiKey: `sk-sandbox-${processModel}-key-1234`,
              setAsRuntime: false,
            }),
          });
          assert.equal(keyRes.status, 200, await keyRes.clone().text());
          assert.equal(fs.existsSync(path.join(sandboxDir, 'provider-keys.json')), true);
          assert.equal(fs.readFileSync(hostKeysPath, 'utf8'), hostKeysRaw);
          assert.equal(fs.readFileSync(hostSettingsPath, 'utf8'), hostSettingsRaw);
          assert.equal(fs.readFileSync(hostPolicyPath, 'utf8'), hostPolicyRaw);
        } finally {
          await stack.stop();
        }
      }
    } finally {
      if (hostSockServer) {
        await new Promise<void>((resolve) => hostSockServer!.close(() => resolve()));
      }
    }
  });

  it('CLI `leaf up --data-dir <dir>` subprocess isolates cleanly even with production-like LEAF_* env vars set', async () => {
    const dir = tmp.makeDir('leaf-i4289-cli-');
    const sandboxDir = path.join(dir, 'sandbox');
    fs.mkdirSync(sandboxDir, { recursive: true });

    const env = cleanCtxTestEnv({
      HOME: dir,
      LEAF_DATA_DIR: path.join(dir, 'host', 'var/lib/leaf'),
      LEAF_STATE_DB: path.join(dir, 'host', 'var/lib/leaf/state.db'),
      LEAF_TRACES_DIR: path.join(dir, 'host', 'var/lib/leaf/traces'),
      LEAF_KERNEL_SOCK: path.join(dir, 'host', 'run/leaf/kernel.sock'),
      LEAF_EXECD_SOCK: path.join(dir, 'host', 'run/leaf/execd.sock'),
      LEAF_SETTINGS_PATH: path.join(dir, 'host', 'etc/leaf/settings.json'),
      LEAF_PROVIDER_KEYS_FILE: path.join(dir, 'host', 'etc/leaf/provider-keys.json'),
      LEAF_POLICY_FILE: path.join(dir, 'host', 'etc/leaf/policy.json'),
      LEAF_CONFIG: path.join(dir, 'host', 'etc/leaf/config.json'),
      LEAF_CONSOLE_DIST_DIR: 'none',
      LEAF_TEST_FAST_SQLITE: '1',
      LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
    });

    const child = spawn(
      process.execPath,
      ['--conditions=@leaf/source', BIN_LEAF_MJS, 'up', '--mode', 'local', '--data-dir', sandboxDir, '--port', '0', '--runners', '0', '--json'],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let stderrBuf = '';
    child.stderr.on('data', (chunk) => { stderrBuf += chunk.toString(); });

    try {
      const readyLine = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for leaf.ready (stderr=${stderrBuf})`));
        }, 15_000);
        const rl = readline.createInterface({ input: child.stdout });
        rl.on('line', (line) => {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{')) return;
          try {
            const parsed = JSON.parse(trimmed) as Record<string, unknown>;
            if (parsed.event === 'leaf.ready') {
              clearTimeout(timer);
              rl.close();
              resolve(parsed);
            }
          } catch {
            // ignore non-json lines
          }
        });
        child.once('exit', (code, signal) => {
          clearTimeout(timer);
          rl.close();
          reject(new Error(`leaf up exited early code=${code} signal=${signal} stderr=${stderrBuf}`));
        });
      });

      const kernelInfo = readyLine.kernel as { stateDbPath: string; tracesDir: string; socketPath: string };
      assert.equal(kernelInfo.stateDbPath, path.join(sandboxDir, 'state.db'));
      assert.equal(kernelInfo.tracesDir, path.join(sandboxDir, 'traces'));
      assert.notEqual(kernelInfo.socketPath, path.join(dir, 'host', 'run/leaf/kernel.sock'));
      assert.equal(fs.existsSync(path.join(sandboxDir, 'state.db')), true);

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

  it('LAN defaults respect explicit settings and reject unsafe files', () => {
    const dataDir = tmp.makeDir('leaf-lan-');
    const bind = path.join(dataDir, 'desktop-lan-bind.json');
    const pass = path.join(dataDir, 'desktop-lan-auth-passphrase');
    const host = (env = {}, gatewayHost?: string) =>
      loadLeafUpConfig({ dataDir, ...(gatewayHost ? { gatewayHost } : {}) }, env).gatewayHost;
    fs.writeFileSync(bind, '{"enabled":true}', { mode: 0o600 });
    assert.equal(host(), '127.0.0.1');
    assert.equal(host({ LEAF_AUTH_PASSPHRASE: 'explicit-secret-value' }), '0.0.0.0');
    fs.writeFileSync(pass, 'short', { mode: 0o600 });
    assert.equal(host(), '127.0.0.1');
    fs.writeFileSync(pass, 'valid-private-passphrase');
    assert.equal(host(), '0.0.0.0');
    assert.equal(host({ LEAF_GATEWAY_HOST: '0.0.0.0' }, '127.0.0.1'), '127.0.0.1');
    assert.equal(host({ LEAF_GATEWAY_HOST: 'localhost' }), 'localhost');
    assert.equal(host({ LEAF_REQUIRE_AUTH: '0' }), '127.0.0.1');
    fs.writeFileSync(bind, '{"enabled":"true"}');
    assert.equal(host(), '127.0.0.1');
    fs.writeFileSync(bind, '{"enabled":true}');
    if (process.platform !== 'win32') {
      fs.chmodSync(pass, 0o644);
      assert.equal(host(), '127.0.0.1');
      fs.chmodSync(pass, 0o600);
      fs.renameSync(pass, pass + '.real');
      fs.symlinkSync(pass + '.real', pass);
      assert.equal(host(), '127.0.0.1');
    }
  });
});
