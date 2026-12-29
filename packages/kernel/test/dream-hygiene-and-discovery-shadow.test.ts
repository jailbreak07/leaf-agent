// Domain contract suite: Dream conservation invariants (telemetry, ownership reachability,
// failure storms, quota imbalance), Dream hygiene slimming & 0-LLM clean-skip gate, and
// discovery_trigger_shadow observation / live discovery_hint wave latching.

import { seedAutopilot } from './helpers/fixtures.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  DEFAULT_DREAM_EVERY_COMPACTS,
  DREAM_CLEAN_SKIP_REASON,
  evaluateDreamHygieneGate,
  hasDreamFrictionDigestSignals,
  openKernelDb,
  type KernelDb,
} from '../src/index.ts';
import { execCompactCommit } from '../src/protocol/handlers/context.ts';
import {
  buildDreamPrompt,
  DREAM_UNATTENDED_COOLDOWN_MS,
  evaluateDreamFrictionDigest,
  precomputeCompactDream,
} from '../src/protocol/handlers/dream.ts';
import {
  hasFrictionNotesSince,
  hasPinnedNoteChangesSince,
} from '../src/protocol/handlers/dream-hygiene-gate.ts';
import {
  evaluateDreamConservationInvariants,
  formatConservationInvariantsBlock,
} from '../src/protocol/handlers/dream-invariants.ts';
import type { KernelHandlerContext } from '../src/protocol/handlers/handler-context.ts';
import { evaluateUnattendedDreamLoopGuard } from '../src/protocol/handlers/system-diagnostics-worker.ts';
import { prepareKernelStatements } from '../src/protocol/statements.ts';
import {
  DEFAULT_DISCOVERY_PEAK_WINDOW_MS,
  DEFAULT_DISCOVERY_SHADOW_EVAL_THROTTLE_MS,
  DISCOVERY_TRIGGER_SHADOW_META_KEY,
  IdleProjectSweeper,
  type DiscoveryShadowEvent,
  type IdleSweepOptions,
} from '../src/scheduler/idle-sweep.ts';
import { TurnScheduler } from '../src/scheduler/turn-scheduler.ts';
import { GroupCommitQueue, SpendLedgerMap } from '../src/store/group-commit.ts';
import { makeTmpDir, openTempKernelDb, startTestKernel } from './helpers.ts';

function seedDrainedDreamInbox(db: KernelDb, dreamActorId: string, sourceActorId: string, pastTs: number): void {
  db.raw
    .prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
       VALUES (?, ?, 'dream', NULL, ?, 'now', ?, ?, ?)`,
    )
    .run(dreamActorId, sourceActorId, JSON.stringify({ dream: true, sourceActorId }), pastTs, pastTs + 5_000, pastTs);
}

function extractShadowLogs(chunks: string[]): Array<Record<string, unknown>> {
  return chunks
    .flatMap((c) => c.split('\n'))
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((ev): ev is Record<string, unknown> => Boolean(ev && ev.event === 'discovery_trigger_shadow'));
}

function createShadowTestHarness(dir: string, opts: IdleSweepOptions = {}) {
  const db = openKernelDb(path.join(dir, 'state.db'));
  seedAutopilot(db.raw, true);
  const gq = new GroupCommitQueue(db, { windowMs: 1, maxBatchSize: 64 });
  const scheduler = new TurnScheduler(db, new SpendLedgerMap());
  const posted: Array<{ targetActorId: string; kind: string; payload: Record<string, unknown>; now: number }> = [];
  const logLines: string[] = [];
  let nextSeq = 1;
  let rejectPost = false;

  const sweeper = new IdleProjectSweeper(
    db,
    scheduler,
    {
      enqueueWrite: (fn) => gq.enqueue((_db, tx) => fn(tx)),
      postInboxInTx: (msg, now) => {
        if (rejectPost) throw Object.assign(new Error('root unavailable'), { code: 'FAILED_PRECONDITION' });
        const payloadObj = (msg.payload ?? {}) as Record<string, unknown>;
        const res = db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, dedup_key, drained_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
          )
          .run(
            msg.targetActorId, msg.senderId, msg.kind, msg.refId ?? null,
            JSON.stringify(payloadObj), msg.readUrgency ?? 'normal', msg.deliverAt ?? now, msg.dedupKey ?? null, now,
          );
        posted.push({ targetActorId: msg.targetActorId, kind: msg.kind, payload: payloadObj, now });
        return { inboxSeq: Number(res.lastInsertRowid), syncSeq: nextSeq++ };
      },
    },
    0,
    { intervalMs: 0 },
    { logStream: { write: (chunk: string) => { logLines.push(chunk); return true; } }, ...opts },
  );

  const upsertActor = (
    id: string, kind: 'root' | 'worker', status: string, at: number,
    parentId: string | null = kind === 'worker' ? 'agent1' : null, issueId: string | null = null,
  ) => {
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, issue_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, parent_id = excluded.parent_id, issue_id = excluded.issue_id, updated_at = excluded.updated_at`,
      )
      .run(id, kind, id, parentId, status, issueId, at);
  };

  return {
    db, gq, scheduler, sweeper, posted,
    setRejectPost(value: boolean) { rejectPost = value; },
    upsertActor,
    parseLoggedShadowEvents: () => extractShadowLogs(logLines) as unknown as DiscoveryShadowEvent[],
    readPersistedShadowEvents: (): DiscoveryShadowEvent[] => {
      const row = db.raw.prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`).get(DISCOVERY_TRIGGER_SHADOW_META_KEY) as { val: string } | undefined;
      return row?.val ? (JSON.parse(row.val) as DiscoveryShadowEvent[]) : [];
    },
    async close() {
      sweeper.close();
      await gq.close();
      db.close();
    },
  };
}

async function openWaveServer(dir: string, groupCommitMs = 2) {
  const h = await startTestKernel({
    dir,
    serverOptions: { groupCommitMs, idleSweepIntervalMs: 0, logStream: { write: () => true } },
  });
  seedAutopilot(h.db.raw, true);
  await h.client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });

  const start = async (actorId: string) => {
    await h.client.request({ op: 'actor.upsert', actor: { id: actorId, kind: 'worker', name: actorId, parentId: 'agent1', status: 'idle' } });
    const turnId = 'turn-' + actorId;
    const lease = await h.client.request<{ ok: boolean; leaseEpoch: number }>({ op: 'turn.acquire', actorId, turnId });
    assert.equal(lease.ok, true);
    const identity = { actorId, turnId, leaseEpoch: lease.leaseEpoch };
    return {
      exit: () => h.client.request({ op: 'boundary.commit', boundary: { ...identity, actorStatus: 'exited', messages: [] } }),
      release: async () => {
        const result = await h.client.request<{ released: boolean }>({ op: 'turn.release', ...identity });
        assert.equal(result.released, true);
      },
    };
  };
  const hints = () => h.db.raw.prepare("SELECT seq FROM inbox WHERE target_actor_id = 'agent1' AND kind = 'discovery_hint' AND drained_at IS NULL").all();
  return {
    start, hints,
    flush: () => h.server.timers.flushDiscoveryShadowPersist(),
    state() {
      const row = h.db.raw.prepare("SELECT val FROM kernel_meta WHERE key = 'discovery_hint_state'").get();
      const { phase, peak } = JSON.parse(String(row?.val)).roots.agent1;
      return { phase, peak };
    },
    async drain() {
      const rows = hints();
      assert.equal(rows.length, 1);
      await h.client.request({ op: 'inbox.drain', seqs: [Number(rows[0]!.seq)] });
    },
    close: () => h.cleanup(),
  };
}

describe('Dream subtree friction & 4 read-only SQL conservation laws', () => {
  it('embeds --subtree friction command, double-signal guidance, and clean <conservation-invariants> block in Dream prompt', async () => {
    const h = await startTestKernel({ prefix: 'leaf-dream-inv-' });
    try {
      await h.client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: h.dir } });
      const res = await h.client.request<{ dreamTriggered: boolean; dreamActorId?: string }>({
        op: 'compact.commit',
        compact: { actorId: 'root', dreamEvery: 1, notes: [{ content: 'Compact handoff for conservation check' }] },
      });
      assert.equal(res.dreamTriggered, false);
      assert.equal(res.dreamActorId, undefined);

      const conservationBlock = formatConservationInvariantsBlock(
        evaluateDreamConservationInvariants(h.db.raw, { actorId: 'root', actorKind: 'root' }, Date.now()),
      );
      const text = buildDreamPrompt({
        actorId: 'root',
        actorName: 'Master',
        actorKind: 'root',
        workDir: h.dir,
        compactCount: 1,
        compactNoteId: 'cmp-1',
        handoffContent: 'Compact handoff for conservation check',
        conservationBlock,
      });
      assert.ok(text.includes('ctx note friction list --since 7d --subtree root'));
      assert.ok(!text.includes('ctx note friction list --since 7d --actor root'));
      assert.ok(text.includes('<conservation-invariants scope="global"'));
      assert.ok(text.includes('</conservation-invariants>'));
      assert.ok(text.includes('- telemetry_conservation: OK'));
      assert.ok(text.includes('- ownership_reachability: OK'));
      assert.ok(text.includes('- restart_failure_storm: OK'));
      assert.ok(text.includes('- local_quota_imbalance: OK'));
      assert.ok(text.includes('Zero artificial quotas'));
      assert.ok(text.includes('--assignee user'));
      assert.ok(text.includes('--read next'));
    } finally {
      await h.cleanup();
    }
  });

  it('detects all 4 conservation law violations with accurate project vs root scoping and zero false positives on clean state', () => {
    const tmp = openTempKernelDb('leaf-dream-4laws-');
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

      const projReport = evaluateDreamConservationInvariants(tmp.db.raw, { actorId: 'proj-a', actorKind: 'project', projectId: 'proj-a' }, now);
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

      const rootReport = evaluateDreamConservationInvariants(tmp.db.raw, { actorId: 'root', actorKind: 'root', projectId: null }, now);
      const rootByLaw = new Map(rootReport.checks.map((c) => [c.law, c]));
      assert.equal(rootReport.scopeLabel, 'global');
      assert.equal(rootByLaw.get('telemetry_conservation')!.count, 4);
      assert.equal(rootByLaw.get('ownership_reachability')!.count, 4);
      assert.equal(rootByLaw.get('restart_failure_storm')!.count, 4);
      assert.equal(rootByLaw.get('local_quota_imbalance')!.count, 2);

      const formatted = formatConservationInvariantsBlock(rootReport);
      assert.ok(formatted.includes('<conservation-invariants scope="global"'));
      assert.ok(formatted.includes('- telemetry_conservation: VIOLATION'));
      assert.ok(formatted.includes('- ownership_reachability: VIOLATION'));
      assert.ok(formatted.includes('- restart_failure_storm: VIOLATION'));
      assert.ok(formatted.includes('- local_quota_imbalance: VIOLATION'));
    } finally {
      tmp.cleanup();
    }
  });

  it('detects structured turnRetry.exhausted & error/delegate markers while rejecting note false positives and stale slot counters', () => {
    const tmp = openTempKernelDb('leaf-dream-retry-');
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

      const report = evaluateDreamConservationInvariants(tmp.db.raw, { actorId: 'proj-x', actorKind: 'project', projectId: 'proj-x' }, now);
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
    const tmp = openTempKernelDb('leaf-dream-perf-');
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

      evaluateDreamConservationInvariants(tmp.db.raw, { actorId: 'proj-hot', actorKind: 'project', projectId: 'proj-hot' }, now);
      const tProj = performance.now();
      const projReport = evaluateDreamConservationInvariants(tmp.db.raw, { actorId: 'proj-hot', actorKind: 'project', projectId: 'proj-hot' }, now);
      assert.ok(performance.now() - tProj < 25);
      assert.ok(projReport.checks.every((c) => c.status === 'ok'));

      const tGlobal = performance.now();
      const globalReport = evaluateDreamConservationInvariants(tmp.db.raw, { actorId: 'root', actorKind: 'root', projectId: null }, now);
      assert.ok(performance.now() - tGlobal < 25);
      assert.ok(globalReport.checks.every((c) => c.status === 'ok'));
    } finally {
      tmp.cleanup();
    }
  });

  it('degrades fail-safe when optional or legacy tables are missing without breaking Dream trigger', async () => {
    const bareDb = new DatabaseSync(':memory:');
    try {
      const bareReport = evaluateDreamConservationInvariants(bareDb, { actorId: 'root', actorKind: 'root' }, Date.now());
      assert.equal(bareReport.checks.length, 4);
      for (const check of bareReport.checks) assert.equal(check.status, 'skipped');
      assert.ok(formatConservationInvariantsBlock(bareReport).includes('SKIPPED (table unavailable)'));
    } finally {
      bareDb.close();
    }

    const h = await startTestKernel({ prefix: 'leaf-dream-legacy-' });
    try {
      await h.client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir: h.dir } });
      h.db.raw.exec('DROP TABLE IF EXISTS slot_health; DROP TABLE engine_health;');

      const res = await h.client.request<{ dreamTriggered: boolean; dreamActorId?: string }>({
        op: 'compact.commit',
        compact: { actorId: 'root', dreamEvery: 1, notes: [{ content: 'Root handoff on legacy DB' }] },
      });
      assert.equal(res.dreamTriggered, false);
      assert.equal(res.dreamActorId, undefined);

      const text = formatConservationInvariantsBlock(
        evaluateDreamConservationInvariants(h.db.raw, { actorId: 'root', actorKind: 'root' }, Date.now()),
      );
      assert.ok(text.includes('- telemetry_conservation: OK'));
      assert.ok(text.includes('- ownership_reachability: OK'));
      assert.ok(text.includes('- restart_failure_storm: OK'));
      assert.ok(text.includes('- local_quota_imbalance: SKIPPED'));
    } finally {
      await h.cleanup();
    }
  });

  it('strictly flags doing, un-deferred/due todo, paused workers, and terminal/missing actors', () => {
    const tmp = openTempKernelDb('leaf-dream-reach-');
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
        evaluateDreamConservationInvariants(tmp.db.raw, { actorId, actorKind, projectId: actorKind === 'project' ? actorId : null }, now).checks.find((c) => c.law === 'ownership_reachability')!;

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
    const tmp = openTempKernelDb('leaf-dream-quota-');
    try {
      const now = 1_760_000_000_000;
      tmp.db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES ('root', 'root', 'Master', NULL, NULL, 'idle', ?)`).run(now);
      const evalQuota = (ts: number) => evaluateDreamConservationInvariants(tmp.db.raw, { actorId: 'root', actorKind: 'root' }, ts).checks.find((c) => c.law === 'local_quota_imbalance')!;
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

describe('Dream context-hygiene slimming & 0-LLM clean-skip gate', () => {
  it('slims Dream prompt strictly to pinned-note hygiene, skill drift vs reality, and repeated CLI/tool friction with explicit no-product-hunting boundary', () => {
    const prompt = buildDreamPrompt({
      actorId: 'root', actorName: 'LeafRoot', actorKind: 'root', workDir: null, compactCount: 3, compactNoteId: 'note3',
      handoffContent: 'Routine compact handoff',
      conservationBlock: '<conservation-invariants scope="global" checked_at="2026-12-18T00:00:00.000Z">\n- telemetry_conservation: OK\n</conservation-invariants>',
      frictionDigestBlock: '<tool-context-friction-digest scope="global" window="7d" scanned_rows="0" generated_at="2026-12-18T00:00:00.000Z">\n- ctx_cli_errors (count>=3): none\n</tool-context-friction-digest>',
    });
    for (const phrase of [
      'background Context Hygiene Dream pass', 'pinned-note contradictions/staleness', 'verified skill drift vs live reality',
      'repeated CLI/tool/context friction', 'Skill drift vs reality (read-only)', 'do not invent speculative new skills or rules',
      'Strict scope boundary (no product/feature hunting)', 'do NOT hunt for new product ideas, feature opportunities, roadmap proposals, or broad refactors',
      'belong to on-demand Discovery, not Dream', 'zero filler status reports', '--needs-reply',
    ]) {
      assert.ok(prompt.includes(phrase), `missing phrase: ${phrase}`);
    }
    assert.equal(prompt.includes('--need-approval'), false);
    assert.equal(DEFAULT_DREAM_EVERY_COMPACTS, 3);
  });

  it('clean-skips Dream with 0 model invocation after cooldown when nothing changed since last Dream, ignoring Dream own edits', async () => {
    const h = await startTestKernel({ prefix: 'leaf-dream-skip-' });
    try {
      await h.client.request({ op: 'actor.upsert', actor: { id: 'proj-hygiene', kind: 'root', name: 'HygieneRoot', parentId: null, projectId: null, status: 'idle', model: 'test-model', workDir: h.dir } });
      const d1 = await h.client.request<{ dreamTriggered: boolean; dreamActorId?: string }>({
        op: 'compact.commit', compact: { actorId: 'proj-hygiene', dreamEvery: 1, notes: [{ content: 'Initial baseline handoff' }] },
      });
      assert.equal(d1.dreamTriggered, false);
      assert.equal(d1.dreamActorId, undefined);

      const pastTs = Date.now() - DREAM_UNATTENDED_COOLDOWN_MS - 60_000;
      seedDrainedDreamInbox(h.db, 'dream-proj-hygiene-c1', 'proj-hygiene', pastTs);
      await h.client.request({
        op: 'actor.upsert',
        actor: { id: 'dream-proj-hygiene-c1', kind: 'worker', name: 'dream-proj-hygiene-c1', parentId: 'proj-hygiene', status: 'idle', workDir: h.dir },
      });
      await h.client.request({
        op: 'note.create',
        note: { id: 'note-by-dream-1', actorId: 'dream-proj-hygiene-c1', content: 'Verified project rule distilled by Dream #1', systemPin: true, scope: 'project:proj-hygiene', topic: 'Dream Rule' },
      });
      h.db.raw.prepare(`UPDATE messages_meta SET created_at = ? WHERE id = 'note-by-dream-1'`).run(pastTs + 2_000);

      const scope = { actorId: 'proj-hygiene', actorKind: 'root', projectId: null };
      const quietGate = evaluateDreamHygieneGate(h.db.raw, scope, pastTs, {
        hasOwnerInput: false,
        hasGitEvolution: false,
        hasInvariantViolations: false,
        hasFrictionSignals: false,
        effectiveWorkDir: h.dir,
      });
      assert.equal(quietGate.shouldRun, false);
      assert.equal(quietGate.reason, DREAM_CLEAN_SKIP_REASON);

      await h.client.request({
        op: 'note.create',
        note: { id: 'note-new-pin', actorId: 'proj-hygiene', content: 'New project constraint added after quiet period', systemPin: true, scope: 'project:proj-hygiene', topic: 'New Constraint' },
      });
      const unlockedGate = evaluateDreamHygieneGate(h.db.raw, scope, pastTs, {
        hasOwnerInput: false,
        hasGitEvolution: false,
        hasInvariantViolations: false,
        hasFrictionSignals: false,
        effectiveWorkDir: h.dir,
      });
      assert.equal(unlockedGate.shouldRun, true);
      assert.ok(unlockedGate.signals.includes('pinned_note_changed'));
    } finally {
      await h.cleanup();
    }
  });

  it('unlocks clean-skip gate on friction notes, recurring friction digest signals, invariant violations, workspace SKILL.md edits, or Owner input', () => {
    const tmp = openTempKernelDb('leaf-dream-unlock-');
    try {
      const lastDreamAt = Date.now() - DREAM_UNATTENDED_COOLDOWN_MS - 120_000;
      const scope = { actorId: 'proj-signals', actorKind: 'project', projectId: 'proj-signals' };
      tmp.db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, work_dir, updated_at) VALUES ('proj-signals', 'worker', 'Signals', 'root', 'proj-signals', 'idle', ?, ?)`).run(tmp.dir, lastDreamAt);

      const clean = evaluateDreamHygieneGate(tmp.db.raw, scope, lastDreamAt, { hasOwnerInput: false, hasGitEvolution: false, hasInvariantViolations: false, hasFrictionSignals: false, effectiveWorkDir: tmp.dir });
      assert.equal(clean.shouldRun, false);
      assert.equal(clean.reason, DREAM_CLEAN_SKIP_REASON);
      assert.deepEqual(clean.signals, []);

      assert.deepEqual(evaluateDreamHygieneGate(tmp.db.raw, scope, null).signals, ['initial_baseline']);
      assert.ok(evaluateDreamHygieneGate(tmp.db.raw, scope, lastDreamAt, { hasFrictionSignals: true, effectiveWorkDir: tmp.dir }).signals.includes('friction_digest'));
      assert.ok(evaluateDreamHygieneGate(tmp.db.raw, scope, lastDreamAt, { hasInvariantViolations: true, effectiveWorkDir: tmp.dir }).signals.includes('invariant_violation'));
      assert.ok(evaluateDreamHygieneGate(tmp.db.raw, scope, lastDreamAt, { hasOwnerInput: true, effectiveWorkDir: tmp.dir }).signals.includes('owner_input'));

      const skillDir = path.join(tmp.dir, 'skills', 'custom-workflow');
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: custom-workflow\n---\nUpdated skill.\n', 'utf8');
      assert.ok(evaluateDreamHygieneGate(tmp.db.raw, scope, lastDreamAt, { effectiveWorkDir: tmp.dir }).signals.includes('skill_file_changed'));
      fs.rmSync(path.join(tmp.dir, 'skills'), { recursive: true, force: true });

      tmp.db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta) VALUES ('note-fric-1', 'proj-signals', 'assistant', 'note', '[harness-friction:cli_wall] ctx sql workaround', NULL, 10, 0, ?, '{}')`).run(lastDreamAt + 10_000);
      assert.ok(evaluateDreamHygieneGate(tmp.db.raw, scope, lastDreamAt, { effectiveWorkDir: tmp.dir }).signals.includes('friction_note_added'));
    } finally {
      tmp.cleanup();
    }
  });

  it('bounds friction digest hygiene trigger strictly after lastDreamAt so stale 7d pre-Dream signals never defeat 0-LLM clean-skip', async () => {
    const h = await startTestKernel({ prefix: 'leaf-dream-b1-' });
    try {
      await h.client.request({ op: 'actor.upsert', actor: { id: 'proj-b1', kind: 'root', name: 'RootB1', parentId: null, projectId: null, status: 'idle', model: 'test-model', workDir: h.dir } });
      const now = Date.now();
      const pastTs = now - DREAM_UNATTENDED_COOLDOWN_MS - 60_000;
      const preDreamTs = pastTs - 60 * 60 * 1000;
      const preErrorMeta = JSON.stringify({
        stepFriction: { v: 1, sqlCalls: 1, sqlErrors: 1, schemaDiscovery: 1, burstCount: 1, maxBurstLen: 2, tables: ['inbox'], ctxErrors: [['ctx custom-cmd', 'stale error']], toolErrors: [['read_file', 'stale_enoent']] },
      });
      const insMsg = h.db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta) VALUES (?, ?, 'assistant', 'assistant', 'pre-dream turn', NULL, 20, 0, ?, ?)`);
      for (let i = 0; i < 3; i += 1) insMsg.run(`pre-err-${i}`, 'proj-b1', preDreamTs + i * 1000, preErrorMeta);
      insMsg.run('pre-oversized', 'proj-b1', preDreamTs + 5_000, JSON.stringify({ blob: 'x'.repeat(110 * 1024) }));
      h.db.raw.prepare(`INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at) VALUES ('proj-b1', 'pre-large-view', 'assistant', 1, 1, 120000, NULL, ?, ?)`).run(preDreamTs, preDreamTs);

      const d1 = await h.client.request<{ dreamTriggered: boolean; dreamActorId?: string }>({
        op: 'compact.commit', compact: { actorId: 'proj-b1', dreamEvery: 1, notes: [{ content: 'Baseline compact #1' }] },
      });
      assert.equal(d1.dreamTriggered, false);
      seedDrainedDreamInbox(h.db, 'dream-proj-b1-c1', 'proj-b1', pastTs);
      insMsg.run('dream-self-err', 'dream-proj-b1-c1', pastTs + 2_000, preErrorMeta);

      const boundedReport = evaluateDreamFrictionDigest(h.db.raw, { actorId: 'proj-b1', actorKind: 'root', projectId: null }, Date.now(), { signalSinceMs: pastTs });
      assert.ok(boundedReport.ctxSql.errorCalls >= 3);
      assert.ok(boundedReport.ctxSql.schemaDiscoveryCount >= 3);
      assert.ok(boundedReport.ctxErrorClusters.length >= 1);
      assert.ok(boundedReport.contextBloat.oversizedMeta.length >= 1);
      assert.equal(hasDreamFrictionDigestSignals(boundedReport), false);

      const quietGate = evaluateDreamHygieneGate(h.db.raw, { actorId: 'proj-b1', actorKind: 'root', projectId: null }, pastTs, {
        hasOwnerInput: false,
        hasGitEvolution: false,
        hasInvariantViolations: false,
        hasFrictionSignals: hasDreamFrictionDigestSignals(boundedReport),
        effectiveWorkDir: h.dir,
      });
      assert.equal(quietGate.shouldRun, false);
      assert.equal(quietGate.reason, DREAM_CLEAN_SKIP_REASON);

      insMsg.run('post-dream-sql-err', 'proj-b1', Date.now() - 1_000, JSON.stringify({
        stepFriction: { v: 1, sqlCalls: 1, sqlErrors: 1, schemaDiscovery: 0, burstCount: 0, maxBurstLen: 0, tables: ['issues'], ctxErrors: [], toolErrors: [] },
      }));
      const postSignal = hasDreamFrictionDigestSignals(evaluateDreamFrictionDigest(h.db.raw, { actorId: 'proj-b1', actorKind: 'root', projectId: null }, Date.now(), { signalSinceMs: pastTs }));
      assert.equal(postSignal, true);
      const unlockedGate = evaluateDreamHygieneGate(h.db.raw, { actorId: 'proj-b1', actorKind: 'root', projectId: null }, pastTs, {
        hasOwnerInput: false,
        hasGitEvolution: false,
        hasInvariantViolations: false,
        hasFrictionSignals: postSignal,
        effectiveWorkDir: h.dir,
      });
      assert.equal(unlockedGate.shouldRun, true);
      assert.ok(unlockedGate.signals.includes('friction_digest'));
    } finally {
      await h.cleanup();
    }
  });

  it('hasFrictionNotesSince finds post-Dream friction notes past >500 routine messages_meta rows and respects project scope', () => {
    const tmp = openTempKernelDb('leaf-dream-b2-');
    try {
      const lastDreamAt = Date.now() - DREAM_UNATTENDED_COOLDOWN_MS - 10_000;
      const insActor = tmp.db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?)`);
      insActor.run('proj-b2', 'worker', 'ProjB2', 'root', 'proj-b2', lastDreamAt);
      insActor.run('worker-b2', 'worker', 'WorkerB2', 'proj-b2', 'proj-b2', lastDreamAt);
      insActor.run('proj-other', 'worker', 'ProjOther', 'root', 'proj-other', lastDreamAt);

      const insMsg = tmp.db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta) VALUES (?, ?, ?, ?, ?, NULL, 10, 0, ?, '{}')`);
      insMsg.run('note-fric-buried', 'worker-b2', 'assistant', 'note', '[harness-friction:cli_wall] buried beneath 600 routine messages', lastDreamAt + 1_000);
      tmp.db.inTransaction(() => {
        for (let i = 0; i < 600; i += 1) insMsg.run(`routine-msg-${i}`, 'proj-b2', 'assistant', 'assistant', `Routine turn #${i}`, lastDreamAt + 2_000 + i);
      });

      const projB2Scope = { actorId: 'proj-b2', actorKind: 'project', projectId: 'proj-b2' };
      assert.equal(hasFrictionNotesSince(tmp.db.raw, projB2Scope, lastDreamAt), true);
      assert.equal(hasFrictionNotesSince(tmp.db.raw, { actorId: 'root', actorKind: 'root', projectId: null }, lastDreamAt), true);
      assert.equal(hasFrictionNotesSince(tmp.db.raw, { actorId: 'proj-other', actorKind: 'project', projectId: 'proj-other' }, lastDreamAt), false);
      assert.ok(evaluateDreamHygieneGate(tmp.db.raw, projB2Scope, lastDreamAt, { hasOwnerInput: false, hasGitEvolution: false, hasInvariantViolations: false, hasFrictionSignals: false, hasSkillFileChanges: false }).signals.includes('friction_note_added'));
    } finally {
      tmp.cleanup();
    }
  });

  it('detects old-note pin/unpin past >500 notes and >200 routine sync_actions, avoids temp B-tree sorts, and runs zero FS I/O inside BEGIN IMMEDIATE', async () => {
    const h = await startTestKernel({ prefix: 'leaf-dream-b3-' });
    try {
      await h.client.request({ op: 'actor.upsert', actor: { id: 'proj-b3', kind: 'root', name: 'RootB3', parentId: null, projectId: null, status: 'idle', model: 'test-model', workDir: h.dir } });
      const now = Date.now();
      const ancientTs = now - 30 * 24 * 60 * 60 * 1000;
      const pastTs = now - DREAM_UNATTENDED_COOLDOWN_MS - 60_000;

      h.db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta) VALUES ('note-ancient-b3', 'proj-b3', 'system', 'note', 'Ancient rule candidate', NULL, 10, 0, ?, ?)`)
        .run(ancientTs, JSON.stringify({ content: 'Ancient rule candidate', sources: [] }));
      h.db.inTransaction(() => {
        const insNote = h.db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta) VALUES (?, 'proj-b3', 'system', 'note', 'Routine note', NULL, 5, 0, ?, '{}')`);
        for (let i = 0; i < 550; i += 1) insNote.run(`note-filler-${i}`, ancientTs + 1_000 + i);
      });

      const d1 = await h.client.request<{ dreamTriggered: boolean }>({ op: 'compact.commit', compact: { actorId: 'proj-b3', dreamEvery: 1, notes: [{ content: 'Baseline #1' }] } });
      assert.equal(d1.dreamTriggered, false);
      seedDrainedDreamInbox(h.db, 'dream-proj-b3-c1', 'proj-b3', pastTs);

      await h.client.request({ op: 'note.pin', noteId: 'note-ancient-b3', actorId: 'proj-b3', scope: 'project:proj-b3', topic: 'Ancient Rule' });
      const floodSync = (baseTs: number, tag: string) => h.db.inTransaction(() => {
        const insSync = h.db.raw.prepare(`INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, 'message', ?, 'upsert', '{"kind":"assistant","actorId":"proj-b3"}')`);
        for (let i = 0; i < 250; i += 1) insSync.run(baseTs + i, `${tag}-${i}`);
      });
      floodSync(Date.now(), 'routine-turn-pin');

      const scopeB3 = { actorId: 'proj-b3', actorKind: 'root', projectId: null };
      assert.equal(hasPinnedNoteChangesSince(h.db.raw, scopeB3, pastTs), true);

      const pinCompleteTs = Date.now() + 500;
      const unpinTs = pinCompleteTs + 1_000;
      await h.client.request({ op: 'note.unpin', noteId: 'note-ancient-b3', actorId: 'proj-b3', reason: 'obsolete rule' });
      h.db.raw.prepare(`UPDATE sync_actions SET ts = ? WHERE entity_type = 'message' AND entity_id = 'note-ancient-b3' AND instr(payload, '"systemPin":false') > 0`).run(unpinTs);
      floodSync(unpinTs + 10, 'routine-turn-unpin');
      assert.equal(hasPinnedNoteChangesSince(h.db.raw, scopeB3, pinCompleteTs), true);

      const queries: Array<[string, string, Array<string | number>]> = [
        ['recent_pinned_notes', `SELECT actor_id, created_at, meta FROM messages_meta WHERE kind = 'note' AND created_at > ? AND (instr(meta, '"systemPin"') > 0 OR instr(meta, '"pinnedAt"') > 0 OR instr(meta, '"unpinnedAt"') > 0) LIMIT 500`, [pastTs]],
        ['sync_actions_pin_or_memory', `SELECT entity_type, payload FROM sync_actions WHERE ts > ? AND (+entity_type = 'memory' OR (+entity_type = 'message' AND instr(payload, '"systemPin"') > 0)) LIMIT 500`, [pastTs]],
        ['active_system_pins', `SELECT actor_id, created_at, meta FROM messages_meta WHERE kind = 'note' AND json_extract(meta, '$.systemPin') = 1 LIMIT 500`, []],
        ['friction_notes_global', `SELECT 1 AS hit FROM messages_meta WHERE kind = 'note' AND created_at > ? AND actor_id NOT LIKE 'dream-%' AND summary LIKE '[harness-friction:%' LIMIT 1`, [pastTs]],
        ['friction_notes_project', `WITH RECURSIVE subtree(id, depth) AS (SELECT ? AS id, 0 AS depth UNION SELECT a.id, s.depth + 1 FROM actors a JOIN subtree s ON (a.parent_id = s.id OR a.project_id = s.id) WHERE s.depth < 16 AND a.id != s.id) SELECT 1 AS hit FROM messages_meta WHERE kind = 'note' AND created_at > ? AND actor_id IN (SELECT id FROM subtree) AND actor_id NOT LIKE 'dream-%' AND summary LIKE '[harness-friction:%' LIMIT 1`, ['proj-b3', pastTs]],
      ];
      for (const phase of ['pre-ANALYZE', 'post-ANALYZE']) {
        if (phase === 'post-ANALYZE') h.db.raw.exec('ANALYZE');
        for (const [name, sql, params] of queries) {
          const plan = (h.db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map((r) => r.detail).join(' | ');
          assert.ok(!plan.includes('USE TEMP B-TREE'), `${phase} ${name}: ${plan}`);
          assert.ok(!plan.includes('SCAN messages_meta') && !plan.includes('SCAN sync_actions'), `${phase} ${name}: ${plan}`);
        }
      }

      const skillDir = path.join(h.dir, 'skills', 'b3-skill');
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: b3-skill\n---\nFresh edit\n', 'utf8');

      const handlerCtx = {
        db: h.db, stmts: prepareKernelStatements(h.db), tracesDir: h.tracesDir, traceRetentionMs: 86_400_000, runtimeEnv: {},
        ledger: new Proxy({}, { get: () => () => {} }), timers: new Proxy({}, { get: () => () => {} }), scheduler: new Proxy({}, { get: () => () => undefined }),
        emit() {}, onInboxReady() {}, notifyInboxPending() {}, logStream: { write() {} },
      } as unknown as KernelHandlerContext;
      const compactInput = { actorId: 'proj-b3', dreamEvery: 1, notes: [{ content: 'Compact verifying zero FS in write TX' }] };
      const precomputed = precomputeCompactDream(handlerCtx, compactInput, Date.now());
      assert.ok(precomputed);
      assert.equal(precomputed.hygieneGateComputed, true);
      assert.equal(precomputed.hasSkillFileChanges, true);

      const origStatSync = fs.statSync;
      const origReaddirSync = fs.readdirSync;
      const skillFsCallsInTx: string[] = [];
      (fs as unknown as { statSync: typeof fs.statSync }).statSync = ((p: fs.PathLike, ...rest: unknown[]) => {
        const s = String(p);
        if (s.includes('skills') || s.includes('SKILL.md')) skillFsCallsInTx.push(`stat:${s}`);
        return (origStatSync as (...args: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.statSync;
      (fs as unknown as { readdirSync: typeof fs.readdirSync }).readdirSync = ((p: fs.PathLike, ...rest: unknown[]) => {
        const s = String(p);
        if (s.includes('skills') || s.includes('SKILL.md')) skillFsCallsInTx.push(`readdir:${s}`);
        return (origReaddirSync as (...args: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.readdirSync;

      try {
        h.db.inTransaction(() => {
          const res = execCompactCommit(handlerCtx, compactInput, Date.now(), undefined, precomputed);
          assert.equal(res.dreamTriggered, false);
        });
        h.db.inTransaction(() => {
          execCompactCommit(handlerCtx, { actorId: 'proj-b3', dreamEvery: 1, notes: [{ content: 'Unprecomputed in-tx compact' }] }, Date.now() + 1_000, undefined, null);
        });
      } finally {
        (fs as unknown as { statSync: typeof fs.statSync }).statSync = origStatSync;
        (fs as unknown as { readdirSync: typeof fs.readdirSync }).readdirSync = origReaddirSync;
      }
      assert.deepEqual(skillFsCallsInTx, []);
    } finally {
      await h.cleanup();
    }
  });

  it('matches canonical Leaf pin scopes (subtree:<id>, *, role scopes, JSON include/exclude rules, descendants) while keeping unrelated projects isolated', async () => {
    const h = await startTestKernel({ prefix: 'leaf-dream-scopes-' });
    try {
      const insLegacyActor = h.db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', 'test-model', ?, ?)`);
      const seedTs = Date.now();
      for (const a of [{ id: 'proj-a', name: 'ProjA' }, { id: 'proj-b', name: 'ProjB' }]) {
        insLegacyActor.run(a.id, 'worker', a.name, 'root', a.id, h.dir, seedTs);
      }
      for (const a of [
        { id: 'worker-a1', kind: 'worker' as const, name: 'WorkerA1', parentId: 'proj-a', projectId: 'proj-a' },
        { id: 'worker-b1', kind: 'worker' as const, name: 'WorkerB1', parentId: 'proj-b', projectId: 'proj-b' },
      ]) {
        await h.client.request({ op: 'actor.upsert', actor: { ...a, status: 'idle', model: 'test-model', workDir: h.dir } });
      }

      const pastTs = Date.now() - DREAM_UNATTENDED_COOLDOWN_MS - 60_000;
      const projAScope = { actorId: 'proj-a', actorKind: 'project', projectId: 'proj-a' };

      for (const note of [
        { id: 'note-proj-b-subtree', actorId: 'root', content: 'Scoped to proj-b subtree only', systemPin: true, scope: 'subtree:proj-b', topic: 'ProjB Subtree' },
        { id: 'note-worker-b1', actorId: 'worker-b1', content: 'Scoped to worker-b1 only', systemPin: true, scope: 'actor:worker-b1', topic: 'WorkerB1 Pin' },
        { id: 'note-exclude-proj-a', actorId: 'root', content: 'Projects except proj-a', systemPin: true, scope: JSON.stringify({ roles: ['project'], exclude: ['proj-a'] }), topic: 'Exclude ProjA' },
        { id: 'note-root-only', actorId: 'root', content: 'Root only rule', systemPin: true, scope: JSON.stringify({ roles: ['root'] }), topic: 'Root Only' },
      ]) {
        await h.client.request({ op: 'note.create', note });
      }

      assert.equal(hasPinnedNoteChangesSince(h.db.raw, projAScope, pastTs), false);
      await h.client.request({ op: 'note.create', note: { id: 'note-proj-a-subtree', actorId: 'root', content: 'Canonical subtree:proj-a rule', systemPin: true, scope: 'subtree:proj-a', topic: 'ProjA Subtree' } });
      assert.equal(hasPinnedNoteChangesSince(h.db.raw, projAScope, pastTs), true);
      const checkScope = (pinScope: string, actorId: string, expected: boolean, label: string) => {
        const sinceTs = Date.now() + 50_000;
        const noteTs = sinceTs + 1_000;
        const id = `r2b1-${Math.random().toString(36).slice(2, 10)}`;
        h.db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta) VALUES (?, ?, 'system', 'note', ?, NULL, 10, 0, ?, ?)`)
          .run(id, actorId, label, noteTs, JSON.stringify({ content: label, systemPin: true, scope: pinScope, pinnedBy: actorId, pinnedAt: noteTs }));
        try {
          assert.equal(hasPinnedNoteChangesSince(h.db.raw, projAScope, sinceTs), expected, `scope=${pinScope} (${label})`);
        } finally {
          h.db.raw.prepare(`DELETE FROM messages_meta WHERE id = ?`).run(id);
        }
      };

      checkScope('subtree:proj-a', 'proj-a', true, 'subtree:proj-a');
      checkScope('subtree:root', 'root', true, 'ancestor subtree:root');
      checkScope('*', 'root', true, 'wildcard *');
      checkScope('project', 'root', true, 'role token project');
      checkScope(JSON.stringify({ roles: ['project'] }), 'root', true, 'JSON role project');
      checkScope(JSON.stringify([{ subtree: ['proj-a'], exclude: ['worker-a2'] }]), 'proj-a', true, 'JSON subtree include + unrelated exclude');
      checkScope(JSON.stringify([{ include: ['project:proj-a'], exclude: ['proj-b'] }]), 'root', true, 'JSON include project:proj-a + exclude proj-b');
      checkScope('actor:worker-a1', 'proj-a', true, 'descendant actor:worker-a1');
      checkScope('subtree:worker-a1', 'proj-a', true, 'descendant subtree:worker-a1');
      checkScope(JSON.stringify({ include: ['actor:worker-a1'] }), 'proj-a', true, 'JSON include descendant worker-a1');
      checkScope('subtree:proj-b', 'proj-b', false, 'unrelated subtree:proj-b');
      checkScope('actor:worker-b1', 'proj-b', false, 'unrelated descendant worker-b1');
      checkScope(JSON.stringify({ roles: ['project'], exclude: ['proj-a'] }), 'root', false, 'JSON role project excluding proj-a');
      checkScope(JSON.stringify({ subtree: ['proj-a'], exclude: ['proj-a'] }), 'root', false, 'JSON subtree proj-a excluding proj-a');
      checkScope(JSON.stringify({ include: ['actor:worker-a1'], exclude: ['worker-a1'] }), 'proj-a', false, 'JSON descendant worker-a1 excluded');
      checkScope(JSON.stringify({ roles: ['root'] }), 'root', false, 'JSON role root only');
    } finally {
      await h.cleanup();
    }
  });
});

describe('discovery_trigger_shadow observation & live discovery_hint wave latching', () => {
  it('isolates roots, retries failed delivery and rolls back the inbox with the latch', async () => {
    const dir = makeTmpDir('leaf-discovery-retry-');
    const h = createShadowTestHarness(dir);
    const t = 3_000_000_000_000;
    try {
      for (const id of ['agent1', 'agent2']) {
        h.upsertActor(id, 'root', 'running', t);
        for (let i = 0; i < 4; i++) h.upsertActor(id + i, 'worker', 'running', t, id);
      }
      h.db.raw.exec(`
        INSERT INTO issues(id, num, title, status, assignee_id, created_at, updated_at) VALUES
        ('I1', 1, 'a', 'todo', 'agent2', 1, 1), ('I2', 2, 'b', 'todo', 'agent2', 1, 1),
        ('I3', 3, 'c', 'todo', 'agent2', 1, 1), ('I4', 4, 'd', 'todo', 'agent2', 1, 1);
      `);
      await h.sweeper.sweepIdleProjects(t);
      for (const id of ['agent1', 'agent2']) {
        for (let i = 0; i < 4; i++) h.upsertActor(id + i, 'worker', 'exited', t + 1, id);
      }
      h.upsertActor('agent1', 'root', 'held', t + 1);
      await h.sweeper.sweepIdleProjects(t + 1);
      assert.equal(h.posted.length, 0);

      h.upsertActor('agent1', 'root', 'running', t + 2);
      h.db.raw.exec(`CREATE TRIGGER fail_state BEFORE UPDATE ON kernel_meta WHEN NEW.key = 'discovery_hint_state' BEGIN SELECT RAISE(ABORT, 'rollback'); END;`);
      await h.sweeper.sweepIdleProjects(t + 2);
      const inbox = () => h.db.raw.prepare("SELECT target_actor_id FROM inbox WHERE kind='discovery_hint'").all().map((r) => r.target_actor_id);
      assert.deepEqual(inbox(), []);
      h.db.raw.exec('DROP TRIGGER fail_state');
      h.setRejectPost(true);
      await h.sweeper.sweepIdleProjects(t + 3);
      assert.deepEqual(inbox(), []);
      h.setRejectPost(false);
      await h.sweeper.sweepIdleProjects(t + 3);
      assert.deepEqual(inbox(), ['agent1']);
      h.db.raw.exec("DELETE FROM issues WHERE assignee_id='agent2'");
      await h.sweeper.sweepIdleProjects(t + 4);
      assert.deepEqual(inbox(), ['agent1', 'agent2']);
    } finally {
      await h.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets a committed ordinary release reminder cover the low even across a racing sweep', async () => {
    const dir = makeTmpDir('leaf-discovery-covered-');
    const h = createShadowTestHarness(dir);
    try {
      h.upsertActor('agent1', 'root', 'idle', 1);
      for (const id of ['a', 'b', 'c']) h.upsertActor(id, 'worker', 'running', 1);
      h.db.raw.exec("INSERT INTO issues(id,num,title,status,assignee_id,created_at,updated_at) VALUES ('I1',1,'a','todo','agent1',1,1)");
      h.sweeper.observeActiveWorkers(1);
      h.upsertActor('a', 'worker', 'exited', 2);
      h.upsertActor('b', 'worker', 'exited', 2);
      h.sweeper.onWorkerTurnReleased('b', 2);
      await h.sweeper.sweepIdleProjects(3);
      h.db.raw.exec('UPDATE inbox SET drained_at=4');
      await h.sweeper.sweepIdleProjects(5);
      assert.deepEqual(h.posted.map((m) => m.kind), ['idle_sweep']);
    } finally {
      await h.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Rule A: fires on active <= floor(peakActive30m / 2) even while root is busy and 0 ready issues, emits one live discovery_hint, excludes nested sub-workers, and expires 30m peak', async () => {
    const dir = makeTmpDir('leaf-discovery-rule-a-');
    const h = createShadowTestHarness(dir);
    assert.equal(DEFAULT_DISCOVERY_PEAK_WINDOW_MS, 30 * 60_000);
    const t0 = 2_500_000_000_000;
    try {
      h.upsertActor('agent1', 'root', 'running', t0, null);
      for (const id of ['w1', 'w2', 'w3', 'w4']) h.upsertActor(id, 'worker', 'running', t0, 'agent1');
      h.upsertActor('sub-1', 'worker', 'running', t0, 'w1');
      h.upsertActor('sub-2', 'worker', 'running', t0, 'w2');
      assert.deepEqual((await h.sweeper.sweepIdleProjects(t0)).wokenProjects, []);
      assert.equal(h.parseLoggedShadowEvents().length, 0);

      h.upsertActor('w1', 'worker', 'exited', t0 + 2 * 60_000, 'agent1');
      h.upsertActor('w2', 'worker', 'exited', t0 + 2 * 60_000, 'agent1');
      h.upsertActor('sub-1', 'worker', 'exited', t0 + 2 * 60_000, 'w1');
      h.upsertActor('sub-2', 'worker', 'exited', t0 + 2 * 60_000, 'w2');
      assert.deepEqual((await h.sweeper.sweepIdleProjects(t0 + 2 * 60_000)).wokenProjects, []);
      assert.equal(h.posted.length, 0, 'mid-wave drop must not emit live discovery_hint');

      const logged = h.parseLoggedShadowEvents();
      assert.equal(logged.length, 1);
      assert.deepEqual(logged[0], {
        rootId: 'agent1', event: 'discovery_trigger_shadow', ts: t0 + 2 * 60_000, rule: 'A',
        active: 2, peakActive30m: 4, readyTodoCount: 0, recentDispatch10m: 0, running5mCount: 0,
        halfRunning5m: false, reviewActiveCount: 0, halfReviewOrRework: false,
      });
      assert.deepEqual(h.readPersistedShadowEvents(), logged);
      const sqlRows = h.db.raw
        .prepare(`SELECT json_extract(e.value, '$.rule') AS rule, json_extract(e.value, '$.active') AS active, json_extract(e.value, '$.peakActive30m') AS peak FROM kernel_meta m, json_each(m.val) e WHERE m.key = ?`)
        .all(DISCOVERY_TRIGGER_SHADOW_META_KEY) as Array<{ rule: string; active: number; peak: number }>;
      assert.deepEqual(sqlRows.map((r) => ({ rule: r.rule, active: r.active, peak: r.peak })), [{ rule: 'A', active: 2, peak: 4 }]);

      h.upsertActor('w3', 'worker', 'exited', t0 + 3 * 60_000, 'agent1');
      h.upsertActor('w4', 'worker', 'exited', t0 + 3 * 60_000, 'agent1');
      assert.deepEqual((await h.sweeper.sweepIdleProjects(t0 + 3 * 60_000)).wokenProjects, []);
      assert.equal(h.posted.length, 1);
      assert.equal(h.posted[0]!.kind, 'discovery_hint');
      assert.equal(h.posted[0]!.targetActorId, 'agent1');
      assert.deepEqual(h.posted[0]!.payload.rules, ['A']);
      assert.equal(h.posted[0]!.payload.triggerReason, 'drained_to_zero');
      assert.equal(h.posted[0]!.payload.activeWorkers, 0);
      assert.equal(h.posted[0]!.payload.peakWorkers30m, 4);
      assert.equal(h.posted[0]!.payload.readyTodoCount, 0);

      const expiryDir = makeTmpDir('leaf-discovery-peak-expiry-');
      const hExpiry = createShadowTestHarness(expiryDir);
      try {
        hExpiry.upsertActor('agent1', 'root', 'running', t0, null);
        for (const id of ['w1', 'w2', 'w3', 'w4']) hExpiry.upsertActor(id, 'worker', 'running', t0, 'agent1');
        await hExpiry.sweeper.sweepIdleProjects(t0);
        hExpiry.upsertActor('w1', 'worker', 'exited', t0 + 31 * 60_000, 'agent1');
        hExpiry.upsertActor('w2', 'worker', 'exited', t0 + 31 * 60_000, 'agent1');
        hExpiry.upsertActor('w3', 'worker', 'exited', t0 + 30 * 60_000, 'agent1');
        hExpiry.upsertActor('w4', 'worker', 'exited', t0 + 30 * 60_000, 'agent1');
        await hExpiry.sweeper.sweepIdleProjects(t0 + 30 * 60_000 + 1_000);
        hExpiry.upsertActor('w3', 'worker', 'running', t0 + 31 * 60_000, 'agent1');
        hExpiry.upsertActor('w4', 'worker', 'running', t0 + 31 * 60_000, 'agent1');
        await hExpiry.sweeper.sweepIdleProjects(t0 + 31 * 60_000);
        assert.equal(hExpiry.parseLoggedShadowEvents().filter((e) => e.rule === 'A').length, 0);
      } finally {
        await hExpiry.close();
        fs.rmSync(expiryDir, { recursive: true, force: true });
      }
    } finally {
      await h.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Rule B: accurately filters candidate todos, counts recentDispatch10m (excluding review briefs), and fires on halfRunning5m', async () => {
    const dir = makeTmpDir('leaf-discovery-rule-b-');
    const h = createShadowTestHarness(dir);
    const t0 = 2_600_000_000_000;
    try {
      h.upsertActor('agent1', 'root', 'running', t0, null);
      h.upsertActor('w1', 'worker', 'running', t0, 'agent1', 'I100');
      h.upsertActor('w2', 'worker', 'running', t0, 'agent1', null);
      h.upsertActor('w3', 'worker', 'running', t0, 'agent1', null);

      const insertIssue = (id: string, num: number, status: string, assigneeId: string | null, deferUntil: number | null = null, ownerSignal: string | null = 'quiet') => {
        h.db.raw.prepare(`INSERT INTO issues (id, num, title, status, priority, assignee_id, defer_until, owner_signal, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`)
          .run(id, num, `Issue ${id}`, status, assigneeId, deferUntil, ownerSignal, t0, t0);
      };
      insertIssue('I101', 101, 'todo', 'agent1');
      insertIssue('I100', 100, 'todo', 'agent1');
      insertIssue('I102', 102, 'doing', 'agent1');
      insertIssue('I103', 103, 'todo', 'agent1', null, 'needs_decision');
      insertIssue('I104', 104, 'todo', 'w2');
      insertIssue('I106', 106, 'todo', null, t0 + 60 * 60_000);
      insertIssue('I107', 107, 'todo', null);
      h.db.raw.prepare(`INSERT INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES ('I107', 'I102', ?)`).run(t0);
      insertIssue('I109', 109, 'todo', 'agent1', null, 'needs_decision');
      insertIssue('I110', 110, 'todo', 'agent1', null, 'notify');
      const reqInboxSeq = Number(h.db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at) VALUES ('user', 'agent1', 'issue_say', 'I110', '{"text":"Please decide"}', 'now', ?, NULL, ?)`).run(t0, t0).lastInsertRowid);
      h.db.raw.prepare(`INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at, resolved_at) VALUES (?, 'I110', 1, 'agent1', 'Please decide', ?, NULL)`).run(reqInboxSeq, t0);

      const postInbox = (target: string, kind: string, payload: Record<string, unknown>, createdAt: number) => {
        h.db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at) VALUES (?, 'agent1', ?, ?, 'normal', ?, NULL, ?)`).run(target, kind, JSON.stringify(payload), createdAt, createdAt);
      };
      postInbox('w1', 'delegate', { goal: 'Implement feature worker1' }, t0 + 60_000);
      postInbox('w2', 'delegate', { goal: 'Build parser module' }, t0 + 60_000);
      postInbox('w3', 'delegate', { goal: '冷审 I102 代码改动' }, t0 + 60_000);

      await h.sweeper.sweepIdleProjects(t0 + 6 * 60_000);
      assert.equal(h.parseLoggedShadowEvents().length, 0);

      await h.sweeper.sweepIdleProjects(t0 + 12 * 60_000);
      const events = h.parseLoggedShadowEvents();
      assert.equal(events.length, 1);
      assert.deepEqual(events[0], {
        rootId: 'agent1', event: 'discovery_trigger_shadow', ts: t0 + 12 * 60_000, rule: 'B',
        active: 3, peakActive30m: 3, readyTodoCount: 1, recentDispatch10m: 0, running5mCount: 3,
        halfRunning5m: true, reviewActiveCount: 1, halfReviewOrRework: false,
      });
      assert.equal(h.posted.length, 0);
    } finally {
      await h.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Rule B: fires on halfReviewOrRework even when all active workers have been running < 5 minutes', async () => {
    const dir = makeTmpDir('leaf-discovery-rule-b-rev-');
    const h = createShadowTestHarness(dir);
    const t0 = 2_650_000_000_000;
    try {
      h.upsertActor('agent1', 'root', 'running', t0, null);
      for (const id of ['w1', 'w2', 'w3', 'w4']) h.upsertActor(id, 'worker', 'running', t0, 'agent1');
      const postBrief = (target: string, kind: string, goal: string) => {
        h.db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at) VALUES (?, 'agent1', ?, ?, 'normal', ?, NULL, ?)`).run(target, kind, JSON.stringify({ goal }), t0, t0);
      };
      postBrief('w1', 'delegate', '盲审 R2 安全边界');
      postBrief('w2', 'message', '打回修净：补齐边界单测');
      postBrief('w3', 'delegate', 'Implement scheduler telemetry');
      postBrief('w4', 'message', 'Continue step 2');

      await h.sweeper.sweepIdleProjects(t0 + 60_000);
      const events = h.parseLoggedShadowEvents();
      assert.equal(events.length, 1);
      assert.equal(events[0]!.rule, 'B');
      assert.equal(events[0]!.active, 4);
      assert.equal(events[0]!.peakActive30m, 4);
      assert.equal(events[0]!.readyTodoCount, 0);
      assert.equal(events[0]!.recentDispatch10m, 1);
      assert.equal(events[0]!.halfRunning5m, false);
      assert.equal(events[0]!.reviewActiveCount, 2);
      assert.equal(events[0]!.halfReviewOrRework, true);
      assert.equal(h.posted.length, 0);
    } finally {
      await h.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps Rule B diagnostic, latches across time and restart, and rearms only on a real refill', async () => {
    const dir = makeTmpDir('leaf-discovery-wave-');
    const h = createShadowTestHarness(dir);
    let now = 3_000_000_000_000;
    const load = (count: number) => {
      for (let i = 0; i < 10; i++) h.upsertActor('w' + i, 'worker', i < count ? 'running' : 'exited', now);
    };
    try {
      h.upsertActor('agent1', 'root', 'running', now);
      load(10);
      await h.sweeper.sweepIdleProjects(now);
      now += 360_000;
      await h.sweeper.sweepIdleProjects(now);
      assert.deepEqual(h.parseLoggedShadowEvents().map((e) => e.rule), ['B']);
      assert.equal(h.posted.length, 0);
      await h.sweeper.sweepIdleProjects(++now);
      assert.deepEqual(h.parseLoggedShadowEvents().map((e) => e.rule), ['B']);

      load(2);
      h.sweeper.onWorkerTurnReleased('w2', ++now);
      await h.sweeper.flushDiscoveryShadowPersist();
      assert.equal(h.posted.length, 0);
      load(0);
      h.sweeper.onWorkerTurnReleased('w0', ++now);
      await h.sweeper.flushDiscoveryShadowPersist();
      assert.equal(h.posted.length, 1);
      assert.equal(h.posted[0]?.payload.activeWorkers, 0);
      assert.equal(h.posted[0]?.payload.peakWorkers30m, 10);
      h.db.raw.prepare('UPDATE inbox SET drained_at = ?').run(now);
      now += 120 * 60_000;
      await h.sweeper.sweepIdleProjects(now);
      assert.equal(h.posted.length, 1);
      h.sweeper.close();

      const restarted = createShadowTestHarness(dir);
      try {
        await restarted.sweeper.sweepIdleProjects(++now);
        assert.equal(restarted.posted.length, 0);
        load(8);
        restarted.sweeper.observeActiveWorkers(++now);
        load(4);
        restarted.sweeper.onWorkerTurnReleased('w4', ++now);
        await restarted.sweeper.sweepIdleProjects(++now);
        assert.equal(restarted.posted.length, 0);
        assert.deepEqual(restarted.parseLoggedShadowEvents().filter((e) => e.rule === 'A').map((e) => e.active), [4]);
        load(0);
        await restarted.sweeper.sweepIdleProjects(++now);
        assert.deepEqual(restarted.posted.map((m) => m.payload.peakWorkers30m), [8]);
        restarted.db.raw.prepare('UPDATE inbox SET drained_at = ?').run(now);
        await restarted.sweeper.sweepIdleProjects(++now);
        assert.equal(restarted.posted.length, 1);
        load(1);
        restarted.sweeper.observeActiveWorkers(++now);
        // An issue found and resolved within the round resets the empty-round counter.
        restarted.db.raw.exec("INSERT INTO issues(id,num,title,status,created_at,updated_at) VALUES ('I1',1,'found','done',1,1)");
        load(0);
        await restarted.sweeper.sweepIdleProjects(++now);
        assert.equal(restarted.posted.length, 2);
        assert.equal(restarted.posted[1]?.payload.peakWorkers30m, 1);
      } finally {
        await restarted.close();
      }
    } finally {
      await h.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never fires when peakActive30m < 2, and records drained-to-zero waves (active === 0) when peakActive30m >= 2', async () => {
    const dir = makeTmpDir('leaf-discovery-guards-');
    const h = createShadowTestHarness(dir);
    const t0 = 2_800_000_000_000;
    try {
      h.upsertActor('agent1', 'root', 'idle', t0, null);
      h.upsertActor('w1', 'worker', 'running', t0, 'agent1');
      await h.sweeper.sweepIdleProjects(t0);
      await h.sweeper.sweepIdleProjects(t0 + 10 * 60_000);
      h.upsertActor('w1', 'worker', 'exited', t0 + 10 * 60_000 + 5_000, 'agent1');
      await h.sweeper.sweepIdleProjects(t0 + 10 * 60_000 + 5_000);
      assert.equal(h.parseLoggedShadowEvents().length, 0);

      for (const id of ['w1', 'w2', 'w3']) h.upsertActor(id, 'worker', 'running', t0 + 11 * 60_000, 'agent1');
      await h.sweeper.sweepIdleProjects(t0 + 11 * 60_000);
      for (const id of ['w1', 'w2', 'w3']) h.upsertActor(id, 'worker', 'exited', t0 + 17 * 60_000, 'agent1');
      await h.sweeper.sweepIdleProjects(t0 + 17 * 60_000);

      const events = h.parseLoggedShadowEvents();
      assert.deepEqual(
        events.map((e) => ({ rule: e.rule, active: e.active, peakActive30m: e.peakActive30m, halfRunning5m: e.halfRunning5m, halfReviewOrRework: e.halfReviewOrRework })),
        [
          { rule: 'A', active: 0, peakActive30m: 3, halfRunning5m: false, halfReviewOrRework: false },
          { rule: 'B', active: 0, peakActive30m: 3, halfRunning5m: false, halfReviewOrRework: false },
        ],
      );
      assert.deepEqual(h.readPersistedShadowEvents(), events);
    } finally {
      await h.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records wave draining to zero inside 60s throttle window, respects readyTodoCount for Rule B at active === 0, and counts resolved/future owner_requests accurately', async () => {
    const dir = makeTmpDir('leaf-discovery-drain-zero-');
    const h = createShadowTestHarness(dir, { discoveryShadowEvalThrottleMs: 60_000 });
    const t0 = 2_850_000_000_000;
    try {
      h.upsertActor('agent1', 'root', 'running', t0, null);
      for (const id of ['w1', 'w2', 'w3', 'w4']) h.upsertActor(id, 'worker', 'running', t0, 'agent1');
      h.sweeper.observeActiveWorkers(t0);

      const insertTodo = (id: string, num: number, ownerSignal: string) => {
        h.db.raw.prepare(`INSERT INTO issues (id, num, title, status, priority, assignee_id, owner_signal, created_at, updated_at) VALUES (?, ?, ?, 'todo', 1, 'agent1', ?, ?, ?)`).run(id, num, `Todo ${id}`, ownerSignal, t0, t0);
      };
      insertTodo('I201', 201, 'notify');
      insertTodo('I202', 202, 'quiet');
      insertTodo('I203', 203, 'quiet');
      insertTodo('I204', 204, 'needs_decision');

      const insertReq = (issueId: string, deliverAt: number, resolvedAt: number | null) => {
        const seq = Number(h.db.raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at) VALUES ('user', 'agent1', 'issue_say', ?, '{"text":"Q"}', 'now', ?, NULL, ?)`).run(issueId, deliverAt, t0).lastInsertRowid);
        h.db.raw.prepare(`INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at, resolved_at, resolved_reason) VALUES (?, ?, 1, 'agent1', 'Q', ?, ?, ?)`).run(seq, issueId, t0, resolvedAt, resolvedAt ? 'answered' : null);
      };
      insertReq('I201', t0, t0 + 1_000);
      insertReq('I202', t0 + 30 * 60_000, null);
      insertReq('I203', t0, null);

      for (const [id, offset] of [['w1', 10_000], ['w2', 25_000], ['w3', 40_000], ['w4', 55_000]] as const) {
        h.upsertActor(id, 'worker', 'exited', t0 + offset, 'agent1');
        h.sweeper.onWorkerTurnReleased(id, t0 + offset);
      }
      await h.sweeper.flushDiscoveryShadowPersist();
      assert.equal(h.parseLoggedShadowEvents().length, 0);

      await h.sweeper.sweepIdleProjects(t0 + 70_000);
      assert.deepEqual(
        h.parseLoggedShadowEvents().map((e) => ({ rule: e.rule, active: e.active, peakActive30m: e.peakActive30m, readyTodoCount: e.readyTodoCount, halfRunning5m: e.halfRunning5m, halfReviewOrRework: e.halfReviewOrRework })),
        [
          { rule: 'A', active: 0, peakActive30m: 4, readyTodoCount: 2, halfRunning5m: false, halfReviewOrRework: false },
          { rule: 'B', active: 0, peakActive30m: 4, readyTodoCount: 2, halfRunning5m: false, halfReviewOrRework: false },
        ],
      );

      const dir2 = makeTmpDir('leaf-discovery-drain-release-');
      const h2 = createShadowTestHarness(dir2, { discoveryShadowEvalThrottleMs: 60_000 });
      try {
        h2.upsertActor('agent1', 'root', 'running', t0, null);
        h2.upsertActor('w1', 'worker', 'running', t0, 'agent1');
        h2.upsertActor('w2', 'worker', 'running', t0, 'agent1');
        h2.sweeper.observeActiveWorkers(t0);
        for (const [id, num] of [['I301', 301], ['I302', 302]] as const) {
          h2.db.raw.prepare(`INSERT INTO issues (id, num, title, status, priority, assignee_id, owner_signal, created_at, updated_at) VALUES (?, ?, ?, 'todo', 1, 'agent1', 'quiet', ?, ?)`).run(id, num, `Ready ${id}`, t0, t0);
        }
        h2.upsertActor('w1', 'worker', 'exited', t0 + 10_000, 'agent1');
        h2.upsertActor('w2', 'worker', 'exited', t0 + 10_000, 'agent1');
        h2.sweeper.onWorkerTurnReleased('w2', t0 + 10_000);
        await h2.sweeper.flushDiscoveryShadowPersist();

        const ev2 = h2.parseLoggedShadowEvents();
        assert.equal(ev2.length, 1);
        assert.equal(ev2[0]!.rule, 'A');
        assert.equal(ev2[0]!.active, 0);
        assert.equal(ev2[0]!.peakActive30m, 2);
        assert.equal(ev2[0]!.readyTodoCount, 2);
      } finally {
        await h2.close();
        fs.rmSync(dir2, { recursive: true, force: true });
      }
    } finally {
      await h.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('KernelServer integration: routes discovery_trigger_shadow to server logStream and kernel_meta with zero extra reminders', async () => {
    const serverLogs: string[] = [];
    const h = await startTestKernel({
      prefix: 'leaf-discovery-srv-',
      serverOptions: { groupCommitMs: 1, logStream: { write: (c: string) => { serverLogs.push(c); return true; } } },
    });
    seedAutopilot(h.db.raw, true);
    try {
      await h.client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'running' } });
      const leases = new Map<string, { turnId: string; leaseEpoch: number }>();
      for (const id of ['w-1', 'w-2']) {
        await h.client.request({ op: 'actor.upsert', actor: { id, kind: 'worker', name: id, parentId: 'agent1', status: 'idle' } });
        const acq = await h.client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: id, turnId: `turn-${id}` });
        assert.equal(acq.ok, true);
        leases.set(id, { turnId: `turn-${id}`, leaseEpoch: acq.leaseEpoch! });
      }
      const lease1 = leases.get('w-1')!;
      await h.client.request({ op: 'boundary.commit', boundary: { actorId: 'w-1', turnId: lease1.turnId, leaseEpoch: lease1.leaseEpoch, actorStatus: 'exited', messages: [] } });
      assert.deepEqual((await h.server.timers.sweepIdleProjects()).wokenProjects, []);

      assert.equal(
        h.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'agent1'`).get()?.c,
        0,
      );

      const shadowLogs = extractShadowLogs(serverLogs);
      assert.equal(shadowLogs.length, 1);
      assert.equal(shadowLogs[0]!.rule, 'A');
      assert.equal(shadowLogs[0]!.active, 1);
      assert.equal(shadowLogs[0]!.peakActive30m, 2);

      const metaRow = h.db.raw.prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`).get(DISCOVERY_TRIGGER_SHADOW_META_KEY) as { val: string } | undefined;
      assert.ok(metaRow?.val);
      assert.equal((JSON.parse(metaRow.val) as DiscoveryShadowEvent[])[0]!.rule, 'A');

      const lease2 = leases.get('w-2')!;
      await h.client.request({ op: 'boundary.commit', boundary: { actorId: 'w-2', turnId: lease2.turnId, leaseEpoch: lease2.leaseEpoch, actorStatus: 'exited', messages: [] } });
      assert.deepEqual((await h.server.timers.sweepIdleProjects()).wokenProjects, []);

      const rootInboxRows = h.db.raw.prepare(`SELECT sender_id, kind FROM inbox WHERE target_actor_id = 'agent1'`).all() as Array<{ sender_id: string; kind: string }>;
      assert.equal(rootInboxRows.length, 1);
      assert.equal(rootInboxRows[0]!.sender_id, 'harness');
      assert.equal(rootInboxRows[0]!.kind, 'discovery_hint');
    } finally {
      await h.cleanup();
    }
  });

  it('delivers on release before throttled shadow evaluation, without repeating at lower levels', async () => {
    const dir = makeTmpDir('leaf-discovery-release-');
    const h = createShadowTestHarness(dir, { discoveryShadowEvalThrottleMs: 60_000 });
    assert.equal(DEFAULT_DISCOVERY_SHADOW_EVAL_THROTTLE_MS, 60_000);
    const t0 = 2_900_000_000_000;
    try {
      h.upsertActor('agent1', 'root', 'idle', t0, null);
      for (const id of ['w1', 'w2', 'w3', 'w4']) h.upsertActor(id, 'worker', 'running', t0, 'agent1');
      h.sweeper.observeActiveWorkers(t0);

      h.upsertActor('w1', 'worker', 'exited', t0 + 10_000, 'agent1');
      h.sweeper.onWorkerTurnReleased('w1', t0 + 10_000);
      await h.sweeper.flushDiscoveryShadowPersist();
      assert.equal(h.parseLoggedShadowEvents().length, 0);

      h.upsertActor('w2', 'worker', 'exited', t0 + 25_000, 'agent1');
      h.sweeper.onWorkerTurnReleased('w2', t0 + 25_000);
      await h.sweeper.flushDiscoveryShadowPersist();
      assert.equal(h.parseLoggedShadowEvents().length, 0);
      assert.equal(h.posted.length, 0);

      h.upsertActor('w3', 'worker', 'exited', t0 + 75_000, 'agent1');
      h.sweeper.onWorkerTurnReleased('w3', t0 + 75_000);
      await h.sweeper.flushDiscoveryShadowPersist();
      const logged = h.parseLoggedShadowEvents();
      assert.equal(logged.length, 1);
      assert.equal(logged[0]!.rule, 'A');
      assert.equal(logged[0]!.active, 1);
      assert.equal(logged[0]!.peakActive30m, 4);
      assert.deepEqual(h.readPersistedShadowEvents(), logged);
      assert.equal(h.posted.length, 0);

      h.upsertActor('w4', 'worker', 'exited', t0 + 85_000, 'agent1');
      h.sweeper.onWorkerTurnReleased('w4', t0 + 85_000);
      await h.sweeper.flushDiscoveryShadowPersist();
      assert.equal(h.posted.length, 1);
      assert.equal(h.posted[0]?.payload.activeWorkers, 0);
      assert.equal(h.posted[0]?.payload.triggerReason, 'drained_to_zero');

      h.db.raw.prepare('UPDATE inbox SET drained_at = ?').run(t0 + 90_000);
      h.upsertActor('w5', 'worker', 'running', t0 + 5 * 60_000, 'agent1');
      h.sweeper.observeActiveWorkers(t0 + 5 * 60_000);
      h.upsertActor('w5', 'worker', 'exited', t0 + 6 * 60_000, 'agent1');
      h.sweeper.onWorkerTurnReleased('w5', t0 + 6 * 60_000);
      await h.sweeper.flushDiscoveryShadowPersist();
      const loggedAfterB = h.parseLoggedShadowEvents();
      assert.deepEqual(loggedAfterB.map((e) => e.rule), ['A', 'B']);
      assert.deepEqual(h.readPersistedShadowEvents(), loggedAfterB);
      assert.equal(h.posted.length, 2);
    } finally {
      await h.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('KernelServer onTurnReleased integration fires and persists discovery_trigger_shadow WITHOUT calling sweepIdleProjects', async () => {
    const serverLogs: string[] = [];
    const h = await startTestKernel({
      prefix: 'leaf-discovery-rel-srv-',
      serverOptions: { groupCommitMs: 1, logStream: { write: (c: string) => { serverLogs.push(c); return true; } } },
    });
    seedAutopilot(h.db.raw, true);
    try {
      await h.client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
      const leases = new Map<string, { turnId: string; leaseEpoch: number }>();
      for (const id of ['w-1', 'w-2']) {
        await h.client.request({ op: 'actor.upsert', actor: { id, kind: 'worker', name: id, parentId: 'agent1', status: 'idle' } });
        const acq = await h.client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: id, turnId: `turn-${id}` });
        assert.equal(acq.ok, true);
        leases.set(id, { turnId: `turn-${id}`, leaseEpoch: acq.leaseEpoch! });
      }
      const lease1 = leases.get('w-1')!;
      await h.client.request({ op: 'boundary.commit', boundary: { actorId: 'w-1', turnId: lease1.turnId, leaseEpoch: lease1.leaseEpoch, actorStatus: 'exited', messages: [] } });
      await h.client.request({ op: 'turn.release', actorId: 'w-1', turnId: lease1.turnId, leaseEpoch: lease1.leaseEpoch });
      await h.server.timers.flushDiscoveryShadowPersist();

      assert.equal(
        h.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'agent1'`).get()?.c,
        0,
      );

      const shadowLogs = extractShadowLogs(serverLogs);
      assert.equal(shadowLogs.length, 1);
      assert.equal(shadowLogs[0]!.rule, 'A');
      assert.equal(shadowLogs[0]!.active, 1);
      assert.equal(shadowLogs[0]!.peakActive30m, 2);

      const metaRow = h.db.raw.prepare(`SELECT val FROM kernel_meta WHERE key = ? LIMIT 1`).get(DISCOVERY_TRIGGER_SHADOW_META_KEY) as { val: string } | undefined;
      assert.ok(metaRow?.val);
      assert.equal((JSON.parse(metaRow.val) as DiscoveryShadowEvent[])[0]!.rule, 'A');

      const lease2 = leases.get('w-2')!;
      await h.client.request({ op: 'boundary.commit', boundary: { actorId: 'w-2', turnId: lease2.turnId, leaseEpoch: lease2.leaseEpoch, actorStatus: 'exited', messages: [] } });
      await h.client.request({ op: 'turn.release', actorId: 'w-2', turnId: lease2.turnId, leaseEpoch: lease2.leaseEpoch });
      await h.server.timers.flushDiscoveryShadowPersist();

      const rootInboxRows = h.db.raw.prepare(`SELECT sender_id, kind FROM inbox WHERE target_actor_id = 'agent1'`).all() as Array<{ sender_id: string; kind: string }>;
      assert.equal(rootInboxRows.length, 1);
      assert.equal(rootInboxRows[0]!.sender_id, 'harness');
      assert.equal(rootInboxRows[0]!.kind, 'discovery_hint');
    } finally {
      await h.cleanup();
    }
  });

  it('KernelServer closes with the last release queued and rearms a smaller wave after restart', async () => {
    const dir = makeTmpDir('leaf-discovery-close-');
    try {
      const first = await openWaveServer(dir, 30);
      try {
        const workers = [];
        for (const id of ['a', 'b', 'c', 'd']) workers.push(await first.start(id));
        for (const [i, worker] of workers.entries()) {
          await worker.exit();
          await worker.release();
          if (i === 1) {
            await first.flush();
            assert.equal(first.hints().length, 0);
          }
        }
      } finally {
        await first.close();
      }
      const second = await openWaveServer(dir);
      try {
        assert.deepEqual(second.state(), { phase: 'drained', peak: 0 });
        await second.drain();
        const e = await second.start('e');
        const f = await second.start('f');
        await e.exit();
        await e.release();
        await second.flush();
        assert.deepEqual(second.state(), { phase: 'armed', peak: 2 });
        assert.equal(second.hints().length, 0);
        await f.exit();
        await f.release();
        await second.flush();
        assert.deepEqual(second.state(), { phase: 'drained', peak: 0 });
        assert.equal(second.hints().length, 1);
      } finally {
        await second.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('KernelServer ignores a late release from the drained wave while a single new worker runs', async () => {
    const dir = makeTmpDir('leaf-discovery-late-');
    const kernel = await openWaveServer(dir);
    try {
      const a = await kernel.start('a');
      const b = await kernel.start('b');
      await a.exit();
      await b.exit();
      await a.release();
      await kernel.flush();
      assert.deepEqual(kernel.state(), { phase: 'drained', peak: 0 });
      await kernel.drain();
      await kernel.start('c');
      await kernel.flush();
      assert.deepEqual(kernel.state(), { phase: 'armed', peak: 1 });
      await b.release();
      await kernel.flush();
      assert.deepEqual(kernel.state(), { phase: 'armed', peak: 1 });
      assert.equal(kernel.hints().length, 0);
    } finally {
      await kernel.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
