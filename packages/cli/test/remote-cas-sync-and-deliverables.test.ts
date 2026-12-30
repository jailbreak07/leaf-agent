// Consolidated remote-cas transport, GitSync incremental bundles, deliverables writeback,
// and Git batch writeback safety contracts.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { GatewayServer } from '../../gateway/src/index.ts';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import {
  DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS,
  DELIVERABLE_CHUNK_BYTES,
  GIT_SYNC_FEATURE,
  LocalCasBlobStore,
  NodeCasPolicy,
  NodeWssClient,
  RuntimeDriverRegistry,
  SnapshotTooLargeError,
  applyWorkspaceAsync,
  captureGitWorkspaceBefore,
  classifyWorkspaceSymlink,
  collectGitWorkspaceChanges,
  computeSha256,
  createDefaultRuntimeDriverRegistry,
  hydrateGitSyncWorkspace,
  packageGitWorkspace,
  packageWorkspaceAsync,
  prepareWorkspaceApply,
  snapshotWorkspace,
  uploadWorkspaceChanges,
  type RuntimeCommandProbe,
  type RuntimeDriver,
  type TurnEvent,
  type TurnRequest,
} from '../../node/src/index.ts';
import { PolicyStore, managedReportWorkspace } from '../../platform/src/index.ts';
import { runFixtureTurn } from '../../runner/test/helpers/mock-turn.ts';
import { runTurnLoop } from '../../runner/src/runner-loop.ts';
import { BoundaryClient } from '../../runner/src/index.ts';
import { budgetBlock } from '../../store/src/index.ts';
import { InProcessKernelBridge } from '../src/in-process-bridge.ts';
import { runLeafNodeCli } from '../src/node-cli.ts';
import {
  RemoteCasTurnTransportAdapter,
  createDefaultRemoteCasTurnExecutor,
  startNodeDaemon,
  type RunningNodeDaemon,
} from '../src/node-daemon.ts';
import { startRunnerLoop } from '../src/runner-daemon.ts';
import { createDeferred, waitForCondition, waitForValue } from './helpers/async.ts';
import { git, initTempGitRepo } from './helpers/git.ts';
import { runCtx } from './helpers/stdio.ts';
import { makeFakeDriver } from './helpers/stubs.ts';


it('preserves parsed usage and redacted stderr from a cancelled remote CLI', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-remote-partial-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cas = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
  const inputManifestSha256 = cas.putSync(JSON.stringify({ prompt: 'test' })).sha256;
  fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'codex.exe' : 'codex'), '', { mode: 0o755 });
  const controller = new AbortController();
  const execute = createDefaultRemoteCasTurnExecutor({
    nodeId: 'peer', dataDir: path.join(dir, 'data'), capabilitiesConfigPath: false,
    env: { HOME: dir, PATH: dir },
    runCommand: async () => {
      controller.abort('cancelled by operator');
      return { exitCode: null, aborted: true,
        stdout: JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 110, output_tokens: 40 }, total_cost_usd: 0.15 }) + '\n{"partial":',
        stderr: 'x'.repeat(5000) + '\nlast error: Authorization: Bearer secret-token-should-not-appear' };
    },
  });
  const res = await execute({
    type: 'turn.assign', turnId: 'cancelled', leaseEpoch: 1, agentType: 'codex',
    ts: Date.now(), sandboxMode: 'full_access', inputManifestSha256, actionScope: 'test',
  }, { actorId: 'worker', sessionId: 'node:cancelled' }, controller.signal, cas);
  assert.equal(res.outcome, 'cancelled', res.error);
  assert.equal(res.telemetry?.usage?.costUsd, 0.15);
  assert.equal(res.telemetry?.usage?.outputTokens, 40);
  const doc = JSON.parse(cas.getSync(res.outputSha256!)!.data.toString());
  assert.equal(doc.phase, 'cancelled');
  assert.deepEqual(doc.usage, res.telemetry?.usage);
  assert.match(doc.stderr, /last error/);
  assert.doesNotMatch(doc.stderr, /secret-token-should-not-appear/);
  assert.ok(doc.stderr.length <= 4096);
});

it('prices real remote CLI results and failure diagnostics independently of host credentials and model order', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-remote-pricing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cas = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
  const inputManifestSha256 = cas.putSync(JSON.stringify({ prompt: 'test' })).sha256;
  const pricing = JSON.stringify({
    sonnet: { inputPerMillionCents: 123 },
    'gemini-a': { inputPerMillionCents: 600, cacheReadPerMillionCents: 0 },
    'gemini-b': { inputPerMillionCents: 200, cacheReadPerMillionCents: 0 },
  });
  let seq = 0;
  const run = async (agentType: string, output: object, ambient: NodeJS.ProcessEnv = {}, exitCode: number | null = 0) => {
    const turnId = 'test-' + ++seq;
    fs.writeFileSync(path.join(dir, agentType + (process.platform === 'win32' ? '.exe' : '')), '', { mode: 0o755 });
    const execute = createDefaultRemoteCasTurnExecutor({
      nodeId: 'peer', dataDir: path.join(dir, 'data'), capabilitiesConfigPath: false,
      env: { HOME: dir, PATH: dir, LEAF_MODE: 'server', LEAF_MODEL_PRICING_JSON: pricing, ...ambient },
      runCommand: async (_cmd, _args, opts) => {
        assert.equal(opts.env.ANTHROPIC_API_KEY, undefined);
        assert.equal(opts.env.ANTHROPIC_AUTH_TOKEN, undefined);
        assert.equal(opts.env.LEAF_MODEL_PRICING_JSON, undefined);
        const stdout = Array.isArray(output) ? output.map(o => JSON.stringify(o)).join('\n') : JSON.stringify(output);
        return { exitCode, stdout, stderr: '', timedOut: exitCode === null };
      },
    });
    const result = await execute({
      type: 'turn.assign', actorId: 'worker', issueId: 'I4944', turnId, leaseEpoch: 1, agentType,
      ts: Date.now(), sandboxMode: 'full_access', inputManifestSha256, actionScope: 'test',
    }, { actorId: 'worker', sessionId: 'node:pricing' }, t.signal, cas);
    assert.ok(result.outputSha256, result.error);
    const doc = JSON.parse(cas.getSync(result.outputSha256)!.data.toString());
    assert.equal(doc.turnId, turnId);
    assert.deepEqual(result.telemetry?.usage, doc.usage);
    return { outcome: result.outcome, model: doc.model, usage: doc.usage, estimate: doc.subscriptionEstimatedCents };
  };
  const polluted = { ANTHROPIC_API_KEY: 'ambient', ANTHROPIC_AUTH_TOKEN: 'ambient' };
  const claude = { type: 'result', model: 'sonnet', result: 'ok', usage: { input_tokens: 1_000_000 } };
  for (const ambient of [{}, polluted]) {
    for (const is_error of [false, true]) {
      const quote = await run('claude', { ...claude, is_error, total_cost_usd: 0.18 }, ambient);
      assert.deepEqual(quote, { outcome: is_error ? 'error' : 'ok', model: 'sonnet', estimate: 18,
        usage: { inputTokens: 1_000_000, outputTokens: 0, inputTokensIncludesCache: false } });
    }
    assert.equal((await run('claude', claude, ambient)).estimate, 123);
  }
  const billed = await run('codex', { type: 'turn.failed', total_cost_usd: 0.004 }, {}, 1);
  assert.equal(billed.outcome, 'error');
  assert.equal(billed.usage.costUsd, 0.004);
  assert.equal(billed.estimate, undefined);

  const partial = await run('claude', [
    { type: 'assistant', message: { id: 'msg', usage: { input_tokens: 120, output_tokens: 1 } } },
    { type: 'assistant', message: { id: 'msg', usage: { input_tokens: 120, output_tokens: 8 } } },
    { type: 'assistant', parent_tool_use_id: 'child', message: { id: 'msg', usage: { input_tokens: 700, output_tokens: 3 } } },
  ], {}, null);
  assert.equal(partial.outcome, 'error');
  assert.deepEqual(partial.usage, { inputTokens: 820, outputTokens: 11, contextTokens: 120 });

  // A resumed AGY failure advances the same cumulative watermark as a success.
  for (const n of [1, 2, 3]) {
    const agy = await run('agy', { event: 'result', result: {
      conversation_id: 'same-session', status: n === 2 ? 'failed' : 'ok', response: 'reply',
      usage: { inputTokens: n * 100 }, total_cost_usd: n * 0.1,
    } });
    assert.equal(agy.outcome, n === 2 ? 'error' : 'ok');
    assert.equal(agy.usage.inputTokens, 100);
    assert.equal(agy.usage.costUsd, 0.1);
  }
  const interrupted = await run('agy', [
    { event: 'step_update', step_update: { usage: { input_tokens: 40, cost_usd: 0.04 } } },
  ], {}, null);
  assert.equal(interrupted.outcome, 'error');
  assert.equal(interrupted.usage.inputTokens, 40);
  assert.equal(interrupted.usage.costUsd, 0.04);
  const resumed = await run('agy', { event: 'result', result: {
    conversation_id: 'same-session', status: 'ok', response: 'reply',
    usage: { inputTokens: 400 }, total_cost_usd: 0.4,
  } });
  assert.equal(resumed.usage.inputTokens, 60);
  assert.equal(resumed.usage.costUsd, 0.06);

  const a = { tokens: { prompt: 1000, cached: 500 } }, b = { tokens: { prompt: 1000 } };
  const models = { 'gemini-a': a, 'gemini-b': b };
  const first = await run('gemini', { response: 'ok', stats: { models } });
  const second = await run('gemini', { response: 'ok', stats: { models: { 'gemini-b': b, 'gemini-a': a } } });
  assert.deepEqual(first, second);
  assert.equal(first.estimate, 1); // 0.3 + 0.2 cents, rounded only once.
  assert.deepEqual(first.usage, { inputTokens: 2000, outputTokens: 0, cacheReadTokens: 500, inputTokensIncludesCache: true });
  assert.deepEqual(await run('gemini', { error: { message: 'failed' }, stats: { models } }), { ...first, outcome: 'error' });
  assert.equal((await run('gemini', { response: 'ok', stats: { models: { 'gemini-a': a } } })).estimate, 0);
});

describe('remote-cas default executeRemoteTurn + DB dispatch + Gateway cancelTurn E2E', () => {
  for (const failure of ['model error', 'total output limit', 'single file limit']) {
    it(`replays a complete non-Git manifest after ${failure} and returns identical new files`, async t => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-retry-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const host = path.join(dir, 'host');
      fs.mkdirSync(host);
      fs.writeFileSync(path.join(host, 'main.cjs'), 'console.log(0)');
      const cas = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
      const store = { cas, excluded: [] };
      const actorId = 'worker-retry', nodeId = 'peer-retry';
      const run = (cwd: string) => execFileSync(process.execPath, ['main.cjs'], { cwd, encoding: 'utf8' }).trim();
      const attempts: string[] = [];
      const execute = createDefaultRemoteCasTurnExecutor({
        nodeId, dataDir: path.join(dir, 'peer'), capabilitiesConfigPath: false, env: {},
        runtimeDrivers: new RuntimeDriverRegistry([makeFakeDriver('codex', async function* ({ cwd }) {
          assert.ok(cwd);
          attempts.push(cwd);
          assert.equal(fs.readFileSync(path.join(cwd, 'main.cjs'), 'utf8'), 'console.log(0)');
          fs.writeFileSync(path.join(cwd, 'main.cjs'), "console.log(require('./feature.cjs'))");
          fs.writeFileSync(path.join(cwd, 'feature.cjs'), 'module.exports = 42');
          if (attempts.length === 1) {
            if (failure === 'model error') {
              yield { type: 'error', code: 'MODEL_ERROR', message: 'failed', timestamp: Date.now() };
              return;
            }
            const sizes = failure === 'single file limit' ? [33] : [17, 17];
            for (const [i, mib] of sizes.entries()) {
              const file = path.join(cwd, `extra-${i}.bin`);
              fs.writeFileSync(file, '');
              fs.truncateSync(file, mib * 1024 * 1024);
            }
          }
          yield { type: 'completed', runtimeId: 'codex', text: run(cwd), latencyMs: 1, timestamp: Date.now() };
        })]),
      });
      const dispatch = async (turnId: string) => {
        const pkg = await packageWorkspaceAsync(store, host);
        assert.ok(pkg && !pkg.workspaceTruncation.truncated);
        const manifest = (await cas.put(JSON.stringify({ prompt: 'Implement feature', files: pkg.files }))).sha256;
        const result = await execute({
          type: 'turn.assign', actorId, issueId: 'I4728', turnId, leaseEpoch: 1, agentType: 'codex',
          ts: Date.now(), sandboxMode: 'workspace_write', inputManifestSha256: manifest, actionScope: 'test',
        }, { actorId, sessionId: 'node:retry' }, t.signal, cas, { deferUpload: true });
        return { result, binding: { ...pkg.binding, manifest } };
      };
      const first = await dispatch('first');
      assert.equal(first.result.outcome, 'error');
      assert.match(first.result.error!, failure === 'model error' ? /MODEL_ERROR/ : /remote_cas_snapshot_too_large/);
      const { result, binding } = await dispatch('retry');
      assert.equal(result.outcome, 'ok', result.error);
      assert.equal(attempts.length, 2);
      assert.equal(attempts[1], attempts[0]);
      const output = JSON.parse(cas.getSync(result.outputSha256!)!.data.toString());
      assert.equal(output.text, '42');
      await applyWorkspaceAsync(store, binding, {
        actorId, nodeId, turnId: 'retry', completedAt: Date.now(), outcome: 'ok', outputSha256: result.outputSha256,
      });
      assert.deepEqual(fs.readdirSync(host).sort(), ['feature.cjs', 'main.cjs']);
      assert.equal(run(host), '42');
    });
  }

  it('pairs a one-slot node, syncs the bound workspace with a plain delegate goal and keeps constrained rows pending offline', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-ctrl-'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-peer-'));
    const paths = {
      dbPath: path.join(dir, 'state.db'), tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'k.sock'), policyFilePath: path.join(dir, 'policy.json'),
    };
    fs.mkdirSync(paths.tracesDir);
    const env = { HOME: dir, LEAF_MODE: 'local', LEAF_MODEL_PROVIDER: 'mock' };
    new PolicyStore({ policyFilePath: paths.policyFilePath, env }).update(
      { runtimePolicy: { nodeDispatch: { mode: 'active', fallbackDelayMs: 100 } } }, { actorId: 'root' },
    );
    const db = openKernelDb(paths.dbPath);
    const kernel = new KernelServer(db, { ...paths, groupCommitMs: 1, env, authToken: null });
    await kernel.start();
    const logs: Record<string, unknown>[] = [];
    const gateway = new GatewayServer({
      ...paths, stateDbPath: paths.dbPath, host: '127.0.0.1', port: 0, buildId: 'paired-test',
      requireAuth: false, autoDiscoverPlugins: false, env, nodeTokens: { local: 'test-local' },
      nodeTurnDispatcher: { tickMs: 25, syncPollMs: 20, log: entry => logs.push(entry) },
    });
    const addr = await gateway.start();
    const client = new BoundaryClient(paths.socketPath, { env, authToken: null });
    await client.connect();
    let local: RunningNodeDaemon | undefined;
    let peer: RunningNodeDaemon | undefined;
    let runner: Awaited<ReturnType<typeof startRunnerLoop>> | undefined;
    const workspace = path.join(dir, 'project');
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(workspace, 'PROJECT.txt'), 'host input');
    fs.writeFileSync(path.join(workspace, 'old.txt'), 'obsolete');
    const posix = process.platform !== 'win32';
    const script = '#!/bin/sh\n';
    if (posix) {
      for (const name of ['run.sh', 'fix.sh']) {
        fs.writeFileSync(path.join(workspace, name), script);
        fs.chmodSync(path.join(workspace, name), name === 'run.sh' ? 0o755 : 0o644);
      }
    }
    fs.writeFileSync(path.join(workspace, 'large'), '');
    fs.truncateSync(path.join(workspace, 'large'), 25 * 1024 * 1024);
    fs.mkdirSync(path.join(workspace, 'dist'));
    fs.writeFileSync(path.join(workspace, 'dist/bundle'), 'host build');
    for (const ignored of ['.git', 'node_modules']) {
      fs.mkdirSync(path.join(workspace, ignored));
      fs.writeFileSync(path.join(workspace, ignored, 'private'), 'skip');
    }
    fs.symlinkSync(dir, path.join(workspace, 'outside'), 'junction');
    const prompts: string[] = [];
    const attempts: string[] = [];
    const post = async (actor: string, payload: Record<string, unknown>) => {
      await client.request({ op: 'actor.upsert', actor: {
        id: actor, kind: 'worker', name: actor, status: 'idle', ...(actor === 'plain' ? {} : { model: 'codex-cli/gpt-5' }), workDir: workspace,
      } });
      const res = await client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: {
        targetActorId: actor, senderId: 'root', kind: 'delegate', refId: 'I3519', readUrgency: 'now', payload,
      } });
      return res.inboxSeq;
    };
    const drained = (seq: number) => db.raw.prepare('SELECT drained_at FROM inbox WHERE seq=?').get(seq)?.drained_at;
    try {
      await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: dir } });
      await client.request({ op: 'issue.create', issue: { id: 'I3519', num: 3519, title: 'Remote', status: 'doing', assigneeId: 'root' } });
      const base = `http://127.0.0.1:${addr.port}`;
      const cli = async (args: string[]) => {
        let stdout = '', stderr = '';
        const code = await runLeafNodeCli([...args, '--url', base, '--json'], {
          env: { HOME: dataDir }, stdout: (s) => { stdout += s; }, stderr: (s) => { stderr += s; },
        });
        assert.equal(code, 0, stderr);
        return JSON.parse(stdout);
      };
      const minted = await cli(['pair-code', '--label', 'peer']);
      await cli(['pair', '--code', minted.code, '--node-id', 'peer', '--data-dir', dataDir]);
      fs.writeFileSync(path.join(dataDir, 'node-capabilities.json'), JSON.stringify({
        schemaVersion: 1, updatedAt: Date.now(), manifestRev: 1, maxConcurrency: 1,
        tiers: { tier1Safe: true, tier2LocalCredentials: false, tier3PrimaryBrowser: false, tier4DesktopControl: false },
        enabledCapabilities: ['git:repos'],
        summary: { codingClis: [], localModels: [], desktopCapabilities: [] },
      }), { mode: 0o600 });
      const runtimes = (slots: number) => [{
        agentType: 'codex', maxConcurrency: slots, availableConcurrency: slots, health: 'healthy' as const,
      }];
      local = await startNodeDaemon({
        ...paths, nodeId: 'local', token: 'test-local', mode: 'local', placement: 'server',
        url: `ws://127.0.0.1:${addr.port}/ws/node`, runtimes: runtimes(4), explicitAgents: true,
        env, emitLogs: false, runTurn: (cfg) => { attempts.push(cfg.actorId); return runFixtureTurn(cfg); },
      });
      const execution = t.mock.method(RemoteCasTurnTransportAdapter.prototype, 'executeTurn');
      peer = await startNodeDaemon({
        mode: 'remote-cas', dataDir, placement: 'desktop', env: { HOME: dataDir },
        runtimes: runtimes(1), explicitAgents: true, emitLogs: false, capabilities: ['git:repos'],
        remoteTurnRuntimeDrivers: new RuntimeDriverRegistry([makeFakeDriver('codex', async function* (req) {
          assert.ok(req.cwd?.startsWith(path.join(dataDir, 'remote-workspaces')));
          assert.deepEqual(req.capabilityMount?.capabilities, ['git:repos']);
          assert.equal(req.sandboxMode, 'full_access');
          if (req.prompt.endsWith('conflict')) {
            fs.writeFileSync(path.join(workspace, 'PROJECT.txt'), 'host edit');
            fs.writeFileSync(path.join(req.cwd!, 'PROJECT.txt'), 'peer edit');
            yield { type: 'completed', runtimeId: 'codex', text: 'peer done', latencyMs: 1, timestamp: Date.now() };
            return;
          }
          if (req.prompt.includes('worktree-task')) {
            assert.match(req.prompt, /owner-redline/);
            assert.doesNotMatch(req.prompt, /private-note/);
            assert.match(req.prompt, /custom-rule/);
            const files = [...req.prompt.matchAll(/^\[(?:image|file): .*?\] \((.*)\)$/gm)].map(m => m[1]!);
            assert.deepEqual(files.map(f => fs.readFileSync(f, 'utf8')), ['image bytes', 'file bytes']);
            fs.writeFileSync(path.join(req.cwd!, 'result.txt'), 'remote result');
            fs.unlinkSync(path.join(req.cwd!, 'README.md'));
            await git(req.cwd!, ['add', '-A']);
            await git(req.cwd!, ['-c', 'user.name=Peer', '-c', 'user.email=peer@localhost', 'commit', '-m', 'peer edit']);
            yield { type: 'completed', runtimeId: 'codex', text: 'worktree done', latencyMs: 1, timestamp: Date.now() };
            return;
          }
          assert.deepEqual(fs.readdirSync(req.cwd!).sort(), ['PROJECT.txt', 'old.txt', ...(posix ? ['fix.sh', 'run.sh'] : [])].sort());
          if (posix) {
            assert.equal(fs.statSync(path.join(req.cwd!, 'run.sh')).mode & 0o777, 0o755);
            assert.equal(fs.statSync(path.join(req.cwd!, 'fix.sh')).mode & 0o111, 0);
            fs.chmodSync(path.join(req.cwd!, 'fix.sh'), 0o755);
            fs.writeFileSync(path.join(req.cwd!, 'new.sh'), script);
            fs.chmodSync(path.join(req.cwd!, 'new.sh'), 0o755);
          }
          assert.equal(fs.readFileSync(path.join(req.cwd!, 'PROJECT.txt'), 'utf8'), 'host input');
          fs.writeFileSync(path.join(req.cwd!, 'PROJECT.txt'), 'updated');
          fs.writeFileSync(path.join(req.cwd!, 'RESULT.txt'), 'exact result\n');
          fs.unlinkSync(path.join(req.cwd!, 'old.txt'));
          fs.mkdirSync(path.join(req.cwd!, 'dist'));
          fs.writeFileSync(path.join(req.cwd!, 'dist/bundle'), 'rebuild');
          fs.writeFileSync(path.join(req.cwd!, 'fix.txt'), 'ok');
          prompts.push(req.prompt);
          yield { type: 'completed', runtimeId: 'codex', text: 'done', latencyMs: 17, timestamp: Date.now(),
            model: 'gpt-5', usage: { inputTokens: 120, outputTokens: 16, contextTokens: 71, cacheReadTokens: 40,
              inputTokensIncludesCache: true, costUsd: 0.125 } };
        })]),
      });
      assert.equal(gateway.nodeBridge.getNode('local')?.runtimes[0]?.availableConcurrency, 4);
      assert.equal(gateway.nodeBridge.getNode('peer')?.runtimes[0]?.availableConcurrency, 1);
      assert.deepEqual(gateway.nodeBridge.getNode('peer')?.capabilityManifest?.turnCapabilities, { codex: ['git:repos'] });
      const goal = '  验证完整正文 🛠️\nmarker-' + crypto.randomUUID() + '\n';
      const seq = await post('online', { goal, requiredCapabilities: ['git:repos'] });
      await waitForCondition(() => drained(seq) != null);
      const reports = (sender: string) => db.raw.prepare(
        "SELECT payload FROM inbox WHERE target_actor_id='root' AND sender_id=? AND kind='message' AND read_urgency='now'",
      ).all(sender).map(row => JSON.parse(String(row.payload)).body);
      const onlineReports = reports('online');
      assert.equal(onlineReports.length, 1);
      assert.match(onlineReports[0]!, /^done\n\n⚠️ 远端工作区同步告警：/);
      assert.match(onlineReports[0]!, /outside/);
      assert.match(onlineReports[0]!, /省略 2 个文件/);
      const reply = db.raw.prepare("SELECT cost_cents, meta FROM messages_meta WHERE actor_id='online' AND role='assistant'").get()!;
      assert.equal(reply.cost_cents, 13);
      assert.equal(db.raw.prepare("SELECT spent_cents FROM actors WHERE id='online'").get()?.spent_cents, 13);
      const meta = JSON.parse(String(reply.meta));
      assert.equal(meta.model, 'gpt-5');
      assert.equal(meta.durationMs, 17);
      assert.equal(meta.usage.inputTokens, 120);
      assert.equal(meta.usage.outputTokens, 16);
      assert.equal(meta.usage.contextTokens, 71);
      assert.equal(meta.contextTokens, 71);
      const diagnostics = await client.request<{
        selfAudit: { invariants: { checks: { law: string; status: string }[] } };
      }>({ op: 'system.diagnostics', actorId: 'root', probeGateway: false, probeExecd: false });
      const conservation = diagnostics.selfAudit.invariants.checks.find(c => c.law === 'telemetry_conservation');
      assert.equal(conservation?.status, 'ok');
      const spend = await (await fetch(base + '/api/monitor/spend')).json();
      assert.equal(spend.billedCostCents, 12.5);
      assert.equal(spend.promptTokens, 120);
      assert.equal(spend.cacheReadTokens, 40);
      assert.equal(budgetBlock(db.raw, { dailyBudgetCents: 13 }), null);
      assert.match(budgetBlock(db.raw, { dailyBudgetCents: 12 })!, /每日/);
      assert.match(budgetBlock(db.raw, { monthlyBudgetCents: 12 })!, /每月/);
      const conversation = async (actor: string) => {
        const response = await fetch(base + '/api/agents/' + actor + '/rounds');
        assert.equal(response.status, 200);
        const { rounds }: { rounds: { trigger: { messages: { from: string; text: string }[] } }[] } = await response.json();
        return rounds.flatMap(round => round.trigger.messages);
      };
      const messages = await conversation('online');
      assert.equal(messages.length, 2);
      assert.ok(messages.some(m => m.from === 'root' && m.text === goal));
      const onlineMessage = messages.find(m => m.from === 'online');
      assert.ok(onlineMessage);
      assert.match(onlineMessage.text, /^done\n\n⚠️ 远端工作区同步告警：/);
      const summaries = db.raw.prepare("SELECT role, summary FROM messages_meta WHERE actor_id='online' ORDER BY rowid")
        .all().map(row => [String(row.role), String(row.summary)]);
      assert.equal(summaries[0]?.[0], 'user');
      assert.equal(summaries[0]?.[1], goal);
      assert.equal(summaries[1]?.[0], 'assistant');
      assert.match(summaries[1]?.[1] ?? '', /^done\n\n⚠️ 远端工作区同步告警：/);
      assert.equal(db.raw.prepare("SELECT status FROM actors WHERE id='online'").get()?.status, 'idle');
      assert.equal(prompts.length, 1);
      assert.ok(prompts[0]!.endsWith(goal));
      if (posix) {
        for (const name of ['run.sh', 'fix.sh', 'new.sh']) {
          assert.ok(fs.statSync(path.join(workspace, name)).mode & 0o100, name);
        }
      }
      const workspaceTruncation = {
        truncated: true, omittedFiles: 2, reason: 'unsafe_entries', includedFiles: posix ? 4 : 2,
        includedBytes: 18 + (posix ? 2 * script.length : 0),
      };
      const skippedSymlink = classifyWorkspaceSymlink(path.join(workspace, 'outside'), 'outside', workspace);
      const workspaceWarning = 'remote_cas_workspace_partial: skipped 1 symbolic link(s) while creating the regular-file snapshot';
      const completed = await execution.mock.calls[0]!.result;
      assert.equal(completed?.telemetry?.usage?.contextTokens, meta.usage.contextTokens);
      const frame = execution.mock.calls[0]!.arguments[0];
      assert.deepEqual(frame.workspaceTruncation, workspaceTruncation);
      assert.equal(frame.timeoutMs, DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS);
      const [online] = gateway.listNodeTurnResults({ actorId: 'online' });
      assert.ok(online);
      assert.deepEqual(online.workspaceTruncation, workspaceTruncation);
      assert.equal(online.workspaceBinding, undefined);
      const warning = logs.find(e => e.event === 'gateway.node_turn_dispatcher.remote_workspace_truncated');
      assert.equal(warning?.level, 'warn');
      assert.equal(warning?.turnId, online.turnId);
      assert.deepEqual(warning?.workspaceTruncation, workspaceTruncation);
      const file = (path: string, data: string, executable = false) =>
        ({ path, sha256: computeSha256(data), ...(posix ? { executable } : {}) });
      const truncationTagIdx = prompts[0]!.indexOf('\n\n<workspace-truncation>\n');
      assert.ok(truncationTagIdx > 0, 'truncated workspace must inject <workspace-truncation> notice into model prompt');
      assert.match(
        prompts[0]!,
        /<workspace-truncation>[\s\S]*truncated[\s\S]*omittedFiles=2[\s\S]*reason=unsafe_entries[\s\S]*<\/workspace-truncation>/,
      );
      const systemPrompt = prompts[0]!.slice(0, truncationTagIdx);
      assert.match(systemPrompt, /<product-context>/);
      assert.ok(frame.inputManifestSha256);
      const input = new LocalCasBlobStore({ rootDir: paths.tracesDir }).getSync(frame.inputManifestSha256);
      assert.ok(input, `missing dispatched manifest ${frame.inputManifestSha256}`);
      const expectedManifest = {
        prompt: goal, timeoutMs: DEFAULT_REMOTE_NODE_TURN_TIMEOUT_MS, systemPrompt,
        files: [
          file('PROJECT.txt', 'host input'),
          ...(posix ? [file('fix.sh', script)] : []),
          file('old.txt', 'obsolete'),
          ...(posix ? [file('run.sh', script, true)] : []),
        ],
        resumeSession: false, workspaceTruncation, workspaceWarning, skippedSymlinks: [skippedSymlink],
      };
      assert.deepEqual(JSON.parse(input.data.toString('utf8')), expectedManifest);
      assert.deepEqual(input.data, Buffer.from(JSON.stringify(expectedManifest)));
      assert.equal(fs.readFileSync(path.join(workspace, 'RESULT.txt'), 'utf8'), 'exact result\n');
      assert.equal(fs.readFileSync(path.join(workspace, 'PROJECT.txt'), 'utf8'), 'updated');
      assert.equal(fs.existsSync(path.join(workspace, 'old.txt')), false);
      assert.equal(fs.readFileSync(path.join(workspace, 'dist/bundle'), 'utf8'), 'host build');
      assert.equal(fs.readFileSync(path.join(workspace, 'fix.txt'), 'utf8'), 'ok');
      assert.equal(fs.readFileSync(path.join(workspace, '.git/private'), 'utf8'), 'skip');
      const repo = path.join(dir, 'repo');
      const wt = path.join(dir, 'worktrees', 'child');
      const branch = 'leaf/child/head';
      await initTempGitRepo(repo);
      await git(repo, ['worktree', 'add', '-b', branch, wt]);
      await client.request({ op: 'actor.upsert', actor: {
        id: 'child', kind: 'worker', name: 'child', parentId: 'root', status: 'idle', model: 'codex-cli/gpt-5',
        workspace: { kind: 'worktree', root: wt, branch, repo, id: 'child', writeScope: ['.'] },
      } });
      db.raw.exec(`INSERT INTO messages_meta(id,actor_id,role,kind,summary,created_at,meta) VALUES
        ('rule','root','system','note','owner-redline',1,'{"systemPin":true,"scope":"worker","topic":"policy","content":"owner-redline"}'),
        ('hidden','root','system','note','private-note',1,'{"systemPin":true,"scope":"actor:other","topic":"policy","content":"private-note"}')`);
      const image = 'a'.repeat(64);
      for (const [sub, name, bytes] of [['images', image + '.png', 'image bytes'], ['files', 'doc.txt', 'file bytes']] as const) {
        fs.mkdirSync(path.join(dir, 'uploads', sub), { recursive: true });
        fs.writeFileSync(path.join(dir, 'uploads', sub, name), bytes);
      }
      const child = await client.request<{ inboxSeq: number }>({ op: 'inbox.post', message: {
        targetActorId: 'child', senderId: 'root', kind: 'delegate', refId: 'I3519', readUrgency: 'now',
        payload: { goal: 'worktree-task', requiredCapabilities: ['git:repos'], systemPrompt: 'custom-rule',
          images: [{ url: '/api/images/' + image }], files: ['/api/files/doc'] },
      } });
      await waitForCondition(() => reports('child').length > 0);
      assert.deepEqual(reports('child'), ['worktree done']);
      assert.ok(drained(child.inboxSeq));
      assert.equal(await git(wt, ['status', '--porcelain']), '');
      assert.equal(await git(wt, ['rev-list', '--count', 'main..HEAD']), '1');
      await git(repo, ['merge', '--ff-only', branch]);
      assert.equal(fs.readFileSync(path.join(repo, 'result.txt'), 'utf8'), 'remote result');
      assert.equal(fs.existsSync(path.join(repo, 'README.md')), false);
      const conflict = await post('conflict', { goal: 'conflict', requiredCapabilities: ['git:repos'] });
      await waitForCondition(() => reports('conflict').length === 1);
      assert.match(reports('conflict')[0], /remote_cas_workspace_conflict:PROJECT.txt/);
      assert.equal(fs.readFileSync(path.join(workspace, 'PROJECT.txt'), 'utf8'), 'host edit');
      assert.equal(drained(conflict), null);
      assert.ok((await conversation('conflict')).some(m => m.from === 'conflict' && m.text === reports('conflict')[0]));
      const empty = await post('empty', { requiredCapabilities: ['git:repos'] });
      await waitForCondition(() => gateway.nodeTurnDispatcher.getMetrics().lastError === 'remote_cas_missing_prompt');
      assert.equal(drained(empty), null);
      await waitForCondition(() => reports('empty').length === 1);
      assert.match(reports('empty')[0], /remote_cas_missing_prompt/);
      assert.equal(db.raw.prepare("SELECT status FROM actors WHERE id='empty'").get()?.status, 'held');
      await peer.stop('offline');
      peer = undefined;
      await waitForCondition(() => !gateway.nodeBridge.getNode('peer')?.connected);
      const offline = await post('offline', { goal, required_capabilities: ['git:repos'] });
      await new Promise((resolve) => setTimeout(resolve, 250));
      assert.equal(drained(offline), null);
      await local.stop('test_runner_fallback');
      local = undefined;
      const fallbacks: unknown[] = [];
      runner = await startRunnerLoop({
        ...paths, runnerId: 'standby', autoDispatch: true, pollMs: 20, fallbackDelayMs: 100, env, emitLogs: false,
        onEvent: (ev) => { if (ev.event === 'runner.node_fallback_claim') fallbacks.push(ev.actorId); },
        provider: { kind: 'mock', async generate() { return { text: 'done', toolCalls: [], stopReason: 'stop',
          usage: { inputTokens: 1, outputTokens: 1, costCents: 0 } }; } },
        runTurn: (cfg) => { attempts.push(cfg.actorId); return runFixtureTurn(cfg); },
      });
      const plain = await post('plain', { goal: 'control' });
      await waitForCondition(() => drained(plain) != null);
      await waitForCondition(() => attempts.includes('root'));
      assert.deepEqual(fallbacks.filter(id => id !== 'root'), ['plain']);
      assert.deepEqual(attempts.filter(id => id !== 'root'), ['plain']);
      assert.equal(drained(offline), null);
      assert.equal(drained(empty), null);
      assert.equal(prompts.length, 1);
      assert.ok(prompts[0]!.endsWith(goal));
    } finally {
      await runner?.stop('cleanup');
      await peer?.stop('cleanup');
      await local?.stop('cleanup');
      await client.close();
      await gateway.close();
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  for (const [platform, arch, rejectUpload, sandboxMode] of [
    ['darwin', 'arm64', false, 'workspace_write'],
    ['win32', 'x64', false, 'workspace_write'],
    ['win32', 'x64', false, 'full_access'],
    ['darwin', 'arm64', true, 'workspace_write'],
  ] as const) it(rejectUpload
    ? 'keeps the inbox pending when Gateway rejects an artifact PUT'
    : platform + ' ' + sandboxMode + ' returns binary deliverables and workspace changes through the turn and CAS endpoints', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3519-rcas-e2e-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    const policyFilePath = path.join(dir, 'policy.json');
    const nodeDataDir = path.join(dir, 'remote-node-data');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(nodeDataDir, { recursive: true });

    const nodeSecret = 'tok-remote-cas-e2e';
    const policyStore = new PolicyStore({ policyFilePath, env: {} });
    policyStore.update(
      { runtimePolicy: { nodeDispatch: { mode: 'active', fallbackDelayMs: 5_000 } } },
      { actorId: 'root' },
    );

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      policyFilePath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      env: {},
      authToken: null,
    });
    await kernel.start();

    const gateway = new GatewayServer({
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      policyFilePath,
      host: '127.0.0.1',
      port: 0,
      buildId: 'test-i3519-rcas-e2e',
      ...(rejectUpload ? { bridge: new InProcessKernelBridge(kernel) } : {}),
      nodeCasMaxBytes: rejectUpload ? 2048 : 32768,
      requireAuth: false,
      autoDiscoverPlugins: false,
      nodeTokens: { 'mac-remote-e2e': nodeSecret },
      nodeTurnDispatcher: { tickMs: 40, syncPollMs: 25 },
      env: {},
    });
    const addr = await gateway.start();
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/node`;
    const adminClient = new BoundaryClient(socketPath, { env: {}, authToken: null });
    await adminClient.connect();

    // Seed input CAS blobs in Control Plane CAS store (`tracesDir`)
    const controlCas = new LocalCasBlobStore({ rootDir: tracesDir });
    const sourceFileBytes = Buffer.from('export const greeting = "hello remote cas";\n', 'utf8');
    const sourceFileSha = controlCas.putSync(sourceFileBytes).sha256;
    // The matrix simulates scheduling tags. File modes depend on the actual host.
    const posix = process.platform !== 'win32';
    const script = '#!/bin/sh\n';
    const scriptSha = computeSha256(Buffer.from(script));
    const manifestBytes = Buffer.from(
      JSON.stringify({
        prompt: 'Inspect src/hello.ts and summarize',
        files: [{ path: 'src/hello.ts', sha256: sourceFileSha }, { path: 'old', content: 'old' },
          { path: 'off.sh', content: script, executable: true },
          { path: 'on.sh', content: script, executable: false },
          { path: 'unchanged', content: 'same' }],
        timeoutMs: 15_000,
      }),
      'utf8',
    );
    const manifestSha = controlCas.putSync(manifestBytes).sha256;

    const binary = Buffer.alloc(4096, Buffer.from([0, 255, 128, 42]));
    const edited = Buffer.from('export const greeting = "updated";');
    let observedCwd = '';
    let observedPrompt = '';
    let observedModel: string | undefined;
    let observedFileContent = '';

    const registry = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req, _signal) {
        assert.equal(req.sandboxMode, sandboxMode);
        assert.equal(req.capabilityMount, undefined);
        observedCwd = req.cwd ?? '';
        observedPrompt = req.prompt;
        observedModel = req.model;
        observedFileContent = fs.readFileSync(path.join(observedCwd, 'src/hello.ts'), 'utf8');
        if (posix) {
          const off = path.join(observedCwd, 'off.sh');
          const on = path.join(observedCwd, 'on.sh');
          assert.notEqual(fs.statSync(off).mode & 0o111, 0);
          assert.equal(fs.statSync(on).mode & 0o111, 0);
          fs.chmodSync(off, 0o600);
          fs.chmodSync(on, 0o700);
        }
        fs.mkdirSync(path.join(observedCwd, 'deliverables'), { recursive: true });
        fs.writeFileSync(path.join(observedCwd, 'deliverables/out.bin'), binary);
        fs.writeFileSync(path.join(observedCwd, 'src/hello.ts'), edited);
        fs.unlinkSync(path.join(observedCwd, 'old'));
        fs.mkdirSync(path.join(observedCwd, '.git'), { recursive: true });
        fs.writeFileSync(path.join(observedCwd, '.git/config'), 'ignored');
        yield { type: 'started', runtimeId: 'codex', model: req.model, timestamp: Date.now() };
        yield { type: 'delta', text: 'Working on src/hello.ts...', timestamp: Date.now() };
        yield {
          type: 'completed',
          text: 'Verified greeting=hello remote cas',
          runtimeId: 'codex',
          model: req.model,
          latencyMs: 12,
          timestamp: Date.now(),
        };
      }),
    ]);

    let daemon: RunningNodeDaemon | null = null;
    try {
      await adminClient.request({ op: 'actor.upsert', actor: {
        id: 'coordinator', kind: 'root', name: 'Master', status: 'idle', workDir: dir,
      } });
      await adminClient.request({
        op: 'actor.upsert',
        actor: { id: 'worker-remote-1', parentId: 'coordinator', kind: 'worker', name: 'Remote Worker', status: 'idle', model: 'codex-cli/gpt-5', workDir: dir },
      });

      // Start remote-cas daemon WITHOUT passing custom `executeRemoteTurn`!
      daemon = await startNodeDaemon({
        nodeId: 'mac-remote-e2e',
        url: wsUrl,
        token: nodeSecret,
        mode: 'remote-cas',
        placement: 'desktop',
        dataDir: nodeDataDir,
        platform, arch, runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        explicitAgents: true,
        capabilitiesConfigPath: path.join(nodeDataDir, 'missing-config.json'),
        remoteTurnRuntimeDrivers: registry,
        emitLogs: false,
        env: {},
      });

      // Post inbox message carrying remote-cas routing metadata -> ZERO manual dispatchTurn!
      const posted = await adminClient.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-remote-1',
          senderId: 'root',
          kind: 'message',
          readUrgency: 'now',
          payload: {
            text: 'run remote cas build',
            requiredCapabilities: [platform + '-' + arch], sandboxMode,
            blobRefs: [manifestSha, sourceFileSha],
            inputManifestSha256: manifestSha,
          },
        },
      });
      assert.ok(posted.inboxSeq > 0);

      const result = () => gateway.listNodeTurnResults({ actorId: 'worker-remote-1' })[0];
      const drained = () => db.raw.prepare('SELECT drained_at FROM inbox WHERE seq=?').get(posted.inboxSeq)?.drained_at;
      await waitForCondition(() => !!result());
      if (rejectUpload) {
        assert.equal(result()!.outcome, 'error');
        assert.match(
          result()!.error ?? '',
          new RegExp('^remote_cas_artifact_upload_failed:' + computeSha256(binary) + ': HTTP PUT 413 \\(PAYLOAD_TOO_LARGE:'),
        );
        assert.equal(result()!.outputSha256, undefined);
        assert.equal(controlCas.has(computeSha256(binary)), false);
        await waitForCondition(() => db.raw.prepare("SELECT status FROM actors WHERE id='worker-remote-1'").get()?.status === 'held');
        assert.equal(gateway.listNodeTurnResults({ actorId: 'worker-remote-1' }).length, 3);
        const reports = db.raw.prepare("SELECT payload FROM inbox WHERE target_actor_id='coordinator' AND sender_id='worker-remote-1'").all();
        assert.equal(reports.length, 1);
        assert.match(JSON.parse(String(reports[0]!.payload)).body, /remote_cas_artifact_upload_failed/);
        assert.equal(drained(), null);
        return;
      }
      await waitForCondition(() => drained() != null);

      // Verify persistent per-worker workspace was used and ephemeral per-turn staging was cleaned up!
      assert.ok(
        observedCwd.startsWith(path.join(nodeDataDir, 'remote-workspaces')),
        `Expected persistent workdir under remote-workspaces, got: ${observedCwd}`,
      );
      assert.equal(fs.existsSync(observedCwd), true, 'Persistent worker workspace must remain available for follow-up turns');
      assert.equal(fs.readdirSync(path.join(nodeDataDir, 'remote-turns')).length, 0, 'Ephemeral per-turn staging must be cleaned up');
      assert.equal(observedPrompt, 'Inspect src/hello.ts and summarize');
      assert.equal(observedModel, 'gpt-5');
      assert.equal(observedFileContent, 'export const greeting = "hello remote cas";\n');

      // Verify output blob was persisted and synced to Control Plane CAS (`tracesDir`)
      const base = 'http://127.0.0.1:' + addr.port;
      const turnRec = gateway.getNodeTurnResult(result()!.turnId);
      assert.ok(turnRec?.outputSha256);
      const syncedOutBlob = controlCas.getSync(turnRec.outputSha256);
      assert.ok(syncedOutBlob);
      const viewOutput = JSON.parse(syncedOutBlob.data.toString('utf8')) as Record<string, unknown>;
      const artifacts = Array.isArray(viewOutput.artifacts) ? viewOutput.artifacts : [];
      const regular = posix ? { executable: false } : {};
      const modeChange = { action: 'modified', sha256: scriptSha, baseSha256: scriptSha, sizeBytes: script.length };
      assert.deepEqual(artifacts, [
        { ...regular, path: 'deliverables/out.bin', action: 'added', sha256: computeSha256(binary), sizeBytes: binary.length },
        ...(posix ? [{ ...modeChange, path: 'off.sh', executable: false }] : []),
        { path: 'old', action: 'deleted', sha256: null, sizeBytes: 0, baseSha256: computeSha256(Buffer.from('old')) },
        ...(posix ? [{ ...modeChange, path: 'on.sh', executable: true }] : []),
        { ...regular, path: 'src/hello.ts', action: 'modified', sha256: computeSha256(edited), sizeBytes: edited.length, baseSha256: sourceFileSha },
      ]);
      assert.deepEqual(viewOutput.artifacts, artifacts);
      for (const bytes of [binary, edited, ...(posix ? [Buffer.from(script)] : [])]) {
        const download = await fetch(base + '/api/node/cas/' + computeSha256(bytes), {
          headers: { Authorization: 'Bearer ' + nodeSecret },
        });
        assert.equal(download.status, 200);
        assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
      }
      const syncedOut = controlCas.getSync(result()!.outputSha256!);
      assert.ok(syncedOut, 'Control plane CAS must contain uploaded remote turn result');
      const parsedOut = JSON.parse(syncedOut.data.toString('utf8')) as {
        schemaVersion: number;
        actorId: string;
        nodeId: string;
        runtimeId: string;
        model: string;
        text: string;
      };
      assert.equal(parsedOut.schemaVersion, 1);
      assert.equal(parsedOut.actorId, 'worker-remote-1');
      assert.equal(parsedOut.nodeId, 'mac-remote-e2e');
      assert.equal(parsedOut.runtimeId, 'codex');
      assert.equal(parsedOut.model, 'gpt-5');
      assert.equal(parsedOut.text, 'Verified greeting=hello remote cas');
    } finally {
      await daemon?.stop('test_cleanup').catch(() => {});
      await adminClient.close().catch(() => {});
      await gateway.close().catch(() => {});
      await kernel.close().catch(() => {});
      try { db.close(); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips external links and rejects oversized snapshots and missing upload transport', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-snapshot-'));
    const root = path.join(dir, 'workspace');
    fs.mkdirSync(root);
    const store = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
    const before = snapshotWorkspace(root);
    const collect = () => uploadWorkspaceChanges(root, before, store, new AbortController().signal);
    const target = path.join(root, 'out');
    try {
      fs.writeFileSync(target, 'data');
      await assert.rejects(collect(), /remote_cas_artifact_upload_failed/);
      fs.truncateSync(target, 32 * 1024 * 1024 + 1);
      await assert.rejects(collect(), /remote_cas_snapshot_too_large/);
      fs.unlinkSync(target);
      fs.symlinkSync(dir, target, 'junction');
      assert.deepEqual(await collect(), []);
      fs.unlinkSync(target);
      fs.writeFileSync(path.join(dir, 'original'), 'data');
      fs.linkSync(path.join(dir, 'original'), target);
      await assert.rejects(collect(), /remote_cas_unsafe_artifact/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('2. default executeRemoteTurn enforces timeout, blocks path traversal in manifest files, redacts secrets, and cleans up isolated workdir', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3519-rcas-guards-'));
    const dataDir = path.join(dir, 'node-data');
    const blobStore = new LocalCasBlobStore({ rootDir: path.join(dataDir, 'cas-blobs') });

    try {
      // (a) Manifest path traversal blocked fail-closed
      const evilManifestSha = blobStore.putSync(
        Buffer.from(
          JSON.stringify({
            prompt: 'do work',
            files: [{ path: '../escape.txt', content: 'pwned' }],
          }),
          'utf8',
        ),
      ).sha256;

      const noopRegistry = new RuntimeDriverRegistry([
        makeFakeDriver('codex', async function* () {
          yield { type: 'completed', text: 'should never run', runtimeId: 'codex', latencyMs: 1, timestamp: Date.now() };
        }),
      ]);
      const executor = createDefaultRemoteCasTurnExecutor({
        nodeId: 'mac-guard-1',
        dataDir,
        runtimeDrivers: noopRegistry,
        capabilitiesConfigPath: false,
        env: {},
      });

      const traversalRes = await executor(
        {
          type: 'turn.assign',
          turnId: 'turn-traversal',
          leaseEpoch: 1,
          agentType: 'codex',
          actionScope: 'actor_turn: kind=worker actor=w1',
          blobRefs: [evilManifestSha],
          inputManifestSha256: evilManifestSha,
          ts: Date.now(),
        },
        {
          actorId: 'w1',
          sessionId: 'sess-1',
          hydratedBlobPaths: new Map([[evilManifestSha, blobStore.getLocalPath(evilManifestSha)!]]),
        },
        new AbortController().signal,
        blobStore,
      );
      assert.equal(traversalRes.outcome, 'error');
      assert.ok(traversalRes.error?.includes('remote_cas_invalid_file_path'));
      assert.equal(fs.existsSync(path.join(dataDir, 'remote-turns', 'escape.txt')), false);
      assert.equal(fs.readdirSync(path.join(dataDir, 'remote-turns')).length, 0);

      // (b) Timeout enforcement aborts driver signal and cleans up workdir
      let driverSignalAborted = false;
      const slowRegistry = new RuntimeDriverRegistry([
        makeFakeDriver('codex', async function* (_req, signal) {
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              driverSignalAborted = true;
              resolve();
              return;
            }
            signal.addEventListener('abort', () => {
              driverSignalAborted = true;
              resolve();
            }, { once: true });
          });
          yield { type: 'error', code: 'VERIFY_TIMEOUT', message: 'timed out', timestamp: Date.now(),
            usage: { inputTokens: 123, outputTokens: 7, costUsd: 0.05 }, stderr: 'last tool failed' };
        }),
      ]);
      const timeoutExecutor = createDefaultRemoteCasTurnExecutor({
        nodeId: 'mac-guard-1',
        dataDir,
        timeoutMs: 120,
        runtimeDrivers: slowRegistry,
        capabilitiesConfigPath: false,
        env: {},
      });
      const timeoutRes = await timeoutExecutor(
        {
          type: 'turn.assign',
          turnId: 'turn-timeout',
          blobRefs: [blobStore.putSync(Buffer.from('Run slow task')).sha256],
          leaseEpoch: 1,
          agentType: 'codex',
          actionScope: 'actor_turn: kind=worker actor=w2',
          ts: Date.now(),
        },
        { actorId: 'w2', sessionId: 'sess-2' },
        new AbortController().signal,
        blobStore,
      );
      assert.equal(driverSignalAborted, true, 'Timeout must abort driver AbortSignal');
      assert.equal(timeoutRes.outcome, 'error');
      assert.ok(timeoutRes.error?.startsWith('remote_turn_timeout:'));
      assert.equal(timeoutRes.telemetry?.usage?.inputTokens, 123);
      assert.equal(timeoutRes.telemetry?.usage?.costUsd, 0.05);
      const diag = JSON.parse(blobStore.getSync(timeoutRes.outputSha256!)!.data.toString());
      assert.equal(diag.phase, 'timed_out');
      assert.deepEqual(diag.usage, timeoutRes.telemetry?.usage);
      assert.equal(diag.stderr, 'last tool failed');
      assert.ok(diag.latencyMs > 0);
      assert.equal(fs.readdirSync(path.join(dataDir, 'remote-turns')).length, 0);

      // (c) Secret redaction in CAS output artifact
      const secretRegistry = new RuntimeDriverRegistry([
        makeFakeDriver('codex', async function* () {
          yield {
            type: 'completed',
            text: 'Output token sk-ant-' + 'api03-1234567890abcdefghijklmnopqrstuvwxyz1234567890 done',
            runtimeId: 'codex',
            latencyMs: 5,
            timestamp: Date.now(),
          };
        }),
      ]);
      const secretExecutor = createDefaultRemoteCasTurnExecutor({
        nodeId: 'mac-guard-1',
        dataDir,
        runtimeDrivers: secretRegistry,
        capabilitiesConfigPath: false,
        env: {},
      });
      const secretRes = await secretExecutor(
        {
          type: 'turn.assign',
          turnId: 'turn-secret',
          blobRefs: [blobStore.putSync(Buffer.from('Check redaction')).sha256],
          leaseEpoch: 1,
          agentType: 'codex',
          actionScope: 'actor_turn: kind=worker actor=w3',
          ts: Date.now(),
        },
        { actorId: 'w3', sessionId: 'sess-3' },
        new AbortController().signal,
        blobStore,
      );
      assert.equal(secretRes.outcome, 'ok');
      assert.ok(secretRes.outputSha256);
      const outJson = blobStore.getSync(secretRes.outputSha256!)!.data.toString('utf8');
      assert.equal(outJson.includes('sk-' + 'ant-api03-'), false, 'Secret must be redacted from CAS output');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('3. propagates real control-plane cancellation (HTTP /interrupt, HTTP /stop, out-of-band Kernel actor.interrupt) via nodeBridge.cancelTurn to remote-cas node', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3519-rcas-cancel-e2e-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    const policyFilePath = path.join(dir, 'policy.json');
    const nodeDataDir = path.join(dir, 'remote-node-data');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(nodeDataDir, { recursive: true });

    const nodeSecret = 'tok-remote-cancel-e2e';
    const policyStore = new PolicyStore({ policyFilePath, env: {} });
    policyStore.update(
      { runtimePolicy: { nodeDispatch: { mode: 'active', fallbackDelayMs: 5_000 } } },
      { actorId: 'root' },
    );

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      policyFilePath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      env: {},
      authToken: null,
    });
    await kernel.start();

    const gateway = new GatewayServer({
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      policyFilePath,
      host: '127.0.0.1',
      port: 0,
      buildId: 'test-i3519-rcas-cancel-e2e',
      requireAuth: false,
      autoDiscoverPlugins: false,
      nodeTokens: { 'mac-cancel-e2e': nodeSecret },
      nodeTurnDispatcher: { tickMs: 40, syncPollMs: 25, baseBackoffMs: 60_000 },
      env: {},
    });
    const addr = await gateway.start();
    const wsUrl = `ws://127.0.0.1:${addr.port}/ws/node`;
    const adminClient = new BoundaryClient(socketPath, { env: {}, authToken: null });
    await adminClient.connect();

    const startedByActor = new Map<string, ReturnType<typeof createDeferred<string>>>();
    const abortedByActor = new Map<string, ReturnType<typeof createDeferred<void>>>();
    for (const id of ['w-http-int', 'w-http-stop', 'w-kernel-int']) {
      startedByActor.set(id, createDeferred<string>());
      abortedByActor.set(id, createDeferred<void>());
    }

    const blockingRegistry = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req, signal) {
        const actorKey =
          req.prompt.includes('w-http-int')
            ? 'w-http-int'
            : req.prompt.includes('w-http-stop')
              ? 'w-http-stop'
              : 'w-kernel-int';
        startedByActor.get(actorKey)?.resolve(req.cwd ?? '');
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            abortedByActor.get(actorKey)?.resolve();
            resolve();
            return;
          }
          signal.addEventListener('abort', () => {
            abortedByActor.get(actorKey)?.resolve();
            resolve();
          }, { once: true });
        });
        yield { type: 'error', code: 'VERIFY_TIMEOUT', message: 'cancelled', timestamp: Date.now() };
      }),
    ]);

    const workerWorkDir = path.join(dir, 'work');
    fs.mkdirSync(workerWorkDir, { recursive: true });
    let daemon: RunningNodeDaemon | null = null;
    try {
      for (const id of ['w-http-int', 'w-http-stop', 'w-kernel-int']) {
        await adminClient.request({
          op: 'actor.upsert',
          actor: { id, kind: 'worker', name: id, status: 'idle', model: 'codex-cli/gpt-5', workDir: workerWorkDir },
        });
      }

      daemon = await startNodeDaemon({
        nodeId: 'mac-cancel-e2e',
        url: wsUrl,
        token: nodeSecret,
        mode: 'remote-cas',
        placement: 'desktop',
        dataDir: nodeDataDir,
        platform: 'linux', arch: 'x64',
        runtimes: [{ agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
        explicitAgents: true,
        capabilitiesConfigPath: false,
        drainGraceMs: 250,
        remoteTurnRuntimeDrivers: blockingRegistry,
        emitLogs: false,
        env: {},
      });

      const controlCas = new LocalCasBlobStore({ rootDir: tracesDir });
      for (const id of ['w-http-int', 'w-http-stop', 'w-kernel-int']) {
        const sha = controlCas.putSync(Buffer.from(JSON.stringify({ prompt: `long job for ${id}` }), 'utf8')).sha256;
        // w-http-int exercises main-chat `owner_stop` cancellation, which only matches owner-authored chat inputs (693b927cb).
        const isOwnerChat = id === 'w-http-int';
        await adminClient.request({
          op: 'inbox.post',
          message: {
            targetActorId: id,
            senderId: isOwnerChat ? 'user' : 'root',
            kind: isOwnerChat ? 'user_message' : 'message',
            readUrgency: 'now',
            payload: { text: id, requiredCapabilities: ['linux-x64'], blobRefs: [sha] },
          },
        });
      }

      // Wait for all 3 turns to be actively running on the remote-cas node
      const [cwdHttpInt, cwdHttpStop, cwdKernelInt] = await Promise.all([
        startedByActor.get('w-http-int')!.promise,
        startedByActor.get('w-http-stop')!.promise,
        startedByActor.get('w-kernel-int')!.promise,
      ]);
      assert.ok(fs.existsSync(cwdHttpInt));
      assert.ok(fs.existsSync(cwdHttpStop));
      assert.ok(fs.existsSync(cwdKernelInt));

      // A remote CAS dispatcher owns this claim, without a local turn.acquire.
      const unrelated = await fetch(`${addr.url}/api/agents/w-http-int/interrupt`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'owner_stop', issueId: 'I2' }),
      });
      assert.equal(unrelated.status, 200);
      assert.equal((await unrelated.json() as { nodeCancelled?: boolean }).nodeCancelled, undefined);
      // an older Stop cannot cancel this newly dispatched remote claim.
      const stale = await fetch(`${addr.url}/api/agents/w-http-int/interrupt`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'owner_stop', throughInboxSeq: 0, observedTurnId: 'older' }),
      });
      assert.equal(stale.status, 200);
      assert.equal((await stale.json() as { nodeCancelled?: boolean }).nodeCancelled, undefined);
      assert.equal(db.raw.prepare("SELECT drained_at FROM inbox WHERE target_actor_id='w-http-int' AND sender_id='user'").get()?.drained_at, null);
      // (a) Gateway HTTP POST /api/agents/w-http-int/interrupt -> sends turn.cancel over /ws/node!
      const intRes = await fetch(`${addr.url}/api/agents/w-http-int/interrupt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'owner_stop' }),
      });
      assert.equal(intRes.status, 200);
      const intJson = (await intRes.json()) as { ok: boolean; nodeCancelled?: boolean; nodeId?: string };
      assert.equal(intJson.ok, true);
      assert.equal(intJson.nodeCancelled, true);
      assert.equal(intJson.nodeId, 'mac-cancel-e2e');
      await abortedByActor.get('w-http-int')!.promise;
      assert.ok(db.raw.prepare("SELECT drained_at FROM inbox WHERE target_actor_id='w-http-int' AND sender_id='user'").get()?.drained_at);

      // (b) Gateway HTTP POST /api/agents/w-http-stop/stop -> sends turn.cancel over /ws/node!
      const stopRes = await fetch(`${addr.url}/api/agents/w-http-stop/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'stop_button' }),
      });
      assert.equal(stopRes.status, 200);
      const stopJson = (await stopRes.json()) as { ok: boolean; nodeCancelled?: boolean };
      assert.equal(stopJson.ok, true);
      assert.equal(stopJson.nodeCancelled, true);
      await abortedByActor.get('w-http-stop')!.promise;

      // (c) Out-of-band Kernel UDS `actor.interrupt` (NOT HTTP!) -> LiveEvent -> Gateway -> nodeBridge.cancelTurn!
      await adminClient.request({
        op: 'actor.interrupt',
        actorId: 'w-kernel-int',
        reason: 'oob_kernel_interrupt',
      });
      await abortedByActor.get('w-kernel-int')!.promise;

      // All 3 turns must release leases, clean up ephemeral staging, and /stop (kill) must clean up its persistent workspace
      await waitForCondition(() => daemon!.client.getActiveTurnCount() === 0, 3_000, 20);
      await waitForCondition(
        () => gateway.nodeBridge.listActiveTurnLeases('mac-cancel-e2e').length === 0,
        3_000,
        20,
      );
      await waitForCondition(
        () => fs.readdirSync(path.join(nodeDataDir, 'remote-turns')).length === 0 && !fs.existsSync(cwdHttpStop),
        3_000,
        20,
      );
      assert.equal(fs.existsSync(cwdHttpInt), true, 'HTTP /interrupt preserves persistent worker workspace for follow-up turns');
      assert.equal(fs.existsSync(cwdKernelInt), true, 'Kernel actor.interrupt preserves persistent worker workspace for follow-up turns');
      assert.equal(computeSha256('ok').length, 64);
    } finally {
      await daemon?.stop('test_cleanup').catch(() => {});
      await adminClient.close().catch(() => {});
      await gateway.close().catch(() => {});
      await kernel.close().catch(() => {});
      try { db.close(); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Leaf Test',
      GIT_AUTHOR_EMAIL: 'test@leaf.local',
      GIT_COMMITTER_NAME: 'Leaf Test',
      GIT_COMMITTER_EMAIL: 'test@leaf.local',
    },
  }).trim();
}

function createLargeGitRepo(fileCount = 1050): { repoDir: string; commit1: string } {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gitsync-repo-'));
  gitSync(repoDir, ['init']);
  gitSync(repoDir, ['config', 'user.email', 'test@leaf.local']);
  gitSync(repoDir, ['config', 'user.name', 'Leaf Test']);

  fs.writeFileSync(
    path.join(repoDir, '.gitignore'),
    ['.build/', 'node_modules/', 'custom-cache/', '*.generated.tmp', ''].join('\n'),
  );
  fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'real-repo-e2e', version: '1.0.0' }, null, 2) + '\n');
  fs.writeFileSync(path.join(repoDir, 'src-main.ts'), 'export const greeting = "v1";\n');
  fs.writeFileSync(path.join(repoDir, 'to-delete.ts'), 'export const obsolete = true;\n');

  const buckets = 20;
  for (let i = 0; i < fileCount; i += 1) {
    const dir = path.join(repoDir, 'packages', `mod-${String(i % buckets).padStart(2, '0')}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `file-${String(i).padStart(4, '0')}.ts`),
      `export const mod${i} = ${i};\n// payload-${String(i).repeat(8)}\n`,
    );
  }

  gitSync(repoDir, ['add', '.']);
  gitSync(repoDir, ['commit', '-m', 'initial 1050+ file repo']);
  const commit1 = gitSync(repoDir, ['rev-parse', 'HEAD']);
  return { repoDir, commit1 };
}

async function startTestPeer(
  base: string, nodeId: string, dataDir: string, drivers: RuntimeDriverRegistry,
): Promise<RunningNodeDaemon> {
  const cli = async (args: string[]) => {
    let stdout = '';
    let stderr = '';
    const code = await runLeafNodeCli([...args, '--url', base, '--json'], {
      env: { HOME: dataDir },
      stdout: (s) => { stdout += s; },
      stderr: (s) => { stderr += s; },
    });
    assert.equal(code, 0, stderr);
    return JSON.parse(stdout);
  };
  const minted = await cli(['pair-code', '--label', nodeId]);
  await cli(['pair', '--code', minted.code, '--node-id', nodeId, '--data-dir', dataDir]);
  fs.writeFileSync(
    path.join(dataDir, 'node-capabilities.json'),
    JSON.stringify({
      schemaVersion: 1,
      updatedAt: Date.now(),
      manifestRev: 1,
      maxConcurrency: 4,
      tiers: { tier1Safe: true, tier2LocalCredentials: false, tier3PrimaryBrowser: false, tier4DesktopControl: false },
      enabledCapabilities: ['git:repos'],
      summary: {
        codingClis: [], localModels: [], desktopCapabilities: [],
      },
    }),
    { mode: 0o600 },
  );

  return startNodeDaemon({
    mode: 'remote-cas',
    dataDir,
    placement: 'desktop',
    env: { HOME: dataDir },
    runtimes: [{ agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
    explicitAgents: true,
    emitLogs: false,
    capabilities: ['git:repos'],
    remoteTurnRuntimeDrivers: drivers,
  });
}

async function setupGatewayAndNode(opts: {
  drivers: RuntimeDriverRegistry;
  nodeId?: string;
  onDispatcherLog?: (entry: Record<string, unknown>) => void;
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gitsync-ctrl-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gitsync-peer-'));
  const paths = {
    dbPath: path.join(dir, 'state.db'),
    tracesDir: path.join(dir, 'traces'),
    socketPath: path.join(dir, 'k.sock'),
    policyFilePath: path.join(dir, 'policy.json'),
  };
  fs.mkdirSync(paths.tracesDir);
  const env = { HOME: dir, LEAF_MODE: 'local', LEAF_MODEL_PROVIDER: 'mock' };
  new PolicyStore({ policyFilePath: paths.policyFilePath, env }).update(
    { runtimePolicy: { nodeDispatch: { mode: 'active', fallbackDelayMs: 5_000 } } },
    { actorId: 'root' },
  );
  const db = openKernelDb(paths.dbPath);
  const kernel = new KernelServer(db, {
    ...paths,
    groupCommitMs: 1,
    walCheckpointIntervalMs: 0,
    idleSweepIntervalMs: 0,
    env,
    authToken: null,
  });
  await kernel.start();
  const gateway = new GatewayServer({
    ...paths,
    stateDbPath: paths.dbPath,
    host: '127.0.0.1',
    port: 0,
    buildId: 'i3519-gitsync-test',
    workFileRoots: [path.join(dir, 'coordinator')],
    requireAuth: false,
    autoDiscoverPlugins: false,
    env,
    nodeTurnDispatcher: {
      tickMs: 25,
      syncPollMs: 20,
      ...(opts.onDispatcherLog ? { log: opts.onDispatcherLog } : {}),
    },
  });
  const addr = await gateway.start();
  const client = new BoundaryClient(paths.socketPath, { env, authToken: null });
  await client.connect();

  await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: dir } });
  await client.request({ op: 'issue.create', issue: { id: 'I3519', num: 3519, title: 'GitSync Phase 1', status: 'doing', assigneeId: 'root' } });

  const base = `http://127.0.0.1:${addr.port}`;
  const nodeId = opts.nodeId ?? 'peer-gitsync-1';
  const peer = await startTestPeer(base, nodeId, dataDir, opts.drivers);

  const cas = new LocalCasBlobStore({ rootDir: paths.tracesDir });
  const drained = (seq: number) => db.raw.prepare('SELECT drained_at FROM inbox WHERE seq=?').get(seq)?.drained_at;
  const postTurn = async (targetActorId: string, goal: string, requiredCapabilities: string[] = ['git:repos']) => {
    const res = await client.request<{ inboxSeq: number }>({
      op: 'inbox.post',
      message: {
        targetActorId,
        senderId: 'root',
        kind: 'delegate',
        refId: 'I3519',
        readUrgency: 'now',
        payload: { goal, requiredCapabilities, sandboxMode: 'workspace_write' },
      },
    });
    return res.inboxSeq;
  };

  const cleanup = async () => {
    await peer.stop('test_cleanup').catch(() => {});
    await client.close().catch(() => {});
    await gateway.close().catch(() => {});
    await kernel.close().catch(() => {});
    try { db.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  };

  return { dir, dataDir, paths, db, kernel, gateway, addr, base, client, peer, cas, drained, postTurn, cleanup };
}

it('a non-Git turn returns 600 distinct small files, its answer and usage exactly once', async t => {
  const files = Array.from({ length: 600 }, (_, i) => 'page ' + String(i).padStart(3, '0') + '\n');
  const answer = 'All pages generated.';
  let calls = 0;
  const drivers = new RuntimeDriverRegistry([makeFakeDriver('codex', async function* ({ cwd }) {
    calls++;
    assert.ok(cwd && !fs.existsSync(path.join(cwd, '.git')));
    for (const [i, content] of files.entries()) fs.writeFileSync(path.join(cwd, i + '.txt'), content);
    yield { type: 'completed', runtimeId: 'codex', model: 'gpt-5', text: answer, latencyMs: 17,
      timestamp: Date.now(), usage: { inputTokens: 180, outputTokens: 21, costUsd: 0.12 } };
  })]);
  // Keep the real 600/minute policy, advancing just its clock to one second
  // before expiry for the result PUT so this test doesn't sleep a minute.
  const retryAfter = NodeCasPolicy.prototype.retryAfter;
  const retries: number[] = [];
  let puts = 0;
  let limitedAt = 0;
  t.mock.method(NodeCasPolicy.prototype, 'retryAfter', function (this: NodeCasPolicy, node: string) {
    if (++puts === files.length + 1) limitedAt = Date.now();
    const delay = retryAfter.call(this, node, limitedAt ? 59_000 + Date.now() - limitedAt : 0);
    if (delay) retries.push(delay);
    return delay;
  });
  const ctx = await setupGatewayAndNode({ drivers });
  t.after(ctx.cleanup);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(ctx.dir, 'project-')));
  const id = 'w-pages';
  await ctx.client.request({ op: 'actor.upsert', actor: {
    id, kind: 'worker', name: id, parentId: 'root', issueId: 'I3519', status: 'idle',
    model: 'codex', workDir: root, workspace: { kind: 'dir', root },
  } });
  const seq = await ctx.postTurn(id, 'generate pages');
  const result = await waitForValue(() => ctx.gateway.listNodeTurnResults({ actorId: id })[0], 30_000);
  assert.equal(result.outcome, 'ok', result.error);
  assert.deepEqual(retries, [1]);
  assert.equal(puts, files.length + 2);
  const pending = path.join(ctx.dataDir, 'cas-blobs', 'pending-turns');
  await waitForCondition(() => ctx.drained(seq) != null &&
    !fs.readdirSync(pending, { recursive: true }).some(name => String(name).endsWith('.json')));
  assert.equal(calls, 1);
  const rows = ctx.db.raw.prepare(
    "SELECT summary, meta, cost_cents FROM messages_meta WHERE actor_id=? AND role='assistant'",
  ).all(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.summary, answer);
  const meta = JSON.parse(String(rows[0]!.meta));
  assert.equal(meta.usage.inputTokens, 180);
  assert.equal(meta.usage.outputTokens, 21);
  assert.equal(rows[0]!.cost_cents, 12);
  const output = JSON.parse(ctx.cas.getSync(result.outputSha256!)!.data.toString());
  assert.equal(output.artifacts.length, files.length);
  assert.equal(output.text, answer);
  assert.equal(output.usage.inputTokens, 180);
  assert.equal(output.usage.outputTokens, 21);
  assert.equal(fs.readdirSync(root).length, files.length);
  for (const [i, content] of files.entries()) assert.equal(fs.readFileSync(path.join(root, i + '.txt'), 'utf8'), content);
});

for (const git of [false, true]) {
  it(`keeps the ${git ? 'Git' : 'plain'} edits, response and charge on attempt one with 257 reports`, async t => {
    let calls = 0;
    const answer = 'Generated the report.';
    const drivers = new RuntimeDriverRegistry([makeFakeDriver('codex', async function* (req) {
      calls++;
      assert.ok(req.cwd && req.deliverablesDir);
      fs.writeFileSync(path.join(req.cwd, 'source.txt'), 'updated');
      fs.writeFileSync(path.join(req.deliverablesDir, 'index.html'), '0123456789abcdef');
      for (let i = 0; i < 256; i++) fs.writeFileSync(path.join(req.deliverablesDir, i + '.html'), 'x');
      yield { type: 'completed', runtimeId: 'codex', model: 'gpt-5', text: answer, latencyMs: 17,
        timestamp: Date.now(), usage: { inputTokens: 180, outputTokens: 21, costUsd: 0.12 } };
    })]);
    const ctx = await setupGatewayAndNode({ drivers });
    t.after(ctx.cleanup);
    const root = fs.realpathSync(fs.mkdtempSync(path.join(ctx.dir, 'project-')));
    fs.writeFileSync(path.join(root, 'source.txt'), 'original');
    if (git) {
      gitSync(root, ['init', '-b', 'main']);
      gitSync(root, ['add', '.']);
      gitSync(root, ['commit', '-m', 'initial']);
    }
    const id = 'w-site';
    await ctx.client.request({ op: 'actor.upsert', actor: {
      id, kind: 'worker', name: id, parentId: 'root', issueId: 'I3519', status: 'idle',
      model: 'codex', workDir: root, workspace: { kind: 'dir', root },
    } });
    const seq = await ctx.postTurn(id, 'generate site');
    await waitForCondition(() => ctx.drained(seq) != null, 30_000);
    assert.equal(calls, 1);
    const db = ctx.db.raw;
    assert.deepEqual(db.prepare('SELECT status FROM turn_attempts WHERE actor_id=?').all(id).map(r => r.status), ['completed']);
    assert.deepEqual(db.prepare('SELECT cost_cents FROM api_spend WHERE actor_id=?').all(id).map(r => r.cost_cents), [12]);
    const reply = db.prepare("SELECT payload FROM inbox WHERE sender_id=? AND target_actor_id='root'").get(id);
    const body = JSON.parse(String(reply?.payload)).body;
    assert.ok(body.includes(answer));
    assert.match(body, /257 > 256 files, omitted 1: "index\.html"/);
    assert.equal(fs.readFileSync(path.join(root, 'source.txt'), 'utf8'), 'updated');
    const result = ctx.gateway.listNodeTurnResults({ actorId: id })[0]!;
    assert.equal(result.outcome, 'ok');
    const output = JSON.parse(ctx.cas.getSync(result.outputSha256!)!.data.toString());
    assert.equal(output.text, answer);
    if (git) assert.ok(output.gitSync?.baseCommit);
    assert.equal(output.deliverables.length, 256);
    assert.deepEqual(output.omittedDeliverables, [{ path: 'index.html', sizeBytes: 16 }]);
    const host = path.join(ctx.dir, 'deliverables/I3519');
    assert.deepEqual(fs.readdirSync(host).sort(), Array.from({ length: 256 }, (_, i) => i + '.html').sort());
  });
}

describe('oversized output after driver completion & 36+ MiB chunked deliverables E2E', () => {
  const OVERSIZED_DELIVERABLE_BYTES = 260 * 1024 * 1024;
  for (const { gitSyncEnabled, sizes, blocked, largeDeliverable, clean, extraFiles } of [
    { gitSyncEnabled: true, sizes: [], extraFiles: 8448 },
    { gitSyncEnabled: false, sizes: [33] },
    { gitSyncEnabled: false, sizes: [17, 17] },
    { gitSyncEnabled: true, sizes: [33] },
    { gitSyncEnabled: true, sizes: [17, 17] },
    { gitSyncEnabled: false, sizes: [33], blocked: true },
    { gitSyncEnabled: true, sizes: [], largeDeliverable: true, clean: true },
    { gitSyncEnabled: true, sizes: [], largeDeliverable: true },
    { gitSyncEnabled: false, sizes: [], largeDeliverable: true },
    { gitSyncEnabled: false, sizes: [33], largeDeliverable: true },
  ]) {
    const workspaceOverflow = sizes.length > 0 || !!extraFiles;
    const label = [extraFiles ? 'I5039 8449 changes' : '', gitSyncEnabled ? 'Git' : 'plain', clean ? 'clean' : 'dirty',
      sizes.length ? `${sizes.join('+')} MiB` : '', largeDeliverable ? 'oversized (>256 MiB) deliverable' : ''].filter(Boolean).join(' ');
    it(`${label} ${workspaceOverflow ? 'keeps the answer and charge' : 'preserves normal code writeback and surfaces omitted warning'} ${blocked ? 'when the report is rejected' : 'alongside the report'}`, async t => {
      const answer = 'Build finished. ' + 'detail '.repeat(800) + 'Acceptance passed.';
      let calls = 0;
      const drivers = new RuntimeDriverRegistry([makeFakeDriver('codex', async function* (req) {
        calls++;
        assert.ok(req.cwd && req.deliverablesDir);
        assert.equal(fs.existsSync(path.join(req.cwd, '.git')), gitSyncEnabled);
        if (!clean) fs.writeFileSync(path.join(req.cwd, 'app.txt'), 'peer');
        for (let i = 0; i < (extraFiles ?? 0); i++) fs.writeFileSync(path.join(req.cwd, `extra-${i}`), 'peer');
        for (const [index, mib] of sizes.entries()) {
          const file = path.join(req.cwd, `build-${index}.bin`);
          fs.writeFileSync(file, '');
          fs.truncateSync(file, mib * 1024 * 1024);
        }
        if (largeDeliverable) {
          const file = path.join(req.deliverablesDir, 'installer.dmg');
          fs.writeFileSync(file, '');
          fs.truncateSync(file, OVERSIZED_DELIVERABLE_BYTES);
        }
        fs.writeFileSync(path.join(req.deliverablesDir, 'check.txt'), 'passed ok');
        yield { type: 'completed', runtimeId: 'codex', model: 'gpt-5', text: answer, latencyMs: 17,
          timestamp: Date.now(), usage: { inputTokens: 12000, outputTokens: 500, costUsd: 0.125 } };
      })]);
      const ctx = await setupGatewayAndNode({ drivers });
      t.after(ctx.cleanup);
      const root = fs.realpathSync(fs.mkdtempSync(path.join(ctx.dir, 'project-')));
      fs.writeFileSync(path.join(root, 'app.txt'), 'host');
      if (gitSyncEnabled) {
        gitSync(root, ['init', '-b', 'main']);
        gitSync(root, ['add', '.']);
        gitSync(root, ['commit', '-m', 'initial']);
      }
      const id = 'w-build';
      await ctx.client.request({ op: 'actor.upsert', actor: {
        id, kind: 'worker', name: id, parentId: 'root', issueId: 'I3519', status: 'idle',
        model: 'codex', workDir: root, workspace: { kind: 'dir', root },
      } });
      const report = path.join(ctx.dir, 'deliverables/I3519/check.txt');
      if (blocked) fs.mkdirSync(report, { recursive: true });
      const seq = await ctx.postTurn(id, 'build and report');
      const db = ctx.db.raw;
      const reply = await waitForValue(() => db.prepare(
        "SELECT summary, meta, cost_cents FROM messages_meta WHERE actor_id=? AND role='assistant'",
      ).get(id), extraFiles ? 30_000 : undefined);
      assert.equal(calls, 1);
      const meta = JSON.parse(String(reply.meta));
      assert.equal(meta.usage.inputTokens, 12000);
      assert.equal(meta.usage.outputTokens, 500);
      assert.equal(meta.usage.costUsd, 0.125);
      assert.equal(reply.cost_cents, 13);
      const actor = db.prepare('SELECT status, spent_cents FROM actors WHERE id=?').get(id)!;
      assert.equal(actor.spent_cents, 13);
      const summary = String(reply.summary);
      assert.ok(summary.includes(answer));
      assert.equal(summary.indexOf('Build finished.'), summary.lastIndexOf('Build finished.'));
      const inbox = db.prepare("SELECT payload FROM inbox WHERE sender_id=? AND target_actor_id='root'").all(id);
      assert.deepEqual(inbox.map(r => JSON.parse(String(r.payload)).body), [summary]);
      if (blocked) {
        assert.match(summary, /报告未写入/);
        assert.ok(fs.statSync(report).isDirectory());
      } else {
        assert.equal(fs.readFileSync(report, 'utf8'), 'passed ok');
      }
      const output = JSON.parse(ctx.cas.getSync(meta.outputSha256)!.data.toString());
      assert.equal(output.text, answer);

      if (workspaceOverflow) {
        assert.equal(meta.failed, true);
        assert.equal(actor.status, 'held');
        assert.equal(ctx.drained(seq), null);
        const attempts = db.prepare('SELECT status, failure_reason FROM turn_attempts WHERE actor_id=?').all(id);
        assert.deepEqual(attempts.map(a => a.status), ['failed']);
        const reason = String(attempts[0]!.failure_reason);
        assert.match(reason, /remote_cas_snapshot_too_large/);
        if (extraFiles) {
          assert.match(reason, /8449 > 8448 files/);
          assert.equal(output.gitSync, undefined);
          assert.equal(fs.existsSync(path.join(root, 'extra-0')), false);
        }
        for (const [index, mib] of sizes.entries()) {
          assert.ok(reason.includes(`build-${index}.bin`), reason);
          assert.ok(reason.includes(String(mib * 1024 * 1024)), reason);
        }
        assert.match(summary, /remote_cas_snapshot_too_large/);
        assert.equal(fs.readFileSync(path.join(root, 'app.txt'), 'utf8'), 'host');
        assert.equal(fs.existsSync(path.join(root, 'build-0.bin')), false);
        assert.deepEqual(output.artifacts, []);
        if (largeDeliverable) {
          assert.match(reason, new RegExp(`deliverables.*installer\\.dmg.*${OVERSIZED_DELIVERABLE_BYTES}`));
          assert.match(summary, /1 个交付文件未回传/);
          assert.match(summary, /installer\.dmg/);
          assert.deepEqual(output.omittedDeliverables, [{ path: 'installer.dmg', sizeBytes: OVERSIZED_DELIVERABLE_BYTES }]);
          assert.equal(fs.existsSync(path.join(path.dirname(report), 'installer.dmg')), false);
        }
      } else {
        // Deliverable-only overflow MUST NOT fail the turn or wipe normal code writeback / gitSyncOutput.
        assert.equal(meta.failed, false);
        assert.equal(actor.status, 'idle');
        assert.notEqual(ctx.drained(seq), null);
        assert.equal(fs.readFileSync(path.join(root, 'app.txt'), 'utf8'), clean ? 'host' : 'peer');
        if (gitSyncEnabled) {
          assert.ok(output.gitSync?.baseCommit, 'gitSyncOutput must be preserved on deliverable overflow');
        }
        assert.match(summary, /1 个交付文件超过大小上限未回传/);
        assert.match(summary, /installer\.dmg/);
        assert.deepEqual(output.omittedDeliverables, [{ path: 'installer.dmg', sizeBytes: OVERSIZED_DELIVERABLE_BYTES }]);
        assert.deepEqual(meta.omittedDeliverables, [{ path: 'installer.dmg', sizeBytes: OVERSIZED_DELIVERABLE_BYTES }]);
        assert.equal(fs.existsSync(path.join(path.dirname(report), 'installer.dmg')), false);
      }
    });
  }

  it('E2E: transfers and revises a 36+ MiB chunked deliverable over CAS HTTP (32 MiB single-blob cap) alongside Git code writeback', async t => {
    const totalBytes = 36 * 1024 * 1024 + 256 * 1024;
    let expectedSha = '';
    const drivers = new RuntimeDriverRegistry([makeFakeDriver('codex', async function* (req) {
      assert.ok(req.cwd && req.deliverablesDir);
      assert.equal(fs.existsSync(path.join(req.cwd, '.git')), true);
      fs.writeFileSync(path.join(req.cwd, 'app.txt'), 'peer-with-36mib-dmg\n');
      fs.writeFileSync(path.join(req.deliverablesDir, 'report.md'), '# 36 MiB build ok\n');
      const dmgPath = path.join(req.deliverablesDir, 'release', 'leaf-installer.dmg');
      if (expectedSha) {
        assert.equal(computeSha256(fs.readFileSync(dmgPath)), expectedSha);
        fs.appendFileSync(dmgPath, 'remote revision');
        yield { type: 'completed', runtimeId: 'codex', text: 'revised', latencyMs: 1, timestamp: Date.now() };
        return;
      }
      fs.mkdirSync(path.dirname(dmgPath), { recursive: true });
      const hash = createHash('sha256');
      const fd = fs.openSync(dmgPath, 'w');
      try {
        let remaining = totalBytes;
        let idx = 0;
        while (remaining > 0) {
          const len = Math.min(DELIVERABLE_CHUNK_BYTES, remaining);
          const buf = Buffer.alloc(len, (idx + 5) * 23);
          buf.writeUInt32BE(idx, 0);
          buf.writeUInt32BE(len, 4);
          fs.writeSync(fd, buf, 0, len);
          hash.update(buf);
          remaining -= len;
          idx += 1;
        }
      } finally {
        fs.closeSync(fd);
      }
      expectedSha = hash.digest('hex');
      yield { type: 'completed', runtimeId: 'codex', model: 'gpt-5', text: '36 MiB deliverable ready', latencyMs: 25, timestamp: Date.now() };
    })]);
    const ctx = await setupGatewayAndNode({ drivers });
    t.after(ctx.cleanup);
    const root = fs.realpathSync(fs.mkdtempSync(path.join(ctx.dir, 'project-i4888-')));
    fs.writeFileSync(path.join(root, 'app.txt'), 'host\n');
    gitSync(root, ['init', '-b', 'main']);
    gitSync(root, ['add', '.']);
    gitSync(root, ['commit', '-m', 'initial']);
    const id = 'w-chunked-dmg';
    await ctx.client.request({ op: 'actor.upsert', actor: {
      id, kind: 'worker', name: id, parentId: 'root', issueId: 'I4888', status: 'idle',
      model: 'codex', workDir: root, workspace: { kind: 'dir', root },
    } });
    const seq = await ctx.postTurn(id, 'build 36 MiB dmg and update app.txt');
    const db = ctx.db.raw;
    const reply = await waitForValue(() => db.prepare(
      "SELECT summary, meta FROM messages_meta WHERE actor_id=? AND role='assistant'",
    ).get(id), 30_000);
    const meta = JSON.parse(String(reply.meta));
    assert.equal(meta.failed, false);
    assert.notEqual(ctx.drained(seq), null);
    assert.equal(reply.summary, '36 MiB deliverable ready');
    assert.equal(fs.readFileSync(path.join(root, 'app.txt'), 'utf8'), 'peer-with-36mib-dmg\n');

    const hostReport = path.join(ctx.dir, 'deliverables/I4888/report.md');
    const hostDmg = path.join(ctx.dir, 'deliverables/I4888/release/leaf-installer.dmg');
    assert.equal(fs.readFileSync(hostReport, 'utf8'), '# 36 MiB build ok\n');
    assert.equal(fs.statSync(hostDmg).size, totalBytes);
    const actualSha = createHash('sha256').update(fs.readFileSync(hostDmg)).digest('hex');
    assert.equal(actualSha, expectedSha);
    assert.equal(fs.readdirSync(path.dirname(hostDmg)).some(f => f.startsWith('.leaf-deliv-')), false);
    // Verify the deliverable was transmitted as 8 MiB chunks (never a single >32 MiB CAS blob).
    assert.equal(ctx.cas.getSync(expectedSha), null);

    // Force the node to fetch a new final chunk over HTTP, even with a warm CAS.
    fs.appendFileSync(hostDmg, 'host edit');
    const base = fs.readFileSync(hostDmg);
    expectedSha = computeSha256(base);
    const next = await ctx.postTurn(id, 'revise the installer');
    await waitForCondition(() => ctx.drained(next) != null, 30_000);
    assert.equal(computeSha256(fs.readFileSync(hostDmg)), createHash('sha256').update(base).update('remote revision').digest('hex'));
    await waitForCondition(() => fs.readdirSync(path.dirname(hostDmg)).length === 1);
    assert.equal(ctx.cas.getSync(expectedSha), null);
  });
});

it('batches 1024 tracked changes and hashes filtered, binary and empty bases separately', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-git-batch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const cas = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
  const files: Record<string, string> = {
    '.gitattributes': '*.cmd text eol=crlf\n*.bin -text\n',
    'empty.bin': '',
    // Same Git blob, different checkout bytes.
    'shared.cmd': 'a\r\nb\r\n',
    'shared.bin': 'a\nb\n',
  };
  for (let i = 3; i < 1024; i++) {
    files[`file ${i}.${i % 2 ? 'cmd' : 'bin'}`] = i % 2 ? `a\r\n${i}\r\n` : `a\0b\n${i}`;
  }
  await initTempGitRepo(repo, { files });
  const before = await captureGitWorkspaceBefore(repo, t.signal);
  for (const name of Object.keys(files)) {
    if (name !== '.gitattributes') fs.writeFileSync(path.join(repo, name), 'changed');
  }
  const trace = path.join(dir, 'git-trace.jsonl');
  const saved = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  const start = performance.now();
  const { artifacts } = await collectGitWorkspaceChanges(repo, before, cas, t.signal, true).finally(() => {
    if (saved === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = saved;
  });
  const elapsed = Math.round(performance.now() - start);
  const count = fs.readFileSync(trace, 'utf8').split('\n').filter(line => line && JSON.parse(line).event === 'start').length;
  t.diagnostic(`${count} Git processes in ${elapsed}ms`);
  assert.ok(count > 0 && count <= 8, `expected batched Git, got ${count} processes`);
  assert.equal(artifacts.length, 1024);
  for (const artifact of artifacts) {
    assert.equal(artifact.action, 'modified');
    assert.equal(artifact.baseSha256, computeSha256(Buffer.from(files[artifact.path]!)), artifact.path);
  }
});

it('counts actual artifacts including deletions, tolerating unchanged dirty paths at 8448', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-git-count-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const cas = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
  await initTempGitRepo(repo, { files: { 'z.txt': 'original' } });
  fs.writeFileSync(path.join(repo, 'dirty'), 'unchanged');
  const before = await captureGitWorkspaceBefore(repo, t.signal);
  for (let i = 0; i < 8448; i++) fs.writeFileSync(path.join(repo, `extra-${i}`), 'new');
  const result = await collectGitWorkspaceChanges(repo, before, cas, t.signal, true);
  assert.equal(result.artifacts.length, 8448);
  fs.unlinkSync(path.join(repo, 'z.txt'));
  await assert.rejects(collectGitWorkspaceChanges(repo, before, cas, t.signal, true),
    (err: unknown) => err instanceof SnapshotTooLargeError && /8449 > 8448 files/.test(err.message));
});

describe('Git incremental bundle sync (gitSync) E2E', () => {
  it('1. syncs 1050+ file Git repo (Turn 1 full bundle -> .git intact & .gitignore-aware return -> Turn 2 incremental bundle -> Turn 3 zero-bundle patch)', async () => {
    const { repoDir, commit1 } = createLargeGitRepo(1050);
    // Add host uncommitted tracked edit + host untracked file + host ignored artifact before Turn 1.
    fs.writeFileSync(path.join(repoDir, 'src-main.ts'), 'export const greeting = "v1-host-dirty";\n');
    fs.writeFileSync(path.join(repoDir, 'host-untracked.txt'), 'from-host-untracked\n');
    fs.mkdirSync(path.join(repoDir, '.build'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.build', 'host-only.o'), 'ignored-on-host');

    const observed: Array<{
      turn: number;
      cwd: string;
      hasGit: boolean;
      remoteHead: string;
      trackedCount: number;
      srcMain: string;
      hostUntracked: string | null;
      sawPersistentBuildCache: boolean;
    }> = [];
    let turnNum = 0;

    const drivers = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req: TurnRequest) {
        turnNum += 1;
        const cwd = req.cwd!;
        const hasGit = fs.existsSync(path.join(cwd, '.git'));
        const remoteHead = hasGit ? gitSync(cwd, ['rev-parse', 'HEAD']) : '';
        const trackedCount = hasGit ? gitSync(cwd, ['ls-files']).split('\n').filter(Boolean).length : 0;
        const srcMain = fs.readFileSync(path.join(cwd, 'src-main.ts'), 'utf8');
        const hostUntrackedPath = path.join(cwd, 'host-untracked.txt');
        const hostUntracked = fs.existsSync(hostUntrackedPath) ? fs.readFileSync(hostUntrackedPath, 'utf8') : null;
        const buildCacheFile = path.join(cwd, '.build', 'remote-cache.o');
        const sawPersistentBuildCache = fs.existsSync(buildCacheFile);

        observed.push({
          turn: turnNum,
          cwd,
          hasGit,
          remoteHead,
          trackedCount,
          srcMain,
          hostUntracked,
          sawPersistentBuildCache,
        });

        if (turnNum === 1) {
          // Mutate tracked, add new source file, delete tracked file.
          fs.writeFileSync(path.join(cwd, 'src-main.ts'), 'export const greeting = "v1-remote-edited";\n');
          fs.writeFileSync(path.join(cwd, 'remote-added.ts'), 'export const added = 42;\n');
          fs.unlinkSync(path.join(cwd, 'to-delete.ts'));

          // Generate ignored build outputs and symlinks that MUST NOT poison workspace or upload back.
          fs.mkdirSync(path.join(cwd, '.build'), { recursive: true });
          fs.writeFileSync(buildCacheFile, 'swift-build-cache-bytes');
          fs.mkdirSync(path.join(cwd, 'node_modules', 'fake-pkg'), { recursive: true });
          fs.writeFileSync(path.join(cwd, 'node_modules', 'fake-pkg', 'index.js'), 'module.exports = 1;');
          fs.mkdirSync(path.join(cwd, 'custom-cache'), { recursive: true });
          fs.writeFileSync(path.join(cwd, 'custom-cache', 'blob.bin'), Buffer.alloc(1024, 7));
          fs.writeFileSync(path.join(cwd, 'temp.generated.tmp'), 'ephemeral');
          if (process.platform !== 'win32') {
            fs.symlinkSync('/etc/hosts', path.join(cwd, 'custom-cache', 'ext-link'));
          }
          yield { type: 'completed', text: 'turn-1-done', sessionId: 'sess-git-1', latencyMs: 5 };
        } else if (turnNum === 2) {
          fs.writeFileSync(path.join(cwd, 'src-main.ts'), 'export const greeting = "v2-remote-edited";\n');
          yield { type: 'completed', text: 'turn-2-done', sessionId: 'sess-git-1', latencyMs: 5 };
        } else {
          fs.writeFileSync(path.join(cwd, 'src-main.ts'), 'export const greeting = "v3-remote-edited";\n');
          yield { type: 'completed', text: 'turn-3-done', sessionId: 'sess-git-1', latencyMs: 5 };
        }
      }),
    ]);

    const ctx = await setupGatewayAndNode({ drivers });
    const manifests: Array<Record<string, unknown>> = [];
    try {
      await waitForCondition(
        () => ctx.gateway.nodeBridge.listNodes().some((n) => n.nodeId === 'peer-gitsync-1' && n.features?.includes(GIT_SYNC_FEATURE)) === true,
        5_000,
      );

      // Capture dispatched manifests via WSS server dispatch hook.
      const origDispatch = ctx.gateway.nodeBridge.dispatchTurn.bind(ctx.gateway.nodeBridge);
      ctx.gateway.nodeBridge.dispatchTurn = (nodeId, frame) => {
        if (frame.inputManifestSha256) {
          const blob = ctx.cas.getSync(frame.inputManifestSha256);
          if (blob) manifests.push(JSON.parse(blob.data.toString('utf8')));
        }
        return origDispatch(nodeId, frame);
      };

      const workspace = { kind: 'dir', root: repoDir };
      await ctx.client.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-gitsync',
          kind: 'worker',
          name: 'GitSync Worker',
          status: 'idle',
          parentId: 'root',
          issueId: 'I3519',
          model: 'codex',
          workDir: repoDir,
          workspace,
        },
      });

      // Turn 1: full bundle sync
      const seq1 = await ctx.postTurn('w-gitsync', 'Turn 1: edit src-main.ts in 1050+ file repo');
      await waitForCondition(() => ctx.drained(seq1) != null, 15_000);

      assert.equal(observed.length, 1);
      assert.equal(observed[0]!.hasGit, true, 'remote workspace must have a real .git repo');
      assert.equal(observed[0]!.remoteHead, commit1);
      assert.ok(observed[0]!.trackedCount >= 1054, `expected >=1054 tracked files, got ${observed[0]!.trackedCount}`);
      assert.equal(observed[0]!.srcMain, 'export const greeting = "v1-host-dirty";\n');
      assert.equal(observed[0]!.hostUntracked, 'from-host-untracked\n');

      // Verify Turn 1 manifest used gitSync full bundle (not files[])
      assert.equal(manifests.length, 1);
      const gs1 = manifests[0]!.gitSync as Record<string, unknown>;
      assert.ok(gs1, 'Turn 1 manifest must contain gitSync');
      assert.equal(manifests[0]!.files, undefined, 'Turn 1 gitSync manifest must not contain files[]');
      assert.equal(gs1.mode, 'bundle');
      assert.equal(gs1.baseCommit, commit1);
      assert.equal(gs1.incremental, undefined);
      assert.equal(typeof gs1.bundleSha256, 'string');
      const fullBundleSize = ctx.cas.getSync(gs1.bundleSha256 as string)!.data.byteLength;

      // Verify Turn 1 changes applied to host AND ignored outputs were NOT uploaded to host
      assert.equal(fs.readFileSync(path.join(repoDir, 'src-main.ts'), 'utf8'), 'export const greeting = "v1-remote-edited";\n');
      assert.equal(fs.readFileSync(path.join(repoDir, 'remote-added.ts'), 'utf8'), 'export const added = 42;\n');
      assert.equal(fs.existsSync(path.join(repoDir, 'to-delete.ts')), false);
      assert.equal(fs.existsSync(path.join(repoDir, '.build', 'remote-cache.o')), false, '.build/ must not be uploaded back');
      assert.equal(fs.existsSync(path.join(repoDir, 'node_modules')), false, 'node_modules/ must not be uploaded back');
      assert.equal(fs.existsSync(path.join(repoDir, 'custom-cache')), false, 'custom-cache/ must not be uploaded back');
      assert.equal(fs.existsSync(path.join(repoDir, 'temp.generated.tmp')), false, '*.generated.tmp must not be uploaded back');

      // Turn 2: commit changes on host + add a small new uncommitted edit -> expect incremental bundle
      gitSync(repoDir, ['add', '-A']);
      gitSync(repoDir, ['commit', '-m', 'commit turn 1 changes']);
      const commit2 = gitSync(repoDir, ['rev-parse', 'HEAD']);
      assert.notEqual(commit2, commit1);
      fs.writeFileSync(path.join(repoDir, 'src-main.ts'), 'export const greeting = "v2-host-dirty";\n');

      const seq2 = await ctx.postTurn('w-gitsync', 'Turn 2: incremental sync check');
      await waitForCondition(() => ctx.drained(seq2) != null, 15_000);

      assert.equal(observed.length, 2);
      assert.equal(observed[1]!.cwd, observed[0]!.cwd, 'must reuse persistent workspace dir');
      assert.equal(observed[1]!.remoteHead, commit2);
      assert.equal(observed[1]!.srcMain, 'export const greeting = "v2-host-dirty";\n');
      assert.equal(observed[1]!.sawPersistentBuildCache, true, 'persistent .build/ cache must survive incremental sync');

      assert.equal(manifests.length, 2);
      const gs2 = manifests[1]!.gitSync as Record<string, unknown>;
      assert.equal(gs2.mode, 'bundle');
      assert.equal(gs2.incremental, true, 'Turn 2 must use incremental bundle');
      assert.equal(gs2.parentCommit, commit1);
      assert.equal(gs2.baseCommit, commit2);
      assert.equal(typeof gs2.bundleSha256, 'string');
      const incBundleSize = ctx.cas.getSync(gs2.bundleSha256 as string)!.data.byteLength;
      assert.ok(
        incBundleSize < fullBundleSize / 5,
        `expected incremental bundle (${incBundleSize}B) << full bundle (${fullBundleSize}B)`,
      );
      assert.equal(fs.readFileSync(path.join(repoDir, 'src-main.ts'), 'utf8'), 'export const greeting = "v2-remote-edited";\n');

      // Turn 3: same HEAD (no new host commit), only uncommitted edit -> expect ZERO bundle transfer
      const seq3 = await ctx.postTurn('w-gitsync', 'Turn 3: same HEAD patch-only sync');
      await waitForCondition(() => ctx.drained(seq3) != null, 15_000);

      assert.equal(observed.length, 3);
      assert.equal(observed[2]!.remoteHead, commit2);
      assert.equal(observed[2]!.srcMain, 'export const greeting = "v2-remote-edited";\n');
      const gs3 = manifests[2]!.gitSync as Record<string, unknown>;
      assert.equal(gs3.incremental, true);
      assert.equal(gs3.baseCommit, commit2);
      assert.equal(gs3.bundleSha256, undefined, 'Turn 3 with unchanged HEAD must omit bundleSha256');
      assert.equal(typeof gs3.patchSha256, 'string', 'Turn 3 with uncommitted edit must send patchSha256');
      assert.equal(fs.readFileSync(path.join(repoDir, 'src-main.ts'), 'utf8'), 'export const greeting = "v3-remote-edited";\n');
    } finally {
      await ctx.cleanup();
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('2. falls back smoothly to standard remote-cas for non-Git directories and for legacy nodes without git-sync:v1', async () => {
    // Part A: Non-Git directory on gitSync-capable node -> falls back to files[]
    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-nongit-ws-'));
    fs.writeFileSync(path.join(nonGitDir, 'notes.txt'), 'hello non-git\n');

    const drivers = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req: TurnRequest) {
        const cwd = req.cwd!;
        assert.equal(fs.existsSync(path.join(cwd, '.git')), false);
        assert.equal(fs.readFileSync(path.join(cwd, 'notes.txt'), 'utf8'), 'hello non-git\n');
        fs.writeFileSync(path.join(cwd, 'notes.txt'), 'updated non-git\n');
        yield { type: 'completed', text: 'non-git-ok', sessionId: 'sess-nongit', latencyMs: 2 };
      }),
    ]);

    const ctx = await setupGatewayAndNode({ drivers, nodeId: 'peer-fallback-1' });
    const manifests: Array<Record<string, unknown>> = [];
    try {
      await waitForCondition(
        () => ctx.gateway.nodeBridge.listNodes().some((n) => n.nodeId === 'peer-fallback-1') === true,
        5_000,
      );
      const origDispatch = ctx.gateway.nodeBridge.dispatchTurn.bind(ctx.gateway.nodeBridge);
      ctx.gateway.nodeBridge.dispatchTurn = (nodeId, frame) => {
        if (frame.inputManifestSha256) {
          const blob = ctx.cas.getSync(frame.inputManifestSha256);
          if (blob) manifests.push(JSON.parse(blob.data.toString('utf8')));
        }
        return origDispatch(nodeId, frame);
      };

      await ctx.client.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-nongit',
          kind: 'worker',
          name: 'NonGit Worker',
          status: 'idle',
          parentId: 'root',
          issueId: 'I3519',
          model: 'codex',
          workDir: nonGitDir,
          workspace: { kind: 'dir', root: nonGitDir },
        },
      });
      const seq = await ctx.postTurn('w-nongit', 'edit notes.txt');
      await waitForCondition(() => ctx.drained(seq) != null, 10_000);
      assert.equal(manifests.length, 1);
      assert.equal(manifests[0]!.gitSync, undefined, 'non-Git dir must not use gitSync');
      assert.ok(Array.isArray(manifests[0]!.files), 'non-Git dir must fall back to files[]');
      assert.equal(fs.readFileSync(path.join(nonGitDir, 'notes.txt'), 'utf8'), 'updated non-git\n');

      // Part B: Legacy 0.1.1 node (no GIT_SYNC_FEATURE) on a Git repo -> must fall back to files[]
      await ctx.peer.stop('switch_to_legacy_node');
      const legacyRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-legacy-repo-'));
      try {
        gitSync(legacyRepo, ['init']);
        gitSync(legacyRepo, ['config', 'user.email', 'test@leaf.local']);
        gitSync(legacyRepo, ['config', 'user.name', 'Leaf Test']);
        fs.writeFileSync(path.join(legacyRepo, 'app.ts'), 'export const legacy = 1;\n');
        gitSync(legacyRepo, ['add', '.']);
        gitSync(legacyRepo, ['commit', '-m', 'init']);

        // Pair a legacy node that does NOT advertise GIT_SYNC_FEATURE.
        const legacyDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-legacy-peer-'));
        const minted = await (async () => {
          let stdout = '';
          const code = await runLeafNodeCli(['pair-code', '--label', 'legacy-011', '--url', ctx.base, '--json'], {
            env: { HOME: legacyDataDir },
            stdout: (s) => { stdout += s; },
            stderr: () => {},
          });
          assert.equal(code, 0);
          return JSON.parse(stdout);
        })();
        const paired = await (async () => {
          let stdout = '';
          const code = await runLeafNodeCli(
            ['pair', '--code', minted.code, '--node-id', 'legacy-011', '--data-dir', legacyDataDir, '--url', ctx.base, '--json'],
            {
              env: { HOME: legacyDataDir },
              stdout: (s) => { stdout += s; },
              stderr: () => {},
            },
          );
          assert.equal(code, 0);
          return JSON.parse(stdout);
        })();
        const identityDoc = JSON.parse(fs.readFileSync(paired.identityPath, 'utf8'));
        let legacyReceivedTurn: TurnAssignFrame | null = null;
        const legacyClient = new NodeWssClient({
          nodeId: 'legacy-011',
          url: `ws://127.0.0.1:${ctx.addr.port}/ws/node`,
          privateKeyPem: identityDoc.privateKeyPem,
          placement: 'desktop',
          transportMode: 'remote-cas',
          capabilities: ['git:repos'],
          appVersion: '0.1.1',
          getRuntimes: () => [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
          onTurn: async (turn) => {
            legacyReceivedTurn = turn;
            return { outcome: 'ok' };
          },
        });
        await legacyClient.connect();
        try {
          await waitForCondition(
            () => ctx.gateway.nodeBridge.listNodes().some((n) => n.nodeId === 'legacy-011') === true,
            5_000,
          );
          await ctx.client.request({
            op: 'actor.upsert',
            actor: {
              id: 'w-legacy',
              kind: 'worker',
              name: 'Legacy Worker',
              status: 'idle',
              parentId: 'root',
              issueId: 'I3519',
              model: 'codex',
              workDir: legacyRepo,
              workspace: { kind: 'dir', root: legacyRepo },
            },
          });
          await ctx.postTurn('w-legacy', 'run on legacy 0.1.1 node', ['git:repos']);
          await waitForCondition(() => legacyReceivedTurn !== null, 10_000);
          assert.ok(legacyReceivedTurn!.inputManifestSha256);
          const legacyManifest = JSON.parse(ctx.cas.getSync(legacyReceivedTurn!.inputManifestSha256!)!.data.toString('utf8'));
          assert.equal(legacyManifest.gitSync, undefined, 'legacy node without git-sync:v1 must NOT receive gitSync');
          assert.ok(Array.isArray(legacyManifest.files), 'legacy node must receive standard files[]');
          assert.ok(legacyManifest.files.some((f: { path: string }) => f.path === 'app.ts'));
        } finally {
          await legacyClient.close().catch(() => {});
          fs.rmSync(legacyDataDir, { recursive: true, force: true });
        }
      } finally {
        fs.rmSync(legacyRepo, { recursive: true, force: true });
      }
    } finally {
      await ctx.cleanup();
      fs.rmSync(nonGitDir, { recursive: true, force: true });
    }
  });

  it('3. self-heals when remote persistent .git is wiped mid-session by clearing lastSyncedCommit and falling back to full bundle', async () => {
    const { repoDir } = createLargeGitRepo(20);
    let remoteCwd = '';
    let turnNum = 0;

    const drivers = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req: TurnRequest) {
        turnNum += 1;
        remoteCwd = req.cwd!;
        fs.writeFileSync(path.join(remoteCwd, 'src-main.ts'), `export const greeting = "heal-t${turnNum}";\n`);
        yield { type: 'completed', text: `heal-${turnNum}`, sessionId: 'sess-heal', latencyMs: 2 };
      }),
    ]);

    const ctx = await setupGatewayAndNode({ drivers, nodeId: 'peer-heal-1' });
    const manifests: Array<Record<string, unknown>> = [];
    try {
      await waitForCondition(
        () => ctx.gateway.nodeBridge.listNodes().some((n) => n.nodeId === 'peer-heal-1') === true,
        5_000,
      );
      const origDispatch = ctx.gateway.nodeBridge.dispatchTurn.bind(ctx.gateway.nodeBridge);
      ctx.gateway.nodeBridge.dispatchTurn = (nodeId, frame) => {
        if (frame.inputManifestSha256) {
          const blob = ctx.cas.getSync(frame.inputManifestSha256);
          if (blob) manifests.push(JSON.parse(blob.data.toString('utf8')));
        }
        return origDispatch(nodeId, frame);
      };

      await ctx.client.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-heal',
          kind: 'worker',
          name: 'Heal Worker',
          status: 'idle',
          parentId: 'root',
          issueId: 'I3519',
          model: 'codex',
          workDir: repoDir,
          workspace: { kind: 'dir', root: repoDir },
        },
      });

      const seq1 = await ctx.postTurn('w-heal', 'turn 1');
      await waitForCondition(() => ctx.drained(seq1) != null, 10_000);
      assert.ok(remoteCwd && fs.existsSync(path.join(remoteCwd, '.git')));

      // Simulate complete remote Git state loss (both workspace .git and shared bare-repo pool) + new commit on host.
      fs.rmSync(path.join(remoteCwd, '.git'), { recursive: true, force: true });
      fs.rmSync(path.resolve(remoteCwd, '..', '..', '..', 'git-pools'), { recursive: true, force: true });
      gitSync(repoDir, ['add', '-A']);
      gitSync(repoDir, ['commit', '-m', 'second commit']);

      const seq2 = await ctx.postTurn('w-heal', 'turn 2 after remote .git wiped');
      // First attempt fails with remote_cas_git_sync_base_missing, Gateway invalidates lastSyncedCommit,
      // and retry succeeds with a full bundle!
      await waitForCondition(() => ctx.drained(seq2) != null, 15_000);
      assert.equal(fs.readFileSync(path.join(repoDir, 'src-main.ts'), 'utf8'), 'export const greeting = "heal-t2";\n');
      assert.ok(manifests.length >= 3, 'expected Turn 1 full, Turn 2 incremental (fail), Turn 2 retry full');
      assert.equal((manifests[1]!.gitSync as Record<string, unknown>).incremental, true);
      assert.equal((manifests[manifests.length - 1]!.gitSync as Record<string, unknown>).incremental, undefined);
    } finally {
      await ctx.cleanup();
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('4. [P1-1] aborts with remote_cas_unsafe_artifact instead of emitting false deletion when a tracked file becomes a symlink or hardlink', async (t) => {
    if (process.platform === 'win32') return t.skip('[PLATFORM_ONLY] requires POSIX filesystem/process semantics');
    const { repoDir } = createLargeGitRepo(5);
    const casDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gitsync-p11-cas-'));
    try {
      const cas = new LocalCasBlobStore({ rootDir: casDir });
      const ac = new AbortController();

      // Case A: replacing an existing tracked file with a symlink MUST throw, never emit `deleted`.
      const beforeA = await captureGitWorkspaceBefore(repoDir, ac.signal);
      fs.unlinkSync(path.join(repoDir, 'src-main.ts'));
      fs.symlinkSync('/etc/hosts', path.join(repoDir, 'src-main.ts'));
      await assert.rejects(
        () => collectGitWorkspaceChanges(repoDir, beforeA, cas, ac.signal, true),
        /remote_cas_unsafe_artifact:src-main\.ts:symlink/,
      );

      // Restore and verify Case B: hardlink (nlink > 1) MUST throw, never emit `deleted`.
      fs.unlinkSync(path.join(repoDir, 'src-main.ts'));
      gitSync(repoDir, ['checkout', '--', 'src-main.ts']);
      const beforeB = await captureGitWorkspaceBefore(repoDir, ac.signal);
      fs.linkSync(path.join(repoDir, 'src-main.ts'), path.join(repoDir, 'hardlink-alias.ts'));
      fs.writeFileSync(path.join(repoDir, 'src-main.ts'), 'export const greeting = "hardlinked-edit";\n');
      await assert.rejects(
        () => collectGitWorkspaceChanges(repoDir, beforeB, cas, ac.signal, true),
        /remote_cas_unsafe_artifact:.*:hardlink/,
      );

      // Clean up hardlink and verify genuine ENOENT deletion still produces action === 'deleted' with baseExecutable.
      fs.unlinkSync(path.join(repoDir, 'hardlink-alias.ts'));
      gitSync(repoDir, ['checkout', '--', 'src-main.ts']);
      const beforeC = await captureGitWorkspaceBefore(repoDir, ac.signal);
      fs.unlinkSync(path.join(repoDir, 'to-delete.ts'));
      const res = await collectGitWorkspaceChanges(repoDir, beforeC, cas, ac.signal, true);
      assert.equal(res.artifacts.length, 1);
      assert.equal(res.artifacts[0]!.path, 'to-delete.ts');
      assert.equal(res.artifacts[0]!.action, 'deleted');
      assert.equal(typeof res.artifacts[0]!.baseSha256, 'string');
      assert.equal(typeof res.artifacts[0]!.baseExecutable, 'boolean');
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(casDir, { recursive: true, force: true });
    }
  });

  it('5. [P1-5] recovers cleanly from an empty .git dir or corrupt .git/index while preserving .build/ cache', async () => {
    const { repoDir, commit1 } = createLargeGitRepo(5);
    const casDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gitsync-p15-cas-'));
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gitsync-p15-ws-'));
    const turnDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gitsync-p15-turn-'));
    try {
      const cas = new LocalCasBlobStore({ rootDir: casDir });
      const bundlePath = path.join(turnDir, 'src.bundle');
      gitSync(repoDir, ['bundle', 'create', bundlePath, 'HEAD']);
      const bundleBuf = fs.readFileSync(bundlePath);
      const bundleSha = cas.putSync(bundleBuf).sha256;
      fs.rmSync(bundlePath, { force: true });

      const ac = new AbortController();
      // Preserve an ignored build cache in wsDir across recovery.
      fs.mkdirSync(path.join(wsDir, '.build'), { recursive: true });
      fs.writeFileSync(path.join(wsDir, '.build', 'keep.o'), 'cached-object');

      // Case A: leftover empty `.git` directory -> full hydration must reset `.git` and recover.
      fs.mkdirSync(path.join(wsDir, '.git'), { recursive: true });
      await hydrateGitSyncWorkspace({
        workspaceDir: wsDir,
        turnDir,
        gitSync: { mode: 'bundle', baseCommit: commit1, bundleSha256: bundleSha },
        blobBuffers: new Map([[bundleSha, bundleBuf]]),
        blobStore: cas,
        signal: ac.signal,
      });
      assert.equal(gitSync(wsDir, ['rev-parse', 'HEAD']), commit1);
      assert.equal(fs.readFileSync(path.join(wsDir, '.build', 'keep.o'), 'utf8'), 'cached-object');

      // Case B: corrupt `.git/index` -> incremental reports base_missing, and full retry recovers while keeping `.build/`.
      fs.writeFileSync(path.join(wsDir, '.git', 'index'), Buffer.from('CORRUPT-INDEX-BYTES-XXXX'));
      await assert.rejects(
        () =>
          hydrateGitSyncWorkspace({
            workspaceDir: wsDir,
            turnDir,
            gitSync: { mode: 'bundle', baseCommit: commit1, incremental: true, parentCommit: commit1 },
            blobBuffers: new Map(),
            blobStore: cas,
            signal: ac.signal,
          }),
        /remote_cas_git_sync_base_missing/,
      );

      await hydrateGitSyncWorkspace({
        workspaceDir: wsDir,
        turnDir,
        gitSync: { mode: 'bundle', baseCommit: commit1, bundleSha256: bundleSha },
        blobBuffers: new Map([[bundleSha, bundleBuf]]),
        blobStore: cas,
        signal: ac.signal,
      });
      assert.equal(gitSync(wsDir, ['rev-parse', 'HEAD']), commit1);
      assert.equal(fs.readFileSync(path.join(wsDir, '.build', 'keep.o'), 'utf8'), 'cached-object');
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(casDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
      fs.rmSync(turnDir, { recursive: true, force: true });
    }
  });

  it('6. applies uncommitted.gitignore changes (patch & untracked) before git clean -fd in both normal sync and empty-.git recovery', async () => {
    const casDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gitsync-r2-cas-'));
    const repoA = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gitsync-r2-repoA-'));
    const wsA = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gitsync-r2-wsA-'));
    const repoB = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gitsync-r2-repoB-'));
    const wsB = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gitsync-r2-wsB-'));
    const turnDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gitsync-r2-turn-'));
    try {
      const cas = new LocalCasBlobStore({ rootDir: casDir });
      const ac = new AbortController();

      // Case A: Normal incremental sync where uncommitted patch changes tracked `.gitignore`
      // from `generated.ts` to `.build/` + `node_modules/`.
      gitSync(repoA, ['init']);
      gitSync(repoA, ['config', 'user.email', 'test@leaf.local']);
      gitSync(repoA, ['config', 'user.name', 'Leaf Test']);
      fs.writeFileSync(path.join(repoA, '.gitignore'), 'generated.ts\n');
      fs.writeFileSync(path.join(repoA, 'app.ts'), 'export const a = 1;\n');
      gitSync(repoA, ['add', '.']);
      gitSync(repoA, ['commit', '-m', 'init with old gitignore']);
      const commitA = gitSync(repoA, ['rev-parse', 'HEAD']);

      const bundleAPath = path.join(turnDir, 'a.bundle');
      gitSync(repoA, ['bundle', 'create', bundleAPath, 'HEAD']);
      const bundleABuf = fs.readFileSync(bundleAPath);
      const bundleASha = cas.putSync(bundleABuf).sha256;
      fs.rmSync(bundleAPath, { force: true });

      // Initial hydrate of wsA at commitA.
      await hydrateGitSyncWorkspace({
        workspaceDir: wsA,
        turnDir,
        gitSync: { mode: 'bundle', baseCommit: commitA, bundleSha256: bundleASha },
        blobBuffers: new Map([[bundleASha, bundleABuf]]),
        blobStore: cas,
        signal: ac.signal,
      });

      // Populate wsA with `.build/`, `node_modules/`, and old `generated.ts`.
      fs.mkdirSync(path.join(wsA, '.build'), { recursive: true });
      fs.writeFileSync(path.join(wsA, '.build', 'cache.o'), 'keep-build-cache');
      fs.mkdirSync(path.join(wsA, 'node_modules', 'pkg'), { recursive: true });
      fs.writeFileSync(path.join(wsA, 'node_modules', 'pkg', 'index.js'), 'keep-node-modules');
      fs.writeFileSync(path.join(wsA, 'generated.ts'), 'stale-unignored-file');

      // Host uncommitted change: update `.gitignore` to ignore `.build/` and `node_modules/` (drop `generated.ts`),
      // plus add a staged new file to verify patch-created files survive `git clean -fd`.
      fs.writeFileSync(path.join(repoA, '.gitignore'), '.build/\nnode_modules/\n');
      fs.writeFileSync(path.join(repoA, 'staged-new.ts'), 'export const staged = true;\n');
      gitSync(repoA, ['add', 'staged-new.ts']);
      const patchABuf = execFileSync('git', ['diff', '--no-ext-diff', '--binary', commitA], {
        cwd: repoA,
        encoding: 'buffer',
      });
      const patchASha = cas.putSync(patchABuf).sha256;

      await hydrateGitSyncWorkspace({
        workspaceDir: wsA,
        turnDir,
        gitSync: { mode: 'bundle', baseCommit: commitA, incremental: true, parentCommit: commitA, patchSha256: patchASha },
        blobBuffers: new Map([[patchASha, patchABuf]]),
        blobStore: cas,
        signal: ac.signal,
      });

      assert.equal(fs.readFileSync(path.join(wsA, '.build', 'cache.o'), 'utf8'), 'keep-build-cache');
      assert.equal(fs.readFileSync(path.join(wsA, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'keep-node-modules');
      assert.equal(fs.existsSync(path.join(wsA, 'generated.ts')), false, 'newly unignored leftover must be cleaned');
      assert.equal(fs.readFileSync(path.join(wsA, 'staged-new.ts'), 'utf8'), 'export const staged = true;\n');

      // Case B: Empty `.git` full recovery where new `.gitignore` arrives via `untrackedFiles`.
      gitSync(repoB, ['init']);
      gitSync(repoB, ['config', 'user.email', 'test@leaf.local']);
      gitSync(repoB, ['config', 'user.name', 'Leaf Test']);
      fs.writeFileSync(path.join(repoB, 'index.ts'), 'export const b = 1;\n');
      gitSync(repoB, ['add', '.']);
      gitSync(repoB, ['commit', '-m', 'init without gitignore']);
      const commitB = gitSync(repoB, ['rev-parse', 'HEAD']);

      const bundleBPath = path.join(turnDir, 'b.bundle');
      gitSync(repoB, ['bundle', 'create', bundleBPath, 'HEAD']);
      const bundleBBuf = fs.readFileSync(bundleBPath);
      const bundleBSha = cas.putSync(bundleBBuf).sha256;
      fs.rmSync(bundleBPath, { force: true });

      fs.mkdirSync(path.join(wsB, '.git'), { recursive: true }); // leftover empty .git
      fs.mkdirSync(path.join(wsB, '.build'), { recursive: true });
      fs.writeFileSync(path.join(wsB, '.build', 'keep.o'), 'build-cache-b');
      fs.mkdirSync(path.join(wsB, 'node_modules', 'dep'), { recursive: true });
      fs.writeFileSync(path.join(wsB, 'node_modules', 'dep', 'a.js'), 'dep-b');
      fs.writeFileSync(path.join(wsB, 'stale.txt'), 'should-be-cleaned');

      const giBuf = Buffer.from('.build/\nnode_modules/\n', 'utf8');
      const giSha = cas.putSync(giBuf).sha256;
      const srcBuf = Buffer.from('export const extra = 1;\n', 'utf8');
      const srcSha = cas.putSync(srcBuf).sha256;

      await hydrateGitSyncWorkspace({
        workspaceDir: wsB,
        turnDir,
        gitSync: {
          mode: 'bundle',
          baseCommit: commitB,
          bundleSha256: bundleBSha,
          untrackedFiles: [
            { path: '.gitignore', sha256: giSha },
            { path: 'extra.ts', sha256: srcSha },
          ],
        },
        blobBuffers: new Map([
          [bundleBSha, bundleBBuf],
          [giSha, giBuf],
          [srcSha, srcBuf],
        ]),
        blobStore: cas,
        signal: ac.signal,
      });

      assert.equal(gitSync(wsB, ['rev-parse', 'HEAD']), commitB);
      assert.equal(fs.readFileSync(path.join(wsB, '.build', 'keep.o'), 'utf8'), 'build-cache-b');
      assert.equal(fs.readFileSync(path.join(wsB, 'node_modules', 'dep', 'a.js'), 'utf8'), 'dep-b');
      assert.equal(fs.existsSync(path.join(wsB, 'stale.txt')), false, 'stale untracked file must be cleaned');
      assert.equal(fs.readFileSync(path.join(wsB, '.gitignore'), 'utf8'), '.build/\nnode_modules/\n');
      assert.equal(fs.readFileSync(path.join(wsB, 'extra.ts'), 'utf8'), 'export const extra = 1;\n');
    } finally {
      fs.rmSync(casDir, { recursive: true, force: true });
      fs.rmSync(repoA, { recursive: true, force: true });
      fs.rmSync(wsA, { recursive: true, force: true });
      fs.rmSync(repoB, { recursive: true, force: true });
      fs.rmSync(wsB, { recursive: true, force: true });
      fs.rmSync(turnDir, { recursive: true, force: true });
    }
  });

  it('7. reuses remote workspace across incremental and full-bundle fallback rounds when dirty Git root has staged uncommitted feature.ts', async () => {
    const { repoDir, commit1 } = createLargeGitRepo(10);
    // Stage a brand-new uncommitted file on the dirty host Git root.
    fs.writeFileSync(path.join(repoDir, 'feature.ts'), 'export const feature = "v1-staged";\n');
    gitSync(repoDir, ['add', 'feature.ts']);

    const observed: Array<{
      turn: number;
      cwd: string;
      remoteHead: string;
      feature: string;
      staleLeftoverExists: boolean;
      buildCache: string | null;
    }> = [];
    let turnNum = 0;

    const drivers = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req: TurnRequest) {
        turnNum += 1;
        const cwd = req.cwd!;
        const buildCachePath = path.join(cwd, '.build', 'cache.o');
        observed.push({
          turn: turnNum,
          cwd,
          remoteHead: gitSync(cwd, ['rev-parse', 'HEAD']),
          feature: fs.readFileSync(path.join(cwd, 'feature.ts'), 'utf8'),
          staleLeftoverExists: fs.existsSync(path.join(cwd, 'stale-turn1.ts')),
          buildCache: fs.existsSync(buildCachePath) ? fs.readFileSync(buildCachePath, 'utf8') : null,
        });
        if (turnNum === 1) {
          fs.mkdirSync(path.join(cwd, '.build'), { recursive: true });
          fs.writeFileSync(buildCachePath, 'keep-build-cache');
          fs.writeFileSync(path.join(cwd, 'stale-turn1.ts'), 'stale-untracked\n');
          fs.writeFileSync(path.join(cwd, 'src-main.ts'), 'export const greeting = "t1-edited";\n');
          yield { type: 'completed', text: 't1-ok', sessionId: 'sess-i5029', latencyMs: 2 };
        } else if (turnNum === 2) {
          fs.writeFileSync(path.join(cwd, 'feature.ts'), 'export const feature = "v2-remote-edited";\n');
          yield { type: 'completed', text: 't2-ok', sessionId: 'sess-i5029', latencyMs: 2 };
        } else if (turnNum === 3) {
          yield { type: 'completed', text: 't3-ok', sessionId: 'sess-i5029', latencyMs: 2 };
        } else {
          fs.writeFileSync(path.join(cwd, 'feature.ts'), 'export const feature = "v4-remote-final";\n');
          yield { type: 'completed', text: 't4-ok', sessionId: 'sess-i5029', latencyMs: 2 };
        }
      }),
    ]);

    const ctx = await setupGatewayAndNode({ drivers, nodeId: 'peer-i5029-1' });
    const manifests: Array<Record<string, unknown>> = [];
    try {
      await waitForCondition(
        () => ctx.gateway.nodeBridge.listNodes().some((n) => n.nodeId === 'peer-i5029-1') === true,
        5_000,
      );
      const origDispatch = ctx.gateway.nodeBridge.dispatchTurn.bind(ctx.gateway.nodeBridge);
      ctx.gateway.nodeBridge.dispatchTurn = (nodeId, frame) => {
        if (frame.inputManifestSha256) {
          const blob = ctx.cas.getSync(frame.inputManifestSha256);
          if (blob) manifests.push(JSON.parse(blob.data.toString('utf8')));
        }
        return origDispatch(nodeId, frame);
      };

      await ctx.client.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-i5029',
          kind: 'worker',
          name: 'I5029 Staged New File Worker',
          status: 'idle',
          parentId: 'root',
          issueId: 'I5029',
          model: 'codex',
          workDir: repoDir,
          workspace: { kind: 'dir', root: repoDir },
        },
      });

      // Turn 1: initial full bundle sync with staged uncommitted feature.ts.
      const seq1 = await ctx.postTurn('w-i5029', 'Turn 1: initial staged feature.ts');
      await waitForCondition(() => ctx.drained(seq1) != null, 15_000);
      assert.equal(observed.length, 1);
      assert.equal(observed[0]!.remoteHead, commit1);
      assert.equal(observed[0]!.feature, 'export const feature = "v1-staged";\n');
      assert.equal(fs.readFileSync(path.join(repoDir, 'src-main.ts'), 'utf8'), 'export const greeting = "t1-edited";\n');
      assert.equal((manifests[0]!.gitSync as Record<string, unknown>).incremental, undefined);
      assert.equal(typeof (manifests[0]!.gitSync as Record<string, unknown>).patchSha256, 'string');

      // Remove stale-turn1.ts on host and update staged feature.ts while keeping HEAD unchanged.
      fs.rmSync(path.join(repoDir, 'stale-turn1.ts'), { force: true });
      fs.writeFileSync(path.join(repoDir, 'feature.ts'), 'export const feature = "v2-staged-host";\n');
      gitSync(repoDir, ['add', 'feature.ts']);

      // Turn 2: same-HEAD incremental sync reusing the persistent remote workspace.
      const seq2 = await ctx.postTurn('w-i5029', 'Turn 2: incremental reuse with staged feature.ts');
      await waitForCondition(() => ctx.drained(seq2) != null, 15_000);
      assert.equal(observed.length, 2);
      assert.equal(observed[1]!.cwd, observed[0]!.cwd, 'Turn 2 must reuse remote workspace');
      assert.equal(observed[1]!.remoteHead, commit1);
      assert.equal(observed[1]!.feature, 'export const feature = "v2-staged-host";\n');
      assert.equal(observed[1]!.staleLeftoverExists, false, 'Turn 1 non-ignored leftover must be cleaned');
      assert.equal(observed[1]!.buildCache, 'keep-build-cache', 'ignored .build/ cache must survive reuse');
      assert.equal(fs.readFileSync(path.join(repoDir, 'feature.ts'), 'utf8'), 'export const feature = "v2-remote-edited";\n');
      const gs2 = manifests[1]!.gitSync as Record<string, unknown>;
      assert.equal(gs2.incremental, true);
      assert.equal(gs2.bundleSha256, undefined);
      assert.equal(typeof gs2.patchSha256, 'string');

      // Turn 3: amend host commit so lastSyncedCommit is no longer an ancestor -> full-bundle fallback
      // on the SAME reused workspace (with healthy .git and leftover feature.ts on disk).
      gitSync(repoDir, ['reset', 'HEAD', 'feature.ts']);
      gitSync(repoDir, ['add', 'src-main.ts']);
      gitSync(repoDir, ['commit', '--amend', '-m', 'diverged commit for full fallback']);
      const commit2 = gitSync(repoDir, ['rev-parse', 'HEAD']);
      assert.notEqual(commit2, commit1);
      fs.writeFileSync(path.join(repoDir, 'feature.ts'), 'export const feature = "v3-staged-fallback";\n');
      gitSync(repoDir, ['add', 'feature.ts']);

      const seq3 = await ctx.postTurn('w-i5029', 'Turn 3: full-bundle fallback on reused workspace');
      await waitForCondition(() => ctx.drained(seq3) != null, 15_000);
      assert.equal(observed.length, 3);
      assert.equal(observed[2]!.cwd, observed[0]!.cwd, 'Turn 3 must reuse remote workspace');
      assert.equal(observed[2]!.remoteHead, commit2);
      assert.equal(observed[2]!.feature, 'export const feature = "v3-staged-fallback";\n');
      assert.equal(observed[2]!.buildCache, 'keep-build-cache');
      const gs3 = manifests[2]!.gitSync as Record<string, unknown>;
      assert.equal(gs3.incremental, undefined, 'Turn 3 diverged history must fall back to full bundle');
      assert.equal(typeof gs3.bundleSha256, 'string');
      assert.equal(typeof gs3.patchSha256, 'string');

      // Turn 4: wipe remote .git AND shared bare-repo pool while leaving feature.ts and .build/cache.o on disk ->
      // Gateway clears lastSyncedCommit + nodeRepoSyncedCommits after base_missing and retries full bundle on the same reused workspace.
      const manifestsBeforeT4 = manifests.length;
      fs.rmSync(path.join(observed[0]!.cwd, '.git'), { recursive: true, force: true });
      fs.rmSync(path.resolve(observed[0]!.cwd, '..', '..', '..', 'git-pools'), { recursive: true, force: true });
      fs.writeFileSync(path.join(repoDir, 'feature.ts'), 'export const feature = "v4-staged-after-git-wipe";\n');
      gitSync(repoDir, ['add', 'feature.ts']);

      const seq4 = await ctx.postTurn('w-i5029', 'Turn 4: full-bundle retry after .git wiped');
      await waitForCondition(() => ctx.drained(seq4) != null, 15_000);
      assert.equal(observed.length, 4);
      assert.equal(observed[3]!.cwd, observed[0]!.cwd, 'Turn 4 must reuse remote workspace');
      assert.equal(observed[3]!.remoteHead, commit2);
      assert.equal(observed[3]!.feature, 'export const feature = "v4-staged-after-git-wipe";\n');
      assert.equal(observed[3]!.buildCache, 'keep-build-cache');
      assert.equal(fs.readFileSync(path.join(repoDir, 'feature.ts'), 'utf8'), 'export const feature = "v4-remote-final";\n');
      assert.ok(manifests.length >= manifestsBeforeT4 + 2, 'expected incremental base_missing then full-bundle retry');
      assert.equal((manifests[manifestsBeforeT4]!.gitSync as Record<string, unknown>).incremental, true);
      assert.equal((manifests[manifests.length - 1]!.gitSync as Record<string, unknown>).incremental, undefined);
    } finally {
      await ctx.cleanup();
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('8. handles reused-workspace staged.gitignore, file/dir collisions, and deleted+ignored files while preserving symlink guard', async () => {
    const casDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gitsync-i5029-cas-'));
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gitsync-i5029-repo-'));
    const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gitsync-i5029-ws-'));
    const turnDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gitsync-i5029-turn-'));
    try {
      const cas = new LocalCasBlobStore({ rootDir: casDir });
      const ac = new AbortController();

      gitSync(repoDir, ['init']);
      gitSync(repoDir, ['config', 'user.email', 'test@leaf.local']);
      gitSync(repoDir, ['config', 'user.name', 'Leaf Test']);
      fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const a = 1;\n');
      fs.writeFileSync(path.join(repoDir, 'removed.ts'), 'export const obsolete = true;\n');
      gitSync(repoDir, ['add', '.']);
      gitSync(repoDir, ['commit', '-m', 'init']);
      const commit1 = gitSync(repoDir, ['rev-parse', 'HEAD']);

      const bundlePath = path.join(turnDir, 'base.bundle');
      gitSync(repoDir, ['bundle', 'create', bundlePath, 'HEAD']);
      const bundleBuf = fs.readFileSync(bundlePath);
      const bundleSha = cas.putSync(bundleBuf).sha256;
      fs.rmSync(bundlePath, { force: true });

      // Host stages a brand-new .gitignore (ignoring .build/ and removed.ts), removes tracked removed.ts,
      // and stages new files feature.ts + nested/mod.ts.
      fs.writeFileSync(path.join(repoDir, '.gitignore'), '.build/\nremoved.ts\n');
      fs.writeFileSync(path.join(repoDir, 'feature.ts'), 'export const v = 1;\n');
      fs.mkdirSync(path.join(repoDir, 'nested'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'nested', 'mod.ts'), 'export const m = 1;\n');
      gitSync(repoDir, ['rm', '-f', 'removed.ts']);
      gitSync(repoDir, ['add', '.gitignore', 'feature.ts', 'nested/mod.ts']);

      const patch1Buf = execFileSync('git', ['diff', '--no-ext-diff', '--binary', commit1], {
        cwd: repoDir,
        encoding: 'buffer',
      });
      const patch1Sha = cas.putSync(patch1Buf).sha256;

      // Pre-populate ignored cache + colliding directory at feature.ts/ and colliding file at nested.
      fs.mkdirSync(path.join(wsDir, '.build'), { recursive: true });
      fs.writeFileSync(path.join(wsDir, '.build', 'keep.o'), 'cache-ok');
      fs.mkdirSync(path.join(wsDir, 'feature.ts'), { recursive: true });
      fs.writeFileSync(path.join(wsDir, 'feature.ts', 'junk.txt'), 'colliding-dir');
      fs.writeFileSync(path.join(wsDir, 'nested'), 'colliding-file');

      await hydrateGitSyncWorkspace({
        workspaceDir: wsDir,
        turnDir,
        gitSync: { mode: 'bundle', baseCommit: commit1, bundleSha256: bundleSha, patchSha256: patch1Sha },
        blobBuffers: new Map([[bundleSha, bundleBuf], [patch1Sha, patch1Buf]]),
        blobStore: cas,
        signal: ac.signal,
      });

      assert.equal(fs.readFileSync(path.join(wsDir, 'feature.ts'), 'utf8'), 'export const v = 1;\n');
      assert.equal(fs.readFileSync(path.join(wsDir, 'nested', 'mod.ts'), 'utf8'), 'export const m = 1;\n');
      assert.equal(fs.readFileSync(path.join(wsDir, '.build', 'keep.o'), 'utf8'), 'cache-ok');
      assert.equal(fs.existsSync(path.join(wsDir, 'removed.ts')), false, 'deleted tracked file must not survive even when newly ignored');

      // Re-hydrate incrementally AND via full bundle with updated staged .gitignore & feature.ts.
      fs.writeFileSync(path.join(repoDir, 'feature.ts'), 'export const v = 2;\n');
      gitSync(repoDir, ['add', 'feature.ts']);
      const patch2Buf = execFileSync('git', ['diff', '--no-ext-diff', '--binary', commit1], {
        cwd: repoDir,
        encoding: 'buffer',
      });
      const patch2Sha = cas.putSync(patch2Buf).sha256;

      await hydrateGitSyncWorkspace({
        workspaceDir: wsDir,
        turnDir,
        gitSync: { mode: 'bundle', baseCommit: commit1, incremental: true, parentCommit: commit1, patchSha256: patch2Sha },
        blobBuffers: new Map([[patch2Sha, patch2Buf]]),
        blobStore: cas,
        signal: ac.signal,
      });
      assert.equal(fs.readFileSync(path.join(wsDir, 'feature.ts'), 'utf8'), 'export const v = 2;\n');
      assert.equal(fs.readFileSync(path.join(wsDir, '.build', 'keep.o'), 'utf8'), 'cache-ok');

      await hydrateGitSyncWorkspace({
        workspaceDir: wsDir,
        turnDir,
        gitSync: { mode: 'bundle', baseCommit: commit1, bundleSha256: bundleSha, patchSha256: patch2Sha },
        blobBuffers: new Map([[bundleSha, bundleBuf], [patch2Sha, patch2Buf]]),
        blobStore: cas,
        signal: ac.signal,
      });
      assert.equal(fs.readFileSync(path.join(wsDir, 'feature.ts'), 'utf8'), 'export const v = 2;\n');
      assert.equal(fs.readFileSync(path.join(wsDir, '.build', 'keep.o'), 'utf8'), 'cache-ok');

      // Symlink security guardrail must still fail closed when a symlink sits at a patch target.
      if (process.platform !== 'win32') {
        const outside = path.join(turnDir, 'outside-secret.txt');
        fs.writeFileSync(outside, 'secret-untouched');
        fs.unlinkSync(path.join(wsDir, 'feature.ts'));
        fs.symlinkSync(outside, path.join(wsDir, 'feature.ts'));
        await assert.rejects(
          () =>
            hydrateGitSyncWorkspace({
              workspaceDir: wsDir,
              turnDir,
              gitSync: { mode: 'bundle', baseCommit: commit1, incremental: true, parentCommit: commit1, patchSha256: patch2Sha },
              blobBuffers: new Map([[patch2Sha, patch2Buf]]),
              blobStore: cas,
              signal: ac.signal,
            }),
          /remote_cas_symlink_denied/,
        );
        assert.equal(fs.readFileSync(outside, 'utf8'), 'secret-untouched');
      }
    } finally {
      fs.rmSync(casDir, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
      fs.rmSync(turnDir, { recursive: true, force: true });
    }
  });

  for (const scenario of [
    {
      name: '24 MiB + 1 B untracked file',
      kind: 'size' as const,
      expectedError: `remote_cas_git_sync_untracked_too_large:${24 * 1024 * 1024 + 1}`,
      nodeId: 'peer-i5036-size',
      actorId: 'w-i5036-size',
    },
    {
      name: '2,049 untracked files',
      kind: 'count' as const,
      expectedError: 'remote_cas_git_sync_too_many_untracked_files:2049',
      nodeId: 'peer-i5036-count',
      actorId: 'w-i5036-count',
    },
  ]) {
    it(`9. inbound GitSync overflow (${scenario.name}) after a completed turn converges to held without a redispatch storm`, async () => {
      const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), `leaf-gitsync-i5036-${scenario.kind}-`));
      gitSync(repoDir, ['init']);
      gitSync(repoDir, ['config', 'user.email', 'test@leaf.local']);
      gitSync(repoDir, ['config', 'user.name', 'Leaf Test']);
      fs.writeFileSync(path.join(repoDir, 'README.md'), '# i5036 test repo\n');
      gitSync(repoDir, ['add', '.']);
      gitSync(repoDir, ['commit', '-m', 'init']);

      let driverCalls = 0;
      const drivers = new RuntimeDriverRegistry([
        makeFakeDriver('codex', async function* ({ cwd }) {
          driverCalls += 1;
          assert.ok(cwd && fs.existsSync(path.join(cwd, '.git')));
          if (scenario.kind === 'size') {
            const p = path.join(cwd, 'fixture.bin');
            fs.writeFileSync(p, '');
            fs.truncateSync(p, 24 * 1024 * 1024 + 1);
          } else {
            fs.writeFileSync(path.join(cwd, 'turn1-note.txt'), 'turn-1-ok\n');
          }
          yield { type: 'completed', text: 'turn-1-wrote-untracked', sessionId: `sess-i5036-${scenario.kind}`, latencyMs: 2 };
        }),
      ]);

      const dispatcherLogs: Array<Record<string, unknown>> = [];
      const ctx = await setupGatewayAndNode({
        drivers,
        nodeId: scenario.nodeId,
        onDispatcherLog: (entry) => { dispatcherLogs.push(entry); },
      });
      try {
        await waitForCondition(
          () => ctx.gateway.nodeBridge.listNodes().some((n) => n.nodeId === scenario.nodeId),
          5_000,
        );
        await ctx.client.request({
          op: 'actor.upsert',
          actor: {
            id: scenario.actorId,
            kind: 'worker',
            name: `I5036 ${scenario.kind}`,
            status: 'idle',
            parentId: 'root',
            issueId: 'I3519',
            model: 'codex',
            workDir: repoDir,
            workspace: { kind: 'dir', root: repoDir },
          },
        });

        // Turn 1 succeeds and establishes a completed turn_attempts record for this actor.
        const seq1 = await ctx.postTurn(scenario.actorId, 'Turn 1: write untracked output');
        await waitForCondition(() => ctx.drained(seq1) != null, 30_000);
        assert.equal(driverCalls, 1);
        if (scenario.kind === 'size') {
          assert.equal(fs.statSync(path.join(repoDir, 'fixture.bin')).size, 24 * 1024 * 1024 + 1);
        } else {
          // Populate 2,049 untracked files on host (exceeding the 2,048 inbound GitSync limit).
          const batchDir = path.join(repoDir, 'many');
          fs.mkdirSync(batchDir, { recursive: true });
          for (let i = 0; i < 2049; i += 1) {
            fs.writeFileSync(path.join(batchDir, `f-${String(i).padStart(4, '0')}.txt`), 'x\n');
          }
          assert.equal(fs.readdirSync(batchDir).length, 2049);
        }
        const turn1Attempt = ctx.db.raw
          .prepare(`SELECT status FROM turn_attempts WHERE actor_id = ? ORDER BY lease_epoch DESC LIMIT 1`)
          .get(scenario.actorId) as { status?: string } | undefined;
        assert.equal(turn1Attempt?.status, 'completed');

        // Turn 2 follow-up triggers inbound GitSync limit before turn.acquire.
        // Must converge to `held` with a clear failure report, minimal packaging, and zero stale-commit loops.
        const seq2 = await ctx.postTurn(scenario.actorId, 'Turn 2: follow-up question');
        await waitForCondition(() => {
          const row = ctx.db.raw.prepare(`SELECT status FROM actors WHERE id = ?`).get(scenario.actorId) as
            | { status?: string }
            | undefined;
          return row?.status === 'held';
        }, 15_000);

        // Wait several tick intervals to verify no continued redispatch or stale-commit storm occurs.
        await new Promise((r) => setTimeout(r, 200));

        const inputErrors = dispatcherLogs.filter(
          (e) => e.event === 'gateway.node_turn_dispatcher.remote_input_error' && e.actorId === scenario.actorId,
        );
        const staleAbandons = dispatcherLogs.filter(
          (e) => e.event === 'gateway.node_turn_dispatcher.remote_cas_stale_commit_abandoned' && e.actorId === scenario.actorId,
        );
        assert.equal(staleAbandons.length, 0, `unexpected stale commit abandon loop: ${JSON.stringify(staleAbandons)}`);
        assert.equal(inputErrors.length, 1, `expected bounded single packaging failure, got ${inputErrors.length}`);
        assert.equal(inputErrors[0]!.error, scenario.expectedError);
        assert.equal(driverCalls, 1, 'Turn 2 must not be dispatched to the remote driver');
        assert.equal(ctx.drained(seq2), null, 'failed Turn 2 inbox message remains preserved while actor is held');

        const assistantRows = ctx.db.raw
          .prepare(`SELECT summary, meta FROM messages_meta WHERE actor_id = ? AND role = 'assistant' ORDER BY rowid ASC`)
          .all(scenario.actorId) as Array<{ summary: string; meta: string }>;
        assert.equal(assistantRows.length, 2);
        assert.equal(assistantRows[0]!.summary, 'turn-1-wrote-untracked');
        assert.ok(assistantRows[1]!.summary.includes(scenario.expectedError), assistantRows[1]!.summary);
        assert.equal(JSON.parse(assistantRows[1]!.meta).failed, true);

        const parentInboxRows = ctx.db.raw
          .prepare(`SELECT payload FROM inbox WHERE target_actor_id = 'root' AND sender_id = ? ORDER BY seq ASC`)
          .all(scenario.actorId) as Array<{ payload: string }>;
        assert.equal(parentInboxRows.length, 2);
        assert.ok(parentInboxRows[1]!.payload.includes(scenario.expectedError), parentInboxRows[1]!.payload);
      } finally {
        await ctx.cleanup();
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    });
  }
});

describe('remote-cas deliverables/<issueId>/ E2E', () => {
  for (const { goal, withWorkspace, write } of [
    { goal: 'Reply with text only', withWorkspace: false, write: null },
    { goal: 'Read the workspace', withWorkspace: true, write: null },
    { goal: 'Write a report', withWorkspace: false, write: 'report' },
    { goal: 'Edit the workspace', withWorkspace: true, write: 'workspace' },
  ]) {
    it(`${goal} — ${write ? 'waits for release' : 'reaches inbox --take during the parent turn'}`, async t => {
      const id = 'w-audit';
      const drivers = new RuntimeDriverRegistry([makeFakeDriver('codex', async function* (req) {
        assert.ok(req.deliverablesDir);
        if (write === 'report') fs.writeFileSync(path.join(req.deliverablesDir, 'audit.md'), 'report');
        if (write === 'workspace') fs.writeFileSync(path.join(req.cwd!, 'audit.txt'), 'edit');
        yield { type: 'completed', runtimeId: 'codex', text: 'ANSWER-1', latencyMs: 1, timestamp: Date.now() };
      })]);
      const ctx = await setupGatewayAndNode({ drivers });
      t.after(ctx.cleanup);
      const workDir = fs.realpathSync(fs.mkdtempSync(path.join(ctx.dir, 'coordinator-')));
      const project = path.join(workDir, 'project');
      fs.mkdirSync(project);
      const report = path.join(workDir, 'deliverables/I3519/audit.md');
      const file = path.join(project, 'audit.txt');
      await ctx.client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir } });
      await ctx.client.request({ op: 'actor.upsert', actor: {
        id, kind: 'worker', name: id, parentId: 'root', issueId: 'I3519', status: 'idle', model: 'codex',
        ...(withWorkspace ? { workDir: project, workspace: { kind: 'dir', root: project } } : { workspace: { kind: 'none' } }),
      } });
      await ctx.client.postInbox({ targetActorId: 'root', senderId: 'root', kind: 'message', payload: { body: 'Ask the worker' } });
      let seq = 0;
      let taken = '';
      let acknowledged = false;
      const turn = await runTurnLoop({
        ...ctx.paths, actorId: 'root', sessionId: 'ask', runtimeMode: 'agy-cli',
        agyCliExecutor: async req => {
          assert.ok(req.env.LEAF_TURN_ID && req.env.LEAF_LEASE_EPOCH);
          const posted = await ctx.client.postInbox({
            targetActorId: id, senderId: 'root', kind: 'delegate', refId: 'I3519', readUrgency: 'now',
            payload: { goal, requiredCapabilities: ['git:repos'], sandboxMode: write === 'workspace' ? 'workspace_write' : 'read_only' },
          });
          seq = posted.inboxSeq;
          const receipt = await waitForValue(() => ctx.gateway.listNodeTurnResults({ actorId: id })[0]);
          assert.equal(receipt.outcome, 'ok');
          const outputBlob = new LocalCasBlobStore({ rootDir: ctx.paths.tracesDir }).getSync(receipt.outputSha256!);
          assert.ok(outputBlob);
          const output = JSON.parse(outputBlob.data.toString('utf8')) as Record<string, unknown>;
          assert.equal(output.text, 'ANSWER-1');
          if (!write) {
            assert.deepEqual(output.artifacts, []);
            assert.deepEqual(output.deliverables ?? [], []);
          }
          // Observe the first delivery attempt without waiting for a retry timer.
          await waitForCondition(() => ctx.drained(seq) != null || ctx.gateway.nodeTurnDispatcher.getMetrics().backedOffActors > 0);
          const result = await runCtx(['inbox', '--take', '--json'], {
            LEAF_STATE_DB: ctx.paths.dbPath, LEAF_KERNEL_SOCK: ctx.paths.socketPath, LEAF_TRACES_DIR: ctx.paths.tracesDir,
            LEAF_ACTOR_ID: 'root', LEAF_TURN_ID: req.env.LEAF_TURN_ID, LEAF_LEASE_EPOCH: req.env.LEAF_LEASE_EPOCH,
          }, workDir);
          assert.equal(result.exitCode, 0, result.stderr);
          taken = result.stdout;
          acknowledged = ctx.drained(seq) != null;
          assert.ok(!fs.existsSync(report) && !fs.existsSync(file));
          req.onEvent({ type: 'result', sessionId: 'ask', text: 'done' });
          return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 1 };
        },
      });
      assert.equal(turn.status, 'completed', turn.reason);
      const inbox = JSON.parse(taken);
      assert.equal(inbox.drained, write ? 0 : 1, taken);
      assert.equal(acknowledged, !write);
      if (write) {
        await waitForCondition(() => ctx.drained(seq) != null);
        if (write === 'report') assert.equal(fs.readFileSync(report, 'utf8'), 'report');
        else assert.equal(fs.readFileSync(file, 'utf8'), 'edit');
      } else {
        assert.match(inbox.taken, /ANSWER-1/);
        assert.equal(fs.existsSync(path.dirname(report)), false);
      }
    });
  }

  it('provisions the managed report root of a Git coordinator only for a report write', async t => {
    let write = false;
    const drivers = new RuntimeDriverRegistry([makeFakeDriver('codex', async function* (req) {
      assert.ok(req.deliverablesDir);
      if (write) fs.writeFileSync(path.join(req.deliverablesDir, 'audit.md'), 'report');
      yield { type: 'completed', runtimeId: 'codex', text: 'done', latencyMs: 1, timestamp: Date.now() };
    })]);
    const ctx = await setupGatewayAndNode({ drivers });
    t.after(ctx.cleanup);
    const workDir = fs.mkdtempSync(path.join(ctx.dir, 'repo-'));
    gitSync(workDir, ['init', '-q']);
    const reports = managedReportWorkspace(ctx.paths.dbPath, { HOME: ctx.dir });
    assert.ok(reports);
    await ctx.client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir } });
    await ctx.client.request({ op: 'actor.upsert', actor: {
      id: 'w-audit', kind: 'worker', name: 'Audit', parentId: 'root', issueId: 'I3519', status: 'idle',
      model: 'codex', workspace: { kind: 'none' },
    } });
    const first = await ctx.postTurn('w-audit', 'Reply with text only');
    await waitForCondition(() => ctx.drained(first) != null);
    assert.equal(fs.existsSync(reports), false);
    write = true;
    const second = await ctx.postTurn('w-audit', 'Write a report');
    await waitForCondition(() => ctx.drained(second) != null);
    assert.equal(fs.readFileSync(path.join(reports, 'deliverables/I3519/audit.md'), 'utf8'), 'report');
    assert.equal(fs.existsSync(path.join(workDir, 'deliverables')), false);
  });

  it('syncs renames and deletion-only follow-ups across two real nodes', async t => {
    const seen: string[][] = [];
    const drivers = new RuntimeDriverRegistry([makeFakeDriver('codex', async function* ({ deliverablesDir }) {
      assert.ok(deliverablesDir);
      seen.push(fs.readdirSync(deliverablesDir).sort());
      const draft = path.join(deliverablesDir, 'draft.md');
      const estimate = path.join(deliverablesDir, 'estimate.md');
      const final = path.join(deliverablesDir, 'final.md');
      if (seen.length === 1) {
        fs.writeFileSync(draft, 'provisional');
        fs.writeFileSync(estimate, 'outdated');
      } else if (seen.length === 2) {
        fs.renameSync(draft, final);
        fs.writeFileSync(final, 'approved');
        fs.unlinkSync(estimate);
      } else {
        assert.equal(fs.readFileSync(final, 'utf8'), 'approved');
        if (seen.length === 4) fs.unlinkSync(final);
      }
      yield { type: 'completed', runtimeId: 'codex', text: 'done', latencyMs: 1, timestamp: Date.now() };
    })]);
    const ctx = await setupGatewayAndNode({ drivers, nodeId: 'peer-alpha' });
    let second: RunningNodeDaemon | undefined;
    t.after(async () => {
      await second?.stop('test_cleanup').catch(() => {});
      await ctx.cleanup();
    });
    second = await startTestPeer(ctx.base, 'peer-beta', path.join(ctx.dir, 'peer-beta'), drivers);
    const workDir = path.join(ctx.dir, 'coordinator');
    fs.mkdirSync(workDir);
    await ctx.client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir } });
    const id = 'w-reports';
    const root = fs.realpathSync(fs.mkdtempSync(path.join(ctx.dir, 'project-')));
    await ctx.client.request({ op: 'actor.upsert', actor: {
      id, kind: 'worker', name: id, parentId: 'root', issueId: 'I3519', status: 'idle',
      model: 'codex', workDir: root, workspace: { kind: 'dir', root },
    } });
    const host = path.join(workDir, 'deliverables/I3519');
    const get = (name: string) => fetch(ctx.base + '/api/work-file?path=deliverables/I3519/' + name);
    const turn = async (preferredNodeId: string, text: string) => {
      const { inboxSeq } = await ctx.client.request<{ inboxSeq: number }>({
        op: 'inbox.post', message: {
          targetActorId: id, senderId: 'root', kind: seen.length ? 'message' : 'delegate', refId: 'I3519', readUrgency: 'now',
          payload: { text, goal: text, preferredNodeId, requiredCapabilities: ['git:repos'], sandboxMode: 'workspace_write' },
        },
      });
      await waitForCondition(() => ctx.drained(inboxSeq) != null);
      const result = ctx.gateway.listNodeTurnResults({ actorId: id })[0]!;
      assert.equal(result.nodeId, preferredNodeId);
      assert.equal(result.outcome, 'ok');
      return JSON.parse(ctx.cas.getSync(result.outputSha256!)!.data.toString());
    };
    await turn('peer-alpha', 'start draft');
    assert.deepEqual(fs.readdirSync(host).sort(), ['draft.md', 'estimate.md']);
    const renamed = await turn('peer-alpha', 'approve draft and remove estimate');
    assert.deepEqual(renamed.deletedDeliverables, [
      { path: 'draft.md', baseSha256: computeSha256('provisional') },
      { path: 'estimate.md', baseSha256: computeSha256('outdated') },
    ]);
    await waitForCondition(() => fs.readdirSync(host).length === 1);
    assert.deepEqual(fs.readdirSync(host), ['final.md']);
    assert.equal((await get('draft.md')).status, 404);
    assert.equal((await get('estimate.md')).status, 404);
    assert.equal((await get('final.md')).status, 200);
    await turn('peer-beta', 'check approved version');
    const removed = await turn('peer-beta', 'delete final');
    assert.equal(removed.deliverables, undefined);
    assert.deepEqual(removed.deletedDeliverables, [{ path: 'final.md', baseSha256: computeSha256('approved') }]);
    assert.deepEqual(seen, [[], ['draft.md', 'estimate.md'], ['final.md'], ['final.md']]);
    assert.equal((await get('final.md')).status, 404);
    await waitForCondition(() => !fs.readdirSync(host).length);
  });

  for (const action of ['append', 'conflicting update', 'conflicting delete']) {
    const conflict = action !== 'append';
    const label = action === 'conflicting delete' ? 'I5304 protects a host edit against remote deletion'
      : conflict ? 'I4835 protects a host edit during remote execution' : 'I4835 continues an issue report across ordinary follow-ups';
    it(label, async t => {
      const id = 'w-report';
      const observed: string[] = [];
      const drivers = new RuntimeDriverRegistry([makeFakeDriver('codex', async function* (req) {
        assert.ok(req.deliverablesDir && req.cwd);
        const report = path.join(req.deliverablesDir, 'audit.md');
        observed.push(fs.existsSync(report) ? fs.readFileSync(report, 'utf8') : '');
        if (action === 'conflicting delete' && observed.length === 2) fs.unlinkSync(report);
        else fs.appendFileSync(report, `line ${observed.length}\n`);
        if (observed.length === 2) {
          assert.deepEqual(fs.readFileSync(path.join(req.deliverablesDir, 'assets/chart.bin')), Buffer.from([0, 255]));
          fs.writeFileSync(asset, 'reviewed');
          if (conflict) {
            fs.appendFileSync(host, 'local approval: do not release\n');
            fs.writeFileSync(path.join(req.cwd, 'change.txt'), 'must not publish');
          }
        }
        yield { type: 'completed', runtimeId: 'codex', text: 'See deliverables/I3519/audit.md', latencyMs: 1, timestamp: Date.now() };
      })]);
      const ctx = await setupGatewayAndNode({ drivers });
      t.after(ctx.cleanup);
      const root = fs.realpathSync(fs.mkdtempSync(path.join(ctx.dir, 'project-')));
      const workDir = path.join(ctx.dir, 'coordinator');
      fs.mkdirSync(workDir);
      await ctx.client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir } });
      const host = path.join(workDir, 'deliverables/I3519/audit.md');
      const asset = path.join(path.dirname(host), 'assets/chart.bin');
      await ctx.client.request({ op: 'actor.upsert', actor: {
        id, kind: 'worker', name: id, parentId: 'root', issueId: 'I3519', status: 'idle',
        model: 'codex', workDir: root, workspace: { kind: 'dir', root },
      } });
      const first = await ctx.postTurn(id, 'Start the report');
      await waitForCondition(() => ctx.drained(first) != null);
      assert.equal(fs.readFileSync(host, 'utf8'), 'line 1\n');
      fs.mkdirSync(path.dirname(asset));
      fs.writeFileSync(asset, Buffer.from([0, 255]));
      const { inboxSeq } = await ctx.client.request<{ inboxSeq: number }>({
        op: 'inbox.post', message: {
          targetActorId: id, senderId: 'root', kind: 'message', refId: 'I3519', readUrgency: 'now',
          payload: { text: 'Append one line', requiredCapabilities: ['git:repos'], sandboxMode: 'workspace_write' },
        },
      });
      const db = ctx.db.raw;
      const held = () => db.prepare('SELECT status FROM actors WHERE id=?').get(id)?.status === 'held';
      await waitForCondition(() => ctx.drained(inboxSeq) != null || held());
      const response = await fetch(ctx.base + '/api/work-file?path=deliverables/I3519/audit.md');
      assert.equal(response.status, 200);
      assert.equal((await response.json() as { text: string }).text, conflict ? 'line 1\nlocal approval: do not release\n' : 'line 1\nline 2\n');
      assert.deepEqual(observed, ['', 'line 1\n']);
      assert.equal(fs.readFileSync(asset, 'utf8'), 'reviewed');
      assert.equal(fs.existsSync(path.join(root, 'change.txt')), false);
      const reply = db.prepare("SELECT payload FROM inbox WHERE sender_id=? AND target_actor_id='root' ORDER BY seq DESC LIMIT 1").get(id);
      assert.match(JSON.parse(String(reply?.payload)).body, conflict ? /remote_cas_workspace_conflict/ : /See deliverables/);
      assert.equal(held(), conflict);
      assert.equal(ctx.drained(inboxSeq) == null, conflict);
      if (conflict) {
        const failure = db.prepare("SELECT failure_reason FROM turn_attempts WHERE actor_id=? AND status='failed'").get(id);
        assert.match(String(failure?.failure_reason), /remote_cas_workspace_conflict:.*audit\.md/);
      }
    });
  }

  it('routes deliverables for read-only workers (read_only directory and workspace=none) to host coordinator deliverables/<issueId>/', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r54-ro-e2e-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const coordDir = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'master-work-')));
    const repoDir = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'ro-repo-')));
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'original readme\n', 'utf8');

    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    const policyFilePath = path.join(dir, 'policy.json');
    const nodeDataDir = path.join(dir, 'remote-node');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(nodeDataDir, { recursive: true });

    const policyStore = new PolicyStore({ policyFilePath, env: {} });
    policyStore.update(
      { runtimePolicy: { nodeDispatch: { mode: 'active', fallbackDelayMs: 5_000 } } },
      { actorId: 'root' },
    );

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      policyFilePath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      env: {},
      authToken: null,
    });
    await kernel.start();

    const gateway = new GatewayServer({
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      policyFilePath,
      host: '127.0.0.1',
      port: 0,
      buildId: 'test-r54-ro',
      bridge: new InProcessKernelBridge(kernel),
      requireAuth: false,
      autoDiscoverPlugins: false,
      nodeTokens: { 'mac-ro-node': 'tok-ro' },
      nodeTurnDispatcher: { tickMs: 40, syncPollMs: 25 },
      env: {},
    });
    const addr = await gateway.start();
    const admin = new BoundaryClient(socketPath, { env: {}, authToken: null });
    await admin.connect();

    const observed: Array<{ cwd?: string; deliverablesDir?: string; envDir?: string; prompt: string }> = [];
    const reportMd = Buffer.from('# Read-Only Audit\n\nEverything verified.\n', 'utf8');
    const binaryAsset = Buffer.from([0, 255, 10, 20, 30, 40]);

    const registry = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req, _signal, env) {
        observed.push({
          cwd: req.cwd,
          deliverablesDir: req.deliverablesDir,
          envDir: env.LEAF_DELIVERABLES_DIR,
          prompt: req.prompt,
        });
        assert.ok(req.deliverablesDir, 'deliverablesDir must be provided to remote driver');
        assert.equal(env.LEAF_DELIVERABLES_DIR, req.deliverablesDir);
        assert.ok(!req.deliverablesDir.startsWith(req.cwd + path.sep), 'deliverablesDir must be outside workspaceDir');
        assert.match(req.prompt, /deliverables\/I\d+\/<filename>/);

        fs.mkdirSync(path.join(req.deliverablesDir, 'assets'), { recursive: true });
        fs.writeFileSync(path.join(req.deliverablesDir, 'audit-report.md'), reportMd);
        fs.writeFileSync(path.join(req.deliverablesDir, 'assets', 'chart.bin'), binaryAsset);

        yield { type: 'started', runtimeId: 'codex', timestamp: Date.now() };
        yield {
          type: 'completed',
          text: `Audit complete. See deliverables/${path.basename(req.deliverablesDir)}/audit-report.md`,
          runtimeId: 'codex',
          latencyMs: 5,
          timestamp: Date.now(),
        };
      }),
    ]);

    let daemon: RunningNodeDaemon | null = null;
    try {
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: coordDir },
      });
      const createdIssue = await admin.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'Read-only remote-cas deliverables E2E', createdBy: 'root' },
      });
      const issueId = createdIssue.id;
      await admin.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-ro-audit',
          parentId: 'root',
          kind: 'worker',
          name: 'ro-audit',
          status: 'idle',
          model: 'codex-cli/gpt-5',
          workDir: repoDir,
          issueId,
          workspace: { kind: 'dir', id: 'ws-ro-dir', root: repoDir, writeScope: ['.'] },
        },
      });
      await admin.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-none-audit',
          parentId: 'root',
          kind: 'worker',
          name: 'none-audit',
          status: 'idle',
          model: 'codex-cli/gpt-5',
          issueId,
          workspace: { kind: 'none' },
        },
      });

      daemon = await startNodeDaemon({
        url: `ws://127.0.0.1:${addr.port}/ws/node`,
        nodeId: 'mac-ro-node',
        token: 'tok-ro',
        mode: 'remote-cas',
        placement: 'desktop',
        dataDir: nodeDataDir,
        platform: 'darwin',
        arch: 'arm64',
        runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        explicitAgents: true,
        capabilitiesConfigPath: path.join(nodeDataDir, 'missing-config.json'),
        remoteTurnRuntimeDrivers: registry,
        emitLogs: false,
        env: {},
      });

      // 1. Read-only directory worker
      const posted1 = await admin.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-ro-audit',
          senderId: 'root',
          kind: 'delegate',
          readUrgency: 'now',
          refId: issueId,
          payload: {
            goal: `Perform a read-only audit and save report to deliverables/${issueId}/audit-report.md`,
            sandboxMode: 'read_only',
            requiredCapabilities: ['darwin-arm64'],
          },
        },
      });
      await waitForValue(() => {
        const row = db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(posted1.inboxSeq) as { drained_at: number | null } | undefined;
        return row?.drained_at !== null;
      });

      const hostReport = path.join(coordDir, 'deliverables', issueId, 'audit-report.md');
      const hostBin = path.join(coordDir, 'deliverables', issueId, 'assets', 'chart.bin');
      assert.deepEqual(fs.readFileSync(hostReport), reportMd);
      assert.deepEqual(fs.readFileSync(hostBin), binaryAsset);
      assert.equal(fs.existsSync(path.join(repoDir, 'deliverables')), false);
      assert.equal(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8'), 'original readme\n');

      // 2. workspace.kind === 'none' worker (no workspaceBinding at all)
      fs.rmSync(path.join(coordDir, 'deliverables'), { recursive: true, force: true });
      const posted2 = await admin.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-none-audit',
          senderId: 'root',
          kind: 'delegate',
          readUrgency: 'now',
          refId: issueId,
          payload: {
            goal: `No-workspace audit and save deliverables/${issueId}/audit-report.md`,
            sandboxMode: 'read_only',
            requiredCapabilities: ['darwin-arm64'],
          },
        },
      });
      await waitForValue(() => {
        const row = db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(posted2.inboxSeq) as { drained_at: number | null } | undefined;
        return row?.drained_at !== null;
      });
      assert.deepEqual(fs.readFileSync(hostReport), reportMd);
      assert.deepEqual(fs.readFileSync(hostBin), binaryAsset);
      assert.equal(observed.length, 2);

      // Parent received final message citing deliverable.
      const parentInbox = db.raw.prepare(
        `SELECT payload FROM inbox WHERE target_actor_id = 'root' AND sender_id = 'w-ro-audit'`,
      ).get() as { payload: string } | undefined;
      assert.ok(parentInbox);
      assert.ok(parentInbox.payload.includes(`deliverables/${issueId}/audit-report.md`));
    } finally {
      await daemon?.stop();
      admin.close();
      await gateway.close();
      await kernel.close();
      db.close();
    }
  });

  it('keeps writable git worktree branches clean of deliverables while writing deliverables to host coordinator dir', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r54-wt-e2e-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const coordDir = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'master-work-')));
    const mainRepo = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'repo-')));
    gitSync(mainRepo, ['init', '-b', 'main']);
    fs.mkdirSync(path.join(mainRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(mainRepo, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
    gitSync(mainRepo, ['add', '.']);
    gitSync(mainRepo, ['commit', '-m', 'init']);

    const wtDir = path.join(dir, 'wt-worker');
    gitSync(mainRepo, ['worktree', 'add', '-b', 'leaf/w-wt/head', wtDir, 'HEAD']);
    const realWtDir = fs.realpathSync(wtDir);

    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    const policyFilePath = path.join(dir, 'policy.json');
    const nodeDataDir = path.join(dir, 'remote-node');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(nodeDataDir, { recursive: true });

    const policyStore = new PolicyStore({ policyFilePath, env: {} });
    policyStore.update(
      { runtimePolicy: { nodeDispatch: { mode: 'active', fallbackDelayMs: 5_000 } } },
      { actorId: 'root' },
    );

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      policyFilePath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      env: {},
      authToken: null,
    });
    await kernel.start();

    const gateway = new GatewayServer({
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      policyFilePath,
      host: '127.0.0.1',
      port: 0,
      buildId: 'test-r54-wt',
      bridge: new InProcessKernelBridge(kernel),
      requireAuth: false,
      autoDiscoverPlugins: false,
      nodeTokens: { 'mac-wt-node': 'tok-wt' },
      nodeTurnDispatcher: { tickMs: 40, syncPollMs: 25 },
      env: {},
    });
    const addr = await gateway.start();
    const admin = new BoundaryClient(socketPath, { env: {}, authToken: null });
    await admin.connect();

    const designMd = Buffer.from('# Design Review\n\nClean separation of code and deliverables.\n', 'utf8');
    const registry = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req) {
        assert.ok(req.cwd);
        assert.ok(req.deliverablesDir);
        fs.writeFileSync(path.join(req.cwd, 'src', 'app.ts'), 'export const v = 2;\n', 'utf8');
        fs.writeFileSync(path.join(req.deliverablesDir, 'design-review.md'), designMd);
        yield { type: 'started', runtimeId: 'codex', timestamp: Date.now() };
        yield {
          type: 'completed',
          text: 'Updated src/app.ts and wrote deliverables/I3519/design-review.md',
          runtimeId: 'codex',
          latencyMs: 6,
          timestamp: Date.now(),
        };
      }),
    ]);

    let daemon: RunningNodeDaemon | null = null;
    try {
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: coordDir },
      });
      const createdIssue = await admin.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'Worktree remote-cas deliverables E2E', createdBy: 'root' },
      });
      const issueId = createdIssue.id;
      await admin.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-wt-impl',
          parentId: 'root',
          kind: 'worker',
          name: 'wt-impl',
          status: 'idle',
          model: 'codex-cli/gpt-5',
          workDir: realWtDir,
          issueId,
          workspace: { kind: 'worktree', id: 'ws-wt-1', root: realWtDir, repo: mainRepo, branch: 'leaf/w-wt/head', writeScope: ['.'] },
        },
      });

      daemon = await startNodeDaemon({
        url: `ws://127.0.0.1:${addr.port}/ws/node`,
        nodeId: 'mac-wt-node',
        token: 'tok-wt',
        mode: 'remote-cas',
        placement: 'desktop',
        dataDir: nodeDataDir,
        platform: 'darwin',
        arch: 'arm64',
        runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        explicitAgents: true,
        capabilitiesConfigPath: path.join(nodeDataDir, 'missing-config.json'),
        remoteTurnRuntimeDrivers: registry,
        emitLogs: false,
        env: {},
      });

      const posted = await admin.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-wt-impl',
          senderId: 'root',
          kind: 'delegate',
          readUrgency: 'now',
          refId: issueId,
          payload: {
            goal: 'Bump v to 2 in src/app.ts and write design-review.md deliverable',
            sandboxMode: 'workspace_write',
            requiredCapabilities: ['darwin-arm64'],
          },
        },
      });

      await waitForValue(() => {
        const row = db.raw.prepare(`SELECT drained_at FROM inbox WHERE seq = ?`).get(posted.inboxSeq) as { drained_at: number | null } | undefined;
        return row?.drained_at !== null;
      });

      // 1. Code change landed as a clean commit on the worktree branch with ZERO deliverables pollution.
      assert.equal(fs.readFileSync(path.join(realWtDir, 'src', 'app.ts'), 'utf8'), 'export const v = 2;\n');
      const trackedFiles = gitSync(realWtDir, ['ls-tree', '-r', '--name-only', 'HEAD']).split('\n');
      assert.deepEqual(trackedFiles, ['src/app.ts']);
      assert.equal(gitSync(realWtDir, ['status', '--porcelain']), '');

      // 2. Deliverable landed in host coordinator deliverables/<issueId>/ (visible to Console).
      const hostDesign = path.join(coordDir, 'deliverables', issueId, 'design-review.md');
      assert.deepEqual(fs.readFileSync(hostDesign), designMd);
    } finally {
      await daemon?.stop();
      admin.close();
      await gateway.close();
      await kernel.close();
      db.close();
    }
  });

  it('codex CLI driver passes LEAF_DELIVERABLES_DIR in env and injects writable_roots only for workspace_write (never read_only)', async () => {
    const calls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> = [];
    const runCommand: RuntimeCommandProbe = async (_cmd, args, opts) => {
      if (args.includes('--version')) {
        return { exitCode: 0, stdout: 'codex 0.1.0\n', stderr: '', timedOut: false, aborted: false };
      }
      calls.push({ args, env: opts?.env });
      return {
        exitCode: 0,
        stdout: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }) + '\n',
        stderr: '',
        timedOut: false,
        aborted: false,
      };
    };

    const registry = createDefaultRuntimeDriverRegistry();
    const codex = registry.get('codex')!;
    const delivPath = '/tmp/remote-turns/t1/deliverables/I3519';
    const baseCtx = {
      env: { PATH: process.env.PATH ?? '/usr/bin', OAR_CODEX_BIN: '/fake/codex' },
      platform: 'linux' as const,
      timeoutMs: 5_000,
      runCommand,
      now: () => Date.now(),
    };

    for await (const _ev of codex.execute(
      { runtimeId: 'codex', prompt: 'hi', sandboxMode: 'workspace_write', cwd: '/tmp/ws', deliverablesDir: delivPath },
      new AbortController().signal,
      baseCtx,
    )) { /* drain */ }

    for await (const _ev of codex.execute(
      { runtimeId: 'codex', prompt: 'hi', sandboxMode: 'read_only', cwd: '/tmp/ws', deliverablesDir: delivPath },
      new AbortController().signal,
      baseCtx,
    )) { /* drain */ }

    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.env?.LEAF_DELIVERABLES_DIR, delivPath);
    assert.ok(
      calls[0]!.args.includes(`sandbox_workspace_write.writable_roots=${JSON.stringify([delivPath])}`),
      `expected writable_roots in workspace_write args: ${JSON.stringify(calls[0]!.args)}`,
    );
    assert.equal(calls[1]!.env?.LEAF_DELIVERABLES_DIR, delivPath);
    assert.equal(
      calls[1]!.args.some((a) => a.includes('writable_roots') || a === '--add-dir' || a.startsWith('--add-dir=')),
      false,
      `read_only must never inject writable_roots/--add-dir: ${JSON.stringify(calls[1]!.args)}`,
    );
  });
});

describe('Git writeback from a linked worktree', () => {
  for (const [state, change] of [
    ['committed', 'gitlink update'],
    ['staged', 'gitlink update'],
    ['unstaged', 'gitlink update'],
    ['committed', 'gitlink addition'],
    ['committed', 'symlink deletion'],
    ['committed', 'symlink retarget'],
    ['unstaged', 'symlink deletion'],
    ['committed', 'regular file'],
  ] as const) {
    it(`keeps the batch atomic for ${state} changes (${change})`, async t => {
      const links = process.platform !== 'win32';
      if (!links && change.startsWith('symlink')) return t.skip('requires native symlinks');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-special-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const repo = path.join(dir, 'main');
      const host = path.join(dir, 'host');
      const lib = path.join(dir, 'library');
      gitSync(dir, ['init', '-q', lib]);
      gitSync(lib, ['commit', '--allow-empty', '-qm', 'A']);
      const a = gitSync(lib, ['rev-parse', 'HEAD']);
      gitSync(dir, ['init', '-q', repo]);
      const local = ['-c', 'protocol.file.allow=always', 'submodule'];
      gitSync(repo, [...local, 'add', '-q', lib, 'lib']);
      gitSync(lib, ['commit', '--allow-empty', '-qm', 'B']);
      const b = gitSync(lib, ['rev-parse', 'HEAD']);
      fs.writeFileSync(path.join(repo, 'base.txt'), 'original');
      if (links) fs.symlinkSync('base.txt', path.join(repo, 'current link'));
      gitSync(repo, ['add', '.']);
      gitSync(repo, ['commit', '-qm', 'baseline']);
      gitSync(repo, ['worktree', 'add', '-q', '-b', 'worker', host]);

      const cas = new LocalCasBlobStore({ rootDir: path.join(dir, 'cas') });
      const store = { cas, excluded: [] };
      const pkg = await packageGitWorkspace(store, host);
      assert.ok(pkg);
      const { gitSync: sync } = pkg;
      const manifest = cas.putSync(JSON.stringify({ prompt: change, gitSync: sync })).sha256;
      const ids = { actorId: 'worker', nodeId: 'peer', turnId: 'test' };
      let retry = false;
      const execute = createDefaultRemoteCasTurnExecutor({
        nodeId: ids.nodeId, dataDir: path.join(dir, 'peer'), capabilitiesConfigPath: false, env: {},
        runtimeDrivers: new RuntimeDriverRegistry([makeFakeDriver('codex', async function* ({ cwd }) {
          assert.ok(cwd);
          fs.writeFileSync(path.join(cwd, 'base.txt'), change);
          if (retry) {
            // Resetting the superproject leaves the initialized submodule at B.
            assert.equal(gitSync(path.join(cwd, 'lib'), ['rev-parse', 'HEAD']), b);
            gitSync(path.join(cwd, 'lib'), ['checkout', '-q', a]);
          } else if (change === 'gitlink addition') {
            gitSync(cwd, [...local, 'add', '-q', lib, 'new-lib']);
          } else if (change === 'gitlink update') {
            gitSync(cwd, [...local, 'update', '-q', '--init', '--', 'lib']);
            gitSync(path.join(cwd, 'lib'), ['checkout', '-q', b]);
          } else if (change.startsWith('symlink')) {
            const link = path.join(cwd, 'current link');
            assert.equal(fs.readlinkSync(link), 'base.txt');
            fs.unlinkSync(link);
            if (change === 'symlink retarget') fs.symlinkSync('.gitmodules', link);
          }
          if (state !== 'unstaged') {
            gitSync(cwd, ['add', '-A']);
            if (change === 'gitlink update') assert.equal(gitSync(cwd, ['rev-parse', ':lib']), retry ? a : b);
          }
          if (state === 'committed') {
            gitSync(cwd, ['commit', '-qm', change]);
            assert.equal(gitSync(cwd, ['status', '--porcelain']), '');
          }
          if (state !== 'committed' || change === 'gitlink addition') {
            gitSync(cwd, ['config', 'diff.ignoreSubmodules', 'all']);
          }
          yield { type: 'completed', runtimeId: 'codex', text: 'done', latencyMs: 1, timestamp: Date.now() };
        })]),
      });
      const run = (turnId: string) => execute({
        type: 'turn.assign', actorId: ids.actorId, turnId, issueId: 'I5028', leaseEpoch: 1, agentType: 'codex',
        ts: Date.now(), sandboxMode: 'workspace_write', inputManifestSha256: manifest, actionScope: 'test',
      }, { actorId: ids.actorId, sessionId: 'node:test' }, t.signal, cas, { deferUpload: true });
      const result = await run(ids.turnId);
      // Mirror the dispatcher's success gate. A false success really publishes the partial commit here.
      if (result.outcome === 'ok') {
        const worktree = { branch: 'worker', head: sync.baseCommit };
        const plan = await prepareWorkspaceApply(store, { ...pkg.binding, manifest, gitSync: sync, worktree }, {
          ...ids, outcome: 'ok', outputSha256: result.outputSha256, completedAt: Date.now(),
        });
        await plan.commit();
      }
      const head = gitSync(host, ['rev-parse', 'HEAD']);
      if (change === 'regular file') {
        assert.equal(result.outcome, 'ok', result.error);
        assert.notEqual(head, sync.baseCommit);
        assert.equal(fs.readFileSync(path.join(host, 'base.txt'), 'utf8'), change);
      } else {
        assert.equal(head, sync.baseCommit);
        assert.equal(fs.readFileSync(path.join(host, 'base.txt'), 'utf8'), 'original');
        assert.equal(result.outcome, 'ok', result.error);
        assert.ok(result.outputSha256);
        const output = JSON.parse(cas.getSync(result.outputSha256)!.data.toString());
        assert.deepEqual(output.artifacts, []);
        assert.equal(output.text, 'done');
        assert.match(
          output.workspaceWarning ?? '',
          change.startsWith('gitlink') ? /lib|new-lib/ : /current link:symlink/,
        );
      }
      assert.equal(gitSync(host, ['rev-parse', 'HEAD:lib']), a);
      if (links) assert.equal(fs.readlinkSync(path.join(host, 'current link')), 'base.txt');
      assert.equal(gitSync(host, ['status', '--porcelain']), '');
      if (state === 'committed' && change === 'gitlink update') {
        retry = true;
        const repaired = await run('retry');
        assert.equal(repaired.outcome, 'ok', repaired.error);
      }
    });
  }
});

describe('Git batch writeback & symlink ancestor guard', () => {
for (const [from, to] of [
  ['run.cmd', 'run.cmd'],
  ['lib', 'lib/index.js'],
  ['lib/index.js', 'lib'],
] as const) {
  it(`writes back ${from} -> ${to} and its sibling in one Git batch`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-writeback-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const host = path.join(root, 'host');
    const peer = path.join(root, 'peer');
    const cas = new LocalCasBlobStore({ rootDir: path.join(root, 'cas') });
    const store = { cas, excluded: [] };
    const signal = new AbortController().signal;
    const git = (...args: string[]) => execFileSync('git', args, { cwd: host });
    fs.mkdirSync(host);
    git('init', '-q');
    fs.writeFileSync(path.join(host, '.gitattributes'), '*.cmd text eol=crlf\n');
    const oldPath = path.join(host, from);
    fs.mkdirSync(path.dirname(oldPath), { recursive: true });
    fs.writeFileSync(oldPath, 'old\r\n');
    git('add', '.');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'base');
    const pkg = await packageGitWorkspace(store, host);
    assert.ok(pkg);
    git('clone', '-q', '.', peer);
    const before = await captureGitWorkspaceBefore(peer, signal);
    if (from !== to) fs.rmSync(path.join(peer, 'lib'), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(peer, to)), { recursive: true });
    fs.writeFileSync(path.join(peer, to), 'new\r\n');
    fs.writeFileSync(path.join(peer, 'extra'), 'extra');
    const { artifacts } = await collectGitWorkspaceChanges(peer, before, cas, signal, true);
    const manifest = cas.putSync(Buffer.from(JSON.stringify({ gitSync: pkg.gitSync }))).sha256;
    const turnId = 'test';
    const outputSha256 = cas.putSync(Buffer.from(JSON.stringify({
      schemaVersion: 1, turnId, inputBlobRefs: [manifest], artifacts,
    }))).sha256;
    const apply = () => applyWorkspaceAsync(store, { ...pkg.binding, gitSync: pkg.gitSync, manifest },
      { turnId, outputSha256, outcome: 'ok', completedAt: 1 });
    fs.writeFileSync(oldPath, 'concurrent');
    await assert.rejects(apply(), /remote_cas_workspace_conflict/);
    assert.equal(fs.existsSync(path.join(host, 'extra')), false);
    fs.writeFileSync(oldPath, 'old\r\n');
    await apply();
    await apply();
    assert.equal(fs.readFileSync(path.join(host, to), 'utf8'), 'new\r\n');
    assert.equal(fs.readFileSync(path.join(host, 'extra'), 'utf8'), 'extra');
  });
}

it('rejects a symlink ancestor even when Git ignores the replacement itself', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-writeback-link-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const lib = path.join(repo, 'lib');
  fs.mkdirSync(lib, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  git('init', '-q');
  fs.writeFileSync(path.join(lib, 'index.js'), 'original');
  fs.writeFileSync(path.join(repo, '.gitignore'), '/lib\n');
  git('add', '-f', 'lib/index.js', '.gitignore');
  git('-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'base');
  const signal = new AbortController().signal;
  const before = await captureGitWorkspaceBefore(repo, signal);
  fs.renameSync(lib, path.join(root, 'outside'));
  fs.symlinkSync(path.join(root, 'outside'), lib, 'junction');
  const cas = new LocalCasBlobStore({ rootDir: path.join(root, 'cas') });
  await assert.rejects(collectGitWorkspaceChanges(repo, before, cas, signal, true),
    /remote_cas_unsafe_artifact:lib\/index\.js:symlink_in_path/);
});

it('shares bare-repo object pool across concurrent workers and sends tiny cross-session (nodeId, gitCommonDir) incremental bundles', async () => {
  const { repoDir } = createLargeGitRepo(15);
  const cwds: string[] = [];
  const drivers = new RuntimeDriverRegistry([
    makeFakeDriver('codex', async function* (req: TurnRequest) {
      cwds.push(req.cwd!);
      yield { type: 'completed', text: `ok-${cwds.length}`, sessionId: `sess-pool-${cwds.length}`, latencyMs: 2 };
    }),
  ]);

  const ctx = await setupGatewayAndNode({ drivers, nodeId: 'peer-pool-1' });
  const manifests: Array<Record<string, unknown>> = [];
  try {
    await waitForCondition(
      () => ctx.gateway.nodeBridge.listNodes().some((n) => n.nodeId === 'peer-pool-1') === true,
      5_000,
    );
    const origDispatch = ctx.gateway.nodeBridge.dispatchTurn.bind(ctx.gateway.nodeBridge);
    ctx.gateway.nodeBridge.dispatchTurn = (nodeId, frame) => {
      if (frame.inputManifestSha256) {
        const blob = ctx.cas.getSync(frame.inputManifestSha256);
        if (blob) manifests.push(JSON.parse(blob.data.toString('utf8')));
      }
      return origDispatch(nodeId, frame);
    };

    for (const [id, issueId] of [['w-pool-1', 'I71'], ['w-pool-2', 'I72']] as const) {
      await ctx.client.request({
        op: 'actor.upsert',
        actor: {
          id,
          kind: 'worker',
          name: `Pool Worker ${id}`,
          status: 'idle',
          parentId: 'root',
          issueId,
          model: 'codex',
          workDir: repoDir,
          workspace: { kind: 'dir', root: repoDir },
        },
      });
    }

    // Worker 1 populates the node-level bare-repo pool on Turn 1.
    const seq1 = await ctx.postTurn('w-pool-1', 'worker 1 initial turn');
    await waitForCondition(() => ctx.drained(seq1) != null, 15_000);
    assert.equal(manifests.length, 1);
    const gs1 = manifests[0]!.gitSync as Record<string, unknown>;
    assert.equal(gs1.incremental, undefined);
    assert.equal(typeof gs1.repoKey, 'string');
    const baseBundleBytes = ctx.cas.getSync(String(gs1.bundleSha256))!.data.byteLength;
    assert.ok(baseBundleBytes > 0);
    const alternates1 = fs.readFileSync(path.join(cwds[0]!, '.git', 'objects', 'info', 'alternates'), 'utf8');
    assert.ok(alternates1.includes('git-pools'), `expected worker 1 to link shared git-pools alternates, got: ${alternates1}`);

    // Advance host HEAD by 1 tiny commit, then run a brand-new Worker 2 on the SAME node.
    fs.writeFileSync(path.join(repoDir, 'tiny-delta.ts'), 'export const delta = 1;\n');
    gitSync(repoDir, ['add', 'tiny-delta.ts']);
    gitSync(repoDir, ['commit', '-m', 'tiny delta commit']);

    const seq2 = await ctx.postTurn('w-pool-2', 'worker 2 fresh actor on same node');
    await waitForCondition(() => ctx.drained(seq2) != null, 15_000);
    assert.equal(manifests.length, 2, 'Worker 2 must succeed on first attempt using shared bare-repo pool');
    const gs2 = manifests[1]!.gitSync as Record<string, unknown>;
    assert.equal(gs2.incremental, true, 'Worker 2 must receive incremental bundle from (nodeId, gitCommonDir) watermark');
    assert.equal(gs2.parentCommit, gs1.baseCommit);
    const incBundleBytes = ctx.cas.getSync(String(gs2.bundleSha256))!.data.byteLength;
    assert.ok(
      incBundleBytes < baseBundleBytes,
      `incremental bundle (${incBundleBytes} B) must be smaller than base bundle (${baseBundleBytes} B)`,
    );
    assert.notEqual(cwds[1], cwds[0], 'Worker 2 has its own isolated workspace');
    const alternates2 = fs.readFileSync(path.join(cwds[1]!, '.git', 'objects', 'info', 'alternates'), 'utf8');
    assert.ok(alternates2.includes('git-pools'), 'Worker 2 must share bare-repo pool via objects/info/alternates');

    // Concurrent multi-worker hydration against the same bare-repo pool serializes cleanly under per-repoKey lock.
    const poolRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-git-pool-concurrent-'));
    try {
      const cas = new LocalCasBlobStore({ rootDir: path.join(poolRoot, 'cas') });
      const pkg = await packageGitWorkspace({ cas, excluded: [] }, repoDir);
      assert.ok(pkg);
      const workers = Array.from({ length: 4 }, (_, idx) => {
        const ws = path.join(poolRoot, `ws-${idx}`);
        const td = path.join(poolRoot, `turn-${idx}`);
        fs.mkdirSync(ws, { recursive: true });
        fs.mkdirSync(td, { recursive: true });
        return { ws, td };
      });
      await Promise.all(
        workers.map(({ ws, td }) =>
          hydrateGitSyncWorkspace({
            workspaceDir: ws,
            turnDir: td,
            gitSync: pkg.gitSync,
            blobBuffers: new Map(),
            blobStore: cas,
            signal: new AbortController().signal,
            poolRootDir: path.join(poolRoot, 'git-pools'),
          }),
        ),
      );
      for (const { ws } of workers) {
        assert.equal(fs.readFileSync(path.join(ws, 'tiny-delta.ts'), 'utf8'), 'export const delta = 1;\n');
        assert.ok(fs.existsSync(path.join(ws, '.git', 'objects', 'info', 'alternates')));
      }
    } finally {
      fs.rmSync(poolRoot, { recursive: true, force: true });
    }
  } finally {
    await ctx.cleanup();
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

it('batches structured TurnTrace progress events without dropping tool boundaries and persists normalized steps in outputDoc', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-remote-trace-exec-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const blobStore = new LocalCasBlobStore({ rootDir: path.join(root, 'cas') });
  let capturedWorkspaceDir = '';
  const drivers = new RuntimeDriverRegistry([
    makeFakeDriver('codex', async function* (req: TurnRequest) {
      capturedWorkspaceDir = req.cwd!;
      const subDir = path.join(capturedWorkspaceDir, 'packages', 'demo');
      fs.mkdirSync(subDir, { recursive: true });
      yield {
        type: 'delta',
        text: '',
        traceEvents: [
          { kind: 'thinking', text: 'checking package test suite', ts: 1000 },
          {
            kind: 'tool_start',
            toolName: 'command_execution',
            callId: 'call-test-1',
            detail: `node --test ${path.join(capturedWorkspaceDir, 'packages', 'demo', 'ok.test.ts')}`,
            cwd: subDir,
            ts: 1001,
          },
          { kind: 'tool_stdout', toolName: 'command_execution', callId: 'call-test-1', text: '# pass 2\n# fail 0\n', ts: 1002 },
          { kind: 'tool_end', toolName: 'command_execution', callId: 'call-test-1', exitCode: 0, ts: 1003 },
          { kind: 'token', text: 'Tests passed cleanly.', ts: 1004 },
        ],
      } as TurnEvent;
      yield { type: 'completed', text: 'Tests passed cleanly.', sessionId: 'sess-trace-1', latencyMs: 12 };
    }),
  ]);

  const executor = createDefaultRemoteCasTurnExecutor({
    nodeId: 'node-trace-1',
    dataDir: path.join(root, 'node-data'),
    runtimeDrivers: drivers,
  });
  const manifestSha = blobStore.putSync(Buffer.from(JSON.stringify({ prompt: 'run demo tests', runtimeId: 'codex' }), 'utf8')).sha256;
  const progressBatches: Array<{ status: string; summary?: string; events?: readonly unknown[] }> = [];
  const outcome = await executor(
    {
      type: 'turn.assign',
      turnId: 'turn-trace-exec-1',
      leaseEpoch: 1,
      agentType: 'codex',
      actorId: 'w-trace',
      actionScope: 'actor_turn: kind=worker actor=w-trace',
      inputManifestSha256: manifestSha,
      ts: Date.now(),
    },
    { actorId: 'w-trace', sessionId: 'node:node-trace-1:turn-trace-exec-1:e1', hydratedBlobPaths: new Map() },
    new AbortController().signal,
    blobStore,
    {
      onProgress: (status, summary, events) => {
        progressBatches.push({ status, summary, events });
      },
      isConnected: () => true,
    },
  );
  assert.equal(outcome.outcome, 'ok');
  assert.ok(outcome.outputSha256);

  const allEvents = progressBatches.flatMap((b) => (b.events ?? []) as Array<Record<string, unknown>>);
  assert.ok(allEvents.some((e) => e.kind === 'tool_start' && e.callId === 'call-test-1'));
  assert.ok(allEvents.some((e) => e.kind === 'tool_end' && e.callId === 'call-test-1' && e.exitCode === 0));
  const startEv = allEvents.find((e) => e.kind === 'tool_start');
  assert.equal(startEv?.cwd, 'packages/demo', 'remote cwd must normalize to relative path');
  assert.equal(String(startEv?.detail ?? '').includes(capturedWorkspaceDir), false, 'remote workspace path must not leak in detail');
  assert.ok(String(startEv?.detail ?? '').includes('packages/demo/ok.test.ts'));

  const outputDoc = JSON.parse(blobStore.getSync(outcome.outputSha256)!.data.toString('utf8')) as {
    steps?: Array<Record<string, unknown>>;
  };
  assert.ok(Array.isArray(outputDoc.steps) && outputDoc.steps.length === 2);
  assert.equal(outputDoc.steps[0]?.kind, 'thinking');
  assert.equal(outputDoc.steps[1]?.kind, 'tool');
  assert.equal(outputDoc.steps[1]?.toolName, 'command_execution');
  assert.equal(outputDoc.steps[1]?.cwd, 'packages/demo');
  assert.equal(outputDoc.steps[1]?.exitCode, 0);
  assert.ok(String(outputDoc.steps[1]?.output ?? '').includes('# pass 2'));
});
});
