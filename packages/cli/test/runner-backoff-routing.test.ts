import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { waitForCondition as waitFor } from './helpers/async.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createExecdDaemon, createSandboxDriver } from '../../execd/src/index.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { PolicyStore } from '../../platform/src/index.ts';
import { runFixtureTurn } from '../../runner/test/helpers/mock-turn.ts';
import { ReadOnlyLocalStore } from '../../runner/src/index.ts';
import {
  buildToolRuntimeEnv,
  computeFailureBackoffMs,
  createActorToolExecutor,
  isPermanentFailureReason,
  isReadOnlyReleasePath,
  MAX_FAILURE_BACKOFF_MS,
  PERMANENT_FAILURE_BACKOFF_MS,
  resolveActorWorktreeRoot,
  startRunnerLoop,
} from '../src/runner-daemon.ts';
import { createNodeRequirementReader } from '../src/runner-daemon-helpers.ts';
import { makeTmpDir } from './helpers/tmp.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const RUNNER_DAEMON_SCRIPT = path.join(REPO_ROOT, 'packages/cli/src/runner-daemon.ts');


describe('Runner daemon backoff, failure logging, worktree/env, and execd hook regressions', { concurrency: true }, () => {
  it('computes exponential backoff capped at 60s and identifies permanent failures', () => {
    assert.equal(computeFailureBackoffMs(1), 1000);
    assert.equal(computeFailureBackoffMs(2), 2000);
    assert.equal(computeFailureBackoffMs(3), 4000);
    assert.equal(computeFailureBackoffMs(4), 8000);
    assert.equal(computeFailureBackoffMs(5), 16000);
    assert.equal(computeFailureBackoffMs(6), 32000);
    assert.equal(computeFailureBackoffMs(7), MAX_FAILURE_BACKOFF_MS);
    assert.equal(computeFailureBackoffMs(12), MAX_FAILURE_BACKOFF_MS);
    assert.equal(PERMANENT_FAILURE_BACKOFF_MS, 300_000);

    assert.equal(isPermanentFailureReason('actor_not_found: 平台'), true);
    assert.equal(isPermanentFailureReason('actor not found: ghost'), true);
    assert.equal(isPermanentFailureReason('actor_killed'), true);
    assert.equal(isPermanentFailureReason('actor_closed'), true);
    assert.equal(isPermanentFailureReason('model_404: missing'), false);
    assert.equal(isPermanentFailureReason('provider_error: 503'), false);
  });

  it('resolves work_dir=null via LEAF_WORKTREE_ROOT, never falls back to /opt/leaf/current or releases, passes runtime.env, and wires LEAF_EXECD_SOCK', async () => {
    const dir = makeTmpDir('leaf-worktree-env-');
    const customRoot = path.join(dir, 'wt-root');
    const actorDir = path.join(dir, 'actor-wt');
    const execdSock = path.join(dir, 'execd.sock');
    fs.mkdirSync(customRoot, { recursive: true });
    fs.mkdirSync(actorDir, { recursive: true });

    try {
      const releaseEnv: NodeJS.ProcessEnv = {
        LEAF_CURRENT_DIR: '/opt/leaf/current',
        LEAF_RELEASES_DIR: '/opt/leaf/releases',
      };

      // Never treat configured release/current dirs as writable worktree roots
      assert.equal(isReadOnlyReleasePath('/opt/leaf/current', releaseEnv), true);
      assert.equal(isReadOnlyReleasePath('/opt/leaf/releases/20261205', releaseEnv), true);
      assert.equal(isReadOnlyReleasePath(customRoot, releaseEnv), false);
      assert.equal(isReadOnlyReleasePath('/opt/leaf/current', {}), false);

      // work_dir=null -> uses LEAF_WORKTREE_ROOT
      assert.equal(
        resolveActorWorktreeRoot(null, { ...releaseEnv, LEAF_WORKTREE_ROOT: customRoot }, '/opt/leaf/current'),
        path.resolve(customRoot),
      );

      // actor.work_dir takes precedence when valid
      assert.equal(
        resolveActorWorktreeRoot(actorDir, { ...releaseEnv, LEAF_WORKTREE_ROOT: customRoot }, '/opt/leaf/current'),
        path.resolve(actorDir),
      );

      // Even if both actorWorkDir and LEAF_WORKTREE_ROOT are absent and cwd is a configured release dir,
      // falls back to safe writable default (LEAF_DATA_DIR/worktrees or the system temp directory)
      const fallbackWithDataDir = resolveActorWorktreeRoot(
        null,
        { ...releaseEnv, LEAF_DATA_DIR: dir },
        '/opt/leaf/current',
      );
      assert.equal(fallbackWithDataDir, path.resolve(dir, 'worktrees'));
      assert.equal(isReadOnlyReleasePath(fallbackWithDataDir, releaseEnv), false);

      const fallbackTmp = resolveActorWorktreeRoot(null, releaseEnv, '/opt/leaf/releases/v1');
      const tempName = process.platform === 'linux' && process.getuid ? `leaf-worktrees-${process.getuid()}` : 'leaf-worktrees';
      assert.equal(fallbackTmp, path.join(os.tmpdir(), tempName));

      // buildToolRuntimeEnv + createActorToolExecutor pass LEAF_KERNEL_SOCK, LEAF_STATE_DB, LEAF_ACTOR_ID, etc.
      const dbPath = path.join(dir, 'state.db');
      const tracesDir = path.join(dir, 'traces');
      const kernelSock = path.join(dir, 'kernel.sock');
      const runtimeEnv = buildToolRuntimeEnv({
        dbPath,
        tracesDir,
        socketPath: kernelSock,
        actorId: 'actor-42',
        parentId: 'proj-1',
        worktreeRoot: customRoot,
        mode: 'server',
        runnerId: 'runner-1',
        env: { PATH: '/usr/bin:/bin', LEAF_EXECD_SOCK: execdSock },
      });
      assert.equal(runtimeEnv.LEAF_KERNEL_SOCK, kernelSock);
      assert.equal(runtimeEnv.LEAF_STATE_DB, dbPath);
      assert.equal(runtimeEnv.LEAF_TRACES_DIR, tracesDir);
      assert.equal(runtimeEnv.LEAF_ACTOR_ID, 'actor-42');
      assert.equal(runtimeEnv.LEAF_PARENT_ID, 'proj-1');
      assert.equal(runtimeEnv.LEAF_WORKTREE_ROOT, customRoot);
      assert.equal(runtimeEnv.LEAF_EXECD_SOCK, execdSock);

      // Start a real leaf-execd Unix-socket daemon to verify full tool delegation via LEAF_EXECD_SOCK
      const execdDaemon = createExecdDaemon({
        socketPath: execdSock,
        authToken: 'test-execd-secret',
        sandbox: createSandboxDriver({ mode: 'local' }),
      });
      await execdDaemon.start();

      let executor: ReturnType<typeof createActorToolExecutor> | undefined;
      try {
        const baseSandbox = createSandboxDriver({ mode: 'local' });
        executor = createActorToolExecutor({
          dbPath,
          tracesDir,
          socketPath: kernelSock,
          actorId: 'actor-42',
          parentId: 'proj-1',
          actorWorkDir: null,
          sandbox: baseSandbox,
          env: {
            PATH: '/usr/bin:/bin',
            LEAF_WORKTREE_ROOT: customRoot,
            LEAF_EXECD_SOCK: execdSock,
            LEAF_EXECD_AUTH_TOKEN: 'test-execd-secret',
          },
          cwd: '/opt/leaf/current',
        });

        assert.equal(executor.runtime?.worktreeRoot, path.resolve(customRoot));
        assert.equal(executor.runtime?.env?.LEAF_KERNEL_SOCK, kernelSock);
        assert.equal(executor.runtime?.env?.LEAF_STATE_DB, dbPath);
        assert.equal(executor.runtime?.env?.LEAF_ACTOR_ID, 'actor-42');
        assert.equal(executor.runtime?.execdSocketPath, execdSock);

        const batch = {
          assistantId: 'a1',
          started: new Map(),
          results: new Map(),
          interruptController: new AbortController(),
        };
        const writeOutcome = await executor.executeCall(batch, {
          callId: 'c-write',
          tool: 'write',
          args: { path: 'hello.txt', content: 'via-execd-daemon\n' },
        });
        assert.equal(writeOutcome.record.isError, false);
        assert.equal(writeOutcome.record.meta.outcome, 'ok');

        const bashOutcome = await executor.executeCall(batch, {
          callId: 'c-bash',
          tool: 'bash',
          args: { command: 'cat hello.txt && echo "RAW=$LEAF_KERNEL_SOCK" && echo "PROXY=$LEAF_CTX_PROXY_SOCK"' },
        });
        assert.equal(bashOutcome.record.isError, false);
        assert.equal(bashOutcome.record.meta.outcome, 'ok');
        assert.match(bashOutcome.record.text, /via-execd-daemon/);
        assert.match(bashOutcome.record.text, /RAW=\n/);
        assert.match(bashOutcome.record.text, /PROXY=\/.+\.sock/);
      } finally {
        if (executor && 'close' in executor && typeof executor.close === 'function') {
          await executor.close().catch(() => {});
        }
        await execdDaemon.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('holds a 404 once until resume, skips poisoned actor_not_found and never starves healthy actors', async () => {
    const dir = makeTmpDir('leaf-runner-backoff-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sock = path.join(dir, 'kernel.sock');
    const wtRoot = path.join(dir, 'worktrees');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(wtRoot, { recursive: true });

    const baseEnv = cleanCtxTestEnv({ HOME: dir });
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sock,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      env: baseEnv,
      authToken: null,
    });
    await server.start();

    // Mock OpenAI-compatible HTTP server: returns 404 for model 'bad/missing-model' and 200 SSE for 'good/model'
    let badModelHits = 0;
    let repaired = false;
    let rootError = 404;
    const rootHits: number[] = [];
    const llmServer = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { model?: string };
        if (body.model === 'bad/root-model') {
          rootHits.push(rootError);
          res.writeHead(rootError, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: rootError === 401 ? 'invalid_api_key' : 'model_not_found' } }));
          return;
        }
        if (!repaired && body.model === 'bad/missing-model') {
          badModelHits += 1;
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'model_not_found: bad/missing-model' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: { content: 'healthy-ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 2 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise<void>((resolve) => llmServer.listen(0, '127.0.0.1', resolve));
    const llmPort = (llmServer.address() as net.AddressInfo).port;

    const client = new KernelClient(sock, { env: baseEnv, authToken: null });
    await client.connect();

    const events: Array<Record<string, unknown>> = [];
    let resolvedPiAiPath = baseEnv.LEAF_PI_AI_PATH?.trim() || undefined;
    if (!resolvedPiAiPath) {
      try {
        import.meta.resolve('@earendil-works/pi-ai');
      } catch {
        const shimPath = path.join(dir, 'loopback-openai-pi-ai-shim.mjs');
        fs.writeFileSync(
          shimPath,
          `export function normalizeContext(ctx) { return ctx; }
export async function loadApi() {
  return {
    stream(model, _ctx, opts = {}) {
      let resolveResult;
      const resultPromise = new Promise((r) => { resolveResult = r; });
      const emptyUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } };
      async function* run() {
        const res = await fetch(String(model.baseUrl || '').replace(/\\/+$/, '') + '/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: model.id, stream: true }),
          signal: opts.signal,
        });
        yield { type: 'start' };
        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          resolveResult({ content: [], usage: emptyUsage, stopReason: 'error', errorMessage: res.status + ' ' + errText });
          return;
        }
        const raw = await res.text();
        let text = '';
        for (const line of raw.split(/\\r?\\n/)) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try {
            const ev = JSON.parse(data);
            const delta = ev.choices?.[0]?.delta?.content;
            if (typeof delta === 'string') { text += delta; yield { type: 'text_delta', delta }; }
          } catch {}
        }
        resolveResult({ content: text ? [{ type: 'text', text }] : [], usage: { ...emptyUsage, input: 5, output: 2, totalTokens: 7 }, stopReason: 'stop' });
      }
      const iter = run();
      return { [Symbol.asyncIterator]() { return iter; }, result() { return resultPromise; } };
    },
  };
}
`,
          'utf8',
        );
        resolvedPiAiPath = shimPath;
      }
    }
    const child = spawn(process.execPath, [RUNNER_DAEMON_SCRIPT], {
      env: { ...baseEnv,
        ...(resolvedPiAiPath ? { LEAF_PI_AI_PATH: resolvedPiAiPath } : {}),
        LEAF_STATE_DB: dbPath,
        LEAF_TRACES_DIR: tracesDir,
        LEAF_KERNEL_SOCK: sock,
        LEAF_MODE: 'local',
        LEAF_RUNNER_AUTO_DISPATCH: '1',
        LEAF_RUNNER_POLL_MS: '25',
        LEAF_WORKTREE_ROOT: wtRoot,
        LEAF_MODEL_PROVIDER: 'openai',
        OPENAI_API_KEY: 'test-key',
        OPENAI_BASE_URL: `http://127.0.0.1:${llmPort}/v1`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuf += chunk;
      let idx = stdoutBuf.indexOf('\n');
      while (idx !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (line) {
          try {
            events.push(JSON.parse(line) as Record<string, unknown>);
          } catch {
            // ignore non-JSON
          }
        }
        idx = stdoutBuf.indexOf('\n');
      }
    });

    try {
      await waitFor(() => events.some((e) => e.event === 'runner.ready'), 5000);

      // 1. Simulate a pre-existing poisoned inbox row (e.g. legacy DB with target_actor_id='平台')
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('平台', 'user', 'user_message', '{"text":"poison"}', 'normal', ?, NULL, ?)`,
        )
        .run(Date.now() - 1000, Date.now() - 1000);

      // 2. Failing actor (model_404) queued BEFORE healthy actor
      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'actor-failing',
          kind: 'worker',
          name: 'actor-failing',
          model: 'bad/missing-model',
          status: 'idle',
        },
      });
      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'actor-healthy',
          kind: 'worker',
          name: 'actor-healthy',
          model: 'good/model',
          status: 'idle',
        },
      });

      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'actor-failing',
          senderId: 'user',
          kind: 'user_message',
          payload: { text: 'fail me' },
        },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'actor-healthy',
          senderId: 'user',
          kind: 'user_message',
          payload: { text: 'complete me' },
        },
      });

      // Healthy actor MUST complete promptly even with poisoned + failing actors ahead of it
      await waitFor(
        () =>
          events.some(
            (e) =>
              e.event === 'runner.turn' &&
              e.actorId === 'actor-healthy' &&
              e.status === 'completed',
          ),
        5000,
      );

      // Poisoned ghost actor '平台' (no row in actors) MUST be skipped by INNER JOIN actors
      // so it is never scheduled and never starves healthy actors.
      const poisonedEvent = events.find(
        (e) => e.event === 'runner.turn' && e.actorId === '平台',
      );
      assert.equal(poisonedEvent, undefined, 'ghost actor 平台 must never be scheduled');

      // The failed actor stays held across daemon polls, with a single alert.
      await waitFor(
        () => events.some((e) => e.event === 'runner.turn' && e.actorId === 'actor-failing'),
        3000,
      );
      const failingEvent1 = events.find(
        (e) => e.event === 'runner.turn' && e.actorId === 'actor-failing',
      );
      assert.ok(failingEvent1, 'expected runner.turn event for actor-failing');
      assert.equal(failingEvent1.status, 'held');
      assert.equal(failingEvent1.reason, 'model_404');
      assert.equal(failingEvent1.backoffMs, 0);
      await new Promise(resolve => setTimeout(resolve, 1200));
      assert.equal(badModelHits, 1);
      assert.equal(db.raw.prepare("SELECT status FROM actors WHERE id = 'actor-failing'").get()?.status, 'held');
      const alerts = db.raw.prepare("SELECT payload FROM inbox WHERE kind = 'alert' AND json_extract(payload, '$.actorId') = 'actor-failing'").all();
      assert.equal(alerts.length, 1);
      assert.match(String(alerts[0]!.payload), /404/);

      repaired = true;
      await client.request({ op: 'actor.resume', actorId: 'actor-failing' });
      await waitFor(() => events.some(e => e.event === 'runner.turn' &&
        e.actorId === 'actor-failing' && e.status === 'completed'), 3000);
      assert.equal(db.raw.prepare("SELECT status_line FROM actors WHERE id = 'actor-failing'").get()?.status_line, null);

      // An actual desktop root must remain usable after a corrected configuration.
      // Each fresh input gets one failure and no daemon-side duplicate notification.
      await client.request({ op: 'actor.upsert', actor: {
        id: 'agent1', kind: 'root', name: 'Master', model: 'bad/root-model', status: 'idle',
      } });
      for (const status of [404, 401]) {
        rootError = status;
        const count = status === 404 ? 1 : 2;
        await client.request({ op: 'inbox.post', message: {
          targetActorId: 'agent1', senderId: 'user', kind: 'user_message', payload: { text: 'hello ' + status },
        } });
        await waitFor(() => events.filter(e => e.event === 'runner.turn' &&
          e.actorId === 'agent1' && e.retryExhausted).length === count, 4000);
        const rootAlerts = db.raw.prepare(
          "SELECT payload FROM inbox WHERE kind='alert' AND target_actor_id='user' AND json_extract(payload, '$.actorId')='agent1' ORDER BY seq",
        ).all();
        assert.equal(rootAlerts.length, count);
        assert.match(String(rootAlerts.at(-1)?.payload), status === 401 ? /认证失败/ : /404/);
      }
      assert.deepEqual(rootHits, [404, 401]);
      assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM turn_attempts WHERE actor_id='agent1'").get()?.n, 2);
      assert.equal(db.raw.prepare("SELECT COUNT(*) AS n FROM inbox WHERE target_actor_id='agent1' AND drained_at IS NULL").get()?.n, 0);
    } finally {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        const t = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 2000);
        t.unref();
        child.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
      await client.close();
      await server.close();
      await new Promise<void>((resolve) => llmServer.close(() => resolve()));
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cancelling a future delegate never activates its node requirement', async (t) => {
    const dir = makeTmpDir('leaf-cancel-pin-');
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    const socketPath = path.join(dir, 'kernel.sock');
    const cleanEnv = cleanCtxTestEnv({ HOME: dir });
    const kernel = new KernelServer(db, { socketPath, env: cleanEnv, authToken: null });
    await kernel.start();
    const client = new KernelClient(socketPath, { env: cleanEnv, authToken: null });
    await client.connect();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir: path.join(dir, 'traces') });
    t.after(async () => {
      store.close();
      await client.close();
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    await client.request({ op: 'issue.create', issue: { id: 'I4794', num: 4794, title: 'Cancel pin', status: 'doing', assigneeId: 'root' } });
    await client.request({ op: 'actor.upsert', actor: { id: 'worker', kind: 'worker', name: 'Worker', status: 'idle' } });
    const { inboxSeq } = await client.request<{ inboxSeq: number }>({
      op: 'inbox.post', message: { targetActorId: 'worker', senderId: 'root', kind: 'delegate', refId: 'I4794',
        payload: { preferredNodeId: 'mac', goal: 'later' }, deliverAt: Date.now() + 600000 },
    });
    await client.request({ op: 'inbox.drain', seqs: [inboxSeq], cancelTimers: true });
    assert.ok(db.raw.prepare('SELECT drained_at FROM inbox WHERE seq=?').get(inboxSeq)?.drained_at);
    await client.request({ op: 'inbox.post', message: { targetActorId: 'worker', senderId: 'root', kind: 'message', payload: { body: 'local' } } });
    const now = Date.now();
    const requiresNode = createNodeRequirementReader(store);
    assert.equal(requiresNode('worker', now), false);
    assert.equal(requiresNode('worker', now + 700000), false);
  });

  it('createNodeRequirementReader retains Turn 1 trusted delegate/goal node pin and capability requirements on Turn 2+ plain follow-ups', () => {
    const dir = makeTmpDir('leaf-runner-node-req-');
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    let roStore: ReadOnlyLocalStore | undefined;
    try {
      const now = Date.now();
      const insertActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, status, updated_at) VALUES (?, ?, ?, 'idle', ?)`,
      );
      const insertInbox = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES (?, ?, ?, ?, 'now', ?, ?, ?)`,
      );

      insertActor.run('agent1', 'root', 'Master', now);
      insertActor.run('w-pinned', 'worker', 'PinnedWorker', now);
      insertActor.run('w-cap', 'worker', 'CapWorker', now);
      insertActor.run('w-local', 'worker', 'LocalWorker', now);
      insertActor.run('w-untrusted', 'worker', 'UntrustedWorker', now);
      insertActor.run('w-reassigned', 'worker', 'ReassignedWorker', now);

      // 1. Worker with drained Turn 1 delegate pinning preferredNodeId + plain Turn 2 follow-up
      insertInbox.run('w-pinned', 'agent1', 'delegate', JSON.stringify({ text: 'turn 1', preferredNodeId: 'mac-mini' }), now - 10_000, now - 5_000, now - 10_000);
      insertInbox.run('w-pinned', 'agent1', 'message', JSON.stringify({ text: 'turn 2 follow-up' }), now - 1_000, null, now - 1_000);

      // 2. Worker with drained Turn 1 goal requiring capabilities + plain Turn 2 follow-up
      insertInbox.run('w-cap', 'root', 'goal', JSON.stringify({ text: 'build ios', requiredCapabilities: ['mac:arm64'] }), now - 10_000, now - 5_000, now - 10_000);
      insertInbox.run('w-cap', 'agent1', 'message', JSON.stringify({ text: 'check logs' }), now - 1_000, null, now - 1_000);

      // 3. Local worker with drained Turn 1 delegate (no node/cap) + plain Turn 2 follow-up
      insertInbox.run('w-local', 'agent1', 'delegate', JSON.stringify({ text: 'turn 1 local' }), now - 10_000, now - 5_000, now - 10_000);
      insertInbox.run('w-local', 'agent1', 'message', JSON.stringify({ text: 'turn 2 local' }), now - 1_000, null, now - 1_000);

      // 4. Untrusted sender (another worker or self) cannot pin a worker via delegate/goal
      insertInbox.run('w-untrusted', 'w-local', 'delegate', JSON.stringify({ text: 'spoof', preferredNodeId: 'mac-mini' }), now - 10_000, now - 5_000, now - 10_000);
      insertInbox.run('w-untrusted', 'w-untrusted', 'goal', JSON.stringify({ text: 'self-spoof', preferredNodeId: 'mac-mini' }), now - 9_000, now - 4_000, now - 9_000);
      insertInbox.run('w-untrusted', 'agent1', 'message', JSON.stringify({ text: 'turn 2' }), now - 1_000, null, now - 1_000);

      // 5. Newer trusted delegate without node/cap overrides older pinned delegate
      insertInbox.run('w-reassigned', 'agent1', 'delegate', JSON.stringify({ text: 'old pinned', preferredNodeId: 'mac-mini' }), now - 20_000, now - 15_000, now - 20_000);
      insertInbox.run('w-reassigned', 'agent1', 'delegate', JSON.stringify({ text: 'new local task' }), now - 10_000, now - 5_000, now - 10_000);
      insertInbox.run('w-reassigned', 'agent1', 'message', JSON.stringify({ text: 'follow up' }), now - 1_000, null, now - 1_000);

      // 6. Root actor is never permanently pinned by historical drained delegate/goal rows
      insertInbox.run('agent1', 'owner', 'goal', JSON.stringify({ text: 'old goal', preferredNodeId: 'mac-mini' }), now - 10_000, now - 5_000, now - 10_000);
      insertInbox.run('agent1', 'owner', 'message', JSON.stringify({ text: 'plain msg' }), now - 1_000, null, now - 1_000);

      roStore = new ReadOnlyLocalStore({ dbPath, tracesDir: path.join(dir, 'traces') });
      const requiresNode = createNodeRequirementReader(roStore);

      assert.equal(requiresNode('w-pinned', now), true);
      assert.equal(requiresNode('w-pinned', now, 'worker'), true);
      assert.equal(requiresNode('w-cap', now), true);
      assert.equal(requiresNode('w-local', now), false);
      assert.equal(requiresNode('w-untrusted', now), false);
      assert.equal(requiresNode('w-reassigned', now), false);
      assert.equal(requiresNode('agent1', now), false);
      assert.equal(requiresNode('agent1', now, 'root'), false);
    } finally {
      roStore?.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('local Runner never hijacks Turn 2 plain follow-up of a node-pinned worker even after fallbackDelayMs elapses', async () => {
    const dir = makeTmpDir('leaf-runner-turn2-no-hijack-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    const policyFilePath = path.join(dir, 'policy.json');
    fs.mkdirSync(tracesDir, { recursive: true });

    const cleanEnv = cleanCtxTestEnv({ HOME: dir });
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      env: cleanEnv,
      authToken: null,
    });
    await server.start();

    const client = new KernelClient(socketPath, { env: cleanEnv, authToken: null });
    await client.connect();

    new PolicyStore({ policyFilePath, env: {} }).update(
      {
        runtimePolicy: {
          nodeDispatch: { mode: 'active', fallbackDelayMs: 10 },
        },
      },
      { actorId: 'agent1' },
    );

    const now = Date.now();
    for (const actor of [
      { id: 'agent1', kind: 'root', name: 'Master' },
      { id: 'w-remote-pinned', kind: 'worker', name: 'RemotePinned' },
      { id: 'w-local-normal', kind: 'worker', name: 'LocalNormal' },
    ]) {
      await client.request({
        op: 'actor.upsert',
        actor: { id: actor.id, name: actor.name, kind: actor.kind, status: 'idle', model: 'mock/test', budgetCents: 1000 },
      });
    }

    // Turn 1 drained delegate rows (simulating Turn 1 already completed)
    const insertDrainedDelegate = db.raw.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
       VALUES (?, 'agent1', 'delegate', ?, 'now', ?, ?, ?)`,
    );
    insertDrainedDelegate.run('w-remote-pinned', JSON.stringify({ text: 'turn 1 remote', preferredNodeId: 'mac-mini' }), now - 20_000, now - 10_000, now - 20_000);
    insertDrainedDelegate.run('w-local-normal', JSON.stringify({ text: 'turn 1 local' }), now - 20_000, now - 10_000, now - 20_000);

    // Turn 2 plain follow-up messages (no preferredNodeId/requiredCapabilities)
    await client.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'w-remote-pinned',
        senderId: 'agent1',
        kind: 'message',
        readUrgency: 'now',
        payload: { text: 'turn 2 follow-up' },
      },
    });
    await client.request({
      op: 'inbox.post',
      message: {
        targetActorId: 'w-local-normal',
        senderId: 'agent1',
        kind: 'message',
        readUrgency: 'now',
        payload: { text: 'turn 2 local follow-up' },
      },
    });

    const attempted: string[] = [];
    const completed: string[] = [];
    const runner = await startRunnerLoop({
      runnerId: 'runner-local-1',
      dbPath,
      tracesDir,
      socketPath,
      policyFilePath,
      mode: 'api',
      maxConcurrency: 2,
      pollMs: 25,
      autoDispatch: true,
      emitLogs: false,
      env: { HOME: dir, LEAF_HOME: dir },
      provider: {
        kind: 'mock',
        async generate() {
          return { text: 'ok', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, costCents: 0 }, stopReason: 'stop' };
        },
      },
      async runTurn(cfg) {
        attempted.push(cfg.actorId);
        const res = await runFixtureTurn(cfg);
        if (res.status === 'completed') completed.push(cfg.actorId);
        return res;
      },
    });

    try {
      await waitFor(() => completed.includes('w-local-normal'), 5_000, 'local worker Turn 2 should complete');
      // Give the runner several extra poll cycles past fallbackDelayMs to confirm it never hijacks w-remote-pinned
      await new Promise((r) => setTimeout(r, 150));
      assert.deepEqual(attempted, ['w-local-normal']);
      assert.deepEqual(completed, ['w-local-normal']);

      // Confirm w-remote-pinned's Turn 2 message remains undrained for the remote node
      const pendingRemote = db.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'w-remote-pinned' AND drained_at IS NULL`)
        .get() as { cnt: number };
      assert.equal(pendingRemote.cnt, 1);
    } finally {
      await runner.stop('cleanup');
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
