import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { ReadOnlyLocalStore } from '../../runner/src/index.ts';
import {
  findNextActorWithPendingInbox,
  isFatalClient400Reason,
  isProviderCircuitBreakerReason,
} from '../src/runner-daemon.ts';
import { validateAnthropicMessages } from '../../../test/conformance/shadow-replay-helper.ts';
import { waitForCondition as waitFor } from './helpers/async.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { makeTmpDir } from './helpers/tmp.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const RUNNER_DAEMON_SCRIPT = path.join(REPO_ROOT, 'packages/cli/src/runner-daemon.ts');
const LOOPBACK_PI_AI_SHIM_PATH = path.join(REPO_ROOT, 'test/conformance/loopback-pi-ai-shim.mjs');


describe('Runner daemon held-actor filtering, zero-retry HTTP 400 circuit breaker, and payload validation', () => {
  it('findNextActorWithPendingInbox excludes held, exited, killed, closed, and missing ghost actors', () => {
    const dir = makeTmpDir('leaf-find-next-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const now = Date.now();

    try {
      const statuses = ['held', 'exited', 'killed', 'closed'];
      for (const st of statuses) {
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, budget_cents, spent_cents, updated_at)
             VALUES (?, 'worker', ?, ?, 100, 0, ?)`,
          )
          .run(`actor-${st}`, `actor-${st}`, st, now);
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
             VALUES (?, 'user', 'user_message', '{"text":"hi"}', 'now', ?, NULL, ?)`,
          )
          .run(`actor-${st}`, now - 1000, now - 1000);
      }

      // Ghost actor (no row in actors table)
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('ghost-actor', 'user', 'user_message', '{"text":"ghost"}', 'now', ?, NULL, ?)`,
        )
        .run(now - 1000, now - 1000);

      const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        assert.equal(findNextActorWithPendingInbox(store, now), null);

        // Now add an idle actor with pending inbox
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, budget_cents, spent_cents, updated_at)
             VALUES ('actor-idle', 'worker', 'actor-idle', 'idle', 100, 0, ?)`,
          )
          .run(now);
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
             VALUES ('actor-idle', 'user', 'user_message', '{"text":"ready"}', 'now', ?, NULL, ?)`,
          )
          .run(now - 500, now - 500);

        assert.equal(findNextActorWithPendingInbox(store, now), 'actor-idle');
      } finally {
        store.close();
      }
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('findNextActorWithPendingInbox ignores read_urgency=next and defers read_urgency=soon until soonWakeupMs elapses', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-cb-urgency-'));
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    try {
      const now = Date.now();
      for (const id of ['actor-next', 'actor-soon']) {
        db.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, budget_cents, spent_cents, updated_at)
             VALUES (?, 'worker', ?, 'idle', 100, 0, ?)`,
          )
          .run(id, id, now);
      }
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('actor-next', 'harness', 'memory.changed', '{"text":"quiet"}', 'next', ?, NULL, ?)`,
        )
        .run(now - 60_000, now - 60_000);
      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
           VALUES ('actor-soon', 'agent1', 'message', '{"text":"batch"}', 'soon', ?, NULL, ?)`,
        )
        .run(now - 10_000, now - 10_000);

      const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        // Neither read:next nor fresh read:soon (10s old < 30m default) should wake idle actors!
        assert.equal(findNextActorWithPendingInbox(store, now), null);
        // Once soonWakeupMs (e.g. 5s) has elapsed, actor-soon becomes eligible while actor-next stays silent.
        assert.equal(findNextActorWithPendingInbox(store, now, new Set(), 5_000), 'actor-soon');
        assert.equal(findNextActorWithPendingInbox(store, now, new Set(['actor-soon']), 5_000), null);
      } finally {
        store.close();
      }
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isFatalClient400Reason identifies deterministic 400 errors and does not match transient 429/500 or local WORKTREE_REJECTED', () => {
    assert.equal(isFatalClient400Reason('anthropic HTTP 400: invalid_request_error'), true);
    assert.equal(isFatalClient400Reason('client_400_non_retryable: incomplete tool history'), true);
    assert.equal(isFatalClient400Reason('tool_history_incomplete'), true);
    assert.equal(isFatalClient400Reason('anthropic HTTP 429: rate_limit_error'), false);
    assert.equal(isFatalClient400Reason('anthropic HTTP 500: internal server error'), false);
    assert.equal(isFatalClient400Reason('WORKTREE_REJECTED: worktreeRoot is read-only and not writable'), false);
    assert.equal(isFatalClient400Reason('INVALID_PARAMS: workDir must be a non-empty valid path'), false);
    assert.equal(isFatalClient400Reason(undefined), false);

    assert.equal(isProviderCircuitBreakerReason('WORKTREE_REJECTED: worktreeRoot is read-only and not writable'), false);
    assert.equal(isProviderCircuitBreakerReason('delegate_sandbox_required: no ExecdClient configured'), false);
    assert.equal(isProviderCircuitBreakerReason('HTTP 429 rate_limit'), false);
    assert.equal(isProviderCircuitBreakerReason('HTTP 403 forbidden'), false);
    assert.equal(isProviderCircuitBreakerReason('HTTP 401 unauthorized'), false);
    assert.equal(isProviderCircuitBreakerReason('anthropic HTTP 400: invalid_request_error'), false);
    assert.equal(isProviderCircuitBreakerReason('anthropic HTTP 500: internal server error'), true);
    assert.equal(isProviderCircuitBreakerReason('HTTP 503 service_unavailable'), true);
    assert.equal(isProviderCircuitBreakerReason('provider_error: fetch failed (ECONNRESET)'), true);
  });

  it('executes exact 1 HTTP 400 attempt (0 retries) across 2 concurrent runners, holds actor immediately, and recovers via actor.resume', async () => {
    const dir = makeTmpDir('leaf-cb-2runners-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sock = path.join(dir, 'kernel.sock');
    const wtRoot = path.join(dir, 'worktrees');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(wtRoot, { recursive: true });

    const cleanEnv = cleanCtxTestEnv({ HOME: dir });
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sock,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      logStream: { write: () => {} },
      env: cleanEnv,
      authToken: null,
    });
    await server.start();

    let return400 = true;
    let totalRequestsForActor = 0;

    const mockMagpie = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        totalRequestsForActor += 1;
        if (return400) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'invalid_request_error',
                message: 'incomplete tool history: tool_use ids were found without tool_result',
              },
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `event: message_start\ndata: ${JSON.stringify({
            type: 'message_start',
            message: { id: 'msg_resumed_1', usage: { input_tokens: 10, output_tokens: 0 } },
          })}\n\n`,
        );
        res.write(
          `event: content_block_start\ndata: ${JSON.stringify({
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' },
          })}\n\n`,
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'RESUMED_OK' },
          })}\n\n`,
        );
        res.write(
          `event: message_delta\ndata: ${JSON.stringify({
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { input_tokens: 10, output_tokens: 3 },
          })}\n\n`,
        );
        res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        res.end();
      });
    });

    await new Promise<void>((resolve) => mockMagpie.listen(0, '127.0.0.1', resolve));
    const port = (mockMagpie.address() as net.AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    const client = new KernelClient(sock, { env: cleanEnv, authToken: null });
    await client.connect();

    const events: Array<Record<string, unknown>> = [];
    const stderrLogs: string[] = [];
    const runners: ChildProcess[] = [];

    let resolvedPiAiPath = process.env.LEAF_PI_AI_PATH?.trim() || undefined;
    if (!resolvedPiAiPath) {
      try {
        import.meta.resolve('@earendil-works/pi-ai');
      } catch {
        resolvedPiAiPath = LOOPBACK_PI_AI_SHIM_PATH;
      }
    }

    try {
      for (let i = 1; i <= 2; i += 1) {
        const child = spawn(process.execPath, [RUNNER_DAEMON_SCRIPT], {
          env: {
            PATH: process.env.PATH,
            HOME: dir,
            TMPDIR: process.env.TMPDIR,
            ...(resolvedPiAiPath
              ? { LEAF_PI_AI_PATH: resolvedPiAiPath }
              : {}),
            LEAF_STATE_DB: dbPath,
            LEAF_TRACES_DIR: tracesDir,
            LEAF_KERNEL_SOCK: sock,
            LEAF_RUNNER_ID: `cb-runner-${i}`,
            LEAF_MODE: 'local',
            LEAF_RUNNER_AUTO_DISPATCH: '1',
            LEAF_RUNNER_POLL_MS: '15',
            LEAF_WORKTREE_ROOT: wtRoot,
            LEAF_TEST_FORCE_DRIVER: 'api',
            LEAF_MODEL_PROVIDER: 'custom',
            LEAF_CUSTOM_GATEWAY_API_MODE: 'anthropic',
            LEAF_CUSTOM_GATEWAY_API_KEY: 'test-mock-key',
            LEAF_CUSTOM_GATEWAY_BASE_URL: baseUrl,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        runners.push(child);
        let buf = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string) => {
          stderrLogs.push(`[cb-runner-${i}] ${chunk}`);
        });
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
          buf += chunk;
          let idx = buf.indexOf('\n');
          while (idx !== -1) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (line) {
              try {
                events.push(JSON.parse(line) as Record<string, unknown>);
              } catch {
                // ignore
              }
            }
            idx = buf.indexOf('\n');
          }
        });
      }

      await waitFor(() => events.filter((e) => e.event === 'runner.ready').length >= 2, 8000);

      await client.request({
        op: 'actor.upsert',
        actor: {
          id: 'actor-400-storm',
          kind: 'worker',
          name: 'actor-400-storm',
          status: 'idle',
          model: 'agy-cli/gemini-4-neon',
          budgetCents: 1000,
        },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'actor-400-storm',
          senderId: 'user',
          kind: 'user_message',
          payload: { text: 'trigger 400' },
        },
      });

      await waitFor(
        () =>
          events.some(
            (e) =>
              e.event === 'runner.turn' &&
              e.actorId === 'actor-400-storm' &&
              e.circuitBroken === true,
          ),
        8000,
      );

      // Wait 150ms (10x pollMs) to verify 0 retries across both runners
      await new Promise((r) => setTimeout(r, 150));

      assert.equal(totalRequestsForActor, 1, 'must make EXACTLY 1 provider call total (0 retries)');
      const rowHeld = db.raw
        .prepare(`SELECT status, status_line FROM actors WHERE id = 'actor-400-storm'`)
        .get() as { status: string; status_line: string | null };
      assert.equal(rowHeld.status, 'held');
      assert.match(rowHeld.status_line ?? '', /^\[fatal_4xx\]/);

      const parentAlerts = db.raw
        .prepare(`SELECT target_actor_id, kind, dedup_key, payload FROM inbox WHERE target_actor_id = 'root' AND kind = 'alert'`)
        .all() as Array<{ target_actor_id: string; kind: string; dedup_key: string | null; payload: string }>;
      assert.equal(parentAlerts.length, 1, 'parent root must receive a deduplicated alert');
      assert.equal(parentAlerts[0]!.dedup_key, 'runner_alert:actor-400-storm:fatal_4xx');
      assert.match(parentAlerts[0]!.payload, /actor-400-storm/);

      const cbEvent = events.find(
        (e) => e.event === 'runner.turn' && e.actorId === 'actor-400-storm' && e.circuitBroken === true,
      );
      assert.ok(cbEvent);
      assert.equal(cbEvent.backoffMs, 0);

      // Now fix provider & resume via actor.resume: the 2nd runner (no local cooldown on this actor)
      // picks it up and completes cleanly!
      return400 = false;
      await client.request({ op: 'actor.resume', actorId: 'actor-400-storm' });

      await waitFor(
        () =>
          events.some(
            (e) =>
              e.event === 'runner.turn' &&
              e.actorId === 'actor-400-storm' &&
              e.status === 'completed',
          ),
        8000,
      );
      assert.equal(totalRequestsForActor, 2);
    } finally {
      for (const child of runners) {
        if (child.exitCode === null) child.kill('SIGTERM');
      }
      await Promise.all(
        runners.map(
          (child) =>
            new Promise<void>((resolve) => {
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
            }),
        ),
      );
      await client.close();
      await server.close();
      db.close();
      await new Promise<void>((r) => mockMagpie.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validateAnthropicMessages detects unparsed JSON, dangling tool_use, and orphan tool_result', () => {
    // 1. Valid paired tool_use / tool_result
    const valid = validateAnthropicMessages('a-ok', [
      { role: 'user', content: 'run ls' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_1', name: 'bash', input: { command: 'ls' } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'file.txt' }],
      },
      { role: 'assistant', content: 'Done.' },
    ]);
    assert.equal(valid.length, 0);

    // 2. Unparsed raw assistant JSON
    const f3Raw = validateAnthropicMessages('a-f3', [
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: JSON.stringify({ role: 'assistant', content: [{ type: 'tool_use', id: 'tu_raw' }] }),
      },
    ]);
    assert.ok(f3Raw.some((v) => v.code === 'unparsed_f3_assistant_json'));

    // 3. Dangling tool_use
    const dangling = validateAnthropicMessages('a-dangling', [
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_missing', name: 'bash', input: {} }],
      },
      { role: 'user', content: 'new user turn without tool_result' },
    ]);
    assert.ok(dangling.some((v) => v.code === 'dangling_tool_use' && v.toolUseId === 'tu_missing'));

    // 4. Orphan tool_result
    const orphan = validateAnthropicMessages('a-orphan', [
      { role: 'user', content: 'hello' },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu_ghost', content: 'orphan output' }],
      },
    ]);
    assert.ok(orphan.some((v) => v.code === 'orphan_tool_result' && v.toolUseId === 'tu_ghost'));
  });
});
