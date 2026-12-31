import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import * as platformIndex from '../../platform/src/index.ts';
import * as platformObservability from '../../platform/src/observability.ts';
import { KernelClient, KernelServer, openKernelDb } from '../src/index.ts';
import {
  evaluateConservationInvariants,
  extractRetryExhaustedActor,
} from '../src/protocol/handlers/diagnostics-invariants.ts';
import {
  execSystemDiagnostics,
  SELF_AUDIT_CACHE_MAX_ENTRIES,
  SELF_AUDIT_CACHE_TTL_MS,
  type SystemDiagnosticsResult,
} from '../src/protocol/handlers/system-diagnostics.ts';
import { makeDiagCtx, openTempKernelDb, startTestKernel } from './helpers.ts';

describe('selfAudit TTL cache: isolation, refresh, LRU eviction, and snapshot immutability', () => {
  it('caches selfAudit per DB+scope for 15s, supports refresh:true, isolates DB instances, and evicts LRU above 16 scopes', async () => {
    const kA = await startTestKernel({ prefix: 'leaf-cache-a-', serverOptions: { sandboxMode: 'local' } });
    const kB = await startTestKernel({ prefix: 'leaf-cache-b-', serverOptions: { sandboxMode: 'local' } });

    const realDateNow = Date.now;
    let fakeNow = 1_800_000_000_000;
    Date.now = () => fakeNow;

    try {
      await kA.client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'RootA', status: 'idle' } });
      await kB.client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'RootB', status: 'idle' } });

      kB.db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('big-b', 'agent1', 'assistant', 'assistant', 'big', ?, ?)`,
        )
        .run(fakeNow - 1000, JSON.stringify({ pad: 'B'.repeat(40_000) }));

      const firstA = await kA.client.request<SystemDiagnosticsResult>({
        op: 'system.diagnostics',
        actorId: 'agent1',
        probeGateway: false,
        probeExecd: false,
      });
      assert.equal(firstA.selfAudit.cached, false);
      assert.equal(firstA.selfAudit.evaluatedAt, fakeNow);
      assert.equal(firstA.selfAudit.dbHealth.oversizedMetaRowsGt32k, 0);

      const firstB = await kB.client.request<SystemDiagnosticsResult>({
        op: 'system.diagnostics',
        actorId: 'agent1',
        probeGateway: false,
        probeExecd: false,
      });
      assert.equal(firstB.selfAudit.cached, false);
      assert.equal(firstB.selfAudit.dbHealth.oversizedMetaRowsGt32k, 1);

      fakeNow += 5_000;
      kA.db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('big-a', 'agent1', 'assistant', 'assistant', 'big', ?, ?)`,
        )
        .run(fakeNow - 100, JSON.stringify({ pad: 'A'.repeat(40_000) }));

      const tHit = performance.now();
      const cachedA = await kA.client.request<SystemDiagnosticsResult>({
        op: 'system.diagnostics',
        actorId: 'agent1',
        probeGateway: false,
        probeExecd: false,
      });
      const hitWallMs = performance.now() - tHit;
      assert.equal(cachedA.selfAudit.cached, true);
      assert.equal(cachedA.selfAudit.evaluatedAt, firstA.selfAudit.evaluatedAt, 'cache hit must return original evaluatedAt');
      assert.equal(cachedA.selfAudit.dbHealth.oversizedMetaRowsGt32k, 0, 'cache hit must not re-run DB scan');
      assert.ok(hitWallMs < 50, `cached RPC should be fast, took ${hitWallMs.toFixed(2)}ms`);

      fakeNow += 1_000;
      const refreshedA = await kA.client.request<SystemDiagnosticsResult>({
        op: 'system.diagnostics',
        actorId: 'agent1',
        probeGateway: false,
        probeExecd: false,
        refresh: true,
      });
      assert.equal(refreshedA.selfAudit.cached, false);
      assert.equal(refreshedA.selfAudit.evaluatedAt, fakeNow);
      assert.equal(refreshedA.selfAudit.dbHealth.oversizedMetaRowsGt32k, 1);

      fakeNow += 1_000;
      const afterRefreshHit = await kA.client.request<SystemDiagnosticsResult>({
        op: 'system.diagnostics',
        actorId: 'agent1',
        probeGateway: false,
        probeExecd: false,
      });
      assert.equal(afterRefreshHit.selfAudit.cached, true);
      assert.equal(afterRefreshHit.selfAudit.evaluatedAt, refreshedA.selfAudit.evaluatedAt);
      assert.equal(afterRefreshHit.selfAudit.dbHealth.oversizedMetaRowsGt32k, 1);

      fakeNow = refreshedA.selfAudit.evaluatedAt + SELF_AUDIT_CACHE_TTL_MS;
      const expiredA = await kA.client.request<SystemDiagnosticsResult>({
        op: 'system.diagnostics',
        actorId: 'agent1',
        probeGateway: false,
        probeExecd: false,
      });
      assert.equal(expiredA.selfAudit.cached, false);
      assert.equal(expiredA.selfAudit.evaluatedAt, fakeNow);

      for (let i = 0; i < SELF_AUDIT_CACHE_MAX_ENTRIES + 1; i += 1) {
        const pid = `proj-${i}`;
        await kA.client.request({
          op: 'actor.upsert',
          actor: { id: pid, kind: 'root', name: pid, parentId: null, projectId: null, status: 'idle' },
        });
      }
      for (let i = 0; i < SELF_AUDIT_CACHE_MAX_ENTRIES; i += 1) {
        const r = await kA.client.request<SystemDiagnosticsResult>({
          op: 'system.diagnostics',
          actorId: `proj-${i}`,
          probeGateway: false,
          probeExecd: false,
        });
        assert.equal(r.selfAudit.cached, false);
      }
      const touchProj0 = await kA.client.request<SystemDiagnosticsResult>({
        op: 'system.diagnostics',
        actorId: 'proj-0',
        probeGateway: false,
        probeExecd: false,
      });
      assert.equal(touchProj0.selfAudit.cached, true);

      const insertProj16 = await kA.client.request<SystemDiagnosticsResult>({
        op: 'system.diagnostics',
        actorId: `proj-${SELF_AUDIT_CACHE_MAX_ENTRIES}`,
        probeGateway: false,
        probeExecd: false,
      });
      assert.equal(insertProj16.selfAudit.cached, false);

      const checkProj0 = await kA.client.request<SystemDiagnosticsResult>({
        op: 'system.diagnostics',
        actorId: 'proj-0',
        probeGateway: false,
        probeExecd: false,
      });
      assert.equal(checkProj0.selfAudit.cached, true, 'MRU proj-0 must remain cached');

      const checkProj1 = await kA.client.request<SystemDiagnosticsResult>({
        op: 'system.diagnostics',
        actorId: 'proj-1',
        probeGateway: false,
        probeExecd: false,
      });
      assert.equal(checkProj1.selfAudit.cached, false, 'LRU proj-1 must have been evicted');
    } finally {
      Date.now = realDateNow;
      await kA.cleanup();
      await kB.cleanup();
    }
  });

  it('structuredClone prevents in-process callers from mutating cached selfAudit snapshots', async () => {
    const { db, cleanup } = openTempKernelDb('leaf-cache-clone-');
    try {
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES ('agent1', 'root', 'Root', NULL, NULL, 'idle', ?)`)
        .run(Date.now());
      const ctx = makeDiagCtx(db);

      const fresh = await execSystemDiagnostics(ctx, { actorId: 'agent1', probeGateway: false, probeExecd: false });
      assert.equal(fresh.selfAudit.cached, false);
      const origCount = fresh.selfAudit.invariants.checks.length;
      assert.ok(origCount > 0);
      fresh.selfAudit.invariants.checks.length = 0;

      const hit1 = await execSystemDiagnostics(ctx, { actorId: 'agent1', probeGateway: false, probeExecd: false });
      assert.equal(hit1.selfAudit.cached, true);
      assert.equal(hit1.selfAudit.invariants.checks.length, origCount, 'mutating fresh result must not corrupt cache');
      hit1.selfAudit.invariants.checks.length = 0;

      const hit2 = await execSystemDiagnostics(ctx, { actorId: 'agent1', probeGateway: false, probeExecd: false });
      assert.equal(hit2.selfAudit.cached, true);
      assert.equal(hit2.selfAudit.invariants.checks.length, origCount, 'mutating cached hit must not corrupt cache');
    } finally {
      cleanup();
    }
  });
});

describe('restart_failure_storm: interrupt filtering, terminal exclusion, alert attribution, and recovery state machine', () => {
  it('excludes non-fault user_abort/user_input_interrupt/drain interrupts while preserving real failures and exhausted retries', () => {
    const { db, cleanup } = openTempKernelDb('leaf-storm-nonfault-');
    try {
      const now = 1_800_000_000_000;
      const minMs = 60_000;
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
      );
      insActor.run('root', 'root', 'Root', null, null, now);
      insActor.run('a-clean-int', 'worker', 'CleanInt', 'root', null, now);
      insActor.run('a-user-abort', 'worker', 'UserAbort', 'root', null, now);
      insActor.run('a-real-int', 'worker', 'RealInt', 'root', null, now);
      insActor.run('a-exhausted-abort', 'worker', 'ExhAbort', 'root', null, now);

      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );

      insMsg.run('m1', 'a-clean-int', 'system', 'turn_interrupted', 'graceful', now - 10 * minMs, JSON.stringify({}));
      insMsg.run('m2', 'a-clean-int', 'system', 'turn_interrupted', 'graceful 2', now - 5 * minMs, JSON.stringify({ abortReason: 'other' }));

      insMsg.run('m3', 'a-user-abort', 'system', 'turn_interrupted', 'user stop', now - 20 * minMs, JSON.stringify({ failed: true, abortReason: 'user_abort' }));
      insMsg.run('m4', 'a-user-abort', 'system', 'turn_interrupted', 'new input', now - 15 * minMs, JSON.stringify({ failed: true, abortReason: 'user_input_interrupt' }));
      insMsg.run('m5', 'a-user-abort', 'system', 'turn_interrupted', 'drain stop', now - 10 * minMs, JSON.stringify({ turnRetry: { attempt: 1 }, abortReason: 'drain' }));
      insMsg.run('m6', 'a-user-abort', 'assistant', 'assistant', 'aborted', now - 8 * minMs, JSON.stringify({ failed: true, abortReason: 'user_abort' }));
      insMsg.run('m7', 'a-user-abort', 'assistant', 'delegate', 'drained', now - 6 * minMs, JSON.stringify({ failed: true, abortReason: 'drain' }));

      for (const reason of ['kernel_restart_mid_turn', 'runner_sigterm', 'node_sigterm', 'node_sigint', 'drain_timeout', 'runner_disconnected_during_drain']) {
        insMsg.run(reason, 'a-clean-int', 'system', 'turn_interrupted', reason, now - minMs,
          JSON.stringify({ aborted: true, turnRetry: { attempt: 1, reason, exhausted: false } }));
      }

      insMsg.run('m8', 'a-real-int', 'system', 'turn_interrupted', 'crash 1', now - 15 * minMs, JSON.stringify({ failed: true, abortReason: 'process_crash' }));
      insMsg.run('m9', 'a-real-int', 'system', 'turn_interrupted', 'crash 2', now - 10 * minMs, JSON.stringify({ failed: true, abortReason: 'timeout' }));

      insMsg.run(
        'm10',
        'a-exhausted-abort',
        'assistant',
        'assistant',
        'exhausted',
        now - 10 * minMs,
        JSON.stringify({ failed: true, abortReason: 'user_abort', turnRetry: { attempt: 3, exhausted: true } }),
      );

      const report = evaluateConservationInvariants(db.raw, { actorId: 'root', actorKind: 'root' }, now);
      const storm = report.checks.find((c) => c.law === 'restart_failure_storm')!;
      assert.equal(storm.status, 'violation');
      assert.equal(storm.count, 2);
      assert.ok(storm.samples.some((s) => s.startsWith('a-real-int(')));
      assert.ok(storm.samples.some((s) => s.startsWith('a-exhausted-abort(')));
      assert.ok(!storm.samples.some((s) => s.startsWith('a-clean-int(')));
      assert.ok(!storm.samples.some((s) => s.startsWith('a-user-abort(')));
    } finally {
      cleanup();
    }
  });

  it('classifies recovered 2h..24h historical storms as OK while keeping unrecovered, dirty status_line, and <2h storms as violations', () => {
    const { db, cleanup } = openTempKernelDb('leaf-storm-recovery-');
    try {
      const now = 1_800_000_000_000;
      const hourMs = 3_600_000;
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, status_line, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?, ?)`,
      );
      insActor.run('root', 'root', 'Root', null, null, null, now);
      insActor.run('proj-rec', 'worker', 'ProjRec', 'root', 'proj-rec', null, now);
      insActor.run('proj-clean', 'worker', 'ProjClean', 'root', 'proj-clean', null, now);
      insActor.run('proj-active', 'worker', 'ProjActive', 'root', 'proj-active', null, now);

      insActor.run('w-rec-msg', 'worker', 'WRecMsg', 'proj-rec', 'proj-rec', null, now);
      insActor.run('w-rec-inbox', 'worker', 'WRecInbox', 'proj-rec', 'proj-rec', null, now);
      insActor.run('w-rec-sync', 'worker', 'WRecSync', 'proj-rec', 'proj-rec', null, now);

      insActor.run('w-act-recent', 'worker', 'WActRecent', 'proj-active', 'proj-active', null, now);
      insActor.run('w-act-noclean', 'worker', 'WActNoClean', 'proj-active', 'proj-active', null, now);
      insActor.run('w-act-status', 'worker', 'WActStatus', 'proj-active', 'proj-active', '[turn_failed x3] boom', now - 4 * hourMs);
      insActor.run('w-act-relapse', 'worker', 'WActRelapse', 'proj-active', 'proj-active', null, now);

      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );

      insMsg.run('rm1', 'w-rec-msg', 'assistant', 'assistant', 'fail 1', now - 5 * hourMs, JSON.stringify({ failed: true }));
      insMsg.run('rm2', 'w-rec-msg', 'assistant', 'assistant', 'fail 2', now - 4 * hourMs, JSON.stringify({ failed: true }));
      insMsg.run('rm3', 'w-rec-msg', 'assistant', 'assistant', 'healthy reply', now - 1 * hourMs, JSON.stringify({ exitCode: 0 }));

      db.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, dedup_key, created_at)
           VALUES ('root', 'harness', 'alert', ?, ?, ?, ?)`,
        )
        .run(
          JSON.stringify({ event: 'turn.retry_exhausted', actorId: 'w-rec-inbox' }),
          now - 4 * hourMs,
          'turn_retry_exhausted:w-rec-inbox:1',
          now - 4 * hourMs,
        );
      insMsg.run('ri1', 'w-rec-inbox', 'assistant', 'delegate', 'clean delegate', now - 2.5 * hourMs, JSON.stringify({}));

      const insSync = db.raw.prepare(
        `INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'actor', ?, 'upsert', ?)`,
      );
      insSync.run(now - 5 * hourMs, 'w-rec-sync', JSON.stringify({ status_line: 'turn_failed x2' }));
      insSync.run(now - 4.5 * hourMs, 'w-rec-sync', JSON.stringify({ status_line: 'turn_failed x3' }));
      insMsg.run('rs1', 'w-rec-sync', 'assistant', 'assistant', 'back to normal', now - 3 * hourMs, '');

      insMsg.run('ar1', 'w-act-recent', 'assistant', 'assistant', 'fail 1', now - 1.5 * hourMs, JSON.stringify({ failed: true }));
      insMsg.run('ar2', 'w-act-recent', 'assistant', 'assistant', 'fail 2', now - 1 * hourMs, JSON.stringify({ failed: true }));
      insMsg.run('ar3', 'w-act-recent', 'assistant', 'assistant', 'ok', now - 600_000, JSON.stringify({ exitCode: 0 }));

      insMsg.run('an1', 'w-act-noclean', 'assistant', 'assistant', 'fail 1', now - 5 * hourMs, JSON.stringify({ failed: true }));
      insMsg.run('an2', 'w-act-noclean', 'assistant', 'assistant', 'fail 2', now - 4 * hourMs, JSON.stringify({ failed: true }));

      insMsg.run('as1', 'w-act-status', 'assistant', 'assistant', 'ok', now - 1 * hourMs, JSON.stringify({ exitCode: 0 }));

      insMsg.run('al1', 'w-act-relapse', 'assistant', 'assistant', 'fail 1', now - 6 * hourMs, JSON.stringify({ failed: true }));
      insMsg.run('al2', 'w-act-relapse', 'assistant', 'assistant', 'fail 2', now - 5.5 * hourMs, JSON.stringify({ failed: true }));
      insMsg.run('al3', 'w-act-relapse', 'assistant', 'assistant', 'ok', now - 5 * hourMs, JSON.stringify({ exitCode: 0 }));
      insMsg.run('al4', 'w-act-relapse', 'assistant', 'assistant', 'fail 3', now - 3 * hourMs, JSON.stringify({ failed: true }));

      const cleanStorm = evaluateConservationInvariants(
        db.raw,
        { actorId: 'proj-clean', actorKind: 'project', projectId: 'proj-clean' },
        now,
      ).checks.find((c) => c.law === 'restart_failure_storm')!;
      assert.equal(cleanStorm.status, 'ok');
      assert.equal(cleanStorm.count, 0);
      assert.equal(cleanStorm.summary, '0 active failure storms');
      assert.deepEqual(cleanStorm.samples, []);

      const recStorm = evaluateConservationInvariants(
        db.raw,
        { actorId: 'proj-rec', actorKind: 'project', projectId: 'proj-rec' },
        now,
      ).checks.find((c) => c.law === 'restart_failure_storm')!;
      assert.equal(recStorm.status, 'ok');
      assert.equal(recStorm.count, 0);
      assert.equal(recStorm.summary, '0 active failure storms (3 recovered in 24h)');
      assert.deepEqual(recStorm.samples, []);

      const activeStorm = evaluateConservationInvariants(
        db.raw,
        { actorId: 'proj-active', actorKind: 'project', projectId: 'proj-active' },
        now,
      ).checks.find((c) => c.law === 'restart_failure_storm')!;
      assert.equal(activeStorm.status, 'violation');
      assert.equal(activeStorm.count, 4);
      for (const id of ['w-act-recent', 'w-act-noclean', 'w-act-status', 'w-act-relapse']) {
        assert.ok(activeStorm.samples.some((s) => s.startsWith(`${id}(`)), `expected ${id} in samples: ${activeStorm.samples}`);
      }

      const globalStorm = evaluateConservationInvariants(
        db.raw,
        { actorId: 'root', actorKind: 'root' },
        now,
      ).checks.find((c) => c.law === 'restart_failure_storm')!;
      assert.equal(globalStorm.status, 'violation');
      assert.equal(globalStorm.count, 4);
      assert.ok(globalStorm.summary.includes('3 recovered in 24h'), `expected recovered note in summary: ${globalStorm.summary}`);
      for (const id of ['w-rec-msg', 'w-rec-inbox', 'w-rec-sync']) {
        assert.ok(!globalStorm.samples.some((s) => s.startsWith(`${id}(`)), `recovered ${id} must not appear in samples`);
      }
    } finally {
      cleanup();
    }
  });

  it('rejects aborted/timedOut/accountFatal/retrying turns as recovery and counts exhausted turn_interrupted even on drain', () => {
    const { db, cleanup } = openTempKernelDb('leaf-storm-r1-b1-b2-');
    try {
      const now = 1_800_000_000_000;
      const hourMs = 3_600_000;
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
      );
      insActor.run('root', 'root', 'Root', null, null, now);
      insActor.run('w-b1-aborted', 'worker', 'B1Aborted', 'root', null, now);
      insActor.run('w-b1-timedout', 'worker', 'B1TimedOut', 'root', null, now);
      insActor.run('w-b1-fatal', 'worker', 'B1Fatal', 'root', null, now);
      insActor.run('w-b1-retry', 'worker', 'B1Retry', 'root', null, now);
      insActor.run('w-b2-exh-drain', 'worker', 'B2ExhDrain', 'root', null, now);
      insActor.run('w-b2-nonexh-drain', 'worker', 'B2NonExhDrain', 'root', null, now);
      insActor.run('w-b2-nonexh-asst', 'worker', 'B2NonExhAsst', 'root', null, now);

      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const id of ['w-b1-aborted', 'w-b1-timedout', 'w-b1-fatal', 'w-b1-retry']) {
        insMsg.run(`${id}-f1`, id, 'assistant', 'assistant', 'fail 1', now - 5 * hourMs, JSON.stringify({ failed: true }));
        insMsg.run(`${id}-f2`, id, 'assistant', 'assistant', 'fail 2', now - 4 * hourMs, JSON.stringify({ failed: true }));
      }
      insMsg.run('b1-a', 'w-b1-aborted', 'assistant', 'assistant', 'aborted', now - 1 * hourMs, JSON.stringify({ aborted: true }));
      insMsg.run('b1-t', 'w-b1-timedout', 'assistant', 'delegate', 'timed out', now - 1 * hourMs, JSON.stringify({ timedOut: true }));
      insMsg.run(
        'b1-f',
        'w-b1-fatal',
        'assistant',
        'assistant',
        'account fatal',
        now - 1 * hourMs,
        JSON.stringify({ accountFatal: { code: 'ACCOUNT_FATAL_403' } }),
      );
      insMsg.run(
        'b1-r',
        'w-b1-retry',
        'assistant',
        'assistant',
        'mid retry',
        now - 3 * hourMs,
        JSON.stringify({ turnRetry: { attempt: 1, maxAttempts: 3, exhausted: false } }),
      );

      insMsg.run(
        'b2-exh',
        'w-b2-exh-drain',
        'system',
        'turn_interrupted',
        'exhausted during drain',
        now - 30 * 60_000,
        JSON.stringify({ failed: true, turnRetry: { attempt: 3, exhausted: true, reason: 'drain' } }),
      );

      insMsg.run(
        'b2-ne-1',
        'w-b2-nonexh-drain',
        'system',
        'turn_interrupted',
        'drain 1',
        now - 30 * 60_000,
        JSON.stringify({ failed: true, turnRetry: { attempt: 1, exhausted: false, reason: 'drain' } }),
      );
      insMsg.run(
        'b2-ne-2',
        'w-b2-nonexh-drain',
        'system',
        'turn_interrupted',
        'drain 2',
        now - 20 * 60_000,
        JSON.stringify({ turnRetry: { attempt: 2, exhausted: false, reason: 'user_abort' } }),
      );
      insMsg.run(
        'b2-nea-1',
        'w-b2-nonexh-asst',
        'assistant',
        'assistant',
        'asst drain 1',
        now - 30 * 60_000,
        JSON.stringify({ failed: true, turnRetry: { attempt: 1, exhausted: false, reason: 'drain' } }),
      );
      insMsg.run(
        'b2-nea-2',
        'w-b2-nonexh-asst',
        'assistant',
        'assistant',
        'asst drain 2',
        now - 20 * 60_000,
        JSON.stringify({ failed: true, turnRetry: { attempt: 1, exhausted: false, reason: 'user_input_interrupt' } }),
      );

      const report = evaluateConservationInvariants(db.raw, { actorId: 'root', actorKind: 'root' }, now);
      const storm = report.checks.find((c) => c.law === 'restart_failure_storm')!;
      assert.equal(storm.status, 'violation');
      assert.equal(storm.count, 5, `expected 4 unrecovered B1 actors + 1 B2 exhausted drain actor, got: ${storm.summary}`);
      for (const id of ['w-b1-aborted', 'w-b1-timedout', 'w-b1-fatal', 'w-b1-retry', 'w-b2-exh-drain']) {
        assert.ok(storm.samples.some((s) => s.startsWith(`${id}(`)), `expected ${id} in samples: ${storm.samples}`);
      }
      assert.ok(storm.samples.includes('w-b2-exh-drain(failures:1/exhausted)'));
      assert.ok(!storm.samples.some((s) => s.startsWith('w-b2-nonexh-drain(')));
      assert.ok(!storm.samples.some((s) => s.startsWith('w-b2-nonexh-asst(')));
    } finally {
      cleanup();
    }
  });

  it('excludes closed/killed workers (including RetentionGc status_line bumps) and >2h historical exited workers', () => {
    const { db, cleanup } = openTempKernelDb('leaf-storm-terminal-');
    try {
      const now = 1_800_000_000_000;
      const hourMs = 3_600_000;
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, status_line, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const insInbox = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, dedup_key, created_at)
         VALUES (?, ?, 'alert', ?, ?, ?, ?)`,
      );
      const insSync = db.raw.prepare(
        `INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload)
         VALUES (?, 'actor', ?, 'upsert', ?)`,
      );

      insActor.run('root', 'root', 'Root', null, null, 'idle', null, now);
      insActor.run('proj-term', 'worker', 'ProjTerm', 'root', 'proj-term', 'idle', null, now);

      insActor.run(
        'del-closed-full',
        'worker',
        'ClosedFull',
        'proj-term',
        'proj-term',
        'closed',
        '[turn_failed_exhausted x3] upstream 500',
        now - 5 * 60_000,
      );
      insMsg.run('cf-1', 'del-closed-full', 'assistant', 'assistant', 'fail 1', now - 30 * 60_000, JSON.stringify({ failed: true }));
      insMsg.run('cf-2', 'del-closed-full', 'assistant', 'assistant', 'fail 2', now - 25 * 60_000, JSON.stringify({ failed: true }));
      insMsg.run(
        'cf-3',
        'del-closed-full',
        'assistant',
        'assistant',
        'fail 3',
        now - 20 * 60_000,
        JSON.stringify({ failed: true, turnRetry: { attempt: 3, exhausted: true } }),
      );
      insInbox.run(
        'proj-term',
        'del-closed-full',
        JSON.stringify({ event: 'turn.retry_exhausted', actorId: 'del-closed-full' }),
        now - 20 * 60_000,
        'turn_retry_exhausted:del-closed-full:1',
        now - 20 * 60_000,
      );
      insSync.run(now - 25 * 60_000, 'del-closed-full', JSON.stringify({ status_line: 'turn_failed_exhausted x3' }));
      insSync.run(now - 20 * 60_000, 'del-closed-full', JSON.stringify({ status_line: 'turn_failed_exhausted x3' }));

      insActor.run(
        'del-closed-status-only',
        'worker',
        'ClosedStatusOnly',
        'proj-term',
        'proj-term',
        'closed',
        '[turn_failed_exhausted x3] stale line',
        now - 2 * 60_000,
      );

      insActor.run(
        'del-killed-recent',
        'worker',
        'KilledRecent',
        'proj-term',
        'proj-term',
        'killed',
        '[turn_failed x2] killed',
        now - 10 * 60_000,
      );
      insMsg.run('kr-1', 'del-killed-recent', 'assistant', 'assistant', 'fail 1', now - 15 * 60_000, JSON.stringify({ failed: true }));
      insMsg.run('kr-2', 'del-killed-recent', 'assistant', 'assistant', 'fail 2', now - 12 * 60_000, JSON.stringify({ failed: true }));

      insActor.run(
        'del-exited-status-only',
        'worker',
        'ExitedStatusOnly',
        'proj-term',
        'proj-term',
        'exited',
        '[turn_failed x3] exited long ago',
        now - 10 * 60_000,
      );

      insActor.run('del-exited-old', 'worker', 'ExitedOld', 'proj-term', 'proj-term', 'exited', null, now - 4 * hourMs);
      insMsg.run('eo-1', 'del-exited-old', 'assistant', 'assistant', 'old fail 1', now - 5 * hourMs, JSON.stringify({ failed: true }));
      insMsg.run('eo-2', 'del-exited-old', 'assistant', 'assistant', 'old fail 2', now - 4 * hourMs, JSON.stringify({ failed: true }));

      for (const scope of [
        { actorId: 'proj-term', actorKind: 'project', projectId: 'proj-term' },
        { actorId: 'root', actorKind: 'root', projectId: null },
      ]) {
        const report = evaluateConservationInvariants(db.raw, scope, now);
        const storm = report.checks.find((c) => c.law === 'restart_failure_storm')!;
        assert.equal(storm.status, 'ok', `expected OK for ${scope.actorId}, got: ${storm.summary}`);
        assert.equal(storm.count, 0);
        assert.deepEqual(storm.samples, []);
        assert.equal(storm.summary, '0 active failure storms (3 terminated in 24h)');
      }

      insActor.run('del-exited-fresh', 'worker', 'ExitedFresh', 'proj-term', 'proj-term', 'exited', null, now - 30 * 60_000);
      insMsg.run('ef-1', 'del-exited-fresh', 'assistant', 'assistant', 'fresh fail 1', now - 45 * 60_000, JSON.stringify({ failed: true }));
      insMsg.run('ef-2', 'del-exited-fresh', 'assistant', 'assistant', 'fresh fail 2', now - 30 * 60_000, JSON.stringify({ failed: true }));

      insActor.run('w-recovered', 'worker', 'Recovered', 'proj-term', 'proj-term', 'idle', null, now);
      insMsg.run('rec-1', 'w-recovered', 'assistant', 'assistant', 'old fail 1', now - 6 * hourMs, JSON.stringify({ failed: true }));
      insMsg.run('rec-2', 'w-recovered', 'assistant', 'assistant', 'old fail 2', now - 5 * hourMs, JSON.stringify({ failed: true }));
      insMsg.run('rec-ok', 'w-recovered', 'assistant', 'assistant', 'clean reply', now - 1 * hourMs, JSON.stringify({ exitCode: 0 }));

      insActor.run('w-idle-stuck', 'worker', 'IdleStuck', 'proj-term', 'proj-term', 'idle', null, now);
      insMsg.run('is-1', 'w-idle-stuck', 'assistant', 'assistant', 'old fail 1', now - 5 * hourMs, JSON.stringify({ failed: true }));
      insMsg.run('is-2', 'w-idle-stuck', 'assistant', 'assistant', 'old fail 2', now - 4 * hourMs, JSON.stringify({ failed: true }));

      const mixedReport = evaluateConservationInvariants(
        db.raw,
        { actorId: 'proj-term', actorKind: 'project', projectId: 'proj-term' },
        now,
      );
      const mixedStorm = mixedReport.checks.find((c) => c.law === 'restart_failure_storm')!;
      assert.equal(mixedStorm.status, 'violation');
      assert.equal(mixedStorm.count, 2);
      assert.ok(mixedStorm.samples.some((s) => s.startsWith('del-exited-fresh(')));
      assert.ok(mixedStorm.samples.some((s) => s.startsWith('w-idle-stuck(')));
      assert.ok(
        mixedStorm.summary.includes('(1 recovered, 3 terminated in 24h)'),
        `unexpected mixed summary: ${mixedStorm.summary}`,
      );
    } finally {
      cleanup();
    }
  });

  it('attributes turn.retry_exhausted alerts to child actors (actorId/workerId/targetId/dedup_key/sender_id) and never misattributes to parent coordinator', () => {
    assert.equal(
      extractRetryExhaustedActor(
        'turn_retry_exhausted:from-dedup:1',
        JSON.stringify({ event: 'turn.retry_exhausted', actorId: 'from-actorId', workerId: 'from-workerId', targetId: 'from-targetId' }),
        'from-sender',
        'parent-coord',
      ),
      'from-actorId',
    );
    assert.equal(
      extractRetryExhaustedActor(
        null,
        JSON.stringify({ event: 'turn.retry_exhausted', actorId: 123, workerId: 'from-workerId', targetId: 'from-targetId' }),
        'harness',
        'parent-coord',
      ),
      'from-workerId',
    );
    assert.equal(
      extractRetryExhaustedActor(
        null,
        JSON.stringify({ event: 'turn.retry_exhausted', workerId: '   ', targetId: 'from-targetId' }),
        'kernel',
        'parent-coord',
      ),
      'from-targetId',
    );
    assert.equal(
      extractRetryExhaustedActor('turn_retry_exhausted:from-dedup:10,11', '{not valid json', 'harness', 'parent-coord'),
      'from-dedup',
    );
    assert.equal(
      extractRetryExhaustedActor(null, JSON.stringify({ event: 'turn.retry_exhausted' }), 'child-worker-sender', 'parent-coord'),
      'child-worker-sender',
    );
    assert.equal(
      extractRetryExhaustedActor(null, JSON.stringify({ event: 'turn.retry_exhausted' }), 'harness', 'parent-coord'),
      'parent-coord',
    );
    assert.equal(
      extractRetryExhaustedActor(null, JSON.stringify({ event: 'turn.retry_exhausted' }), '', 'parent-coord'),
      'parent-coord',
    );

    const { db, cleanup } = openTempKernelDb('leaf-storm-attr-');
    try {
      const now = 1_800_000_000_000;
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const insInbox = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, dedup_key, created_at)
         VALUES (?, ?, 'alert', ?, ?, ?, ?)`,
      );

      insActor.run('root', 'root', 'Root', null, null, 'idle', now);
      insActor.run('coord-proj', 'worker', 'CoordProj', 'root', 'coord-proj', 'idle', now);
      insActor.run('child-closed-workerid', 'worker', 'ChildClosedWorkerId', 'coord-proj', 'coord-proj', 'closed', now);
      insActor.run('child-closed-targetid', 'worker', 'ChildClosedTargetId', 'coord-proj', 'coord-proj', 'closed', now);
      insActor.run('child-closed-dedup', 'worker', 'ChildClosedDedup', 'coord-proj', 'coord-proj', 'closed', now);
      insActor.run('child-active-workerid', 'worker', 'ChildActiveWorkerId', 'coord-proj', 'coord-proj', 'idle', now);

      insInbox.run(
        'coord-proj',
        'harness',
        JSON.stringify({ event: 'turn.retry_exhausted', workerId: 'child-closed-workerid' }),
        now - 10 * 60_000,
        null,
        now - 10 * 60_000,
      );
      insInbox.run(
        'coord-proj',
        'system',
        JSON.stringify({ event: 'turn.retry_exhausted', targetId: 'child-closed-targetid' }),
        now - 10 * 60_000,
        null,
        now - 10 * 60_000,
      );
      insInbox.run(
        'coord-proj',
        'harness',
        JSON.stringify({ event: 'turn.retry_exhausted' }),
        now - 10 * 60_000,
        'turn_retry_exhausted:child-closed-dedup:99',
        now - 10 * 60_000,
      );
      insInbox.run(
        'root',
        'harness',
        JSON.stringify({ event: 'turn.retry_exhausted', workerId: 'child-active-workerid' }),
        now - 10 * 60_000,
        null,
        now - 10 * 60_000,
      );

      const projStorm = evaluateConservationInvariants(
        db.raw,
        { actorId: 'coord-proj', actorKind: 'project', projectId: 'coord-proj' },
        now,
      ).checks.find((c) => c.law === 'restart_failure_storm')!;
      assert.equal(projStorm.status, 'violation');
      assert.equal(projStorm.count, 1);
      assert.deepEqual(projStorm.samples, ['child-active-workerid(retry_exhausted)']);
      assert.ok(!projStorm.summary.includes('coord-proj'), `parent coordinator must not be misattributed: ${projStorm.summary}`);
      assert.ok(!projStorm.summary.includes('harness'), `synthetic sender must not be misattributed: ${projStorm.summary}`);
      assert.ok(projStorm.summary.includes('3 terminated in 24h'), `expected 3 terminated children in summary: ${projStorm.summary}`);

      const rootStorm = evaluateConservationInvariants(
        db.raw,
        { actorId: 'root', actorKind: 'root', projectId: null },
        now,
      ).checks.find((c) => c.law === 'restart_failure_storm')!;
      assert.equal(rootStorm.status, 'violation');
      assert.equal(rootStorm.count, 1);
      assert.deepEqual(rootStorm.samples, ['child-active-workerid(retry_exhausted)']);
      assert.ok(!rootStorm.summary.includes('root('), `root must not be misattributed: ${rootStorm.summary}`);
    } finally {
      cleanup();
    }
  });

  it('does not re-activate a recovered storm on subsequent <2h inbox_interrupt or explicit lifecycle aborts unless exhausted', () => {
    const { db, cleanup } = openTempKernelDb('leaf-storm-inbox-int-');
    try {
      const now = 1_800_000_000_000;
      const hourMs = 3_600_000;
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, status_line, updated_at)
         VALUES (?, ?, ?, ?, ?, 'idle', NULL, ?)`,
      );
      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );

      insActor.run('root', 'root', 'Root', null, null, now);
      insActor.run('proj-int', 'worker', 'ProjInt', 'root', 'proj-int', now);
      insActor.run('w-lifecycle-aborts', 'worker', 'LifecycleAborts', 'proj-int', 'proj-int', now);
      insActor.run('w-exhausted-int', 'worker', 'ExhaustedInt', 'proj-int', 'proj-int', now);

      insMsg.run('p-f1', 'proj-int', 'assistant', 'assistant', 'fail 1', now - 14.5 * hourMs, JSON.stringify({ failed: true }));
      insMsg.run('p-f2', 'proj-int', 'assistant', 'assistant', 'fail 2', now - 14 * hourMs, JSON.stringify({ failed: true }));
      insMsg.run('p-ok', 'proj-int', 'assistant', 'assistant', 'clean turn', now - 10 * hourMs, JSON.stringify({ exitCode: 0 }));
      insMsg.run(
        'p-int',
        'proj-int',
        'assistant',
        'assistant',
        'preempted by inbox_interrupt',
        now - 30 * 60_000,
        JSON.stringify({
          aborted: true,
          turnRetry: { attempt: 1, maxAttempts: 3, reason: 'inbox_interrupt', interrupted: true, exhausted: false },
        }),
      );

      for (const [idx, reason] of ['actor_killed', 'actor_closed', 'actor_held', 'killed', 'stopped'].entries()) {
        insMsg.run(
          `lc-${idx}`,
          'w-lifecycle-aborts',
          'assistant',
          'assistant',
          `lifecycle ${reason}`,
          now - (20 - idx) * 60_000,
          JSON.stringify({ aborted: true, turnRetry: { attempt: 1, maxAttempts: 3, reason, interrupted: true, exhausted: false } }),
        );
      }

      insMsg.run(
        'exh-int',
        'w-exhausted-int',
        'assistant',
        'assistant',
        'exhausted inbox interrupt',
        now - 15 * 60_000,
        JSON.stringify({
          aborted: true,
          turnRetry: { attempt: 3, maxAttempts: 3, reason: 'inbox_interrupt', interrupted: true, exhausted: true },
        }),
      );

      const report = evaluateConservationInvariants(
        db.raw,
        { actorId: 'proj-int', actorKind: 'project', projectId: 'proj-int' },
        now,
      );
      const storm = report.checks.find((c) => c.law === 'restart_failure_storm')!;
      assert.equal(storm.status, 'violation');
      assert.equal(storm.count, 1, `expected only exhausted control actor, got: ${storm.summary}`);
      assert.deepEqual(storm.samples, ['w-exhausted-int(failures:1/exhausted)']);
      assert.ok(!storm.summary.includes('proj-int('), `recovered actor must not re-activate on inbox_interrupt: ${storm.summary}`);
      assert.ok(!storm.summary.includes('w-lifecycle-aborts('), `lifecycle aborts must not trigger storm: ${storm.summary}`);
      assert.ok(storm.summary.includes('1 recovered in 24h'), `proj-int must remain counted as recovered: ${storm.summary}`);
    } finally {
      cleanup();
    }
  });

  it('reclassifies healthy recovered root/project coordinators with sustained clean turn streaks as recovered (OK) even when last failure was <2h ago', () => {
    const { db, cleanup } = openTempKernelDb('leaf-storm-streak-');
    try {
      const now = 1_797_230_500_000;
      const minMs = 60_000;
      const hourMs = 3_600_000;

      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, status_line, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );

      insActor.run('agent1', 'root', 'Agent1', null, null, 'running', null, now);
      for (let i = 0; i < 51; i += 1) {
        insMsg.run(
          `a1-hist-fail-${i}`,
          'agent1',
          'assistant',
          'assistant',
          `transient failure ${i}`,
          now - 14 * hourMs + i * 2 * minMs,
          JSON.stringify({ failed: true, turnRetry: { attempt: 1, maxAttempts: 3, exhausted: false, reason: 'agy_cli_exit_code:1' } }),
        );
      }
      insMsg.run(
        'a1-last-fail',
        'agent1',
        'assistant',
        'assistant',
        'last transient failure',
        now - 90 * minMs,
        JSON.stringify({ failed: true, turnRetry: { attempt: 1, maxAttempts: 3, exhausted: false, reason: 'agy_cli_exit_code:1' } }),
      );
      for (let i = 0; i < 10; i += 1) {
        insMsg.run(
          `a1-clean-${i}`,
          'agent1',
          'assistant',
          'assistant',
          `clean turn ${i}`,
          now - (85 - i * 7) * minMs,
          JSON.stringify({ exitCode: 0, usage: { inputTokens: 1000, contextTokens: 10000 } }),
        );
      }
      insMsg.run('a1-int-1', 'agent1', 'assistant', 'assistant', 'preempted 1', now - 10 * minMs, JSON.stringify({ aborted: true }));
      insMsg.run('a1-int-2', 'agent1', 'assistant', 'assistant', 'preempted 2', now - 8 * minMs, JSON.stringify({ aborted: true }));
      insMsg.run('a1-clean-10', 'agent1', 'assistant', 'assistant', 'clean turn 10', now - 5 * minMs, JSON.stringify({ exitCode: 0 }));
      insMsg.run('a1-clean-11', 'agent1', 'assistant', 'assistant', 'clean turn 11', now - 2 * minMs, JSON.stringify({ exitCode: 0 }));

      insActor.run('proj-rec', 'worker', 'ProjRec', 'agent1', 'proj-rec', 'idle', null, now);
      insMsg.run('pr-f1', 'proj-rec', 'assistant', 'assistant', 'fail 1', now - 40 * minMs, JSON.stringify({ failed: true }));
      insMsg.run('pr-f2', 'proj-rec', 'assistant', 'assistant', 'fail 2', now - 35 * minMs, JSON.stringify({ failed: true }));
      insMsg.run('pr-ok1', 'proj-rec', 'assistant', 'assistant', 'ok 1', now - 25 * minMs, JSON.stringify({ exitCode: 0 }));
      insMsg.run('pr-ok2', 'proj-rec', 'assistant', 'assistant', 'ok 2', now - 15 * minMs, JSON.stringify({ exitCode: 0 }));
      insMsg.run('pr-ok3', 'proj-rec', 'assistant', 'assistant', 'ok 3', now - 5 * minMs, JSON.stringify({ exitCode: 0 }));

      const report = evaluateConservationInvariants(db.raw, { actorId: 'agent1', actorKind: 'root' }, now);
      const storm = report.checks.find((c) => c.law === 'restart_failure_storm')!;
      assert.equal(storm.status, 'ok', `expected recovered coordinators to be OK, got: ${storm.summary}`);
      assert.equal(storm.count, 0);
      assert.deepEqual(storm.samples, []);
      assert.equal(storm.summary, '0 active failure storms (2 recovered in 24h)');

      const quarantinedReport = evaluateConservationInvariants(
        db.raw,
        { actorId: 'agent1', actorKind: 'root' },
        now,
        { quarantinedActorIds: new Set(['agent1']) },
      );
      const qStorm = quarantinedReport.checks.find((c) => c.law === 'restart_failure_storm')!;
      assert.equal(qStorm.status, 'violation');
      assert.equal(qStorm.count, 1);
      assert.ok(qStorm.samples[0]!.startsWith('agent1('));
      assert.ok(qStorm.summary.includes('1 recovered in 24h'));
    } finally {
      cleanup();
    }
  });

  it('strictly catches ongoing storms, flapping fail-ok-fail loops, intense recent flapping bursts, relapses, and held/dirty coordinators as VIOLATION', () => {
    const { db, cleanup } = openTempKernelDb('leaf-storm-flapping-');
    try {
      const now = 1_797_230_500_000;
      const minMs = 60_000;

      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, status_line, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );

      insActor.run('root', 'root', 'Root', null, null, 'idle', null, now);
      insActor.run('coord-ongoing', 'worker', 'Ongoing', 'root', 'coord-ongoing', 'running', null, now);
      insActor.run('coord-flap-end-fail', 'worker', 'FlapEndFail', 'root', 'coord-flap-end-fail', 'running', null, now);
      insActor.run('coord-flap-1ok', 'worker', 'Flap1Ok', 'root', 'coord-flap-1ok', 'running', null, now);
      insActor.run('coord-flap-2ok', 'worker', 'Flap2Ok', 'root', 'coord-flap-2ok', 'running', null, now);
      insActor.run('coord-intense-flap', 'worker', 'IntenseFlap', 'root', 'coord-intense-flap', 'running', null, now);
      insActor.run('coord-relapse-timeout', 'worker', 'RelapseTimeout', 'root', 'coord-relapse-timeout', 'running', null, now);
      insActor.run('coord-held', 'worker', 'Held', 'root', 'coord-held', 'held', null, now);
      insActor.run('coord-dirty-line', 'worker', 'DirtyLine', 'root', 'coord-dirty-line', 'running', '[turn_failed x3] broken', now);

      insMsg.run('on-1', 'coord-ongoing', 'assistant', 'assistant', 'f1', now - 15 * minMs, JSON.stringify({ failed: true }));
      insMsg.run('on-2', 'coord-ongoing', 'assistant', 'assistant', 'f2', now - 10 * minMs, JSON.stringify({ failed: true }));
      insMsg.run('on-3', 'coord-ongoing', 'assistant', 'assistant', 'f3', now - 5 * minMs, JSON.stringify({ failed: true }));

      insMsg.run('ff-1', 'coord-flap-end-fail', 'assistant', 'assistant', 'f1', now - 25 * minMs, JSON.stringify({ failed: true }));
      insMsg.run('ff-2', 'coord-flap-end-fail', 'assistant', 'assistant', 'ok1', now - 20 * minMs, JSON.stringify({ exitCode: 0 }));
      insMsg.run('ff-3', 'coord-flap-end-fail', 'assistant', 'assistant', 'f2', now - 15 * minMs, JSON.stringify({ failed: true }));

      insMsg.run('f1o-1', 'coord-flap-1ok', 'assistant', 'assistant', 'f1', now - 25 * minMs, JSON.stringify({ failed: true }));
      insMsg.run('f1o-2', 'coord-flap-1ok', 'assistant', 'assistant', 'ok1', now - 20 * minMs, JSON.stringify({ exitCode: 0 }));
      insMsg.run('f1o-3', 'coord-flap-1ok', 'assistant', 'assistant', 'f2', now - 15 * minMs, JSON.stringify({ failed: true }));
      insMsg.run('f1o-4', 'coord-flap-1ok', 'assistant', 'assistant', 'ok2', now - 10 * minMs, JSON.stringify({ exitCode: 0 }));

      insMsg.run('f2o-1', 'coord-flap-2ok', 'assistant', 'assistant', 'f1', now - 25 * minMs, JSON.stringify({ failed: true }));
      insMsg.run('f2o-2', 'coord-flap-2ok', 'assistant', 'assistant', 'f2', now - 20 * minMs, JSON.stringify({ failed: true }));
      insMsg.run('f2o-3', 'coord-flap-2ok', 'assistant', 'assistant', 'ok1', now - 15 * minMs, JSON.stringify({ exitCode: 0 }));
      insMsg.run('f2o-4', 'coord-flap-2ok', 'assistant', 'assistant', 'ok2', now - 10 * minMs, JSON.stringify({ exitCode: 0 }));

      insMsg.run('if-1', 'coord-intense-flap', 'assistant', 'assistant', 'f1', now - 25 * minMs, JSON.stringify({ failed: true }));
      insMsg.run('if-2', 'coord-intense-flap', 'assistant', 'assistant', 'ok1', now - 22 * minMs, JSON.stringify({ exitCode: 0 }));
      insMsg.run('if-3', 'coord-intense-flap', 'assistant', 'assistant', 'f2', now - 19 * minMs, JSON.stringify({ failed: true }));
      insMsg.run('if-4', 'coord-intense-flap', 'assistant', 'assistant', 'ok2', now - 16 * minMs, JSON.stringify({ exitCode: 0 }));
      insMsg.run('if-5', 'coord-intense-flap', 'assistant', 'assistant', 'f3', now - 13 * minMs, JSON.stringify({ failed: true }));
      insMsg.run('if-6', 'coord-intense-flap', 'assistant', 'assistant', 'ok3', now - 9 * minMs, JSON.stringify({ exitCode: 0 }));
      insMsg.run('if-7', 'coord-intense-flap', 'assistant', 'assistant', 'ok4', now - 6 * minMs, JSON.stringify({ exitCode: 0 }));
      insMsg.run('if-8', 'coord-intense-flap', 'assistant', 'assistant', 'ok5', now - 3 * minMs, JSON.stringify({ exitCode: 0 }));

      insMsg.run('rt-1', 'coord-relapse-timeout', 'assistant', 'assistant', 'f1', now - 50 * minMs, JSON.stringify({ failed: true }));
      insMsg.run('rt-2', 'coord-relapse-timeout', 'assistant', 'assistant', 'f2', now - 45 * minMs, JSON.stringify({ failed: true }));
      insMsg.run('rt-3', 'coord-relapse-timeout', 'assistant', 'assistant', 'ok1', now - 40 * minMs, JSON.stringify({ exitCode: 0 }));
      insMsg.run('rt-4', 'coord-relapse-timeout', 'assistant', 'assistant', 'ok2', now - 35 * minMs, JSON.stringify({ exitCode: 0 }));
      insMsg.run('rt-5', 'coord-relapse-timeout', 'assistant', 'assistant', 'ok3', now - 30 * minMs, JSON.stringify({ exitCode: 0 }));
      insMsg.run('rt-6', 'coord-relapse-timeout', 'assistant', 'assistant', 'timed out', now - 5 * minMs, JSON.stringify({ timedOut: true }));

      insMsg.run('hd-1', 'coord-held', 'assistant', 'assistant', 'f1', now - 50 * minMs, JSON.stringify({ failed: true }));
      insMsg.run('hd-2', 'coord-held', 'assistant', 'assistant', 'f2', now - 45 * minMs, JSON.stringify({ failed: true }));
      for (let i = 0; i < 5; i += 1) {
        insMsg.run(`hd-ok-${i}`, 'coord-held', 'assistant', 'assistant', 'ok', now - (30 - i * 5) * minMs, JSON.stringify({ exitCode: 0 }));
      }

      for (let i = 0; i < 5; i += 1) {
        insMsg.run(`dl-ok-${i}`, 'coord-dirty-line', 'assistant', 'assistant', 'ok', now - (30 - i * 5) * minMs, JSON.stringify({ exitCode: 0 }));
      }

      const report = evaluateConservationInvariants(db.raw, { actorId: 'root', actorKind: 'root' }, now);
      const storm = report.checks.find((c) => c.law === 'restart_failure_storm')!;
      assert.equal(storm.status, 'violation');
      assert.equal(storm.count, 8, `all 8 active/flapping/unhealthy coordinators must stay VIOLATION, got: ${storm.summary}`);

      insMsg.run('if-9', 'coord-intense-flap', 'assistant', 'assistant', 'ok6', now - 1 * minMs, JSON.stringify({ exitCode: 0 }));
      const afterFourthClean = evaluateConservationInvariants(
        db.raw,
        { actorId: 'coord-intense-flap', actorKind: 'project', projectId: 'coord-intense-flap' },
        now,
      ).checks.find((c) => c.law === 'restart_failure_storm')!;
      assert.equal(afterFourthClean.status, 'ok', `4th consecutive clean turn should recover intense flap, got: ${afterFourthClean.summary}`);
      assert.equal(afterFourthClean.count, 0);
      assert.equal(afterFourthClean.summary, '0 active failure storms (1 recovered in 24h)');
    } finally {
      cleanup();
    }
  });

  it('plumbs non-fatal scheduler quarantinedActorIds into system.diagnostics on disk and in memory', async () => {
    const now = Date.now();
    const minMs = 60_000;
    const k = await startTestKernel({
      prefix: 'leaf-storm-quarantine-rpc-',
      seed: (db, env) => {
        const insActor = db.raw.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, work_dir, updated_at)
           VALUES (?, ?, ?, ?, ?, 'idle', ?, ?)`,
        );
        const insMsg = db.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES (?, ?, 'assistant', 'assistant', ?, ?, ?)`,
        );
        insActor.run('agent1', 'root', 'Agent1', null, null, env.dir, now);
        insActor.run('proj-q', 'worker', 'ProjQuarantined', 'agent1', 'proj-q', env.dir, now);
        insMsg.run('pq-f1', 'proj-q', 'fail 1', now - 40 * minMs, JSON.stringify({ failed: true }));
        insMsg.run('pq-f2', 'proj-q', 'fail 2', now - 35 * minMs, JSON.stringify({ failed: true }));
        insMsg.run('pq-f3', 'proj-q', 'fail 3', now - 30 * minMs, JSON.stringify({ failed: true }));
        insMsg.run('pq-ok1', 'proj-q', 'ok 1', now - 25 * minMs, JSON.stringify({ exitCode: 0 }));
        insMsg.run('pq-ok2', 'proj-q', 'ok 2', now - 20 * minMs, JSON.stringify({ exitCode: 0 }));
        insMsg.run('pq-ok3', 'proj-q', 'ok 3', now - 15 * minMs, JSON.stringify({ exitCode: 0 }));
        insMsg.run('pq-ok4', 'proj-q', 'ok 4', now - 10 * minMs, JSON.stringify({ exitCode: 0 }));
      },
    });

    try {
      const beforeDiag = await k.client.request<{
        selfAudit: { invariants: { checks: Array<{ law: string; status: string; count: number; samples: string[] }> } };
      }>({
        op: 'system.diagnostics',
        actorId: 'agent1',
        includeGateway: false,
        includeExecd: false,
        includeSystemd: false,
      });
      const beforeStorm = beforeDiag.selfAudit.invariants.checks.find((c) => c.law === 'restart_failure_storm')!;
      assert.equal(beforeStorm.status, 'ok');
      assert.equal(beforeStorm.count, 0);

      const qRes = await k.client.request<{ quarantined: boolean }>({
        op: 'actor.quarantine',
        actorId: 'proj-q',
        reason: 'transient_rpc_flap',
        fatal: false,
        backoffMs: 120_000,
        callerActorId: 'agent1',
      });
      assert.equal(qRes.quarantined, true);
      const actorStatusRow = k.db.raw
        .prepare(`SELECT status FROM actors WHERE id = 'proj-q'`)
        .get() as { status: string };
      assert.equal(actorStatusRow.status, 'idle', 'non-fatal quarantine must keep actors.status=idle in SQLite');

      const afterDiag = await k.client.request<{
        selfAudit: { invariants: { checks: Array<{ law: string; status: string; count: number; samples: string[] }> } };
      }>({
        op: 'system.diagnostics',
        actorId: 'agent1',
        includeGateway: false,
        includeExecd: false,
        includeSystemd: false,
      });
      const afterStorm = afterDiag.selfAudit.invariants.checks.find((c) => c.law === 'restart_failure_storm')!;
      assert.equal(afterStorm.status, 'violation', 'non-fatally quarantined idle actor must report VIOLATION');
      assert.equal(afterStorm.count, 1);
      assert.ok(afterStorm.samples[0]!.startsWith('proj-q('), `unexpected sample: ${JSON.stringify(afterStorm.samples)}`);


      const memSock = path.join(k.dir, 'mem-kernel.sock');
      const memDb = openKernelDb(':memory:');
      const memServer = new KernelServer(memDb, { socketPath: memSock, idleSweepIntervalMs: 0 });
      const memClient = new KernelClient(memSock);
      try {
        memDb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, work_dir, updated_at)
             VALUES (?, ?, ?, ?, ?, 'idle', ?, ?)`,
          )
          .run('agent1', 'root', 'Agent1', null, null, k.dir, now);
        memDb.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, parent_id, project_id, status, work_dir, updated_at)
             VALUES (?, ?, ?, ?, ?, 'idle', ?, ?)`,
          )
          .run('proj-mem-q', 'worker', 'ProjMemQ', 'agent1', 'proj-mem-q', k.dir, now);
        const insMemMsg = memDb.raw.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES (?, 'proj-mem-q', 'assistant', 'assistant', ?, ?, ?)`,
        );
        insMemMsg.run('m-f1', 'f1', now - 40 * minMs, JSON.stringify({ failed: true }));
        insMemMsg.run('m-f2', 'f2', now - 35 * minMs, JSON.stringify({ failed: true }));
        insMemMsg.run('m-ok1', 'ok1', now - 25 * minMs, JSON.stringify({ exitCode: 0 }));
        insMemMsg.run('m-ok2', 'ok2', now - 20 * minMs, JSON.stringify({ exitCode: 0 }));
        insMemMsg.run('m-ok3', 'ok3', now - 15 * minMs, JSON.stringify({ exitCode: 0 }));

        await memServer.start();
        await memClient.connect();
        await memClient.request({
          op: 'actor.quarantine',
          actorId: 'proj-mem-q',
          reason: 'mem_quarantine_check',
          fatal: false,
          backoffMs: 120_000,
          callerActorId: 'agent1',
        });
        const memDiag = await memClient.request<{
          selfAudit: { invariants: { checks: Array<{ law: string; status: string; count: number; samples: string[] }> } };
        }>({
          op: 'system.diagnostics',
          actorId: 'agent1',
          includeGateway: false,
          includeExecd: false,
          includeSystemd: false,
        });
        const memStorm = memDiag.selfAudit.invariants.checks.find((c) => c.law === 'restart_failure_storm')!;
        assert.equal(memStorm.status, 'violation');
        assert.equal(memStorm.count, 1);
        assert.ok(memStorm.samples[0]!.startsWith('proj-mem-q('));

      } finally {
        await memClient.close();
        await memServer.close();
        memDb.close();
      }
    } finally {
      await k.cleanup();
    }
  });
});

describe('telemetry_conservation & observability export parity', () => {
  it('distinguishes conserved aborted assistant rows (OK) from pre-fix zero/missing contextTokens rows (VIOLATION)', () => {
    const { db, cleanup } = openTempKernelDb('leaf-telemetry-conservation-');
    try {
      const now = 1_797_230_500_000;
      const hourMs = 3_600_000;
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Agent1', 'running', ?)`)
        .run(now);
      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, 'agent1', 'assistant', 'assistant', 'aborted', ?, ?)`,
      );

      insMsg.run(
        'm-conserved',
        now - hourMs,
        JSON.stringify({
          runtimeMode: 'agy-cli',
          exitCode: 1,
          aborted: true,
          contextTokens: 5_378_049,
          usage: { inputTokens: 321_414, cacheReadTokens: 5_056_635, cacheWriteTokens: 0, contextTokens: 5_378_049 },
          inputTokens: 321_414,
        }),
      );
      const cleanReport = evaluateConservationInvariants(db.raw, { actorId: 'agent1', actorKind: 'root' }, now);
      const cleanTel = cleanReport.checks.find((c) => c.law === 'telemetry_conservation')!;
      assert.equal(cleanTel.status, 'ok');
      assert.equal(cleanTel.count, 0);

      insMsg.run(
        'm-legacy-missing-ctx',
        now - 40 * hourMs,
        JSON.stringify({
          runtimeMode: 'agy-cli',
          exitCode: 1,
          aborted: true,
          usage: { inputTokens: 254_601, cacheReadTokens: 1_966_968, cacheWriteTokens: 0 },
          inputTokens: 254_601,
        }),
      );
      const violReport = evaluateConservationInvariants(db.raw, { actorId: 'agent1', actorKind: 'root' }, now);
      const violTel = violReport.checks.find((c) => c.law === 'telemetry_conservation')!;
      assert.equal(violTel.status, 'violation');
      assert.equal(violTel.count, 1);
      assert.deepEqual(violTel.samples, ['agent1(1)']);
    } finally {
      cleanup();
    }
  });

  it('exempts legitimate 0-step user_abort cumulative-fallback turns while still catching real missing contextTokens violations (SQL & JS parity)', () => {
    const { db, cleanup } = openTempKernelDb('leaf-telemetry-user-abort-');
    try {
      const now = 1_797_230_500_000;
      const hourMs = 3_600_000;
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Agent1', 'running', ?)`)
        .run(now);
      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, 'agent1', 'assistant', 'assistant', 'turn', ?, ?)`,
      );

      const exemptUserAbortMeta = JSON.stringify({
        runtimeMode: 'agy-cli',
        aborted: true,
        timedOut: false,
        errorCode: 'user_abort',
        timing: { toolCallCount: 0, llmTtftMs: null, thinkingMs: 12464 },
        sessionCumulativeUsage: { inputTokens: 102_678, outputTokens: 10_344, cacheReadTokens: 697_179, cacheWriteTokens: 0, totalTokens: 810_201 },
        usage: { inputTokens: 2678, outputTokens: 344, cacheReadTokens: 197179, cacheWriteTokens: 0, totalTokens: 200201 },
        inputTokens: 2678,
      });
      insMsg.run('m-i3722-exempt-1', now - hourMs, exemptUserAbortMeta);

      const exemptAbortReasonMeta = JSON.stringify({
        runtimeMode: 'agy-cli',
        aborted: true,
        abortReason: 'inbox_interrupt',
        timing: { toolCallCount: 0 },
        sessionCumulativeUsage: { inputTokens: 50_000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 50_500 },
        usage: { inputTokens: 2752, outputTokens: 2110, cacheReadTokens: 64659, cacheWriteTokens: 0, totalTokens: 69521 },
        inputTokens: 2752,
      });
      insMsg.run('m-i3722-exempt-2', now - 2 * hourMs, exemptAbortReasonMeta);

      const cleanReport = evaluateConservationInvariants(db.raw, { actorId: 'agent1', actorKind: 'root' }, now);
      const cleanTel = cleanReport.checks.find((c) => c.law === 'telemetry_conservation')!;
      assert.equal(cleanTel.status, 'ok');
      assert.equal(cleanTel.count, 0);

      const mustViolateCases: Array<[string, Record<string, unknown>]> = [
        ['normal-completed-missing-ctx', {
          runtimeMode: 'agy-cli', aborted: false, timedOut: false,
          timing: { toolCallCount: 0 },
          sessionCumulativeUsage: { inputTokens: 10_000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 10_100 },
          usage: { inputTokens: 1000, outputTokens: 50 }, inputTokens: 1000,
        }],
        ['multistep-user-abort-missing-ctx', {
          runtimeMode: 'agy-cli', aborted: true, timedOut: false, errorCode: 'user_abort',
          timing: { toolCallCount: 2 },
          sessionCumulativeUsage: { inputTokens: 10_000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 10_100 },
          usage: { inputTokens: 1000, outputTokens: 50 }, inputTokens: 1000,
        }],
        ['non-cumulative-user-abort-missing-ctx', {
          runtimeMode: 'api', aborted: true, timedOut: false, errorCode: 'user_abort',
          timing: { toolCallCount: 0 },
          usage: { inputTokens: 1000, outputTokens: 50 }, inputTokens: 1000,
        }],
        ['failed-turn-missing-ctx', {
          runtimeMode: 'agy-cli', aborted: true, failed: true, errorCode: 'user_abort',
          timing: { toolCallCount: 0 },
          sessionCumulativeUsage: { inputTokens: 10_000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 10_100 },
          usage: { inputTokens: 1000, outputTokens: 50 }, inputTokens: 1000,
        }],
        ['timedout-turn-missing-ctx', {
          runtimeMode: 'agy-cli', aborted: true, timedOut: true, errorCode: 'user_abort',
          timing: { toolCallCount: 0 },
          sessionCumulativeUsage: { inputTokens: 10_000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 10_100 },
          usage: { inputTokens: 1000, outputTokens: 50 }, inputTokens: 1000,
        }],
        ['explicit-zero-contextTokens-bug', {
          runtimeMode: 'agy-cli', aborted: true, timedOut: false, errorCode: 'user_abort',
          timing: { toolCallCount: 0 },
          sessionCumulativeUsage: { inputTokens: 10_000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 10_100 },
          usage: { inputTokens: 1000, outputTokens: 50, contextTokens: 0 }, inputTokens: 1000,
        }],
      ];

      for (let i = 0; i < mustViolateCases.length; i += 1) {
        const [label, metaObj] = mustViolateCases[i]!;
        const metaStr = JSON.stringify(metaObj);
        insMsg.run(`m-i3722-viol-${i}`, now - (i + 3) * hourMs, metaStr);
      }

      const violReport = evaluateConservationInvariants(db.raw, { actorId: 'agent1', actorKind: 'root' }, now);
      const violTel = violReport.checks.find((c) => c.law === 'telemetry_conservation')!;
      assert.equal(violTel.status, 'violation');
      assert.equal(violTel.count, mustViolateCases.length);
    } finally {
      cleanup();
    }
  });

  it('boundary.commit normalizeMessageMeta strips non-positive top-level contextTokens symmetrically with usage.contextTokens', async () => {
    const k = await startTestKernel({ prefix: 'leaf-norm-top-ctx-', serverOptions: { sandboxMode: 'local' } });
    try {
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Root', status: 'idle' },
      });
      await k.client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'agent1',
          messages: [
            {
              id: 'msg:top-zero-exempt',
              role: 'assistant',
              kind: 'assistant',
              summary: 'aborted 0-step cumulative fallback with explicit top-level 0',
              meta: {
                runtimeMode: 'agy-cli',
                aborted: true,
                timedOut: false,
                errorCode: 'user_abort',
                timing: { toolCallCount: 0 },
                sessionCumulativeUsage: { inputTokens: 10_000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 10_100 },
                contextTokens: 0,
                usage: { inputTokens: 1_500, outputTokens: 50, contextTokens: 0 },
                inputTokens: 1_500,
              },
            },
            {
              id: 'msg:top-pos-promoted',
              role: 'assistant',
              kind: 'assistant',
              summary: 'positive top-level contextTokens promoted to usage.contextTokens',
              meta: {
                contextTokens: 48_000,
                usage: { inputTokens: 48_000, outputTokens: 120 },
              },
            },
          ],
        },
      });

      const rows = k.db.raw
        .prepare(`SELECT id, meta FROM messages_meta WHERE actor_id = 'agent1' ORDER BY id ASC`)
        .all() as Array<{ id: string; meta: string }>;
      assert.equal(rows.length, 2);
      const mPos = JSON.parse(rows[0]!.meta) as { contextTokens?: number; usage?: { contextTokens?: number } };
      const mZero = JSON.parse(rows[1]!.meta) as { contextTokens?: number; usage?: { contextTokens?: number } };
      assert.equal(mPos.contextTokens, 48_000);
      assert.equal(mPos.usage?.contextTokens, 48_000);
      assert.equal(mZero.contextTokens, undefined);
      assert.equal(mZero.usage?.contextTokens, undefined);

      const report = evaluateConservationInvariants(k.db.raw, { actorId: 'agent1', actorKind: 'root' });
      const tel = report.checks.find((c) => c.law === 'telemetry_conservation')!;
      assert.equal(tel.status, 'ok', `expected telemetry_conservation ok, got: ${tel.summary}`);
      assert.equal(tel.count, 0);
    } finally {
      await k.cleanup();
    }
  });

  it('flags non-mock assistant turns with toolCalls>0 and completely zero token usage while exempting mock turns', () => {
    const { db, cleanup } = openTempKernelDb('leaf-telemetry-zero-usage-tools-');
    try {
      const now = 1_797_230_500_000;
      const hourMs = 3_600_000;
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Agent1', 'running', ?)`)
        .run(now);
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, updated_at) VALUES ('w1', 'worker', 'Worker1', 'agent1', 'running', ?)`)
        .run(now);
      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, ?, 'assistant', 'assistant', 'turn', ?, ?)`,
      );

      // Mock turns with tools and zero usage must be exempted
      const mockCases: Record<string, unknown>[] = [
        { driverId: 'mock', timing: { toolCallCount: 4 }, usage: { inputTokens: 0, outputTokens: 0 } },
        { engine: 'pool:mock', timing: { toolCallCount: 3 } },
        { delegateProvider: 'mock', timing: { toolCallCount: 2 }, inputTokens: 0, outputTokens: 0 },
        { runtimeMode: 'mock', timing: { toolCallCount: 5 } },
        { model: 'mock/test-model', timing: { toolCallCount: 1 } },
        { mock: true, timing: { toolCallCount: 6 } },
      ];
      mockCases.forEach((meta, i) => {
        insMsg.run(`m-mock-${i}`, 'w1', now - (i + 1) * hourMs, JSON.stringify(meta));
      });

      // Normal turn with tools and non-zero usage + contextTokens is ok
      insMsg.run(
        'm-normal-tools',
        'w1',
        now - hourMs,
        JSON.stringify({
          delegateProvider: 'agy',
          driverId: 'agy-acp',
          timing: { toolCallCount: 12 },
          usage: { inputTokens: 15_000, outputTokens: 600, contextTokens: 15_000 },
          inputTokens: 15_000,
          outputTokens: 600,
          contextTokens: 15_000,
        }),
      );

      // Zero-tool zero-usage turn (e.g. failed pre-dispatch) is not a tool-execution zero-usage anomaly
      insMsg.run(
        'm-zero-tools',
        'w1',
        now - hourMs,
        JSON.stringify({
          delegateProvider: 'agy',
          timing: { toolCallCount: 0 },
        }),
      );

      const cleanReport = evaluateConservationInvariants(db.raw, { actorId: 'agent1', actorKind: 'root' }, now);
      const cleanTel = cleanReport.checks.find((c) => c.law === 'telemetry_conservation')!;
      assert.equal(cleanTel.status, 'ok', `expected ok, got: ${cleanTel.summary}`);
      assert.equal(cleanTel.count, 0);

      // Legacy 7d (outside 48h) zero-usage-with-tools turn keeps 48h ok while noting resolved legacy in 7d
      insMsg.run(
        'm-legacy-zero-tools',
        'w1',
        now - 72 * hourMs,
        JSON.stringify({
          delegateProvider: 'agy',
          compactedInTurn: true,
          timing: { toolCallCount: 53 },
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
        }),
      );
      const legacyReport = evaluateConservationInvariants(db.raw, { actorId: 'agent1', actorKind: 'root' }, now);
      const legacyTel = legacyReport.checks.find((c) => c.law === 'telemetry_conservation')!;
      assert.equal(legacyTel.status, 'ok');
      assert.equal(legacyTel.count, 0);
      assert.match(legacyTel.summary, /1 resolved legacy in 7d/);

      // Recent 48h non-mock turn with tools and zero usage triggers violation
      insMsg.run(
        'm-recent-zero-tools',
        'w1',
        now - 2 * hourMs,
        JSON.stringify({
          delegateProvider: 'agy',
          driverId: 'agy-acp',
          compactedInTurn: true,
          timing: { toolCallCount: 119 },
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0 },
          inputTokens: 0,
          outputTokens: 0,
        }),
      );
      const zeroOnlyReport = evaluateConservationInvariants(db.raw, { actorId: 'agent1', actorKind: 'root' }, now);
      const zeroOnlyTel = zeroOnlyReport.checks.find((c) => c.law === 'telemetry_conservation')!;
      assert.equal(zeroOnlyTel.status, 'violation');
      assert.equal(zeroOnlyTel.count, 1);
      assert.match(zeroOnlyTel.summary, /toolCalls>0 and zero token usage/);
      assert.deepEqual(zeroOnlyTel.samples, ['w1(1)']);

      // Combined missing contextTokens + zero-usage-with-tools reports both breakdowns
      insMsg.run(
        'm-recent-missing-ctx',
        'agent1',
        now - hourMs,
        JSON.stringify({
          runtimeMode: 'agy-cli',
          timing: { toolCallCount: 2 },
          usage: { inputTokens: 50_000, outputTokens: 400 },
          inputTokens: 50_000,
        }),
      );
      const combinedReport = evaluateConservationInvariants(db.raw, { actorId: 'agent1', actorKind: 'root' }, now);
      const combinedTel = combinedReport.checks.find((c) => c.law === 'telemetry_conservation')!;
      assert.equal(combinedTel.status, 'violation');
      assert.equal(combinedTel.count, 2);
      assert.match(combinedTel.summary, /1 with inputTokens>0 missing\/zero contextTokens/);
      assert.match(combinedTel.summary, /1 with toolCalls>0 and zero token usage/);
    } finally {
      cleanup();
    }
  });

  it('preserves 100% runtime export parity after observability decompression', () => {
    for (const key of [
      'buildObservabilityPullSummary',
      'DEFAULT_SLOW_REQUEST_MS',
      'DEFAULT_SLOW_RING_CAPACITY',
      'RequestTimingCollector',
      'SlowRequestRingBuffer',
      'beginGatewayRequestObservability',
      'classifyGatewayRoute',
      'collectGatewayDiagnostics',
      'formatDiagnosticsSummary',
      'formatServerTiming',
      'getRecentSlowRequests',
      'getSlowRequestBuffer',
      'probeExecdDiagnostics',
      'queryGatewayDiagnosticsHttp',
      'queryKernelDiagnostics',
      'recordResponseStage',
      'resolveResponseCompression',
      'resolveSlowThresholdMs',
      'roundDurationMs',
      'runTimedCachedSend',
      'sanitizeServerTimingToken',
    ] as const) {
      assert.notEqual(platformObservability[key], undefined, `observability.ts missing export ${key}`);
      assert.equal(
        platformIndex[key],
        platformObservability[key],
        `packages/platform/src/index.ts export mismatch for ${key}`,
      );
    }
  });
});
