import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  classifyFaultDomain,
  isLocalNonProviderFailureReason,
  isProviderCircuitBreakerReason,
  KernelClient,
  KernelServer,
  openKernelDb,
  type WakeupEvent,
} from '../src/index.ts';
import { makeTmpDir, waitFor } from './helpers.ts';

describe('TurnScheduler & KernelServer hard actor status guards, quarantine, and global provider CB', () => {
  it('refuses held, exited, killed, closed, and missing actors without ever overwriting status or emitting wakeups', async () => {
    const dir = makeTmpDir('leaf-sched-guards-');
    const dbPath = path.join(dir, 'state.db');
    const sock = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const logs: Array<Record<string, unknown>> = [];
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      logStream: {
        write: (chunk: string) => {
          try {
            logs.push(JSON.parse(chunk.trim()) as Record<string, unknown>);
          } catch {
            // ignore
          }
        },
      },
    });

    const wakeups: Array<{ actorId: string; reason: string }> = [];
    server.scheduler.onWakeup((ev) => wakeups.push({ actorId: ev.actorId, reason: ev.reason }));

    await server.start();
    const client = new KernelClient(sock);
    await client.connect();

    try {
      const actors: Array<{ id: string; status: string; expectedReason: string; terminal?: boolean }> = [
        { id: 'a-held', status: 'held', expectedReason: 'actor_held' },
        { id: 'a-exited', status: 'exited', expectedReason: 'actor_terminal', terminal: true },
        { id: 'a-killed', status: 'killed', expectedReason: 'actor_terminal', terminal: true },
        { id: 'a-closed', status: 'closed', expectedReason: 'actor_terminal', terminal: true },
      ];

      for (const a of actors) {
        await client.request({
          op: 'actor.upsert',
          actor: { id: a.id, kind: 'worker', name: a.id, status: a.status, budgetCents: 100 },
        });
        if (a.terminal) {
          await assert.rejects(
            () =>
              client.request({
                op: 'inbox.post',
                message: {
                  targetActorId: a.id,
                  senderId: 'user',
                  kind: 'user_message',
                  payload: { text: `msg for ${a.id}` },
                },
              }),
            /FAILED_PRECONDITION|terminal actor/i,
          );
          await client.request({
            op: 'inbox.post',
            message: {
              targetActorId: a.id,
              senderId: 'user',
              kind: 'user_message',
              payload: { text: `audit msg for ${a.id}` },
              allowTerminal: true,
            } as unknown as Record<string, unknown>,
          });
        } else {
          await client.request({
            op: 'inbox.post',
            message: {
              targetActorId: a.id,
              senderId: 'user',
              kind: 'user_message',
              payload: { text: `msg for ${a.id}` },
            },
          });
        }

        const acq = await client.request<{ ok: boolean; reason?: string; status?: string }>({
          op: 'turn.acquire',
          actorId: a.id,
          turnId: `t-${a.id}`,
        });
        assert.equal(acq.ok, false, `expected ${a.id} (${a.status}) acquire to fail`);
        assert.equal(acq.reason, a.expectedReason);

        // External wakeup (timers) must also be suppressed
        const woke = server.scheduler.notifyExternalWakeup(a.id, { reason: 'timer' });
        assert.equal(woke, false, `external wakeup must be suppressed for ${a.id} (${a.status})`);

        // Status in SQLite must remain untouched
        const row = db.raw.prepare('SELECT status FROM actors WHERE id = ?').get(a.id) as {
          status: string;
        };
        assert.equal(row.status, a.status, `status for ${a.id} must remain ${a.status}`);
      }

      // Missing actor -> actor_not_found
      const missingAcq = await client.request<{ ok: boolean; reason?: string }>({
        op: 'turn.acquire',
        actorId: 'a-does-not-exist',
        turnId: 't-missing',
      });
      assert.equal(missingAcq.ok, false);
      assert.equal(missingAcq.reason, 'actor_not_found');

      // Zero wakeups emitted for any of the non-schedulable actors
      assert.equal(wakeups.length, 0, `expected 0 wakeups, got ${JSON.stringify(wakeups)}`);

      // boundary.commit must NEVER overwrite held back to idle/running
      await client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'a-held',
          actorStatus: 'idle',
          actualCostCents: 1,
        },
      });
      const heldAfterCommit = db.raw
        .prepare(`SELECT status FROM actors WHERE id = 'a-held'`)
        .get() as { status: string };
      assert.equal(heldAfterCommit.status, 'held');

      // boundary.commit on exited/killed/closed attempting transition to idle must be rejected
      await assert.rejects(
        () =>
          client.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'a-exited',
              actorStatus: 'idle',
            },
          }),
        /ACTOR_TERMINATED|Cannot transition terminated actor/i,
      );
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('actor.quarantine fatal=true immediately holds actor, logs kernel.actor.circuit_break, and actor.resume recovers cleanly', async () => {
    const dir = makeTmpDir('leaf-sched-quarantine-');
    const dbPath = path.join(dir, 'state.db');
    const sock = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const logs: Array<Record<string, unknown>> = [];
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      logStream: {
        write: (chunk: string) => {
          try {
            logs.push(JSON.parse(chunk.trim()) as Record<string, unknown>);
          } catch {
            // ignore
          }
        },
      },
    });
    await server.start();
    const client = new KernelClient(sock);
    await client.connect();

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'a-400', kind: 'worker', name: 'a-400', status: 'idle', budgetCents: 100 },
      });

      const qRes = await client.request<{
        actorId: string;
        status: string;
        quarantined: boolean;
        fatal: boolean;
      }>({
        op: 'actor.quarantine',
        actorId: 'a-400',
        reason: 'anthropic HTTP 400: invalid_request_error: incomplete tool history',
        fatal: true,
      });
      assert.equal(qRes.status, 'held');
      assert.equal(qRes.quarantined, true);
      assert.equal(qRes.fatal, true);

      // Persisted in SQLite as 'held'
      const rowHeld = db.raw.prepare(`SELECT status FROM actors WHERE id = 'a-400'`).get() as {
        status: string;
      };
      assert.equal(rowHeld.status, 'held');

      // Structured log emitted
      const cbLog = logs.find(
        (l) => l.event === 'kernel.actor.circuit_break' && l.actorId === 'a-400',
      );
      assert.ok(cbLog, 'expected kernel.actor.circuit_break structured log');
      assert.equal(cbLog.action, 'held');

      // Immediate turn.acquire rejected with actor_held
      const acqBlocked = await client.request<{ ok: boolean; reason?: string }>({
        op: 'turn.acquire',
        actorId: 'a-400',
        turnId: 't-blocked',
      });
      assert.equal(acqBlocked.ok, false);
      assert.equal(acqBlocked.reason, 'actor_held');

      // ctx resume (actor.resume) clears quarantine and restores idle
      const resumeRes = await client.request<{ status: string; previousStatus: string }>({
        op: 'actor.resume',
        actorId: 'a-400',
      });
      assert.equal(resumeRes.status, 'idle');
      assert.equal(resumeRes.previousStatus, 'held');

      const acqAfter = await client.request<{ ok: boolean }>({
        op: 'turn.acquire',
        actorId: 'a-400',
        turnId: 't-after-resume',
      });
      assert.equal(acqAfter.ok, true);
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('opens global provider circuit breaker after 5 provider_outage 5xx failures in 60s, blocking a 6th healthy actor, and recovers via resume or pause expiry', async () => {
    const dir = makeTmpDir('leaf-sched-global-cb-');
    const dbPath = path.join(dir, 'state.db');
    const sock = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const logs: Array<Record<string, unknown>> = [];
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      env: {
        ...process.env,
        LEAF_PROVIDER_CB_WINDOW_MS: '60000',
        LEAF_PROVIDER_CB_THRESHOLD: '5',
        LEAF_PROVIDER_CB_PAUSE_MS: '120',
      },
      logStream: {
        write: (chunk: string) => {
          try {
            logs.push(JSON.parse(chunk.trim()) as Record<string, unknown>);
          } catch {
            // ignore
          }
        },
      },
    });
    await server.start();
    const client = new KernelClient(sock);
    await client.connect();

    try {
      for (let i = 1; i <= 6; i += 1) {
        await client.request({
          op: 'actor.upsert',
          actor: {
            id: `actor-${i}`,
            kind: 'worker',
            name: `actor-${i}`,
            status: 'idle',
            budgetCents: 100,
          },
        });
      }

      // Report 4 provider_outage failures: circuit should NOT be open yet
      for (let i = 1; i <= 4; i += 1) {
        const res = await client.request<{ providerCircuitOpen: boolean; failuresInWindow: number }>({
          op: 'actor.quarantine',
          actorId: `actor-${i}`,
          reason: `anthropic HTTP 500: upstream failure ${i}`,
          fatal: false,
          backoffMs: 2000,
          countTowardsGlobalCb: true,
        });
        assert.equal(res.providerCircuitOpen, false);
        assert.equal(res.failuresInWindow, i);
      }

      // 6th healthy actor can still acquire before threshold (5)
      const acqBefore = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'actor-6',
        turnId: 't-before-cb',
      });
      assert.equal(acqBefore.ok, true);
      await client.request({ op: 'turn.release', actorId: 'actor-6', turnId: 't-before-cb', leaseEpoch: acqBefore.leaseEpoch });

      // 5th provider_outage failure trips global provider circuit breaker!
      const res5 = await client.request<{
        providerCircuitOpen: boolean;
        failuresInWindow: number;
        retryAfterMs: number;
      }>({
        op: 'actor.quarantine',
        actorId: 'actor-5',
        reason: 'anthropic HTTP 503: service_unavailable',
        fatal: false,
        backoffMs: 2000,
        faultDomain: 'provider_outage',
      });
      assert.equal(res5.providerCircuitOpen, true);
      assert.equal(res5.failuresInWindow, 5);
      assert.ok(res5.retryAfterMs > 0);

      // Structured log kernel.provider.circuit_open emitted
      const openLog = logs.find((l) => l.event === 'kernel.provider.circuit_open');
      assert.ok(openLog, 'expected kernel.provider.circuit_open log');
      assert.equal(openLog.failuresInWindow, 5);
      assert.equal(openLog.windowMs, 60000);
      assert.equal(openLog.pauseMs, 120);

      // 6th healthy actor is IMMEDIATELY blocked by provider_circuit_open!
      const acqBlocked = await client.request<{
        ok: boolean;
        reason?: string;
        retryAfterMs?: number;
      }>({
        op: 'turn.acquire',
        actorId: 'actor-6',
        turnId: 't-blocked-by-cb',
      });
      assert.equal(acqBlocked.ok, false);
      assert.equal(acqBlocked.reason, 'provider_circuit_open');
      assert.ok(typeof acqBlocked.retryAfterMs === 'number' && acqBlocked.retryAfterMs > 0);

      // After pause window (120ms) expires, 6th healthy actor automatically recovers
      await new Promise((r) => setTimeout(r, 150));
      const acqAfterPause = await client.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'actor-6',
        turnId: 't-after-pause',
      });
      assert.equal(acqAfterPause.ok, true);
      await client.request({ op: 'turn.release', actorId: 'actor-6', turnId: 't-after-pause', leaseEpoch: acqAfterPause.leaseEpoch });
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1: strictly excludes WORKTREE_REJECTED and local sandbox/validation/permission errors from global provider_circuit_open', async () => {
    const localReasons = [
      'WORKTREE_REJECTED: worktreeRoot is read-only and not writable: "/tmp/example-workspace/worktrees/del-sim-1"',
      'worktreeRoot is read-only and not writable: "/tmp/example-workspace/worktrees/del-sim-2"',
      'WORKTREE_REJECTED: Refusing read-only deployment path as worktreeRoot: "/opt/leaf/current"',
      'Write scope violation for "foo.ts" (root "/tmp/wt"): resolved path escapes worktree root',
      'delegate_sandbox_required: no ExecdClient/delegateExecutor configured',
      'execd_disconnected: ECONNREFUSED',
      'Failed to connect to leaf-execd at "/run/leaf/execd.sock": ECONNREFUSED',
      'INVALID_PARAMS: workDir must be a non-empty valid path',
      'SANDBOX_ERROR: bwrap: execvp failed',
      'ENOENT: no such file or directory, chdir /missing/workdir',
      'EACCES: permission denied, open /tmp/wt/file.txt',
      'UNAUTHORIZED: Invalid or missing execd auth token',
      'Tool "write" is forbidden when writeScope is empty (read-only)',
      'delegate_exit_code:1',
    ];
    for (const reason of localReasons) {
      assert.equal(classifyFaultDomain(reason), 'local_infra', `expected local_infra: ${reason}`);
      assert.equal(isLocalNonProviderFailureReason(reason), true, `expected local error: ${reason}`);
      assert.equal(isProviderCircuitBreakerReason(reason), false, `must not count toward provider CB: ${reason}`);
    }

    const accountAuthReasons = [
      'HTTP 429 rate_limit',
      'delegate_rate_limited_429',
      'HTTP 401 unauthorized',
      'HTTP 403 forbidden',
      'account_fatal: HTTP 403',
      'auth_error: invalid api key',
      'authentication_error: bad key',
      'permission_error: access denied',
      'resource_exhausted: quota_exceeded',
      'too_many_requests',
    ];
    for (const reason of accountAuthReasons) {
      assert.equal(classifyFaultDomain(reason), 'account_auth', `expected account_auth: ${reason}`);
      assert.equal(isProviderCircuitBreakerReason(reason), false, `account_auth must not trip global CB: ${reason}`);
    }

    const sessionClientReasons = [
      'anthropic HTTP 400: invalid_request_error',
      'client_400_non_retryable: incomplete_tool_history',
      'context_length: maximum context length exceeded',
      'model_404: model not found',
    ];
    for (const reason of sessionClientReasons) {
      assert.equal(classifyFaultDomain(reason), 'session_client', `expected session_client: ${reason}`);
      assert.equal(isProviderCircuitBreakerReason(reason), false, `session_client must not trip global CB: ${reason}`);
    }

    const providerReasons = [
      'anthropic HTTP 500: upstream failure',
      'HTTP 502 bad_gateway',
      'gemini HTTP 503: service_unavailable',
      'HTTP 504 gateway_timeout',
      'HTTP 529 overloaded',
      'provider_error: fetch failed',
      'ECONNRESET: socket hang up',
      'openai stream truncated: SSE stream ended before terminal event',
      'premature close',
    ];
    for (const reason of providerReasons) {
      assert.equal(classifyFaultDomain(reason), 'provider_outage', `expected provider_outage: ${reason}`);
      assert.equal(isLocalNonProviderFailureReason(reason), false, `must not be classified as local: ${reason}`);
      assert.equal(isProviderCircuitBreakerReason(reason), true, `expected genuine provider error: ${reason}`);
    }

    const dir = makeTmpDir('leaf-sched-local-cb-');
    const dbPath = path.join(dir, 'state.db');
    const sock = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const logs: Array<Record<string, unknown>> = [];
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      env: {
        ...process.env,
        LEAF_PROVIDER_CB_WINDOW_MS: '60000',
        LEAF_PROVIDER_CB_THRESHOLD: '3',
        LEAF_PROVIDER_CB_PAUSE_MS: '5000',
      },
      logStream: {
        write: (chunk: string) => {
          try {
            logs.push(JSON.parse(chunk.trim()) as Record<string, unknown>);
          } catch {
            // ignore
          }
        },
      },
    });
    await server.start();
    const client = new KernelClient(sock);
    await client.connect();

    try {
      for (const id of ['broken-del', 'healthy-1', 'healthy-2']) {
        await client.request({
          op: 'actor.upsert',
          actor: { id, kind: 'worker', name: id, status: 'idle', budgetCents: 100 },
        });
      }

      // Trigger far more than threshold (3) local WORKTREE_REJECTED / validation failures
      for (const reason of localReasons) {
        const qRes = await client.request<{ providerCircuitOpen: boolean; failuresInWindow: number }>({
          op: 'actor.quarantine',
          actorId: 'broken-del',
          reason,
          fatal: false,
          backoffMs: 500,
        });
        assert.equal(qRes.providerCircuitOpen, false, `local error tripped CB: ${reason}`);
        assert.equal(qRes.failuresInWindow, 0, `local error incremented failure window: ${reason}`);
      }

      // Healthy actors remain completely unblocked; broken-del is individually quarantined
      const acqHealthy = await client.request<{ ok: boolean; reason?: string; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'healthy-1',
        turnId: 't-healthy-1',
      });
      assert.equal(acqHealthy.ok, true);
      await client.request({
        op: 'turn.release',
        actorId: 'healthy-1',
        turnId: 't-healthy-1',
        leaseEpoch: acqHealthy.leaseEpoch,
      });

      const acqBroken = await client.request<{ ok: boolean; reason?: string }>({
        op: 'turn.acquire',
        actorId: 'broken-del',
        turnId: 't-broken-1',
      });
      assert.equal(acqBroken.ok, false);
      assert.equal(acqBroken.reason, 'actor_quarantined');
      assert.equal(logs.some((l) => l.event === 'kernel.provider.circuit_open'), false);

      // Genuine upstream provider failures still trip provider_circuit_open at threshold=3 when explicitly whitelisted
      for (let i = 1; i <= 2; i += 1) {
        const res = await client.request<{ providerCircuitOpen: boolean; failuresInWindow: number }>({
          op: 'actor.quarantine',
          actorId: 'broken-del',
          reason: `gemini HTTP 503: service_unavailable (${i})`,
          fatal: false,
          backoffMs: 500,
          countTowardsGlobalCb: true,
        });
        assert.equal(res.providerCircuitOpen, false);
        assert.equal(res.failuresInWindow, i);
      }
      const trip = await client.request<{ providerCircuitOpen: boolean; failuresInWindow: number }>({
        op: 'actor.quarantine',
        actorId: 'broken-del',
        reason: 'provider_error: fetch failed (ECONNRESET)',
        fatal: false,
        backoffMs: 500,
        faultDomain: 'provider_outage',
      });
      assert.equal(trip.providerCircuitOpen, true);
      assert.equal(trip.failuresInWindow, 3);

      const blockedHealthy = await client.request<{ ok: boolean; reason?: string }>({
        op: 'turn.acquire',
        actorId: 'healthy-2',
        turnId: 't-healthy-blocked',
      });
      assert.equal(blockedHealthy.ok, false);
      assert.equal(blockedHealthy.reason, 'provider_circuit_open');
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('guards running status across kernel restarts and unowned boundary commits', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-running-guard-'));
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const now = Date.now();
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, NULL, NULL, ?, 'gemini-4-neon', '.', -1, 0, ?)`,
      )
      .run('stale-worker', 'worker', 'stale-worker', 'running', now);

    const server = new KernelServer(db, { socketPath: sock, groupCommitMs: 1, walCheckpointIntervalMs: 0 });
    const client = new KernelClient(sock);
    try {
      await server.start();
      await client.connect();
      // 1. Startup recovery reverts stale worker 'running' -> 'idle' with sync_action
      const staleRow = db.raw.prepare(`SELECT status FROM actors WHERE id = 'stale-worker'`).get() as { status: string };
      const syncRows = db.raw
        .prepare(`SELECT entity_id, payload FROM sync_actions WHERE entity_type = 'actor' AND entity_id = 'stale-worker'`)
        .all() as Array<{ entity_id: string; payload: string }>;
      assert.equal(syncRows.length, 1);
      assert.equal((JSON.parse(syncRows[0]!.payload) as { status: string }).status, 'idle');

      // 2. Unowned boundary.commit(actorStatus='running') after kernel restart must NOT strand actor in 'running'
      await client.request({
        op: 'boundary.commit',
        boundary: { actorId: 'stale-worker', actorStatus: 'running', idempotencyKey: 'unowned-running-1' },
      });
      const afterUnowned = db.raw.prepare(`SELECT status FROM actors WHERE id = 'stale-worker'`).get() as { status: string };
      assert.equal(afterUnowned.status, 'idle');

      // 3. administrative turn.release heals a stale 'running' row when scheduler has no active turn
      db.raw.prepare(`UPDATE actors SET status = 'running' WHERE id = 'stale-worker'`).run();
      await client.request({ op: 'turn.release', actorId: 'stale-worker' });
      const healed = db.raw.prepare(`SELECT status FROM actors WHERE id = 'stale-worker'`).get() as { status: string };
      assert.equal(healed.status, 'idle');

    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('four-domain isolation: 10 consecutive local/client/account quarantines never trip global CB and recovery never holds unrelated healthy actors', async () => {
    const dir = makeTmpDir('leaf-i3510-fault-domains-');
    const dbPath = path.join(dir, 'state.db');
    const sock = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      env: {
        ...process.env,
        LEAF_PROVIDER_CB_WINDOW_MS: '60000',
        LEAF_PROVIDER_CB_THRESHOLD: '3',
        LEAF_PROVIDER_CB_PAUSE_MS: '80',
      },
      logStream: { write: () => {} },
    });
    await server.start();
    const client = new KernelClient(sock);
    await client.connect();

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'root-master', kind: 'root', name: 'Master', status: 'idle', budgetCents: 1000 },
      });
      for (const id of ['noisy-worker', 'outage-worker-1', 'outage-worker-2', 'outage-worker-3', 'healthy-worker']) {
        await client.request({
          op: 'actor.upsert',
          actor: { id, kind: 'worker', name: id, parentId: 'root-master', status: 'idle', budgetCents: 500 },
        });
      }

      const nonOutageReasons = [
        'WORKTREE_REJECTED: read-only worktree',
        'EACCES: permission denied',
        'HTTP 400 invalid_request_error',
        'HTTP 403 forbidden',
        'HTTP 429 rate_limit',
      ];

      // 10 consecutive quarantines per category (with countTowardsGlobalCb: true AND omitted) must NEVER trip global CB
      for (const reason of nonOutageReasons) {
        for (let i = 0; i < 10; i += 1) {
          const qRes = await client.request<{ providerCircuitOpen: boolean; failuresInWindow: number }>({
            op: 'actor.quarantine',
            actorId: 'noisy-worker',
            reason,
            fatal: false,
            backoffMs: 100,
            ...(i % 2 === 0 ? { countTowardsGlobalCb: true } : {}),
          });
          assert.equal(qRes.providerCircuitOpen, false, `must not trip CB for ${reason} (iter ${i})`);
          assert.equal(qRes.failuresInWindow, 0, `must not count failure for ${reason} (iter ${i})`);
        }
        // Healthy actor acquires turn 100% cleanly after every burst
        const acq = await client.request<{ ok: boolean; leaseEpoch?: number }>({
          op: 'turn.acquire',
          actorId: 'healthy-worker',
          turnId: `t-healthy-${reason.slice(0, 8)}`,
        });
        assert.equal(acq.ok, true, `healthy actor must remain schedulable after ${reason}`);
        await client.request({
          op: 'turn.release',
          actorId: 'healthy-worker',
          turnId: `t-healthy-${reason.slice(0, 8)}`,
          leaseEpoch: acq.leaseEpoch,
        });
      }

      // Safe-by-default whitelist: omitting both faultDomain and countTowardsGlobalCb even on HTTP 503 never trips CB
      for (let i = 0; i < 5; i += 1) {
        const omittedRes = await client.request<{ providerCircuitOpen: boolean; failuresInWindow: number }>({
          op: 'actor.quarantine',
          actorId: 'noisy-worker',
          reason: 'HTTP 503 service_unavailable',
          fatal: false,
          backoffMs: 100,
        });
        assert.equal(omittedRes.providerCircuitOpen, false);
        assert.equal(omittedRes.failuresInWindow, 0);
      }

      // Now trip genuine provider_outage CB with 3 outage workers
      for (const id of ['outage-worker-1', 'outage-worker-2', 'outage-worker-3']) {
        await client.request({
          op: 'actor.quarantine',
          actorId: id,
          reason: 'HTTP 503 service_unavailable',
          fatal: false,
          backoffMs: 60_000,
          faultDomain: 'provider_outage',
        });
      }

      // Unrelated healthy-worker attempts acquire while CB is open -> temporarily blocked by provider_circuit_open
      const duringOutage = await client.request<{ ok: boolean; reason?: string }>({
        op: 'turn.acquire',
        actorId: 'healthy-worker',
        turnId: 't-during-outage',
      });
      assert.equal(duringOutage.ok, false);
      assert.equal(duringOutage.reason, 'provider_circuit_open');

      // Wait for CB pause window (80ms) to expire and recovery to run
      await new Promise((r) => setTimeout(r, 150));

      // Unrelated healthy-worker MUST NOT be held and must acquire turns cleanly!
      const healthyRow = db.raw.prepare(`SELECT status FROM actors WHERE id = 'healthy-worker'`).get() as { status: string };
      assert.equal(healthyRow.status, 'idle', 'healthy actor must NOT be held on provider circuit recovery');
      const acqRecovered = await client.request<{ ok: boolean }>({
        op: 'turn.acquire',
        actorId: 'healthy-worker',
        turnId: 't-after-recovery',
      });
      assert.equal(acqRecovered.ok, true, 'healthy actor must acquire turns cleanly after recovery');

      // Outage workers that actually failed from provider_outage ARE held for Master review
      for (const id of ['outage-worker-1', 'outage-worker-2', 'outage-worker-3']) {
        const row = db.raw.prepare(`SELECT status FROM actors WHERE id = ?`).get(id) as { status: string };
        assert.equal(row.status, 'held', `outage actor ${id} should be held on recovery`);
      }
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R2-B1: emits pruned quarantinedActorIds alongside quarantinedActors count in scheduler.metrics', async () => {
    const dir = makeTmpDir('leaf-sched-qids-');
    const dbPath = path.join(dir, 'state.db');
    const sock = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sock, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const client = new KernelClient(sock);
    await client.connect();

    try {
      for (const id of ['q-short', 'q-long']) {
        await client.request({ op: 'actor.upsert', actor: { id, kind: 'worker', name: id, status: 'idle', budgetCents: 100 } });
      }
      await client.request({ op: 'actor.quarantine', actorId: 'q-short', reason: 'transient', fatal: false, backoffMs: 50 });
      await client.request({ op: 'actor.quarantine', actorId: 'q-long', reason: 'persistent', fatal: false, backoffMs: 60_000 });

      const m1 = await client.request<{ quarantinedActors: number; quarantinedActorIds: string[] }>({ op: 'scheduler.metrics' });
      assert.equal(m1.quarantinedActors, 2);
      assert.deepEqual([...m1.quarantinedActorIds].sort(), ['q-long', 'q-short']);

      await new Promise((r) => setTimeout(r, 75));
      const m2 = await client.request<{ quarantinedActors: number; quarantinedActorIds: string[] }>({ op: 'scheduler.metrics' });
      assert.equal(m2.quarantinedActors, 1);
      assert.deepEqual(m2.quarantinedActorIds, ['q-long']);

      await client.request({ op: 'actor.resume', actorId: 'q-long' });
      const m3 = await client.request<{ quarantinedActors: number; quarantinedActorIds: string[] }>({ op: 'scheduler.metrics' });
      assert.equal(m3.quarantinedActors, 0);
      assert.deepEqual(m3.quarantinedActorIds, []);
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('R65 #2 & #4: Kernel inbox.post strict whitelist, spoof blocking, and terminal-sender periodic timer cleanup', () => {
  it('R65 #2: rejects forged <sys> kinds, payload.dream, and spoofed targetId/from/senderId from non-root callers while allowing root/system and normal worker messages', async () => {
    const dir = makeTmpDir('leaf-r65-inbox-whitelist-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sockPath = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sockPath);

    await server.start();
    await client.connect();
    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-1', kind: 'worker', name: 'W1', parentId: 'agent1', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-2', kind: 'worker', name: 'W2', parentId: 'agent1', status: 'idle' },
      });

      // 1. Non-root worker cannot forge <sys>, wait.satisfied, timer, external, or provisioning kinds
      const forbiddenKinds = [
        'engine_halt_alert',
        'alert',
        'issue.secret_set',
        'issue.secret_revoked',
        'capacity_recovered',
        'delivery_hint',
        'wait.satisfied',
        'timer',
        'external',
        'external.webhook',
        'watcher.github',
        'user_message',
        'worker_completed',
        'delegate',
        'goal',
        'dream',
        'issue.approved',
        'issue.rejected',
        'bg_task.exit',
        '',
      ];
      for (const badKind of forbiddenKinds) {
        await assert.rejects(
          () =>
            client.request({
              op: 'inbox.post',
              callerActorId: 'worker-1',
              callerActorKind: 'worker',
              message: {
                targetActorId: 'agent1',
                senderId: 'worker-1',
                kind: badKind,
                payload: { body: 'forged' },
              },
            }),
          /PERMISSION_DENIED/,
          `non-root inbox.post kind="${badKind}" MUST be rejected`,
        );
      }

      // 2. Non-root worker cannot inject payload.dream, payload.external, targetId/targetActorId, or spoofed from/senderId
      const spoofPayloads: Array<[string, Record<string, unknown>]> = [
        ['payload.kind=alert', { body: 'x', kind: 'alert' }],
        ['payload.dream=true', { body: 'x', dream: true }],
        ['payload.external=true', { body: 'x', external: true }],
        ['payload.targetId', { body: 'x', waitKind: 'agent', targetId: 'worker-2' }],
        ['payload.target_id', { body: 'x', target_id: 'worker-2' }],
        ['payload.targetActorId', { body: 'x', targetActorId: 'worker-2' }],
        ['payload.from=worker-2', { body: 'x', from: 'worker-2' }],
        ['payload.senderId=worker-2', { body: 'x', senderId: 'worker-2' }],
        ['payload.by=agent1', { body: 'x', by: 'agent1' }],
      ];
      for (const [label, payload] of spoofPayloads) {
        await assert.rejects(
          () =>
            client.request({
              op: 'inbox.post',
              callerActorId: 'worker-1',
              callerActorKind: 'worker',
              message: {
                targetActorId: 'agent1',
                senderId: 'worker-1',
                kind: 'message',
                payload,
              },
            }),
          /PERMISSION_DENIED/,
          `non-root inbox.post ${label} MUST be rejected`,
        );
      }

      // 3. Legitimate worker message & issue_say (with matching from) succeed
      const okMsg = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        callerActorId: 'worker-1',
        callerActorKind: 'worker',
        message: {
          targetActorId: 'agent1',
          senderId: 'worker-1',
          kind: 'message',
          payload: { body: 'verified worker report', from: 'worker-1' },
        },
      });
      assert.ok(okMsg.inboxSeq > 0);

      const okIssueSay = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        callerActorId: 'worker-1',
        callerActorKind: 'worker',
        message: {
          targetActorId: 'agent1',
          senderId: 'worker-1',
          kind: 'issue_say',
          payload: { text: 'progress note', from: 'worker-1' },
        },
      });
      assert.ok(okIssueSay.inboxSeq > 0);

      // 4. Trusted system caller (no callerActorId) and root caller can still post system kinds
      const sysAlert = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'harness',
          kind: 'engine_halt_alert',
          payload: { errorCode: 'account_fatal', text: 'real fatal alert' },
        },
      });
      assert.ok(sysAlert.inboxSeq > 0);

      const rootDream = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        callerActorId: 'agent1',
        callerActorKind: 'root',
        message: {
          targetActorId: 'worker-1',
          senderId: 'agent1',
          kind: 'dream',
          payload: { dream: true, text: 'curate memory' },
        },
      });
      assert.ok(rootDream.inboxSeq > 0);
    } finally {
      await client.close();
      await server.close();
      db.close();
    }
  });

  it('R65 #4: forbids non-root periodic inbox timers targeting root/other actors while allowing self-periodic and one-shot parent timers', async () => {
    const dir = makeTmpDir('leaf-r65-periodic-post-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sockPath = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    server.timers.setMinPeriodMs(60_000);
    const client = new KernelClient(sockPath);

    await server.start();
    await client.connect();
    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-1', kind: 'worker', name: 'W1', parentId: 'agent1', status: 'idle' },
      });

      for (const when of ['every 1m', 'every 10m', '09:00 every 1d']) {
        await assert.rejects(
          () =>
            client.request({
              op: 'inbox.post',
              callerActorId: 'worker-1',
              callerActorKind: 'worker',
              message: {
                targetActorId: 'agent1',
                senderId: 'worker-1',
                kind: 'message',
                payload: { body: 'infinite wakeup bomb', when },
              },
            }),
          /PERMISSION_DENIED/,
          `non-root periodic when="${when}" targeting root MUST be rejected`,
        );
      }

      // Self-periodic timer is allowed
      const selfRes = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        callerActorId: 'worker-1',
        callerActorKind: 'worker',
        message: {
          targetActorId: 'worker-1',
          senderId: 'worker-1',
          kind: 'message',
          payload: { body: 'self periodic', when: 'every 1m' },
        },
      });
      assert.ok(selfRes.inboxSeq > 0);

      // One-shot delayed message to parent is allowed
      const onceRes = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        callerActorId: 'worker-1',
        callerActorKind: 'worker',
        message: {
          targetActorId: 'agent1',
          senderId: 'worker-1',
          kind: 'message',
          payload: { body: 'one-shot reminder', when: '5m' },
        },
      });
      assert.ok(onceRes.inboxSeq > 0);
    } finally {
      await client.close();
      await server.close();
      db.close();
    }
  });

  it('R65 #4: TimerScheduler invalidates and cleans up periodic timers when sender_id is killed/closed/exited (on actor exit, on fire/rearm, and on restart hydration)', async () => {
    const dir = makeTmpDir('leaf-r65-terminal-sender-timers-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');

    // Phase 1: live actor.kill immediately cancels cross-actor periodic timer & prevents wakeups/rearm
    const db1 = openKernelDb(dbPath);
    const server1 = new KernelServer(db1, {
      socketPath: sockPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    server1.timers.setMinPeriodMs(40);
    const client1 = new KernelClient(sockPath);
    const wakeups1: WakeupEvent[] = [];
    server1.scheduler.onWakeup((ev) => wakeups1.push(ev));

    await server1.start();
    await client1.connect();
    try {
      await client1.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      await client1.request({
        op: 'actor.upsert',
        actor: { id: 'worker-killed', kind: 'worker', name: 'WK', parentId: 'agent1', status: 'idle' },
      });
      await client1.request({
        op: 'actor.upsert',
        actor: { id: 'worker-closed', kind: 'worker', name: 'WC', parentId: 'agent1', status: 'idle' },
      });
      await client1.request({
        op: 'actor.upsert',
        actor: { id: 'worker-exited', kind: 'worker', name: 'WE', parentId: 'agent1', status: 'idle' },
      });

      // Seed a legacy cross-actor periodic timer (simulating pre-fix row) from worker-killed -> agent1
      const resKilled = await client1.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'worker-killed',
          kind: 'message',
          payload: { body: 'orphan bomb 1', when: 'every 60ms' },
        },
      });
      // Kill worker-killed BEFORE timer fires -> onActorExited must immediately cancel & drain it
      await client1.request({
        op: 'actor.kill',
        actorId: 'worker-killed',
        reason: 'done',
      });

      const rowKilled = db1.raw
        .prepare('SELECT drained_at, payload FROM inbox WHERE seq = ?')
        .get(resKilled.inboxSeq) as { drained_at: number | null; payload: string };
      assert.ok(rowKilled.drained_at !== null, 'killed sender periodic timer must be drained immediately');
      const parsedKilled = JSON.parse(rowKilled.payload) as Record<string, unknown>;
      assert.equal(parsedKilled.cancelled, true);
      assert.equal(parsedKilled.cancelledReason, 'sender_terminal');

      // Seed a periodic timer from worker-closed -> agent1, then mark worker-closed directly in DB
      // (bypassing onActorExited) to test the fire/rearm guard inside deliverDueInboxRow / armInboxTimerInternal.
      const resClosed = await client1.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'worker-closed',
          kind: 'message',
          payload: { body: 'orphan bomb 2', when: 'every 50ms' },
        },
      });
      db1.raw.prepare(`UPDATE actors SET status = 'closed' WHERE id = 'worker-closed'`).run();

      await waitFor(() => {
        const row = db1.raw
          .prepare('SELECT drained_at, payload FROM inbox WHERE seq = ?')
          .get(resClosed.inboxSeq) as { drained_at: number | null; payload: string } | undefined;
        return Boolean(row && row.drained_at !== null);
      }, 2000);

      // Wait an extra period to confirm zero rearm rows and zero wakeups for agent1 from either dead worker
      await new Promise((r) => setTimeout(r, 150));
      const rowsClosed = db1.raw
        .prepare(`SELECT seq, drained_at, payload FROM inbox WHERE sender_id = 'worker-closed' ORDER BY seq ASC`)
        .all() as Array<{ seq: number; drained_at: number | null; payload: string }>;
      assert.equal(rowsClosed.length, 1, 'terminal-sender periodic timer must NOT rearm');
      assert.equal(JSON.parse(rowsClosed[0]!.payload).cancelledReason, 'sender_terminal');
      assert.equal(
        wakeups1.filter((w) => w.actorId === 'agent1').length,
        0,
        'dead worker periodic timers must NEVER wake root',
      );

      // Also verify a live self-periodic timer on root still fires and rearms normally
      const selfRes = await client1.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'agent1',
          kind: 'message',
          payload: { body: 'root self heartbeat', when: 'every 60ms' },
        },
      });
      await waitFor(() => {
        const count = db1.raw
          .prepare(`SELECT COUNT(*) AS n FROM inbox WHERE sender_id = 'agent1' AND target_actor_id = 'agent1'`)
          .get() as { n: number };
        return Number(count.n) >= 2;
      }, 2000);
      assert.ok(selfRes.inboxSeq > 0);
    } finally {
      await client1.close();
      await server1.close();
      db1.close();
    }

    // Phase 2: Restart hydration cancels orphaned worker-targeted periodic row from an exited worker,
    // while preserving root-targeted periodic timers created by a cleanly exited worker.
    const dbSeed = openKernelDb(dbPath);
    const now = Date.now();
    dbSeed.raw
      .prepare(
        `INSERT OR IGNORE INTO actors (id, kind, name, parent_id, status, updated_at)
         VALUES ('worker-target', 'worker', 'WT', 'agent1', 'idle', ?)`,
      )
      .run(now);
    dbSeed.raw.prepare(`UPDATE actors SET status = 'exited' WHERE id = 'worker-exited'`).run();
    const ins = dbSeed.raw
      .prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, drained_at, console_seen_at, delivered_at, created_at)
         VALUES ('worker-target', 'worker-exited', 'message', NULL, ?, 'now', ?, NULL, NULL, NULL, NULL, ?)`,
      )
      .run(
        JSON.stringify({
          body: 'orphan bomb 3 across restart',
          when: 'every 60ms',
          _schedule: { kind: 'periodic', everyMs: 60, raw: 'every 60ms' },
        }),
        now + 50,
        now,
      );
    const exitedSeq = Number(ins.lastInsertRowid);
    dbSeed.close();

    const db2 = openKernelDb(dbPath);
    const server2 = new KernelServer(db2, {
      socketPath: sockPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    server2.timers.setMinPeriodMs(40);
    const wakeups2: WakeupEvent[] = [];
    server2.scheduler.onWakeup((ev) => wakeups2.push(ev));

    await server2.start();
    try {
      await waitFor(() => {
        const row = db2.raw
          .prepare('SELECT drained_at, payload FROM inbox WHERE seq = ?')
          .get(exitedSeq) as { drained_at: number | null; payload: string } | undefined;
        return Boolean(row && row.drained_at !== null);
      }, 2000);

      const rowExited = db2.raw
        .prepare('SELECT drained_at, payload FROM inbox WHERE seq = ?')
        .get(exitedSeq) as { drained_at: number | null; payload: string };
      assert.equal(JSON.parse(rowExited.payload).cancelledReason, 'sender_terminal');
      assert.equal(
        wakeups2.filter((w) => w.inboxSeq === exitedSeq).length,
        0,
        'hydrated orphaned periodic timer must not wake target worker',
      );
    } finally {
      await server2.close();
      db2.close();
    }
  });
});

{
  function makeServer() {
    const db = openKernelDb(':memory:');
    const server = new KernelServer(db, {
      socketPath: ':memory:',
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    return { db, server };
  }

  describe('R71 #3: issue.revisit scan pagination prevents halted-engine starvation', () => {
    it('wakes healthy codex P2 doing issue past 50 due P1 doing issues on halted agy engine, then wakes agy after resume', async () => {
      const { db, server } = makeServer();
      try {
        const now = 1_760_000_000_000;
        const dueAt = now + 10_000;

        await server.handleRequest({
          op: 'actor.upsert',
          actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'delegate:codex' },
        });
        await server.handleRequest({
          op: 'actor.upsert',
          actor: {
            id: 'w-agy',
            kind: 'worker',
            name: 'AgyWorker',
            parentId: 'agent1',
            status: 'idle',
            model: 'delegate:agy',
          },
        });

        const insIssue = db.raw.prepare(
          `INSERT INTO issues (id, num, title, status, priority, assignee_id, created_by, participants, defer_until, meta, created_at, updated_at)
           VALUES (?, ?, ?, 'doing', ?, ?, 'agent1', '[]', ?, '{}', ?, ?)`,
        );
        db.inTransaction(() => {
          for (let i = 1; i <= 50; i += 1) {
            insIssue.run(`I${i}`, i, `Halted Agy P1 #${i}`, 1, 'w-agy', dueAt, now, now);
          }
          insIssue.run('I51', 51, 'Healthy Codex P2 #51', 2, 'agent1', dueAt, now, now);
        });

        await server.handleRequest({
          op: 'engine.halt',
          engine: 'pool:agy',
          reason: 'test_halt_agy',
          errorCode: 'TEST_HALT',
        });

        const sweepAt = now + 20_000;
        assert.equal(server.scheduler.checkActorSchedulable('w-agy', sweepAt)?.reason, 'engine_halted_fatal');
        assert.equal(server.scheduler.checkActorSchedulable('agent1', sweepAt), null);

        // Healthy codex P2 issue MUST wake immediately on the first sweep despite 50 due P1 agy issues ahead of it.
        const s1 = await server.timers.sweepIdleProjects(sweepAt);
        assert.deepEqual(s1.revisitedIssues, ['I51']);

        const codexInbox = (
          db.raw
            .prepare(`SELECT kind, ref_id, read_urgency FROM inbox WHERE target_actor_id = 'agent1'`)
            .all() as Array<{ kind: string; ref_id: string; read_urgency: string }>
        ).map((row) => ({ ...row }));
        assert.deepEqual(codexInbox, [{ kind: 'issue.revisit', ref_id: 'I51', read_urgency: 'now' }]);

        const i51Row = db.raw.prepare(`SELECT defer_until FROM issues WHERE id = 'I51'`).get() as {
          defer_until: number | null;
        };
        assert.equal(i51Row.defer_until, null);

        // Halted agy issues must remain deferred with no spurious revisit messages.
        const agyInboxCount = db.raw
          .prepare(`SELECT COUNT(*) AS cnt FROM inbox WHERE target_actor_id = 'w-agy'`)
          .get() as { cnt: number };
        assert.equal(agyInboxCount.cnt, 0);
        const agyStillDeferred = db.raw
          .prepare(`SELECT COUNT(*) AS cnt FROM issues WHERE assignee_id = 'w-agy' AND defer_until = ?`)
          .get(dueAt) as { cnt: number };
        assert.equal(agyStillDeferred.cnt, 50);

        // Second sweep while agy is still halted must not re-fire I51.
        const s2 = await server.timers.sweepIdleProjects(now + 60_000);
        assert.deepEqual(s2.revisitedIssues, []);

        // Once agy is reset/resumed, its 50 deferred issues wake cleanly.
        await server.handleRequest({
          op: 'engine.reset',
          engine: 'pool:agy',
        });
        const s3 = await server.timers.sweepIdleProjects(now + 70_000);
        assert.equal(s3.revisitedIssues.length, 50);
      } finally {
        await server.close();
        db.close();
      }
    });

    it('bounds wakeups to 50 per sweep while scanning past >100 halted issues and null-assignee fallback issues', async () => {
      const { db, server } = makeServer();
      try {
        const now = 1_760_000_000_000;
        const dueAt = now + 5_000;

        await server.handleRequest({
          op: 'actor.upsert',
          actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'delegate:codex' },
        });
        await server.handleRequest({
          op: 'actor.upsert',
          actor: {
            id: 'w-agy',
            kind: 'worker',
            name: 'AgyWorker',
            parentId: 'agent1',
            status: 'idle',
            model: 'delegate:agy',
          },
        });
        await server.handleRequest({
          op: 'actor.upsert',
          actor: {
            id: 'w-agy-creator',
            kind: 'worker',
            name: 'AgyCreator',
            parentId: 'agent1',
            status: 'idle',
            model: 'delegate:agy',
          },
        });

        const insIssue = db.raw.prepare(
          `INSERT INTO issues (id, num, title, status, priority, assignee_id, created_by, participants, defer_until, meta, created_at, updated_at)
           VALUES (?, ?, ?, 'doing', ?, ?, ?, '[]', ?, '{}', ?, ?)`,
        );
        let num = 1;
        db.inTransaction(() => {
          // 120 due P1 issues directly assigned to halted w-agy
          for (let i = 0; i < 120; i += 1, num += 1) {
            insIssue.run(`I-w-${num}`, num, `Halted worker #${num}`, 1, 'w-agy', 'agent1', dueAt, now, now);
          }
          // 55 due P1 issues with NULL assignee falling back via created_by to halted w-agy-creator
          for (let i = 0; i < 55; i += 1, num += 1) {
            insIssue.run(`I-c-${num}`, num, `Halted creator fallback #${num}`, 1, null, 'w-agy-creator', dueAt, now, now);
          }
          // 60 due P2 issues assigned to healthy codex agent1
          for (let i = 0; i < 60; i += 1, num += 1) {
            insIssue.run(`I-ok-${num}`, num, `Healthy codex #${num}`, 2, 'agent1', 'agent1', dueAt, now, now);
          }
        });

        await server.handleRequest({
          op: 'engine.halt',
          engine: 'pool:agy',
          reason: 'test_halt_agy',
          errorCode: 'TEST_HALT',
        });

        const s1 = await server.timers.sweepIdleProjects(now + 10_000);
        assert.equal(s1.revisitedIssues.length, 50);
        assert.ok(s1.revisitedIssues.every((id) => id.startsWith('I-ok-')));

        const s2 = await server.timers.sweepIdleProjects(now + 20_000);
        assert.equal(s2.revisitedIssues.length, 10);
        assert.ok(s2.revisitedIssues.every((id) => id.startsWith('I-ok-')));

        const s3 = await server.timers.sweepIdleProjects(now + 30_000);
        assert.deepEqual(s3.revisitedIssues, []);
      } finally {
        await server.close();
        db.close();
      }
    });

    it('wakes due legacy parked revisitAt issue past >50 halted and future-revisitAt parked issues', async () => {
      const { db, server } = makeServer();
      try {
        const now = 1_760_000_000_000;
        const dueAt = now - 1_000;
        const futureAt = now + 3_600_000;

        await server.handleRequest({
          op: 'actor.upsert',
          actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'delegate:codex' },
        });
        await server.handleRequest({
          op: 'actor.upsert',
          actor: {
            id: 'w-agy',
            kind: 'worker',
            name: 'AgyWorker',
            parentId: 'agent1',
            status: 'idle',
            model: 'delegate:agy',
          },
        });

        const insIssue = db.raw.prepare(
          `INSERT INTO issues (id, num, title, status, priority, assignee_id, created_by, participants, defer_until, meta, created_at, updated_at)
           VALUES (?, ?, ?, 'todo', ?, ?, 'agent1', '[]', NULL, ?, ?, ?)`,
        );
        let num = 1;
        db.inTransaction(() => {
          for (let i = 0; i < 55; i += 1, num += 1) {
            insIssue.run(
              `I-park-agy-${num}`,
              num,
              `Halted parked #${num}`,
              1,
              'w-agy',
              JSON.stringify({ stage: 'parked', revisitAt: dueAt }),
              now - 10_000,
              now - 10_000,
            );
          }
          for (let i = 0; i < 55; i += 1, num += 1) {
            insIssue.run(
              `I-park-future-${num}`,
              num,
              `Future parked #${num}`,
              1,
              'agent1',
              JSON.stringify({ stage: 'parked', revisitAt: futureAt }),
              now - 10_000,
              now - 10_000,
            );
          }
          insIssue.run(
            'I-park-due-ok',
            num,
            'Healthy due parked',
            2,
            'agent1',
            JSON.stringify({ stage: 'parked', revisitAt: dueAt }),
            now - 5_000,
            now - 5_000,
          );
        });

        await server.handleRequest({
          op: 'engine.halt',
          engine: 'pool:agy',
          reason: 'test_halt_agy',
          errorCode: 'TEST_HALT',
        });

        const s1 = await server.timers.sweepIdleProjects(now);
        assert.deepEqual(s1.revisitedIssues, ['I-park-due-ok']);

        const row = db.raw.prepare(`SELECT meta FROM issues WHERE id = 'I-park-due-ok'`).get() as { meta: string };
        assert.equal(JSON.parse(row.meta).stage, 'todo');

        const inbox = (
          db.raw
            .prepare(`SELECT kind, ref_id FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'issue.revisit'`)
            .all() as Array<{ kind: string; ref_id: string }>
        ).map((r) => ({ ...r }));
        assert.deepEqual(inbox, [{ kind: 'issue.revisit', ref_id: 'I-park-due-ok' }]);
      } finally {
        await server.close();
        db.close();
      }
    });
  });
}
