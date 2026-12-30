import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createWorkerCapabilityProxy, sanitizeSandboxChildEnv } from '../../execd/src/index.ts';
import {
  KernelClient,
  KernelServer,
  mintRootToken,
  openKernelDb,
  RetentionGc,
} from '../../kernel/src/index.ts';
import {
  applyWorkerEnvHygiene,
  buildToolRuntimeEnv,
} from '../../runner/src/host-turn-runtime-env.ts';
import { startRunnerCtxProxy } from '../../runner/src/runner-ctx-proxy.ts';
import { buildCapabilitySections, captureWorldRuntime } from '../../runner/src/world-capabilities.ts';
import { resolveDelegateTarget } from '../src/ctx/commands/delegate-target.ts';
import { loadCtxEnv } from '../src/ctx/env.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { startCtxKernel } from './helpers/kernel.ts';
import { createTempDirTracker, makeTmpDir, rmTmpDir } from './helpers/tmp.ts';

const execFileAsync = promisify(execFile);
const CTX_BIN_PATH = path.resolve(import.meta.dirname, '../bin/ctx.mjs');

function seedDecoyHomeDb(
  decoyDataDir: string,
  opts: {
    issueTitle?: string;
    policyModel?: string;
    settingsProvider?: string;
  } = {},
): string {
  fs.mkdirSync(decoyDataDir, { recursive: true });
  const decoyDbPath = path.join(decoyDataDir, 'state.db');
  const decoyDb = openKernelDb(decoyDbPath);
  const now = Date.now();
  try {
    decoyDb.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('root', 'root', 'Decoy Root', null, 'idle', 'api:anthropic/decoy-home-root', decoyDataDir, now);
    decoyDb.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('w1', 'worker', 'Decoy Worker', 'root', 'idle', 'api:anthropic/decoy-home-worker', decoyDataDir, now);
    decoyDb.raw
      .prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'I1',
        1,
        opts.issueTitle ?? 'WRONG PERSONAL HOME ISSUE',
        'Decoy personal home issue body',
        'doing',
        1,
        'root',
        now,
        now,
      );
    decoyDb.raw
      .prepare(
        `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, status, next_hint, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('wait-decoy-home', 'w1', 'agent', 'root', 'waiting', 'decoy home wait', now);
  } finally {
    decoyDb.close();
  }
  if (opts.policyModel) {
    fs.writeFileSync(
      path.join(decoyDataDir, 'policy.json'),
      JSON.stringify({
        schemaVersion: 1,
        roleModels: { worker: { model: opts.policyModel } },
      }),
      'utf8',
    );
  }
  if (opts.settingsProvider) {
    fs.writeFileSync(
      path.join(decoyDataDir, 'settings.json'),
      JSON.stringify({
        activeProviderKind: opts.settingsProvider,
        'model.root': `${opts.settingsProvider}/decoy-settings-model`,
      }),
      'utf8',
    );
  }
  return decoyDbPath;
}

describe('sandbox & proxy ctx read/write split-brain and stripped-credential delegate target parity', () => {
  const tmp = createTempDirTracker('leaf-ctx-proxy-split-');

  afterEach(() => {
    tmp.cleanup();
  });

  it('routes all ctx read commands via LEAF_CTX_PROXY_SOCK instead of falling back to decoy ~/.leaf/state.db or $XDG_DATA_HOME/leaf/state.db when LEAF_STATE_DB/LEAF_DATA_DIR are stripped', async (t) => {
    const rootDir = tmp.makeDir('split-brain-');
    const decoyHome = path.join(rootDir, 'home');
    const decoyXdg = path.join(rootDir, 'xdg-data');
    const liveDir = path.join(rootDir, 'live-instance');
    const workDir = path.join(rootDir, 'work');
    const tracesDir = path.join(liveDir, 'traces');
    fs.mkdirSync(decoyHome, { recursive: true });
    fs.mkdirSync(decoyXdg, { recursive: true });
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const decoyHomeDbPath = seedDecoyHomeDb(path.join(decoyHome, '.leaf'), {
      issueTitle: 'WRONG PERSONAL HOME ISSUE',
      policyModel: 'codex/decoy-home-model',
      settingsProvider: 'anthropic',
    });
    seedDecoyHomeDb(path.join(decoyXdg, 'leaf'), {
      issueTitle: 'WRONG XDG PERSONAL ISSUE',
      policyModel: 'codex/decoy-xdg-model',
    });

    const liveDbPath = path.join(liveDir, 'state.db');
    const kernelSock = path.join(liveDir, 'k.sock');
    const proxySock = path.join(rootDir, 'p.sock');
    const db = openKernelDb(liveDbPath);
    const kernelEnv = cleanCtxTestEnv();
    const kernel = new KernelServer(db, { socketPath: kernelSock, tracesDir, env: kernelEnv });
    const proxy = createWorkerCapabilityProxy({
      upstreamSocketPath: kernelSock,
      socketPath: proxySock,
      actorId: 'w1',
      actorKind: 'worker',
      parentId: 'root',
    });
    const admin = new KernelClient(kernelSock, { env: kernelEnv });

    t.after(async () => {
      await proxy.close().catch(() => {});
      await admin.close().catch(() => {});
      await kernel.close().catch(() => {});
      try { db.close(); } catch { /* ignore */ }
    });

    await kernel.start();
    await admin.connect();
    await proxy.start();

    await admin.request({
      op: 'actor.upsert',
      actor: { id: 'root', kind: 'root', name: 'Live Root', status: 'idle', workDir: liveDir },
    });
    await admin.request({
      op: 'actor.upsert',
      actor: { id: 'w1', kind: 'worker', name: 'Live Worker', parentId: 'root', status: 'idle', workDir },
    });
    await admin.request({
      op: 'issue.create',
      issue: { id: 'I1', title: 'REAL LIVE WORKSPACE ISSUE', status: 'doing', priority: 1, assigneeId: 'root' },
    });
    await admin.request({
      op: 'issue.create',
      issue: { id: 'I2', title: 'ONLY IN LIVE WORKSPACE', status: 'todo', priority: 2, assigneeId: 'w1' },
    });
    await admin.request({
      op: 'wait.register',
      wait: { actorId: 'w1', waitKind: 'agent', targetId: 'root', nextHint: 'live workspace wait' },
    });

    // Simulate exact strict sandbox (bwrap / Seatbelt) child env:
    // LEAF_CTX_PROXY_SOCK is present, HOME points to decoy ~/.leaf, and LEAF_STATE_DB / LEAF_DATA_DIR were stripped.
    const sandboxedEnv = cleanCtxTestEnv({
      HOME: decoyHome,
      USERPROFILE: decoyHome,
      LEAF_CTX_PROXY_SOCK: proxySock,
      LEAF_ACTOR_ID: 'w1',
    });
    delete sandboxedEnv.LEAF_STATE_DB;
    delete sandboxedEnv.LEAF_DATA_DIR;
    delete sandboxedEnv.XDG_DATA_HOME;

    // 0. loadCtxEnv MUST NOT fall back to ~/.leaf/state.db when proxied without explicit local DB/dataDir
    const loaded = loadCtxEnv(sandboxedEnv, workDir);
    assert.equal(loaded.hasCtxProxy, true);
    assert.equal(loaded.explicitStateDb, false);
    assert.equal(loaded.dataDir, undefined);
    assert.equal(loaded.stateDbPath, '');

    // 1. Subprocess bin/ctx.mjs parity check
    const showSub = await execFileAsync(process.execPath, [CTX_BIN_PATH, 'show', 'I1'], {
      env: sandboxedEnv,
      cwd: workDir,
      timeout: 15_000,
    });
    assert.match(showSub.stdout, /REAL LIVE WORKSPACE ISSUE/);
    assert.doesNotMatch(showSub.stdout, /WRONG PERSONAL HOME ISSUE/);

    // 2. All 5 read commands (`show`, `issue list`, `ps`, `status`, `wait list`) route via proxy to live DB
    const showRes = await runCtxMain(['show', 'I1'], { env: sandboxedEnv, cwd: workDir });
    assert.equal(showRes.exitCode, 0, showRes.stderr);
    assert.match(showRes.stdout, /REAL LIVE WORKSPACE ISSUE/);
    assert.doesNotMatch(showRes.stdout, /WRONG PERSONAL HOME ISSUE/);

    const listRes = await runCtxMain(['issue', 'list'], { env: sandboxedEnv, cwd: workDir });
    assert.equal(listRes.exitCode, 0, listRes.stderr);
    assert.match(listRes.stdout, /REAL LIVE WORKSPACE ISSUE/);
    assert.match(listRes.stdout, /ONLY IN LIVE WORKSPACE/);
    assert.doesNotMatch(listRes.stdout, /WRONG PERSONAL HOME ISSUE/);

    const psRes = await runCtxMain(['ps'], { env: sandboxedEnv, cwd: workDir });
    assert.equal(psRes.exitCode, 0, psRes.stderr);
    assert.match(psRes.stdout, /Live Worker|w1/);
    assert.doesNotMatch(psRes.stdout, /Decoy Worker/);

    const statusRes = await runCtxMain(['status'], { env: sandboxedEnv, cwd: workDir });
    assert.equal(statusRes.exitCode, 0, statusRes.stderr);
    assert.match(statusRes.stdout, /Live Worker|w1/);
    assert.doesNotMatch(statusRes.stdout, /Decoy Worker|decoy-home-worker/);

    const waitRes = await runCtxMain(['wait', 'list'], { env: sandboxedEnv, cwd: workDir });
    assert.equal(waitRes.exitCode, 0, waitRes.stderr);
    assert.match(waitRes.stdout, /live workspace wait/);
    assert.doesNotMatch(waitRes.stdout, /wait-decoy-home|decoy home wait/);

    // 3. XDG_DATA_HOME/leaf/state.db decoy is equally ignored when proxied
    const xdgEnv = { ...sandboxedEnv, XDG_DATA_HOME: decoyXdg };
    const xdgShow = await runCtxMain(['show', 'I1'], { env: xdgEnv, cwd: workDir });
    assert.equal(xdgShow.exitCode, 0, xdgShow.stderr);
    assert.match(xdgShow.stdout, /REAL LIVE WORKSPACE ISSUE/);
    assert.doesNotMatch(xdgShow.stdout, /WRONG XDG PERSONAL ISSUE/);

    // 4. Write (`ctx post`) hits the same live DB; decoy ~/.leaf/state.db stays at 0 inbox rows
    const postRes = await runCtxMain(['post', '--to', 'parent', '--read', 'next', '-m', 'ping from w1'], {
      env: sandboxedEnv,
      cwd: workDir,
    });
    assert.equal(postRes.exitCode, 0, postRes.stderr);
    const liveInboxCount = (
      db.raw.prepare(`SELECT COUNT(*) AS n FROM inbox WHERE target_actor_id = 'root' AND sender_id = 'w1'`).get() as { n: number }
    ).n;
    assert.equal(liveInboxCount, 1);

    const checkDecoyDb = openKernelDb(decoyHomeDbPath);
    try {
      const decoyInboxCount = (checkDecoyDb.raw.prepare(`SELECT COUNT(*) AS n FROM inbox`).get() as { n: number }).n;
      assert.equal(decoyInboxCount, 0);
    } finally {
      checkDecoyDb.close();
    }

    // 5. Preserve standalone CLI default ~/.leaf lookup when LEAF_CTX_PROXY_SOCK is absent
    const standaloneEnv = cleanCtxTestEnv({
      HOME: decoyHome,
      USERPROFILE: decoyHome,
      LEAF_ACTOR_ID: 'root',
    });
    delete standaloneEnv.LEAF_CTX_PROXY_SOCK;
    delete standaloneEnv.LEAF_STATE_DB;
    delete standaloneEnv.LEAF_DATA_DIR;
    delete standaloneEnv.XDG_DATA_HOME;
    const standaloneShow = await runCtxMain(['show', 'I1'], { env: standaloneEnv, cwd: workDir });
    assert.equal(standaloneShow.exitCode, 0, standaloneShow.stderr);
    assert.match(standaloneShow.stdout, /WRONG PERSONAL HOME ISSUE/);

    // 6. Preserve explicit --data-dir local read fast-path without proxy
    const explicitDataDirShow = await runCtxMain(['--data-dir', liveDir, 'show', 'I1'], {
      env: standaloneEnv,
      cwd: workDir,
    });
    assert.equal(explicitDataDirShow.exitCode, 0, explicitDataDirShow.stderr);
    assert.match(explicitDataDirShow.stdout, /REAL LIVE WORKSPACE ISSUE/);

    // 7. Preserve explicit LEAF_STATE_DB local read fast-path alongside proxy
    const explicitLocalProxyEnv = { ...sandboxedEnv, LEAF_STATE_DB: liveDbPath };
    const loadedExplicit = loadCtxEnv(explicitLocalProxyEnv, workDir);
    assert.equal(loadedExplicit.explicitStateDb, true);
    assert.equal(loadedExplicit.stateDbPath, liveDbPath);
    const explicitProxyShow = await runCtxMain(['show', 'I2'], { env: explicitLocalProxyEnv, cwd: workDir });
    assert.equal(explicitProxyShow.exitCode, 0, explicitProxyShow.stderr);
    assert.match(explicitProxyShow.stdout, /ONLY IN LIVE WORKSPACE/);
  });

  it('keeps ctx delegate api and policy resolution in lockstep with <world> after credential/env stripping and decoy ~/.leaf files', async (t) => {
    const rootDir = tmp.makeDir('delegate-api-');
    const decoyHome = path.join(rootDir, 'home');
    const liveDir = path.join(rootDir, 'live-instance');
    const secretDir = path.join(rootDir, 'host-secrets');
    const workDir = path.join(rootDir, 'work');
    const tracesDir = path.join(liveDir, 'traces');
    fs.mkdirSync(decoyHome, { recursive: true });
    fs.mkdirSync(secretDir, { recursive: true });
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    // Decoy personal ~/.leaf with conflicting policy/settings/state.db
    seedDecoyHomeDb(path.join(decoyHome, '.leaf'), {
      issueTitle: 'WRONG PERSONAL HOME ISSUE',
      policyModel: 'codex/decoy-home-model',
      settingsProvider: 'anthropic',
    });

    // Live instance configured with OpenAI via external LEAF_PROVIDER_KEYS_FILE + live policy.json
    const keysFilePath = path.join(secretDir, 'provider-keys.json');
    fs.writeFileSync(
      keysFilePath,
      JSON.stringify({
        providers: {
          openai: { apiKey: 'sk-host-only-openai-secret-never-leak' },
          custom: {
            apiKey: 'sk-host-only-custom-secret',
            baseUrl: 'https://secret-relay.internal.example/v1',
          },
        },
      }),
      { mode: 0o600 },
    );
    const livePolicyPath = path.join(liveDir, 'policy.json');
    fs.writeFileSync(
      livePolicyPath,
      JSON.stringify({
        schemaVersion: 1,
        roleModels: {
          worker: { model: 'api:openai/gpt-4.1', effort: 'medium' },
        },
      }),
      'utf8',
    );

    const liveDbPath = path.join(liveDir, 'state.db');
    const kernelSock = path.join(liveDir, 'k.sock');
    const rootSecret = 'test-root-token-secret-proxy-split';
    const db = openKernelDb(liveDbPath);
    const kernelEnv = cleanCtxTestEnv();
    const kernel = new KernelServer(db, {
      socketPath: kernelSock,
      tracesDir,
      rootTokenSecret: rootSecret,
      policyFilePath: livePolicyPath,
      env: kernelEnv,
    });
    const admin = new KernelClient(kernelSock, { env: kernelEnv });

    const hostEnv: NodeJS.ProcessEnv = cleanCtxTestEnv({
      HOME: decoyHome,
      USERPROFILE: decoyHome,
      PATH: process.env.PATH ?? '',
      LEAF_STATE_DB: liveDbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: kernelSock,
      LEAF_PROVIDER_KEYS_FILE: keysFilePath,
      LEAF_ROOT_TOKEN_SECRET: rootSecret,
    });

    const startedProxy = await startRunnerCtxProxy({
      kernelSockPath: kernelSock,
      actorId: 'root',
      actorKind: 'root',
      baseRuntimeEnv: { LEAF_ACTOR_ID: 'root' },
      env: hostEnv,
    });

    t.after(async () => {
      await startedProxy.close().catch(() => {});
      await admin.close().catch(() => {});
      await kernel.close().catch(() => {});
      try { db.close(); } catch { /* ignore */ }
    });

    await kernel.start();
    await admin.connect();

    await admin.request({
      op: 'actor.upsert',
      actor: { id: 'root', kind: 'root', name: 'Live Root', status: 'idle', workDir },
    });
    await admin.request({
      op: 'issue.create',
      issue: { id: 'I1', title: 'REAL LIVE WORKSPACE ISSUE', status: 'doing', priority: 1, assigneeId: 'root' },
    });

    // 1. Verify <world> capability menu on host advertises api default_model="openai/gpt-4.1" (from live policy + keys)
    const worldCtx = captureWorldRuntime({
      env: hostEnv,
      dbPath: liveDbPath,
      policyFilePath: livePolicyPath,
    });
    const worldSections = buildCapabilitySections(db.raw, worldCtx, { model: null, workDir }, 4, (v) => String(v ?? ''));
    const runtimesXml = worldSections.join('\n');
    assert.match(runtimesXml, /<runtime id="api"[^>]*default_model="openai\/gpt-4\.1"/);

    // 2. Verify host-turn-runtime-env (`buildToolRuntimeEnv` + `applyWorkerEnvHygiene`) and `sanitizeSandboxChildEnv`
    //    preserve the non-secret summary while stripping all secrets, keys, and internal base URLs.
    const toolEnv = buildToolRuntimeEnv({
      dbPath: liveDbPath,
      tracesDir,
      socketPath: kernelSock,
      actorId: 'root',
      actorKind: 'root',
      worktreeRoot: workDir,
      env: hostEnv,
    });
    assert.equal(toolEnv.LEAF_PROVIDER_KEYS_FILE, undefined);
    assert.ok(toolEnv.LEAF_API_PROVIDER_SUMMARY, 'buildToolRuntimeEnv must emit LEAF_API_PROVIDER_SUMMARY');
    assert.doesNotMatch(toolEnv.LEAF_API_PROVIDER_SUMMARY!, /sk-host-only|secret-relay\.internal|provider-keys\.json/);

    const hygieneEnv = applyWorkerEnvHygiene(hostEnv, { actorId: 'root' });
    assert.equal(hygieneEnv.LEAF_PROVIDER_KEYS_FILE, undefined);
    assert.ok(hygieneEnv.LEAF_API_PROVIDER_SUMMARY, 'applyWorkerEnvHygiene must emit LEAF_API_PROVIDER_SUMMARY');
    assert.doesNotMatch(hygieneEnv.LEAF_API_PROVIDER_SUMMARY!, /sk-host-only|secret-relay\.internal|provider-keys\.json/);

    // Simulate execd sanitizeSandboxChildEnv + strict bwrap/Seatbelt stripping LEAF_STATE_DB and LEAF_DATA_DIR
    const sandboxedChildEnv = sanitizeSandboxChildEnv(
      { HOME: decoyHome, PATH: process.env.PATH ?? '' },
      { ...toolEnv, LEAF_CTX_PROXY_SOCK: startedProxy.proxySocketPath! },
    );
    delete sandboxedChildEnv.LEAF_STATE_DB;
    delete sandboxedChildEnv.LEAF_DATA_DIR;
    delete sandboxedChildEnv.LEAF_ROOT_TOKEN;
    assert.equal(sandboxedChildEnv.LEAF_PROVIDER_KEYS_FILE, undefined);
    assert.equal(sandboxedChildEnv.LEAF_STATE_DB, undefined);
    assert.ok(sandboxedChildEnv.LEAF_API_PROVIDER_SUMMARY, 'LEAF_API_PROVIDER_SUMMARY must survive sanitizeSandboxChildEnv');

    // 3. Direct resolveDelegateTarget check without live policy: must resolve api:openai/gpt-6.2-sol (NOT bare "api")
    const strippedCtxEnv = loadCtxEnv(sandboxedChildEnv, workDir);
    assert.equal(strippedCtxEnv.stateDbPath, '');
    const directApiTarget = resolveDelegateTarget({
      requestedCli: 'api',
      runtimePolicy: { schemaVersion: 1 },
      ctxEnv: strippedCtxEnv,
    });
    assert.equal(directApiTarget.actorModel, 'api:openai/gpt-6.2-sol');
    assert.equal(directApiTarget.effectiveCli, 'api:openai/gpt-6.2-sol');

    // Custom provider with customBaseUrl must NOT fabricate an official model name
    const customTarget = resolveDelegateTarget({
      requestedCli: 'api:custom',
      runtimePolicy: { schemaVersion: 1 },
      ctxEnv: strippedCtxEnv,
    });
    assert.equal(customTarget.actorModel, 'api:custom');

    // 4. End-to-end `ctx delegate api` inside the exact sandboxed/proxied env:
    //    - Loads live policy via proxy `policy.get` (ignoring decoy ~/.leaf/policy.json)
    //    - Resolves `api:openai/gpt-4.1` matching `<world>`
    //    - Persists worker in live Kernel DB (0 writes to decoy DB)
    const delApiRes = await runCtxMain(
      ['delegate', 'api', 'Verify proxied api target', '--issue', 'I1', '--id', 'w-api-proxied', '--json'],
      { env: sandboxedChildEnv, cwd: workDir },
    );
    assert.equal(delApiRes.exitCode, 0, delApiRes.stderr);
    const delApiJson = JSON.parse(delApiRes.stdout) as { id: string; cli: string; effort?: string };
    assert.equal(delApiJson.id, 'w-api-proxied');
    assert.equal(delApiJson.cli, 'api:openai/gpt-4.1');
    assert.equal(delApiJson.effort, 'medium');

    const persistedWorker = await admin.request<{ id: string; model: string } | null>({
      op: 'actor.get',
      actorId: 'w-api-proxied',
    });
    assert.equal(persistedWorker?.model, 'api:openai/gpt-4.1');

    // 5. End-to-end `ctx delegate api` via startRunnerCtxProxy runtimeEnv (Native CLI / Delegate CLI path)
    //    when live policy has NO worker model override -> resolves openai/gpt-6.2-sol matching <world>
    await admin.request({
      op: 'policy.set',
      actorId: 'root',
      rootToken: mintRootToken('root', rootSecret),
      path: 'roleModels',
      value: null,
    });
    const hostWorldNoPolicy = buildCapabilitySections(
      db.raw,
      { ...captureWorldRuntime({ env: hostEnv, dbPath: liveDbPath }), policy: { schemaVersion: 1 } },
      { model: null, workDir },
      4,
      (v) => String(v ?? ''),
    ).join('\n');
    assert.match(hostWorldNoPolicy, /<runtime id="api"[^>]*default_model="openai\/gpt-6\.2-sol"/);

    const nativeProxyEnv = cleanCtxTestEnv({
      HOME: decoyHome,
      USERPROFILE: decoyHome,
      PATH: process.env.PATH ?? '',
      ...startedProxy.runtimeEnv,
      LEAF_ACTOR_ID: 'root',
    });
    delete nativeProxyEnv.LEAF_STATE_DB;
    delete nativeProxyEnv.LEAF_DATA_DIR;
    delete nativeProxyEnv.LEAF_PROVIDER_KEYS_FILE;

    const delApiNoPolicyRes = await runCtxMain(
      ['delegate', 'api', 'Verify default official model parity', '--issue', 'I1', '--id', 'w-api-default', '--json'],
      { env: nativeProxyEnv, cwd: workDir },
    );
    assert.equal(delApiNoPolicyRes.exitCode, 0, delApiNoPolicyRes.stderr);
    const delApiNoPolicyJson = JSON.parse(delApiNoPolicyRes.stdout) as { id: string; cli: string };
    assert.equal(delApiNoPolicyJson.cli, 'api:openai/gpt-6.2-sol');
  });

  it('aligns LEAF_OPENAI_KEYS and host settings.json activeProviderKind across applyWorkerEnvHygiene and blocks decoy synthetic CtxEnv fallback', () => {
    const rootDir = tmp.makeDir('hygiene-and-settings-');
    const decoyDir = path.join(rootDir, 'decoy-home-leaf');
    const liveDir = path.join(rootDir, 'live-data');
    fs.mkdirSync(liveDir, { recursive: true });
    const decoyDbPath = seedDecoyHomeDb(decoyDir, {
      issueTitle: 'WRONG PERSONAL HOME ISSUE',
      policyModel: 'codex/decoy-home-model',
      settingsProvider: 'gemini',
    });

    // Host configures Anthropic + OpenAI keys via stripped env vars and selects Anthropic in live settings.json
    fs.writeFileSync(
      path.join(liveDir, 'settings.json'),
      JSON.stringify({
        activeProviderKind: 'anthropic',
        'model.root': 'claude-opus-4-6',
      }),
      'utf8',
    );
    const liveDbPath = path.join(liveDir, 'state.db');
    const hostEnv: NodeJS.ProcessEnv = cleanCtxTestEnv({
      LEAF_STATE_DB: liveDbPath,
      LEAF_OPENAI_KEYS: 'sk-inline-openai-secret-1,sk-inline-openai-secret-2',
      LEAF_ANTHROPIC_KEYS: 'sk-inline-anthropic-secret-1',
    });

    const sanitized = applyWorkerEnvHygiene(hostEnv, { actorId: 'root' });
    assert.equal(sanitized.LEAF_OPENAI_KEYS, undefined);
    assert.equal(sanitized.LEAF_ANTHROPIC_KEYS, undefined);
    assert.ok(sanitized.LEAF_API_PROVIDER_SUMMARY);
    assert.doesNotMatch(sanitized.LEAF_API_PROVIDER_SUMMARY!, /sk-inline-/);

    // Simulate stripped LEAF_STATE_DB + synthetic CtxEnv pointing stateDbPath at decoy ~/.leaf/state.db while proxied:
    // resolveDelegateTarget MUST ignore decoy DB/settings and resolve host's Anthropic model from summary.
    delete sanitized.LEAF_STATE_DB;
    delete sanitized.LEAF_DATA_DIR;
    const proxiedSyntheticCtxEnv = {
      stateDbPath: decoyDbPath,
      tracesDir: path.join(decoyDir, 'traces'),
      socketPath: path.join(rootDir, 'p.sock'),
      hasCtxProxy: true,
      explicitStateDb: false,
      actorId: 'root',
      cwd: rootDir,
      rawEnv: { ...sanitized, LEAF_CTX_PROXY_SOCK: path.join(rootDir, 'p.sock') },
    };

    const target = resolveDelegateTarget({
      requestedCli: 'api',
      runtimePolicy: { schemaVersion: 1 },
      ctxEnv: proxiedSyntheticCtxEnv,
    });
    assert.equal(target.actorModel, 'api:anthropic/claude-opus-4-6');
    assert.equal(target.effectiveCli, 'api:anthropic/claude-opus-4-6');

    const openaiExplicit = resolveDelegateTarget({
      requestedCli: 'api:openai',
      runtimePolicy: { schemaVersion: 1 },
      ctxEnv: proxiedSyntheticCtxEnv,
    });
    assert.equal(openaiExplicit.actorModel, 'api:openai/gpt-6.2-sol');
  });
});

describe('ctx proxy routing under node --test', {
  skip: process.platform === 'win32' && '[PLATFORM_ONLY] requires POSIX Unix sockets',
}, () => {
  function isolatedEnv(dir: string) {
    return {
      NODE_TEST_CONTEXT: 'child-v8',
      LEAF_STATE_DB: path.join(dir, 'state.db'),
      LEAF_DATA_DIR: dir,
      LEAF_TRACES_DIR: path.join(dir, 'traces'),
      LEAF_KERNEL_SOCK: path.join(dir, 'kernel.sock'),
      LEAF_KERNEL_SOCKET: path.join(dir, 'kernel.sock'),
    };
  }

  it('keeps a live Runner proxy bound to the child instance despite an outer temporary kernel socket', async (t) => {
    // Keep both Runner socket formats within the POSIX sun_path budget.
    const dir = fs.mkdtempSync('/tmp/lf-px-env-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const outer = isolatedEnv(path.join(dir, 'outer'));
    fs.mkdirSync(outer.LEAF_DATA_DIR);
    const child = isolatedEnv(dir);
    for (const proxyDir of [undefined, path.join(dir, `leaf-cp-${process.getuid?.() ?? 'user'}`)]) {
      const runner = await startRunnerCtxProxy({
        kernelSockPath: child.LEAF_KERNEL_SOCK,
        actorId: 'worker',
        actorKind: 'worker',
        env: { ...child, TMPDIR: dir, LEAF_CTX_PROXY_DIR: proxyDir },
        baseRuntimeEnv: { LEAF_STATE_DB: child.LEAF_STATE_DB, LEAF_TRACES_DIR: child.LEAF_TRACES_DIR },
      });
      try {
        const proxy = runner.proxySocketPath;
        assert.ok(proxy);
        const env = { ...outer, ...runner.runtimeEnv };
        const routed = loadCtxEnv(env);
        assert.equal(routed.socketPath, proxy);
        assert.equal(routed.hasCtxProxy, true);
        assert.equal(routed.stateDbPath, child.LEAF_STATE_DB);
        assert.throws(
          () => loadCtxEnv(env, dir, { dataDir: outer.LEAF_DATA_DIR }),
          /Cannot use --data-dir inside an active capability-proxied Leaf session/,
        );

        // The same live socket is foreign to another instance, even with a matching TMPDIR.
        const foreign = loadCtxEnv({ ...outer, TMPDIR: dir, LEAF_CTX_PROXY_SOCK: proxy });
        assert.equal(foreign.socketPath, outer.LEAF_KERNEL_SOCK);
        assert.equal(foreign.hasCtxProxy, false);

        const alias = path.join(path.dirname(proxy), `cp-${'f'.repeat(32)}.sock`);
        fs.symlinkSync(proxy, alias);
        assert.equal(loadCtxEnv({ ...env, LEAF_CTX_PROXY_SOCK: alias }).socketPath, outer.LEAF_KERNEL_SOCK);

        const aliasDir = path.join(outer.LEAF_DATA_DIR, path.basename(path.dirname(proxy)));
        fs.symlinkSync(path.dirname(proxy), aliasDir);
        const aliasEnv = { ...outer, LEAF_CTX_PROXY_SOCK: path.join(aliasDir, path.basename(proxy)) };
        assert.equal(loadCtxEnv(aliasEnv).socketPath, outer.LEAF_KERNEL_SOCK);
      } finally {
        await runner.close();
      }
    }
  });

  it('rejects production kernel routing and keeps host proxies out of isolated tests', (t) => {
    const dir = fs.mkdtempSync('/tmp/lf-px-env-');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const isolated = isolatedEnv(dir);
    // Only resolve these strings. Never connect to a host endpoint.
    assert.throws(() => loadCtxEnv({ ...isolated, LEAF_KERNEL_SOCK: '/run/leaf/kernel.sock' }), /PROD_GUARD_BLOCKED/);
    const socket = `cp-${'a'.repeat(32)}.sock`;
    for (const proxy of [
      '/run/leaf/kernel.sock',
      `/run/leaf-ctx-proxy-1/${socket}`,
      `/var/run/leaf-node-ctx-proxy/${socket}`,
      `/tmp/leaf-ctx-proxy-1000/${socket}`,
      `/tmp/leaf-cp-1000/${socket}`,
    ]) {
      const env = { ...isolated, LEAF_CTX_PROXY_SOCK: proxy, LEAF_BG_PROXY_SOCK: proxy };
      const routed = loadCtxEnv(env);
      assert.equal(routed.socketPath, isolated.LEAF_KERNEL_SOCK);
      assert.equal(routed.hasCtxProxy, false);
      assert.equal(routed.rawEnv.LEAF_CTX_PROXY_SOCK, undefined);
      assert.equal(routed.rawEnv.LEAF_BG_PROXY_SOCK, undefined);
      assert.equal(loadCtxEnv(env, dir, { dataDir: dir }).socketPath, isolated.LEAF_KERNEL_SOCK);
      assert.equal(loadCtxEnv({ ...env, NODE_TEST_CONTEXT: undefined }).socketPath, proxy);
    }
  });
});

describe('ctx post and issue say idempotency across GC, --cc, and --waits', () => {
  type Delivery = { inboxSeq: number; targetActorId: string; deduplicated?: boolean };
  type Receipt = {
    posted: Delivery;
    posts: Delivery[];
    delivered: Delivery[];
    wait: { id: string; status: string };
    deduplicated?: boolean;
  };

  async function setup(t: TestContext) {
    const dir = makeTmpDir('idem-');
    const k = await startCtxKernel({
      dir,
      serverOptions: { groupCommitMs: 1 },
      actors: [
        { id: 'agent1', name: 'Master', kind: 'root', status: 'idle', workDir: dir },
        ...['w1', 'w2', 'w3'].map((id) => ({
          id,
          name: id,
          kind: 'worker',
          parentId: 'agent1',
          status: 'idle',
          workDir: dir,
        })),
      ],
    });
    t.after(async () => {
      await k.close();
      rmTmpDir(dir);
    });
    const run = (args: string[], env = k.envFor('agent1')) => runCtxMain([...args, '--json'], { cwd: dir, env });
    const ok = async (args: string[], env?: NodeJS.ProcessEnv): Promise<Receipt> => {
      const result = await run(args, env);
      assert.equal(result.exitCode, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const conflict = async (args: string[], env?: NodeJS.ProcessEnv) => {
      const result = await run(args, env);
      assert.notEqual(result.exitCode, 0, result.stdout);
      assert.match(result.stderr, /CONFLICT/);
    };
    const createIssue = () =>
      k.client.request({
        op: 'issue.create',
        issue: { id: 'I1', num: 1, title: 'Test', createdBy: 'agent1', assigneeId: 'w1' },
      });
    const drain = async (...seqs: number[]) => {
      const { drained } = await k.client.request<{ drained: number }>({ op: 'inbox.drain', seqs });
      assert.equal(drained, seqs.length);
    };
    return { ...k, sql: k.db.raw, run, ok, conflict, createIssue, drain };
  }

  function post(key: string, to = 'w1', body = 'old') {
    return ['post', '--to', to, '--idempotency-key', key, '-m', body];
  }

  function say(key: string, ...flags: string[]) {
    return ['issue', 'say', 'I1', '-m', 'comment', '--idempotency-key', key, ...flags];
  }

  function seqs(rows: Delivery[]) {
    return rows.map((row) => row.inboxSeq);
  }

  it('retries keep original inbox sequences and conflicts after both sync and consumed inbox GC', async (t) => {
    const { db, server, sql, ok, conflict, drain } = await setup(t);
    const a = await ok(post('a'));
    const b = await ok(post('b'));
    const multi = await ok(post('m', 'w1,w2'));
    const normal = await ok(['post', '--to', 'w1', '-m', 'normal']);
    const replaceable = await ok(['post', '--to', 'w1', '-m', 'replace', '--key', 'replaceable']);
    await drain(
      a.posted.inboxSeq,
      b.posted.inboxSeq,
      multi.posts[1].inboxSeq,
      normal.posted.inboxSeq,
      replaceable.posted.inboxSeq,
    );
    const verify = async () => {
      const replay = await ok(post('a'));
      assert.equal(replay.deduplicated, true);
      assert.equal(replay.posted.inboxSeq, a.posted.inboxSeq);
      await conflict(post('b', 'w1', 'new'));
      await conflict(post('a', 'w2'));
      const again = await ok(post('m', 'w1,w2'));
      assert.equal(again.deduplicated, true);
      assert.deepEqual(seqs(again.posts), seqs(multi.posts));
      await conflict(post('m', 'w1'));
      await conflict(post('m', 'w1,w3'));
    };
    await verify();
    const gc = await new RetentionGc(db).runCycle(
      (fn) => server.queue.enqueue((_db, tx) => fn(tx)),
      Date.now() + 15 * 86_400_000,
    );
    assert.ok(gc.syncActionsPruned > 0);
    assert.equal(
      sql.prepare('SELECT seq FROM inbox WHERE seq IN (?, ?)').get(normal.posted.inboxSeq, replaceable.posted.inboxSeq),
      undefined,
    );
    await verify();
    assert.deepEqual(
      sql
        .prepare("SELECT seq FROM inbox WHERE dedup_key='cmid:m' AND drained_at IS NULL")
        .all()
        .map((r) => r.seq),
      [multi.posts[0].inboxSeq],
    );
  });

  it('consuming just the first recipient cannot split a batch even while sync history survives', async (t) => {
    const { db, ok, drain, conflict } = await setup(t);
    const batch = await ok(post('multi', 'w1,w2'));
    await drain(batch.posts[0].inboxSeq);
    new RetentionGc(db, { consumedInboxRetentionMs: 1 }).pruneConsumedInboxInTx(Date.now() + 100);
    const replay = await ok(post('multi', 'w1,w2'));
    assert.deepEqual(seqs(replay.posts), seqs(batch.posts));
    assert.ok(replay.posts.every((p) => p.deduplicated));
    await conflict(post('multi', 'w2'));
  });

  it('reaping a drained recipient keeps the batch replayable without admitting new mail', async (t) => {
    const { db, sql, run, ok, conflict, drain } = await setup(t);
    const args = post('reap', 'w1,w2');
    const first = await ok(args);
    await drain(first.posts[1].inboxSeq);
    sql.prepare("UPDATE actors SET status='closed', updated_at=1 WHERE id='w2'").run();
    const result = new RetentionGc(db).reapIdleWorkersInTx(Date.now());
    assert.deepEqual(result.deletedWorkerIds, ['w2']);
    const replay = await ok(args);
    assert.equal(replay.deduplicated, true);
    assert.deepEqual(seqs(replay.posts), seqs(first.posts));
    await conflict(post('reap', 'w1'));
    await conflict(post('reap', 'w1,w2', 'different'));
    const invalid = await run(post('new', 'w1,w2'));
    assert.notEqual(invalid.exitCode, 0);
    assert.match(invalid.stderr, /actor not found/i);
    assert.equal(sql.prepare("SELECT 1 FROM inbox WHERE dedup_key='cmid:new'").get(), undefined);
  });

  it('compares explicit --cc sets even when participants and implicit targets overlap', async (t) => {
    const { sql, ok, conflict, createIssue } = await setup(t);
    await createIssue();
    const first = await ok(say('c', '--cc', 'w2'));
    assert.deepEqual(first.delivered.map((d) => d.targetActorId), ['w1', 'w2']);
    const replay = await ok(say('c', '--cc', 'w2'));
    assert.equal(replay.deduplicated, true);
    assert.deepEqual(seqs(replay.delivered), seqs(first.delivered));
    await conflict(say('c', '--cc', 'w3'));
    await conflict(say('c'));
    await ok(say('plain'));
    await conflict(say('plain', '--cc', 'w2'));
    assert.deepEqual(
      JSON.parse(String(sql.prepare("SELECT participants FROM issues WHERE id='I1'").get()!.participants)),
      ['w2'],
    );
    assert.equal(sql.prepare("SELECT 1 FROM inbox WHERE target_actor_id='w3'").get(), undefined);
    await ok(say('set', '--cc', 'w1,w2'));
    assert.equal((await ok(say('set', '--cc', 'w2,w1,w2'))).deduplicated, true);
    await conflict(say('set', '--cc', 'w1'));
  });

  it('adding --resolve cannot silently leave Q1 open, and replay only resolves the original requests', async (t) => {
    const { sql, ok, conflict, createIssue } = await setup(t);
    await createIssue();
    await ok(say('ask', '--needs-reply'));
    const base = say('rr', '--to', 'user');
    await ok(base);
    await conflict([...base, '--resolve', 'Q1']);
    const question = () =>
      sql.prepare("SELECT resolved_at, resolved_source_seq FROM owner_requests WHERE issue_id='I1' AND request_num=1").get()!;
    assert.equal(question().resolved_at, null);
    const resolve = say('rr2', '--to', 'user', '--resolve', 'Q1');
    const first = await ok(resolve);
    assert.equal(question().resolved_source_seq, first.delivered[0].inboxSeq);
    await ok(say('ask2', '--needs-reply'));
    const replay = await ok(resolve);
    assert.equal(replay.deduplicated, true);
    assert.deepEqual(seqs(replay.delivered), seqs(first.delivered));
    await conflict(say('rr2', '--to', 'user'));
    await conflict(say('rr2', '--to', 'user', '--resolve', 'Q2'));
    await conflict(say('rr2', '--to', 'user', '--resolve', 'Q1,Q2'));
    assert.equal(
      sql.prepare("SELECT resolved_at FROM owner_requests WHERE issue_id='I1' AND request_num=2").get()!.resolved_at,
      null,
    );
  });

  it('a multi-request resolution belongs to the primary, including when --cc adds a new participant', async (t) => {
    const { sql, ok, conflict, createIssue } = await setup(t);
    await createIssue();
    await ok(say('q1', '--needs-reply'));
    await ok(say('q2', '--needs-reply'));
    const base = say('combined', '--cc', 'w2');
    const args = [...base, '--resolve', 'Q1,Q2'];
    const first = await ok(args);
    assert.equal(first.delivered.length, 2);
    const replay = await ok(args);
    assert.equal(replay.deduplicated, true);
    assert.deepEqual(seqs(replay.delivered), seqs(first.delivered));
    await conflict([...base, '--resolve', 'Q1']);
    await conflict(say('combined', '--cc', 'w3', '--resolve', 'Q1,Q2'));
    assert.equal(
      sql.prepare('SELECT COUNT(*) AS n FROM owner_requests WHERE resolved_source_seq=?').get(first.delivered[0].inboxSeq)!.n,
      2,
    );
  });

  it('keyed relative --when is stable across time and rejects changes, additions, and omissions', async (t) => {
    const { sql, ok, conflict } = await setup(t);
    const args = [...post('t'), '--when', '3h'];
    const first = await ok(args);
    await delay(60);
    const replay = await ok(args);
    assert.equal(replay.deduplicated, true);
    assert.equal(replay.posted.inboxSeq, first.posted.inboxSeq);
    await conflict([...post('t'), '--when', '2m']);
    await conflict(post('t'));
    const second = await ok([...post('t2'), '--when', '2m']);
    const elapsed = (seq: number) =>
      Number(sql.prepare('SELECT deliver_at - created_at AS ms FROM inbox WHERE seq=?').get(seq)!.ms);
    assert.ok(Math.abs(elapsed(first.posted.inboxSeq) - 10_800_000) < 5000);
    assert.ok(Math.abs(elapsed(second.posted.inboxSeq) - 120_000) < 5000);
    await ok(post('immediate'));
    await conflict([...post('immediate'), '--when', '3h']);
  });

  it('changing or omitting --read cannot reuse an earlier receipt', async (t) => {
    const { ok, conflict, createIssue } = await setup(t);
    const args = [...post('urg'), '--read', 'next'];
    await ok(args);
    assert.equal((await ok(args)).deduplicated, true);
    await conflict([...post('urg'), '--read', 'now']);
    await conflict(post('urg'));
    await createIssue();
    const self = [...post('self', 'agent1'), '--kind', 'issue_say', '--ref', 'I1', '--read'];
    await ok([...self, 'now']);
    assert.equal((await ok([...self, 'now'])).deduplicated, true);
    await conflict([...self, 'next']);
  });

  it('worker proxy replays the requested --read and wait even if returnRead upgraded delivery', async (t) => {
    const { client, dir, sockPath, envFor, sql, ok, conflict, createIssue } = await setup(t);
    await createIssue();
    await client.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'w1',
        senderId: 'agent1',
        kind: 'delegate',
        refId: 'I1',
        payload: { goal: 'test', returnRead: 'now' },
      },
    });
    const proxy = createWorkerCapabilityProxy({
      upstreamSocketPath: sockPath,
      actorId: 'w1',
      actorKind: 'worker',
      parentId: 'agent1',
      socketDir: dir,
    });
    try {
      const env = envFor('w1', {
        LEAF_CTX_PROXY_SOCK: await proxy.start(),
        LEAF_STATE_DB: path.join(dir, 'missing.db'),
      });
      delete env.LEAF_KERNEL_SOCK;
      const args = [...post('report', 'parent'), '--waits', 'until:1h', '--read'];
      const first = await ok([...args, 'next'], env);
      assert.equal(sql.prepare('SELECT read_urgency FROM inbox WHERE seq=?').get(first.posted.inboxSeq)!.read_urgency, 'now');
      const replay = await ok([...args, 'next'], env);
      assert.equal(replay.deduplicated, true);
      assert.equal(replay.wait.id, first.wait.id);
      await conflict([...args, 'now'], env);
    } finally {
      await proxy.close();
    }
  });

  it('three relative --waits retries return one active wait with its original deadline', async (t) => {
    const { sql, ok } = await setup(t);
    const args = [...post('test'), '--waits', 'until:1h', '--next', 'recheck'];
    const first = await ok(args);
    const waits = () =>
      sql.prepare("SELECT id, until_at, next_hint FROM actor_waits WHERE actor_id='agent1' AND status='waiting'").all();
    const initial = waits();
    assert.equal(initial.length, 1);
    assert.equal(initial[0].id, first.wait.id);
    assert.equal(initial[0].next_hint, 'recheck');
    for (let i = 0; i < 2; i++) {
      await delay(60);
      const replay = await ok(args);
      assert.equal(replay.deduplicated, true);
      assert.equal(replay.posted.inboxSeq, first.posted.inboxSeq);
      assert.equal(replay.wait.id, first.wait.id);
      assert.equal(replay.wait.status, 'waiting');
    }
    assert.deepEqual(waits(), initial);
    const clock = [...post('clock'), '--waits', 'until:09:00'];
    const absolute = await ok(clock);
    assert.equal((await ok(clock)).wait.id, absolute.wait.id);
  });

  it('replay repairs a missing wait once, then respects cancellation and recipient reordering', async (t) => {
    const { sql, ok } = await setup(t);
    const args = post('repair', 'w1,w2');
    const first = await ok(args); // The initial process stopped after inbox.post.
    const repaired = await ok([...args, '--waits', 'until:1h']);
    assert.equal(repaired.deduplicated, true);
    assert.deepEqual(seqs(repaired.posts), seqs(first.posts));
    assert.equal(repaired.wait.status, 'waiting');
    await ok(['cancel', repaired.wait.id]);
    const replay = await ok([...post('repair', 'w2,w1'), '--waits', 'until:1h']);
    assert.equal(replay.wait.id, repaired.wait.id);
    assert.equal(replay.wait.status, 'cancelled');
    assert.equal(sql.prepare("SELECT 1 FROM actor_waits WHERE status='waiting'").get(), undefined);
  });
});
