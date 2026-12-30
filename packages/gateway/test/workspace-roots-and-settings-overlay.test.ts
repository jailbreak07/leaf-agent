import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { NODE_SETUP_POLICY_FILENAME, runNodeDoctor, type RuntimeDriver, RuntimeDriverRegistry } from '../../node/src/index.ts';
import { PolicyStore } from '../../platform/src/index.ts';
import { loadGatewayConfig, parseWorkFileRoots, sameWorkspaceRoot } from '../src/config.ts';
import { startGateway } from '../src/server.ts';
import { RuntimeSettingsStore } from '../src/settings-store.ts';
import { fetchJson, postJson } from './helpers/http.ts';
import { type GatewayStackHandle, startGatewayStack } from './helpers/stack.ts';
import { makeTmpDir } from './helpers/tmp.ts';

describe("Symlinked data dir, settingsOverlay reload, and onboarding node policy", () => {
  function makeStubDriver(id: string, state: 'unverified' | 'verified' = 'unverified'): RuntimeDriver {
    return {
      id,
      label: id,
      kind: id === 'ollama' || id === 'lmstudio' ? 'local_model' : 'cli',
      async discover() {
        return [{ runtimeId: id, label: id, kind: this.kind, binaryPath: `/fake/bin/${id}` }];
      },
      async inspect(candidate) {
        return {
          runtimeId: candidate.runtimeId,
          label: candidate.label,
          kind: candidate.kind,
          state,
          authenticated: true,
          checkedAt: Date.now(),
          inference: state === 'verified' ? 'succeeded' : 'untested',
          binaryPath: candidate.binaryPath,
        };
      },
      async *execute() {
        // unused in doctor tests
      },
    };
  }

  describe('symlinked LEAF_DATA_DIR, settingsOverlay reload reconciliation, and Web onboarding node-setup-policy sync', () => {
    it('symlinked LEAF_DATA_DIR (cutover/current -> releases/rel-1) supports GET/PUT /api/settings and POST /api/settings/provider-keys while still rejecting symlinked files fail-closed', async (t) => {
      if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5297-'));
      const realReleaseDir = path.join(root, 'releases', 'v4-release-1');
      const cutoverDir = path.join(root, 'cutover');
      const symlinkDataDir = path.join(cutoverDir, 'current');
      const runDir = path.join(root, 'run');
      const fakeHome = path.join(root, 'home');
      const fakeBin = path.join(root, 'bin');
      fs.mkdirSync(realReleaseDir, { recursive: true });
      fs.mkdirSync(cutoverDir, { recursive: true });
      fs.mkdirSync(runDir, { recursive: true });
      fs.mkdirSync(fakeHome, { recursive: true });
      fs.mkdirSync(fakeBin, { recursive: true });
      fs.symlinkSync(realReleaseDir, symlinkDataDir);

      const dbPath = path.join(symlinkDataDir, 'state.db');
      const socketPath = path.join(runDir, 'kernel.sock');
      const tracesDir = path.join(realReleaseDir, 'traces');
      fs.mkdirSync(tracesDir, { recursive: true });

      // Seed initial settings.json inside the real release directory
      const realSettingsPath = path.join(realReleaseDir, 'settings.json');
      fs.writeFileSync(
        realSettingsPath,
        `${JSON.stringify(
          {
            onboardingCompleted: true,
            rootRuntime: 'codex-cli',
            projectRuntime: 'codex-cli',
            providerKind: 'local_cli',
            activeProviderKind: 'local_cli',
            'model.root': 'codex/gpt-6.2-sol',
            'desktop.imports': {
              codingCliIds: ['cli-codex'],
              primaryCodingCliId: 'cli-codex',
            },
          },
          null,
          2,
        )}\n`,
        { mode: 0o600 },
      );

      const db = openKernelDb(dbPath);
      const kernel = new KernelServer(db, {
        socketPath,
        tracesDir,
        groupCommitMs: 1,
        walCheckpointIntervalMs: 0,
        idleSweepIntervalMs: 0,
      });
      await kernel.start();
      const kc = new KernelClient(socketPath);
      await kc.connect();
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Leaf', status: 'idle', workDir: fakeHome, model: 'codex/gpt-6.2-sol' },
      });

      // Pass LEAF_DATA_DIR & LEAF_STATE_DB through the symlink (cutover/current) — NO explicit settingsPath/providerKeysPath override!
      const gw = await startGateway({
        host: '127.0.0.1',
        port: 0,
        socketPath,
        env: {
          HOME: fakeHome,
          PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`,
          LEAF_DATA_DIR: symlinkDataDir,
          LEAF_STATE_DB: dbPath,
          LEAF_TRACES_DIR: tracesDir,
          LEAF_KERNEL_SOCK: socketPath,
          LEAF_GATEWAY_AUTH: 'off',
          OPENAI_API_KEY: '',
          ANTHROPIC_API_KEY: '',
          GEMINI_API_KEY: '',
        },
        scanLocalOnboardingTools: () => ({
          tools: [
            {
              id: 'cli-codex',
              kind: 'coding_cli',
              name: 'Codex CLI',
              detected: true,
              installationState: 'available',
              authState: 'authenticated',
              version: '1.0.0',
              binaryPath: path.join(fakeBin, 'codex'),
            },
            {
              id: 'cli-claude-code',
              kind: 'coding_cli',
              name: 'Claude Code',
              detected: true,
              installationState: 'available',
              authState: 'authenticated',
              version: '1.0.0',
              binaryPath: path.join(fakeBin, 'claude'),
            },
          ],
        }),
      });

      t.after(async () => {
        await gw.close().catch(() => {});
        await kc.close().catch(() => {});
        await kernel.close().catch(() => {});
        try { db.close(); } catch { /* ignore */ }
        fs.rmSync(root, { recursive: true, force: true });
      });

      const baseUrl = gw.address().url;

      // 1. GET /api/settings returns 200 with seeded model
      const get1 = await fetchJson(`${baseUrl}/api/settings`);
      assert.equal(get1.status, 200);
      assert.equal((get1.body.settings as Record<string, unknown>)['model.root'], 'codex/gpt-6.2-sol');

      // 2. PUT /api/settings model switch returns 200 (not 403) and persists 0o600
      const put1 = await fetchJson(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rootRuntime: 'codex-cli',
          'model.root': 'codex/gpt-6.3-astra',
        }),
      });
      assert.equal(put1.status, 200, JSON.stringify(put1.body));
      assert.equal((put1.body.settings as Record<string, unknown>)['model.root'], 'codex/gpt-6.3-astra');
      assert.equal(JSON.parse(fs.readFileSync(realSettingsPath, 'utf8'))['model.root'], 'codex/gpt-6.3-astra');
      assert.equal(fs.lstatSync(realSettingsPath).mode & 0o777, 0o600);

      // 3. POST /api/settings/provider-keys returns 200 (not 409) and persists 0o600
      const keyPost = await postJson(`${baseUrl}/api/settings/provider-keys`, {
        provider: 'openai',
        apiKey: 'sk-i5297-symlink-data-dir-9999',
      });
      assert.equal(keyPost.status, 200, JSON.stringify(keyPost.body));
      const realKeysPath = path.join(realReleaseDir, 'provider-keys.json');
      assert.equal(fs.existsSync(realKeysPath), true);
      assert.equal(fs.lstatSync(realKeysPath).mode & 0o777, 0o600);

      // 4. settings save returns 200 and writes node-setup-policy.json inside real release dir
      const onboard = await postJson(`${baseUrl}/api/settings`, { settings: {
        onboardingCompleted: true,
        rootRuntime: 'claude-cli',
        'model.root': 'claude-sonnet-4-5',
        'desktop.imports': {
          codingCliIds: ['cli-codex', 'cli-claude-code'],
          primaryCodingCliId: 'cli-claude-code',
        },
      } });
      assert.equal(onboard.status, 200, JSON.stringify(onboard.body));
      const nodePolicyPath = path.join(realReleaseDir, NODE_SETUP_POLICY_FILENAME);
      assert.equal(fs.existsSync(nodePolicyPath), true);
      assert.equal(JSON.parse(fs.readFileSync(nodePolicyPath, 'utf8')).defaultRuntimeId, 'claude');

      // 5. Security fail-closed: symlinked settings.json inside realReleaseDir MUST still be rejected (403)
      const savedSettingsContent = fs.readFileSync(realSettingsPath, 'utf8');
      const victimSettings = path.join(root, 'victim-settings.json');
      fs.writeFileSync(victimSettings, '{"untouched":true}\n', { mode: 0o600 });
      fs.unlinkSync(realSettingsPath);
      fs.symlinkSync(victimSettings, realSettingsPath);

      const putSymSettings = await fetchJson(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ theme: 'dark' }),
      });
      assert.equal(putSymSettings.status, 403);
      assert.equal(fs.readFileSync(victimSettings, 'utf8'), '{"untouched":true}\n');

      // Restore settings.json and test symlinked settings.json.lock -> 403 immediately
      fs.unlinkSync(realSettingsPath);
      fs.writeFileSync(realSettingsPath, savedSettingsContent, { mode: 0o600 });
      const victimLock = path.join(root, 'victim-lock');
      fs.writeFileSync(victimLock, 'untouched-lock', { mode: 0o600 });
      const lockPath = `${realSettingsPath}.lock`;
      fs.symlinkSync(victimLock, lockPath);

      const putSymLock = await fetchJson(`${baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ theme: 'dark' }),
      });
      assert.equal(putSymLock.status, 403);
      assert.equal(fs.readFileSync(victimLock, 'utf8'), 'untouched-lock');
      fs.unlinkSync(lockPath);

      // 6. Security fail-closed: symlinked provider-keys.json inside realReleaseDir MUST still be rejected (409)
      const victimKeys = path.join(root, 'victim-keys.json');
      fs.writeFileSync(victimKeys, '{"version":1,"providers":{}}\n', { mode: 0o600 });
      fs.unlinkSync(realKeysPath);
      fs.symlinkSync(victimKeys, realKeysPath);

      const postSymKeys = await postJson(`${baseUrl}/api/settings/provider-keys`, {
        provider: 'openai',
        apiKey: 'sk-must-reject-symlink-file-1234',
      });
      assert.equal(postSymKeys.status, 409);
      assert.equal(fs.readFileSync(victimKeys, 'utf8'), '{"version":1,"providers":{}}\n');
    });

    it('external atomic settings.json reload clears stale settingsOverlay across GET /api/settings, GET /api/onboarding/status, /api/sync UI prefs, and subsequent PUT /api/settings without restart', async (t) => {
      const stack = await startGatewayStack({
        gatewayOptions: ({ dir }) => ({
          env: {
            HOME: dir,
            LEAF_DATA_DIR: dir,
            LEAF_GATEWAY_AUTH: 'off',
            OPENAI_API_KEY: '',
            ANTHROPIC_API_KEY: '',
            GEMINI_API_KEY: '',
          },
          scanLocalOnboardingTools: () => ({
            tools: [
              {
                id: 'cli-claude-code',
                kind: 'coding_cli',
                name: 'Claude Code',
                detected: true,
                installationState: 'available',
                authState: 'authenticated',
                version: '1.0.0',
                binaryPath: '/usr/local/bin/claude',
              },
            ],
          }),
        }),
      });
      t.after(stack.cleanup);

      // 1. Complete Web onboarding with OpenAI GPT-5 and save uiPrefs -> populates ctx.settingsOverlay
      const onboardRes = await postJson(`${stack.baseUrl}/api/settings/provider-keys`, {
        provider: 'openai',
        model: 'gpt-5',
        apiKey: 'sk-i5278-overlay-test-1234',
      });
      assert.equal(onboardRes.status, 200, JSON.stringify(onboardRes.body));

      const prefRes = await fetchJson(`${stack.baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: {
            theme: 'dark',
            uiPrefs: { theme: 'dark', hints: false },
          },
        }),
      });
      assert.equal(prefRes.status, 200, JSON.stringify(prefRes.body));

      const beforeGet = await fetchJson(`${stack.baseUrl}/api/settings`);
      assert.equal((beforeGet.body.settings as Record<string, unknown>).rootRuntime, 'api');
      assert.equal((beforeGet.body.settings as Record<string, unknown>)['model.root'], 'gpt-5');

      // 2. Simulate online `leaf setup --force --runtime claude` atomically replacing settings.json on disk
      const externalStore = new RuntimeSettingsStore(stack.settingsPath);
      externalStore.setPatch(
        {
          onboardingCompleted: true,
          rootRuntime: 'claude-cli',
          projectRuntime: 'claude-cli',
          providerKind: 'local_cli',
          activeProviderKind: 'local_cli',
          'desktop.imports': {
            codingCliIds: ['cli-claude-code'],
            primaryCodingCliId: 'cli-claude-code',
          },
        },
        true,
      );

      // 3. Without restarting Gateway, GET /api/settings immediately sees fresh disk values and NO stale overlay keys
      const afterGet = await fetchJson(`${stack.baseUrl}/api/settings`);
      assert.equal(afterGet.status, 200);
      const s = afterGet.body.settings as Record<string, unknown>;
      assert.equal(s.rootRuntime, 'claude-cli');
      assert.equal(s.projectRuntime, 'claude-cli');
      assert.equal(s.providerKind, 'local_cli');
      assert.equal(s.activeProviderKind, 'local_cli');
      assert.equal(s['model.root'], undefined);
      assert.equal(s.defaultModel, undefined);
      assert.equal(s.theme, undefined);

      // 4. GET /api/onboarding/status and GET /api/bootstrap also immediately reflect the external disk reload
      const statusRes = await fetchJson(`${stack.baseUrl}/api/onboarding/status`);
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.body.rootRuntime, 'claude-cli');
      assert.equal(statusRes.body.providerKind, 'local_cli');

      const bootRes = await fetchJson(`${stack.baseUrl}/api/bootstrap`);
      assert.equal(bootRes.status, 200);
      assert.deepEqual(bootRes.body.uiPrefs, {});

      // 5. Subsequent partial PUT /api/settings merges on top of fresh disk state without resurrecting stale overlay keys
      const afterPut = await fetchJson(`${stack.baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ theme: 'light' }),
      });
      assert.equal(afterPut.status, 200, JSON.stringify(afterPut.body));
      const saved = afterPut.body.settings as Record<string, unknown>;
      assert.equal(saved.rootRuntime, 'claude-cli');
      assert.equal(saved.theme, 'light');
      assert.equal(saved['model.root'], undefined);
      assert.equal(saved.defaultModel, undefined);
      const onDisk = JSON.parse(fs.readFileSync(stack.settingsPath, 'utf8')) as Record<string, unknown>;
      assert.equal(onDisk.rootRuntime, 'claude-cli');
      assert.equal(onDisk['model.root'], undefined);
      assert.equal(onDisk.defaultModel, undefined);
    });

    it('Web settings save persists node-setup-policy.json for CLI and local Ollama runtimes so runNodeDoctor passes immediately', async (t) => {
      const stack = await startGatewayStack({
        gatewayOptions: ({ dir }) => ({
          env: {
            HOME: dir,
            LEAF_DATA_DIR: dir,
            LEAF_GATEWAY_AUTH: 'off',
            OPENAI_API_KEY: '',
            ANTHROPIC_API_KEY: '',
            GEMINI_API_KEY: '',
          },
        }),
      });
      t.after(stack.cleanup);

      const policyPath = path.join(stack.dir, NODE_SETUP_POLICY_FILENAME);
      assert.equal(fs.existsSync(policyPath), false);

      // 1. Local CLI onboarding writes node-setup-policy.json
      const cliOnboard = await postJson(`${stack.baseUrl}/api/settings`, { settings: {
        onboardingCompleted: true,
        rootRuntime: 'claude-cli',
        'model.root': 'claude-sonnet-4-5',
      } });
      assert.equal(cliOnboard.status, 200, JSON.stringify(cliOnboard.body));
      assert.equal(fs.existsSync(policyPath), true);
      const cliPolicy = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
      assert.equal(cliPolicy.defaultRuntimeId, 'claude');
      assert.equal(cliPolicy.defaultModel, 'claude-sonnet-4-5');
      assert.equal(cliPolicy.policyRev, 1);
      if (process.platform !== 'win32') {
        assert.equal(fs.lstatSync(policyPath).mode & 0o777, 0o600);
      }

      const docReport = await runNodeDoctor({
        configDir: stack.dir,
        dataDir: stack.dir,
        localNodeState: 'running',
        drivers: new RuntimeDriverRegistry([makeStubDriver('claude', 'unverified')]),
        env: { HOME: stack.dir, LEAF_DATA_DIR: stack.dir },
      });
      assert.equal(docReport.exitCode, 0);
      assert.equal(docReport.status, 'configured_unverified');
      assert.equal(docReport.defaultRuntime, 'claude');

      // 2. Loopback Ollama onboarding updates node-setup-policy.json cleanly
      const ollamaOnboard = await postJson(`${stack.baseUrl}/api/settings/provider-keys`, {
        provider: 'custom',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'llama3.2',
      });
      assert.equal(ollamaOnboard.status, 200, JSON.stringify(ollamaOnboard.body));
      const ollamaPolicy = JSON.parse(fs.readFileSync(policyPath, 'utf8'));
      assert.equal(ollamaPolicy.defaultRuntimeId, 'ollama');
      assert.equal(ollamaPolicy.defaultModel, 'llama3.2');
      assert.equal(ollamaPolicy.policyRev, 2);

      const ollamaDoctor = await runNodeDoctor({
        configDir: stack.dir,
        dataDir: stack.dir,
        localNodeState: 'running',
        drivers: new RuntimeDriverRegistry([makeStubDriver('ollama', 'unverified')]),
        env: { HOME: stack.dir, LEAF_DATA_DIR: stack.dir },
      });
      assert.equal(ollamaDoctor.exitCode, 0);
      assert.equal(ollamaDoctor.defaultRuntime, 'ollama');
    });
  });
});

describe("UNC workspace roots and case-variant root resolution", () => {
  function fixture(t: TestContext) {
    const home = fs.realpathSync(makeTmpDir('leaf-roots-'));
    const dir = path.join(home, 'data');
    fs.mkdirSync(dir);
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const policyFilePath = path.join(dir, 'policy.json');
    const env = { HOME: home, LEAF_DATA_DIR: dir };
    return { home, dir, env, policyFilePath, store: new PolicyStore({ policyFilePath, env }) };
  }

  it('round-trips UNC roots and aliases through policy and gateway config', (t) => {
    const { env, policyFilePath, store } = fixture(t);
    const aliases = {
      share: String.raw`\\server\share\部门\cli`,
      forward: '//server/share/other',
      extended: String.raw`\\?\UNC\server\share\long`,
      drive: 'D:/projects/demo',
    };
    const roots = Object.values(aliases);
    const expected = roots.map(root => path.win32.resolve(root));
    store.update({ workFileRoots: roots, historicalWorkFileRoots: roots, workPathAliases: aliases }, { actorId: 'setup' });
    const disk = JSON.parse(fs.readFileSync(policyFilePath, 'utf8'));
    const config = loadGatewayConfig({ policyFilePath }, env);
    for (const policy of [disk, config.policyStore!.getSnapshot().policy]) {
      for (const values of [policy.workFileRoots, policy.historicalWorkFileRoots, Object.values(policy.workPathAliases)]) {
        assert.deepEqual(values.map((root: string) => path.win32.resolve('C:\\', root)), expected);
      }
    }
    assert.deepEqual(Object.values(config.workPathAliases), expected);
    // Only inspect foreign roots where validation cannot contact an SMB server.
    if (process.platform !== 'win32') {
      assert.deepEqual(config.workFileRoots, expected);
      assert.deepEqual(config.historicalWorkFileRoots, []);
      assert.deepEqual(parseWorkFileRoots({ ...env, LEAF_WORK_FILE_ROOTS: roots.join(';') }).slice(0, roots.length), expected);
    }
  });

  const posixOnly = { skip: process.platform === 'win32' && 'Requires POSIX directory semantics' };

  it('keeps a literal POSIX backslash distinct from a directory separator', posixOnly, (t) => {
    const { home, env, policyFilePath, store } = fixture(t);
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    t.after(() => {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    });
    const literal = path.join(home, 'Code\\sub');
    const nested = path.join(home, 'Code', 'sub');
    fs.mkdirSync(literal);
    fs.mkdirSync(nested, { recursive: true });
    store.update({
      workFileRoots: [literal], historicalWorkFileRoots: [literal],
      workPathAliases: { current: literal, relative: '~/Code\\sub' },
    }, { actorId: 'setup' });
    const config = loadGatewayConfig({ policyFilePath }, env);
    assert.deepEqual(config.workFileRoots, [literal]);
    assert.deepEqual(config.historicalWorkFileRoots, [literal]);
    assert.deepEqual(config.workPathAliases, { current: literal, relative: path.join(os.homedir(), 'Code\\sub') });
    assert.ok(!config.fileReadRoots!.includes(nested));
    assert.equal(parseWorkFileRoots({ ...env, LEAF_WORK_FILE_ROOTS: '~/Code\\sub' })[0], literal);
  });

  function useDarwinPlatform(t: TestContext) {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    t.after(() => { Object.defineProperty(process, 'platform', platform); });
  }

  it('only merges macOS case variants when both resolve to the same inode', posixOnly, (t) => {
    const { home } = fixture(t);
    useDarwinPlatform(t);
    const upper = path.join(home, 'Project');
    const lower = path.join(home, 'project');
    assert.equal(sameWorkspaceRoot(upper, lower), false);
    fs.mkdirSync(upper);
    if (!fs.existsSync(lower)) fs.symlinkSync(upper, lower, 'dir');
    assert.equal(sameWorkspaceRoot(upper, lower), true);
  });

  it('retains case-distinct macOS workspace reports across settings changes and restart', posixOnly, async (t) => {
    const { home, dir, env, policyFilePath, store } = fixture(t);
    const oldRoot = path.join(home, 'Code');
    const nextRoot = path.join(home, 'code');
    fs.mkdirSync(oldRoot);
    const sameDirectory = fs.existsSync(nextRoot);
    if (!sameDirectory) fs.mkdirSync(nextRoot);
    const file = path.join(oldRoot, 'deliverables', 'I1', 'report.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'original report');
    store.update({ workFileRoots: [oldRoot] }, { actorId: 'setup' });
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ workspaceDir: oldRoot }));

    useDarwinPlatform(t);
    const start = () => startGatewayStack({ dir, gatewayOptions: { policyFilePath, requireAuth: false, env } });
    let stack: GatewayStackHandle | undefined;
    try {
      stack = await start();
      await stack.gateway.bridge.upsertActor({ id: 'root', kind: 'root', name: 'Root', workDir: oldRoot });
      const issue = await postJson(`${stack.baseUrl}/api/issues`, {
        id: 'I1', num: 1, title: 'Report', assignee_id: 'root', body: `![[${file}]]`,
      });
      assert.ok(issue.status < 300, issue.raw);
      const checkReport = async (baseUrl: string) => {
        const encoded = encodeURIComponent(file);
        const preview = `/api/deliverables/${encoded}/1`;
        for (const url of [preview, `${preview}/raw`, `/api/work-file?path=${encoded}`]) {
          const result = await fetchJson(baseUrl + url);
          assert.equal(result.status, 200, result.raw);
          assert.match(result.raw, /original report/);
        }
      };
      await checkReport(stack.baseUrl);
      const change = await fetchJson(`${stack.baseUrl}/api/settings`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspaceDir: nextRoot }),
      });
      assert.equal(change.status, 200, change.raw);
      const policy = store.getSnapshot({ force: true }).policy;
      assert.deepEqual(policy.workFileRoots, [fs.realpathSync(nextRoot)]);
      assert.deepEqual(policy.historicalWorkFileRoots ?? [], sameDirectory ? [] : [oldRoot]);
      await checkReport(stack.baseUrl);
      await stack.cleanup();
      stack = await start();
      await checkReport(stack.baseUrl);
    } finally {
      await stack?.cleanup();
    }
  });
});
