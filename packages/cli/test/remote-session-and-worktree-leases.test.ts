// Consolidated remote worker persistent session continuity, billing/budget caps,
// worktree_leases production chain, and node-daemon GC lifecycle contracts.

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createExecdDaemon, createWorktreeDriver } from '../../execd/src/index.ts';
import { GatewayServer } from '../../gateway/src/index.ts';
import {
  KernelServer,
  openKernelDb,
  type WorktreeLeaseAcquireResponse,
  type WorktreeLeaseHeartbeatResponse,
  type WorktreeLeaseRecord,
} from '../../kernel/src/index.ts';
import {
  LocalCasBlobStore,
  RuntimeDriverRegistry,
  createDefaultRuntimeDriverRegistry,
  type TurnRequest,
} from '../../node/src/index.ts';
import { PolicyStore } from '../../platform/src/index.ts';
import { runFixtureTurn } from '../../runner/test/helpers/mock-turn.ts';
import {
  BoundaryClient,
  HostTurnExecutor,
  ONESHOT_EPHEMERAL_OWNER_FILE,
  shouldNodeOwnAgyHomesGc,
  shouldNodeOwnWorktreeGc,
  startAgyHomesGcCoordinator,
  startWorktreeGcCoordinator,
  type ModelProvider,
} from '../../runner/src/index.ts';
import { listActorWorktreeLeases } from '../src/ctx/worktree-lifecycle.ts';
import type { CtxEnv } from '../src/ctx/env.ts';
import { runLeafNodeCli } from '../src/node-cli.ts';
import {
  RemoteCasWorkspaceManager,
  startNodeDaemon,
  type RunningNodeDaemon,
} from '../src/node-daemon.ts';
import { LocalFsTurnTransportAdapter } from '../src/node-transport-adapters.ts';
import { createDeferred, createTcpProxy, waitForCondition } from './helpers/async.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { backdateTree, initTempGitRepo } from './helpers/git.ts';
import { makeFakeDriver, makeFastMockProvider as makeMockProvider } from './helpers/stubs.ts';


async function setupControlPlaneAndPeer(opts: {
  drivers: RuntimeDriverRegistry;
  runtimes?: Array<{ agentType: string; maxConcurrency: number; availableConcurrency: number; health: 'healthy' }>;
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4406-ctrl-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4406-peer-'));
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
  const logs: Record<string, unknown>[] = [];
  const gateway = new GatewayServer({
    settingsPath: path.join(dir, 'settings.json'),
    ...paths,
    stateDbPath: paths.dbPath,
    host: '127.0.0.1',
    port: 0,
    buildId: 'i4406-test',
    requireAuth: false,
    autoDiscoverPlugins: false,
    env,
    nodeTurnDispatcher: { tickMs: 25, syncPollMs: 20, log: event => logs.push(event) },
  });
  const addr = await gateway.start();
  const client = new BoundaryClient(paths.socketPath, { env, authToken: null });
  await client.connect();

  await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: dir } });
  await client.request({ op: 'issue.create', issue: { id: 'I4406', num: 4406, title: 'Unified Remote Session', status: 'doing', assigneeId: 'root' } });
  await client.request({ op: 'issue.create', issue: { id: 'I4407', num: 4407, title: 'Other Issue', status: 'doing', assigneeId: 'root' } });

  const base = `http://127.0.0.1:${addr.port}`;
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
  const minted = await cli(['pair-code', '--label', 'peer-i4406']);
  await cli(['pair', '--code', minted.code, '--node-id', 'peer-i4406', '--data-dir', dataDir]);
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

  const peer: RunningNodeDaemon = await startNodeDaemon({
    mode: 'remote-cas',
    dataDir,
    placement: 'desktop',
    env: { HOME: dataDir },
    runtimes: opts.runtimes ?? [{ agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
    explicitAgents: true,
    emitLogs: false,
    capabilities: ['git:repos'],
    remoteTurnRuntimeDrivers: opts.drivers,
  });

  const drained = (seq: number) => db.raw.prepare('SELECT drained_at FROM inbox WHERE seq=?').get(seq)?.drained_at;

  const cleanup = async () => {
    await peer.stop('test_cleanup').catch(() => {});
    await client.close().catch(() => {});
    await gateway.close().catch(() => {});
    await kernel.close().catch(() => {});
    try { db.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  };

  return { dir, dataDir, db, kernel, gateway, addr, client, peer, drained, cleanup, logs };
}

describe('Unified remote worker persistent workspace & multi-turn session continuity', { concurrency: 4 }, () => {
  for (const scenario of [
    'first plain stop', 'first pinned stop', 'cross-issue explicit stop', 'cross-issue implicit stop',
    'session plain stop', 'session pinned stop', 'session attachment stop', 'session intermediate attachment',
    'session unbound pinned stop', 'session unbound attachment stop', 'cross-issue explicit attachment',
  ]) {
    it(`delivers the original task and correction together on the very next attempt: ${scenario}`, async () => {
      const attempts: string[] = [];
      let aborted = false;
      const drivers = new RuntimeDriverRegistry([
        makeFakeDriver('codex', async function* (req, signal) {
          const prompt = req.prompt.split('</leaf-system-context>').at(-1)!;
          attempts.push(prompt);
          if (prompt.includes('ORIGINAL TASK') && !aborted) {
            await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
            aborted = true;
            return;
          }
          yield { type: 'completed', runtimeId: 'codex', text: 'ack', latencyMs: 1, timestamp: Date.now() };
        }),
      ]);
      const ctx = await setupControlPlaneAndPeer({ drivers });
      try {
        const id = 'worker-interrupt';
        await ctx.client.request({
          op: 'actor.upsert',
          actor: { id, kind: 'worker', name: id, status: 'idle', model: 'codex-cli/gpt-5',
            ...(scenario.includes('unbound') ? {} : { issueId: 'I4406' }) },
        });
        const post = async (payload: object, kind = 'message', refId?: string, readUrgency = 'now') =>
          (await ctx.client.request<{ inboxSeq: number }>({
            op: 'inbox.post', message: { targetActorId: id, senderId: 'root', kind, readUrgency, payload, refId },
          })).inboxSeq;
        const pin = { preferredNodeId: 'peer-i4406' };
        const session = scenario.startsWith('session');
        if (session) {
          const warmup = await post({ goal: 'warmup', requiredCapabilities: ['git:repos'] }, 'delegate', 'I4406');
          await waitForCondition(() => ctx.drained(warmup) != null);
        }
        const original = session
          ? await post({ body: 'ORIGINAL TASK' })
          : await post({ goal: 'ORIGINAL TASK', ...pin }, 'delegate', 'I4406');
        const retry = session ? 2 : 1;
        await waitForCondition(() => attempts.length === retry);
        const cas = new LocalCasBlobStore({ rootDir: path.join(ctx.dir, 'traces') });
        const attachment = { blobRefs: [cas.putSync('real document').sha256] };
        const other = scenario.startsWith('cross-issue') ? await post({ body: 'OTHER ISSUE' }, 'message', 'I4407') : null;
        const doc = scenario.endsWith('attachment')
          ? await post({ body: 'ADD DOC', ...attachment }, 'message', other ? 'I4406' : undefined) : null;
        const stop = await post({
          body: 'STOP NOW',
          ...(scenario.includes('pinned') ? pin : {}),
          ...(scenario.endsWith('attachment stop') ? attachment : {}),
        }, 'message', scenario === 'cross-issue explicit stop' ? 'I4406' : undefined, 'interrupt');
        await waitForCondition(() => attempts.length > retry);
        assert.ok(aborted);
        assert.match(attempts[retry]!, /ORIGINAL TASK[\s\S]*STOP NOW/);
        assert.doesNotMatch(attempts[retry]!, /OTHER ISSUE/);
        if (doc) assert.match(attempts[retry]!, /ORIGINAL TASK[\s\S]*ADD DOC[\s\S]*STOP NOW/);
        await waitForCondition(() => ctx.drained(stop) != null);
        assert.ok(ctx.drained(original) != null);
        if (doc) assert.ok(ctx.drained(doc) != null);
        if (other) {
          await waitForCondition(() => ctx.drained(other) != null);
          assert.match(attempts[retry + 1]!, /OTHER ISSUE/);
          assert.doesNotMatch(attempts[retry + 1]!, /ORIGINAL TASK|STOP NOW/);
        }
        assert.equal(attempts.length, retry + 1 + Number(Boolean(other)));
      } finally {
        await ctx.cleanup();
      }
    });
  }

  for (const [kind, attach] of [
    ['remote_turn', false], ['remote_turn', true], ['manifest', false], ['manifest', true], ['full blob batch', true],
  ] as const) {
    it(`dispatches ${attach ? 'attached' : 'plain'} STOP first and leaves the incompatible ${kind} held and intact`, async () => {
      const attempts: string[] = [];
      const drivers = new RuntimeDriverRegistry([
        makeFakeDriver('codex', async function* (req, signal) {
          attempts.push(req.prompt);
          if (attempts.length === 1) {
            await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
            return;
          }
          yield { type: 'completed', runtimeId: 'codex', text: 'stopped', latencyMs: 1, timestamp: Date.now() };
        }),
      ]);
      const ctx = await setupControlPlaneAndPeer({ drivers });
      try {
        const id = 'worker-incompatible';
        await ctx.client.request({
          op: 'actor.upsert', actor: { id, kind: 'worker', name: id, status: 'idle', model: 'codex-cli/gpt-5', issueId: 'I4406' },
        });
        const cas = new LocalCasBlobStore({ rootDir: path.join(ctx.dir, 'traces') });
        const prompt = 'ORIGINAL TASK';
        const payload = {
          preferredNodeId: 'peer-i4406',
          ...(kind === 'manifest' ? { inputManifestSha256: cas.putSync(JSON.stringify({ prompt })).sha256 } : { body: prompt }),
          ...(kind === 'full blob batch' ? { blobRefs: Array.from({ length: 256 }, (_, i) => cas.putSync(`doc-${i}`).sha256) } : {}),
        };
        const original = (await ctx.client.request<{ inboxSeq: number }>({
          op: 'inbox.post', message: { targetActorId: id, senderId: 'root', kind: kind === 'remote_turn' ? kind : 'message',
            refId: 'I4406', readUrgency: 'now', payload },
        })).inboxSeq;
        await waitForCondition(() => attempts.length === 1, 10000);
        assert.match(attempts[0]!, /ORIGINAL TASK/);
        const stop = (await ctx.client.request<{ inboxSeq: number }>({
          op: 'inbox.post', message: { targetActorId: id, senderId: 'root', kind: 'message', readUrgency: 'interrupt',
            payload: { body: 'STOP NOW', ...(attach ? { blobRefs: [cas.putSync('stop attachment').sha256] } : {}) } },
        })).inboxSeq;
        await waitForCondition(() => attempts.length >= 2);
        assert.match(attempts[1]!, /STOP NOW/);
        assert.doesNotMatch(attempts[1]!, /ORIGINAL TASK/);
        await waitForCondition(() => ctx.drained(stop) != null);
        assert.equal(ctx.drained(original), null);
        assert.equal(ctx.db.raw.prepare('SELECT status FROM actors WHERE id=?').get(id)?.status, 'held');
        const stored = JSON.parse(String(ctx.db.raw.prepare('SELECT payload FROM inbox WHERE seq=?').get(original)?.payload));
        assert.deepEqual(stored.blobRefs, payload.blobRefs);
        assert.equal(stored.inputManifestSha256, payload.inputManifestSha256);
        assert.equal(attempts.length, 2);
      } finally {
        await ctx.cleanup();
      }
    });
  }

  it('bills only AGY session deltas and blocks the next remote dispatch at the daily limit', async () => {
    let runs = 0;
    const ctx = await setupControlPlaneAndPeer({
      runtimes: [
        { agentType: 'agy', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' },
        { agentType: 'default', maxConcurrency: 1, availableConcurrency: 1, health: 'healthy' },
      ],
      drivers: new RuntimeDriverRegistry([
        makeFakeDriver('agy', async function* (req) {
          runs++;
          assert.equal(req.resumeSessionId, runs === 1 ? undefined : 'agy-session');
          yield { type: 'completed', runtimeId: 'agy', sessionId: 'agy-session', text: 'ok', latencyMs: 3,
            timestamp: Date.now(), usage: { inputTokens: 100 * runs, outputTokens: 20 * runs, contextTokens: 60 + runs, costUsd: runs * 0.1 } };
        }),
        makeFakeDriver('default', async function* () {
          runs++;
          yield { type: 'completed', runtimeId: 'default', text: 'ok', latencyMs: 3, timestamp: Date.now() };
        }),
      ]),
    });
    try {
      const settings = await fetch(`http://127.0.0.1:${ctx.addr.port}/api/settings`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { dailyBudgetCents: 20 } }),
      });
      assert.equal(settings.status, 200);
      await ctx.client.request({ op: 'actor.upsert', actor: {
        id: 'metered', kind: 'worker', name: 'metered', status: 'idle', model: 'agy-cli/gemini', issueId: 'I4406',
      } });
      const post = async () => (await ctx.client.request<{ inboxSeq: number }>({
        op: 'inbox.post', message: { targetActorId: 'metered', senderId: 'root', kind: 'delegate',
          refId: 'I4406', readUrgency: 'now', payload: { goal: 'continue', requiredCapabilities: ['git:repos'] } },
      })).inboxSeq;
      for (let i = 0; i < 2; i++) {
        const seq = await post();
        await waitForCondition(() => ctx.drained(seq) != null);
      }
      assert.deepEqual(ctx.db.raw.prepare(
        "SELECT cost_cents, meta FROM messages_meta WHERE actor_id='metered' AND role='assistant' ORDER BY rowid",
      ).all().map(row => {
        const { usage } = JSON.parse(String(row.meta));
        return [row.cost_cents, usage.inputTokens, usage.contextTokens];
      }), [[10, 100, 61], [10, 100, 62]]);
      await ctx.client.request({ op: 'actor.upsert', actor: {
        id: 'metered-api', kind: 'worker', name: 'metered-api', status: 'idle', model: 'gpt-5', issueId: 'I4406',
      } });
      const blocked = (await ctx.client.request<{ inboxSeq: number }>({
        op: 'inbox.post', message: { targetActorId: 'metered-api', senderId: 'root', kind: 'delegate',
          refId: 'I4406', readUrgency: 'now', payload: { goal: 'continue', requiredCapabilities: ['git:repos'] } },
      })).inboxSeq;
      await waitForCondition(() => ctx.logs.some(event => event.event === 'gateway.node_turn_dispatcher.budget_blocked'));
      assert.equal(ctx.drained(blocked), null);
      assert.equal(runs, 2);
    } finally {
      await ctx.cleanup();
    }
  });

  it('1. preserves persistent cwd, native sessionId resume, and workspace state across Turn 1 delegate -> Turn 2 follow-up (with and without repeated capabilities), and cleans up on kill', async () => {
    const observed: Array<{ cwd: string; prompt: string; resumeSessionId?: string; seenCache: boolean; projectText: string }> = [];
    const generated = ['.build', 'DerivedData', 'target'];
    let turnCounter = 0;

    const drivers = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req: TurnRequest) {
        turnCounter += 1;
        const cwd = req.cwd!;
        const cachePath = path.join(cwd, 'dist', 'build.cache');
        const seenCache = fs.existsSync(cachePath);
        const projectText = fs.readFileSync(path.join(cwd, 'PROJECT.txt'), 'utf8');
        observed.push({
          cwd,
          prompt: req.prompt,
          resumeSessionId: req.resumeSessionId,
          seenCache,
          projectText,
        });

        if (turnCounter === 1) {
          fs.writeFileSync(path.join(cwd, 'PROJECT.txt'), 'turn1-edited');
          fs.mkdirSync(path.join(cwd, 'dist'), { recursive: true });
          fs.writeFileSync(cachePath, 'warm-cache-from-turn1');
          for (const name of generated) {
            fs.mkdirSync(path.join(cwd, name));
            const output = path.join(cwd, name, 'binary');
            fs.writeFileSync(output, '');
            fs.truncateSync(output, 33 * 1024 * 1024);
          }
          fs.symlinkSync(path.join(cwd, '.build'), path.join(cwd, 'latest'), 'junction');
          yield { type: 'started', runtimeId: 'codex', sessionId: 'codex-thread-i4406-1', timestamp: Date.now() };
          yield {
            type: 'completed',
            runtimeId: 'codex',
            sessionId: 'codex-thread-i4406-1',
            text: 'Turn 1 acknowledged marker and updated PROJECT.txt',
            latencyMs: 5,
            timestamp: Date.now(),
          };
        } else if (turnCounter === 2) {
          fs.writeFileSync(path.join(cwd, 'PROJECT.txt'), `${projectText}+turn2-followup`);
          yield {
            type: 'completed',
            runtimeId: 'codex',
            sessionId: req.resumeSessionId,
            text: 'Turn 2 resumed same session and updated PROJECT.txt',
            latencyMs: 4,
            timestamp: Date.now(),
          };
        } else {
          yield {
            type: 'completed',
            runtimeId: 'codex',
            sessionId: req.resumeSessionId,
            text: 'Turn 3 resumed without repeated capabilities',
            latencyMs: 3,
            timestamp: Date.now(),
          };
        }
      }),
    ]);

    const ctx = await setupControlPlaneAndPeer({ drivers });
    try {
      const workspace = path.join(ctx.dir, 'host-workspace');
      fs.mkdirSync(workspace, { recursive: true });
      fs.writeFileSync(path.join(workspace, 'PROJECT.txt'), 'initial-host-content');

      await ctx.client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-online', kind: 'worker', name: 'worker-online', status: 'idle', model: 'codex-cli/gpt-5', workDir: workspace, issueId: 'I4406' },
      });

      const marker = `CONSTRAINT-${crypto.randomUUID()}`;
      // Turn 1: delegate
      const seq1 = (await ctx.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-online',
          senderId: 'root',
          kind: 'delegate',
          refId: 'I4406',
          readUrgency: 'now',
          payload: { goal: `Obey ${marker} and edit PROJECT.txt`, requiredCapabilities: ['git:repos'] },
        },
      })).inboxSeq;
      await waitForCondition(() => ctx.drained(seq1) != null);
      assert.equal(observed.length, 1);
      assert.equal(observed[0]!.resumeSessionId, undefined);
      assert.equal(observed[0]!.seenCache, false);
      assert.equal(observed[0]!.projectText, 'initial-host-content');
      assert.equal(fs.readFileSync(path.join(workspace, 'PROJECT.txt'), 'utf8'), 'turn1-edited');

      // Turn 2: follow-up message on SAME actor + SAME issue with repeated requiredCapabilities
      const seq2 = (await ctx.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-online',
          senderId: 'root',
          kind: 'message',
          refId: 'I4406',
          readUrgency: 'now',
          payload: { text: 'Continue obeying Turn 1 marker', requiredCapabilities: ['git:repos'] },
        },
      })).inboxSeq;
      await waitForCondition(() => ctx.drained(seq2) != null);
      assert.equal(observed.length, 2);
      assert.equal(observed[1]!.cwd, observed[0]!.cwd, 'Turn 2 must reuse the EXACT same persistent cwd');
      assert.equal(observed[1]!.resumeSessionId, 'codex-thread-i4406-1', 'Turn 2 must natively resume Turn 1 sessionId');
      assert.equal(observed[1]!.seenCache, true, 'Turn 2 must see persistent remote workspace state from Turn 1');
      assert.equal(observed[1]!.projectText, 'turn1-edited');
      assert.match(observed[1]!.prompt, /^<leaf-system-context>[\s\S]*<\/leaf-system-context>\n\nContinue obeying Turn 1 marker(?:\n\n\[Deliverables dir: [^\]]+\])?$/);
      assert.doesNotMatch(observed[1]!.prompt, /Prior conversation context/);
      assert.equal(fs.readFileSync(path.join(workspace, 'PROJECT.txt'), 'utf8'), 'turn1-edited+turn2-followup');

      for (const name of generated) {
        assert.ok(fs.existsSync(path.join(observed[1]!.cwd, name, 'binary')));
        assert.equal(fs.existsSync(path.join(workspace, name)), false);
      }
      assert.ok(fs.lstatSync(path.join(observed[1]!.cwd, 'latest')).isSymbolicLink());
      assert.equal(fs.lstatSync(path.join(workspace, 'latest'), { throwIfNoEntry: false }), undefined);

      // Turn 3: plain follow-up message WITHOUT repeating requiredCapabilities (unified with local worker ctx post!)
      const seq3 = (await ctx.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-online',
          senderId: 'root',
          kind: 'message',
          refId: 'I4406',
          readUrgency: 'now',
          payload: { text: 'Third turn plain follow-up', systemPrompt: 'follow-up rule' },
        },
      })).inboxSeq;
      await waitForCondition(() => ctx.drained(seq3) != null);
      assert.equal(observed.length, 3);
      assert.equal(observed[2]!.cwd, observed[0]!.cwd);
      assert.equal(observed[2]!.resumeSessionId, 'codex-thread-i4406-1');
      assert.match(observed[2]!.prompt, /follow-up rule\n\nThird turn plain follow-up(?:\n\n\[Deliverables dir: [^\]]+\])?$/);

      // Worker kill/stop cleans up persistent workspace on the remote node
      const stopRes = await fetch(`${ctx.addr.url}/api/agents/worker-online/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'task_done' }),
      });
      assert.equal(stopRes.status, 200);
      await waitForCondition(() => !fs.existsSync(observed[0]!.cwd), 3_000, 20);
      assert.equal(fs.readdirSync(path.join(ctx.dataDir, 'remote-turns')).length, 0);
    } finally {
      await ctx.cleanup();
    }
  });

  it('2. falls back to injecting compact verified prior-turn context for drivers without native session resume', async () => {
    const observed: Array<{ cwd: string; prompt: string; resumeSessionId?: string }> = [];
    const baseDriver = makeFakeDriver('codex', async function* (req: TurnRequest) {
      observed.push({ cwd: req.cwd!, prompt: req.prompt, resumeSessionId: req.resumeSessionId });
      yield {
        type: 'completed',
        runtimeId: 'codex',
        text: observed.length === 1 ? 'Understood Turn 1 constraint' : 'Repeated Turn 1 marker from injected context',
        latencyMs: 2,
        timestamp: Date.now(),
      };
    });
    const nonResumableDriver = { ...baseDriver, supportsSessionResume: false };

    const ctx = await setupControlPlaneAndPeer({ drivers: new RuntimeDriverRegistry([nonResumableDriver]) });
    try {
      const workspace = path.join(ctx.dir, 'ws-fallback');
      fs.mkdirSync(workspace, { recursive: true });
      await ctx.client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-stateless', kind: 'worker', name: 'worker-stateless', status: 'idle', model: 'codex-cli/gpt-5', workDir: workspace, issueId: 'I4406' },
      });

      const marker = `SECRET-FREE-MARKER-${crypto.randomUUID()}`;
      const seq1 = (await ctx.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-stateless',
          senderId: 'root',
          kind: 'delegate',
          refId: 'I4406',
          readUrgency: 'now',
          payload: { goal: `Remember ${marker} for all future turns`, requiredCapabilities: ['git:repos'] },
        },
      })).inboxSeq;
      await waitForCondition(() => ctx.drained(seq1) != null);

      const seq2 = (await ctx.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-stateless',
          senderId: 'root',
          kind: 'message',
          refId: 'I4406',
          readUrgency: 'now',
          payload: { text: 'Repeat the marker from Turn 1', requiredCapabilities: ['git:repos'] },
        },
      })).inboxSeq;
      await waitForCondition(() => ctx.drained(seq2) != null);

      assert.equal(observed.length, 2);
      assert.equal(observed[1]!.cwd, observed[0]!.cwd, 'Non-resumable driver still reuses persistent workspace');
      assert.equal(observed[1]!.resumeSessionId, undefined, 'Non-resumable driver must not receive resumeSessionId');
      assert.ok(observed[1]!.prompt.includes('[Prior conversation context for this worker session]'));
      assert.ok(observed[1]!.prompt.includes(marker), 'Turn 2 prompt must include Turn 1 marker constraint');
      assert.ok(observed[1]!.prompt.includes('Understood Turn 1 constraint'), 'Turn 2 prompt must include Turn 1 response');
      assert.ok(observed[1]!.prompt.includes('Repeat the marker from Turn 1'));
    } finally {
      await ctx.cleanup();
    }
  });

  it('3. strictly isolates persistent workspaces and sessions across different workers and different issues', async () => {
    const records: Array<{ tag: string; cwd: string; resumeSessionId?: string; prompt: string }> = [];
    const drivers = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req: TurnRequest) {
        const tag = req.prompt.includes('TAG-A-4406')
          ? 'A-4406'
          : req.prompt.includes('TAG-B-4406')
            ? 'B-4406'
            : 'A-4407';
        const localDir = path.join(req.cwd!, 'dist');
        fs.mkdirSync(localDir, { recursive: true });
        fs.writeFileSync(path.join(localDir, `local-only-${tag}.txt`), tag);
        records.push({ tag, cwd: req.cwd!, resumeSessionId: req.resumeSessionId, prompt: req.prompt });
        yield {
          type: 'completed',
          runtimeId: 'codex',
          sessionId: `sess-${tag}`,
          text: `ok-${tag}`,
          latencyMs: 1,
          timestamp: Date.now(),
        };
      }),
    ]);

    const ctx = await setupControlPlaneAndPeer({ drivers });
    try {
      const wsA = path.join(ctx.dir, 'ws-a');
      const wsB = path.join(ctx.dir, 'ws-b');
      fs.mkdirSync(wsA, { recursive: true });
      fs.mkdirSync(wsB, { recursive: true });
      await ctx.client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-a', kind: 'worker', name: 'worker-a', status: 'idle', model: 'codex-cli/gpt-5', workDir: wsA },
      });
      await ctx.client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-b', kind: 'worker', name: 'worker-b', status: 'idle', model: 'codex-cli/gpt-5', workDir: wsB },
      });

      const s1 = (await ctx.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-a', senderId: 'root', kind: 'delegate', refId: 'I4406', readUrgency: 'now',
          payload: { goal: 'TAG-A-4406 work', requiredCapabilities: ['git:repos'] },
        },
      })).inboxSeq;
      await waitForCondition(() => ctx.drained(s1) != null);

      const s2 = (await ctx.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-b', senderId: 'root', kind: 'delegate', refId: 'I4406', readUrgency: 'now',
          payload: { goal: 'TAG-B-4406 work', requiredCapabilities: ['git:repos'] },
        },
      })).inboxSeq;
      await waitForCondition(() => ctx.drained(s2) != null);

      const s3 = (await ctx.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-a', senderId: 'root', kind: 'delegate', refId: 'I4407', readUrgency: 'now',
          payload: { goal: 'TAG-A-4407 work', requiredCapabilities: ['git:repos'] },
        },
      })).inboxSeq;
      await waitForCondition(() => ctx.drained(s3) != null);

      assert.equal(records.length, 3);
      const [a4406, b4406, a4407] = records;
      assert.notEqual(a4406!.cwd, b4406!.cwd, 'Different workers on same issue must have separate workspaces');
      assert.notEqual(a4406!.cwd, a4407!.cwd, 'Same worker on different issues must have separate workspaces');
      assert.notEqual(b4406!.cwd, a4407!.cwd);
      assert.equal(b4406!.resumeSessionId, undefined, 'Worker B must not inherit Worker A sessionId');
      assert.equal(a4407!.resumeSessionId, undefined, 'Issue I4407 must not inherit Issue I4406 sessionId');
      assert.equal(fs.existsSync(path.join(b4406!.cwd, 'dist', 'local-only-A-4406.txt')), false);
      assert.equal(fs.existsSync(path.join(a4407!.cwd, 'dist', 'local-only-A-4406.txt')), false);

      // Killing worker-a removes worker-a's workspaces without touching worker-b
      const stopRes = await fetch(`${ctx.addr.url}/api/agents/worker-a/stop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'done' }),
      });
      assert.equal(stopRes.status, 200);
      await waitForCondition(() => !fs.existsSync(a4406!.cwd) && !fs.existsSync(a4407!.cwd), 3_000, 20);
      assert.equal(fs.existsSync(b4406!.cwd), true, 'Worker B workspace must remain untouched when Worker A is killed');
    } finally {
      await ctx.cleanup();
    }
  });

  it('4. official CLI drivers extract real Turn 1 sessionIds from structured output, pass native resume flags safely, reject option injection, and RemoteCasWorkspaceManager sweeps expired workspaces', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4406-cli-resume-'));
    try {
      for (const bin of ['claude', 'codex', 'agy']) {
        fs.writeFileSync(path.join(dir, bin), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      }
      const registry = createDefaultRuntimeDriverRegistry();

      for (const spec of [
        {
          id: 'claude',
          sandboxMode: 'full_access' as const,
          turn1Stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'claude turn1 reply', total_cost_usd: 0.15, usage: { input_tokens: 80, output_tokens: 9, cache_read_input_tokens: 20, cache_creation_input_tokens: 4 }, session_id: 'sess-claude-real-1' }),
          turn2Stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'claude turn2 reply', session_id: 'sess-claude-real-1' }),
          expectedSid: 'sess-claude-real-1',
          expectedTurn2Args: ['--permission-mode', 'bypassPermissions', '--allow-dangerously-skip-permissions', '-p', '--output-format', 'stream-json', '--verbose', '--resume', 'sess-claude-real-1', '--', 'follow up'],
        },
        {
          id: 'codex',
          sandboxMode: 'workspace_write' as const,
          turn1Stdout: [
            JSON.stringify({ type: 'thread.started', thread_id: 'thread-codex-real-1' }),
            JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'codex turn1 reply' } }),
            JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 80, output_tokens: 9, cached_input_tokens: 20, context_tokens: 55 } }),
          ].join('\n'),
          turn2Stdout: [
            JSON.stringify({ type: 'thread.started', thread_id: 'thread-codex-real-1', resumed: true }),
            JSON.stringify({ type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: 'codex turn2 reply' } }),
          ].join('\n'),
          expectedSid: 'thread-codex-real-1',
          expectedTurn2Args: ['exec', '--json', '-c', 'approval_policy="never"', '--sandbox', 'workspace-write', '--skip-git-repo-check', 'resume', 'thread-codex-real-1', '--', 'follow up'],
        },
        {
          id: 'agy',
          sandboxMode: 'full_access' as const,
          turn1Stdout: [
            JSON.stringify({ event: 'init', init: { conversation_id: 'conv-agy-real-1' } }),
            JSON.stringify({ event: 'step_update', step_update: { usage: { inputTokens: 40, cacheReadTokens: 15 } } }),
            JSON.stringify({ event: 'result', result: { status: 'ok', response: 'agy turn1 reply', usage: { inputTokens: 80, outputTokens: 9, cacheReadTokens: 20 }, conversation_id: 'conv-agy-real-1' } }),
          ].join('\n'),
          turn2Stdout: [
            JSON.stringify({ event: 'init', init: { conversation_id: 'conv-agy-real-1', resumed: true } }),
            JSON.stringify({ event: 'result', result: { status: 'ok', response: 'agy turn2 reply', conversation_id: 'conv-agy-real-1' } }),
          ].join('\n'),
          expectedSid: 'conv-agy-real-1',
          expectedTurn2Args: ['--mode', 'auto', '--dangerously-skip-permissions', '--input-format', 'stream-json', '--output-format', 'stream-json', '--resume', 'conv-agy-real-1'],
        },
      ]) {
        const driver = registry.get(spec.id)!;
        assert.equal(driver.supportsSessionResume, true);

        // Turn 1: NO pre-filled resumeSessionId — must extract real sessionId from structured stdout
        let turn1SessionId: string | undefined;
        let turn1Text = '';
        for await (const ev of driver.execute(
          { runtimeId: spec.id, prompt: 'initial task', sandboxMode: spec.sandboxMode, cwd: dir },
          new AbortController().signal,
          {
            env: { PATH: dir, HOME: dir },
            runCommand: async () => ({ exitCode: 0, stdout: spec.turn1Stdout, stderr: '' }),
          },
        )) {
          if (ev.type === 'completed') {
            turn1SessionId = ev.sessionId;
            turn1Text = ev.text;
            assert.deepEqual(ev.usage, {
              inputTokens: 80, outputTokens: 9, cacheReadTokens: 20, inputTokensIncludesCache: spec.id === 'codex',
              ...(spec.id === 'claude' ? { cacheWriteTokens: 4, costUsd: 0.15, contextTokens: 104 } : { contextTokens: 55 }),
            });
          }
        }
        assert.equal(turn1SessionId, spec.expectedSid, `${spec.id} Turn 1 must extract real sessionId without pre-filled input`);
        assert.equal(turn1Text, `${spec.id} turn1 reply`);

        // Turn 2: pass extracted sessionId back and verify exact CLI resume flags
        let turn2Args: string[] = [];
        let turn2SessionId: string | undefined;
        for await (const ev of driver.execute(
          { runtimeId: spec.id, prompt: 'follow up', sandboxMode: spec.sandboxMode, resumeSessionId: turn1SessionId, cwd: dir },
          new AbortController().signal,
          {
            env: { PATH: dir, HOME: dir },
            runCommand: async (_bin, args) => {
              turn2Args = [...args];
              return { exitCode: 0, stdout: spec.turn2Stdout, stderr: '' };
            },
          },
        )) {
          if (ev.type === 'completed') turn2SessionId = ev.sessionId;
        }
        assert.deepEqual(turn2Args, spec.expectedTurn2Args);
        assert.equal(turn2SessionId, spec.expectedSid);

        // Fail-closed against leading-dash sessionId option injection
        let errorCode: string | undefined;
        for await (const ev of driver.execute(
          { runtimeId: spec.id, prompt: 'follow up', sandboxMode: spec.sandboxMode, resumeSessionId: '--malicious-flag', cwd: dir },
          new AbortController().signal,
          { env: { PATH: dir, HOME: dir }, runCommand: async () => { throw new Error('must not execute'); } },
        )) {
          if (ev.type === 'error') errorCode = ev.code;
        }
        assert.equal(errorCode, 'INVALID_SESSION_ID');
      }

      // TTL expiry sweep removes old idle workspaces while keeping recent ones
      const mgr = new RemoteCasWorkspaceManager(dir, { ttlMs: 60_000 });
      const oldWs = mgr.acquireWorkspace('old-worker', 'I4406', 1_000);
      oldWs.release();
      const freshWs = mgr.acquireWorkspace('fresh-worker', 'I4406', 90_000);
      freshWs.release();
      assert.equal(mgr.sweepExpired(100_000, 60_000), 1);
      assert.equal(fs.existsSync(oldWs.workspaceDir), false);
      assert.equal(fs.existsSync(freshWs.workspaceDir), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('5. [P1-1 E2E] default CLI driver starts from zero with no pre-filled sessionId and natively resumes Turn 1 -> Turn 2', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4406-default-e2e-'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4406-default-peer-'));
    const binDir = path.join(dataDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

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
    const kernel = new KernelServer(db, { ...paths, groupCommitMs: 1, walCheckpointIntervalMs: 0, idleSweepIntervalMs: 0, env, authToken: null });
    await kernel.start();
    const gateway = new GatewayServer({
      ...paths, stateDbPath: paths.dbPath, host: '127.0.0.1', port: 0,
      buildId: 'i4406-default-e2e', requireAuth: false, autoDiscoverPlugins: false, env,
      nodeTurnDispatcher: { tickMs: 25, syncPollMs: 20 },
    });
    const addr = await gateway.start();
    const client = new BoundaryClient(paths.socketPath, { env, authToken: null });
    await client.connect();
    await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: dir } });
    await client.request({ op: 'issue.create', issue: { id: 'I4406', num: 4406, title: 'Default Driver E2E', status: 'doing', assigneeId: 'root' } });

    const base = `http://127.0.0.1:${addr.port}`;
    const cli = async (args: string[]) => {
      let stdout = '';
      let stderr = '';
      const code = await runLeafNodeCli([...args, '--url', base, '--json'], {
        env: { HOME: dataDir }, stdout: (s) => { stdout += s; }, stderr: (s) => { stderr += s; },
      });
      assert.equal(code, 0, stderr);
      return JSON.parse(stdout);
    };
    const minted = await cli(['pair-code', '--label', 'peer-default']);
    await cli(['pair', '--code', minted.code, '--node-id', 'peer-default', '--data-dir', dataDir]);
    fs.writeFileSync(
      path.join(dataDir, 'node-capabilities.json'),
      JSON.stringify({
        schemaVersion: 1, updatedAt: Date.now(), manifestRev: 1, maxConcurrency: 4,
        tiers: { tier1Safe: true, tier2LocalCredentials: true, tier3PrimaryBrowser: false, tier4DesktopControl: false },
        enabledCapabilities: ['cli:codex'],
        summary: { codingClis: [{ id: 'codex', found: true, hasCredentialFile: true }], localModels: [], desktopCapabilities: [] },
      }),
      { mode: 0o600 },
    );

    const cliCalls: string[][] = [];
    const peer = await startNodeDaemon({
      mode: 'remote-cas',
      dataDir,
      placement: 'desktop',
      env: { HOME: dataDir, PATH: `${binDir}:${process.env.PATH ?? ''}` },
      runtimes: [{ agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
      explicitAgents: true,
      emitLogs: false,
      capabilities: ['cli:codex'],
      remoteTurnRuntimeDrivers: createDefaultRuntimeDriverRegistry(),
      remoteTurnCommandProbe: async (bin, args) => {
        // Only Codex is installed. Discovery must not consume a scripted turn.
        if (!path.basename(bin).toLowerCase().startsWith('codex')) {
          return { exitCode: 127, stdout: '', stderr: 'command not found' };
        }
        if (args[0] === '--version') return { exitCode: 0, stdout: 'codex 0.1.0', stderr: '' };
        if (args[0] === 'login' && args[1] === 'status') {
          return { exitCode: 0, stdout: 'Logged in using ChatGPT', stderr: '' };
        }
        assert.equal(args[0], 'exec');
        cliCalls.push([...args]);
        if (cliCalls.length === 1) {
          return {
            exitCode: 0,
            stdout: [
              JSON.stringify({ type: 'thread.started', thread_id: 'real-codex-e2e-thread-42' }),
              JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Turn 1 default driver ok' } }),
            ].join('\n'),
            stderr: '',
          };
        }
        return {
          exitCode: 0,
          stdout: [
            JSON.stringify({ type: 'thread.started', thread_id: 'real-codex-e2e-thread-42', resumed: true }),
            JSON.stringify({ type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: 'Turn 2 resumed ok' } }),
          ].join('\n'),
          stderr: '',
        };
      },
    });
    const drained = (seq: number) => db.raw.prepare('SELECT drained_at FROM inbox WHERE seq=?').get(seq)?.drained_at;
    try {
      const workspace = path.join(dir, 'ws-default');
      fs.mkdirSync(workspace, { recursive: true });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-default', kind: 'worker', name: 'worker-default', status: 'idle', model: 'codex-cli/gpt-5', workDir: workspace, issueId: 'I4406' },
      });

      const seq1 = (await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-default', senderId: 'root', kind: 'delegate', refId: 'I4406', readUrgency: 'now',
          payload: { goal: 'First turn zero prefilled session', requiredCapabilities: ['cli:codex'] },
        },
      })).inboxSeq;
      await waitForCondition(() => drained(seq1) != null);

      const seq2 = (await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-default', senderId: 'root', kind: 'message', refId: 'I4406', readUrgency: 'now',
          payload: { text: 'Second turn follow up' },
        },
      })).inboxSeq;
      await waitForCondition(() => drained(seq2) != null);

      assert.equal(cliCalls.length, 2);
      assert.equal(cliCalls[0]!.includes('resume'), false, 'Turn 1 must not pass resume');
      assert.ok(cliCalls[0]!.includes('--json'), 'Turn 1 must pass --json');
      const resumeIdx = cliCalls[1]!.indexOf('resume');
      assert.ok(resumeIdx >= 0, `Turn 2 must pass resume flag, got: ${JSON.stringify(cliCalls[1])}`);
      assert.equal(cliCalls[1]![resumeIdx + 1], 'real-codex-e2e-thread-42');
    } finally {
      await peer.stop('test_cleanup').catch(() => {});
      await client.close().catch(() => {});
      await gateway.close().catch(() => {});
      await kernel.close().catch(() => {});
      try { db.close(); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('6. [P1-2] restores remote identity and preferredNodeId before placement across manifest-only turns, local-fs competitors, and gateway restarts', async () => {
    const { selectNodePlacement, resolveActorRoutingPlan } = await import('../../node/src/index.ts');
    const mkNode = (nodeId: string, transportMode: 'local-fs' | 'remote-cas', capabilities: string[]) => ({
      nodeId,
      os: transportMode === 'remote-cas' ? 'darwin' : 'linux',
      arch: transportMode === 'remote-cas' ? 'arm64' : 'x64',
      placement: (transportMode === 'remote-cas' ? 'desktop' : 'server') as 'desktop' | 'server',
      transportMode,
      capabilities,
      runtimes: [{ agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' as const }],
      connected: true,
      sessionId: `sess-${nodeId}`,
      connectedAt: 1,
      lastSeenAt: 1,
    });
    const nodes = [
      mkNode('local-1', 'local-fs', ['git:repos']),
      mkNode('remote-a', 'remote-cas', ['git:repos']),
      mkNode('remote-b', 'remote-cas', ['git:repos']),
    ];
    const remaining = new Map([
      ['local-1\0codex', 4],
      ['remote-a\0codex', 4],
      ['remote-b\0codex', 4],
    ]);
    const routing = resolveActorRoutingPlan({ actorId: 'w-aff', kind: 'worker', model: 'codex-cli/gpt-5' }, { env: {} });

    // (a) Manifest-only Turn 1 had NO requiredCapabilities; Turn 2 restores preferRemoteCas + preferredNodeId='remote-b'
    //     Even with empty stickyNodeByActor (post-restart) and local-1 online, placement MUST stay on remote-b.
    const stayOnRemoteB = selectNodePlacement(
      { actorId: 'w-aff', kind: 'worker', model: 'codex-cli/gpt-5', preferRemoteCas: true, preferredNodeId: 'remote-b' },
      routing,
      nodes,
      remaining,
      new Map(),
      new Map(),
      100,
    );
    assert.equal(stayOnRemoteB?.node.nodeId, 'remote-b');

    // (b) When original remote-b is offline, fallback prefers another remote-cas node (remote-a) over local-1
    const fallbackToRemoteA = selectNodePlacement(
      { actorId: 'w-aff', kind: 'worker', model: 'codex-cli/gpt-5', preferRemoteCas: true, preferredNodeId: 'remote-b' },
      routing,
      [nodes[0]!, nodes[1]!],
      remaining,
      new Map(),
      new Map(),
      100,
    );
    assert.equal(fallbackToRemoteA?.node.nodeId, 'remote-a');

    // (c) End-to-end gateway restart test: Turn 1 on peer-b, restart gateway (empty in-memory sticky),
    //     both peer-a and peer-b online -> Turn 2 stays on peer-b!
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4406-restart-'));
    const dataDirA = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4406-peer-a-'));
    const dataDirB = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4406-peer-b-'));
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
    const kernel = new KernelServer(db, { ...paths, groupCommitMs: 1, walCheckpointIntervalMs: 0, idleSweepIntervalMs: 0, env, authToken: null });
    await kernel.start();
    const client = new BoundaryClient(paths.socketPath, { env, authToken: null });
    await client.connect();
    await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: dir } });
    await client.request({ op: 'issue.create', issue: { id: 'I4406', num: 4406, title: 'Restart Affinity', status: 'doing', assigneeId: 'root' } });

    const hits: Array<{ node: string; resumeSessionId?: string; prompt: string }> = [];
    const mkPeerDriver = (nodeName: string) => new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req: TurnRequest) {
        hits.push({ node: nodeName, resumeSessionId: req.resumeSessionId, prompt: req.prompt });
        yield {
          type: 'completed', runtimeId: 'codex',
          sessionId: req.resumeSessionId ?? `sess-${nodeName}-${hits.length}`,
          text: `ok-${nodeName}-${hits.length}`, latencyMs: 2, timestamp: Date.now(),
        };
      }),
    ]);
    const writeCaps = (d: string) => fs.writeFileSync(
      path.join(d, 'node-capabilities.json'),
      JSON.stringify({
        schemaVersion: 1, updatedAt: Date.now(), manifestRev: 1, maxConcurrency: 4,
        tiers: { tier1Safe: true, tier2LocalCredentials: false, tier3PrimaryBrowser: false, tier4DesktopControl: false },
        enabledCapabilities: ['git:repos'],
        summary: { codingClis: [{ id: 'codex', found: true, hasCredentialFile: true }], localModels: [], desktopCapabilities: [] },
      }),
      { mode: 0o600 },
    );
    writeCaps(dataDirA);
    writeCaps(dataDirB);

    let gateway1: GatewayServer | undefined;
    let gateway2: GatewayServer | undefined;
    let peerA: RunningNodeDaemon | undefined;
    let peerB: RunningNodeDaemon | undefined;
    const drained = (seq: number) => db.raw.prepare('SELECT drained_at FROM inbox WHERE seq=?').get(seq)?.drained_at;
    try {
      gateway1 = new GatewayServer({
        ...paths, stateDbPath: paths.dbPath, host: '127.0.0.1', port: 0,
        buildId: 'i4406-gw1', requireAuth: false, autoDiscoverPlugins: false, env,
        nodeTurnDispatcher: { tickMs: 25, syncPollMs: 20 },
      });
      const addr1 = await gateway1.start();
      const base1 = `http://127.0.0.1:${addr1.port}`;
      const pairNode = async (nodeId: string, d: string, base: string) => {
        let out = '';
        let err = '';
        assert.equal(await runLeafNodeCli(['pair-code', '--label', nodeId, '--url', base, '--json'], { env: { HOME: d }, stdout: (s) => { out += s; }, stderr: (s) => { err += s; } }), 0, err);
        const code = JSON.parse(out).code;
        out = ''; err = '';
        assert.equal(await runLeafNodeCli(['pair', '--code', code, '--node-id', nodeId, '--data-dir', d, '--url', base, '--json'], { env: { HOME: d }, stdout: (s) => { out += s; }, stderr: (s) => { err += s; } }), 0, err);
      };
      await pairNode('peer-b', dataDirB, base1);
      peerB = await startNodeDaemon({
        mode: 'remote-cas', dataDir: dataDirB, placement: 'desktop', env: { HOME: dataDirB },
        runtimes: [{ agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
        explicitAgents: true, emitLogs: false, capabilities: ['git:repos'],
        remoteTurnRuntimeDrivers: mkPeerDriver('peer-b'),
      });

      const ws = path.join(dir, 'ws-restart');
      fs.mkdirSync(ws, { recursive: true });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-restart', kind: 'worker', name: 'worker-restart', status: 'idle', model: 'codex-cli/gpt-5', workDir: ws, issueId: 'I4406' },
      });

      const seq1 = (await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-restart', senderId: 'root', kind: 'delegate', refId: 'I4406', readUrgency: 'now',
          payload: { goal: 'Turn 1 on peer-b', requiredCapabilities: ['git:repos'] },
        },
      })).inboxSeq;
      await waitForCondition(() => drained(seq1) != null);
      assert.equal(hits.length, 1);
      assert.equal(hits[0]!.node, 'peer-b');

      // Stop peer-b and gateway1, start fresh gateway2 (empty in-memory sticky map) with BOTH peer-a and peer-b!
      await peerB.stop('restart');
      peerB = undefined;
      await gateway1.close();
      gateway1 = undefined;

      gateway2 = new GatewayServer({
        ...paths, stateDbPath: paths.dbPath, host: '127.0.0.1', port: addr1.port,
        buildId: 'i4406-gw2', requireAuth: false, autoDiscoverPlugins: false, env,
        nodeTurnDispatcher: { tickMs: 25, syncPollMs: 20 },
      });
      const addr2 = await gateway2.start();
      const base2 = `http://127.0.0.1:${addr2.port}`;
      await pairNode('peer-a', dataDirA, base2);

      peerA = await startNodeDaemon({
        mode: 'remote-cas', dataDir: dataDirA, placement: 'desktop', env: { HOME: dataDirA },
        runtimes: [{ agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
        explicitAgents: true, emitLogs: false, capabilities: ['git:repos'],
        remoteTurnRuntimeDrivers: mkPeerDriver('peer-a'),
      });
      peerB = await startNodeDaemon({
        mode: 'remote-cas', dataDir: dataDirB, placement: 'desktop', env: { HOME: dataDirB },
        runtimes: [{ agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
        explicitAgents: true, emitLogs: false, capabilities: ['git:repos'],
        remoteTurnRuntimeDrivers: mkPeerDriver('peer-b'),
      });
      await waitForCondition(() => gateway2!.nodeBridge.connectedNodeIds().length === 2, 3_000, 20);

      // Turn 2 after restart: peer-a sorts alphabetically before peer-b, but persisted preferredNodeId MUST keep it on peer-b!
      const seq2 = (await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-restart', senderId: 'root', kind: 'message', refId: 'I4406', readUrgency: 'now',
          payload: { text: 'Turn 2 after gateway restart' },
        },
      })).inboxSeq;
      await waitForCondition(() => drained(seq2) != null);
      assert.equal(hits.length, 2);
      assert.equal(hits[1]!.node, 'peer-b', 'Post-restart Turn 2 must stay on persisted peer-b rather than jumping to peer-a');
      assert.equal(hits[1]!.resumeSessionId, 'sess-peer-b-1');
    } finally {
      await peerA?.stop('test_cleanup').catch(() => {});
      await peerB?.stop('test_cleanup').catch(() => {});
      await client.close().catch(() => {});
      await gateway1?.close().catch(() => {});
      await gateway2?.close().catch(() => {});
      await kernel.close().catch(() => {});
      try { db.close(); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(dataDirA, { recursive: true, force: true });
      fs.rmSync(dataDirB, { recursive: true, force: true });
    }
  });

  it('7. [P1-3] prevents A->B->A stale session resurrection, guards runtime switch, and clears dead sessionId caches on invalid-session errors', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4406-p1-3-'));
    const dataDirA = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4406-p1-3-a-'));
    const dataDirB = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4406-p1-3-b-'));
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
    const kernel = new KernelServer(db, { ...paths, groupCommitMs: 1, walCheckpointIntervalMs: 0, idleSweepIntervalMs: 0, env, authToken: null });
    await kernel.start();
    const gateway = new GatewayServer({
      ...paths, stateDbPath: paths.dbPath, host: '127.0.0.1', port: 0,
      buildId: 'i4406-p1-3', requireAuth: false, autoDiscoverPlugins: false, env,
      nodeTurnDispatcher: { tickMs: 25, syncPollMs: 20 },
    });
    const addr = await gateway.start();
    const base = `http://127.0.0.1:${addr.port}`;
    const client = new BoundaryClient(paths.socketPath, { env, authToken: null });
    await client.connect();
    await client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: dir } });
    await client.request({ op: 'issue.create', issue: { id: 'I4406', num: 4406, title: 'P1-3 Hop & Invalidation', status: 'doing', assigneeId: 'root' } });

    const writeCaps = (d: string) => fs.writeFileSync(
      path.join(d, 'node-capabilities.json'),
      JSON.stringify({
        schemaVersion: 1, updatedAt: Date.now(), manifestRev: 1, maxConcurrency: 4,
        tiers: { tier1Safe: true, tier2LocalCredentials: false, tier3PrimaryBrowser: false, tier4DesktopControl: false },
        enabledCapabilities: ['git:repos'],
        summary: { codingClis: [{ id: 'codex', found: true, hasCredentialFile: true }], localModels: [], desktopCapabilities: [] },
      }),
      { mode: 0o600 },
    );
    writeCaps(dataDirA);
    writeCaps(dataDirB);
    const pairNode = async (nodeId: string, d: string) => {
      let out = ''; let err = '';
      assert.equal(await runLeafNodeCli(['pair-code', '--label', nodeId, '--url', base, '--json'], { env: { HOME: d }, stdout: (s) => { out += s; }, stderr: (s) => { err += s; } }), 0, err);
      const code = JSON.parse(out).code;
      out = ''; err = '';
      assert.equal(await runLeafNodeCli(['pair', '--code', code, '--node-id', nodeId, '--data-dir', d, '--url', base, '--json'], { env: { HOME: d }, stdout: (s) => { out += s; }, stderr: (s) => { err += s; } }), 0, err);
    };
    await pairNode('hop-a', dataDirA);
    await pairNode('hop-b', dataDirB);

    const events: Array<{ node: string; runtime: string; resumeSessionId?: string; prompt: string }> = [];
    let expireNextResume = false;
    const mkDrivers = (nodeName: string) => new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req: TurnRequest) {
        events.push({ node: nodeName, runtime: 'codex', resumeSessionId: req.resumeSessionId, prompt: req.prompt });
        if (expireNextResume && req.resumeSessionId) {
          expireNextResume = false;
          yield { type: 'error', code: 'INFERENCE_FAILED', message: `No conversation found with session ID: ${req.resumeSessionId}`, timestamp: Date.now() };
          return;
        }
        assert.ok(req.deliverablesDir);
        fs.appendFileSync(path.join(req.deliverablesDir, 'audit.md'), nodeName + '\n');
        yield {
          type: 'completed', runtimeId: 'codex',
          sessionId: req.resumeSessionId ?? `sess-${nodeName}-codex-${events.length}`,
          text: `reply-${nodeName}-codex-${events.length}`, latencyMs: 2, timestamp: Date.now(),
        };
      }),
      makeFakeDriver('claude', async function* (req: TurnRequest) {
        events.push({ node: nodeName, runtime: 'claude', resumeSessionId: req.resumeSessionId, prompt: req.prompt });
        yield {
          type: 'completed', runtimeId: 'claude',
          sessionId: req.resumeSessionId ?? `sess-${nodeName}-claude-${events.length}`,
          text: `reply-${nodeName}-claude-${events.length}`, latencyMs: 2, timestamp: Date.now(),
        };
      }),
    ]);

    const startPeer = (d: string, nodeName: string) => startNodeDaemon({
      mode: 'remote-cas', dataDir: d, placement: 'desktop', env: { HOME: d },
      runtimes: [
        { agentType: 'codex', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' },
        { agentType: 'claude', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' },
      ],
      explicitAgents: true, emitLogs: false, capabilities: ['git:repos'],
      remoteTurnRuntimeDrivers: mkDrivers(nodeName),
    });

    let peerA: RunningNodeDaemon | undefined;
    let peerB: RunningNodeDaemon | undefined;
    const drained = (seq: number) => db.raw.prepare('SELECT drained_at FROM inbox WHERE seq=?').get(seq)?.drained_at;
    try {
      const ws = path.join(dir, 'ws-hop');
      fs.mkdirSync(ws, { recursive: true });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-hop', kind: 'worker', name: 'worker-hop', status: 'idle', model: 'codex-cli/gpt-5', workDir: ws, issueId: 'I4406' },
      });

      // Turn 1 on Node A
      peerA = await startPeer(dataDirA, 'hop-a');
      await waitForCondition(() => gateway.nodeBridge.connectedNodeIds().includes('hop-a'));
      const s1 = (await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'worker-hop', senderId: 'root', kind: 'delegate', refId: 'I4406', readUrgency: 'now', payload: { goal: 'TURN1-RULE-ALPHA', requiredCapabilities: ['git:repos'] } },
      })).inboxSeq;
      await waitForCondition(() => drained(s1) != null);
      assert.equal(events.length, 1);
      assert.equal(events[0]!.node, 'hop-a');

      // Node A goes offline, Node B comes online -> Turn 2 on Node B
      await peerA.stop('offline');
      peerA = undefined;
      await waitForCondition(() => !gateway.nodeBridge.connectedNodeIds().includes('hop-a'));
      peerB = await startPeer(dataDirB, 'hop-b');
      await waitForCondition(() => gateway.nodeBridge.connectedNodeIds().includes('hop-b'));
      const s2 = (await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'worker-hop', senderId: 'root', kind: 'message', refId: 'I4406', readUrgency: 'now', payload: { text: 'TURN2-RULE-BETA' } },
      })).inboxSeq;
      await waitForCondition(() => drained(s2) != null);
      assert.equal(events.length, 2);
      assert.equal(events[1]!.node, 'hop-b');
      assert.equal(events[1]!.resumeSessionId, undefined);
      assert.ok(events[1]!.prompt.includes('TURN1-RULE-ALPHA'));

      // Node B goes offline, Node A comes back -> Turn 3 back on Node A (A->B->A)
      await peerB.stop('offline');
      peerB = undefined;
      await waitForCondition(() => !gateway.nodeBridge.connectedNodeIds().includes('hop-b'));
      peerA = await startPeer(dataDirA, 'hop-a');
      await waitForCondition(() => gateway.nodeBridge.connectedNodeIds().includes('hop-a'));
      const s3 = (await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'worker-hop', senderId: 'root', kind: 'message', refId: 'I4406', readUrgency: 'now', payload: { text: 'TURN3-BACK-ON-A' } },
      })).inboxSeq;
      await waitForCondition(() => drained(s3) != null);
      assert.equal(events.length, 3);
      assert.equal(events[2]!.node, 'hop-a');
      assert.equal(events[2]!.resumeSessionId, undefined, 'A->B->A MUST NOT resurrect Turn 1 stale sessionId from Node A meta.json');
      assert.ok(events[2]!.prompt.includes('TURN1-RULE-ALPHA'), 'A->B->A must inject Turn 1 history');
      assert.ok(events[2]!.prompt.includes('TURN2-RULE-BETA'), 'A->B->A must inject Turn 2 history from Node B');

      // Stale sessionId error on Turn 4: driver rejects expired sessionId with zero side effects -> executor clears cache & retries with priorTurns!
      expireNextResume = true;
      const s4 = (await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'worker-hop', senderId: 'root', kind: 'message', refId: 'I4406', readUrgency: 'now', payload: { text: 'TURN4-STALE-RECOVERY' } },
      })).inboxSeq;
      await waitForCondition(() => drained(s4) != null);
      assert.equal(events.length, 5, 'Turn 4 should fail once on expired sessionId then immediately retry without resumeSessionId');
      assert.equal(events[3]!.resumeSessionId, 'sess-hop-a-codex-3');
      assert.equal(events[4]!.resumeSessionId, undefined, 'Retry after stale sessionId must not pass expired sessionId');
      assert.ok(events[4]!.prompt.includes('TURN3-BACK-ON-A'), 'Retry after stale sessionId must inject prior-turn context');

      // a different node and a stale-session retry must both start from the host report.
      assert.equal(fs.readFileSync(path.join(dir, 'deliverables/I4406/audit.md'), 'utf8'), 'hop-a\nhop-b\nhop-a\nhop-a\n');

      // Same-node runtime/driver switch: switch actor from codex to claude -> MUST NOT pass codex sessionId to claude!
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-hop', kind: 'worker', name: 'worker-hop', status: 'idle', model: 'claude-cli/sonnet', workDir: ws, issueId: 'I4406' },
      });
      const s5 = (await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'worker-hop', senderId: 'root', kind: 'message', refId: 'I4406', readUrgency: 'now', payload: { text: 'TURN5-SWITCH-CLAUDE' } },
      })).inboxSeq;
      await waitForCondition(() => drained(s5) != null);
      assert.equal(events.length, 6);
      assert.equal(events[5]!.runtime, 'claude');
      assert.equal(events[5]!.resumeSessionId, undefined, 'Switching runtime on same node must not pass prior runtime sessionId');
      assert.ok(events[5]!.prompt.includes('TURN4-STALE-RECOVERY'), 'Runtime switch must fall back to priorTurns context');
    } finally {
      await peerA?.stop('test_cleanup').catch(() => {});
      await peerB?.stop('test_cleanup').catch(() => {});
      await client.close().catch(() => {});
      await gateway.close().catch(() => {});
      await kernel.close().catch(() => {});
      try { db.close(); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(dataDirA, { recursive: true, force: true });
      fs.rmSync(dataDirB, { recursive: true, force: true });
    }
  });

  it('8. [P1-4] deletes the last host-synced file on remote when host workspace becomes empty while preserving non-synced remote files', async () => {
    const observed: Array<{ cwd: string; hasOnlyFile: boolean; hasRemoteOnly: boolean }> = [];
    const drivers = new RuntimeDriverRegistry([
      makeFakeDriver('codex', async function* (req: TurnRequest) {
        const cwd = req.cwd!;
        // Create a remote-only file inside .git (ignored by host sync) on Turn 1
        const gitDir = path.join(cwd, '.git');
        fs.mkdirSync(gitDir, { recursive: true });
        const remoteOnlyPath = path.join(gitDir, 'remote-local.marker');
        if (observed.length === 0) {
          fs.writeFileSync(remoteOnlyPath, 'keep-me');
        }
        observed.push({
          cwd,
          hasOnlyFile: fs.existsSync(path.join(cwd, 'ONLY_FILE.txt')),
          hasRemoteOnly: fs.existsSync(remoteOnlyPath),
        });
        yield {
          type: 'completed', runtimeId: 'codex',
          sessionId: req.resumeSessionId ?? 'sess-empty-sync-1',
          text: `turn-${observed.length}-ok`, latencyMs: 2, timestamp: Date.now(),
        };
      }),
    ]);

    const ctx = await setupControlPlaneAndPeer({ drivers });
    try {
      const workspace = path.join(ctx.dir, 'ws-empty-sync');
      fs.mkdirSync(workspace, { recursive: true });
      fs.writeFileSync(path.join(workspace, 'ONLY_FILE.txt'), 'will-be-deleted');

      await ctx.client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-empty-sync', kind: 'worker', name: 'worker-empty-sync', status: 'idle', model: 'codex-cli/gpt-5', workDir: workspace, issueId: 'I4406' },
      });

      const s1 = (await ctx.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-empty-sync', senderId: 'root', kind: 'delegate', refId: 'I4406', readUrgency: 'now',
          payload: { goal: 'Inspect ONLY_FILE.txt', requiredCapabilities: ['git:repos'] },
        },
      })).inboxSeq;
      await waitForCondition(() => ctx.drained(s1) != null);
      assert.equal(observed[0]!.hasOnlyFile, true);
      assert.equal(observed[0]!.hasRemoteOnly, true);

      // Delete the LAST synced file on host so host workspace snapshot is explicitly empty []
      fs.unlinkSync(path.join(workspace, 'ONLY_FILE.txt'));

      const s2 = (await ctx.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-empty-sync', senderId: 'root', kind: 'message', refId: 'I4406', readUrgency: 'now',
          payload: { text: 'Verify ONLY_FILE.txt was removed' },
        },
      })).inboxSeq;
      await waitForCondition(() => ctx.drained(s2) != null);
      assert.equal(observed[1]!.hasOnlyFile, false, 'Deleting the last host-synced file must remove it from remote workspace');
      assert.equal(observed[1]!.hasRemoteOnly, true, 'Remote-only non-synced files must remain intact');
    } finally {
      await ctx.cleanup();
    }
  });

  it('9. [P2-5] periodic remote workspace TTL GC sweeps expired idle workspaces while daemon is running and clears interval on stop', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4406-gc-ctrl-'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4406-gc-peer-'));
    const paths = {
      dbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'k.sock'),
      policyFilePath: path.join(dir, 'policy.json'),
    };
    fs.mkdirSync(paths.tracesDir);
    const env = { HOME: dir, LEAF_MODE: 'local', LEAF_MODEL_PROVIDER: 'mock' };
    const db = openKernelDb(paths.dbPath);
    const kernel = new KernelServer(db, { ...paths, groupCommitMs: 1, walCheckpointIntervalMs: 0, idleSweepIntervalMs: 0, env, authToken: null });
    await kernel.start();
    const gateway = new GatewayServer({
      ...paths, stateDbPath: paths.dbPath, host: '127.0.0.1', port: 0,
      buildId: 'i4406-gc', requireAuth: false, autoDiscoverPlugins: false, env,
    });
    const addr = await gateway.start();
    const base = `http://127.0.0.1:${addr.port}`;
    let out = ''; let err = '';
    assert.equal(await runLeafNodeCli(['pair-code', '--label', 'peer-gc', '--url', base, '--json'], { env: { HOME: dataDir }, stdout: (s) => { out += s; }, stderr: (s) => { err += s; } }), 0, err);
    const code = JSON.parse(out).code;
    out = ''; err = '';
    assert.equal(await runLeafNodeCli(['pair', '--code', code, '--node-id', 'peer-gc', '--data-dir', dataDir, '--url', base, '--json'], { env: { HOME: dataDir }, stdout: (s) => { out += s; }, stderr: (s) => { err += s; } }), 0, err);

    const peer = await startNodeDaemon({
      mode: 'remote-cas',
      dataDir,
      placement: 'desktop',
      env: { HOME: dataDir },
      runtimes: [{ agentType: 'codex', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
      explicitAgents: true,
      emitLogs: false,
      remoteWorkspaceGcIntervalMs: 40,
      remoteWorkspaceTtlMs: 80,
      remoteTurnRuntimeDrivers: new RuntimeDriverRegistry([
        makeFakeDriver('codex', async function* () {
          yield { type: 'completed', runtimeId: 'codex', text: 'ok', latencyMs: 1, timestamp: Date.now() };
        }),
      ]),
    });
    try {
      // Create an already-expired idle workspace AFTER daemon startup (proving periodic GC, not startup GC)
      const mgr = new RemoteCasWorkspaceManager(dataDir, { ttlMs: 60_000 });
      const leaked = mgr.acquireWorkspace('leaked-worker', 'I4406', Date.now() - 120_000);
      leaked.release();
      assert.equal(fs.existsSync(leaked.workspaceDir), true);

      await waitForCondition(() => !fs.existsSync(leaked.workspaceDir), 2_000, 20);
      assert.equal(fs.existsSync(leaked.workspaceDir), false, 'Periodic GC timer must sweep expired workspace after startup');

      // Stop daemon -> periodic timer must be cleared and no longer sweep newly expired workspaces
      await peer.stop('test_done');
      const postStop = mgr.acquireWorkspace('post-stop-worker', 'I4406', Date.now() - 120_000);
      postStop.release();
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(fs.existsSync(postStop.workspaceDir), true, 'Stopped daemon must have cleared periodic GC interval');
    } finally {
      await peer.stop('test_cleanup').catch(() => {});
      await gateway.close().catch(() => {});
      await kernel.close().catch(() => {});
      try { db.close(); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout.trim();
}

const initGitRepo = (repoDir: string) =>
  initTempGitRepo(repoDir, { files: { 'README.md': '# test repo\n' }, commitMessage: 'init' });

const makeFastMockProvider = (tag: string) => makeMockProvider(tag, 'ok');

describe('#4A + #4B E2E: worktree_leases production chain & node-daemon GC lifecycle', { concurrency: 4 }, () => {
  it('1. #4A E2E: active lease + heartbeat renewal + cleanup lease lookup + conflict blocking + disconnect waiting_node -> reconcile_node -> release + plain turns untouched', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i3519-4a-e2e-'));
    const repoDir = path.join(tmp, 'repo');
    const wtBaseDir = path.join(tmp, 'xwt', 'leaf-vnext');
    const plainDir = path.join(tmp, 'plain-work');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    const policyFilePath = path.join(tmp, 'policy.json');
    await fsp.mkdir(tracesDir, { recursive: true });
    await fsp.mkdir(wtBaseDir, { recursive: true });
    await fsp.mkdir(plainDir, { recursive: true });
    await initGitRepo(repoDir);

    const driver = createWorktreeDriver('git', wtBaseDir);
    const wtHandle = await driver.create({
      sourceDir: repoDir,
      id: 'worker-wt-a',
      branch: 'leaf/worker-wt-a',
    });

    const nodeSecret = 'tok-4a-e2e-lease';
    const policyStore = new PolicyStore({ policyFilePath, env: {} });
    policyStore.update(
      { runtimePolicy: { nodeDispatch: { mode: 'active', fallbackDelayMs: 5_000, canaryActorKinds: ['worker'] } } },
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
      casGcIntervalMs: 0,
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
      buildId: 'test-4a-e2e',
      requireAuth: false,
      autoDiscoverPlugins: false,
      ssePollMs: 50,
      sseHeartbeatMs: 5_000,
      nodeTokens: { 'node-4a-1': nodeSecret },
      nodeTurnDispatcher: {
        tickMs: 50,
        syncPollMs: 25,
        worktreeLeaseTtlMs: 3_000,
        worktreeLeaseHeartbeatMs: 120,
      },
      env: {},
    });
    const addr = await gateway.start();
    const proxy = await createTcpProxy(addr.port);
    const adminClient = new BoundaryClient(socketPath, { env: {}, authToken: null });
    await adminClient.connect();

    const wtAStarted = createDeferred<void>();
    const wtARelease = createDeferred<void>();
    const wtBStarted = createDeferred<void>();
    const wtBCompleted = createDeferred<void>();
    const plainCompleted = createDeferred<void>();
    let wtARuns = 0;
    let disconnectedCount = 0;
    let connectedCount = 0;

    let nodeDaemon: Awaited<ReturnType<typeof startNodeDaemon>> | null = null;
    try {
      await adminClient.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: plainDir },
      });
      await adminClient.request({
        op: 'actor.upsert',
        actor: { id: 'worker-plain', kind: 'worker', name: 'Plain Worker', status: 'idle', workDir: plainDir },
      });
      await adminClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-wt-a',
          kind: 'worker',
          name: 'WT Worker A',
          status: 'idle',
          workDir: wtHandle.worktreeDir,
          workspace: {
            kind: 'worktree',
            id: 'worker-wt-a',
            root: wtHandle.worktreeDir,
            repo: repoDir,
            branch: 'leaf/worker-wt-a',
            writeScope: ['.'],
          },
        },
      });
      await adminClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-wt-b',
          kind: 'worker',
          name: 'WT Worker B (conflict)',
          status: 'idle',
          workDir: wtHandle.worktreeDir,
          workspace: {
            kind: 'dir',
            root: wtHandle.worktreeDir,
          },
        },
      });

      nodeDaemon = await startNodeDaemon({
        nodeId: 'node-4a-1',
        url: proxy.url,
        token: nodeSecret,
        mode: 'local',
        placement: 'server',
        dbPath,
        tracesDir,
        socketPath,
        policyFilePath,
        worktreeGcIntervalMs: 0,
        agyHomesGcIntervalMs: 0,
        reconnectBaseMs: 25,
        reconnectMaxMs: 60,
        runtimes: [{ agentType: 'default', maxConcurrency: 4, availableConcurrency: 4, health: 'healthy' }],
        explicitAgents: true,
        provider: makeFastMockProvider('4a'),
        onConnected: () => {
          connectedCount += 1;
        },
        onDisconnected: () => {
          disconnectedCount += 1;
        },
        runTurn: async (cfg) => {
          if (cfg.actorId === 'worker-wt-a') {
            wtARuns += 1;
            const summary = await runFixtureTurn({
              ...cfg,
              provider: {
                kind: 'mock',
                async generate(req) {
                  wtAStarted.resolve();
                  await wtARelease.promise;
                  req.onEvent?.({ type: 'text_delta', text: 'wt-a-done' });
                  req.onEvent?.({ type: 'done', stopReason: 'stop' });
                  return {
                    text: 'wt-a-done',
                    toolCalls: [],
                    usage: { inputTokens: 4, outputTokens: 2, costCents: 0 },
                    stopReason: 'stop',
                  };
                },
              },
            });
            return summary;
          }
          if (cfg.actorId === 'worker-wt-b') {
            wtBStarted.resolve();
            const summary = await runFixtureTurn(cfg);
            if (summary.status === 'completed') wtBCompleted.resolve();
            return summary;
          }
          const summary = await runFixtureTurn(cfg);
          if (cfg.actorId === 'worker-plain' && summary.status === 'completed') {
            plainCompleted.resolve();
          }
          return summary;
        },
        emitLogs: false,
        env: { ...cleanCtxTestEnv(), LEAF_MODE: 'local', LEAF_MODEL_PROVIDER: 'mock' },
      });

      const listLeases = async () =>
        (await adminClient.request<{ leases: WorktreeLeaseRecord[] }>({ op: 'worktree_lease.list' })).leases;

      // 1) Plain non-worktree turn executes with ZERO worktree_leases rows created
      await adminClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'worker-plain', senderId: 'user', kind: 'user_msg', readUrgency: 'now', payload: { text: 'plain' } },
      });
      await plainCompleted.promise;
      assert.equal((await listLeases()).length, 0, 'Plain non-worktree turn must not create worktree_leases rows');

      // 2) Managed worktree turn acquires active lease and heartbeats it periodically
      await adminClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'worker-wt-a', senderId: 'user', kind: 'user_msg', readUrgency: 'now', payload: { text: 'wt-a' } },
      });
      await wtAStarted.promise;

      const activeLeases = await listLeases();
      assert.equal(activeLeases.length, 1);
      const leaseA = activeLeases[0]!;
      assert.equal(leaseA.status, 'active');
      assert.equal(leaseA.nodeId, 'node-4a-1');
      assert.equal(leaseA.actorId, 'worker-wt-a');
      assert.equal(leaseA.branch, 'leaf/worker-wt-a');
      assert.ok(leaseA.turnId && leaseA.turnId.startsWith('gw-turn-'));
      assert.equal(leaseA.worktreePath, fs.realpathSync(wtHandle.worktreeDir));

      const initialHeartbeatAt = leaseA.heartbeatAt;
      const initialExpiresAt = leaseA.expiresAt;
      await waitForCondition(async () => {
        const cur = (await listLeases()).find((l) => l.leaseId === leaseA.leaseId);
        return Boolean(cur && cur.heartbeatAt > initialHeartbeatAt && cur.expiresAt > initialExpiresAt);
      }, 2_000, 30);

      const ctxEnv: CtxEnv = {
        actorId: 'root',
        stateDbPath: dbPath,
        tracesDir,
        socketPath,
        cwd: repoDir,
        rawEnv: {},
      };
      const wtMeta = {
        actorId: 'worker-wt-a',
        worktreeId: 'worker-wt-a',
        branch: 'leaf/worker-wt-a',
        worktreePath: wtHandle.worktreeDir,
        baseRepo: repoDir,
        writeScope: ['.'],
      };

      assert.deepEqual((await listActorWorktreeLeases(wtMeta.actorId, wtMeta, ctxEnv)).map(l => l.leaseId), [leaseA.leaseId]);

      // 4) Conflicting actor targeting the same worktree MUST be blocked (worktree_locked) while worker-wt-a holds lease
      let wtBStartedEarly = false;
      void wtBStarted.promise.then(() => {
        wtBStartedEarly = true;
      });
      await adminClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'worker-wt-b', senderId: 'user', kind: 'user_msg', readUrgency: 'now', payload: { text: 'wt-b-conflict' } },
      });
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(wtBStartedEarly, false, 'Conflicting worker-wt-b MUST NOT run while worker-wt-a holds the worktree lease');

      // 5) Real TCP disconnect -> worktree_leases transitions to waiting_node (and stays waiting_node across heartbeat ticks!)
      const prevDisc = disconnectedCount;
      const prevConn = connectedCount;
      proxy.setAllowed(false);
      proxy.dropAll();
      await waitForCondition(() => disconnectedCount > prevDisc, 3_000, 15);
      await waitForCondition(async () => {
        const cur = (await listLeases()).find((l) => l.leaseId === leaseA.leaseId);
        return cur?.status === 'waiting_node';
      }, 3_000, 20);
      await new Promise((r) => setTimeout(r, 260));
      const stillWaiting = (await listLeases()).find((l) => l.leaseId === leaseA.leaseId);
      assert.equal(stillWaiting?.status, 'waiting_node', 'Lease must remain waiting_node while disconnected');

      // 6) Reconnect -> reconcile_node restores lease to active without duplicating execution
      proxy.setAllowed(true);
      await waitForCondition(() => connectedCount > prevConn, 3_000, 15);
      await waitForCondition(async () => {
        const cur = (await listLeases()).find((l) => l.leaseId === leaseA.leaseId);
        return cur?.status === 'active';
      }, 3_000, 20);
      assert.equal(wtARuns, 1, 'Turn must not re-run on reconnect');

      // 7) Finish worker-wt-a -> leaseA released -> worker-wt-b automatically unblocks, acquires epoch 2, completes, and releases!
      wtARelease.resolve();
      await waitForCondition(async () => {
        const cur = (await listLeases()).find((l) => l.leaseId === leaseA.leaseId);
        return cur?.status === 'released' && cur.releasedAt !== null;
      }, 4_000, 20);

      await wtBCompleted.promise;
      await waitForCondition(async () => {
        const leases = await listLeases();
        return leases.length >= 2 && leases.every((l) => l.status === 'released');
      }, 4_000, 20);

      const finalLeases = await listLeases();
      const leaseB = finalLeases.find((l) => l.actorId === 'worker-wt-b');
      assert.ok(leaseB, 'worker-wt-b must have acquired and released its own worktree lease');
      assert.equal(leaseB.status, 'released');
      assert.ok(leaseB.leaseEpoch > leaseA.leaseEpoch, 'Second lease on same worktree must have higher monotonic lease_epoch');

      assert.deepEqual(await listActorWorktreeLeases(wtMeta.actorId, wtMeta, ctxEnv), []);
    } finally {
      wtARelease.resolve();
      if (nodeDaemon) await nodeDaemon.stop('test_done');
      await adminClient.close().catch(() => {});
      await proxy.close();
      await gateway.close();
      await kernel.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('2. #4A E2E: LocalFsTurnTransportAdapter fallback acquires, heartbeats, and releases leases on direct dispatchTurn (normal + error paths)', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i3519-4a-fallback-'));
    const wtDir = path.join(tmp, 'xwt', 'leaf-vnext', 'direct-wt');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    const policyFilePath = path.join(tmp, 'policy.json');
    await fsp.mkdir(tracesDir, { recursive: true });
    await fsp.mkdir(wtDir, { recursive: true });

    const nodeSecret = 'tok-4a-fallback';
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      policyFilePath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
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
      buildId: 'test-4a-fallback',
      requireAuth: false,
      autoDiscoverPlugins: false,
      ssePollMs: 50,
      sseHeartbeatMs: 5_000,
      nodeTokens: { 'node-fallback': nodeSecret },
      env: {},
    });
    const addr = await gateway.start();
    const adminClient = new BoundaryClient(socketPath, { env: {}, authToken: null });
    await adminClient.connect();

    const turnStarted = createDeferred<void>();
    const turnRelease = createDeferred<void>();
    let shouldThrow = false;
    let nodeDaemon: Awaited<ReturnType<typeof startNodeDaemon>> | null = null;

    try {
      await adminClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-direct',
          kind: 'worker',
          name: 'Direct Worker',
          status: 'idle',
          workDir: wtDir,
        },
      });

      nodeDaemon = await startNodeDaemon({
        nodeId: 'node-fallback',
        url: `ws://127.0.0.1:${addr.port}/ws/node`,
        token: nodeSecret,
        mode: 'local',
        dbPath,
        tracesDir,
        socketPath,
        policyFilePath,
        worktreeGcIntervalMs: 0,
        agyHomesGcIntervalMs: 0,
        worktreeLeaseTtlMs: 2_000,
        worktreeLeaseHeartbeatMs: 90,
        runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        explicitAgents: true,
        runTurn: async (cfg) => {
          if (shouldThrow) throw new Error('simulated_turn_crash');
          turnStarted.resolve();
          await turnRelease.promise;
          return {
            status: 'completed',
            actorId: cfg.actorId,
            sessionId: cfg.sessionId,
            turnId: cfg.turnId ?? 't-direct',
            stepsCompleted: 1,
            drainedInboxSeqs: [],
            readTraceBodies: {},
            sealedCalls: 0,
            finalReplyText: 'direct-ok',
            storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 },
            ipcSent: {},
            committedSeq: 1,
          };
        },
        emitLogs: false,
        env: { ...cleanCtxTestEnv(), LEAF_MODE: 'local', LEAF_MODEL_PROVIDER: 'mock' },
      });

      const listLeases = async () =>
        (await adminClient.request<{ leases: WorktreeLeaseRecord[] }>({ op: 'worktree_lease.list' })).leases;

      // Direct dispatch WITHOUT worktreeLeaseId -> LocalFsTurnTransportAdapter acquires + heartbeats + releases!
      const d1 = gateway.nodeBridge.dispatchTurn('node-fallback', {
        turnId: 'direct-turn-1',
        agentType: 'default',
        actorId: 'worker-direct',
        worktreePath: wtDir,
        actionScope: 'actor_turn: kind=worker actor=worker-direct',
      });
      assert.equal(d1.ok, true);
      await turnStarted.promise;

      const leases1 = await listLeases();
      assert.equal(leases1.length, 1);
      const l1 = leases1[0]!;
      assert.equal(l1.status, 'active');
      assert.equal(l1.turnId, 'direct-turn-1');

      await waitForCondition(async () => {
        const cur = (await listLeases()).find((l) => l.leaseId === l1.leaseId);
        return Boolean(cur && cur.heartbeatAt > l1.heartbeatAt);
      }, 2_000, 25);

      turnRelease.resolve();
      await waitForCondition(async () => {
        const cur = (await listLeases()).find((l) => l.leaseId === l1.leaseId);
        return cur?.status === 'released' && gateway.nodeBridge.getTurnLease('direct-turn-1')?.state === 'completed';
      }, 3_000, 20);

      // Error path: runTurn throws -> fallback lease MUST still be released!
      shouldThrow = true;
      const d2 = gateway.nodeBridge.dispatchTurn('node-fallback', {
        turnId: 'direct-turn-2',
        agentType: 'default',
        actorId: 'worker-direct',
        worktreePath: wtDir,
        actionScope: 'actor_turn: kind=worker actor=worker-direct',
      });
      assert.equal(d2.ok, true);
      await waitForCondition(
        () => {
          const state = gateway.nodeBridge.getTurnLease('direct-turn-2')?.state;
          return state === 'completed' || state === 'cancelled';
        },
        3_000,
        20,
      );
      await waitForCondition(async () => {
        const all = await listLeases();
        const l2 = all.find((l) => l.turnId === 'direct-turn-2');
        return l2?.status === 'released';
      }, 3_000, 20);
    } finally {
      turnRelease.resolve();
      if (nodeDaemon) await nodeDaemon.stop('test_done');
      await adminClient.close().catch(() => {});
      await gateway.close();
      await kernel.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('3. #4B E2E: Stage 4 (zero leaf-runner) — node-daemon mounts WorktreeGcCoordinator & AgyHomesGcCoordinator, cleans orphan worktree + agy-homes + ephemeral oneshot home, and shuts down cleanly', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i3519-4b-node-gc-'));
    const repoDir = path.join(tmp, 'repo');
    const wtBaseDir = path.join(tmp, 'xwt', 'leaf-vnext');
    const homesDir = path.join(tmp, 'agy-homes');
    const ephemeralRoot = path.join(tmp, 'ephemeral-homes');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const kernelSock = path.join(tmp, 'kernel.sock');
    const execdSock = path.join(tmp, 'execd.sock');
    const policyFilePath = path.join(tmp, 'policy.json');
    const execdToken = 'tok-4b-execd';
    const nodeSecret = 'tok-4b-node';
    const remoteSecret = 'tok-4b-remote';

    await fsp.mkdir(tracesDir, { recursive: true });
    await fsp.mkdir(wtBaseDir, { recursive: true });
    await fsp.mkdir(homesDir, { recursive: true });
    await fsp.mkdir(ephemeralRoot, { recursive: true });
    await initGitRepo(repoDir);

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: kernelSock,
      tracesDir,
      policyFilePath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
      env: {},
      authToken: null,
    });
    const execd = createExecdDaemon({
      socketPath: execdSock,
      authToken: execdToken,
      sandboxMode: 'local',
      worktreeGc: {
        baseDir: wtBaseDir,
        kernelSockPath: path.join(tmp, 'unreachable-kernel.sock'),
        gracePeriodMs: 60_000,
      },
      worktreeGcIntervalMs: 0,
      log: () => {},
    });
    const gateway = new GatewayServer({
      stateDbPath: dbPath,
      tracesDir,
      socketPath: kernelSock,
      policyFilePath,
      host: '127.0.0.1',
      port: 0,
      buildId: 'test-4b-e2e',
      requireAuth: false,
      autoDiscoverPlugins: false,
      ssePollMs: 50,
      sseHeartbeatMs: 5_000,
      nodeTokens: { 'node-gc-local': nodeSecret, 'node-gc-remote': remoteSecret },
      env: {},
    });
    const adminClient = new BoundaryClient(kernelSock, { env: {}, authToken: null });
    let localNode: Awaited<ReturnType<typeof startNodeDaemon>> | null = null;
    let remoteNode: Awaited<ReturnType<typeof startNodeDaemon>> | null = null;

    try {
      await kernel.start();
      await execd.start();
      const addr = await gateway.start();
      await adminClient.connect();

      const driver = createWorktreeDriver('git', wtBaseDir);
      const activeWt = await driver.create({ sourceDir: repoDir, id: 'w-keep', branch: 'leaf/w-keep' });
      const orphanWt = await driver.create({ sourceDir: repoDir, id: 'w-orphan', branch: 'leaf/w-orphan' });
      await fsp.writeFile(path.join(orphanWt.worktreeDir, 'dirty.txt'), 'archive me\n');
      const oldTime = new Date(Date.now() - 3 * 60 * 60 * 1000);
      await backdateTree(activeWt.worktreeDir, oldTime);
      await backdateTree(orphanWt.worktreeDir, oldTime);

      await adminClient.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: repoDir },
      });
      await adminClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-keep', kind: 'worker', name: 'Active', status: 'running', workDir: activeWt.worktreeDir },
      });
      await adminClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-orphan', kind: 'worker', name: 'Orphan', status: 'closed', workDir: orphanWt.worktreeDir },
      });
      await adminClient.request({
        op: 'actor.upsert',
        actor: { id: 'del-old-home', kind: 'worker', name: 'Old Home', status: 'closed', workDir: null },
      });

      // Terminal agy-homes dir + aged crash-orphan ephemeral one-shot dir (dead PID)
      const oldAgyHome = path.join(homesDir, 'del-old-home');
      await fsp.mkdir(oldAgyHome, { recursive: true });
      await fsp.writeFile(path.join(oldAgyHome, 'junk.txt'), 'reclaim me');

      const staleOneshot = path.join(ephemeralRoot, 'leaf-oneshot-p999999-dead');
      await fsp.mkdir(staleOneshot, { recursive: true });
      await fsp.writeFile(path.join(staleOneshot, ONESHOT_EPHEMERAL_OWNER_FILE), JSON.stringify({ pid: 999999 }));
      await backdateTree(staleOneshot, oldTime);

      const nodeEvents: Array<Record<string, unknown>> = [];
      localNode = await startNodeDaemon({
        nodeId: 'node-gc-local',
        url: `ws://127.0.0.1:${addr.port}/ws/node`,
        token: nodeSecret,
        mode: 'local',
        dbPath,
        tracesDir,
        socketPath: kernelSock,
        policyFilePath,
        worktreeGcInitialDelayMs: 60,
        worktreeGcIntervalMs: 60_000,
        agyHomesGcInitialDelayMs: 60,
        agyHomesGcIntervalMs: 60_000,
        emitLogs: false,
        onEvent: (ev) => nodeEvents.push(ev),
        env: {
          ...cleanCtxTestEnv(),
          LEAF_MODE: 'local',
          LEAF_MODEL_PROVIDER: 'mock',
          LEAF_EXECD_SOCK: execdSock,
          LEAF_EXECD_AUTH_TOKEN: execdToken,
          LEAF_WORKTREE_BASE_DIR: wtBaseDir,
          LEAF_AGY_HOMES_DIR: homesDir,
          LEAF_EPHEMERAL_HOME_ROOT: ephemeralRoot,
        },
      });

      assert.ok(localNode.worktreeGcCoordinator, 'local node-daemon must mount WorktreeGcCoordinator');
      assert.ok(localNode.agyHomesGcCoordinator, 'local node-daemon must mount AgyHomesGcCoordinator');

      // Remote-cas node MUST NOT mount host-local GC coordinators
      remoteNode = await startNodeDaemon({
        nodeId: 'node-gc-remote',
        url: `ws://127.0.0.1:${addr.port}/ws/node`,
        token: remoteSecret,
        mode: 'remote-cas',
        dataDir: path.join(tmp, 'remote-data'),
        emitLogs: false,
        env: { ...cleanCtxTestEnv() },
      });
      assert.equal(remoteNode.worktreeGcCoordinator, null, 'remote-cas node must not mount WorktreeGcCoordinator');
      assert.equal(remoteNode.agyHomesGcCoordinator, null, 'remote-cas node must not mount AgyHomesGcCoordinator');

      // Wait for periodic GC passes driven SOLELY by node-daemon (zero leaf-runner running!)
      try {
        await waitForCondition(
          () =>
            !fs.existsSync(orphanWt.worktreeDir) &&
            !fs.existsSync(oldAgyHome) &&
            !fs.existsSync(staleOneshot) &&
            nodeEvents.some((e) => e.event === 'node.worktree_gc' && e.pruned === 1) &&
            nodeEvents.some((e) => e.event === 'node.agy_homes_gc.completed' && e.deletedCount === 1),
          4_000,
          30,
        );
      } catch (err) {
        throw new Error(
          `${err instanceof Error ? err.message : String(err)} ` +
            `(orphanWtExists=${fs.existsSync(orphanWt.worktreeDir)}, oldAgyHomeExists=${fs.existsSync(oldAgyHome)}, staleOneshotExists=${fs.existsSync(staleOneshot)}, events=${JSON.stringify(nodeEvents.filter((e) => String(e.event).includes('gc')))})`,
        );
      }

      assert.equal(fs.existsSync(activeWt.worktreeDir), true, 'Active worktree must be protected');
      assert.equal(fs.existsSync(orphanWt.worktreeDir), false, 'Orphan worktree must be archived & pruned by node-daemon');
      assert.equal(fs.existsSync(oldAgyHome), false, 'Terminal agy-homes dir must be reclaimed by node-daemon');
      assert.equal(fs.existsSync(staleOneshot), false, 'Stale ephemeral oneshot home must be reclaimed by node-daemon');
      assert.ok(nodeEvents.some((e) => e.event === 'node.worktree_gc' && e.pruned === 1));
      assert.ok(nodeEvents.some((e) => e.event === 'node.agy_homes_gc.completed' && e.deletedCount === 1));

      // Verify dirty orphan worktree was safely archived to refs/leaf/archive/*
      const archiveRefs = await runGit(repoDir, ['for-each-ref', '--format=%(refname)', 'refs/leaf/archive/']);
      assert.ok(archiveRefs.includes('refs/leaf/archive/'), 'Dirty orphan worktree must be archived before removal');

      // Graceful shutdown stops both coordinators cleanly
      const wtCoord = localNode.worktreeGcCoordinator;
      const homesCoord = localNode.agyHomesGcCoordinator;
      await localNode.stop('SIGTERM');
      localNode = null;
      assert.deepEqual(await wtCoord.runOnce(), { ran: false, skippedReason: 'stopped' });
      assert.equal(await homesCoord.runOnce(), null);
    } finally {
      if (remoteNode) await remoteNode.stop('test_done');
      if (localNode) await localNode.stop('test_done');
      await adminClient.close().catch(() => {});
      await gateway.close();
      await execd.close().catch(() => {});
      await kernel.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('4. #4B Coexistence safety: dual-daemon (runner-1 + leaf-node) cross-process file lock prevents concurrent overlap & peer-dedup avoids double-run', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i3519-4b-coexist-'));
    const dbPath = path.join(tmp, 'state.db');
    const homesDir = path.join(tmp, 'agy-homes');
    await fsp.mkdir(homesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    db.close();

    // Leader env switches work cleanly for node-daemon
    assert.equal(shouldNodeOwnWorktreeGc('example-worker', {}), true);
    assert.equal(shouldNodeOwnWorktreeGc('example-worker', { LEAF_WORKTREE_GC_ENABLED: '0' }), false);
    assert.equal(shouldNodeOwnWorktreeGc('example-worker', { LEAF_WORKTREE_GC_LEADER: '0' }), false);
    assert.equal(shouldNodeOwnAgyHomesGc('example-worker', {}), true);
    assert.equal(shouldNodeOwnAgyHomesGc('example-worker', { LEAF_AGY_HOMES_GC_ENABLED: 'false' }), false);
    assert.equal(shouldNodeOwnAgyHomesGc('example-worker', { LEAF_AGY_HOMES_GC_LEADER: '0' }), false);

    try {
      // (a) In-flight concurrent contention between runner-1 and node-1 on WorktreeGcCoordinator
      const holdPrune = createDeferred<void>();
      const pruneEntered = createDeferred<void>();
      let concurrentCount = 0;
      let maxConcurrent = 0;
      let pruneCalls = 0;

      const fakeClient = {
        request: async <T>(req: { op: string }) => (req.op === 'worktree_lease.list'
          ? { leases: [] }
          : { actors: [{ id: 'root', status: 'idle', workDir: tmp }] }) as T,
      };
      const fakeExecd = {
        pruneWorktrees: async () => {
          pruneCalls += 1;
          concurrentCount += 1;
          maxConcurrent = Math.max(maxConcurrent, concurrentCount);
          if (pruneCalls === 1) {
            pruneEntered.resolve();
            await holdPrune.promise;
          }
          concurrentCount -= 1;
          return {
            baseDir: tmp, skippedUnsafe: [],
            scanned: 0,
            pruned: [],
            archived: [],
            prunedBranches: [],
            skippedActive: [],
            skippedRecent: [],
            errors: [],
          };
        },
      };

      const runnerWtGc = startWorktreeGcCoordinator({
        client: fakeClient,
        execdClient: fakeExecd,
        dbPath,
        runnerId: 'runner-1',
        eventPrefix: 'runner',
        intervalMs: 60_000,
        initialDelayMs: 60_000,
        lockTimeoutMs: 120,
      });
      const nodeWtGc = startWorktreeGcCoordinator({
        client: fakeClient,
        execdClient: fakeExecd,
        dbPath,
        runnerId: 'example-worker',
        eventPrefix: 'node',
        intervalMs: 60_000,
        initialDelayMs: 60_000,
        lockTimeoutMs: 120,
      });

      const runnerPassPromise = runnerWtGc.runOnce();
      await pruneEntered.promise;

      // While runner-1 holds the lock, node-1 MUST skip cleanly with lock_contended!
      const contendedRes = await nodeWtGc.runOnce({ respectPeerCooldown: true });
      assert.equal(contendedRes.ran, false);
      assert.equal(contendedRes.skippedReason, 'lock_contended');

      holdPrune.resolve();
      const runnerRes = await runnerPassPromise;
      assert.equal(runnerRes.ran, true);
      assert.equal(maxConcurrent, 1, 'Never allow overlapping worktree.gc passes');

      // Immediately after runner-1 finishes, node-1 scheduled pass MUST skip via peer cooldown!
      const dedupRes = await nodeWtGc.runOnce({ respectPeerCooldown: true });
      assert.equal(dedupRes.ran, false);
      assert.equal(dedupRes.skippedReason, 'recently_completed_by_peer');
      assert.equal(pruneCalls, 1);

      runnerWtGc.stop();
      nodeWtGc.stop();

      // (b) Cross-process OS file lock test: external child OS process holds agy-homes-gc.lock
      const agyLockPath = path.join(tmp, 'locks', 'agy-homes-gc.lock');
      const fileLockModUrl = pathToFileURL(
        path.resolve('packages/platform/src/file-lock.ts'),
      ).href;
      const childScript = `
        const { withFileLock } = await import(${JSON.stringify(fileLockModUrl)});
        await withFileLock(${JSON.stringify(agyLockPath)}, async () => {
          process.stdout.write('LOCKED\\n');
          await new Promise((r) => setTimeout(r, 8_000));
        }, { timeoutMs: 2_000, staleMs: 60_000, pollMs: 10, mode: 0o600 });
      `;
      const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      try {
        await new Promise<void>((resolve, reject) => {
          let buf = '';
          child.stdout.on('data', (chunk) => {
            buf += String(chunk);
            if (buf.includes('LOCKED')) resolve();
          });
          child.once('exit', (code) => reject(new Error(`Lock holder exited early (${code})`)));
        });

        const skipEvents: Array<Record<string, unknown>> = [];
        const nodeAgyGc = startAgyHomesGcCoordinator({
          dbPath,
          homesDir,
          runnerId: 'example-worker',
          eventPrefix: 'node',
          intervalMs: 60_000,
          initialDelayMs: 60_000,
          lockTimeoutMs: 120,
          emit: (ev) => skipEvents.push(ev),
        });
        try {
          const skipped = await nodeAgyGc.runOnce();
          assert.equal(skipped, null);
          assert.ok(
            skipEvents.some((e) => e.event === 'node.agy_homes_gc.skipped' && e.reason === 'lock_contended'),
            'node AgyHomesGcCoordinator must skip cleanly when external OS process holds agy-homes-gc.lock',
          );

          // Kill child lock holder -> stale lock with dead PID is immediately reclaimed and GC runs!
          child.kill('SIGKILL');
          await new Promise<void>((resolve) => child.once('exit', () => resolve()));

          const report = await nodeAgyGc.runOnce();
          assert.ok(report !== null, 'AgyHomesGcCoordinator must reclaim dead-PID lock and run cleanly');
        } finally {
          nodeAgyGc.stop();
        }
      } finally {
        if (child.exitCode === null) child.kill('SIGKILL');
      }
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('5. #4A P1 regression: LocalFsTurnTransportAdapter never releases control-plane preAcquiredLeaseId on stale_epoch preemption or normal completion', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i3519-p1-preacq-'));
    const wtDir = path.join(tmp, 'xwt', 'leaf-vnext', 'preacq-wt');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    const policyFilePath = path.join(tmp, 'policy.json');
    await fsp.mkdir(tracesDir, { recursive: true });
    await fsp.mkdir(wtDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      policyFilePath,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
      env: {},
      authToken: null,
    });
    await kernel.start();
    const adminClient = new BoundaryClient(socketPath, { env: {}, authToken: null });
    await adminClient.connect();

    const staleTurnStarted = createDeferred<void>();
    const staleTurnUnblock = createDeferred<void>();
    let hostExecutor: HostTurnExecutor | null = null;

    try {
      await adminClient.request({
        op: 'node.register',
        nodeId: 'node-preacq',
        os: 'linux',
        arch: 'x64',
        runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        status: 'online',
      });
      await adminClient.request({
        op: 'actor.upsert',
        actor: { id: 'worker-preacq', kind: 'worker', name: 'PreAcq Worker', status: 'idle', workDir: wtDir },
      });

      hostExecutor = await HostTurnExecutor.create({
        dbPath,
        tracesDir,
        socketPath,
        policyFilePath,
        workerId: 'node-preacq',
        idleSweepIntervalMs: 0,
        runTurn: async (cfg) => {
          if (cfg.turnId === 'turn-stale-1') {
            staleTurnStarted.resolve();
            await new Promise<void>((resolve) => {
              if (cfg.externalSignal?.aborted) {
                resolve();
                return;
              }
              cfg.externalSignal?.addEventListener('abort', () => resolve(), { once: true });
              void staleTurnUnblock.promise.then(resolve);
            });
            return {
              status: 'interrupted',
              reason: 'worktree_lease_stale_epoch',
              actorId: cfg.actorId,
              sessionId: cfg.sessionId,
              turnId: cfg.turnId,
              stepsCompleted: 0,
              drainedInboxSeqs: [],
              readTraceBodies: {},
              sealedCalls: 0,
              finalReplyText: '',
              storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 },
              ipcSent: {},
              committedSeq: 1,
            };
          }
          return {
            status: 'completed',
            actorId: cfg.actorId,
            sessionId: cfg.sessionId,
            turnId: cfg.turnId ?? 'turn-normal-1',
            stepsCompleted: 1,
            drainedInboxSeqs: [],
            readTraceBodies: {},
            sealedCalls: 0,
            finalReplyText: 'normal-done',
            storeStats: { sqliteReads: 0, casReads: 0, casHits: 0, expiredPlaceholders: 0, ipcReads: 0 },
            ipcSent: {},
            committedSeq: 1,
          };
        },
        env: { LEAF_MODE: 'local', LEAF_MODEL_PROVIDER: 'mock', LEAF_DATA_DIR: tmp, PATH: process.env.PATH },
      });

      const adapter = new LocalFsTurnTransportAdapter(hostExecutor, 'node-preacq', {
        worktreeLeaseTtlMs: 3_000,
        worktreeLeaseHeartbeatMs: 100,
        env: {},
      });
      await hostExecutor.ensureConnected();

      const adapterReleaseOps: Array<Record<string, unknown>> = [];
      const origRequest = hostExecutor.client.request.bind(hostExecutor.client);
      hostExecutor.client.request = (async <T>(req: Parameters<typeof origRequest>[0]): Promise<T> => {
        if (req.op === 'worktree_lease.release') adapterReleaseOps.push(req);
        return origRequest<T>(req);
      });

      const listLeases = async () =>
        (await adminClient.request<{ leases: WorktreeLeaseRecord[] }>({ op: 'worktree_lease.list' })).leases;

      // (a) stale_epoch preemption: control plane acquires wl-preempt (epoch=1), then reacquires SAME leaseId
      //     bumping leaseEpoch to 2 for a newer turn, then aborts the stale turn.
      //     LocalFsTurnTransportAdapter's finally MUST NOT send an unfenced release that kills epoch=2!
      const acq1 = await adminClient.request<WorktreeLeaseAcquireResponse>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-preempt',
        nodeId: 'node-preacq',
        actorId: 'worker-preacq',
        turnId: 'turn-stale-1',
        worktreePath: wtDir,
        ttlMs: 5_000,
      });
      assert.equal(acq1.ok, true);
      assert.equal(acq1.lease.leaseEpoch, 1);

      const staleTurnFrame = {
        type: 'turn.assign' as const,
        turnId: 'turn-stale-1',
        leaseEpoch: 1,
        agentType: 'default',
        actorId: 'worker-preacq',
        worktreePath: wtDir,
        worktreeLeaseId: 'wl-preempt',
        actionScope: 'actor_turn: kind=worker actor=worker-preacq',
        ts: Date.now(),
      };
      const preparedStale = await adapter.prepareTurn(staleTurnFrame);
      const staleAc = new AbortController();
      const stalePromise = adapter.executeTurn(staleTurnFrame, preparedStale, staleAc.signal);
      await staleTurnStarted.promise;

      // Reacquire the SAME leaseId on control plane -> bumps leaseEpoch from 1 to 2!
      const acq2 = await adminClient.request<WorktreeLeaseAcquireResponse>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-preempt',
        nodeId: 'node-preacq',
        actorId: 'worker-preacq',
        turnId: 'turn-fresh-2',
        worktreePath: wtDir,
        ttlMs: 5_000,
      });
      assert.equal(acq2.ok, true);
      assert.equal(acq2.lease.leaseId, 'wl-preempt');
      assert.equal(acq2.lease.leaseEpoch, 2);

      // Preempt stale turn -> executeTurn exits and runs finally
      staleAc.abort('worktree_lease_stale_epoch');
      const staleOutcome = await stalePromise;
      assert.equal(staleOutcome.outcome, 'cancelled');

      // Epoch=2 lease MUST remain active & untouched in Kernel!
      const afterStale = (await listLeases()).find((l) => l.leaseId === 'wl-preempt')!;
      assert.equal(afterStale.status, 'active', 'Stale turn finally must NEVER kill epoch=2 active lease');
      assert.equal(afterStale.leaseEpoch, 2);
      assert.equal(afterStale.turnId, 'turn-fresh-2');
      assert.equal(adapterReleaseOps.length, 0, 'Adapter must not call worktree_lease.release on preAcquiredLeaseId');

      // Cleanly release epoch=2 from control plane
      await adminClient.request({ op: 'worktree_lease.release', leaseId: 'wl-preempt', leaseEpoch: 2 });

      // (b) Normal completion: executeTurn returns outcome='ok' BEFORE turn.complete reaches Gateway.
      //     preAcquiredLeaseId MUST stay active so Gateway heartbeat never sees lease_not_active!
      const acqNormal = await adminClient.request<WorktreeLeaseAcquireResponse>({
        op: 'worktree_lease.acquire',
        leaseId: 'wl-normal',
        nodeId: 'node-preacq',
        actorId: 'worker-preacq',
        turnId: 'turn-normal-1',
        worktreePath: wtDir,
        ttlMs: 5_000,
      });
      assert.equal(acqNormal.ok, true);
      const normalEpoch = acqNormal.lease.leaseEpoch;

      const normalTurnFrame = {
        type: 'turn.assign' as const,
        turnId: 'turn-normal-1',
        leaseEpoch: 1,
        agentType: 'default',
        actorId: 'worker-preacq',
        worktreePath: wtDir,
        worktreeLeaseId: 'wl-normal',
        actionScope: 'actor_turn: kind=worker actor=worker-preacq',
        ts: Date.now(),
      };
      const preparedNormal = await adapter.prepareTurn(normalTurnFrame);
      const normalOutcome = await adapter.executeTurn(normalTurnFrame, preparedNormal, new AbortController().signal);
      assert.equal(normalOutcome.outcome, 'ok');

      // Immediately after executeTurn returns (before Gateway receives turn.complete):
      // Lease MUST still be active, and Gateway's epoch-fenced heartbeat MUST succeed!
      const afterNormal = (await listLeases()).find((l) => l.leaseId === 'wl-normal')!;
      assert.equal(afterNormal.status, 'active', 'preAcquiredLeaseId must remain active until Gateway processes turn.complete');
      const hbRes = await adminClient.request<WorktreeLeaseHeartbeatResponse>({
        op: 'worktree_lease.heartbeat',
        leaseId: 'wl-normal',
        leaseEpoch: normalEpoch,
        ttlMs: 5_000,
      });
      assert.equal(hbRes.ok, true, 'Gateway heartbeat racing with turn.complete must NOT get lease_not_active');
      assert.equal(adapterReleaseOps.length, 0);
    } finally {
      staleTurnUnblock.resolve();
      if (hostExecutor) await hostExecutor.close().catch(() => {});
      await adminClient.close().catch(() => {});
      await kernel.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('6. #4A P1 E2E: Gateway restart -> fresh GatewayNodeTurnDispatcher adopts reconcile_node in-flight lease, keeps renewing heartbeat, and releases on completion', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-i3519-gw-restart-'));
    const repoDir = path.join(tmp, 'repo');
    const wtBaseDir = path.join(tmp, 'xwt', 'leaf-vnext');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    const policyFilePath = path.join(tmp, 'policy.json');
    await fsp.mkdir(tracesDir, { recursive: true });
    await fsp.mkdir(wtBaseDir, { recursive: true });
    await initGitRepo(repoDir);

    const driver = createWorktreeDriver('git', wtBaseDir);
    const wtHandle = await driver.create({
      sourceDir: repoDir,
      id: 'worker-restart',
      branch: 'leaf/worker-restart',
    });

    const nodeSecret = 'tok-gw-restart-adopt';
    const policyStore = new PolicyStore({ policyFilePath, env: {} });
    policyStore.update(
      { runtimePolicy: { nodeDispatch: { mode: 'active', fallbackDelayMs: 5_000, canaryActorKinds: ['worker'] } } },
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
      casGcIntervalMs: 0,
      env: {},
      authToken: null,
    });
    await kernel.start();

    const makeGateway = (buildId: string) =>
      new GatewayServer({
        stateDbPath: dbPath,
        tracesDir,
        socketPath,
        policyFilePath,
        host: '127.0.0.1',
        port: 0,
        buildId,
        requireAuth: false,
        autoDiscoverPlugins: false,
        ssePollMs: 50,
        sseHeartbeatMs: 5_000,
        nodeTokens: { 'node-restart-1': nodeSecret },
        nodeTurnDispatcher: {
          tickMs: 50,
          syncPollMs: 25,
          worktreeLeaseTtlMs: 2_500,
          worktreeLeaseHeartbeatMs: 90,
        },
        env: {},
      });

    let gateway1: GatewayServer | null = makeGateway('gw-restart-1');
    let gateway2: GatewayServer | null = null;
    const addr1 = await gateway1.start();
    const proxy = await createTcpProxy(addr1.port);
    const adminClient = new BoundaryClient(socketPath, { env: {}, authToken: null });
    await adminClient.connect();

    const turnStarted = createDeferred<void>();
    const turnRelease = createDeferred<void>();
    let connectedCount = 0;
    let turnRuns = 0;
    let nodeDaemon: Awaited<ReturnType<typeof startNodeDaemon>> | null = null;

    try {
      await adminClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-restart',
          kind: 'worker',
          name: 'Restart Worker',
          status: 'idle',
          workDir: wtHandle.worktreeDir,
          workspace: {
            kind: 'worktree',
            id: 'worker-restart',
            root: wtHandle.worktreeDir,
            repo: repoDir,
            branch: 'leaf/worker-restart',
            writeScope: ['.'],
          },
        },
      });

      nodeDaemon = await startNodeDaemon({
        nodeId: 'node-restart-1',
        url: proxy.url,
        token: nodeSecret,
        mode: 'local',
        placement: 'server',
        dataDir: tmp,
        dbPath,
        tracesDir,
        socketPath,
        policyFilePath,
        worktreeGcIntervalMs: 0,
        agyHomesGcIntervalMs: 0,
        reconnectBaseMs: 25,
        reconnectMaxMs: 60,
        runtimes: [{ agentType: 'default', maxConcurrency: 2, availableConcurrency: 2, health: 'healthy' }],
        explicitAgents: true,
        onConnected: () => {
          connectedCount += 1;
        },
        runTurn: async (cfg) => {
          turnRuns += 1;
          return runFixtureTurn({
            ...cfg,
            provider: {
              kind: 'mock',
              async generate(req) {
                turnStarted.resolve();
                await turnRelease.promise;
                req.onEvent?.({ type: 'text_delta', text: 'survived-gw-restart' });
                req.onEvent?.({ type: 'done', stopReason: 'stop' });
                return {
                  text: 'survived-gw-restart',
                  toolCalls: [],
                  usage: { inputTokens: 4, outputTokens: 2, costCents: 0 },
                  stopReason: 'stop',
                };
              },
            },
          });
        },
        emitLogs: false,
        env: { LEAF_MODE: 'local', LEAF_MODEL_PROVIDER: 'mock', LEAF_DATA_DIR: tmp, PATH: process.env.PATH },
      });

      const listLeases = async () =>
        (await adminClient.request<{ leases: WorktreeLeaseRecord[] }>({ op: 'worktree_lease.list' })).leases;

      // 1) Gateway #1 dispatches managed worktree turn and acquires active lease
      await adminClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'worker-restart', senderId: 'user', kind: 'user_msg', readUrgency: 'now', payload: { text: 'run-across-gw-restart' } },
      });
      await turnStarted.promise;

      const leasesBeforeRestart = await listLeases();
      assert.equal(leasesBeforeRestart.length, 1);
      const lease = leasesBeforeRestart[0]!;
      assert.equal(lease.status, 'active');

      // 2) Disconnect + Restart Gateway: lease transitions to waiting_node, Gateway #1 closes completely,
      //    then fresh Gateway #2 starts with empty dispatcher state!
      const connBeforeRestart = connectedCount;
      proxy.setAllowed(false);
      proxy.dropAll();
      await waitForCondition(async () => {
        const cur = (await listLeases()).find((l) => l.leaseId === lease.leaseId);
        return cur?.status === 'waiting_node';
      }, 3_000, 20);
      await gateway1.close();
      gateway1 = null;

      gateway2 = makeGateway('gw-restart-2');
      const addr2 = await gateway2.start();
      proxy.setTargetPort(addr2.port);
      proxy.setAllowed(true);

      // 3) Node reconnects to Gateway #2 -> reconcile_node restores lease to active, and fresh
      //    GatewayNodeTurnDispatcher adopts the in-flight lease and restarts periodic heartbeats!
      await waitForCondition(() => connectedCount > connBeforeRestart, 3_000, 15);
      await waitForCondition(async () => {
        const cur = (await listLeases()).find((l) => l.leaseId === lease.leaseId);
        return cur?.status === 'active';
      }, 3_000, 20);
      await waitForCondition(() => gateway2!.nodeTurnDispatcher.getMetrics().inFlightGuardedActors === 1, 2_000, 20);

      const afterAdopt = (await listLeases()).find((l) => l.leaseId === lease.leaseId)!;
      const hbAtAdopt = afterAdopt.heartbeatAt;
      await waitForCondition(async () => {
        const cur = (await listLeases()).find((l) => l.leaseId === lease.leaseId);
        return Boolean(cur && cur.status === 'active' && cur.heartbeatAt > hbAtAdopt);
      }, 2_000, 25);
      assert.equal(turnRuns, 1, 'In-flight turn must not re-run across Gateway restart');

      // 4) Complete the turn -> Gateway #2 releases the adopted lease immediately (since node adapter does NOT release preAcquiredLeaseId)
      turnRelease.resolve();
      await waitForCondition(async () => {
        const cur = (await listLeases()).find((l) => l.leaseId === lease.leaseId);
        return cur?.status === 'released' && cur.releasedAt !== null;
      }, 4_000, 20);
      assert.equal(gateway2.nodeTurnDispatcher.getMetrics().inFlightGuardedActors, 0);
    } finally {
      turnRelease.resolve();
      if (nodeDaemon) await nodeDaemon.stop('test_done');
      await adminClient.close().catch(() => {});
      await proxy.close();
      if (gateway2) await gateway2.close();
      if (gateway1) await gateway1.close();
      await kernel.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
