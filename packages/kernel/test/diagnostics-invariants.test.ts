import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  evaluateConservationInvariants,
} from '../src/protocol/handlers/diagnostics-invariants.ts';
import { openTempKernelDb, startTestKernel } from './helpers.ts';

describe('Diagnostic conservation checks', () => {
  it('detects all 4 conservation law violations with accurate project vs root scoping and zero false positives on clean state', () => {
    const tmp = openTempKernelDb('leaf-diagnostics-4laws-');
    try {
      const now = 1_760_000_000_000;
      const hourMs = 3_600_000;
      const dayMs = 86_400_000;
      const insActor = tmp.db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, status_line, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      insActor.run('root', 'root', 'Master', null, null, 'idle', null, now);
      insActor.run('proj-a', 'worker', 'Alpha', 'root', 'proj-a', 'idle', null, now);
      insActor.run('proj-b', 'worker', 'Beta', 'root', 'proj-b', 'idle', null, now);
      insActor.run('w-a-healthy', 'worker', 'WAH', 'proj-a', 'proj-a', 'idle', null, now);
      insActor.run('w-a-grandchild', 'worker', 'WAGC', 'w-a-healthy', 'proj-a', 'idle', null, now);
      insActor.run('w-a-linked', 'worker', 'WAL', null, 'proj-a', 'running', null, now);
      insActor.run('w-a-exited', 'worker', 'WAE', 'proj-a', 'proj-a', 'exited', null, now);
      insActor.run('w-a-held', 'worker', 'WAHeld', 'proj-a', 'proj-a', 'held', null, now);
      insActor.run('w-a-storm', 'worker', 'WAS', 'proj-a', 'proj-a', 'idle', '[turn_failed x3] agy_cli_exit_code:1', now - hourMs);
      insActor.run('w-b-healthy', 'worker', 'WBH', 'proj-b', 'proj-b', 'idle', null, now);
      insActor.run('w-b-storm', 'worker', 'WBS', 'proj-b', 'proj-b', 'held', '[turn_failed_exhausted x3] upstream timeout', now - hourMs);

      const insSync = tmp.db.raw.prepare(`INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'actor', ?, 'upsert', ?)`);
      for (let i = 0; i < 10; i += 1) {
        insSync.run(now - i * 60_000, 'w-a-healthy', JSON.stringify({ id: 'w-a-healthy', status: i % 2 === 0 ? 'running' : 'idle' }));
      }

      const insMsg = tmp.db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?)`);
      insMsg.run('m1', 'w-a-healthy', 'assistant', 'say', 'reply 1', now - hourMs, JSON.stringify({ usage: { inputTokens: 420 } }));
      insMsg.run('m2', 'w-a-healthy', 'assistant', 'say', 'reply 2', now - 2 * hourMs, JSON.stringify({ inputTokens: 150, contextTokens: 0 }));
      insMsg.run('m2b', 'w-a-healthy', 'assistant', 'say', 'reply 2b', now - 2 * hourMs, JSON.stringify({ usage: { inputTokens: 180, contextTokens: 0 } }));
      insMsg.run('m3', 'w-b-healthy', 'assistant', 'say', 'reply 3', now - hourMs, JSON.stringify({ usage: { inputTokens: 300 } }));
      insMsg.run('m4', 'w-a-healthy', 'assistant', 'say', 'ok 1', now - hourMs, JSON.stringify({ usage: { inputTokens: 420, contextTokens: 1000 } }));
      insMsg.run('m5', 'w-a-healthy', 'assistant', 'say', 'ok 2', now - hourMs, JSON.stringify({ inputTokens: 420, contextTokens: 1000 }));
      insMsg.run('m6', 'w-a-healthy', 'user', 'input', 'u1', now - hourMs, JSON.stringify({ usage: { inputTokens: 420 } }));
      insMsg.run('m7', 'w-a-healthy', 'assistant', 'say', 'old', now - 8 * dayMs, JSON.stringify({ usage: { inputTokens: 420 } }));

      const insIssue = tmp.db.raw.prepare(`INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)`);
      insIssue.run('I101', 101, 'Missing assignee', 'todo', 'ghost-worker', now, now);
      insIssue.run('I102', 102, 'Exited assignee', 'doing', 'w-a-exited', now, now);
      insIssue.run('I103', 103, 'Mismatched assignee', 'todo', 'w-b-healthy', now, now);
      insIssue.run('I105', 105, 'Held todo assignee', 'todo', 'w-a-held', now, now);
      insIssue.run('I104', 104, 'Held assignee', 'doing', 'w-b-storm', now, now);
      insIssue.run('I201', 201, 'Project owned', 'todo', 'proj-a', now, now);
      insIssue.run('I202', 202, 'Active child owned', 'doing', 'w-a-healthy', now, now);
      insIssue.run('I206', 206, 'Active grandchild owned', 'doing', 'w-a-grandchild', now, now);
      insIssue.run('I207', 207, 'Project-linked worker owned', 'doing', 'w-a-linked', now, now);
      insIssue.run('I203', 203, 'User owned', 'todo', 'proj-a', now, now);
      insIssue.run('I204', 204, 'Unassigned', 'todo', null, now, now);
      insIssue.run('I205', 205, 'Closed dead assignee', 'done', 'w-a-exited', now, now);

      insMsg.run('m-fail-1', 'w-a-exited', 'assistant', 'assistant', 'failed turn 1', now - hourMs, JSON.stringify({ failed: true }));
      insMsg.run('m-fail-2', 'w-a-exited', 'assistant', 'assistant', 'failed turn 2', now - 2 * hourMs, JSON.stringify({ failed: true }));
      for (let i = 0; i < 4; i += 1) {
        insMsg.run(`m-note-fp-${i}`, 'w-a-healthy', 'system', 'note', 'Investigated turn_failed and retry_exhausted behavior in docs', now - hourMs, JSON.stringify({ content: 'turn_failed retry_exhausted discussion note' }));
      }
      insMsg.run('m-fail-old1', 'w-a-healthy', 'system', 'turn_interrupted', 'old interrupt 1', now - 2 * dayMs, JSON.stringify({ failed: true }));
      insMsg.run('m-fail-old2', 'w-a-healthy', 'system', 'turn_interrupted', 'old interrupt 2', now - 2 * dayMs, JSON.stringify({ failed: true }));
      tmp.db.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, dedup_key, created_at) VALUES ('root', 'harness', 'alert', ?, ?, ?, ?)`)
        .run(JSON.stringify({ event: 'turn.retry_exhausted', actorId: 'proj-a' }), now - hourMs, 'turn_retry_exhausted:proj-a:1', now - hourMs);

      fs.writeFileSync(
        path.join(tmp.dir, 'runtime-state.json'),
        JSON.stringify({
          version: 1, stateRevision: 1, updatedAt: now - 10_000,
          pools: { agy: ['slot-1', 'slot-2'], codex: ['slot-c1', 'slot-c2'], claude: ['slot-k1', 'slot-k2'], expired: ['slot-e1', 'slot-e2'] },
          runtimes: {
            'slot-1': { cooldownUntil: now + 60_000, consecutive429s: 2, lastUsedAt: now - 10_000, last429At: now - 10_000 },
            'slot-2': { cooldownUntil: null, consecutive429s: 0, lastUsedAt: null, last429At: null },
            'slot-c1': { cooldownUntil: null, consecutive429s: 0, lastUsedAt: now - 10_000, last429At: now - 30_000 },
            'slot-c2': { cooldownUntil: null, consecutive429s: 0, lastUsedAt: now - 10_000, last429At: null },
            'slot-k1': { cooldownUntil: now + 60_000, consecutive429s: 1, lastUsedAt: now - 10_000, last429At: now - 10_000 },
            'slot-k2': { cooldownUntil: now + 60_000, consecutive429s: 1, lastUsedAt: now - 10_000, last429At: now - 10_000 },
            'slot-e1': { cooldownUntil: now - 60_000, consecutive429s: 1, lastUsedAt: now - 10_000, last429At: now - 70_000 },
            'slot-e2': { cooldownUntil: null, consecutive429s: 0, lastUsedAt: now - 10_000, last429At: null },
          },
        }),
      );
      tmp.db.raw.prepare(`INSERT INTO engine_health (engine, state, error_code, updated_at) VALUES (?, ?, ?, ?)`).run('delegate:agy', 'halted_fatal', 'ACCOUNT_FATAL_403', now - 10_000);

      const projReport = evaluateConservationInvariants(tmp.db.raw, { actorId: 'proj-a', actorKind: 'project', projectId: 'proj-a' }, now);
      const byLaw = new Map(projReport.checks.map((c) => [c.law, c]));
      assert.equal(projReport.scopeLabel, 'project:proj-a');

      const telA = byLaw.get('telemetry_conservation')!;
      assert.equal(telA.status, 'violation');
      assert.equal(telA.count, 3);
      assert.deepEqual(telA.samples, ['w-a-healthy(3)']);

      const ownA = byLaw.get('ownership_reachability')!;
      assert.equal(ownA.status, 'violation');
      assert.equal(ownA.count, 2);
      assert.ok(ownA.summary.includes('I102[exited:w-a-exited]'));
      assert.ok(ownA.summary.includes('I105[held:w-a-held]'));
      assert.ok(!ownA.summary.includes('I206'));
      assert.ok(!ownA.summary.includes('I207'));
      assert.ok(!ownA.summary.includes('I104'));

      const stormA = byLaw.get('restart_failure_storm')!;
      assert.equal(stormA.status, 'violation');
      assert.equal(stormA.count, 3);
      assert.ok(stormA.summary.includes('w-a-storm'));
      assert.ok(stormA.summary.includes('w-a-exited'));
      assert.ok(stormA.summary.includes('proj-a'));
      assert.ok(!stormA.summary.includes('w-a-healthy'));
      assert.ok(!stormA.summary.includes('w-b-storm'));

      const quotaA = byLaw.get('local_quota_imbalance')!;
      assert.equal(quotaA.status, 'violation');
      assert.equal(quotaA.count, 2);
      assert.ok(quotaA.summary.includes('pool:agy'));
      assert.ok(quotaA.summary.includes('engines(degraded=[delegate:agy:halted_fatal/ACCOUNT_FATAL_403])'));
      assert.ok(!quotaA.summary.includes('pool:codex'));
      assert.ok(!quotaA.summary.includes('pool:claude'));
      assert.ok(!quotaA.summary.includes('pool:expired'));

      const rootReport = evaluateConservationInvariants(tmp.db.raw, { actorId: 'root', actorKind: 'root', projectId: null }, now);
      const rootByLaw = new Map(rootReport.checks.map((c) => [c.law, c]));
      assert.equal(rootReport.scopeLabel, 'global');
      assert.equal(rootByLaw.get('telemetry_conservation')!.count, 4);
      assert.equal(rootByLaw.get('ownership_reachability')!.count, 4);
      assert.equal(rootByLaw.get('restart_failure_storm')!.count, 4);
      assert.equal(rootByLaw.get('local_quota_imbalance')!.count, 2);

    } finally {
      tmp.cleanup();
    }
  });

  it('detects structured turnRetry.exhausted & error/delegate markers while rejecting note false positives and stale slot counters', () => {
    const tmp = openTempKernelDb('leaf-diagnostics-retry-');
    try {
      const now = 1_760_000_000_000;
      const hourMs = 3_600_000;
      const insActor = tmp.db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`);
      insActor.run('root', 'root', 'Master', null, null, now);
      insActor.run('proj-x', 'worker', 'X', 'root', 'proj-x', now);
      insActor.run('w-exhausted', 'worker', 'WE', 'proj-x', 'proj-x', now);
      insActor.run('w-err-burst', 'worker', 'WEB', 'proj-x', 'proj-x', now);
      insActor.run('w-note-only', 'worker', 'WNO', 'proj-x', 'proj-x', now);

      const insMsg = tmp.db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?)`);
      insMsg.run('m-exh', 'w-exhausted', 'assistant', 'delegate', 'delegate retry exhausted', now - hourMs, JSON.stringify({ failed: true, turnRetry: { attempt: 3, maxAttempts: 3, exhausted: true } }));
      insMsg.run('m-err1', 'w-err-burst', 'system', 'error', 'boom 1', now - hourMs, '{}');
      insMsg.run('m-err2', 'w-err-burst', 'system', 'error', 'boom 2', now - hourMs, '{}');
      insMsg.run('m-n1', 'w-note-only', 'system', 'note', 'turn_failed note 1', now - hourMs, JSON.stringify({ content: 'turn_failed x5' }));
      insMsg.run('m-n2', 'w-note-only', 'system', 'note', 'retry_exhausted note 2', now - hourMs, JSON.stringify({ content: 'retry_exhausted' }));

      fs.writeFileSync(
        path.join(tmp.dir, 'runtime-state.json'),
        JSON.stringify({
          version: 1, stateRevision: 1, updatedAt: now - 1_000, pools: { agy: ['s1', 's2'] },
          runtimes: {
            s1: { cooldownUntil: null, consecutive429s: 0, lastUsedAt: now - 1_000, last429At: now - 60_000 },
            s2: { cooldownUntil: null, consecutive429s: 0, lastUsedAt: now - 1_000, last429At: now - 60_000 },
          },
        }),
      );

      const report = evaluateConservationInvariants(tmp.db.raw, { actorId: 'proj-x', actorKind: 'project', projectId: 'proj-x' }, now);
      const byLaw = new Map(report.checks.map((c) => [c.law, c]));
      const storm = byLaw.get('restart_failure_storm')!;
      assert.equal(storm.status, 'violation');
      assert.equal(storm.count, 2);
      assert.ok(storm.summary.includes('w-exhausted(failures:1/exhausted)'));
      assert.ok(storm.summary.includes('w-err-burst(failures:2)'));
      assert.ok(!storm.summary.includes('w-note-only'));
      assert.equal(byLaw.get('local_quota_imbalance')!.status, 'ok');
    } finally {
      tmp.cleanup();
    }
  });

  it('meets <25ms latency budget and uses expected SQLite indexes on a large fixture DB', () => {
    const tmp = openTempKernelDb('leaf-diagnostics-perf-');
    try {
      const now = 1_760_000_000_000;
      const dayMs = 86_400_000;
      tmp.db.raw.exec('BEGIN');
      const insActor = tmp.db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`);
      insActor.run('root', 'root', 'Master', null, null, now);
      insActor.run('proj-hot', 'worker', 'Hot', 'root', 'proj-hot', now);
      insActor.run('w-hot-1', 'worker', 'WH1', 'proj-hot', 'proj-hot', now);
      for (let i = 0; i < 40; i += 1) insActor.run(`proj-${i}`, 'worker', `P${i}`, 'root', `proj-${i}`, now - 10 * dayMs);

      const insIssue = tmp.db.raw.prepare(`INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at) VALUES (?, ?, ?, ?, 2, ?, ?, ?)`);
      for (let i = 0; i < 2_000; i += 1) insIssue.run(`I${i}`, i, `Issue ${i}`, i < 30 ? 'todo' : 'done', `proj-${i % 40}`, now, now);

      const insMsg = tmp.db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES (?, ?, 'assistant', 'assistant', 'ok', ?, ?)`);
      const cleanMeta = JSON.stringify({ usage: { inputTokens: 120, contextTokens: 1200 } });
      for (let i = 0; i < 25_000; i += 1) insMsg.run(`m${i}`, i % 250 === 0 ? 'w-hot-1' : `proj-${i % 40}`, now - (25_000 - i) * 30_000, cleanMeta);

      const insInbox = tmp.db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at) VALUES (?, 'root', 'message', '{}', ?, ?)`);
      for (let i = 0; i < 10_000; i += 1) {
        const ts = now - (10_000 - i) * 30_000;
        insInbox.run(`proj-${i % 40}`, ts, ts);
      }

      const insSync = tmp.db.raw.prepare(`INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, ?, ?, 'upsert', '{"status":"idle"}')`);
      for (let i = 0; i < 25_000; i += 1) insSync.run(now - (25_000 - i) * 10_000, i % 3 === 0 ? 'actor' : 'message', `proj-${i % 40}`);
      tmp.db.raw.exec('COMMIT');
      tmp.db.raw.exec('ANALYZE');

      const syncPlan = (
        tmp.db.raw.prepare(
          `EXPLAIN QUERY PLAN
           SELECT s.entity_id, COUNT(*) AS cnt
           FROM (SELECT entity_id, payload FROM sync_actions WHERE ts >= ? AND +entity_type = 'actor' ORDER BY ts DESC LIMIT 4000) s
           WHERE lower(s.payload) LIKE '%turn_failed%'
           GROUP BY s.entity_id HAVING COUNT(*) >= 2`,
        ).all(now - dayMs) as Array<{ detail: string }>
      ).map((r) => r.detail).join(' | ');
      assert.ok(syncPlan.includes('idx_sync_actions_ts'), syncPlan);
      assert.ok(!syncPlan.includes('idx_sync_actions_entity'), syncPlan);

      const projMsgPlan = (
        tmp.db.raw.prepare(
          `EXPLAIN QUERY PLAN
           WITH RECURSIVE subtree(id) AS (SELECT ? AS id UNION SELECT a.id FROM actors a JOIN subtree s ON a.parent_id = s.id)
           SELECT m.actor_id, COUNT(*) AS cnt FROM messages_meta m
           WHERE m.actor_id IN (SELECT id FROM subtree) AND m.created_at >= ?
           GROUP BY m.actor_id`,
        ).all('proj-hot', now - 7 * dayMs) as Array<{ detail: string }>
      ).map((r) => r.detail).join(' | ');
      assert.ok(projMsgPlan.includes('idx_messages_actor_created'), projMsgPlan);

      evaluateConservationInvariants(tmp.db.raw, { actorId: 'proj-hot', actorKind: 'project', projectId: 'proj-hot' }, now);
      const tProj = performance.now();
      const projReport = evaluateConservationInvariants(tmp.db.raw, { actorId: 'proj-hot', actorKind: 'project', projectId: 'proj-hot' }, now);
      assert.ok(performance.now() - tProj < 25);
      assert.ok(projReport.checks.every((c) => c.status === 'ok'));

      const tGlobal = performance.now();
      const globalReport = evaluateConservationInvariants(tmp.db.raw, { actorId: 'root', actorKind: 'root', projectId: null }, now);
      assert.ok(performance.now() - tGlobal < 25);
      assert.ok(globalReport.checks.every((c) => c.status === 'ok'));
    } finally {
      tmp.cleanup();
    }
  });

  it('degrades fail-safe when optional or legacy tables are missing', async () => {
    const bareDb = new DatabaseSync(':memory:');
    try {
      const bareReport = evaluateConservationInvariants(bareDb, { actorId: 'root', actorKind: 'root' }, Date.now());
      assert.equal(bareReport.checks.length, 4);
      for (const check of bareReport.checks) assert.equal(check.status, 'skipped');
    } finally {
      bareDb.close();
    }

    const h = await startTestKernel({ prefix: 'leaf-diagnostics-legacy-' });
    try {
      await h.client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: h.dir } });
      h.db.raw.exec('DROP TABLE IF EXISTS slot_health; DROP TABLE engine_health;');
      const report = evaluateConservationInvariants(h.db.raw, { actorId: 'root', actorKind: 'root' }, Date.now());
      assert.deepEqual(report.checks.map((check) => check.status), ['ok', 'ok', 'ok', 'skipped']);

    } finally {
      await h.cleanup();
    }
  });

  it('strictly flags doing, un-deferred/due todo, paused workers, and terminal/missing actors', () => {
    const tmp = openTempKernelDb('leaf-diagnostics-reach-');
    try {
      const now = 1_760_000_000_000;
      const insActor = tmp.db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
      insActor.run('root', 'root', 'Master', null, null, 'idle', now);
      insActor.run('proj-status', 'worker', 'StatusProj', 'root', 'proj-status', 'held', now);
      insActor.run('proj-status-p', 'worker', 'StatusHeldFuture', 'root', 'proj-status-p', 'held', now);
      insActor.run('proj-due', 'worker', 'DueProj', 'root', 'proj-due', 'held', now);
      insActor.run('proj-due-p', 'worker', 'DueHeldPast', 'root', 'proj-due-p', 'held', now);
      insActor.run('proj-workers', 'worker', 'WorkersProj', 'root', 'proj-workers', 'idle', now);
      insActor.run('w-held', 'worker', 'HeldW', 'proj-workers', 'proj-workers', 'held', now);
      insActor.run('w-held-2', 'worker', 'HeldW2', 'proj-workers', 'proj-workers', 'held', now);
      insActor.run('proj-exited', 'worker', 'ExitedProj', 'root', 'proj-exited', 'exited', now);
      insActor.run('proj-closed', 'worker', 'ClosedProj', 'root', 'proj-closed', 'closed', now);
      insActor.run('proj-killed', 'worker', 'KilledProj', 'root', 'proj-killed', 'killed', now);

      const insIssue = tmp.db.raw.prepare(`INSERT INTO issues (id, num, title, status, priority, assignee_id, defer_until, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`);
      insIssue.run('I401', 401, 'Doing on held proj', 'doing', 'proj-status', -1, now, now);
      insIssue.run('I402', 402, 'Review on held proj', 'doing', 'proj-status', -1, now, now);
      insIssue.run('I403', 403, 'Doing on parked proj', 'doing', 'proj-status-p', now + 60_000, now, now);
      insIssue.run('I404', 404, 'Review on parked proj', 'doing', 'proj-status-p', now + 60_000, now, now);
      insIssue.run('I411', 411, 'Todo null defer', 'todo', 'proj-due', null, now, now);
      insIssue.run('I412', 412, 'Todo zero defer', 'todo', 'proj-due', 0, now, now);
      insIssue.run('I413', 413, 'Todo exact now defer', 'todo', 'proj-due', now, now, now);
      insIssue.run('I414', 414, 'Todo past defer', 'todo', 'proj-due-p', now - 1, now, now);
      insIssue.run('I415', 415, 'Todo invalid negative defer', 'todo', 'proj-due-p', -2, now, now);
      insIssue.run('I421', 421, 'Deferred todo on held worker', 'todo', 'w-held', -1, now, now);
      insIssue.run('I422', 422, 'Deferred todo on second held worker', 'todo', 'w-held-2', now + 60_000, now, now);
      insIssue.run('I423', 423, 'Review on held worker', 'doing', 'w-held', null, now, now);
      insIssue.run('I431', 431, 'Deferred todo on exited proj', 'todo', 'proj-exited', -1, now, now);
      insIssue.run('I432', 432, 'Deferred todo on closed proj', 'todo', 'proj-closed', now + 60_000, now, now);
      insIssue.run('I433', 433, 'Deferred todo on killed proj', 'todo', 'proj-killed', -1, now, now);
      insIssue.run('I434', 434, 'Deferred todo on missing actor', 'todo', 'ghost-actor', -1, now, now);

      const getOwn = (actorId: string, actorKind: 'root' | 'project' = 'project') =>
        evaluateConservationInvariants(tmp.db.raw, { actorId, actorKind, projectId: actorKind === 'project' ? actorId : null }, now).checks.find((c) => c.law === 'ownership_reachability')!;

      assert.deepEqual([...getOwn('proj-status').samples].sort(), ['I401[held:proj-status]', 'I402[held:proj-status]']);
      assert.deepEqual([...getOwn('proj-status-p').samples].sort(), ['I403[held:proj-status-p]', 'I404[held:proj-status-p]']);
      assert.deepEqual([...getOwn('proj-due').samples].sort(), ['I411[held:proj-due]', 'I412[held:proj-due]', 'I413[held:proj-due]']);
      assert.deepEqual([...getOwn('proj-due-p').samples].sort(), ['I414[held:proj-due-p]', 'I415[held:proj-due-p]']);
      assert.deepEqual([...getOwn('proj-workers').samples].sort(), ['I421[held:w-held]', 'I422[held:w-held-2]', 'I423[held:w-held]']);
      assert.deepEqual(getOwn('proj-exited').samples, ['I431[exited:proj-exited]']);
      assert.deepEqual(getOwn('proj-closed').samples, ['I432[closed:proj-closed]']);
      assert.deepEqual(getOwn('proj-killed').samples, ['I433[killed:proj-killed]']);
      assert.equal(getOwn('root', 'root').count, 16);
    } finally {
      tmp.cleanup();
    }
  });

  it('detects cooldownByFamily imbalance, auto-recovers expired cooldowns, reads 403 sentinels, and ignores dead slot_health', () => {
    const tmp = openTempKernelDb('leaf-diagnostics-quota-');
    try {
      const now = 1_760_000_000_000;
      tmp.db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES ('root', 'root', 'Master', NULL, NULL, 'idle', ?)`).run(now);
      const evalQuota = (ts: number) => evaluateConservationInvariants(tmp.db.raw, { actorId: 'root', actorKind: 'root' }, ts).checks.find((c) => c.law === 'local_quota_imbalance')!;
      const statePath = path.join(tmp.dir, 'runtime-state.json');

      tmp.db.raw.exec(`
        CREATE TABLE IF NOT EXISTS slot_health (
          pool TEXT NOT NULL, slot_id TEXT NOT NULL, state TEXT NOT NULL, cooldown_until INTEGER,
          cooldown_streak INTEGER NOT NULL DEFAULT 0, http_status INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY (pool, slot_id)
        ) STRICT;
      `);
      tmp.db.raw
        .prepare(`INSERT INTO slot_health (pool, slot_id, state, cooldown_until, cooldown_streak, http_status, updated_at) VALUES ('agy', 'dead-1', 'cooldown', ?, 2, 429, ?), ('agy', 'dead-2', 'healthy', NULL, 0, NULL, ?)`)
        .run(now + 120_000, now - 1_000, now - 1_000);
      assert.equal(evalQuota(now).status, 'ok');

      const claudeUntil = now + 90_000;
      fs.writeFileSync(statePath, JSON.stringify({
        version: 1, stateRevision: 10, updatedAt: now, pools: { agy: ['agy-01', 'agy-02'] },
        runtimes: { 'agy-01': { cooldownUntil: null, consecutive429s: 0, lastUsedAt: now - 1_000, last429At: null, cooldownByFamily: { claude: { cooldownUntil: claudeUntil, consecutive429s: 2, last429AtMs: now - 500 } } } },
      }));
      const famImbal = evalQuota(now);
      assert.equal(famImbal.status, 'violation');
      assert.equal(famImbal.count, 1);
      assert.ok(famImbal.summary.includes('pool:agy/claude(stressed=[agy-01:cooldown/429],clean_siblings=[agy-02:healthy])'));
      assert.ok(!famImbal.summary.includes('gemini'));
      assert.ok(!famImbal.summary.includes('pool:agy('));
      assert.equal(evalQuota(claudeUntil).status, 'ok');

      fs.writeFileSync(statePath, JSON.stringify({
        version: 1, stateRevision: 11, updatedAt: now, pools: { agy: ['agy-01', 'agy-02'] },
        runtimes: {
          'agy-01': { cooldownUntil: null, consecutive429s: 0, lastUsedAt: now - 1_000, last429At: null, cooldownByFamily: { claude: { cooldownUntil: claudeUntil, consecutive429s: 1, last429AtMs: now - 500 } } },
          'agy-02': { cooldownUntil: null, consecutive429s: 0, lastUsedAt: now - 1_000, last429At: null, cooldownByFamily: { claude: { cooldownUntil: claudeUntil + 30_000, consecutive429s: 1, last429AtMs: now - 400 } } },
        },
      }));
      assert.equal(evalQuota(now).status, 'ok');

      fs.writeFileSync(statePath, JSON.stringify({ version: 1, stateRevision: 12, updatedAt: now, pools: { agy: ['agy-01', 'agy-02'] }, runtimes: {} }));
      fs.mkdirSync(path.join(tmp.dir, 'locks'), { recursive: true });
      fs.writeFileSync(path.join(tmp.dir, 'locks', 'runtime-halted-agy-01.json'), JSON.stringify({ runtimeId: 'agy-01', agentType: 'agy', haltedAt: now - 5_000, reason: '403 suspended', errorCode: 'ACCOUNT_FATAL_403' }));
      assert.ok(evalQuota(now).summary.includes('pool:agy(stressed=[agy-01:halted_fatal/ACCOUNT_FATAL_403],clean_siblings=[agy-02:healthy])'));

      fs.writeFileSync(path.join(tmp.dir, 'locks', 'runtime-halted-agy-02.json'), JSON.stringify({ runtimeId: 'agy-02', agentType: 'agy', haltedAt: now - 2_000, reason: '403 suspended', errorCode: 'ACCOUNT_FATAL_403' }));
      assert.ok(evalQuota(now).summary.includes('pool:agy(degraded=['));

      fs.writeFileSync(statePath, JSON.stringify({
        version: 1, stateRevision: 13, updatedAt: now, pools: { agy: ['agy-03', 'agy-04'] },
        runtimes: {
          'agy-01': { cooldownUntil: now + 60_000, consecutive429s: 3, lastUsedAt: now - 1_000, last429At: now - 500 },
          'agy-03': { cooldownUntil: null, consecutive429s: 0, lastUsedAt: now - 1_000, last429At: null },
        },
      }));
      assert.equal(evalQuota(now).status, 'ok');

      fs.rmSync(path.join(tmp.dir, 'locks'), { recursive: true, force: true });
      fs.mkdirSync(path.join(tmp.dir, 'locks'), { recursive: true });
      fs.writeFileSync(path.join(tmp.dir, 'locks', 'runtime-halted-agy-01.json'), JSON.stringify({ runtimeId: 'agy-01', agentType: 'agy', haltedAt: now - 5_000, reason: '403 suspended', errorCode: 'ACCOUNT_FATAL_403' }));
      fs.writeFileSync(statePath, JSON.stringify({
        version: 1, stateRevision: 14, updatedAt: now, pools: { agy: ['agy-01', 'agy-02'] },
        runtimes: { 'agy-01': { cooldownUntil: null, consecutive429s: 0, lastUsedAt: now - 1_000, last429At: null, cooldownByFamily: { claude: { cooldownUntil: claudeUntil, consecutive429s: 2, last429AtMs: now - 600 } } } },
      }));
      const noDouble = evalQuota(now);
      assert.equal(noDouble.count, 1);
      assert.ok(noDouble.summary.includes('pool:agy(stressed=[agy-01:halted_fatal/ACCOUNT_FATAL_403],clean_siblings=[agy-02:healthy])'));
      assert.ok(!noDouble.summary.includes('pool:agy/claude'));

      fs.writeFileSync(statePath, JSON.stringify({
        version: 1, stateRevision: 15, updatedAt: now, pools: { agy: ['agy-01', 'agy-02', 'agy-03'] },
        runtimes: { 'agy-02': { cooldownUntil: null, consecutive429s: 0, lastUsedAt: now - 1_000, last429At: null, cooldownByFamily: { claude: { cooldownUntil: claudeUntil, consecutive429s: 1, last429AtMs: now - 500 } } } },
      }));
      const threeSlot = evalQuota(now);
      assert.equal(threeSlot.count, 2);
      assert.ok(threeSlot.summary.includes('pool:agy(stressed=[agy-01:halted_fatal/ACCOUNT_FATAL_403]'));
      assert.ok(threeSlot.summary.includes('pool:agy/claude(stressed=[agy-02:cooldown/429],clean_siblings=[agy-03:healthy])'));
    } finally {
      tmp.cleanup();
    }
  });
});
