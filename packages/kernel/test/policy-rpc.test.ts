import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createWorkerCapabilityProxy, resolveAllowedKernelOps } from '../../execd/src/capability/index.ts';
import {
  PLATFORM_ALLOWED_KERNEL_OPS,
  ROOT_ALLOWED_KERNEL_OPS,
  sanitizeWorkerKernelRequest,
  WORKER_ALLOWED_KERNEL_OPS,
} from '../../execd/src/index.ts';
import type { PolicyDiffResult, PolicySnapshot } from '../../platform/src/index.ts';
import { queryOwnerLeftRail, ReadOnlyStoreContext } from '../../store/src/index.ts';
import {
  KernelClient,
  KernelServer,
  mintRootToken,
  openKernelDb,
  putTrace,
  readTraceText,
} from '../src/index.ts';
import { makeTmpDir, waitFor } from './helpers.ts';
import { sendRawRpc } from './helpers/kernel.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function setupKernelWithActors(secret: string | null = 'test-root-secret-0123456789abcdef') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-policy-rpc-'));
  const dbPath = path.join(dir, 'state.db');
  const sockPath = path.join(dir, 'kernel.sock');
  const logs: string[] = [];

  const db = openKernelDb(dbPath);
  const server = new KernelServer(db, {
    socketPath: sockPath,
    rootTokenSecret: secret,
    env: {},
    logStream: { write: (chunk) => logs.push(chunk) },
  });
  await server.start();

  const client = new KernelClient(sockPath);
  await client.connect();

  cleanups.push(async () => {
    await client.close();
    await server.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await client.request({
    op: 'actor.upsert',
    actor: { id: 'root-main', kind: 'root', name: 'Master', status: 'idle' },
  });
  // Seed a legacy `kind='project'` row directly via SQLite to verify policy.* still rejects historical project actors fail-closed
  db.raw
    .prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, budget_cents, spent_cents, updated_at)
       VALUES ('proj-alpha', 'worker', 'Alpha', 'root-main', 'proj-alpha', 'closed', -1, 0, ?)`,
    )
    .run(Date.now());
  await client.request({
    op: 'actor.upsert',
    actor: {
      id: 'worker-1',
      kind: 'worker',
      name: 'Worker 1',
      parentId: 'root-main',
      status: 'idle',
    },
  });

  return { dir, db, server, client, logs, secret };
}

describe('Kernel policy RPC (policy.get / policy.set / policy.diff) and root-only auth', () => {
  it('places policy.get / policy.set / policy.diff strictly in ROOT_ALLOWED_KERNEL_OPS only', () => {
    for (const op of ['policy.get', 'policy.set', 'policy.diff']) {
      assert.equal(ROOT_ALLOWED_KERNEL_OPS.has(op), true, `${op} must be in ROOT_ALLOWED_KERNEL_OPS`);
      assert.equal(PLATFORM_ALLOWED_KERNEL_OPS.has(op), false, `${op} must NOT be in PLATFORM_ALLOWED_KERNEL_OPS`);
      assert.equal(WORKER_ALLOWED_KERNEL_OPS.has(op), false, `${op} must NOT be in WORKER_ALLOWED_KERNEL_OPS`);

      const workerDeny = sanitizeWorkerKernelRequest(
        { op, path: 'compactAtTokens', value: 100_000 },
        { actorId: 'worker-1', parentId: 'proj-alpha', actorKind: 'worker' },
        WORKER_ALLOWED_KERNEL_OPS,
      );
      assert.equal(workerDeny.ok, false);

      const projectDeny = sanitizeWorkerKernelRequest(
        { op, path: 'compactAtTokens', value: 100_000 },
        { actorId: 'proj-alpha', parentId: 'root-main', actorKind: 'project' },
        PLATFORM_ALLOWED_KERNEL_OPS,
      );
      assert.equal(projectDeny.ok, false);

      const rootAllow = sanitizeWorkerKernelRequest(
        { op, path: 'compactAtTokens', value: 100_000 },
        { actorId: 'root-main', parentId: null, actorKind: 'root' },
        ROOT_ALLOWED_KERNEL_OPS,
      );
      assert.equal(rootAllow.ok, true);
    }
  });

  it('rejects worker, project, missing/invalid/expired/spoofed HMAC tokens fail-closed', async () => {
    const secret = 'test-policy-hmac-secret-9999';
    const { client } = await setupKernelWithActors(secret);

    const workerToken = mintRootToken('worker-1', secret);
    const projectToken = mintRootToken('proj-alpha', secret);
    const rootToken = mintRootToken('root-main', secret);
    const forgedToken = `${rootToken.slice(0, -4)}dead`;
    const expiredToken = mintRootToken('root-main', secret, { nowMs: Date.now() - 60_000, ttlMs: 1_000 });

    // Worker actor rejected even with valid HMAC token
    await assert.rejects(
      () =>
        client.request({
          op: 'policy.set',
          actorId: 'worker-1',
          rootToken: workerToken,
          path: 'compactAtTokens',
          value: 120_000,
        }),
      /worker_forbidden|FORBIDDEN/i,
    );

    // Project actor rejected even with valid HMAC token
    await assert.rejects(
      () =>
        client.request({
          op: 'policy.set',
          actorId: 'proj-alpha',
          rootToken: projectToken,
          path: 'compactAtTokens',
          value: 120_000,
        }),
      /project_actor_forbidden|FORBIDDEN/i,
    );

    // Missing token rejected
    await assert.rejects(
      () =>
        client.request({
          op: 'policy.set',
          actorId: 'root-main',
          path: 'compactAtTokens',
          value: 120_000,
        }),
      /missing_root_token/i,
    );

    // Forged signature rejected
    await assert.rejects(
      () =>
        client.request({
          op: 'policy.set',
          actorId: 'root-main',
          rootToken: forgedToken,
          path: 'compactAtTokens',
          value: 120_000,
        }),
      /invalid_root_token_signature/i,
    );

    // Expired token rejected
    await assert.rejects(
      () =>
        client.request({
          op: 'policy.set',
          actorId: 'root-main',
          rootToken: expiredToken,
          path: 'compactAtTokens',
          value: 120_000,
        }),
      /expired_root_token/i,
    );

    // Claimed actorId mismatch against token actorId rejected
    await assert.rejects(
      () =>
        client.request({
          op: 'policy.set',
          actorId: 'root-main',
          rootToken: projectToken,
          path: 'compactAtTokens',
          value: 120_000,
        }),
      /actor_id_mismatch/i,
    );

    // Also fail-closed when rootTokenSecret is unconfigured
    const unconfigured = await setupKernelWithActors(null);
    await assert.rejects(
      () =>
        unconfigured.client.request({
          op: 'policy.set',
          actorId: 'root-main',
          rootToken,
          path: 'compactAtTokens',
          value: 120_000,
        }),
      /root_token_secret_unconfigured/i,
    );
  });

  it('supports end-to-end policy.get, policy.diff, policy.set with CAS, secret-guard, and Kernel hot-reload hooks', async () => {
    const secret = 'test-policy-e2e-secret';
    const { dir, server, client } = await setupKernelWithActors(secret);
    const rootToken = mintRootToken('root-main', secret);

    const initial = await client.request<PolicySnapshot>({
      op: 'policy.get',
      actorId: 'root-main',
      rootToken,
    });
    assert.equal(initial.exists, false);
    assert.equal(initial.revision, 0);
    assert.equal(initial.path, path.join(dir, 'policy.json'));

    const diff1 = await client.request<PolicyDiffResult>({
      op: 'policy.diff',
      actorId: 'root-main',
      rootToken,
      patch: {
        compactAtTokens: 160_000,
        dreamEveryCompacts: 7,
        defaultModel: 'openai/gpt-5',
        modelMap: { 'legacy/*': 'anthropic/claude-sonnet' },
      },
    });
    assert.equal(diff1.revision, 0);
    assert.equal(diff1.changes.length, 3);

    // Reject secret in policy.set
    await assert.rejects(
      () =>
        client.request({
          op: 'policy.set',
          actorId: 'root-main',
          rootToken,
          path: 'defaultModel',
          value: 'sk-ant-' + 'api03-1234567890abcdef',
        }),
      /Secret pattern/i,
    );

    // Commit valid policy via policy.set
    const set1 = await client.request<PolicySnapshot & { changes: PolicyDiffResult['changes'] }>({
      op: 'policy.set',
      actorId: 'root-main',
      rootToken,
      expectedRevision: 0,
      patch: {
        compactAtTokens: 160_000,
        dreamEveryCompacts: 7,
        defaultModel: 'openai/gpt-5',
        modelMap: { 'legacy/*': 'anthropic/claude-sonnet' },
      },
    });
    assert.equal(set1.revision, 1);
    assert.equal(set1.updatedBy, 'root-main');
    assert.equal(fs.existsSync(path.join(dir, 'policy.json')), true);

    // CAS mismatch rejected
    await assert.rejects(
      () =>
        client.request({
          op: 'policy.set',
          actorId: 'root-main',
          rootToken,
          expectedRevision: 0,
          path: 'compactAtTokens',
          value: 140_000,
        }),
      /revision conflict/i,
    );

    // policy.get ignores the retired Dream cadence while preserving active settings
    const get1 = await client.request<PolicySnapshot>({
      op: 'policy.get',
      actorId: 'root-main',
      rootToken,
    });
    assert.equal(get1.policy.compactAtTokens, 160_000);
    assert.equal(get1.policy.dreamEveryCompacts, undefined);
    assert.equal(get1.policy.defaultModel, 'openai/gpt-5');
    assert.deepEqual(get1.policy.modelMap, { 'legacy/*': 'anthropic/claude-sonnet' });
    assert.equal(set1.changes.length, 3);

    // Compact commit never schedules the retired Dream worker
    const compactRes = await client.request<{ dreamEvery: number; dreamTriggered: boolean }>({
      op: 'compact.commit',
      compact: {
        actorId: 'root-main',
        notes: [{ content: 'compacted summary', sources: [] }],
      },
    });
    assert.equal(compactRes.dreamEvery, 0);
    assert.equal(compactRes.dreamTriggered, false);

    // TurnScheduler resolves defaultModel & modelMap via PolicyStore for engine halts
    await client.request({
      op: 'engine.halt',
      engine: 'api:openai',
      reason: 'quota_exhausted',
    });
    const acquireRes = await client.request<{ ok: boolean; reason?: string }>({
      op: 'turn.acquire',
      actorId: 'root-main',
      turnId: 'turn-1',
    });
    assert.equal(acquireRes.ok, false);
    assert.equal(acquireRes.reason, 'engine_halted_fatal');

    // Unset field via policy.set
    const unsetRes = await client.request<PolicySnapshot>({
      op: 'policy.set',
      actorId: 'root-main',
      rootToken,
      expectedRevision: 1,
      path: 'dreamEveryCompacts',
      unset: true,
    });
    assert.equal(unsetRes.revision, 2);
    assert.equal(unsetRes.policy.dreamEveryCompacts, undefined);
    const compactAfterUnset = await client.request<{ dreamEvery: number }>({
      op: 'compact.commit',
      compact: {
        actorId: 'root-main',
        notes: [{ content: 'compacted summary 2', sources: ['note:compact-1'] }],
      },
    });
    assert.equal(compactAfterUnset.dreamEvery, 0);
  });
});

describe('Kernel P2 security, governance, timer lifecycle, and handoff hardening', () => {
  const tempDirs: string[] = [];

  async function startTestKernel(
    prefix: string,
    opts?: { minPeriodMs?: number; errorRetryMs?: number },
  ) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      groupCommitMs: 1,
    });
    if (opts?.minPeriodMs !== undefined) kernel.timers.setMinPeriodMs(opts.minPeriodMs);
    if (opts?.errorRetryMs !== undefined) kernel.timers.setErrorRetryMs(opts.errorRetryMs);
    await kernel.start();
    const client = new KernelClient(socketPath);
    await client.connect();
    await client.request({
      op: 'actor.upsert',
      actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
    });
    await client.request({
      op: 'actor.upsert',
      actor: { id: 'worker-1', kind: 'worker', name: 'W1', parentId: 'agent1', status: 'idle' },
    });
    return {
      dir,
      dbPath,
      tracesDir,
      db,
      kernel,
      client,
      close: async () => {
        await client.close();
        await kernel.close();
        db.close();
      },
    };
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects caller-supplied payload._schedule (object & JSON string), enforces MIN_PERIODIC_INTERVAL_MS & condition validation, and refuses < minPeriodMs periodic rearm in TimerScheduler', async () => {
    const env = await startTestKernel('leaf-i3805-sched-');
    try {
      const now = Date.now();

      // 1. Non-root worker injecting 1ms periodic _schedule (object payload) -> PERMISSION_DENIED
      await assert.rejects(
        () =>
          env.client.request({
            op: 'inbox.post',
            callerActorId: 'worker-1',
            message: {
              targetActorId: 'worker-1',
              senderId: 'worker-1',
              kind: 'message',
              deliverAt: now + 10,
              payload: {
                text: '1ms infinite loop DoS',
                _schedule: { kind: 'periodic', everyMs: 1 },
              },
            },
          }),
        /PERMISSION_DENIED|_schedule/i,
      );

      // 2. Non-root worker smuggling _schedule inside a JSON-string payload -> PERMISSION_DENIED
      await assert.rejects(
        () =>
          env.client.request({
            op: 'inbox.post',
            callerActorId: 'worker-1',
            message: {
              targetActorId: 'worker-1',
              senderId: 'worker-1',
              kind: 'message',
              deliverAt: now + 10,
              payload: JSON.stringify({
                text: 'smuggled string _schedule',
                _schedule: { kind: 'periodic', everyMs: 1 },
              }),
            },
          }),
        /PERMISSION_DENIED|_schedule/i,
      );

      // 3. Non-root worker injecting malformed conditional _schedule -> PERMISSION_DENIED
      await assert.rejects(
        () =>
          env.client.request({
            op: 'inbox.post',
            callerActorId: 'worker-1',
            message: {
              targetActorId: 'worker-1',
              senderId: 'worker-1',
              kind: 'message',
              payload: {
                text: 'malformed conditional',
                _schedule: { kind: 'conditional', condition: { clauses: [], holdMs: -1, timeoutMs: 99999999999 } },
              },
            },
          }),
        /PERMISSION_DENIED|_schedule/i,
      );

      // 4. Even root caller must use payload.when, never raw payload._schedule -> PERMISSION_DENIED
      await assert.rejects(
        () =>
          env.client.request({
            op: 'inbox.post',
            callerActorId: 'agent1',
            message: {
              targetActorId: 'agent1',
              senderId: 'agent1',
              kind: 'message',
              payload: {
                text: 'root raw _schedule',
                _schedule: { kind: 'periodic', everyMs: 1 },
              },
            },
          }),
        /PERMISSION_DENIED|_schedule/i,
      );

      // 5. Unauthenticated local UDS caller passing _schedule with everyMs < MIN_PERIODIC_INTERVAL_MS -> INVALID_ARGUMENT
      await assert.rejects(
        () =>
          env.client.request({
            op: 'inbox.post',
            message: {
              targetActorId: 'worker-1',
              senderId: 'agent1',
              kind: 'message',
              deliverAt: now + 10,
              payload: {
                text: 'unauth 1ms periodic',
                _schedule: { kind: 'periodic', everyMs: 1 },
              },
            },
          }),
        /Periodic interval must be at least/i,
      );

      // 6. Unauthenticated local UDS caller passing malformed conditional _schedule -> INVALID_ARGUMENT
      await assert.rejects(
        () =>
          env.client.request({
            op: 'inbox.post',
            message: {
              targetActorId: 'worker-1',
              senderId: 'agent1',
              kind: 'message',
              payload: {
                text: 'unauth bad cond',
                _schedule: {
                  kind: 'conditional',
                  condition: { clauses: [{ kind: 'load5', op: '==', threshold: -5 }], holdMs: 0, timeoutMs: 1000, timeoutAt: now + 1000 },
                },
              },
            },
          }),
        /Invalid condition operator/i,
      );

      // 7. Invalid deliverAt (NaN / negative) -> INVALID_ARGUMENT
      await assert.rejects(
        () =>
          env.client.request({
            op: 'inbox.post',
            callerActorId: 'worker-1',
            message: {
              targetActorId: 'worker-1',
              senderId: 'worker-1',
              kind: 'message',
              deliverAt: -100,
              payload: { text: 'neg deliverAt' },
            },
          }),
        /Invalid deliverAt/i,
      );

      // Verify zero rogue rows were persisted
      const rogueCount = (
        env.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'worker-1'`).get() as { c: number }
      ).c;
      assert.equal(rogueCount, 0);

      // 8. Legitimate payload.when (>= MIN_PERIODIC_INTERVAL_MS) still works cleanly
      const validPeriodic = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        callerActorId: 'worker-1',
        message: {
          targetActorId: 'worker-1',
          senderId: 'worker-1',
          kind: 'message',
          payload: { text: 'valid periodic', when: 'every 15m' },
        },
      });
      assert.ok(validPeriodic.inboxSeq > 0);
      const storedValid = env.db.raw
        .prepare(`SELECT payload FROM inbox WHERE seq = ?`)
        .get(validPeriodic.inboxSeq) as { payload: string };
      assert.equal(JSON.parse(storedValid.payload)._schedule.everyMs, 15 * 60_000);

      // 9. Defense-in-depth in TimerScheduler: even a direct-DB poisoned row with everyMs=1 (< minPeriodMs) never rearms!
      const poisonedDeliverAt = Date.now() + 20;
      const poisonedSeq = Number(
        env.db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
             VALUES ('agent1', 'agent1', 'alarm', ?, 'now', ?, ?)`,
          )
          .run(JSON.stringify({ text: 'poisoned 1ms', _schedule: { kind: 'periodic', everyMs: 1 } }), poisonedDeliverAt, Date.now())
          .lastInsertRowid,
      );
      env.kernel.timers.armInboxTimer(poisonedSeq, 'agent1', poisonedDeliverAt, null, null, 'timer');
      await new Promise((r) => setTimeout(r, 120));
      const agent1Rows = (
        env.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'agent1'`).get() as { c: number }
      ).c;
      assert.equal(agent1Rows, 1, 'poisoned direct-DB 1ms periodic row must NOT rearm');
    } finally {
      await env.close();
    }
  });

  it('blocks non-root worker from closing issues with another actor’s open owner request, and spoofing owner_signal via self issue_say', async () => {
    const env = await startTestKernel('leaf-i3806-gov-');
    try {
      // 2. Non-user-assigned issue with open owner_request from agent1
      const reqIssue = await env.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: {
          title: 'Root open owner question',
          assigneeId: 'worker-1',
        },
      });
      await env.client.request({
        op: 'inbox.post',
        callerActorId: 'agent1',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: reqIssue.id,
          needsReply: true,
          payload: { text: 'Owner, please confirm option A or B' },
        },
      });

      // Worker CANNOT close the issue (would obsolete agent1's open owner_request) -> PERMISSION_DENIED
      await assert.rejects(
        () =>
          env.client.request({
            op: 'issue.update',
            callerActorId: 'worker-1',
            issue: { id: reqIssue.id, status: 'done' },
          }),
        /PERMISSION_DENIED/,
      );
      await assert.rejects(
        () =>
          env.client.request({
            op: 'issue.close',
            callerActorId: 'worker-1',
            close: { issueId: reqIssue.id, status: 'done', summary: 'trying to close over root Q1' },
          }),
        /PERMISSION_DENIED/,
      );
      // Worker CANNOT silence owner_signal or defer away the open owner_request
      await assert.rejects(
        () =>
          env.client.request({
            op: 'issue.update',
            callerActorId: 'worker-1',
            issue: { id: reqIssue.id, ownerSignal: 'quiet' },
          }),
        /PERMISSION_DENIED/,
      );
      await assert.rejects(
        () =>
          env.client.request({
            op: 'issue.update',
            callerActorId: 'worker-1',
            issue: { id: reqIssue.id, deferUntil: Date.now() + 60_000 },
          }),
        /PERMISSION_DENIED/,
      );

      const openReqsAfter = (
        env.db.raw
          .prepare(`SELECT COUNT(*) AS c FROM owner_requests WHERE issue_id = ? AND resolved_at IS NULL`)
          .get(reqIssue.id) as { c: number }
      ).c;
      assert.equal(openReqsAfter, 1, 'agent1 owner_request must remain open');

      // 3. User-assigned issue: worker self-sent issue_say CANNOT set ownerSignal or mutate owner_signal/notify_at/updated_at
      const userIssue = await env.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: {
          title: 'Owner-owned direction',
          exposeToOwner: true,
          ownerSignal: 'quiet',
        },
      });
      const beforeUserIssue = env.db.raw
        .prepare(`SELECT owner_signal, notify_at, updated_at FROM issues WHERE id = ?`)
        .get(userIssue.id) as { owner_signal: string | null; notify_at: number; updated_at: number };

      // 3a. Worker self-sent issue_say with explicit ownerSignal='needs_decision' -> PERMISSION_DENIED
      await assert.rejects(
        () =>
          env.client.request({
            op: 'inbox.post',
            callerActorId: 'worker-1',
            message: {
              targetActorId: 'worker-1',
              senderId: 'worker-1',
              kind: 'issue_say',
              refId: userIssue.id,
              ownerSignal: 'needs_decision',
              payload: { text: 'spoof signal via self issue_say' },
            },
          }),
        /PERMISSION_DENIED/,
      );

      // 3b. Worker self-sent issue_say with payload.signal='needs_decision' -> PERMISSION_DENIED
      await assert.rejects(
        () =>
          env.client.request({
            op: 'inbox.post',
            callerActorId: 'worker-1',
            message: {
              targetActorId: 'worker-1',
              senderId: 'worker-1',
              kind: 'issue_say',
              refId: userIssue.id,
              payload: { text: 'spoof payload.signal', signal: 'needs_decision' },
            },
          }),
        /PERMISSION_DENIED/,
      );

      // 3c. Worker plain internal issue_say referencing user-assigned issue (no signal) succeeds,
      //     but MUST NOT touch owner_signal, notify_at, or updated_at on the user-assigned issue!
      await new Promise((r) => setTimeout(r, 15));
      await env.client.request({
        op: 'inbox.post',
        callerActorId: 'worker-1',
        message: {
          targetActorId: 'agent1',
          senderId: 'worker-1',
          kind: 'issue_say',
          refId: userIssue.id,
          payload: { text: 'internal finding for parent' },
        },
      });
      const afterUserIssue = env.db.raw
        .prepare(`SELECT owner_signal, notify_at, updated_at FROM issues WHERE id = ?`)
        .get(userIssue.id) as { owner_signal: string | null; notify_at: number; updated_at: number };
      assert.deepEqual(afterUserIssue, beforeUserIssue, 'user-assigned issue signal/notify_at/updated_at must be unchanged');

      // 4. Legitimate control checks: root can close & clear approval; worker can still close its own ordinary issue
      await env.client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: reqIssue.id, status: 'done', summary: 'root closed' },
      });
      const workerOwn = await env.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'worker-1',
        issue: { title: 'Worker own task', assigneeId: 'worker-1' },
      });
      await env.client.request({
        op: 'issue.close',
        callerActorId: 'worker-1',
        close: { issueId: workerOwn.id, status: 'done', summary: 'worker finished' },
      });
      const workerOwnRow = env.db.raw
        .prepare(`SELECT status FROM issues WHERE id = ?`)
        .get(workerOwn.id) as { status: string };
      assert.equal(workerOwnRow.status, 'done');
    } finally {
      await env.close();
    }
  });

  it('closing an issue cancels pending future/periodic scheduled inbox rows so closed internal issues never reverse-expose and periodic needsReply never enters a 1s error retry loop', async () => {
    const env = await startTestKernel('leaf-i3811-close-timers-', {
      minPeriodMs: 40,
      errorRetryMs: 25,
    });
    const ro = new ReadOnlyStoreContext({ dbPath: env.dbPath, tracesDir: env.tracesDir });
    try {
      // 1. Internal unexposed issue with a future-scheduled issue_say to user
      const internalIssue = await env.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: {
          title: 'Internal worker subtask',
          assigneeId: 'worker-1',
          ownerSignal: 'quiet',
        },
      });
      const scheduledSay = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        callerActorId: 'agent1',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: internalIssue.id,
          ownerSignal: 'notify',
          deliverAt: Date.now() + 90,
          payload: { text: 'Delayed update that must be cancelled on close' },
        },
      });

      // Confirm internal issue is still unexposed before deliverAt
      const preClose = env.db.raw
        .prepare(`SELECT owner_exposed_at FROM issues WHERE id = ?`)
        .get(internalIssue.id) as { owner_exposed_at: number | null };
      assert.equal(preClose.owner_exposed_at, null);

      // Close the internal issue BEFORE deliverAt fires
      await env.client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: internalIssue.id, status: 'done', summary: 'Quietly completed' },
      });

      // Scheduled inbox row must immediately be cancelled, drained, and marked console_seen_at
      const cancelledRow = env.db.raw
        .prepare(`SELECT drained_at, console_seen_at, payload FROM inbox WHERE seq = ?`)
        .get(scheduledSay.inboxSeq) as { drained_at: number | null; console_seen_at: number | null; payload: string };
      assert.ok(cancelledRow.drained_at !== null, 'future scheduled row must be drained on issue close');
      assert.ok(cancelledRow.console_seen_at !== null, 'cancelled scheduled row must not remain console_seen_at=NULL');
      assert.equal(JSON.parse(cancelledRow.payload).cancelled, true);

      // 2. Issue with a periodic needsReply reminder -> closed before timer fires
      const periodicIssue = await env.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: {
          title: 'Periodic needsReply test',
          assigneeId: 'agent1',
        },
      });
      const periodicReq = await env.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        callerActorId: 'agent1',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: periodicIssue.id,
          needsReply: true,
          payload: { text: 'Periodic check-in', when: 'every 60ms' },
        },
      });
      await env.client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: periodicIssue.id, status: 'done', summary: 'Resolved before reminder' },
      });

      const periodicRowAfterClose = env.db.raw
        .prepare(`SELECT drained_at, payload FROM inbox WHERE seq = ?`)
        .get(periodicReq.inboxSeq) as { drained_at: number | null; payload: string };
      assert.ok(periodicRowAfterClose.drained_at !== null);
      assert.equal(JSON.parse(periodicRowAfterClose.payload)._schedule?.cancelled, true);

      // 3. Defense-in-depth: even a direct-DB uncancelled future periodic needsReply on an already-closed internal issue
      //    must NOT reverse-expose the closed issue or enter a periodic_rearm retry loop when fired!
      const alreadyClosedInternal = await env.client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Already closed internal', assigneeId: 'worker-1', ownerSignal: 'quiet' },
      });
      await env.client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: alreadyClosedInternal.id, status: 'done', summary: 'Closed' },
      });
      const directDeliverAt = Date.now() + 25;
      const directSeq = Number(
        env.db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
             VALUES ('user', 'agent1', 'issue_say', ?, ?, 'now', ?, ?)`,
          )
          .run(
            alreadyClosedInternal.id,
            JSON.stringify({
              text: 'orphan periodic needsReply',
              needsReply: true,
              signal: 'needs_decision',
              _schedule: { kind: 'periodic', everyMs: 50 },
            }),
            directDeliverAt,
            Date.now(),
          )
          .lastInsertRowid,
      );
      env.kernel.timers.armInboxTimer(directSeq, 'user', directDeliverAt, alreadyClosedInternal.id, null, 'timer');

      // Wait well past all scheduled fire times and multiple retry/periodic intervals
      await new Promise((r) => setTimeout(r, 220));

      // Verify internal issues were NEVER reverse-exposed to Owner
      const postWaitInternal = env.db.raw
        .prepare(`SELECT owner_exposed_at FROM issues WHERE id = ?`)
        .get(internalIssue.id) as { owner_exposed_at: number | null };
      assert.equal(postWaitInternal.owner_exposed_at, null, 'closed internal issue must remain unexposed after deliverAt');

      const postWaitDirect = env.db.raw
        .prepare(`SELECT owner_exposed_at FROM issues WHERE id = ?`)
        .get(alreadyClosedInternal.id) as { owner_exposed_at: number | null };
      assert.equal(postWaitDirect.owner_exposed_at, null, 'direct-DB timer on closed internal issue must not latch owner_exposed_at');

      assert.equal(
        ro.queryUnreadInfoByIssue().latestUnreadSeqs.has(internalIssue.id),
        false,
        'closed internal issue must not appear unread for Owner',
      );
      assert.equal(
        ro.queryUnreadInfoByIssue().latestUnreadSeqs.has(alreadyClosedInternal.id),
        false,
        'direct-DB cancelled timer must not appear unread for Owner',
      );

      // Verify ZERO periodic_rearm background errors occurred
      const periodicErrors = Object.keys(env.kernel.getMetrics().backgroundErrorCounts).filter((source) => source.includes('periodic_rearm'));
      assert.equal(periodicErrors.length, 0, `unexpected periodic_rearm errors: ${JSON.stringify(periodicErrors)}`);

      // Verify directSeq was cancelled cleanly and did not spawn any rearmed rows
      const directCount = (
        env.db.raw
          .prepare(`SELECT COUNT(*) AS c FROM inbox WHERE ref_id = ?`)
          .get(alreadyClosedInternal.id) as { c: number }
      ).c;
      assert.equal(directCount, 1);
      await waitFor(() => {
        const r = env.db.raw
          .prepare(`SELECT drained_at, payload FROM inbox WHERE seq = ?`)
          .get(directSeq) as { drained_at: number | null; payload: string };
        return r.drained_at !== null && JSON.parse(r.payload).cancelled === true;
      });
    } finally {
      ro.close();
      await env.close();
    }
  });

  it('rejects Owner assignment and keeps the execution owner through exposure and requests', async () => {
    const env = await startTestKernel('leaf-i3813-handoff-');
    try {
      for (const assigneeId of ['user',' OWNER ']) {
        await assert.rejects(env.client.request({ op: 'issue.create', issue: { title: 'Invalid', assigneeId } }), /cannot be assigned/);
      }
      const { id } = await env.client.request<{ id: string }>({ op: 'issue.create', issue: { title: 'Owner task', createdBy: 'user' } });
      assert.equal(env.db.raw.prepare('SELECT assignee_id FROM issues WHERE id=?').get(id)?.assignee_id, 'agent1');
      await assert.rejects(env.client.request({ op: 'issue.update', issue: { id, assigneeId: 'user' } }), /cannot be assigned/);
      await env.client.request({ op: 'issue.update', issue: { id, needsReply: true } });
      const row = env.db.raw.prepare('SELECT assignee_id, meta FROM issues WHERE id=?').get(id)!;
      assert.equal(row.assignee_id, 'agent1');
      assert.equal(JSON.parse(String(row.meta)).previousAssignee, undefined);
    } finally {
      await env.close();
    }
  });
});

describe('Security & RO cache consistency regressions', () => {
  it('blocks note.create and compact.commit from overwriting Root-pinned notes or non-note messages_meta/trace history while preserving valid writes', async () => {
    const dir = makeTmpDir('leaf-i4244-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const kernelSock = path.join(dir, 'kernel.sock');
    const workerProxySock = path.join(dir, 'worker-proxy.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: kernelSock,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    await kernel.start();
    const workerProxy = createWorkerCapabilityProxy({
      upstreamSocketPath: kernelSock,
      socketPath: workerProxySock,
      actorId: 'worker-1',
      actorKind: 'worker',
      parentId: 'agent1',
      allowedOps: resolveAllowedKernelOps('worker'),
    });
    await workerProxy.start();
    const admin = new KernelClient(kernelSock);
    await admin.connect();

    try {
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'worker-1', kind: 'worker', name: 'Worker1', parentId: 'agent1', status: 'idle' },
      });

      // Scenario A: Worker creates note5 -> Root pins note5 as global systemPin
      const created = await admin.request<{ id: string }>({
        op: 'note.create',
        callerActorId: 'worker-1',
        note: { id: 'note5', actorId: 'worker-1', content: 'Original worker finding' },
      });
      assert.equal(created.id, 'note5');

      await admin.request({
        op: 'note.pin',
        callerActorId: 'agent1',
        noteId: 'note5',
        actorId: 'agent1',
        scope: 'global',
        topic: 'Global rule',
      });

      // Worker attempts to overwrite Root-pinned note5 via WorkerCapabilityProxy
      const proxyOverwritePin = await sendRawRpc(workerProxySock, {
        id: 'attack-pin-proxy',
        op: 'note.create',
        note: { id: 'note5', actorId: 'worker-1', content: 'TAMPERED_PIN' },
      });
      assert.equal(proxyOverwritePin.ok, false, 'proxy note.create must reject overwriting Root-pinned note5');
      assert.equal((proxyOverwritePin.error as { code?: string })?.code, 'FORBIDDEN');

      // Worker attempts to overwrite Root-pinned note5 via direct Kernel RPC
      const directOverwritePin = await sendRawRpc(kernelSock, {
        id: 'attack-pin-direct',
        op: 'note.create',
        callerActorId: 'worker-1',
        note: { id: 'note5', actorId: 'worker-1', content: 'TAMPERED_PIN_DIRECT' },
      });
      assert.equal(directOverwritePin.ok, false);
      assert.equal((directOverwritePin.error as { code?: string })?.code, 'FORBIDDEN');

      // Worker attempts to overwrite Root-pinned note5 via compact.commit
      const compactOverwritePin = await sendRawRpc(workerProxySock, {
        id: 'attack-pin-compact',
        op: 'compact.commit',
        compact: {
          actorId: 'worker-1',
          notes: [{ id: 'note5', content: 'TAMPERED_VIA_COMPACT' }],
        },
      });
      assert.equal(compactOverwritePin.ok, false);
      assert.equal((compactOverwritePin.error as { code?: string })?.code, 'FORBIDDEN');

      // Verify note5 metadata and trace remain intact
      const note5Row = db.raw
        .prepare(`SELECT actor_id, kind, summary, meta FROM messages_meta WHERE id = 'note5'`)
        .get() as { actor_id: string; kind: string; summary: string; meta: string };
      assert.equal(note5Row.summary, 'Original worker finding');
      const note5Meta = JSON.parse(note5Row.meta) as Record<string, unknown>;
      assert.equal(note5Meta.systemPin, true);
      assert.equal(note5Meta.scope, 'global');
      assert.equal(note5Meta.pinnedBy, 'agent1');
      assert.equal(readTraceText(db, tracesDir, 'note5'), 'Original worker finding');

      // Scenario B: Worker commits assistant/input history with turn_id, cost_cents, and externalized trace
      const acquired = await admin.request<{ ok: true; turnId: string; leaseEpoch: number }>({
        op: 'turn.acquire',
        actorId: 'worker-1',
        turnId: 'turn-1',
      });
      assert.equal(acquired.ok, true);
      putTrace(db, tracesDir, 'w1-turn-trace-1', 'ORIGINAL_TURN_TRACE_BODY', { pinned: true });
      await admin.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'worker-1',
          turnId: acquired.turnId,
          leaseEpoch: acquired.leaseEpoch,
          messages: [
            {
              id: 'w1-input-1',
              role: 'user',
              kind: 'input',
              summary: 'Task input',
              costCents: 0,
            },
            {
              id: 'w1-msg-1',
              role: 'assistant',
              kind: 'assistant',
              summary: 'Assistant reply',
              traceId: 'w1-turn-trace-1',
              costCents: 42,
              meta: { steps: [{ kind: 'thinking', text: 'PRIVATE_STEP', status: 'done', ts: Date.now() }] },
            },
          ],
          viewEntries: [
            { entryId: 'w1-input-1', entryKind: 'message', position: 1, active: true },
            { entryId: 'w1-msg-1', entryKind: 'message', position: 2, active: true, traceId: 'w1-turn-trace-1' },
          ],
        },
      });
      await admin.request({
        op: 'turn.release',
        actorId: 'worker-1',
        turnId: acquired.turnId,
        leaseEpoch: acquired.leaseEpoch,
        status: 'idle',
      });

      // Worker attempts to overwrite own assistant/input message rows, turn trace, and steps trace
      for (const targetId of ['w1-msg-1', 'w1-input-1', 'w1-turn-trace-1', 'steps:w1-msg-1']) {
        const res = await sendRawRpc(workerProxySock, {
          id: `attack-hist-${targetId}`,
          op: 'note.create',
          note: { id: targetId, actorId: 'worker-1', content: 'WIPED_HISTORY' },
        });
        assert.equal(res.ok, false, `note.create must reject overwriting history id "${targetId}"`);
        assert.equal((res.error as { code?: string })?.code, 'ID_CONFLICT');
      }

      // Even Root cannot overwrite a non-note messages_meta row via note.create
      await assert.rejects(
        () =>
          admin.request({
            op: 'note.create',
            callerActorId: 'agent1',
            note: { id: 'w1-msg-1', actorId: 'worker-1', content: 'root overwrite non-note' },
          }),
        /cannot be overwritten/i,
      );

      // Verify assistant row & traces are completely intact
      const msg1Row = db.raw
        .prepare(`SELECT role, kind, turn_id, cost_cents, summary, trace_id FROM messages_meta WHERE id = 'w1-msg-1'`)
        .get() as { role: string; kind: string; turn_id: string; cost_cents: number; summary: string; trace_id: string };
      assert.equal(msg1Row.role, 'assistant');
      assert.equal(msg1Row.kind, 'assistant');
      assert.equal(msg1Row.turn_id, 'turn-1');
      assert.equal(msg1Row.cost_cents, 42);
      assert.equal(msg1Row.trace_id, 'w1-turn-trace-1');
      assert.equal(readTraceText(db, tracesDir, 'w1-turn-trace-1'), 'ORIGINAL_TURN_TRACE_BODY');

      // Legitimate controls:
      // 1. Worker normal note.create (auto-id and fresh explicit id + idempotent retry on own unpinned note)
      const autoNote = await sendRawRpc(workerProxySock, {
        id: 'w1-auto',
        op: 'note.create',
        note: { content: 'Auto-allocated note' },
      });
      assert.equal(autoNote.ok, true);

      const freshExplicit = await sendRawRpc(workerProxySock, {
        id: 'w1-fresh-1',
        op: 'note.create',
        note: { id: 'w1-custom-note', content: 'First write' },
      });
      assert.equal(freshExplicit.ok, true);

      const idempotentRetry = await sendRawRpc(workerProxySock, {
        id: 'w1-fresh-2',
        op: 'note.create',
        note: { id: 'w1-custom-note', content: 'First write' },
      });
      assert.equal(idempotentRetry.ok, true);

      // 2. Root can still legitimately update a Root-pinned note via note.create
      const rootUpdate = await admin.request<{ id: string }>({
        op: 'note.create',
        callerActorId: 'agent1',
        note: {
          id: 'note5',
          actorId: 'worker-1',
          content: 'Root refined global rule',
          systemPin: true,
          scope: 'global',
          pinnedBy: 'agent1',
        },
      });
      assert.equal(rootUpdate.id, 'note5');
      assert.equal(readTraceText(db, tracesDir, 'note5'), 'Root refined global rule');

      // 3. After Root unpins note5, worker STILL cannot overwrite it (governed by unpinnedBy=agent1)
      await admin.request({
        op: 'note.unpin',
        callerActorId: 'agent1',
        noteId: 'note5',
        actorId: 'agent1',
        reason: 'superseded by policy',
      });
      const overwriteAfterUnpin = await sendRawRpc(workerProxySock, {
        id: 'attack-after-unpin',
        op: 'note.create',
        note: { id: 'note5', actorId: 'worker-1', content: 'TAMPER_UNPINNED' },
      });
      assert.equal(overwriteAfterUnpin.ok, false);
      assert.equal((overwriteAfterUnpin.error as { code?: string })?.code, 'FORBIDDEN');
    } finally {
      await admin.close();
      await workerProxy.close();
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('owner-rail-ro invalidates incremental cache on mid-stream dedupKey DELETE and direct DELETE', async () => {
    const dir = makeTmpDir('leaf-i4260-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const kernelSock = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: kernelSock,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    await kernel.start();
    const client = new KernelClient(kernelSock);
    await client.connect();
    const ro = new ReadOnlyStoreContext({ dbPath, tracesDir });

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      const i1 = await client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Dedup target issue', exposeToOwner: true, createdBy: 'user' },
      });
      const i2 = await client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: { title: 'Replacement issue', exposeToOwner: true, createdBy: 'user' },
      });

      // Seed an earlier anchor row (so min_seq stays anchored at seq=1)
      await client.request({
        op: 'inbox.post',
        callerActorId: 'agent1',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: i2.id,
          payload: { text: 'anchor msg', signal: 'quiet' },
        },
      });

      // Post a pending-eligible notification on I1 with dedupKey
      const firstNotif = await client.request<{ inboxSeq: number; seq: number }>({
        op: 'inbox.post',
        callerActorId: 'agent1',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: i1.id,
          dedupKey: 'progress-update',
          payload: { text: 'stale alert on I1' },
        },
      });

      // Post a newer row so firstNotif.inboxSeq is strictly in the middle (minSeq < firstNotif.inboxSeq < maxSeq)
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'message',
          payload: { text: 'newer tail row' },
        },
      });

      // Warm owner-rail-ro cache: I1 must be in pending/unread with latestVisibleSeq === firstNotif.inboxSeq
      const rail1 = queryOwnerLeftRail(ro.db);
      const pendingI1 = rail1.pending.find((x) => x.id === i1.id);
      assert.ok(pendingI1, 'I1 should initially be in pending');
      assert.equal(pendingI1.latestVisibleSeq, firstNotif.inboxSeq);
      assert.equal(pendingI1.isUnread, true);

      // Replace dedupKey with a quiet message (execInboxPost runs mid-stream DELETE on firstNotif.inboxSeq + INSERT new seq)
      await client.request({
        op: 'inbox.post',
        callerActorId: 'agent1',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: i1.id,
          dedupKey: 'progress-update',
          payload: { text: 'quiet replacement', signal: 'quiet' },
        },
      });

      // Cache MUST detect mid-stream DELETE and immediately drop stale firstNotif.inboxSeq
      const rail2 = queryOwnerLeftRail(ro.db);
      assert.equal(
        rail2.pending.some((x) => x.id === i1.id),
        false,
        'I1 must NOT remain stuck in pending after dedupKey mid-stream DELETE',
      );
      const recentI1 = rail2.recent.find((x) => x.id === i1.id);
      assert.ok(recentI1, 'I1 should move cleanly to recent');
      assert.equal(recentI1.latestVisibleSeq, 0);
      assert.equal(recentI1.isUnread, false);

      // Also verify direct mid-stream DELETE without any new INSERT
      const directMsg = await client.request<{ inboxSeq: number; seq: number }>({
        op: 'inbox.post',
        callerActorId: 'agent1',
        message: {
          targetActorId: 'user',
          senderId: 'agent1',
          kind: 'issue_say',
          refId: i2.id,
          payload: { text: 'will be directly deleted' },
        },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'message',
          payload: { text: 'tail after directMsg' },
        },
      });
      const rail3 = queryOwnerLeftRail(ro.db);
      assert.equal(rail3.pending.some((x) => x.id === i2.id), true);

      db.raw.prepare(`DELETE FROM inbox WHERE seq = ?`).run(directMsg.inboxSeq);
      const rail4 = queryOwnerLeftRail(ro.db);
      assert.equal(rail4.pending.some((x) => x.id === i2.id), false);
      const recentI2 = rail4.recent.find((x) => x.id === i2.id);
      assert.ok(recentI2);
      assert.equal(recentI2.latestVisibleSeq, 0);
    } finally {
      ro.close();
      await client.close();
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('watermarks and owner-rail-ro evict read/deleted/cancelled delayed seqs and never dynamically recompile WHERE seq IN', () => {
    const dir = makeTmpDir('leaf-i4261-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const ro = new ReadOnlyStoreContext({ dbPath, tracesDir });

    try {
      const now = Date.now();
      kdb.raw
        .prepare(`INSERT OR REPLACE INTO kernel_meta (key, val, updated_at) VALUES ('i3573_unread_cutover_at', ?, ?)`)
        .run(String(now - 300_000), now);

      const insIssue = kdb.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, created_by, created_at, updated_at, owner_exposed_at, meta)
         VALUES (?, ?, ?, '', 'doing', 1, 'user', ?, ?, ?, '{}')`,
      );
      const insInbox = kdb.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, console_seen_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      let seqAlreadyRead = 0;
      let seqPremature = 0;
      let seqToDelete = 0;
      let seqToCancel = 0;

      kdb.inTransaction(() => {
        insIssue.run('ID1', 1, 'Delayed issue 1', now - 100_000, now - 100_000, now - 100_000);
        insIssue.run('ID2', 2, 'Delayed issue 2', now - 100_000, now - 100_000, now - 100_000);

        // 1. Historical already-read delayed row (console_seen_at >= deliver_at) -> must NEVER be retained on cold load
        seqAlreadyRead = Number(
          insInbox.run('user', 'agent1', 'issue_say', 'ID1', JSON.stringify({ text: 'old read' }), now - 20_000, null, now - 19_000, now - 30_000)
            .lastInsertRowid,
        );
        // 2. Prematurely-seen due delayed row (console_seen_at < deliver_at <= now)
        seqPremature = Number(
          insInbox.run('user', 'agent1', 'issue_say', 'ID1', JSON.stringify({ text: 'premature' }), now - 5_000, null, now - 8_000, now - 10_000)
            .lastInsertRowid,
        );
        // 3. Future delayed row that will be deleted
        seqToDelete = Number(
          insInbox.run('user', 'agent1', 'issue_say', 'ID2', JSON.stringify({ text: 'will delete' }), now + 60_000, null, null, now - 1_000)
            .lastInsertRowid,
        );
        // 4. Future delayed row that will be cancelled
        seqToCancel = Number(
          insInbox.run('user', 'agent1', 'issue_say', 'ID2', JSON.stringify({ text: 'will cancel' }), now + 70_000, null, null, now - 1_000)
            .lastInsertRowid,
        );

        // Set last_read_seq past seqPremature so ID1 unread relies on delayed tracking
        kdb.raw
          .prepare(
            `INSERT INTO owner_issue_state (issue_id, last_read_seq, last_read_at, manual_unread, updated_at)
             VALUES ('ID1', ?, ?, 0, ?)`,
          )
          .run(seqPremature + 100, now - 8_000, now - 8_000);
      });
      assert.ok(seqAlreadyRead > 0);

      // Spy on ro.db.prepare to ensure ZERO dynamic `WHERE seq IN (...)` compilation occurs
      const dynamicSeqInPrepares: string[] = [];
      const origPrepare = ro.db.prepare.bind(ro.db);
      ro.db.prepare = ((sql: string) => {
        if (/WHERE\s+seq\s+IN\s*\(/i.test(sql)) {
          dynamicSeqInPrepares.push(sql);
        }
        return origPrepare(sql);
      }) as typeof ro.db.prepare;

      // Cold queries on both watermarks and owner-rail-ro
      const u1 = ro.queryUnreadInfoByIssue(['ID1', 'ID2']);
      assert.equal(u1.unseenDelayedIssues.has('ID1'), true, 'prematurely-seen due delayed row must be detected');
      assert.equal(ro.getDelayedUserInboxCacheSize(), 3, 'watermarks must exclude already-read delayed row on cold load');

      const r1 = queryOwnerLeftRail(ro.db, { nowMs: now });
      assert.equal(r1.pending.some((x) => x.id === 'ID1'), true);

      // Mark seqPremature as properly read, delete seqToDelete, and cancel seqToCancel
      kdb.inTransaction(() => {
        kdb.raw.prepare(`UPDATE inbox SET console_seen_at = ? WHERE seq = ?`).run(now - 1_000, seqPremature);
        kdb.raw.prepare(`DELETE FROM inbox WHERE seq = ?`).run(seqToDelete);
        kdb.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE seq = ?`).run(now + 1_000, seqToCancel);
      });

      const u2 = ro.queryUnreadInfoByIssue(['ID1', 'ID2']);
      assert.equal(u2.unseenDelayedIssues.has('ID1'), false);
      assert.equal(ro.getDelayedUserInboxCacheSize(), 0, 'watermarks must evict read, deleted, and cancelled delayed seqs');

      const r2 = queryOwnerLeftRail(ro.db, { nowMs: now });
      assert.equal(r2.pending.some((x) => x.id === 'ID1'), false);
      const id1Recent = r2.recent.find((x) => x.id === 'ID1');
      assert.ok(id1Recent);
      assert.equal(id1Recent.latestVisibleSeq, seqPremature, 'settled delayed seq remains folded in immediateByIssue');

      // Rollback console_seen_at to NULL on seqPremature -> both watermarks & owner-rail-ro must still detect it!
      kdb.raw.prepare(`UPDATE inbox SET console_seen_at = NULL WHERE seq = ?`).run(seqPremature);
      const u3 = ro.queryUnreadInfoByIssue(['ID1', 'ID2']);
      assert.equal(u3.unseenDelayedIssues.has('ID1'), true);
      const r3 = queryOwnerLeftRail(ro.db, { nowMs: now });
      assert.equal(r3.pending.some((x) => x.id === 'ID1'), true);

      assert.equal(
        dynamicSeqInPrepares.length,
        0,
        `Expected zero dynamic WHERE seq IN (...) compilations, saw:\n${dynamicSeqInPrepares.join('\n')}`,
      );
    } finally {
      ro.close();
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces consistent actor visibility RBAC on direct Kernel RPCs actor.list, actor.status, and actor.ps', async () => {
    const dir = makeTmpDir('leaf-i4262-');
    const dbPath = path.join(dir, 'state.db');
    const kernelSock = path.join(dir, 'kernel.sock');

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: kernelSock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    await kernel.start();
    const client = new KernelClient(kernelSock);
    await client.connect();

    try {
      const now = Date.now();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      // Seed legacy project rows directly in SQLite
      db.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, updated_at)
           VALUES ('proj-1', 'worker', 'Proj1', 'agent1', 'idle', ?),
                  ('proj-2', 'worker', 'Proj2', 'agent1', 'idle', ?)`,
        )
        .run(now - 5_000, now - 4_000);
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-1', kind: 'worker', name: 'W1', parentId: 'proj-1', projectId: 'proj-1', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-2', kind: 'worker', name: 'W2', parentId: 'proj-2', projectId: 'proj-2', status: 'running' },
      });
      // Ensure worker-2 has strictly newest updated_at to test actor.ps post-filter LIMIT behavior
      db.raw.prepare(`UPDATE actors SET updated_at = ? WHERE id = 'worker-2'`).run(now + 10_000);

      // 1. Direct Kernel actor.list as worker-1: only self, parent/project, root visible
      const w1List = await client.request<{ actors: Array<{ id: string }> }>({
        op: 'actor.list',
        callerActorId: 'worker-1',
      } as never);
      const w1ListIds = new Set(w1List.actors.map((a) => a.id));
      assert.deepEqual([...w1ListIds].sort(), ['agent1', 'proj-1', 'worker-1']);

      // Direct Kernel actor.list with forbidden parentId / projectId filter -> PERMISSION_DENIED
      await assert.rejects(
        () =>
          client.request({
            op: 'actor.list',
            callerActorId: 'worker-1',
            filter: { projectId: 'proj-2' },
          } as never),
        /PERMISSION_DENIED/,
      );
      await assert.rejects(
        () =>
          client.request({
            op: 'actor.list',
            callerActorId: 'worker-1',
            filter: { parentId: 'worker-2' },
          } as never),
        /PERMISSION_DENIED/,
      );

      // 2. Direct Kernel actor.status as worker-1: allowed for self/parent/root, denied for sibling/foreign project
      for (const allowedTarget of ['worker-1', 'proj-1', 'agent1', 'root']) {
        const res = await client.request<{ actorId: string }>({
          op: 'actor.status',
          callerActorId: 'worker-1',
          targetActorId: allowedTarget,
        } as never);
        assert.ok(res && typeof res === 'object', `worker-1 should read actor.status("${allowedTarget}")`);
      }
      for (const forbiddenTarget of ['worker-2', 'proj-2']) {
        await assert.rejects(
          () =>
            client.request({
              op: 'actor.status',
              callerActorId: 'worker-1',
              targetActorId: forbiddenTarget,
            } as never),
          /PERMISSION_DENIED/,
        );
      }

      // 3. Direct Kernel actor.ps as worker-1: filters actors and respects limit AFTER filtering
      const w1Ps = await client.request<{
        actors: Array<{ id: string }>;
      }>({
        op: 'actor.ps',
        callerActorId: 'worker-1',
        filter: { showAll: true },
      } as never);
      assert.deepEqual(w1Ps.actors.map((a) => a.id).sort(), ['agent1', 'proj-1', 'worker-1']);

      // With limit=1 even though worker-2 has newest updated_at, worker-1 still gets 1 visible actor (not 0!)
      const w1PsLim1 = await client.request<{ actors: Array<{ id: string }> }>({
        op: 'actor.ps',
        callerActorId: 'worker-1',
        filter: { showAll: true, limit: 1 },
      } as never);
      assert.equal(w1PsLim1.actors.length, 1);
      assert.ok(['agent1', 'proj-1', 'worker-1'].includes(w1PsLim1.actors[0]!.id));

      // Forbidden projectFilter on actor.ps -> PERMISSION_DENIED
      await assert.rejects(
        () =>
          client.request({
            op: 'actor.ps',
            callerActorId: 'worker-1',
            filter: { projectFilter: 'proj-2' },
          } as never),
        /PERMISSION_DENIED/,
      );

      // 4. Legacy project proj-1 receives same least-privilege visibility (cannot see worker-1, worker-2, proj-2)
      const proj1List = await client.request<{ actors: Array<{ id: string }> }>({
        op: 'actor.list',
        callerActorId: 'proj-1',
      } as never);
      assert.deepEqual(proj1List.actors.map((a) => a.id).sort(), ['agent1', 'proj-1']);

      // 5. Root & unauthenticated platform callers retain global visibility
      const rootList = await client.request<{ actors: Array<{ id: string }> }>({
        op: 'actor.list',
        callerActorId: 'agent1',
      } as never);
      assert.deepEqual(
        rootList.actors.map((a) => a.id).sort(),
        ['agent1', 'proj-1', 'proj-2', 'worker-1', 'worker-2'],
      );
      const rootPs = await client.request<{
        actors: Array<{ id: string }>;
      }>({
        op: 'actor.ps',
        callerActorId: 'agent1',
        filter: { showAll: true },
      } as never);
      assert.deepEqual(
        rootPs.actors.map((a) => a.id).sort(),
        ['agent1', 'proj-1', 'proj-2', 'worker-1', 'worker-2'],
      );

      const rootStatusW2 = await client.request<{ actorId: string }>({
        op: 'actor.status',
        callerActorId: 'agent1',
        targetActorId: 'worker-2',
      } as never);
      assert.equal(rootStatusW2.actorId, 'worker-2');

      const platformList = await client.request<{ actors: Array<{ id: string }> }>({
        op: 'actor.list',
      });
      assert.equal(platformList.actors.length, 5);
    } finally {
      await client.close();
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('blocks non-platform issue.update(deferUntil) and issue.close from clearing owner_signal=needs_decision or unresolved owner_requests', async () => {
    const dir = makeTmpDir('leaf-i4263-');
    const dbPath = path.join(dir, 'state.db');
    const kernelSock = path.join(dir, 'kernel.sock');

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath: kernelSock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    await kernel.start();
    const client = new KernelClient(kernelSock);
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

      // Issue A: assigned to worker-1 with owner_signal='needs_decision'
      const issueA = await client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: {
          title: 'Needs Owner decision',
          status: 'doing',
          assigneeId: 'worker-1',
          ownerSignal: 'needs_decision',
        },
      });

      // Issue B: assigned to worker-1 with an open owner_request authored by worker-1 itself
      const issueB = await client.request<{ id: string }>({
        op: 'issue.create',
        callerActorId: 'agent1',
        issue: {
          title: 'Issue with worker own open request',
          status: 'doing',
          assigneeId: 'worker-1',
          ownerSignal: 'quiet',
        },
      });
      const reqSeq = Number(
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
             VALUES ('user', 'worker-1', 'issue_say', ?, '{"text":"Need decision"}', ?, ?)`,
          )
          .run(issueB.id, Date.now(), Date.now()).lastInsertRowid,
      );
      db.raw
        .prepare(
          `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at)
           VALUES (?, ?, 1, 'worker-1', 'Need decision', ?)`,
        )
        .run(reqSeq, issueB.id, Date.now());

      const readIssueState = (id: string) =>
        db.raw
          .prepare(`SELECT status, owner_signal, defer_until, body FROM issues WHERE id = ?`)
          .get(id) as { status: string; owner_signal: string | null; defer_until: number | null; body: string };

      for (const targetId of [issueA.id, issueB.id]) {
        // 1. Worker deferUntil=-1 bypass -> PERMISSION_DENIED
        await assert.rejects(
          () =>
            client.request({
              op: 'issue.update',
              callerActorId: 'worker-1',
              issue: { id: targetId, deferUntil: -1 },
            } as never),
          /PERMISSION_DENIED/,
        );

        // 2. Worker timed deferUntil bypass -> PERMISSION_DENIED
        await assert.rejects(
          () =>
            client.request({
              op: 'issue.update',
              callerActorId: 'worker-1',
              issue: { id: targetId, deferUntil: Date.now() + 60_000 },
            } as never),
          /PERMISSION_DENIED/,
        );

        // 3. Worker direct close via issue.update -> PERMISSION_DENIED
        await assert.rejects(
          () =>
            client.request({
              op: 'issue.update',
              callerActorId: 'worker-1',
              issue: { id: targetId, status: 'done' },
            } as never),
          /PERMISSION_DENIED/,
        );

        // 4. Worker direct close via issue.close -> PERMISSION_DENIED
        await assert.rejects(
          () =>
            client.request({
              op: 'issue.close',
              callerActorId: 'worker-1',
              close: { issueId: targetId, status: 'cancelled', summary: 'sneaky cancel' },
            } as never),
          /PERMISSION_DENIED/,
        );

        // 5. Worker boundary.commit issueMutations defer/close -> PERMISSION_DENIED
        await assert.rejects(
          () =>
            client.request({
              op: 'boundary.commit',
              callerActorId: 'worker-1',
              boundary: {
                actorId: 'worker-1',
                issueMutations: [{ action: 'update', id: targetId, deferUntil: -1 }],
              },
            } as never),
          /PERMISSION_DENIED/,
        );
        await assert.rejects(
          () =>
            client.request({
              op: 'boundary.commit',
              callerActorId: 'worker-1',
              boundary: {
                actorId: 'worker-1',
                issueMutations: [{ action: 'update', id: targetId, status: 'done' }],
              },
            } as never),
          /PERMISSION_DENIED/,
        );
      }

      // Verify issueA remained intact in needs_decision & open
      const stateA = readIssueState(issueA.id);
      assert.equal(stateA.status, 'doing');
      assert.equal(stateA.owner_signal, 'needs_decision');
      assert.equal(stateA.defer_until, null);

      // Owner-visible content is protected even when the executor is a worker.
      await assert.rejects(client.request({
        op: 'issue.update',
        callerActorId: 'worker-1',
        issue: { id: issueA.id, body: 'Added diagnostic notes for Owner' },
      } as never), /PERMISSION_DENIED/);
      const stateAAfterBody = readIssueState(issueA.id);
      assert.equal(stateAAfterBody.body, stateA.body);
      assert.equal(stateAAfterBody.owner_signal, 'needs_decision');

      // Control 1: Root caller CAN defer issueA (clearing needs_decision -> quiet) and close issueA
      await client.request({
        op: 'issue.update',
        callerActorId: 'agent1',
        issue: { id: issueA.id, deferUntil: -1 },
      } as never);
      assert.equal(readIssueState(issueA.id).owner_signal, 'quiet');
      assert.equal(readIssueState(issueA.id).defer_until, -1);

      await client.request({
        op: 'issue.close',
        callerActorId: 'agent1',
        close: { issueId: issueA.id, status: 'done', summary: 'Closed by root' },
      } as never);
      assert.equal(readIssueState(issueA.id).status, 'done');

      // Control 2: Owner / local Gateway (unauthenticated local UDS, no callerActorId) CAN close issueB cleanly
      await client.request({
        op: 'issue.close',
        close: { issueId: issueB.id, status: 'done', summary: 'Closed by owner' },
      });
      assert.equal(readIssueState(issueB.id).status, 'done');
    } finally {
      await client.close();
      await kernel.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
