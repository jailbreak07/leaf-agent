import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseCliArgs } from '../../cli/src/ctx/env.ts';
import { withProvisionedWorktree } from '../../cli/src/ctx/worktree-lifecycle.ts';
import { KernelClient } from '../../kernel/src/index.ts';
import { collectDeliverableWorkspaceRoots, resolveHostDeliverablesDir } from '../../store/src/index.ts';
import { PolicyStore } from '../../platform/src/index.ts';
import { createActorToolExecutor } from '../../runner/src/host-turn-env.ts';
import { provisionActorIssueDeliverablesDir, resolveActorIssueDeliverablesDir } from '../../runner/src/issue-deliverables.ts';
import { buildSystemPrompt } from '../../runner/src/prompt-builder.ts';
import { createToolBatch } from '../../runner/src/pi-core/calls.ts';
import { hydrateTurnContext } from '../../runner/src/api-turn-context.ts';
import { buildAgyContinuityHistory } from '../../runner/src/harness-session-continuity.ts';
import { BoundaryClient, runTurnLoop, type DelegateExecutionRequest, type ModelRequest } from '../../runner/src/index.ts';
import { ReadOnlyLocalStore } from '../../runner/src/store-ro.ts';
import {
  buildWorkspacePathCheckOptions,
  checkForbiddenWorkspacePath,
  loadGatewayConfig,
  parseWorkFileRoots,
  validateWorkspaceDirCandidate,
} from '../src/config.ts';
import { readWorkFileView, resolveSafeWorkFilePath } from '../src/deliverables.ts';
import { availableDiscoverySources, discoverySources, snapshot } from '../src/routes/discovery-snapshot.ts';
import {
  DISCOVERY_FALLBACK_INITIAL_MS,
  DISCOVERY_FALLBACK_MAX_MS,
  DISCOVERY_FALLBACK_RECHECK_MS,
} from '../src/routes/onboarding-discovery.ts';
import { ensureAndCanonicalizeWorkspaceDir } from '../src/routes/settings.ts';
import { waitFor } from './helpers/async.ts';
import { fetchJson, postJson } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';
import { makeHomeEnv as makeEnv, makeTmpDir } from './helpers/tmp.ts';

async function upsertRootActor(
  socketPath: string,
  actor: { id?: string; name?: string; model?: string; budgetCents?: number; workDir: string },
): Promise<void> {
  const client = new BoundaryClient(socketPath);
  await client.connect();
  try {
    await client.upsertActor({
      id: actor.id ?? 'root',
      kind: 'root',
      name: actor.name ?? 'Root',
      ...(actor.model ? { model: actor.model } : {}),
      ...(actor.budgetCents !== undefined ? { budgetCents: actor.budgetCents } : {}),
      workDir: actor.workDir,
    });
  } finally {
    await client.close();
  }
}

describe('Workspace root security & LEAF_WORK_FILE_ROOTS boundaries', () => {
  it('readSettingsWorkspaceDir & validateWorkspaceDirCandidate reject traversal, /, ~, $HOME & ancestors, forbidden/sensitive/state roots, dataDir subdirs, os.tmpdir(), and dangling/loop symlinks', (t) => {
    const tmp = makeTmpDir('leaf-ws-sec-p0-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const fakeHome = path.join(tmp, 'home');
    const dataDir = path.join(tmp, 'data');
    const safeCustomWs = path.join(tmp, 'safe-custom-ws');
    const outsideDir = path.join(tmp, 'outside-dir');
    for (const d of [
      fakeHome,
      dataDir,
      safeCustomWs,
      outsideDir,
      path.join(fakeHome, '.ssh'),
      path.join(fakeHome, 'my-notes'),
      path.join(dataDir, 'backups'),
      path.join(dataDir, 'logs'),
      path.join(dataDir, 'workspace'),
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const privateHomeFile = path.join(fakeHome, 'private-notes.txt');
    const safeFile = path.join(safeCustomWs, 'hello.md');
    const tildeSafeFile = path.join(fakeHome, 'my-notes', 'ok.md');
    fs.writeFileSync(privateHomeFile, 'TOP_SECRET_HOME_NOTES\n', 'utf8');
    fs.writeFileSync(safeFile, '# Safe Custom Workspace\n', 'utf8');
    fs.writeFileSync(tildeSafeFile, '# Tilde Workspace\n', 'utf8');

    const symlinkToEtc = path.join(tmp, 'link-to-etc');
    const symlinkToHome = path.join(tmp, 'link-to-home');
    const symlinkToData = path.join(tmp, 'link-to-data');
    const brokenSymlink = path.join(tmp, 'broken-link');
    const loopA = path.join(tmp, 'loop-a');
    const loopB = path.join(tmp, 'loop-b');
    fs.symlinkSync('/etc', symlinkToEtc);
    fs.symlinkSync(fakeHome, symlinkToHome);
    fs.symlinkSync(dataDir, symlinkToData);
    fs.symlinkSync('/etc/nonexistent-leaf-subdir', brokenSymlink);
    fs.symlinkSync(loopB, loopA);
    fs.symlinkSync(loopA, loopB);

    const settingsPath = path.join(dataDir, 'settings.json');
    const env = makeEnv(fakeHome, { LEAF_DATA_DIR: dataDir });
    const cfg = loadGatewayConfig({ settingsPath }, env);
    const checkOpts = buildWorkspacePathCheckOptions(cfg, env);

    const dangerousInputs = [
      '~/../../../../etc',
      '/',
      '///',
      '~',
      '~/',
      fakeHome,
      path.dirname(fakeHome),
      path.dirname(os.homedir()),
      '/etc',
      '/etc/ssh',
      '/var/lib/leaf/v4',
      '/var/lib/leaf-dev',
      '/proc',
      '/sys',
      '/root',
      '/tmp',
      os.tmpdir(),
      '../outside-dir',
      'relative/workspace',
      '~root/work',
      '~/.ssh',
      `${safeCustomWs}\x00bad`,
      dataDir,
      path.join(dataDir, 'backups'),
      path.join(dataDir, 'logs'),
      path.join(dataDir, 'traces'),
      path.join(dataDir, 'uploads'),
      path.join(dataDir, 'attachments'),
      symlinkToEtc,
      symlinkToHome,
      symlinkToData,
      path.join(symlinkToData, 'new-child'),
      brokenSymlink,
      path.join(brokenSymlink, 'child'),
      loopA,
      path.join(loopA, 'child'),
      path.join(symlinkToEtc, 'nonexistent-child'),
    ];

    for (const badWs of dangerousInputs) {
      assert.equal(validateWorkspaceDirCandidate(badWs, checkOpts).ok, false, `must reject ${badWs}`);
      fs.writeFileSync(settingsPath, JSON.stringify({ workspaceDir: badWs }), 'utf8');
      const roots = cfg.workFileRoots;
      for (const forbidden of [
        '/',
        '/etc',
        fakeHome,
        dataDir,
        tmp,
        path.join(brokenSymlink, 'child'),
        path.join(dataDir, 'backups'),
      ]) {
        assert.equal(roots.includes(forbidden), false, `roots must exclude ${forbidden} for workspaceDir=${badWs}`);
      }
      const etcView = readWorkFileView('/etc', { roots, home: fakeHome });
      assert.equal(etcView.ok, false);
      assert.equal(etcView.status, 403);
      const homeFileView = readWorkFileView(privateHomeFile, { roots, home: fakeHome });
      assert.equal(homeFileView.ok, false);
      assert.equal(homeFileView.status, 403);
    }

    const fallbackWs = path.join(dataDir, 'workspace');
    assert.equal(validateWorkspaceDirCandidate(fallbackWs, checkOpts).ok, true);
    assert.equal(checkForbiddenWorkspacePath(path.join(dataDir, 'workspace-other'), checkOpts) !== null, true);

    fs.writeFileSync(settingsPath, JSON.stringify({ workspaceDir: safeCustomWs }), 'utf8');
    const safeView = readWorkFileView(safeFile, { roots: cfg.workFileRoots, home: fakeHome });
    assert.equal(safeView.ok, true);
    assert.match(safeView.view.text, /Safe Custom Workspace/);

    fs.writeFileSync(settingsPath, JSON.stringify({ workspaceDir: '~/my-notes' }), 'utf8');
    const tildeView = readWorkFileView(tildeSafeFile, { roots: cfg.workFileRoots, home: fakeHome });
    assert.equal(tildeView.ok, true);
    assert.match(tildeView.view.text, /Tilde Workspace/);
  });

  it('defense-in-depth: resolveSafeWorkFilePath, parseWorkFileRoots (LEAF_WORKSPACE_DIR), and policy.workFileRoots reject forbidden, sensitive (~/.ssh), bare $HOME, and bare /tmp roots', (t) => {
    const tmp = makeTmpDir('leaf-ws-sec-did-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const fakeHome = path.join(tmp, 'home');
    const sshDir = path.join(fakeHome, '.ssh');
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(sshDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const sshConfig = path.join(sshDir, 'config');
    const homeSecret = path.join(fakeHome, 'private-notes.txt');
    fs.writeFileSync(sshConfig, 'Host prod\n  User root\n', 'utf8');
    fs.writeFileSync(homeSecret, 'HOME_PRIVATE_DATA\n', 'utf8');

    const symlinkToEtc = path.join(tmp, 'etc-link');
    const symlinkToSsh = path.join(tmp, 'ssh-link');
    fs.symlinkSync('/etc', symlinkToEtc);
    fs.symlinkSync(sshDir, symlinkToSsh);

    const directRoots = ['/', '/etc', '/var/lib/leaf/v4', '/tmp', os.tmpdir(), '~', '~/.ssh', fakeHome, path.dirname(fakeHome), sshDir, symlinkToEtc, symlinkToSsh];
    assert.equal(resolveSafeWorkFilePath('/etc', { roots: directRoots, home: fakeHome }).ok, false);
    assert.partialDeepStrictEqual(readWorkFileView('/etc', { roots: directRoots, home: fakeHome }), { ok: false, status: 403 });
    assert.equal(resolveSafeWorkFilePath('~/.ssh/config', { roots: ['~/.ssh', sshDir], home: fakeHome }).ok, false);
    assert.partialDeepStrictEqual(readWorkFileView(sshConfig, { roots: [sshDir, symlinkToSsh], home: fakeHome }), { ok: false, status: 403 });
    assert.partialDeepStrictEqual(readWorkFileView(homeSecret, { roots: [fakeHome, path.dirname(fakeHome)], home: fakeHome }), { ok: false, status: 403 });

    for (const badEnvWs of ['~/.ssh', sshDir, '~', fakeHome, '/etc', '/tmp', symlinkToEtc, symlinkToSsh]) {
      const roots = parseWorkFileRoots(makeEnv(fakeHome, { LEAF_WORKSPACE_DIR: badEnvWs }));
      for (const blocked of [sshDir, fakeHome, '/etc', '/tmp']) {
        assert.equal(roots.includes(blocked), false, `parseWorkFileRoots must drop LEAF_WORKSPACE_DIR=${badEnvWs}`);
      }
    }

    const validPolicyWs = path.join(tmp, 'policy-ws');
    fs.mkdirSync(validPolicyWs, { recursive: true });
    const policyPath = path.join(dataDir, 'policy.json');
    fs.writeFileSync(
      policyPath,
      JSON.stringify({ schemaVersion: 1, workFileRoots: [validPolicyWs, fakeHome, path.dirname(fakeHome), '/tmp'] }),
      'utf8',
    );
    const cfg = loadGatewayConfig({ policyFilePath: policyPath, settingsPath: path.join(dataDir, 'settings.json') }, makeEnv(fakeHome, { LEAF_DATA_DIR: dataDir }));
    assert.equal(cfg.workFileRoots.includes(validPolicyWs), true);
    assert.equal(cfg.workFileRoots.includes(fakeHome), false);
    assert.equal(cfg.workFileRoots.includes(path.dirname(fakeHome)), false);
    assert.equal(cfg.workFileRoots.includes('/tmp'), false);
  });

  it('write-side: PUT/POST /api/settings, POST /api/settings/provider-keys, and ensureAndCanonicalizeWorkspaceDir reject protected/forbidden roots without mkdirSync side effects', async (t) => {
    const tmp = makeTmpDir('leaf-ws-sec-write-');
    const fakeHome = path.join(tmp, 'home');
    const dataDir = path.join(tmp, 'data');
    const validWs = path.join(tmp, 'valid-ws');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'backups'), { recursive: true });

    const symlinkToEtc = path.join(tmp, 'link-etc');
    const symlinkToHome = path.join(tmp, 'link-home');
    const symlinkToData = path.join(tmp, 'link-data');
    const brokenSymlink = path.join(tmp, 'broken-link');
    fs.symlinkSync('/etc', symlinkToEtc);
    fs.symlinkSync(fakeHome, symlinkToHome);
    fs.symlinkSync(dataDir, symlinkToData);
    fs.symlinkSync('/etc/nonexistent-leaf-subdir', brokenSymlink);

    const env = makeEnv(fakeHome, { LEAF_DATA_DIR: dataDir });
    const stack = await startGatewayStack({ dir: dataDir, gatewayOptions: { env } });
    t.after(async () => {
      await stack.cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    const newChildUnderDataLink = path.join(symlinkToData, 'side-effect-child');
    const rejectedInputs = [
      '/', '~', '~/', fakeHome, path.dirname(fakeHome), path.dirname(os.homedir()),
      '/etc', '/var/lib/leaf/v4', '/proc', '/tmp', os.tmpdir(),
      '~/../../../../etc', '../outside', '~/.ssh',
      dataDir, tmp,
      path.join(dataDir, 'backups'), path.join(dataDir, 'logs'), path.join(dataDir, 'traces'),
      path.join(dataDir, 'uploads'), path.join(dataDir, 'attachments'),
      symlinkToEtc, symlinkToHome, symlinkToData, newChildUnderDataLink,
      brokenSymlink, path.join(brokenSymlink, 'child'), path.join(symlinkToEtc, 'new-child-dir'),
    ];

    for (const badWs of rejectedInputs) {
      await assert.rejects(
        () => ensureAndCanonicalizeWorkspaceDir(badWs, env, stack.gateway.config),
        (err: unknown) =>
          (err as { code?: string; status?: number })?.code === 'INVALID_WORKSPACE_DIR' &&
          (err as { status?: number })?.status === 400,
      );
      const putRes = await fetchJson<{ code?: string }>(`${stack.baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { workspaceDir: badWs } }),
      });
      assert.equal(putRes.status, 400, `PUT /api/settings must reject ${badWs}`);
      assert.equal(putRes.body.code, 'INVALID_WORKSPACE_DIR');

      const postRes = await postJson(`${stack.baseUrl}/api/settings`, { key: 'workspaceDir', value: badWs });
      assert.equal(postRes.status, 400, `POST /api/settings must reject ${badWs}`);
    }

    for (const badOnboardWs of [dataDir, tmp, path.join(dataDir, 'traces'), path.join(dataDir, 'backups'), symlinkToData, newChildUnderDataLink, brokenSymlink, '/', '~']) {
      const apiOnboard = await postJson(stack.baseUrl + '/api/settings/provider-keys', {
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-onboarding-reject-1234',
        model: 'gpt-4o',
        workspaceDir: badOnboardWs,
      });
      assert.equal(apiOnboard.status, 400);
    }

    assert.equal(fs.existsSync(path.join(dataDir, 'side-effect-child')), false);

    const okPut = await fetchJson(`${stack.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { workspaceDir: validWs } }),
    });
    assert.equal(okPut.status, 200, okPut.raw);
    assert.equal(fs.existsSync(validWs), true);

    const fallbackPut = await fetchJson(`${stack.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { workspaceDir: path.join(dataDir, 'workspace') } }),
    });
    assert.equal(fallbackPut.status, 200, fallbackPut.raw);
  });

  it('explicit LEAF_WORK_FILE_ROOTS boundary is NEVER widened by settings.json workspaceDir, LEAF_WORKSPACE_DIR, or broad ~/LeafAgent', (t) => {
    const tmp = makeTmpDir('leaf-ws-sec-p1-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const fakeHome = path.join(tmp, 'home');
    const dataDir = path.join(tmp, 'data');
    const allowedWs = path.join(tmp, 'allowed-ws');
    const allowedSub = path.join(allowedWs, 'nested');
    const outsideDir = path.join(tmp, 'outside-dir');
    const envWsDir = path.join(tmp, 'env-ws-dir');
    const homeLeafAgent = path.join(fakeHome, 'LeafAgent');
    for (const d of [fakeHome, dataDir, allowedSub, outsideDir, envWsDir, homeLeafAgent]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const allowedFile = path.join(allowedSub, 'ok.md');
    const outsideFile = path.join(outsideDir, 'notes.txt');
    const envWsFile = path.join(envWsDir, 'secret.md');
    const homeLeafFile = path.join(homeLeafAgent, 'root-note.md');
    fs.writeFileSync(allowedFile, '# Allowed\n', 'utf8');
    fs.writeFileSync(outsideFile, 'SENSITIVE_OUTSIDE_DATA\n', 'utf8');
    fs.writeFileSync(envWsFile, 'ENV_WS_OUTSIDE\n', 'utf8');
    fs.writeFileSync(homeLeafFile, 'HOME_LEAF_ROOT_NOTE\n', 'utf8');

    const settingsPath = path.join(dataDir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ workspaceDir: outsideDir }), 'utf8');

    const cfg = loadGatewayConfig(
      { settingsPath },
      makeEnv(fakeHome, {
        LEAF_DATA_DIR: dataDir,
        LEAF_WORK_FILE_ROOTS: allowedWs,
        LEAF_WORKSPACE_DIR: envWsDir,
      }),
    );

    assert.equal(cfg.workFileRoots.includes(outsideDir), false);
    assert.equal(cfg.workFileRoots.includes(fs.realpathSync(outsideDir)), false);
    assert.equal(cfg.workFileRoots.includes(envWsDir), false);
    assert.equal(cfg.workFileRoots.includes(homeLeafAgent), false);

    for (const blocked of [outsideFile, envWsFile, homeLeafFile]) {
      const view = readWorkFileView(blocked, { roots: cfg.workFileRoots, home: fakeHome });
      assert.equal(view.ok, false);
      assert.equal(view.status, 403);
    }

    const allowedView = readWorkFileView(allowedFile, { roots: cfg.workFileRoots, home: fakeHome });
    assert.equal(allowedView.ok, true);
    assert.match(allowedView.view.text, /Allowed/);
  });
});

function initRepo(dir: string) {
  fs.mkdirSync(dir, {recursive:true});
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=a@example.org', '-c', 'user.name=test', ...args], {cwd:dir});
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'export.ts'), 'first');
  git('add', 'export.ts');
  git('commit', '-qm', 'prepare exports');
  fs.writeFileSync(path.join(dir, 'export.ts'), 'unfinished');
  return git;
}

describe('Discovery takeover delivery & platform safety', () => {
  it('validates merged grants before saving and sends CLI defaults to the approved driver without --model', async t => {
    const home = makeTmpDir('leaf-default-');
    const workspaceDir = path.join(home, 'project');
    initRepo(workspaceDir);
    const stack = await startGatewayStack({ gatewayOptions: ({ dir }) => ({
      requireAuth: false, env: { HOME: home, LEAF_DATA_DIR: dir }, defaultModel: 'claude-cli/default',
    }) });
    t.after(async () => { await stack.cleanup(); fs.rmSync(home, { recursive: true, force: true }); });
    const { dbPath, tracesDir, socketPath, settingsPath, dir } = stack;
    const policyFilePath = path.join(dir, 'policy.json');
    fs.writeFileSync(policyFilePath, JSON.stringify({ schemaVersion: 1, defaultModel: 'claude-cli/default',
      roleModels: { coordinator: { model: 'claude-cli/default' } } }));
    await upsertRootActor(socketPath, { workDir: workspaceDir, model: 'claude-cli/opus' });
    const url = stack.baseUrl + '/api/onboarding';
    const imports = { codingCliIds: ['cli-antigravity'] };
    const setup = (extra = {}) => save({
      onboardingCompleted: true, rootRuntime: 'agy-cli', workspaceDir, 'desktop.imports': imports,
      'model.root': null, ...extra,
    });
    const save = (settings: Record<string, unknown>) => fetchJson(stack.baseUrl + '/api/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ settings }),
    });
    const rootModel = () => stack.gateway.store.getAgent('root')?.model;
    assert.equal((await setup({ 'desktop.imports': { codingCliIds: [] } })).status, 400);
    assert.equal(rootModel(), 'claude-cli/opus');
    assert.equal((await setup({ 'model.root': 'gemini-4-neon' })).status, 200);
    assert.equal(rootModel(), 'agy-cli/gemini-4-neon');
    assert.equal((await setup()).status, 200);
    assert.equal(rootModel(), 'agy-cli/default');
    assert.equal((await save({ 'desktop.imports': { gitRepoIds: [] } })).status, 200);
    const before = fs.readFileSync(settingsPath, 'utf8');
    assert.deepEqual(JSON.parse(before)['desktop.imports'].codingCliIds, imports.codingCliIds);
    assert.equal((await save({ rootRuntime: 'claude-cli' })).status, 400);
    assert.equal((await save({ 'runtimeMode::root': 'codex-cli' })).status, 400);
    assert.equal((await save({ actorRuntimes: { root: ' Claude-CLI ' } })).status, 400);
    assert.equal((await save({ 'runtimeMode::root': 'claude-cli',
      'desktop.imports': { codingCliIds: ['cli-antigravity', 'cli-claude-code'] } })).status, 400);
    assert.equal((await save({ 'model.root': 'claude-cli/opus' })).status, 400);
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), before);
    assert.equal(rootModel(), 'agy-cli/default');
    const plan = (await fetchJson(url + '/discovery')).body;
    assert.equal(plan.receiver, 'agy-cli');
    assert.equal(plan.model, 'agy-cli');
    const run = await postJson(url + '/discovery', { plan, selected: ['workspace'] });
    assert.ok(run.body.seq, run.raw);
    const launches: string[][] = [];
    const turn = () => runTurnLoop({ dbPath, tracesDir, socketPath, settingsPath, policyFilePath,
      actorId: 'root', sessionId: crypto.randomUUID(), env: { HOME: home, LEAF_DATA_DIR: dir },
      agyCliExecutor: async req => {
        launches.push([...req.args]);
        req.onEvent({ type: 'result', sessionId: 'native', result: 'ok' });
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal((await save({ 'desktop.imports': { codingCliIds: [] } })).status, 200);
    const denied = await turn();
    assert.equal(denied.status, 'blocked');
    assert.equal(launches.length, 0);
    const bootstrap = await fetchJson<{ actors: Array<{ id: string; runtimeState?: { kind: string; reason: string } }> }>(
      stack.baseUrl + '/api/bootstrap',
    );
    const state = bootstrap.body.actors.find(a => a.id === 'root')?.runtimeState;
    assert.equal(state?.kind, 'held');
    assert.equal(state?.reason, 'cli_not_authorized:agy');
    assert.equal((await save({ 'desktop.imports': imports })).status, 200);
    const result = await turn();
    assert.equal(result.status, 'completed', result.reason);
    assert.equal(launches.length, 1);
    assert.ok(!launches[0]!.includes('--model'));
    assert.equal((await save({ 'model.root': 'gemini-4-neon' })).status, 200);
    assert.equal((await save({ rootRuntime: 'codex-cli', 'desktop.imports': { codingCliIds: ['cli-codex'] },
      actorRuntimes: { root: 'codex-cli' }, 'model.root': '' })).status, 200);
    assert.equal(rootModel(), 'codex-cli/default');
    assert.equal((await save({ actorRuntimes: {}, 'model.root': 'gpt-5.4' })).status, 200);
    assert.equal(rootModel(), 'codex-cli/gpt-5.4');
    const reset = await postJson(stack.baseUrl + '/api/settings', { key: 'model.root', value: null });
    assert.equal(reset.status, 200, reset.raw);
    assert.equal(rootModel(), 'codex-cli/default');
    // A root-only save must not require reauthorizing the unchanged project runtime.
    assert.equal((await save({ rootRuntime: 'codex-cli', clearDefaultModel: true })).status, 200);
    assert.equal((await save({ 'model.root': 'gpt-5.4' })).status, 200);
    const switchCli = await save({ rootRuntime: 'agy-cli', 'desktop.imports': imports });
    assert.equal(switchCli.status, 200, switchCli.raw);
    assert.equal(rootModel(), 'agy-cli/default', 'a bare model from the last CLI must not follow a runtime switch');
    assert.equal((await fetchJson(url + '/discovery')).body.model, 'agy-cli');
    assert.equal((await save({ rootRuntime: 'api' })).status, 400);
    fs.writeFileSync(path.join(dir, 'provider-keys.json'), JSON.stringify({
      version: 1, defaultProvider: 'custom',
      providers: { custom: { baseUrl: 'https://relay.example/v1', slots: [{ apiKey: 'sk-test-i4964', baseUrl: 'https://relay.example/v1' }] } },
    }), { mode: 0o600 });
    assert.equal((await save({ rootRuntime: 'api', activeProviderKind: 'custom' })).status, 200);
    assert.equal(rootModel(), null, 'the CLI placeholder must not leak into an API model');
  });

  it('reuses only live identical discovery approvals and ties reminders to the actual input and turn', async t => {
    const home = makeTmpDir('leaf-disc-retry-');
    const workspaceDir = path.join(home, 'Desktop');
    initRepo(workspaceDir);
    const pi = path.join(home, '.pi/agent/sessions');
    fs.mkdirSync(pi, { recursive: true });
    fs.writeFileSync(path.join(pi, 'session.jsonl'), JSON.stringify({ type: 'session', cwd: workspaceDir }));
    const stack = await startGatewayStack({ gatewayOptions: ({ dir }) => ({
      requireAuth: false, env: { HOME: home, LEAF_DATA_DIR: dir },
    }) });
    t.after(async () => { await stack.cleanup(); fs.rmSync(home, { recursive: true, force: true }); });
    await upsertRootActor(stack.socketPath, { workDir: workspaceDir });
    const db = stack.db.raw;
    const endpoint = stack.baseUrl + '/api/onboarding/discovery';
    const setup = async (runtime: string, model?: string) => {
      const saved = await postJson(stack.baseUrl + '/api/settings', {
        settings: { rootRuntime: runtime, onboardingCompleted: true, 'model.root': model ?? null, workspaceDir },
      });
      assert.equal(saved.status, 200, saved.raw);
      return (await fetchJson(endpoint)).body;
    };
    let plan = await setup('codex-cli');
    const start = async (selected = ['workspace']) => {
      const res = await postJson<{ seq: number; id: string }>(endpoint, { plan, selected });
      assert.ok(res.body.seq, res.raw);
      return res.body.seq;
    };
    const timers: Array<() => void> = [];
    const schedule = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
      if (ms > 35000 && ms <= 42000) { timers.push(callback); return { unref() {} }; }
      return schedule(callback, ms, ...args);
    });
    const pending = (seq: number) => db.prepare('SELECT 1 FROM inbox WHERE seq=? AND drained_at IS NULL').get(seq);
    const count = () => db.prepare("SELECT count(*) n FROM inbox WHERE target_actor_id='user' AND sender_id='system'").get()!.n;
    const attempt = (seq: number, status: string) => {
      db.prepare(`INSERT INTO turn_attempts (attempt_id,actor_id,turn_id,lease_epoch,status,started_at,updated_at)
        VALUES (?, 'root', ?, ?, ?, 1, 2)`).run('a'+seq, 't'+seq, seq, status);
      db.prepare(`INSERT INTO turn_attempt_inbox (attempt_id,actor_id,inbox_seq,attempt_num,status,updated_at)
        VALUES (?, 'root', ?, 1, ?, 2)`).run('a'+seq, seq, status);
    };
    const reply = (turnId: string) => db.prepare(`INSERT INTO inbox (target_actor_id,sender_id,kind,payload,deliver_at,created_at)
      VALUES ('user','root','message',?,1,1)`).run(JSON.stringify({ turnId, text: 'reply' }));
    const a = await start();
    assert.equal(await start(), a);
    db.prepare('UPDATE inbox SET drained_at=3 WHERE seq=?').run(a);
    const b = await start();
    assert.notEqual(b, a);
    attempt(b, 'failed');
    const c = await start();
    assert.notEqual(c, b);
    assert.ok(!pending(b));
    const d = await start(['pi', 'workspace']);
    assert.notEqual(d, c);
    assert.ok(!pending(c));
    assert.equal(await start(['workspace', 'pi']), d);
    plan = await setup('codex-cli', 'gpt-5.4');
    const e = await start(['workspace', 'pi']);
    assert.notEqual(e, d);
    plan = await setup('agy-cli');
    const f = await start(['workspace', 'pi']);
    assert.notEqual(f, e);
    assert.ok(!pending(d) && !pending(e) && pending(f));
    attempt(f, 'running');
    assert.equal(await start(['workspace', 'pi']), f);
    reply('unrelated');
    assert.equal(timers.length, 6);
    timers.forEach(fn => fn());
    await new Promise(resolve => schedule(resolve, 50));
    assert.equal(count(), 0, 'I4979: a running attempt must not receive a failure reminder');
    const g = await start();
    assert.notEqual(g, f);
    assert.ok(pending(f), 'a running turn still owns its own input');
    db.prepare("UPDATE turn_attempts SET status='completed' WHERE attempt_id=?").run('a' + f);
    db.prepare("UPDATE turn_attempt_inbox SET status='completed' WHERE inbox_seq=?").run(f);
    db.prepare('UPDATE inbox SET drained_at=3 WHERE seq=?').run(f);
    attempt(g, 'running');
    reply('t' + g);
    timers.at(-1)!();
    await new Promise(resolve => schedule(resolve, 50));
    assert.equal(count(), 0, 'the actual turn reply suppresses its own reminder');
    db.prepare('UPDATE inbox SET drained_at=3 WHERE seq=?').run(g);
    await start();
    const fire = async () => {
      timers.at(-1)!();
      await new Promise(resolve => schedule(resolve, 50));
    };
    db.exec("UPDATE actors SET status='running' WHERE id='root'");
    await fire();
    assert.equal(count(), 0, 'I4979: root running without a local claim');
    db.exec(`UPDATE actors SET status='idle' WHERE id='root';
      INSERT INTO actors(id, kind, name, parent_id, status, updated_at)
      VALUES ('child','worker','child','root','running',1)`);
    await fire();
    assert.equal(count(), 0, 'I4979: child still working');
    db.exec("UPDATE actors SET status='idle' WHERE id='child'");
    await fire();
    await waitFor(() => count() === 1);
    const reminder = db.prepare("SELECT payload FROM inbox WHERE target_actor_id='user' AND sender_id='system'").get();
    assert.match(JSON.parse(String(reminder?.payload)).text, /^已检查 .+。暂未收到主助手的分析结果。$/);
  });

  it('defers and rechecks the 42s fallback while root is running, suppresses it on normal reply, and still fires on premature idle/error/hang', async (t) => {
    const home = makeTmpDir('leaf-disc-i5017-');
    const workspaceDir = path.join(home, 'demo-repo');
    initRepo(workspaceDir);
    const stack = await startGatewayStack({ gatewayOptions: ({ dir }) => ({
      requireAuth: false, env: { HOME: home, LEAF_DATA_DIR: dir },
    }) });
    t.after(async () => { await stack.cleanup(); fs.rmSync(home, { recursive: true, force: true }); });
    await upsertRootActor(stack.socketPath, { workDir: workspaceDir });
    const db = stack.db.raw;
    const endpoint = stack.baseUrl + '/api/onboarding/discovery';
    const saved = await postJson(stack.baseUrl + '/api/settings', { settings: { rootRuntime: 'codex-cli', onboardingCompleted: true, workspaceDir } });
    assert.equal(saved.status, 200, saved.raw);
    const plan = (await fetchJson(endpoint)).body;

    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const realDateNow = Date.now;
    let nowOffsetMs = 0;
    t.mock.method(Date, 'now', () => realDateNow() + nowOffsetMs);

    interface CapturedTimer {
      readonly callback: () => void;
      readonly ms: number;
      cleared: boolean;
    }
    const timers: CapturedTimer[] = [];
    const handleMap = new WeakMap<object, CapturedTimer>();
    t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
      if (typeof ms === 'number' && ms >= 1_000 && ms <= DISCOVERY_FALLBACK_INITIAL_MS) {
        const entry: CapturedTimer = { callback: () => (callback as (...a: unknown[]) => void)(...args), ms, cleared: false };
        const handle = { unref() {} };
        timers.push(entry);
        handleMap.set(handle, entry);
        return handle as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(callback, ms, ...args);
    });
    t.mock.method(globalThis, 'clearTimeout', (handle: unknown) => {
      if (handle && typeof handle === 'object') {
        const entry = handleMap.get(handle);
        if (entry) {
          entry.cleared = true;
          return;
        }
      }
      return realClearTimeout(handle as ReturnType<typeof setTimeout>);
    });

    const systemReminders = () =>
      db.prepare("SELECT seq, payload FROM inbox WHERE target_actor_id='user' AND sender_id='system' ORDER BY seq ASC").all() as Array<{ seq: number; payload: string }>;
    const startRun = async () => {
      const res = await postJson<{ seq: number; id: string; started: number }>(endpoint, { plan, selected: ['workspace'] });
      assert.equal(res.status, 200, res.raw);
      assert.ok(res.body.seq, res.raw);
      return res.body;
    };
    const settleFlush = () => new Promise<void>(resolve => realSetTimeout(resolve, 40));
    const fireLatestTimer = async () => {
      const latest = [...timers].reverse().find(x => !x.cleared);
      assert.ok(latest, 'expected an active fallback timer to be scheduled');
      latest.cleared = true;
      latest.callback();
      await settleFlush();
    };
    const recordAttempt = (seq: number, status: string, epoch = seq) => {
      db.prepare(`INSERT OR REPLACE INTO turn_attempts (attempt_id,actor_id,turn_id,lease_epoch,status,started_at,updated_at)
        VALUES (?, 'root', ?, ?, ?, ?, ?)`).run('a-' + seq, 't-' + seq, epoch, status, Date.now(), Date.now());
      db.prepare(`INSERT OR REPLACE INTO turn_attempt_inbox (attempt_id,actor_id,inbox_seq,attempt_num,status,updated_at)
        VALUES (?, 'root', ?, 1, ?, ?)`).run('a-' + seq, seq, status, Date.now());
    };
    const postRootReply = (turnId: string, text = '完整盘点报告') => {
      db.prepare(`INSERT INTO inbox (target_actor_id,sender_id,kind,payload,deliver_at,created_at)
        VALUES ('user','root','message',?,?,?)`).run(JSON.stringify({ turnId, text }), Date.now(), Date.now());
    };

    // Case 1: root is still running at +42s, reschedules recheck, and finishes with normal reply at +66s -> ZERO false fallback
    const run1 = await startRun();
    recordAttempt(run1.seq, 'running', 101);
    db.exec("UPDATE actors SET status='running' WHERE id='root'");

    nowOffsetMs += DISCOVERY_FALLBACK_INITIAL_MS;
    const countBefore42s = timers.length;
    await fireLatestTimer();
    assert.equal(systemReminders().length, 0, 'must not emit fallback at +42s while root is running');
    assert.equal(timers.length, countBefore42s + 1, 'must reschedule a follow-up recheck timer while running');
    assert.equal(timers.at(-1)!.ms, DISCOVERY_FALLBACK_RECHECK_MS);

    // Still running at +57s -> still no fallback, reschedules again
    nowOffsetMs += DISCOVERY_FALLBACK_RECHECK_MS;
    await fireLatestTimer();
    assert.equal(systemReminders().length, 0, 'must still not emit fallback at +57s while root is running');
    assert.ok(timers.some(x => !x.cleared), 'must keep rechecking while root is still running');

    // +66s: root delivers the actual analysis report and returns to idle
    nowOffsetMs += 9_000;
    postRootReply('t-' + run1.seq, '1. `demo-repo` 修复 pricing.js FIXME');
    recordAttempt(run1.seq, 'completed', 101);
    db.prepare('UPDATE inbox SET drained_at=? WHERE seq=?').run(Date.now(), run1.seq);
    db.exec("UPDATE actors SET status='idle' WHERE id='root'");

    // +72s: scheduled recheck sees the actual reply and stops cleanly without rescheduling
    nowOffsetMs += 6_000;
    const countBefore72s = timers.length;
    await fireLatestTimer();
    assert.equal(systemReminders().length, 0, 'must not emit fallback after root delivered its report');
    assert.equal(timers.length, countBefore72s, 'must stop rescheduling once root replied');

    // Case 2: root was running at +42s, then silently exits / goes idle with ZERO reply -> rescheduled recheck fires fallback
    const run2 = await startRun();
    recordAttempt(run2.seq, 'running', 102);
    db.exec("UPDATE actors SET status='running' WHERE id='root'");

    nowOffsetMs += DISCOVERY_FALLBACK_INITIAL_MS;
    await fireLatestTimer();
    assert.equal(systemReminders().length, 0, 'still running at +42s -> deferred');

    // Root exits cleanly with zero reply (silent exit)
    recordAttempt(run2.seq, 'completed', 102);
    db.prepare('UPDATE inbox SET drained_at=? WHERE seq=?').run(Date.now(), run2.seq);
    db.exec("UPDATE actors SET status='idle' WHERE id='root'");

    nowOffsetMs += DISCOVERY_FALLBACK_RECHECK_MS;
    await fireLatestTimer();
    await waitFor(() => systemReminders().length === 1);
    assert.match(JSON.parse(systemReminders()[0]!.payload).text, /^已检查 .+。暂未收到主助手的分析结果。$/);

    // Case 3: root is prematurely idle/error with unclaimed inbox and zero reply at +42s -> triggers fallback immediately
    const run3 = await startRun();
    db.exec("UPDATE actors SET status='idle' WHERE id='root'");
    nowOffsetMs += DISCOVERY_FALLBACK_INITIAL_MS;
    await fireLatestTimer();
    await waitFor(() => systemReminders().length === 2);
    assert.match(JSON.parse(systemReminders()[1]!.payload).text, /^已检查 .+。暂未收到主助手的分析结果。$/);
    db.prepare('UPDATE inbox SET drained_at=? WHERE seq=?').run(Date.now(), run3.seq);

    // Case 4: root is held/failed after claiming with zero reply -> triggers fallback
    const run4 = await startRun();
    recordAttempt(run4.seq, 'failed', 104);
    db.exec("UPDATE actors SET status='held' WHERE id='root'");
    nowOffsetMs += DISCOVERY_FALLBACK_INITIAL_MS;
    await fireLatestTimer();
    await waitFor(() => systemReminders().length === 3);
    db.prepare('UPDATE inbox SET drained_at=? WHERE seq=?').run(Date.now(), run4.seq);

    // Case 5: root genuinely hangs in running past DISCOVERY_FALLBACK_MAX_MS -> cap emits fallback so user isn't left silent forever
    const run5 = await startRun();
    recordAttempt(run5.seq, 'running', 105);
    db.exec("UPDATE actors SET status='running' WHERE id='root'");
    nowOffsetMs += DISCOVERY_FALLBACK_INITIAL_MS;
    await fireLatestTimer();
    assert.equal(systemReminders().length, 3, 'before cap, running root still defers');

    // Advance past total wait cap (240s, still inside 300s DISCOVERY_WINDOW_MS)
    nowOffsetMs += DISCOVERY_FALLBACK_MAX_MS - DISCOVERY_FALLBACK_INITIAL_MS;
    await fireLatestTimer();
    await waitFor(() => systemReminders().length === 4);
    assert.match(JSON.parse(systemReminders()[3]!.payload).text, /^已检查 .+。暂未收到主助手的分析结果。$/);

    // Clean up run5 attempt before Case 6
    recordAttempt(run5.seq, 'completed', 105);
    db.prepare('UPDATE inbox SET drained_at=? WHERE seq=?').run(Date.now(), run5.seq);
    db.exec("UPDATE actors SET status='idle' WHERE id='root'");

    // Case 6: root delegates to a direct worker (T1 completes without reply), worker finishes, root replies in T2 -> ZERO fallback
    const run6 = await startRun();
    recordAttempt(run6.seq, 'completed', 106);
    db.prepare('UPDATE inbox SET drained_at=? WHERE seq=?').run(Date.now(), run6.seq);
    db.exec(`UPDATE actors SET status='idle' WHERE id='root';
      INSERT INTO actors(id, kind, name, parent_id, status, updated_at)
      VALUES ('disc-worker','worker','disc-worker','root','running',1)`);

    nowOffsetMs += DISCOVERY_FALLBACK_INITIAL_MS;
    await fireLatestTimer();
    assert.equal(systemReminders().length, 4, 'delegated worker still running -> must defer');

    // Worker finishes and root replies in follow-up turn T2 (lease_epoch 107 >= 106)
    db.exec("UPDATE actors SET status='idle' WHERE id='disc-worker'");
    db.prepare(`INSERT INTO turn_attempts (attempt_id,actor_id,turn_id,lease_epoch,status,started_at,updated_at)
      VALUES ('a-follow', 'root', 't-follow', 107, 'completed', ?, ?)`).run(Date.now(), Date.now());
    postRootReply('t-follow', '子助手盘点完成：1. `demo-repo`');

    nowOffsetMs += DISCOVERY_FALLBACK_RECHECK_MS;
    await fireLatestTimer();
    assert.equal(systemReminders().length, 4, 'follow-up turn reply after delegation must suppress fallback');
  });

  it('rejects stale discovery plans with 400 after model/budget switches and accepts the refreshed plan', async (t) => {
    const home = makeTmpDir('leaf-disc-i5062-');
    const workspaceDir = path.join(home, 'demo-repo');
    initRepo(workspaceDir);
    const stack = await startGatewayStack({ gatewayOptions: ({ dir }) => ({
      requireAuth: false, env: { HOME: home, LEAF_DATA_DIR: dir },
      providerKeysPath: path.join(dir, 'provider-keys.json'),
      policyFilePath: path.join(dir, 'policy.json'),
    }) });
    t.after(async () => { await stack.cleanup(); fs.rmSync(home, { recursive: true, force: true }); });
    await upsertRootActor(stack.socketPath, { workDir: workspaceDir });
    const endpoint = stack.baseUrl + '/api/onboarding/discovery';

    // 1. Configure billed API model gpt-5.2 and exceed daily budget -> POST returns 409 WORKSPACE_BUDGET_EXCEEDED
    const setupApi = await postJson(stack.baseUrl + '/api/settings/provider-keys', {
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test-i5062-budget-1234',
      model: 'gpt-5.2',
      workspaceDir,
    });
    assert.equal(setupApi.status, 200, setupApi.raw);
    const setBudget = await fetchJson(stack.baseUrl + '/api/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { dailyBudgetCents: 1 } }),
    });
    assert.equal(setBudget.status, 200, setBudget.raw);
    stack.db.raw.prepare(`INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
      VALUES ('i5062-spend', 'root', 10000000, 10, 0, ?, '{"billingMode":"billed"}')`).run(Date.now());

    const stalePlan = (await fetchJson<{ receiver: string; model: string; sources: Array<{ id: string }> }>(endpoint)).body;
    assert.match(String(stalePlan.model), /gpt-5\.2/);

    const overBudget = await postJson<{ code?: string; error?: string }>(endpoint, { plan: stalePlan, selected: ['workspace'] });
    assert.equal(overBudget.status, 409, overBudget.raw);
    assert.equal(overBudget.body.code, 'WORKSPACE_BUDGET_EXCEEDED');

    // 2. Switch to subscription CLI model -> resubmitting stale gpt-5.2 plan returns 400 (plan expired)
    const setupCli = await postJson(stack.baseUrl + '/api/settings', { settings: {
      rootRuntime: 'codex-cli', 'model.root': 'gpt-5.4', onboardingCompleted: true, workspaceDir,
      'desktop.imports': { codingCliIds: ['cli-codex'] },
    } });
    assert.equal(setupCli.status, 200, setupCli.raw);
    const staleReject = await postJson<{ code?: string; error?: string }>(endpoint, { plan: stalePlan, selected: ['workspace'] });
    assert.equal(staleReject.status, 400, staleReject.raw);
    assert.equal(staleReject.body.code, 'BAD_REQUEST');
    assert.equal(staleReject.body.error, '请重新核对模型与范围');

    // 3. Refresh GET plan -> receives codex-cli/gpt-5.4 -> POST succeeds
    const refreshedPlan = (await fetchJson<{ receiver: string; model: string; sources: Array<{ id: string }> }>(endpoint)).body;
    assert.equal(refreshedPlan.receiver, 'codex-cli');
    assert.equal(refreshedPlan.model, 'gpt-5.4');
    const approved = await postJson<{ seq?: number }>(endpoint, { plan: refreshedPlan, selected: ['workspace'] });
    assert.equal(approved.status, 200, approved.raw);
    assert.ok(approved.body.seq, approved.raw);
  });

  it('keeps issue reports outside a directly configured Git workspace and allows the next worktree', async (t) => {
    const tmp = fs.realpathSync(makeTmpDir('leaf-direct-'));
    const home = path.join(tmp, 'home');
    const data = path.join(tmp, 'data');
    const env = makeEnv(home, { LEAF_DATA_DIR: data });
    const repo = path.join(home, 'my project');
    const git = initRepo(repo);
    git('commit', '-qam', 'clean baseline');
    const stack = await startGatewayStack({ dir: data, gatewayOptions: {
      providerKeysPath: path.join(data, 'provider-keys.json'), policyFilePath: path.join(data, 'policy.json'), env,
    } });
    const { dbPath, socketPath, tracesDir } = stack;
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
    t.after(async () => {
      store.close();
      await stack.cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    });
    const initial = path.join(home, 'LeafAgent');
    fs.mkdirSync(initial);
    await upsertRootActor(socketPath, { workDir: initial });
    const setup = await postJson(stack.baseUrl + '/api/settings', { settings: { rootRuntime: 'codex-cli', onboardingCompleted: true, workspaceDir: repo } });
    assert.equal(setup.status, 200, setup.raw);
    const root = store.actors.get('root')!;
    assert.equal(root.workDir, repo);
    const prompt = buildSystemPrompt({ actor: root, store, env, model: 'delegate:codex', runtimeMode: 'delegate' });
    stack.db.raw.prepare(`INSERT INTO actors(id, kind, name, parent_id, status, issue_id, updated_at)
      VALUES ('child','worker','child','root','idle','I4822',?)`).run(Date.now());
    const worker = store.actors.get('child')!;
    const issueDir = resolveActorIssueDeliverablesDir({ actor: worker, store, env })!;
    assert.ok(issueDir && !issueDir.startsWith(repo + path.sep), issueDir);
    assert.ok(prompt.includes('Deliverables dir: ' + path.dirname(issueDir)));
    assert.equal(resolveHostDeliverablesDir(store.db, worker.id, env)?.hostDir, issueDir);
    const reportWorkspace = path.dirname(path.dirname(issueDir));
    assert.equal(fs.existsSync(reportWorkspace), false);
    const readOnly = createActorToolExecutor({
      dbPath, socketPath, tracesDir, actorId: root.id, actorKind: root.kind, actorWorkDir: repo,
      sandboxMode: 'read_only', mode: 'local', env,
    });
    assert.equal(readOnly.runtime?.env?.LEAF_DELIVERABLES_DIR, undefined);
    await readOnly.close?.();
    assert.equal(fs.existsSync(reportWorkspace), false);
    assert.equal(provisionActorIssueDeliverablesDir({ actor: worker, store, env }), issueDir);
    const childTools = createActorToolExecutor({
      dbPath, socketPath, tracesDir, actorId: worker.id, actorKind: worker.kind, actorWorkDir: repo,
      sandboxMode: 'workspace_write', mode: 'local', env, deliverablesDir: issueDir,
    });
    t.after(() => childTools.close?.());
    const childWrite = (file: string) => childTools.executeCall(createToolBatch('assistant'), {
      callId: 'child', tool: 'write', args: { path: file, content: 'child' },
    });
    assert.equal((await childWrite('deliverables/I4822/child.md')).record.isError, false);
    assert.equal(fs.readFileSync(path.join(issueDir, 'child.md'), 'utf8'), 'child');
    assert.equal((await childWrite(path.resolve(issueDir, '../I2/other.md'))).record.isError, true);
    const tools = createActorToolExecutor({
      dbPath, socketPath, tracesDir, actorId: root.id, actorKind: root.kind, actorWorkDir: repo,
      sandboxMode: 'workspace_write', mode: 'local', env,
    });
    t.after(() => tools.close?.());
    tools.setExecutionLease?.({ turnId: 'direct' });
    for (const file of ['deliverables/I4822/report.html', path.join(issueDir, 'notes.md')]) {
      const result = await tools.executeCall(createToolBatch('assistant'), {
        callId: file, tool: 'write', args: { path: file, content: 'direct report' },
      });
      assert.equal(result.record.isError, false, JSON.stringify(result.record));
      assert.equal(fs.readFileSync(path.join(issueDir, path.basename(file)), 'utf8'), 'direct report');
      assert.equal((await fetch(stack.baseUrl + '/api/deliverables/' + encodeURIComponent(file) + '/1')).status, 200);
    }
    assert.equal(git('status', '--porcelain').toString(), '');
    assert.equal(fs.existsSync(path.join(repo, 'deliverables')), false);
    assert.ok(collectDeliverableWorkspaceRoots(store.db, { env }).includes(reportWorkspace));
    const backup = await (await fetch(stack.baseUrl + '/api/workspace/export?attachments=true')).json();
    assert.equal(backup.reportFiles.length, 3);
    await withProvisionedWorktree('parallel', repo, parseCliArgs(['--worktree', '--worktree-dir', path.join(tmp, 'trees')]), {
      stateDbPath: dbPath, tracesDir, socketPath, actorId: 'root', cwd: repo, rawEnv: env,
    }, async (wt, meta) => {
      assert.ok(meta);
      assert.equal(fs.existsSync(path.join(wt, 'deliverables')), false);
      const nested = path.join(wt, 'src');
      fs.mkdirSync(nested);
      const changed = await fetch(stack.baseUrl + '/api/settings', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspaceDir: nested }),
      });
      assert.equal(changed.status, 200, await changed.text());
      assert.equal(store.actors.get('root')!.workDir, nested);
      assert.equal(resolveActorIssueDeliverablesDir({ actor: worker, store, env }), issueDir);
    });
    const reports = path.dirname(issueDir);
    fs.renameSync(reports, reports + '-saved');
    fs.symlinkSync(repo, reports, 'junction');
    assert.equal(provisionActorIssueDeliverablesDir({ actor: worker, store, env }), null);
    assert.equal(resolveHostDeliverablesDir(store.db, worker.id, env), null);
    assert.equal(fs.existsSync(path.join(repo, worker.issueId!)), false);
  });

  it('edits the original issue repo after restart and a fresh inventory of the same scope', async (t) => {
    const tmp = fs.realpathSync(makeTmpDir('leaf-rescan-'));
    const dir = path.join(tmp, 'data');
    const home = path.join(tmp, 'home');
    const env = { HOME: home, LEAF_DATA_DIR: dir };
    const workspaceDir = path.join(home, 'LeafAgent');
    const repo = path.join(home, 'code', 'olive');
    initRepo(repo);
    fs.mkdirSync(workspaceDir);
    const fallback = path.join(workspaceDir, 'export.ts');
    fs.writeFileSync(fallback, 'unfinished');
    const start = () => startGatewayStack({ dir, gatewayOptions: {
      providerKeysPath: path.join(dir, 'provider-keys.json'), policyFilePath: path.join(dir, 'policy.json'), env,
    } });
    let stack = await start();
    t.after(async () => {
      await stack.cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    });
    await upsertRootActor(stack.socketPath, { workDir: workspaceDir });
    const setup = await postJson(stack.baseUrl + '/api/settings', { settings: { rootRuntime: 'codex-cli', onboardingCompleted: true, workspaceDir } });
    assert.equal(setup.status, 200, setup.raw);
    await upsertRootActor(stack.socketPath, { workDir: workspaceDir, model: 'openai/gpt-5.4', budgetCents: 500 });

    const turn = async (edit = false) => {
      const { dbPath, socketPath, tracesDir } = stack;
      const toolExecutor = createActorToolExecutor({
        dbPath, socketPath, tracesDir, actorId: 'root', actorKind: 'root', actorWorkDir: workspaceDir,
        sandboxMode: 'workspace_write', mode: 'local', env,
      });
      const prompts: string[] = [];
      try {
        const result = await runTurnLoop({
          dbPath, socketPath, tracesDir, actorId: 'root', sessionId: crypto.randomUUID(), runtimeMode: 'api', env, toolExecutor,
          provider: { kind: 'mock', async generate(req) {
            prompts.push(req.system);
            const usage = { inputTokens: 30, outputTokens: 2, costCents: 1 };
            if (edit && prompts.length === 1) return { text: '', usage, stopReason: 'tool_calls', toolCalls: [
              { callId: 'resume', tool: 'edit', args: { path: 'export.ts', oldText: 'unfinished', newText: 'ready' } },
            ] };
            return { text: 'ok', usage, stopReason: 'stop', toolCalls: [] };
          } },
        });
        assert.equal(result.status, 'completed', result.reason);
        return prompts[0]!;
      } finally {
        await toolExecutor.close?.();
      }
    };
    const scan = async () => {
      const url = stack.baseUrl + '/api/onboarding/discovery';
      const plan = await (await fetch(url)).json();
      const run = await postJson<{ seq: number }>(url, { plan, selected: ['repo:code'] });
      assert.equal(run.status, 200, run.raw);
      assert.ok((await turn()).includes('Working directory: ' + workspaceDir));
      return run.body.seq;
    };
    const first = await scan();
    assert.equal((await postJson(stack.baseUrl + '/api/say', { text: '继续推进 olive，建单写项目报告' })).status, 200);
    assert.ok((await turn()).includes('Working directory: ' + repo));
    const client = new BoundaryClient(stack.socketPath);
    await client.connect();
    try {
      await client.createIssue({ id: 'I1', num: 1, title: 'olive 项目报告', status: 'doing', createdBy: 'root' });
    } finally {
      await client.close();
    }
    // Reopen the same database with a new gateway so its five-minute cache cannot reuse the first scan.
    await stack.cleanup();
    stack = await start();
    assert.ok(await scan() > first);
    const reply = await postJson(stack.baseUrl + '/api/issues/I1/say', { text: '把 export.ts 里的 unfinished 改成 ready' });
    assert.equal(reply.status, 200, reply.raw);
    const prompt = await turn(true);
    assert.equal(fs.readFileSync(fallback, 'utf8'), 'unfinished');
    assert.equal(fs.readFileSync(path.join(repo, 'export.ts'), 'utf8'), 'ready');
    assert.ok(prompt.includes('Working directory: ' + repo));
  });

  for (const selectProject of [true, false]) it(selectProject
    ? 'keeps inventory read-only, then binds the numbered project for edits and autopilot across API turns'
    : 'targets inventory read-only for unselected autopilot and revokes access on stop', async (t) => {
    const tmp = fs.realpathSync(makeTmpDir('leaf-disc-api-'));
    const home = path.join(tmp, 'home');
    const data = path.join(tmp, 'data');
    const env = { HOME: home, LEAF_DATA_DIR: data };
    const workspaceDir = path.join(home, 'LeafAgent');
    const repo = path.join(home, 'code', 'export app');
    const other = path.join(home, 'work', 'other');
    const git = initRepo(repo);
    const sibling = path.join(home, 'code', 'alpha');
    initRepo(sibling);
    initRepo(other);
    fs.mkdirSync(data);
    fs.mkdirSync(workspaceDir);
    fs.symlinkSync(other, path.join(home, 'code', 'linked'), 'junction');
    const stack = await startGatewayStack({ dir: data, gatewayOptions: {
      providerKeysPath: path.join(data, 'provider-keys.json'), policyFilePath: path.join(data, 'policy.json'), env,
    } });
    const { dbPath, socketPath, tracesDir } = stack;
    const toolExecutor = createActorToolExecutor({
      dbPath, socketPath, tracesDir, actorId: 'root', actorKind: 'root', actorWorkDir: workspaceDir,
      sandboxMode: 'workspace_write', mode: 'local', env,
    });
    t.after(async () => {
      await toolExecutor.close?.();
      await stack.cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    });
    await upsertRootActor(socketPath, { workDir: workspaceDir });
    const url = stack.baseUrl + '/api/onboarding';
    const setup = await postJson(stack.baseUrl + '/api/settings', { settings: { rootRuntime: 'codex-cli', onboardingCompleted: true, workspaceDir } });
    assert.equal(setup.status, 200, setup.raw);
    const plan = await (await fetch(url + '/discovery')).json();
    const run = await postJson(url + '/discovery', { plan, selected: ['repo:code'] });
    assert.equal(run.status, 200, run.raw);
    await upsertRootActor(socketPath, { workDir: workspaceDir, model: 'openai/gpt-5.4', budgetCents: 500 });
    const requests: string[] = [];
    const file = path.join(repo, 'export.ts');
    const summary = await runTurnLoop({
      dbPath, socketPath, tracesDir, actorId: 'root', sessionId: crypto.randomUUID(), runtimeMode: 'api', env, toolExecutor,
      provider: { kind: 'mock', async generate(req) {
        requests.push(JSON.stringify(req.messages));
        const usage = { inputTokens: 30, outputTokens: 2, costCents: 1 };
        if (requests.length === 1) return { text: '', usage, stopReason: 'tool_calls', toolCalls: [
          { callId: 'read-selected', tool: 'read', args: { path: file } },
          { callId: 'status', tool: 'bash', args: { cwd: repo, command: 'git status --short' } },
        ] };
        if (requests.length === 2) return { text: '', usage, stopReason: 'tool_calls', toolCalls: [
          { callId: 'report', tool: 'post', args: { to: 'user', body: '盘点结果\n1. `export app` 继续导出\n2. `alpha` 核对改动' } },
        ] };
        return { text: 'ok', usage, stopReason: 'stop', toolCalls: [] };
      } },
    });
    assert.equal(summary.status, 'completed', summary.reason);
    assert.ok(requests[0]!.includes('export app') && !requests[0]!.includes(other));
    assert.match(requests[0]!, /<discovery_projects .*export app.*<\/discovery_projects>/);
    assert.match(requests[0]!, /one-shot proactive round[\s\S]*discovery skill/);
    assert.doesNotMatch(requests[0]!, /首轮不建单|找待办|1–3 个/);
    assert.match(requests[1]!, /unfinished/);
    assert.match(requests[1]!, /M export.ts/);
    assert.doesNotMatch(requests[1]!, /Write scope violation/);
    const after = await toolExecutor.executeCall(createToolBatch('assistant'), {
      callId: 'after', tool: 'read', args: { path: file },
    });
    assert.equal(after.record.isError, true);
    const effectiveWorld = (messages: readonly { content?: unknown; apiWorld?: unknown }[]): string => {
      const sections = new Map<string, string>();
      for (const msg of messages) {
        if (!msg.apiWorld || typeof msg.content !== 'string') continue;
        const text = msg.content;
        if (text === '<world />') {
          sections.clear();
          continue;
        }
        const isBaseline = text.startsWith('<world>\n');
        const isDelta = text.startsWith('<world-delta ');
        if (!isBaseline && !isDelta) continue;
        if (isBaseline) sections.clear();
        const body = text.split('\n').slice(1, -1).join('\n');
        if (!body) continue;
        for (const section of body.split(/\n(?=  <[a-z])/)) {
          const removed = /^  <remove section="([a-z_]+)" \/>$/.exec(section)?.[1];
          if (removed) {
            sections.delete(removed);
            continue;
          }
          const name = /^  <([a-z_]+)/.exec(section)?.[1];
          if (name) sections.set(name, section);
        }
      }
      return [...sections.values()].join('\n');
    };
    let lastWorldFrame = '';
    const turn = async (calls: { callId: string; tool: string; args: Record<string, unknown> }[]) => {
      const prompts: string[] = [];
      const result = await runTurnLoop({
        dbPath, socketPath, tracesDir, actorId: 'root', sessionId: crypto.randomUUID(), runtimeMode: 'api', env, toolExecutor,
        provider: { kind: 'mock', async generate(req) {
          if (prompts.length === 0) {
            const latest = req.messages.findLast((m) => m.apiWorld && typeof m.content === 'string');
            lastWorldFrame = typeof latest?.content === 'string' ? latest.content : '';
          }
          const nonWorld = req.messages.filter((m) => !m.apiWorld);
          prompts.push(req.system + '\n' + effectiveWorld(req.messages) + '\n' + JSON.stringify(nonWorld));
          const usage = { inputTokens: 30, outputTokens: 2, costCents: 1 };
          return prompts.length === 1 ? { text: '', usage, stopReason: 'tool_calls', toolCalls: calls }
            : { text: 'ok', usage, stopReason: 'stop', toolCalls: [] };
        } },
      });
      assert.equal(result.status, 'completed', result.reason);
      return prompts;
    };
    const say = async (text: string) => assert.equal((await postJson(stack.baseUrl + '/api/say', { text })).status, 200);
    const once = async () => assert.equal((await postJson(stack.baseUrl + '/api/autopilot', { action: 'once' })).status, 200);
    if (!selectProject) {
      await say('今天有两件事需要同时推进：1. 帮我把 export app 的接口文档补齐 2. 调研一下 alpha 的消息通知方案');
      const parallel = await turn([
        { callId: 'first', tool: 'read', args: { path: file } },
        { callId: 'second', tool: 'read', args: { path: path.join(sibling, 'export.ts') } },
        { callId: 'unsafe', tool: 'edit', args: { path: file, oldText: 'unfinished', newText: 'oops' } },
      ]);
      assert.ok(parallel[0]!.includes(repo) && parallel[0]!.includes(sibling));
      assert.match(parallel[1]!, /"content":"unfinished","toolCallId":"first"/);
      assert.match(parallel[1]!, /"content":"unfinished","toolCallId":"second"/);
      assert.equal(fs.readFileSync(file, 'utf8'), 'unfinished');
      const client = new KernelClient(socketPath);
      await client.connect();
      t.after(() => client.close());
      for (const [num, title] of [[1, 'export app 接口文档'], [2, 'alpha 消息通知']] as const) {
        await client.request({ op: 'issue.create', issue: {
          id: 'I' + num, num, title, status: 'doing', createdBy: 'root',
        } });
      }
      await say('谢谢');
      const expired = await turn([{ callId: 'expired', tool: 'read', args: { path: file } }]);
      assert.match(lastWorldFrame, /<remove section="discovery_projects" \/>|<world \/>/);
      assert.doesNotMatch(expired[0]!, /<discovery_projects/);
      assert.match(expired[1]!, /Write scope violation/);
      for (const [id, dir] of [['I1', repo], ['I2', sibling]] as const) {
        const res = await postJson(stack.baseUrl + '/api/issues/' + id + '/say', { text: '按方案继续' });
        assert.equal(res.status, 200, res.raw);
        const resumed = await turn([{ callId: 'resume', tool: 'read', args: { path: 'export.ts' } }]);
        assert.ok(resumed[0]!.includes('<selected_project>' + dir + '</selected_project>'));
        assert.match(resumed[1]!, /"content":"unfinished","toolCallId":"resume"/);
      }
      await once();
      const auto = await turn([
        { callId: 'inspect', tool: 'read', args: { path: file } },
        { callId: 'forbidden', tool: 'edit', args: { path: file, oldText: 'unfinished', newText: 'oops' } },
      ]);
      assert.match(auto[0]!, /<discovery_projects .*export app.*<\/discovery_projects>/);
      assert.match(auto[0]!, /read-only discovery workers with explicit --work-dir/);
      assert.match(auto[0]!, /keep most candidate issues in todo/);
      assert.doesNotMatch(auto[0]!, /before editing or delegating/);
      assert.ok(auto[0]!.includes(sibling) && !auto[0]!.includes(other));
      assert.match(auto[1]!, /"content":"unfinished","toolCallId":"inspect"/);
      assert.match(auto[1]!, /denyWrite policy/);
      assert.equal(fs.readFileSync(file, 'utf8'), 'unfinished');
      const autopilot = stack.baseUrl + '/api/autopilot';
      assert.equal((await postJson(autopilot, { action: 'continuous', allowDiscovery: true })).status, 200);
      await waitFor(() => stack.db.raw.prepare("SELECT 1 FROM inbox WHERE kind='discovery_hint' AND drained_at IS NULL").get());
      const continuous = await turn([{ callId: 'check', tool: 'bash', args: { cwd: repo, command: 'git status --short' } }]);
      assert.match(continuous[0]!, /Owner enabled continuous autopilot/);
      assert.match(continuous[0]!, /<discovery_projects .*alpha.*<\/discovery_projects>/);
      assert.match(continuous[1]!, /"content":"[^"]*M export.ts[^"]*","toolCallId":"check"/);
      assert.equal((await postJson(autopilot, { action: 'stop' })).status, 200);
      const retiredDelete = await fetch(url + '/discovery', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: run.body.id }),
      });
      assert.equal(retiredDelete.status, 405);
      return;
    }
    const api = stack.baseUrl + '/api';
    const preview = (file: string) => fetch(api + '/work-file?path=' + encodeURIComponent(file));
    assert.equal((await preview(file)).status, 403);
    const reports = path.join(workspaceDir, 'deliverables');
    const report = path.join(reports, 'I4754', 'report.html');
    await say('1');
    const selected = await turn([
      { callId: 'absolute', tool: 'write', args: { path: report, content: '<p>report</p>' } },
      { callId: 'relative-report', tool: 'write', args: { path: 'deliverables/I4754/notes.md', content: 'notes' } },
      { callId: 'resume', tool: 'read', args: { path: file } },
      { callId: 'continue', tool: 'edit', args: { path: file, oldText: 'unfinished', newText: 'unfinished + next' } },
    ]);
    assert.match(selected[0]!, /<selected_project>.*export app<\/selected_project>/);
    assert.doesNotMatch(selected[1]!, /Write scope violation/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'unfinished + next');
    assert.ok(selected[0]!.includes('Deliverables dir: ' + reports));
    assert.equal(fs.readFileSync(report, 'utf8'), '<p>report</p>');
    assert.equal(fs.readFileSync(path.join(reports, 'I4754', 'notes.md'), 'utf8'), 'notes');
    assert.equal((await fetch(api + '/deliverables/deliverables%2FI4754%2Freport.html/1')).status, 200);
    assert.equal((await preview(file)).status, 200);
    assert.equal((await preview(path.join(sibling, 'export.ts'))).status, 403);
    assert.equal((await (await fetch(api + '/settings')).json()).settings.workspaceDir, repo);
    assert.match(await (await fetch(api + '/search?q=unfinished&scope=files')).text(), /export.ts/);
    git('commit', '-qam', 'finish edit');
    assert.equal(git('status', '--porcelain').toString(), '');
    const client = new KernelClient(socketPath);
    await client.connect();
    t.after(() => client.close());
    await client.request({ op: 'issue.create', issue: {
      id: 'I4754', num: 4754, title: 'Discovery diff', status: 'doing', createdBy: 'user',
    } });
    const diff = async () => (await (await fetch(api + '/issues/I4754/diff')).json()).reviews;
    await withProvisionedWorktree('exporter', repo, parseCliArgs(['--worktree', '--worktree-dir', path.join(repo, '.worktrees')]), {
      stateDbPath: dbPath, tracesDir, socketPath, actorId: 'root', cwd: repo, rawEnv: env,
    }, async (wt, meta) => {
      assert.ok(meta);
      fs.writeFileSync(path.join(wt, 'feature.ts'), 'export const feature = true;');
      git('-C', wt, 'add', 'feature.ts');
      git('-C', wt, 'commit', '-qm', 'feature');
      stack.db.raw.prepare(`INSERT INTO actors(id, kind, name, parent_id, status, issue_id, workspace_json, updated_at)
        VALUES ('exporter','worker','exporter','root','idle','I4754',?,?)`).run(JSON.stringify({
          kind: 'worktree', id: 'exporter', root: wt, repo, branch: meta.branch, writeScope: ['.'],
        }), Date.now());
      assert.equal((await diff()).length, 1);
      git('merge', '--no-ff', meta.branch, '-m', 'Merge feature', '-m', 'Issue: I4754');
      stack.db.raw.prepare("UPDATE actors SET workspace_json = NULL WHERE id = 'exporter'").run();
      assert.equal((await diff()).length, 1);
    });
    await once();
    const proactive = await turn([
      { callId: 'relative', tool: 'read', args: { path: 'export.ts' } },
      { callId: 'unselected', tool: 'edit', args: { path: path.join(sibling, 'export.ts'), oldText: 'unfinished', newText: 'oops' } },
    ]);
    assert.match(proactive[0]!, /Owner enabled once autopilot/);
    assert.match(proactive[0]!, /<selected_project>.*export app<\/selected_project>/);
    assert.match(proactive[1]!, /unfinished \+ next/);
    assert.match(proactive[1]!, /Write scope violation/);
    assert.equal(fs.readFileSync(path.join(sibling, 'export.ts'), 'utf8'), 'unfinished');
    for (const message of ['不要切到 alpha，继续当前项目', '这次发的是 alpha 版吗？']) {
      await say(message);
      const kept = await turn([{ callId: 'inspect', tool: 'read', args: { path: 'export.ts' } }]);
      assert.match(kept[0]!, /<selected_project>.*export app<\/selected_project>/, message);
      assert.match(kept[1]!, /unfinished \+ next/);
    }
    await say('把当前项目里的 unfinished 改成 ready');
    await turn([{ callId: 'update', tool: 'edit', args: { path: 'export.ts', oldText: 'unfinished', newText: 'ready' } }]);
    assert.equal(fs.readFileSync(file, 'utf8'), 'ready + next');
    assert.equal(fs.readFileSync(path.join(sibling, 'export.ts'), 'utf8'), 'unfinished');
    await say('继续推进 alpha');
    const switched = await turn([{ callId: 'switched', tool: 'read', args: { path: 'export.ts' } }]);
    assert.match(switched[0]!, /<selected_project>.*alpha<\/selected_project>/);
    assert.equal(toolExecutor.runtime?.worktreeRoot, workspaceDir);
    fs.writeFileSync(path.join(sibling, 'export.ts'), 'ready');
    const reply = async (text: string) => {
      const res = await postJson(api + '/issues/I4754/say', { text });
      assert.equal(res.status, 200, res.raw);
      if (text.startsWith('切换到')) return turn([{ callId: 'check', tool: 'read', args: { path: 'export.ts' } }]);
      return turn([{ callId: 'issue-edit', tool: 'edit', args: {
        path: 'export.ts', oldText: 'ready', newText: 'approved',
      } }]);
    };
    const approved = await reply('可以，按方案改');
    assert.match(approved[0]!, /<selected_project>.*export app<\/selected_project>/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'approved + next');
    assert.equal(fs.readFileSync(path.join(sibling, 'export.ts'), 'utf8'), 'ready');
    assert.match((await reply('切换到 alpha，检查进度'))[0]!, /<selected_project>.*alpha<\/selected_project>/);
    assert.match((await reply('切换到 export app，检查进度'))[0]!, /<selected_project>.*export app<\/selected_project>/);
    await say('接着做');
    const dispatched: DelegateExecutionRequest[] = [];
    const cli = await runTurnLoop({
      dbPath, socketPath, tracesDir, actorId: 'root', sessionId: crypto.randomUUID(), model: 'delegate:codex', env,
      delegateExecutor: { async runDelegate(req: DelegateExecutionRequest) {
        dispatched.push(req);
        return { exitCode: 0, durationMs: 1, text: 'done' };
      } },
    });
    assert.equal(cli.status, 'completed', cli.reason);
    assert.equal(dispatched[0]?.worktreeRoot, sibling);
    assert.equal(dispatched[0]?.cwd, sibling);
    assert.match(dispatched[0]!.prompt, /<selected_project>.*alpha<\/selected_project>/);
    assert.deepEqual(dispatched[0]?.sandboxPolicy?.rwBinds, [reports]);
    assert.equal((await preview(file)).status, 403);
    assert.equal((await fetch(api + '/search?q=feature&scope=files&path=' + encodeURIComponent(repo))).status, 403);
    assert.equal((await (await fetch(api + '/settings')).json()).settings.workspaceDir, sibling);
    fs.renameSync(sibling, sibling + '-original');
    fs.symlinkSync(other, sibling, 'junction');
    await say('继续');
    const redirected = await turn([{ callId: 'redirected', tool: 'edit', args: {
      path: path.join(sibling, 'export.ts'), oldText: 'unfinished', newText: 'oops',
    } }]);
    assert.match(lastWorldFrame, /<remove section="selected_project" \/>|<world \/>/);
    assert.doesNotMatch(redirected[0]!, /<selected_project>/);
    assert.equal(fs.readFileSync(path.join(other, 'export.ts'), 'utf8'), 'unfinished');
    assert.equal((await preview(path.join(sibling, 'export.ts'))).status, 403);
    assert.deepEqual(fs.readdirSync(workspaceDir), ['deliverables']);
  });

  it('delivers only approved history and Git evidence via actual gateway and kernel inbox once', async (t) => {
    const dataDir = makeTmpDir('leaf-disc-');
    const fakeHome = makeTmpDir('leaf-disc-home-');
    const policyPath = path.join(dataDir, 'policy.json');
    const policyStore = new PolicyStore({ policyFilePath: policyPath, warnStream: { write: () => true } });
    let probes = 0;
    const stack = await startGatewayStack({
      dir: dataDir,
      gatewayOptions: {
        providerKeysPath: path.join(dataDir, 'provider-keys.json'),
        policyFilePath: policyPath,
        policyStore,
        probeCliModels: async req => {
          probes++;
          return {
            cliId: req.cliId, authState: 'authenticated', source: 'live',
            models: [{ id: 'demo-live-model', source: 'live' }, { id: 'disabled', source: 'live', disabledReason: 'no access' }],
            subscriptionType: 'pro', subscriptionExpiresAt: '2027-01-01T00:00:00.000Z',
            accountUsage: { rateLimited: false, windows: [{ label: 'Current session', usedRatio: 0.15 }], email: 'private@example.test' },
            note: 'account name must not leak',
          };
        },
        env: { HOME: fakeHome, LEAF_DATA_DIR: dataDir, OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '', GEMINI_API_KEY: '' },
      },
    });
    t.after(async () => {
      await stack.cleanup();
      fs.rmSync(fakeHome, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    await upsertRootActor(stack.socketPath, { name: 'Leaf', workDir: fakeHome });

    const url = `${stack.baseUrl}/api/onboarding`;
    const endpoint = `${url}/discovery`;
    const send = (body: unknown, method = 'POST') =>
      fetch(endpoint, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    const workspaceDir = path.join(fakeHome, 'Desktop');
    initRepo(workspaceDir);
    const logs = path.join(fakeHome, '.pi/agent/sessions');
    fs.mkdirSync(logs, {recursive:true});
    fs.writeFileSync(path.join(logs, 'pi.jsonl'), [
      { type: 'session', cwd: workspaceDir },
      { type: 'message', message: { role: 'user', content: '请修复报表导出失败' } },
      { type: 'message', message: { role: 'assistant', content: 'sensitive' } },
    ].map(x => JSON.stringify(x)).join('\n'));

    const setup = await postJson(stack.baseUrl + '/api/settings', { settings: { rootRuntime: 'codex-cli', onboardingCompleted: true, workspaceDir } });
    assert.equal(setup.status, 200, setup.raw);

    assert.equal((await postJson(url + '/cli-models', {cliId:'cli-claude-code', workspaceDir})).status, 200);
    const touched: string[] = [];
    const original = fs.lstatSync;
    const spy = t.mock.method(fs, 'lstatSync', (file, ...args) => {
      if (String(file).startsWith(workspaceDir)) touched.push(String(file));
      return original(file, ...args);
    });
    const plan = await (await fetch(endpoint)).json();
    assert.deepEqual(plan.sources.map((s: { id: string }) => s.id), ['workspace', 'pi']);
    assert.deepEqual(await (await send({ plan, selected: [] })).json(), { empty: true });
    assert.equal((await send({ plan, selected: ['pi', 'pi'] })).status, 400);
    assert.equal((await send({ plan: { ...plan, receiver: 'other' }, selected: ['pi'] })).status, 400);
    assert.equal((await send({ plan, selected: ['../'] })).status, 400);

    spy.mock.restore();
    assert.deepEqual(touched, []);
    const input = { plan, selected: ['workspace', 'pi'] };
    const responses = await Promise.all([send(input), send(input)]);
    const run = await responses.find((r) => r.ok)!.json();
    for (const response of responses) {
      if (response.bodyUsed) continue;
      if (response.ok) assert.equal((await response.json()).seq, run.seq);
      else assert.equal(response.status, 409);
    }
    assert.ok(run.seq, JSON.stringify(run));
    assert.equal((await (await send(input)).json()).seq, run.seq);

    const row = stack.db.raw.prepare('SELECT payload FROM inbox WHERE seq = ?').get(run.seq)!;
    const payload = JSON.parse(String(row.payload));
    assert.equal(probes, 1);
    assert.deepEqual(payload.discovery.tools, [{
      accountUsage: { rateLimited: false, windows: [{ label: 'Current session', usedRatio: 0.15 }] },
      cliId:'cli-claude-code', models:['demo-live-model'], plan:'pro', subscriptionExpiresAt:'2027-01-01T00:00:00.000Z',
    }]);
    assert.doesNotMatch(row.payload as string, /account name|disabled/);
    assert.equal(payload.discovery.results.length, 2);
    const project = payload.discovery.takeover.projects[0];
    assert.equal(project.git.branch, 'main');
    assert.deepEqual(project.git.changedFiles, ['export.ts']);
    assert.equal(project.recentUserMessages[0].text, '请修复报表导出失败');
    const realWorkspaceDir = fs.realpathSync(workspaceDir);
    assert.equal(payload.discovery.results[0].dir, realWorkspaceDir);
    assert.doesNotMatch(row.payload as string, /sensitive/);

    const kc = new BoundaryClient(stack.socketPath);
    await kc.connect();
    try {
      await kc.upsertActor({ id: 'root', kind: 'root', name: 'Leaf', model: 'openai/gpt-5.4', budgetCents: 500, workDir: workspaceDir });
    } finally {
      await kc.close();
    }

    let prompt = '';
    const turn = () =>
      runTurnLoop({
        dbPath: stack.dbPath,
        socketPath: stack.socketPath,
        tracesDir: stack.tracesDir,
        actorId: 'root',
        sessionId: crypto.randomUUID(),
        runtimeMode: 'api',
        runtime: { env: { HOME: fakeHome, LEAF_DATA_DIR: dataDir } },
        provider: {
          kind: 'mock',
          async generate(req) {
            prompt = JSON.stringify(req.messages);
            return { text: 'ok', stopReason: 'stop', toolCalls: [], usage: { inputTokens: 30, outputTokens: 2, costCents: 1 } };
          },
        },
      });

    const summary = await turn();
    assert.equal(summary.status, 'completed', summary.reason);
    assert.match(prompt, /prepare exports/);
    assert.match(prompt, /one-shot proactive round[\s\S]*discovery skill/);
    assert.match(prompt, /请修复报表导出失败/);
    assert.doesNotMatch(prompt, /首轮不建单|找待办|2–4|1–3 个/);
    assert.doesNotMatch(prompt, /实时建出首批工单/);
    assert.doesNotMatch(prompt, /你最近最想推进什么/);

    const store = new ReadOnlyLocalStore({ dbPath: stack.dbPath, tracesDir: stack.tracesDir });
    try {
      const history = buildAgyContinuityHistory(store, 'root')!;
      assert.ok(history.includes(realWorkspaceDir), history);
      assert.match(history, /prepare exports/);
      assert.doesNotMatch(history, /one-shot proactive round|discovery skill|stop after this round/);
      const original = store.inbox.sentSince('user', run.started).find((item) => item.seq === run.seq)!;
      const replay = hydrateTurnContext({ store, actorId: 'root', peekedInbox: [original], readTraceBodies: {} });
      const messages = JSON.stringify(replay.modelMessages);
      assert.equal(messages.match(/prepare exports/g)?.length, 1);
      assert.match(messages, /one-shot proactive round[\s\S]*discovery skill/);
      assert.equal(replay.pendingInboxPersist.length, 0);
    } finally {
      store.close();
    }

    assert.equal((await send({ id: run.id }, 'DELETE')).status, 405);
    fs.unlinkSync(path.join(logs, 'pi.jsonl'));
    const emptyDirPlan = await (await fetch(endpoint)).json();
    assert.deepEqual(emptyDirPlan.sources.map((s: { id: string }) => s.id), ['workspace']);
    fs.writeFileSync(path.join(logs, 'pi.jsonl'), JSON.stringify({ type: 'message', message: { role: 'assistant', content: 'only-assistant' } }));
    const refreshed = await (await fetch(endpoint)).json();
    assert.equal((await (await send({ plan: refreshed, selected: ['pi'] })).json()).empty, true);
  });

  it('never follows history links or copies session names or bodies', async (t) => {
    const home = makeTmpDir('leaf-disc-link-');
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const source = discoverySources(home, home).find((s) => s.id === 'codex')!;
    fs.mkdirSync(source.dir, { recursive: true });
    fs.writeFileSync(path.join(source.dir, 'sensitive.jsonl'), 'private');
    fs.writeFileSync(path.join(home, 'hidden.jsonl'), 'private');
    fs.symlinkSync(home, path.join(source.dir, 'nested'), 'junction');
    const result = await snapshot(home, [source], Date.now(), new AbortController().signal, {});
    assert.equal(result.takeover.meta.sources[0].scannedFiles, 1);
    assert.match(JSON.stringify(result), /symlink/);
    assert.doesNotMatch(JSON.stringify(result), /sensitive|private|hidden/);
  });

  it('limits the plan to tool metadata and safe project workspaces while excluding LeafAgent default dir and personal media dirs', () => {
    const home = path.resolve('mock-home');
    for (const dir of ['', '..', 'LeafAgent', 'Pictures', 'Movies', 'Music', 'Library/Photos', 'private-notes']) {
      const sources = discoverySources(home, path.join(home, dir));
      assert.ok(
        sources.every(
          (s) =>
            s.dir.startsWith(path.join(home, '.')) ||
            s.dir === path.join(home, 'Library/Application Support/Cursor/User/workspaceStorage'),
        ),
        dir,
      );
      assert.ok(!sources.some((s) => s.id === 'workspace'), dir);
    }
    for (const dir of ['Documents/repo', 'Desktop/repo', 'Downloads/repo', 'Projects/app']) {
      const sources = discoverySources(home, path.join(home, dir));
      const ws = sources.find((s) => s.id === 'workspace');
      assert.ok(ws, dir);
      assert.equal(ws.dir, path.join(home, dir));
      assert.equal(ws.kind, 'repo');
    }
  });

  it('defers all protected paths until selected, including workspace, then inspects worktrees and nested repos', async t => {
    const home = fs.realpathSync(makeTmpDir('leaf-disc-tcc-'));
    t.after(() => fs.rmSync(home, {recursive:true, force:true}));
    const repo = path.join(home, 'Documents/GitHub/app');
    const git = initRepo(repo);
    const tree = path.join(home, 'Desktop/topic');
    git('worktree', 'add', '-qb', 'topic', tree);
    const download = path.join(home, 'Downloads/tool');
    initRepo(download);
    fs.mkdirSync(path.join(home, 'Pictures/hidden/.git'), {recursive:true});
    fs.mkdirSync(path.join(home, 'private-wallet/.git'), {recursive:true});
    fs.symlinkSync(repo, path.join(home, 'link'), 'junction');
    const touched: string[] = [];
    const orig = fs.promises.lstat;
    t.mock.method(fs.promises, 'lstat', async (file, ...args) => {
      if (/Desktop|Documents|Downloads/.test(String(file))) touched.push(String(file));
      return orig(file, ...args);
    });
    const plan = await availableDiscoverySources(home, download, 'darwin');
    assert.deepEqual(touched, []);
    assert.deepEqual(plan.map(s => s.id), ['workspace', 'repo:desktop', 'repo:documents', 'repo:downloads']);
    assert.deepEqual(
      plan.filter(s => s.id !== 'workspace').map(s => s.label),
      ['常用目录 · Desktop', '常用目录 · Documents', '常用目录 · Downloads'],
    );
    const result = await snapshot(home, plan.filter(s => s.id !== 'workspace'), Date.now(), AbortSignal.timeout(5000));
    const projects = result.takeover.projects;
    assert.equal(projects.length, 3);
    assert.equal(projects.find(p => p.path === tree)?.git.branch, 'topic');
    assert.deepEqual(projects.find(p => p.path === repo)?.git.changedFiles, ['export.ts']);
    assert.equal(projects.find(p => p.path === download)?.git.branch, 'main');
    fs.renameSync(path.join(home, 'Downloads'), path.join(home, 'moved'));
    fs.symlinkSync(repo, path.join(home, 'Downloads'), 'junction');
    const blocked = await snapshot(home, plan.filter(s => s.id === 'repo:downloads'), Date.now(), AbortSignal.timeout(2000));
    assert.match(blocked.results[0].gaps.join(), /Downloads/);
    assert.equal(blocked.takeover.projects.length, 0);
  });

  it('reads only user text from selected agents, without following historical cwd or sending session IDs', async t => {
    const home = fs.realpathSync(makeTmpDir('leaf-disc-agents-'));
    t.after(() => fs.rmSync(home, {recursive:true, force:true}));
    const outside = path.join(home, 'Documents/private-project');
    initRepo(outside);
    const known = discoverySources(home, home, 'darwin');
    const files = {
      claude: 'project/session.jsonl', pi: 'project/chat.jsonl',
      agy: 'conversations/session.jsonl', 'agy-ide': 'conversations/session.jsonl',
      cursor: 'project/agent-transcripts/chat.jsonl', kimi: 'session.jsonl',
      gemini: 'project/chats/session-1.json',
      codex: new Date().toISOString().slice(0, 10).replaceAll('-', '/') + '/session.jsonl',
    };
    for (const [id, name] of Object.entries(files)) {
      const source = known.find(s => s.id === id)!;
      const file = path.join(source.dir, name);
      fs.mkdirSync(path.dirname(file), {recursive:true});
      const records = [
        {role:'user', cwd:outside, sessionId:'hidden_id', content:'resume ' + id + ' api_key=sk-' + 'a'.repeat(48)},
        {role:'assistant', content:'hidden_answer'},
        {role:'user', content:'hidden_old', timestamp:'2020-01-01T00:00:00Z'},
      ];
      fs.writeFileSync(file, id === 'gemini' ? JSON.stringify({messages:records}) : records.map(x=>JSON.stringify(x)).join('\n'));
      if (id === 'codex') {
        fs.mkdirSync(path.join(source.dir, '2001'));
        for (let i = 0; i < 405; i++) fs.writeFileSync(path.join(source.dir, '2001', i + '.jsonl'), '');
        fs.appendFileSync(file, '\n' + JSON.stringify({type:'event_msg',timestamp:new Date().toISOString(),
          payload:{type:'token_count', rate_limits:{plan_type:'plus', primary:{used_percent:20,window_minutes:300}}}}));
      }
      const result = await snapshot(home, [source], Date.now(), AbortSignal.timeout(2000), {});
      assert.equal(result.takeover.projects.length, 0);
      assert.equal(result.takeover.unassignedMessages.length, 1, JSON.stringify(result));
      assert.ok(result.takeover.unassignedMessages[0].text.startsWith('resume ' + id));
      assert.doesNotMatch(JSON.stringify(result), /hidden_|private-project|aaaaaaa/);
      if (id === 'codex') assert.equal(result.takeover.meta.sources[0].usage?.windows[0].usedPercent, 20);
    }
    const cursor = known.find(s => s.id === 'cursor')!;
    fs.writeFileSync(path.join(cursor.dir, 'project/agent-transcripts/older.txt'),
      'user:\n<user_query>\n检查导出接口\n</user_query>\nassistant:\n<user_query>hidden_reply</user_query>');
    const parsed = await snapshot(home, [cursor], Date.now(), AbortSignal.timeout(2000), {});
    assert.ok(parsed.takeover.unassignedMessages.some(m => m.text === '检查导出接口'));
    assert.doesNotMatch(JSON.stringify(parsed), /hidden_reply/);
    const ide = known.find(s => s.id === 'agy-ide')!;
    const agy = known.find(s => s.id === 'agy')!;
    const logs = path.join(ide.dir, 'brain/session/.system_generated/logs');
    fs.mkdirSync(logs, {recursive:true});
    fs.writeFileSync(path.join(logs, 'transcript.jsonl'), JSON.stringify({type:'USER_INPUT', text:'检查 IDE 报错'}));
    const cliOnly = await snapshot(home, [agy], Date.now(), AbortSignal.timeout(2000), {});
    assert.doesNotMatch(JSON.stringify(cliOnly), /检查 IDE 报错/);
    const ideCombined = await snapshot(home, [ide], Date.now(), AbortSignal.timeout(2000), {});
    assert.ok(ideCombined.takeover.unassignedMessages.some(m => m.text.startsWith('resume agy-ide')));
    assert.ok(ideCombined.takeover.unassignedMessages.some(m => m.text === '检查 IDE 报错'));
    const workspaceOnly = await snapshot(home, [], Date.now(), AbortSignal.timeout(2000), {});
    assert.deepEqual(workspaceOnly.takeover.meta.sources, []);
  });

  it('labels only verified Git repos as Git repositories and merges split CLI tool directories', async t => {
    const home = fs.realpathSync(makeTmpDir('leaf-disc-i4991-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));

    // 1. Directory labels: real Git repo vs Git worktree vs plain common/protected dirs
    const realRepo = path.join(home, 'my-repo');
    const git = initRepo(realRepo);
    const worktree = path.join(home, 'my-worktree');
    git('worktree', 'add', '-qb', 'wt', worktree);
    fs.mkdirSync(path.join(home, 'Desktop'), { recursive: true });
    fs.mkdirSync(path.join(home, 'Documents'), { recursive: true });
    fs.mkdirSync(path.join(home, 'Downloads'), { recursive: true });
    fs.mkdirSync(path.join(home, 'Projects'), { recursive: true });
    fs.mkdirSync(path.join(home, 'work'), { recursive: true });
    fs.mkdirSync(path.join(home, 'code'), { recursive: true });
    fs.symlinkSync(path.join(realRepo, '.git'), path.join(home, 'code', '.git'), 'junction');

    // 2. Multi-directory CLI tools: Antigravity CLI (conversations + brain), Antigravity IDE, Kimi Code, Cursor
    const agyConv = path.join(home, '.gemini/antigravity-cli/conversations');
    const agyBrainLogs = path.join(home, '.gemini/antigravity-cli/brain/s1/.system_generated/logs');
    fs.mkdirSync(agyConv, { recursive: true });
    fs.mkdirSync(agyBrainLogs, { recursive: true });
    fs.writeFileSync(path.join(agyConv, 'conv.jsonl'), JSON.stringify({ role: 'user', content: '排查 CLI 会话超时' }));
    fs.writeFileSync(path.join(agyBrainLogs, 'transcript.jsonl'), JSON.stringify({ type: 'USER_INPUT', text: '补齐 CLI 盘点单测' }));

    const ideConv = path.join(home, '.gemini/antigravity/conversations');
    const ideBrainLogs = path.join(home, '.gemini/antigravity/brain/s2/.system_generated/logs');
    fs.mkdirSync(ideConv, { recursive: true });
    fs.mkdirSync(ideBrainLogs, { recursive: true });
    fs.writeFileSync(path.join(ideConv, 'conv.jsonl'), JSON.stringify({ role: 'user', content: '检查 IDE 插件面板' }));
    fs.writeFileSync(path.join(ideBrainLogs, 'transcript.jsonl'), JSON.stringify({ type: 'USER_INPUT', text: '修复 IDE 日志渲染' }));

    const kimiLegacy = path.join(home, '.kimi/sessions/p1/s1');
    const kimiNew = path.join(home, '.kimi-code/sessions');
    fs.mkdirSync(kimiLegacy, { recursive: true });
    fs.mkdirSync(kimiNew, { recursive: true });
    fs.writeFileSync(path.join(kimiLegacy, 'context.jsonl'), JSON.stringify({ role: 'user', content: '旧版 Kimi 提问' }));
    fs.writeFileSync(path.join(kimiNew, 'session.jsonl'), JSON.stringify({ role: 'user', content: '新版 Kimi Code 提问' }));

    fs.mkdirSync(path.join(home, '.cursor/projects/p1/agent-transcripts'), { recursive: true });
    fs.writeFileSync(path.join(home, '.cursor/projects/p1/agent-transcripts/chat.jsonl'), JSON.stringify({ role: 'user', content: 'Cursor 对话' }));
    fs.mkdirSync(path.join(home, 'Library/Application Support/Cursor/User/workspaceStorage/hash1'), { recursive: true });
    fs.writeFileSync(path.join(home, 'Library/Application Support/Cursor/User/workspaceStorage/hash1/workspace.json'), '{}');

    const plan = await availableDiscoverySources(home, home, 'darwin');
    const byId = new Map(plan.map(s => [s.id, s]));

    assert.equal(byId.get('repo:my-repo')?.label, 'Git 仓库 · my-repo');
    assert.equal(byId.get('repo:my-worktree')?.label, 'Git 仓库 · my-worktree');
    assert.equal(byId.get('repo:desktop')?.label, '常用目录 · Desktop');
    assert.equal(byId.get('repo:documents')?.label, '常用目录 · Documents');
    assert.equal(byId.get('repo:downloads')?.label, '常用目录 · Downloads');
    assert.equal(byId.get('repo:projects')?.label, '工作目录 · Projects');
    assert.equal(byId.get('repo:work')?.label, '工作目录 · work');
    assert.equal(byId.get('repo:code')?.label, '工作目录 · code');
    for (const id of ['repo:desktop', 'repo:documents', 'repo:downloads', 'repo:projects', 'repo:work', 'repo:code']) {
      assert.doesNotMatch(byId.get(id)!.label, /Git 仓库/);
    }

    // Merged agent entries: no duplicate agy-brain / agy-ide-brain / kimi-code / cursor-mac
    const agentIds = plan.filter(s => s.kind === 'agent').map(s => s.id);
    assert.deepEqual(agentIds, ['cursor', 'kimi', 'agy', 'agy-ide']);
    assert.equal(byId.get('agy')?.label, 'Antigravity CLI');
    assert.equal(byId.get('agy')?.dir, path.join(home, '.gemini/antigravity-cli'));
    assert.equal(byId.get('agy-ide')?.label, 'Antigravity IDE');
    assert.equal(byId.get('agy-ide')?.dir, path.join(home, '.gemini/antigravity'));
    assert.equal(byId.get('kimi')?.label, 'Kimi Code');
    assert.equal(byId.get('kimi')?.dir, path.join(home, '.kimi-code/sessions'));

    // Snapshot scans both subdirs for merged agy / agy-ide / kimi without duplicates
    const combined = await snapshot(home, [byId.get('agy')!, byId.get('agy-ide')!, byId.get('kimi')!], Date.now(), AbortSignal.timeout(4000), {});
    const texts = combined.takeover.unassignedMessages.map(m => m.text);
    for (const expected of [
      '排查 CLI 会话超时',
      '补齐 CLI 盘点单测',
      '检查 IDE 插件面板',
      '修复 IDE 日志渲染',
      '旧版 Kimi 提问',
      '新版 Kimi Code 提问',
    ]) {
      assert.ok(texts.includes(expected), `missing ${expected} in ${JSON.stringify(texts)}`);
    }
    assert.deepEqual(combined.results.map(r => r.status), ['checked', 'checked', 'checked']);

    // Brain-only agy & legacy-only kimi still appear once and scan cleanly
    const brainOnlyHome = fs.realpathSync(makeTmpDir('leaf-disc-i4991-brain-'));
    t.after(() => fs.rmSync(brainOnlyHome, { recursive: true, force: true }));
    const onlyBrain = path.join(brainOnlyHome, '.gemini/antigravity-cli/brain/s3/.system_generated/logs');
    fs.mkdirSync(onlyBrain, { recursive: true });
    fs.writeFileSync(path.join(onlyBrain, 'transcript.jsonl'), JSON.stringify({ type: 'USER_INPUT', text: '仅 brain 目录对话' }));
    const onlyLegacyKimi = path.join(brainOnlyHome, '.kimi/sessions/p/s');
    fs.mkdirSync(onlyLegacyKimi, { recursive: true });
    fs.writeFileSync(path.join(onlyLegacyKimi, 'context.jsonl'), JSON.stringify({ role: 'user', content: '仅旧版 Kimi 会话' }));
    // Auth-only ~/.gemini/antigravity without conversations or brain must not be listed
    fs.mkdirSync(path.join(brainOnlyHome, '.gemini/antigravity'), { recursive: true });
    fs.writeFileSync(path.join(brainOnlyHome, '.gemini/antigravity/auth.json'), '{}');

    const brainPlan = await availableDiscoverySources(brainOnlyHome, brainOnlyHome, 'linux');
    assert.deepEqual(brainPlan.map(s => s.id), ['kimi', 'agy']);
    assert.equal(brainPlan.find(s => s.id === 'kimi')?.dir, path.join(brainOnlyHome, '.kimi/sessions'));
    const brainSnap = await snapshot(brainOnlyHome, brainPlan, Date.now(), AbortSignal.timeout(4000), {});
    const brainTexts = brainSnap.takeover.unassignedMessages.map(m => m.text);
    assert.ok(brainTexts.includes('仅 brain 目录对话'));
    assert.ok(brainTexts.includes('仅旧版 Kimi 会话'));
    assert.deepEqual(brainSnap.results.map(r => r.status), ['checked', 'checked']);

    // Symlinked brain subdir inside agy must never be followed and must report a gap
    fs.rmSync(path.join(home, '.gemini/antigravity-cli/brain'), { recursive: true, force: true });
    fs.symlinkSync(path.join(home, '.gemini/antigravity/brain'), path.join(home, '.gemini/antigravity-cli/brain'), 'junction');
    const symSnap = await snapshot(home, [byId.get('agy')!], Date.now(), AbortSignal.timeout(4000), {});
    assert.equal(symSnap.results[0]!.status, 'partial');
    assert.match(symSnap.results[0]!.gaps.join(), /目录无效或为链接.*brain/);
    assert.ok(symSnap.takeover.unassignedMessages.some(m => m.text === '排查 CLI 会话超时'));
    assert.ok(!symSnap.takeover.unassignedMessages.some(m => m.text === '修复 IDE 日志渲染'));
  });

  it('ignores empty, non-session, or symlinked agent directories such as probe-created ~/.gemini/antigravity-cli', async t => {
    const home = fs.realpathSync(makeTmpDir('leaf-disc-i5116-'));
    const external = fs.realpathSync(makeTmpDir('leaf-disc-i5116-ext-'));
    t.after(() => {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(external, { recursive: true, force: true });
    });

    // Simulate cold-start /api/onboarding/cli-models probing agy and creating empty/non-session dirs
    fs.mkdirSync(path.join(home, '.gemini/antigravity-cli/conversations/empty-sub'), { recursive: true });
    fs.mkdirSync(path.join(home, '.gemini/antigravity-cli/brain/s1/.system_generated/logs'), { recursive: true });
    fs.mkdirSync(path.join(home, '.gemini/antigravity-cli/cache'), { recursive: true });
    fs.writeFileSync(path.join(home, '.gemini/antigravity-cli/cache/acp-auth-state.json'), '{}');
    fs.writeFileSync(path.join(home, '.gemini/antigravity-cli/conversations/binary.pb'), 'pb');
    fs.writeFileSync(path.join(home, '.gemini/antigravity-cli/brain/s1/metadata.json'), '{}');

    // Empty or non-matching directories for all other agent sources
    fs.mkdirSync(path.join(home, '.claude/projects/p1/subagents'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude/projects/p1/subagents/sub.jsonl'), '{}');
    fs.mkdirSync(path.join(home, '.codex/sessions/2026/12/22'), { recursive: true });
    fs.mkdirSync(path.join(home, '.cursor/projects/p1/subagents'), { recursive: true });
    fs.writeFileSync(path.join(home, '.cursor/projects/p1/subagents/sub.jsonl'), '{}');
    fs.mkdirSync(path.join(home, '.kimi-code/sessions'), { recursive: true });
    fs.mkdirSync(path.join(home, '.kimi/sessions'), { recursive: true });
    fs.mkdirSync(path.join(home, '.pi/agent/sessions'), { recursive: true });
    fs.mkdirSync(path.join(home, '.gemini/tmp/p1'), { recursive: true });
    fs.writeFileSync(path.join(home, '.gemini/tmp/p1/cache.json'), '{}');
    fs.mkdirSync(path.join(home, '.local/share/opencode/storage/session'), { recursive: true });
    fs.writeFileSync(path.join(home, '.local/share/opencode/storage/session/s1.json'), '{}');
    fs.mkdirSync(path.join(home, 'Library/Application Support/Cursor/User/workspaceStorage'), { recursive: true });

    // Symlinked session files and dirs must never count as real session files
    const extConv = path.join(external, 'real.jsonl');
    fs.writeFileSync(extConv, JSON.stringify({ role: 'user', content: 'outside' }));
    const extBrain = path.join(external, 'brain-session/.system_generated/logs');
    fs.mkdirSync(extBrain, { recursive: true });
    fs.writeFileSync(path.join(extBrain, 'transcript.jsonl'), JSON.stringify({ type: 'USER_INPUT', text: 'outside' }));
    fs.symlinkSync(extConv, path.join(home, '.gemini/antigravity-cli/conversations/linked.jsonl'));
    fs.symlinkSync(path.join(external, 'brain-session'), path.join(home, '.gemini/antigravity-cli/brain/linked'), 'junction');

    const emptyPlan = await availableDiscoverySources(home, home, 'darwin');
    assert.deepEqual(emptyPlan, []);

    // Real agy conversation file makes agy appear; removing it and adding brain transcript also makes agy appear
    const agyConvFile = path.join(home, '.gemini/antigravity-cli/conversations/session.jsonl');
    fs.writeFileSync(agyConvFile, JSON.stringify({ role: 'user', content: 'real cli prompt' }));
    assert.deepEqual((await availableDiscoverySources(home, home, 'linux')).map(s => s.id), ['agy']);
    fs.unlinkSync(agyConvFile);
    assert.deepEqual(await availableDiscoverySources(home, home, 'linux'), []);
    fs.writeFileSync(
      path.join(home, '.gemini/antigravity-cli/brain/s1/.system_generated/logs/transcript.jsonl'),
      JSON.stringify({ type: 'USER_INPUT', text: 'real brain prompt' }),
    );
    assert.deepEqual((await availableDiscoverySources(home, home, 'linux')).map(s => s.id), ['agy']);

    // Empty .kimi-code/sessions falls back to populated legacy .kimi/sessions; other real session files are detected
    fs.mkdirSync(path.join(home, '.kimi/sessions/p1/s1'), { recursive: true });
    fs.writeFileSync(path.join(home, '.kimi/sessions/p1/s1/context.jsonl'), JSON.stringify({ role: 'user', content: 'kimi' }));
    fs.writeFileSync(path.join(home, '.claude/projects/p1/session.jsonl'), JSON.stringify({ role: 'user', content: 'claude' }));
    fs.writeFileSync(path.join(home, '.codex/sessions/2026/12/22/session.jsonl'), JSON.stringify({ role: 'user', content: 'codex' }));
    fs.mkdirSync(path.join(home, '.cursor/projects/p1/agent-transcripts'), { recursive: true });
    fs.writeFileSync(path.join(home, '.cursor/projects/p1/agent-transcripts/chat.txt'), 'user:\n<user_query>hi</user_query>');
    fs.mkdirSync(path.join(home, '.gemini/tmp/p1/chats'), { recursive: true });
    fs.writeFileSync(path.join(home, '.gemini/tmp/p1/chats/session-1.json'), '{}');
    fs.mkdirSync(path.join(home, '.local/share/opencode/storage/message/s1'), { recursive: true });
    fs.writeFileSync(path.join(home, '.local/share/opencode/storage/message/s1/m1.json'), '{}');

    const populated = await availableDiscoverySources(home, home, 'darwin');
    assert.deepEqual(
      populated.map(s => s.id),
      ['claude', 'codex', 'cursor', 'kimi', 'gemini', 'agy', 'opencode'],
    );
    assert.equal(populated.find(s => s.id === 'kimi')?.dir, path.join(home, '.kimi/sessions'));
  });

  it('keeps marker probes parallel but bounded for a large repository container', async t => {
    const home = fs.realpathSync(makeTmpDir('leaf-disc-speed-'));
    t.after(() => fs.rmSync(home, {recursive:true, force:true}));
    const dir = path.join(home, 'Projects');
    for (let i = 0; i < 171; i++) fs.mkdirSync(path.join(dir, 'app' + i), {recursive:true});
    const plan = await availableDiscoverySources(home, home, 'linux');
    let peak = 0, active = 0, count = 0;
    const orig = fs.promises.lstat;
    t.mock.method(fs.promises, 'lstat', async (file, ...args) => {
      if (path.basename(String(file)) === '.git') {
        peak = Math.max(peak, ++active);
        count++;
        await new Promise(resolve => setTimeout(resolve, 4));
        active--;
      }
      return orig(file, ...args);
    });
    await snapshot(home, plan, Date.now(), AbortSignal.timeout(2000));
    assert.equal(count, 172);
    assert.ok(peak > 1 && peak <= 16, 'parallelism ' + peak);
  });
});

describe('Workspace switching & cold-start lifecycle', () => {
  it('resolves overlapping roots and mtime ties consistently while honoring explicit paths', (t) => {
    const parent = fs.realpathSync(makeTmpDir('leaf-parent-'));
    t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
    const child = path.join(parent, 'project');
    const report = 'deliverables/I1/report.md';
    const old = path.join(parent, report);
    const recent = path.join(child, report);
    for (const file of [old, recent]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'report');
      fs.utimesSync(file, 1700000000, 1700000000);
    }
    const resolve = (roots: string[], file = report, aliases?: Record<string, string>) => {
      const result = resolveSafeWorkFilePath(file, { roots, aliases });
      assert.ok(result.ok);
      return result.realPath;
    };
    assert.equal(resolve([parent, child]), resolve([child, parent]));
    fs.utimesSync(recent, 1700000010, 1700000010);
    for (const roots of [[parent, child], [child, parent]]) {
      assert.equal(resolve(roots), recent);
      assert.equal(resolve(roots, old), old);
      assert.equal(resolve(roots, report, { [report]: old }), old);
    }
  });

  it('switches API chat and skills while retaining historical file access, including cold restore', async (t) => {
    const tmp = fs.realpathSync(makeTmpDir('leaf-switch-'));
    const dir = path.join(tmp, 'data');
    const policyFilePath = path.join(dir, 'policy.json');
    fs.mkdirSync(dir);
    const workspace = (folder: string, name: string) => {
      const root = path.join(tmp, folder);
      const skill = path.join(root, '.leaf', 'skills', name);
      fs.mkdirSync(skill, { recursive: true });
      fs.writeFileSync(path.join(skill, 'SKILL.md'), `---\nname: ${name}\ndescription: Test skill\n---\nHello\n`);
      return root;
    };
    const one = workspace('ws1', 'skill-one');
    const two = workspace('ws2', 'skill-two');
    const extra = path.join(tmp, 'extra');
    fs.mkdirSync(extra);
    const policy = new PolicyStore({ policyFilePath });
    policy.update({ workFileRoots: [one, extra] }, { actorId: 'setup' });
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ workspaceDir: one }));

    const start = () => startGatewayStack({ dir, gatewayOptions: { policyFilePath, requireAuth: false, env: { HOME: tmp } } });
    let stack = await start();
    t.after(async () => {
      await stack.cleanup();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    await upsertRootActor(stack.socketPath, { model: 'gpt-4o', budgetCents: 1000, workDir: one });

    let seq = 0;
    const turn = async (root: string, expected: string, absent: string) => {
      const { baseUrl, dbPath, tracesDir, settingsPath, socketPath } = stack;
      const say = await postJson(`${baseUrl}/api/say`, { text: `hello ${++seq}` });
      assert.equal(say.status, 200, say.raw);
      const calls: ModelRequest[] = [];
      const result = await runTurnLoop({
        dbPath,
        tracesDir,
        settingsPath,
        socketPath,
        actorId: 'root',
        runtimeMode: 'api',
        sessionId: `turn-${seq}`,
        env: { HOME: tmp, LEAF_HOME: dir },
        provider: {
          kind: 'mock',
          async generate(req) {
            calls.push({ ...req, messages: structuredClone(req.messages) });
            return { text: `reply-${seq}`, toolCalls: [], usage: { inputTokens: 100, outputTokens: 10, costCents: 1 }, stopReason: 'stop' };
          },
        },
      });
      assert.equal(result.status, 'completed', JSON.stringify(result));
      const { system, messages } = calls[0]!;
      assert.ok(system.includes(`- Working directory: ${root}\n`));
      const available = system.match(/<available_skills>([\s\S]*?)<\/available_skills>/)?.[1];
      assert.ok(available && available.includes(expected));
      assert.ok(!available.includes(absent));
      if (seq > 1) assert.match(JSON.stringify(messages), /hello 1/);
      return { sessionId: result.sessionId, hash: result.frozenPrefixHash };
    };
    const change = async (workspaceDir: string) => {
      const res = await fetchJson(`${stack.baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceDir }),
      });
      assert.equal(res.status, 200, res.raw);
      assert.deepEqual(policy.getSnapshot({ force: true }).policy.workFileRoots, [workspaceDir, extra]);
    };

    await turn(one, 'skill-one', 'skill-two');
    assert.equal(
      stack.db.raw.prepare(`
        UPDATE messages_meta SET meta = json_remove(meta, '$.frozenHead.workDir')
        WHERE json_extract(meta, '$.frozenHead.workDir') = ?
      `).run(one).changes,
      1,
    );

    const rejected = await fetchJson(`${stack.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceDir: two, rootRuntime: 'api', activeProviderKind: 'anthropic' }),
    });
    assert.equal(rejected.status, 400, rejected.raw);
    assert.equal(rejected.body.code, 'PROVIDER_NOT_CONFIGURED', rejected.raw);
    assert.deepEqual(policy.getSnapshot({ force: true }).policy.workFileRoots, [one, extra]);
    assert.equal(policy.getSnapshot().policy.historicalWorkFileRoots, undefined);
    assert.equal(stack.gateway.store.getAgent('root')?.work_dir, one);
    assert.equal(JSON.parse(fs.readFileSync(stack.settingsPath, 'utf8')).workspaceDir, one);

    const relative = 'deliverables/I1/report.md';
    const absolute = path.join(one, 'deliverables', 'I1', 'abs.md');
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(path.join(one, relative), 'original report');
    fs.writeFileSync(absolute, 'absolute report');
    const outsideDir = path.join(tmp, 'outside');
    fs.mkdirSync(outsideDir);
    const outside = path.join(outsideDir, 'outside.md');
    fs.writeFileSync(outside, 'private');
    fs.symlinkSync(outside, path.join(one, 'escape.md'));

    const issue = await postJson(`${stack.baseUrl}/api/issues`, {
      id: 'I1',
      num: 1,
      title: 'Reports',
      assignee_id: 'root',
      body: `![[${relative}]]\n![[${absolute}]]`,
    });
    assert.ok(issue.status < 300, issue.raw);

    const readReports = async () => {
      const list = await fetchJson<{ items: { path: string }[] }>(`${stack.baseUrl}/api/artifacts`);
      assert.equal(list.status, 200);
      assert.deepEqual(list.body.items.map((i) => i.path).sort(), [relative, absolute].sort());
      const preview = (file: string) => `/api/deliverables/${encodeURIComponent(file)}/1`;
      const work = (file: string) => `/api/work-file?path=${encodeURIComponent(file)}`;
      for (const [url, content] of [
        [preview(relative), 'original report'],
        [`${preview(relative)}/raw`, 'original report'],
        [preview(absolute), 'absolute report'],
        [work(absolute), 'absolute report'],
      ]) {
        const res = await fetchJson(stack.baseUrl + url);
        assert.equal(res.status, 200, res.raw);
        assert.ok(res.raw.includes(content), res.raw);
      }
      for (const file of [outside, path.join(one, 'escape.md'), `${one}/../outside/outside.md`]) {
        assert.equal((await fetchJson(stack.baseUrl + work(file))).status, 403);
      }
    };

    await readReports();
    await change(two);
    assert.deepEqual(policy.getSnapshot().policy.historicalWorkFileRoots, [one]);
    await readReports();
    const restored = await turn(two, 'skill-two', 'skill-one');
    await stack.cleanup();
    stack = await start();
    await readReports();
    assert.deepEqual(await turn(two, 'skill-two', 'skill-one'), restored);

    const original = `${one}-moved`;
    fs.renameSync(one, original);
    fs.symlinkSync(outsideDir, one, 'dir');
    try {
      const probe = await fetchJson(`${stack.baseUrl}/api/work-file?path=${encodeURIComponent(outside)}`);
      assert.equal(probe.status, 403);
    } finally {
      fs.unlinkSync(one);
      fs.renameSync(original, one);
    }

    await change(one);
    assert.deepEqual(policy.getSnapshot().policy.historicalWorkFileRoots, [two]);
    await stack.cleanup();
    stack = await start();
    await turn(one, 'skill-one', 'skill-two');
  });

  it('keeps the latest relative report across workspace switches and restart', async (t) => {
    const home = fs.realpathSync(makeTmpDir('leaf-reports-'));
    const dir = path.join(home, 'data');
    const one = path.join(home, 'a');
    const two = path.join(home, 'b');
    const report = 'deliverables/I1/demo.html';
    const write = (root: string, text: string, time: number) => {
      const file = path.join(root, report);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
      fs.utimesSync(file, time, time);
    };
    write(one, '<p>001</p>', 1700000000);
    fs.mkdirSync(two);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ workspaceDir: one }));
    const policyFilePath = path.join(dir, 'policy.json');
    new PolicyStore({ policyFilePath }).update({ workFileRoots: [one] }, { actorId: 'setup' });
    const start = () => startGatewayStack({ dir, gatewayOptions: { policyFilePath, requireAuth: false, env: { HOME: home } } });
    let stack = await start();
    t.after(async () => {
      await stack.cleanup();
      fs.rmSync(home, { recursive: true, force: true });
    });
    await upsertRootActor(stack.socketPath, { workDir: one });
    const issue = await postJson(`${stack.baseUrl}/api/issues`, {
      id: 'I1', num: 1, title: 'Reports', assignee_id: 'root', body: `![[${report}|Report]]`,
    });
    assert.ok(issue.status < 300, issue.raw);
    const change = async (workspaceDir: string) => {
      const res = await fetchJson(`${stack.baseUrl}/api/settings`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workspaceDir }),
      });
      assert.equal(res.status, 200, res.raw);
    };
    const check = async (expected: string) => {
      const list = await fetchJson<{ items: { path: string }[] }>(`${stack.baseUrl}/api/artifacts`);
      assert.deepEqual(list.body.items.map(item => item.path), [report]);
      const url = `${stack.baseUrl}/api/deliverables/${encodeURIComponent(report)}/1`;
      const preview = await fetchJson(url);
      assert.equal(preview.status, 200, preview.raw);
      assert.equal(preview.body.text, expected);
      const raw = await fetchJson(`${url}/raw`);
      assert.equal(raw.status, 200, raw.raw);
      assert.equal(raw.raw, expected);
      const page = await fetchJson(`${url}/page`);
      assert.equal(page.status, 200, page.raw);
      assert.ok(page.raw.includes(expected), page.raw);
      const snapshot = await (await fetch(stack.baseUrl + '/api/workspace/export?attachments=true')).json();
      assert.equal(snapshot.reportFiles.length, 1);
      assert.equal(Buffer.from(snapshot.reportFiles[0].base64, 'base64').toString(), expected);
    };

    await change(two);
    await check('<p>001</p>');
    write(two, '<p>002</p>', 1700000010);
    await check('<p>002</p>');
    await change(one);
    await check('<p>002</p>');
    await stack.cleanup();
    stack = await start();
    await check('<p>002</p>');
    write(one, '<p>003</p>', 1700000020);
    await change(two);
    await check('<p>003</p>');
  });

  it('keeps CLI-restored reports readable and exportable after first workspace selection', async t => {
    const home = fs.realpathSync(makeTmpDir('leaf-restored-'));
    const dir = path.join(home, 'data');
    const env = { ...process.env, HOME: home, LEAF_DATA_DIR: dir };
    const cli = path.resolve(import.meta.dirname, '../../cli/bin/leaf.mjs');
    const file = path.join(home, 'backup.json');
    const report = 'deliverables/I1/chart.html';
    const body = '<p>from backup</p>';
    fs.writeFileSync(file, JSON.stringify({
      version: 3, exportedAt: new Date().toISOString(), issues: [], inbox: [], messages: [], closeEvents: [],
      dependencies: [], deliverables: [], memories: [], attachments: [], attachmentsComplete: true,
      reportFiles: [{ path: report, size: body.length, base64: Buffer.from(body).toString('base64'),
        sha256: createHash('sha256').update(body).digest('hex') }],
    }));
    execFileSync(process.execPath, [cli, 'import', file, '--data-dir', dir], { env });
    const stack = await startGatewayStack({ dir, gatewayOptions: { requireAuth: false, env } });
    t.after(async () => { await stack.cleanup(); fs.rmSync(home, { recursive: true, force: true }); });
    const read = () => fetchJson(stack.baseUrl + '/api/work-file?path=' + report);
    assert.equal((await read()).status, 200);
    const change = await fetchJson(stack.baseUrl + '/api/settings', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceDir: path.join(home, 'LeafAgent') }),
    });
    assert.equal(change.status, 200, change.raw);
    assert.equal((await read()).status, 200);
    const dump = (extra = {}) => JSON.parse(execFileSync(process.execPath,
      [cli, 'export', '--include-attachments', '--data-dir', dir], { env: { ...env, ...extra }, encoding: 'utf8' }));
    const snapshot = dump({ LEAF_DATA_DIR: home, LEAF_POLICY_FILE: path.join(home, 'other.json') });
    assert.equal(snapshot.attachmentsComplete, true);
    assert.equal(Buffer.from(snapshot.reportFiles[0].base64, 'base64').toString(), body);
    assert.deepEqual(dump({ LEAF_WORK_FILE_ROOTS: path.join(home, 'LeafAgent') }).reportFiles, []);
    const old = path.join(dir, 'workspace');
    const moved = path.join(home, 'moved');
    fs.renameSync(old, moved);
    fs.symlinkSync(moved, old, 'dir');
    assert.deepEqual((await (await fetch(stack.baseUrl + '/api/workspace/export?attachments=true')).json()).reportFiles, []);
  });

  it('previews cold-start reports and keeps issue replies in their issue', async (t) => {
    const home = fs.realpathSync(makeTmpDir('leaf-cold-'));
    const dir = path.join(home, 'data');
    const workDir = path.join(dir, 'workspace');
    const report = 'deliverables/I1/report.md';
    fs.mkdirSync(path.dirname(path.join(workDir, report)), { recursive: true });
    fs.writeFileSync(path.join(workDir, report), 'cold report');
    const env = { HOME: home, LEAF_DATA_DIR: dir };
    const stack = await startGatewayStack({ dir, gatewayOptions: { requireAuth: false, env } });
    t.after(async () => {
      await stack.cleanup();
      fs.rmSync(home, { recursive: true, force: true });
    });

    const { baseUrl, socketPath, dbPath, tracesDir } = stack;
    await upsertRootActor(socketPath, { workDir });

    const post = async (route: string, body: object) => {
      const res = await postJson(baseUrl + route, body);
      assert.ok(res.status < 300, res.raw);
    };
    const list = async () => {
      const res = await fetchJson<{ items: { path: string }[] }>(`${baseUrl}/api/artifacts`);
      assert.equal(res.status, 200);
      return res.body.items.map((item) => item.path).sort();
    };

    await post('/api/issues', { id: 'I1', num: 1, title: 'Reports', assignee_id: 'root', body: '正文见deliverables/body.md。' });
    assert.deepEqual(await list(), ['deliverables/body.md']);

    const images = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'].map((ext) => `deliverables/I1/photo.${ext}`);
    await post('/api/issues/I1/say', {
      text: [
        `看看 ${report}，\`deliverables/I1/demo.html\``,
        ...images,
        '[[deliverables/link.md]] [link](deliverables/other.md) https://example.org/deliverables/url.md',
        'deliverables/../private.md deliverables/I1/.ssh/key.md',
        '```md',
        'deliverables/fenced.md',
        '```',
      ].join('\n'),
    });
    const expected = [report, 'deliverables/body.md', 'deliverables/I1/demo.html', ...images].sort();
    assert.deepEqual(await list(), expected);
    await post('/api/issues/I1/say', { text: `![[deliverables/body.md]] ![[${report}]]` });
    assert.deepEqual(await list(), expected);

    const outside = path.join(home, 'outside.md');
    fs.writeFileSync(outside, 'private');
    fs.symlinkSync(outside, path.join(workDir, 'escape.md'));
    for (const file of [outside, path.join(workDir, 'escape.md'), dbPath]) {
      assert.equal((await fetchJson(`${baseUrl}/api/work-file?path=${encodeURIComponent(file)}`)).status, 403);
    }

    const preview = await fetchJson(`${baseUrl}/api/deliverables/${encodeURIComponent(report)}/1`);
    assert.equal(preview.status, 200, preview.raw);
    assert.match(preview.raw, /cold report/);

    await post('/api/issues', { id: 'I2', num: 2, title: 'Other', assignee_id: 'root', body: 'Question' });
    await post('/api/issues/I2/say', { text: 'Another question' });
    const result = await runTurnLoop({
      dbPath,
      tracesDir,
      socketPath,
      actorId: 'root',
      sessionId: 'cold',
      env,
      rejectUnconfiguredMockFallback: true,
    });
    assert.equal(result.reason, 'model_not_configured');
    assert.match(result.finalReplyText ?? '', /尚未完成模型或编程助手配置.*自动继续处理/);
    const replies = stack.db.raw
      .prepare("SELECT kind, ref_id FROM inbox WHERE target_actor_id = 'user' AND payload LIKE '%尚未完成模型或编程助手配置%' ORDER BY seq")
      .all();
    assert.deepEqual(
      replies.map((row) => [row.kind, row.ref_id]),
      [['issue_say', 'I1'], ['issue_say', 'I2']],
    );
  });

  it('keeps explicit read boundaries and rejects sensitive root actor directories', (t) => {
    const home = fs.realpathSync(makeTmpDir('leaf-roots-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const dir = path.join(home, 'data');
    const work = path.join(home, 'current');
    const locked = path.join(home, 'locked');
    for (const folder of [dir, work, locked]) fs.mkdirSync(folder);
    const env = { HOME: home, LEAF_DATA_DIR: dir };
    const roots = (root: string) => loadGatewayConfig({}, env, () => root).fileReadRoots!;
    assert.equal(roots(work)[0], work);
    assert.ok(roots(work).includes(path.join(dir, 'deliverables')));
    assert.ok(roots(work).includes(path.join(home, 'LeafAgent')));
    assert.deepEqual(loadGatewayConfig({}, { ...env, LEAF_WORK_FILE_ROOTS: '~' }, () => work).fileReadRoots, []);
    for (const blocked of [home, dir, path.join(home, '.ssh'), path.parse(home).root]) {
      assert.ok(!roots(blocked).includes(blocked));
    }
    assert.deepEqual(loadGatewayConfig({ workFileRoots: [] }, env, () => work).fileReadRoots, []);
    const restricted = loadGatewayConfig({}, { ...env, LEAF_WORK_FILE_ROOTS: locked }, () => work);
    assert.ok(!restricted.fileReadRoots!.includes(work));
  });
});
