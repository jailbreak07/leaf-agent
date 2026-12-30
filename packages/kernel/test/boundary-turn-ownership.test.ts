import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelClient, type KernelDb, KernelServer, openKernelDb, putTrace, runCasGcAsync } from '../src/index.ts';
import { makeTmpDir } from './helpers.ts';
import { makeTmpDir as makeTempDir } from './helpers/tmp.ts';

describe('P0 Group 2: kernel boundary.commit turnId ownership guard', () => {
  it('rejects missing/expired/mismatched turnId with TURN_NOT_OWNED without mutating DB state, accepts matching turnId, and keeps undefined turnId backward-compatible', async () => {
    const dir = makeTmpDir('leaf-turn-owner-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    await server.start();

    const c1 = new KernelClient(sock);
    const c2 = new KernelClient(sock);
    await c1.connect();
    await c2.connect();

    try {
      await c1.request({
        op: 'actor.upsert',
        actor: {
          id: 'worker-guard',
          kind: 'worker',
          name: 'worker-guard',
          status: 'idle',
          budgetCents: 1000,
        },
      });
      const inboxPost = await c1.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'worker-guard',
          senderId: 'user',
          kind: 'message',
          payload: { text: 'important work' },
        },
      });

      const getMsgCount = () =>
        (
          db.raw
            .prepare(`SELECT COUNT(*) AS c FROM messages_meta WHERE actor_id = 'worker-guard'`)
            .get() as { c: number }
        ).c;

      const assertNoMutations = (expectedMsgCount = 0) => {
        const actor = db.raw
          .prepare(`SELECT spent_cents, status FROM actors WHERE id = 'worker-guard'`)
          .get() as { spent_cents: number; status: string };
        const msgCount = getMsgCount();
        const inboxRow = db.raw
          .prepare(`SELECT drained_at FROM inbox WHERE seq = ?`)
          .get(inboxPost.inboxSeq) as { drained_at: number | null };
        const waitCount = (
          db.raw
            .prepare(`SELECT COUNT(*) AS c FROM actor_waits WHERE actor_id = 'worker-guard'`)
            .get() as { c: number }
        ).c;
        assert.equal(actor.spent_cents, 0, 'spent_cents must not mutate on rejected commit');
        assert.equal(msgCount, expectedMsgCount, 'messages_meta must not mutate on rejected commit');
        assert.equal(inboxRow.drained_at, null, 'inbox must not be drained on rejected commit');
        assert.equal(waitCount, 0, 'actor_waits must not mutate on rejected commit');
      };

      // 1. No active turn: commit with turnId MUST reject with TURN_NOT_OWNED without mutating state
      await assert.rejects(
        () =>
          c1.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'worker-guard',
              turnId: 'turn-unacquired',
              actualCostCents: 50,
              messages: [{ id: 'm-unacq', role: 'assistant', kind: 'assistant', summary: 'nope' }],
              drainInboxSeqs: [inboxPost.inboxSeq],
              waits: [{ actorId: 'worker-guard', waitKind: 'owner', nextHint: 'wait' }],
            },
          }),
        (err: Error & { code?: string; data?: { activeTurnId?: string | null } }) => {
          assert.equal(err.code, 'TURN_NOT_OWNED');
          assert.equal(err.data?.activeTurnId, null);
          return true;
        },
      );
      assertNoMutations();

      // 2. c1 acquires turn-1, disconnects (kernel reaps turn-1), c2 acquires turn-2.
      //    Stale commit citing turn-1 MUST be rejected with TURN_NOT_OWNED (activeTurnId = turn-2).
      const acq1 = await c1.request<{ ok: boolean }>({
        op: 'turn.acquire',
        actorId: 'worker-guard',
        turnId: 'turn-1',
      });
      assert.equal(acq1.ok, true);
      await c1.close();

      // Wait briefly for server socket close cleanup
      await new Promise((r) => setTimeout(r, 25));

      const acq2 = await c2.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'worker-guard',
        turnId: 'turn-2',
      });
      assert.equal(acq2.ok, true);

      // Mid-turn disconnect recovery may record a durable `turn_interrupted` row before turn-2 is acquired;
      // snapshot the count prior to the rejected stale commit so we verify the commit itself causes zero mutations.
      const msgCountBeforeStaleCommit = getMsgCount();

      const c1Reconnected = new KernelClient(sock);
      await c1Reconnected.connect();
      try {
        await assert.rejects(
          () =>
            c1Reconnected.request({
              op: 'boundary.commit',
              boundary: {
                actorId: 'worker-guard',
                turnId: 'turn-1',
                actualCostCents: 75,
                messages: [{ id: 'm-stale', role: 'assistant', kind: 'assistant', summary: 'stale' }],
                drainInboxSeqs: [inboxPost.inboxSeq],
              },
            }),
          (err: Error & { code?: string; data?: { activeTurnId?: string | null; turnId?: string } }) => {
            assert.equal(err.code, 'TURN_NOT_OWNED');
            assert.equal(err.data?.turnId, 'turn-1');
            assert.equal(err.data?.activeTurnId, 'turn-2');
            return true;
          },
        );
        assertNoMutations(msgCountBeforeStaleCommit);
        const staleMsg = db.raw.prepare(`SELECT id FROM messages_meta WHERE id = 'm-stale'`).get();
        assert.equal(staleMsg, undefined, 'stale message must not be inserted on rejected commit');
      } finally {
        await c1Reconnected.close();
      }

      // 3. Matching turnId ('turn-2') + leaseEpoch succeeds and mutates DB state atomically
      const commitOk = await c2.request<{ seq: number; spentCents: number; drained: number }>({
        op: 'boundary.commit',
        boundary: {
          actorId: 'worker-guard',
          turnId: 'turn-2',
          leaseEpoch: acq2.leaseEpoch,
          actualCostCents: 40,
          actorStatus: 'idle',
          messages: [{ id: 'm-valid', role: 'assistant', kind: 'assistant', summary: 'valid' }],
          drainInboxSeqs: [inboxPost.inboxSeq],
        },
      });
      assert.ok(commitOk.seq > 0);
      assert.equal(commitOk.spentCents, 40);
      assert.equal(commitOk.drained, 1);

      // 4. After releasing turn-2, a non-turn admin commit (turnId omitted) remains backward-compatible
      await c2.request({ op: 'turn.release', actorId: 'worker-guard', turnId: 'turn-2', leaseEpoch: acq2.leaseEpoch });
      const adminCommit = await c2.request<{ seq: number }>({
        op: 'boundary.commit',
        boundary: {
          actorId: 'worker-guard',
          messages: [{ id: 'm-admin', role: 'system', kind: 'note', summary: 'admin note' }],
        },
      });
      assert.ok(adminCommit.seq > commitOk.seq);
    } finally {
      await c1.close().catch(() => {});
      await c2.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('R61-1: boundary.commit atomic quarantine eliminates retry backoff TOCTOU', () => {
  it('atomically quarantines actor in boundary.commit so competing runner is blocked immediately after turn.release', async () => {
    const tmp = await makeTempDir('leaf-r61-boundary-q-');
    const db = openKernelDb(path.join(tmp, 'state.db'));
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    const runner1 = new KernelClient(sockPath);
    const runner2 = new KernelClient(sockPath);

    try {
      await server.start();
      await runner1.connect();
      await runner2.connect();

      await runner1.request({
        op: 'actor.upsert',
        actor: { id: 'w-r61-1', kind: 'worker', name: 'w-r61-1', status: 'idle', model: 'delegate:agy' },
      });
      await runner1.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-r61-1',
          senderId: 'agent1',
          kind: 'message',
          payload: { text: 'do work' },
        },
      });

      const wakeupsOnRunner2: Array<Record<string, unknown>> = [];
      runner2.onNotify((n) => {
        if (n.event === 'wakeup' && n.actorId === 'w-r61-1') {
          wakeupsOnRunner2.push(n);
        }
      });

      // Runner 1 acquires turn 1
      const acq1 = (await runner1.request({
        op: 'turn.acquire',
        actorId: 'w-r61-1',
        turnId: 'turn-1',
      })) as { ok: boolean; leaseEpoch?: number };
      assert.equal(acq1.ok, true);
      assert.ok(typeof acq1.leaseEpoch === 'number' && acq1.leaseEpoch > 0);

      // Runner 1 commits a retryable failure with actorStatus='idle' AND atomic quarantine (5000ms)
      const commitRes = (await runner1.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'w-r61-1',
          turnId: 'turn-1',
          leaseEpoch: acq1.leaseEpoch,
          idempotencyKey: 'batch:r61-1:1',
          actorStatus: 'idle',
          turnAttemptSettlement: {
            status: 'failed',
            hadProgress: false,
            stepsCompleted: 0,
            failureReason: 'timeout_step0',
          },
          quarantine: {
            reason: 'timeout_step0',
            faultDomain: 'session_client',
            fatal: false,
            backoffMs: 5_000,
            countTowardsGlobalCb: false,
          },
        },
      })) as { committedAt: number; quarantinedUntil?: number | null };

      assert.ok(
        typeof commitRes.quarantinedUntil === 'number' && commitRes.quarantinedUntil >= commitRes.committedAt + 4_500,
        `expected quarantinedUntil >= committedAt + 4500, got ${String(commitRes.quarantinedUntil)}`,
      );

      // Runner 1 releases turn lease (no separate actor.quarantine RPC is sent!)
      const rel = (await runner1.request({
        op: 'turn.release',
        actorId: 'w-r61-1',
        turnId: 'turn-1',
        leaseEpoch: acq1.leaseEpoch,
      })) as { released: boolean };
      assert.equal(rel.released, true);

      // Runner 2 IMMEDIATELY tries to steal the actor (0ms after release, simulating 9-44ms race)
      const acq2 = (await runner2.request({
        op: 'turn.acquire',
        actorId: 'w-r61-1',
        turnId: 'turn-2',
      })) as { ok: boolean; reason?: string; retryAfterMs?: number; quarantineReason?: string };
      assert.equal(acq2.ok, false, 'competing runner must be blocked by atomic quarantine');
      assert.equal(acq2.reason, 'actor_quarantined');
      assert.equal(acq2.quarantineReason, 'timeout_step0');
      assert.ok(
        typeof acq2.retryAfterMs === 'number' && acq2.retryAfterMs > 1_000,
        `expected retryAfterMs > 1000ms, got ${String(acq2.retryAfterMs)}`,
      );

      // Spurious wakeup must NOT have been emitted on turn.release while quarantined
      assert.equal(wakeupsOnRunner2.length, 0, 'turn.release must not emit wakeup while actor is quarantined');

      const { turnPhases } = await runner1.request({ op: 'metrics' }) as {
        turnPhases: { lifetime: { totalMs: { count: number } }; recent: { outcome: string }[] };
      };
      assert.equal(turnPhases.lifetime.totalMs.count, 1, 'release must not duplicate the committed failure');
      assert.deepEqual(turnPhases.recent.map(sample => sample.outcome), ['failed']);
    } finally {
      runner1.close();
      runner2.close();
      await server.close();
      db.close();
    }
  });

  it('supports absolute quarantineUntil, rolls back on STALE, rejects spendReconciliationOnly, and is idempotent on replay', async () => {
    const tmp = await makeTempDir('leaf-r61-boundary-q-edge-');
    const db = openKernelDb(path.join(tmp, 'state.db'));
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    const client = new KernelClient(sockPath);

    try {
      await server.start();
      await client.connect();

      await client.request({
        op: 'actor.upsert',
        actor: { id: 'w-r61-edge', kind: 'worker', name: 'w-r61-edge', status: 'idle', model: 'delegate:agy' },
      });
      await client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-r61-edge',
          senderId: 'agent1',
          kind: 'message',
          payload: { text: 'edge case' },
        },
      });

      const acq = (await client.request({
        op: 'turn.acquire',
        actorId: 'w-r61-edge',
        turnId: 'turn-edge-1',
      })) as { ok: boolean; leaseEpoch?: number };
      assert.equal(acq.ok, true);

      // 1. Failing boundary.commit (STALE expectedSyncSeq) MUST NOT apply quarantine
      await assert.rejects(
        () =>
          client.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-r61-edge',
              turnId: 'turn-edge-1',
              leaseEpoch: acq.leaseEpoch,
              expectedSyncSeq: 0,
              actorStatus: 'idle',
              quarantine: {
                reason: 'stale_should_rollback',
                fatal: false,
                backoffMs: 10_000,
                countTowardsGlobalCb: false,
              },
            },
          }),
        (err: unknown) => Boolean(err && typeof err === 'object' && (err as { code?: string }).code === 'STALE'),
      );
      assert.equal(
        server.scheduler.isActorWakeupEligible('w-r61-edge', Date.now()),
        true,
        'STALE rollback must not leave actor quarantined',
      );

      // 2. spendReconciliationOnly MUST reject quarantine with INVALID_PARAMS
      await assert.rejects(
        () =>
          client.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'w-r61-edge',
              spendReconciliationOnly: true,
              spendItems: [{ accountingId: 'acct-1', kind: 'main', costCents: 1 }],
              quarantine: { reason: 'forbidden', backoffMs: 5_000 },
            },
          }),
        (err: unknown) => Boolean(err && typeof err === 'object' && (err as { code?: string }).code === 'INVALID_PARAMS'),
      );

      // 3. Absolute quarantineUntil commits cleanly & idempotent replay does not re-apply
      let quarantineCalls = 0;
      const origQuarantine = server.scheduler.quarantineActor.bind(server.scheduler);
      server.scheduler.quarantineActor = ((actorId, opts) => {
        assert.equal(opts.faultDomain, 'local_infra');
        quarantineCalls += 1;
        return origQuarantine(actorId, opts);
      }) as typeof server.scheduler.quarantineActor;

      const targetUntil = Date.now() + 8_000;
      const boundary = {
        actorId: 'w-r61-edge',
        turnId: 'turn-edge-1',
        leaseEpoch: acq.leaseEpoch,
        idempotencyKey: 'batch:r61-edge:1',
        actorStatus: 'idle',
        turnAttemptSettlement: {
          status: 'failed' as const,
          hadProgress: false,
          stepsCompleted: 0,
          failureReason: 'timeout_step0',
        },
        quarantine: {
          reason: 'timeout_step0',
          fatal: false,
          faultDomain: 'actor_error', // legacy wire value
          quarantineUntil: targetUntil,
          countTowardsGlobalCb: false,
        },
      };

      const first = (await client.request({ op: 'boundary.commit', boundary })) as {
        quarantinedUntil?: number | null;
        idempotent?: boolean;
      };
      assert.equal(first.idempotent, undefined);
      assert.equal(quarantineCalls, 1);
      assert.ok(typeof first.quarantinedUntil === 'number' && first.quarantinedUntil >= targetUntil - 50);

      const replay = (await client.request({ op: 'boundary.commit', boundary })) as {
        quarantinedUntil?: number | null;
        idempotent?: boolean;
      };
      assert.equal(replay.idempotent, true);
      assert.equal(quarantineCalls, 1, 'idempotent replay must not invoke quarantineActor again');
    } finally {
      client.close();
      await server.close();
      db.close();
    }
  });
});

{
  const DAY_MS = 24 * 60 * 60 * 1000;

  function getTraceRow(
    db: KernelDb,
    id: string,
  ): { pinned: number; expires_at: number | null } | undefined {
    return db.raw
      .prepare('SELECT pinned, expires_at FROM trace_index WHERE id = ?')
      .get(id) as { pinned: number; expires_at: number | null } | undefined;
  }

  describe('Wave 4 Integrity Regressions (F4, F5, F7)', () => {
    it('F4a: boundary.commit detects concurrent compact.commit via STALE and server-assigns monotonic view_entries positions', async () => {
      const tmp = await makeTempDir('leaf-f4a-');
      const db = openKernelDb(path.join(tmp, 'state.db'));
      const tracesDir = path.join(tmp, 'traces');
      const sockPath = path.join(tmp, 'kernel.sock');
      const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
      const client = new KernelClient(sockPath);

      try {
        await server.start();
        await client.connect();

        await client.request({
          op: 'actor.upsert',
          actor: { id: 'a-f4', kind: 'worker', name: 'a-f4', status: 'idle' },
        });

        // Seed 5 active entries at positions 1..5
        for (let i = 1; i <= 5; i += 1) {
          await client.request({
            op: 'note.create',
            note: { actorId: 'a-f4', id: `seed-${i}`, content: `entry ${i}` },
          });
        }

        // Snapshot actor sync seq BEFORE compact.commit
        const seqBeforeCompact = Number(
          (
            db.raw
              .prepare(
                `SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_actions WHERE entity_type IN ('actor', 'view_entry') AND entity_id = ?`,
              )
              .get('a-f4') as { seq: number }
          ).seq,
        );

        // Concurrent compact.commit with watermarkPos=3 and 2 notes:
        // shifts pos 4,5 -> pos 6,7; inserts notes at pos 4 (inactive) & pos 5 (active compact)
        const cmp = await client.request<{ seq: number; compactNoteId: string }>({
          op: 'compact.commit',
          compact: {
            actorId: 'a-f4',
            watermarkPos: 3,
            notes: [
              { id: 'cmp-part-1', content: 'part 1' },
              { id: 'cmp-summary', content: 'final summary' },
            ],
          },
        });
        assert.ok(cmp.seq > seqBeforeCompact);

        // 1. boundary.commit with pre-compact expectedSyncSeq MUST be rejected as STALE
        await assert.rejects(
          () =>
            client.request({
              op: 'boundary.commit',
              boundary: {
                actorId: 'a-f4',
                expectedSyncSeq: seqBeforeCompact,
                viewEntries: [
                  { entryId: 'turn-u1', entryKind: 'user', position: 6, active: true },
                  { entryId: 'turn-a1', entryKind: 'assistant', position: 7, active: true },
                ],
              },
            }),
          (err: Error & { code?: string }) => err.code === 'STALE',
          'boundary.commit must detect concurrent compact.commit via STALE',
        );

        // 2. Retrying with refreshed expectedSyncSeq AND stale client positions (6, 7)
        //    must NOT collide with shifted entries at 6, 7; kernel assigns 8, 9.
        await client.request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'a-f4',
            expectedSyncSeq: cmp.seq,
            viewEntries: [
              { entryId: 'turn-u1', entryKind: 'user', position: 6, active: true },
              { entryId: 'turn-a1', entryKind: 'assistant', position: 7, active: true },
            ],
          },
        });

        const activeRows = db.raw
          .prepare(
            `SELECT entry_id, position FROM view_entries WHERE actor_id = 'a-f4' AND active = 1 ORDER BY position ASC, id ASC`,
          )
          .all() as Array<{ entry_id: string; position: number }>;

        assert.deepEqual(
          activeRows.map((r) => ({ entry_id: r.entry_id, position: r.position })),
          [
            { entry_id: 'cmp-summary', position: 5 },
            { entry_id: 'seed-4', position: 6 },
            { entry_id: 'seed-5', position: 7 },
            { entry_id: 'turn-u1', position: 8 },
            { entry_id: 'turn-a1', position: 9 },
          ],
        );
      } finally {
        await client.close();
        await server.close();
        db.close();
        await fsp.rm(tmp, { recursive: true, force: true });
      }
    });

    it('F4b: compact.commit idempotencyKey prevents double-shifting and duplicate compact notes on retry', async () => {
      const tmp = await makeTempDir('leaf-f4b-');
      const db = openKernelDb(path.join(tmp, 'state.db'));
      const tracesDir = path.join(tmp, 'traces');
      const sockPath = path.join(tmp, 'kernel.sock');
      const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
      const client = new KernelClient(sockPath);

      try {
        await server.start();
        await client.connect();

        await client.request({
          op: 'actor.upsert',
          actor: { id: 'a-idem', kind: 'worker', name: 'a-idem', status: 'idle' },
        });
        for (let i = 1; i <= 3; i += 1) {
          await client.request({
            op: 'note.create',
            note: { actorId: 'a-idem', id: `n-${i}`, content: `note ${i}` },
          });
        }

        const compactReq = {
          op: 'compact.commit' as const,
          compact: {
            actorId: 'a-idem',
            watermarkPos: 2,
            idempotencyKey: 'compact-key-1',
            notes: [
              { id: 'c-1', content: 'intermediate' },
              { id: 'c-2', content: 'final compact' },
            ],
          },
        };

        const first = await client.request<{
          seq: number;
          compactNoteId: string;
          noteIds: string[];
          idempotent?: boolean;
        }>(compactReq);
        assert.equal(first.idempotent, undefined);
        assert.equal(first.compactNoteId, 'c-2');

        // Replay exact same request
        const second = await client.request<{
          seq: number;
          compactNoteId: string;
          noteIds: string[];
          idempotent?: boolean;
        }>(compactReq);
        assert.equal(second.idempotent, true);
        assert.equal(second.seq, first.seq);
        assert.deepEqual(second.noteIds, first.noteIds);

        // Verify post-watermark entry n-3 was shifted ONCE (pos 3 -> 5, NOT 7) and no duplicate compact notes exist
        const activeRows = db.raw
          .prepare(
            `SELECT entry_id, position FROM view_entries WHERE actor_id = 'a-idem' AND active = 1 ORDER BY position ASC`,
          )
          .all() as Array<{ entry_id: string; position: number }>;

        assert.deepEqual(
          activeRows.map((r) => ({ entry_id: r.entry_id, position: r.position })),
          [
            { entry_id: 'c-2', position: 4 },
            { entry_id: 'n-3', position: 5 },
          ],
        );
      } finally {
        await client.close();
        await server.close();
        db.close();
        await fsp.rm(tmp, { recursive: true, force: true });
      }
    });

    it('F5a+b: multi-note compact does not pin active=0 notes, and unpinned compact/note traces are reclaimed by CAS GC', async () => {
      const tmp = await makeTempDir('leaf-f5ab-');
      const db = openKernelDb(path.join(tmp, 'state.db'));
      const tracesDir = path.join(tmp, 'traces');
      const sockPath = path.join(tmp, 'kernel.sock');
      const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
      const client = new KernelClient(sockPath);

      try {
        await server.start();
        await client.connect();

        await client.request({
          op: 'actor.upsert',
          actor: { id: 'a-f5', kind: 'worker', name: 'a-f5', status: 'idle' },
        });

        // 1. Create a normal note via note.create (pinned=1, finite expires_at)
        await client.request({
          op: 'note.create',
          note: { actorId: 'a-f5', id: 'note-orig', content: 'original note content' },
        });

        // 2. Also simulate a legacy pinned trace with expires_at = NULL referenced by an active view_entry
        const t0 = Date.now();
        const legacyTrace = putTrace(db, tracesDir, 'tr-legacy-null-exp', 'legacy pinned payload', {
          pinned: true,
          now: t0,
        });
        assert.equal(getTraceRow(db, 'tr-legacy-null-exp')?.expires_at, null);
        await client.request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'a-f5',
            viewEntries: [
              { entryId: 'e-legacy', entryKind: 'note', active: true, traceId: 'tr-legacy-null-exp' },
            ],
          },
        });

        // 3. Multi-note compact: deactivates note-orig & e-legacy, inserts c-inactive (active=0) & c-active (active=1)
        await client.request({
          op: 'compact.commit',
          compact: {
            actorId: 'a-f5',
            notes: [
              { id: 'c-inactive', content: 'inactive intermediate note payload' },
              { id: 'c-active', content: 'active final compact note payload' },
            ],
          },
        });

        // Verify pinning and expires_at
        const inactiveRow = getTraceRow(db, 'c-inactive');
        assert.equal(inactiveRow?.pinned, 0, 'F5a: inactive multi-note compact entry must NOT be pinned');
        assert.ok(inactiveRow?.expires_at !== null && inactiveRow!.expires_at! > 0);

        const activeRow = getTraceRow(db, 'c-active');
        assert.equal(activeRow?.pinned, 1, 'final active compact note must be pinned');
        assert.ok(activeRow?.expires_at !== null && activeRow!.expires_at! > 0);

        const origRow = getTraceRow(db, 'note-orig');
        assert.equal(origRow?.pinned, 0, 'F5b: deactivated note-orig must be unpinned');
        assert.ok(origRow?.expires_at !== null, 'F5b: unpinned note-orig must have finite expires_at');

        const legacyRow = getTraceRow(db, 'tr-legacy-null-exp');
        assert.equal(legacyRow?.pinned, 0, 'F5b: deactivated legacy trace must be unpinned');
        assert.ok(
          legacyRow?.expires_at !== null,
          'F5b: unpinned legacy trace with NULL expires_at must get a reclaimable expires_at',
        );

        // 4. Run CAS GC at +15 days:
        //    - tr-legacy-null-exp (no messages_meta body) is swept immediately.
        //    - c-inactive & note-orig stay readable while their messages_meta rows exist,
        //      and are swept once messages_meta retention prunes their historical rows.
        const gcNow = Date.now() + 15 * DAY_MS;
        const gc1 = await runCasGcAsync(db, tracesDir, { now: gcNow });
        assert.equal(gc1.sweptIndexRows, 1);
        assert.equal(getTraceRow(db, 'tr-legacy-null-exp'), undefined);
        assert.equal(fs.existsSync(legacyTrace.blobPath), false);
        assert.ok(getTraceRow(db, 'c-inactive'), 'messages_meta-backed compact note stays readable until meta retention prunes it');
        assert.ok(getTraceRow(db, 'note-orig'), 'messages_meta-backed note stays readable until meta retention prunes it');
        assert.ok(getTraceRow(db, 'c-active'), 'active compact note must survive GC while pinned');

        db.raw.prepare(`DELETE FROM messages_meta WHERE id IN ('c-inactive', 'note-orig')`).run();
        const gc1AfterMetaPrune = await runCasGcAsync(db, tracesDir, { now: gcNow });
        assert.equal(gc1AfterMetaPrune.sweptIndexRows, 2);
        assert.equal(getTraceRow(db, 'c-inactive'), undefined);
        assert.equal(getTraceRow(db, 'note-orig'), undefined);
        assert.ok(getTraceRow(db, 'c-active'), 'active compact note must survive GC while pinned');

        // 5. A second compact deactivates c-active -> once unpinned and pruned from messages_meta, it is swept by GC
        await client.request({
          op: 'compact.commit',
          compact: {
            actorId: 'a-f5',
            notes: [{ id: 'c-active-2', content: 'newer compact note' }],
          },
        });
        assert.equal(getTraceRow(db, 'c-active')?.pinned, 0);
        db.raw.prepare(`DELETE FROM messages_meta WHERE id = 'c-active'`).run();
        const gc2 = await runCasGcAsync(db, tracesDir, { now: gcNow });
        assert.equal(gc2.sweptIndexRows, 1);
        assert.equal(getTraceRow(db, 'c-active'), undefined);
      } finally {
        await client.close();
        await server.close();
        db.close();
        await fsp.rm(tmp, { recursive: true, force: true });
      }
    });

    it('F5c: terminal actor transitions (killed, exited, closed) deactivate view_entries and unpin unreferenced traces', async () => {
      const tmp = await makeTempDir('leaf-f5c-');
      const db = openKernelDb(path.join(tmp, 'state.db'));
      const tracesDir = path.join(tmp, 'traces');
      const sockPath = path.join(tmp, 'kernel.sock');
      const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
      const client = new KernelClient(sockPath);

      try {
        await server.start();
        await client.connect();

        const t0 = Date.now();
        for (const id of ['w-kill', 'w-exit', 'w-close', 'w-live']) {
          await client.request({
            op: 'actor.upsert',
            actor: { id, kind: 'worker', name: id, status: 'idle' },
          });
        }

        const trKill = putTrace(db, tracesDir, 'tr-kill', 'kill worker trace', { retentionDays: 14, now: t0 });
        const trExit = putTrace(db, tracesDir, 'tr-exit', 'exit worker trace', { retentionDays: 14, now: t0 });
        const trClose = putTrace(db, tracesDir, 'tr-close', 'close worker trace', { retentionDays: 14, now: t0 });
        const trShared = putTrace(db, tracesDir, 'tr-shared', 'shared trace payload', { retentionDays: 14, now: t0 });

        // Pin all traces via active view_entries
        await client.request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'w-kill',
            viewEntries: [
              { entryId: 'ek1', entryKind: 'tool', active: true, traceId: 'tr-kill' },
              { entryId: 'ek-shared', entryKind: 'tool', active: true, traceId: 'tr-shared' },
            ],
          },
        });
        await client.request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'w-exit',
            viewEntries: [{ entryId: 'ee1', entryKind: 'tool', active: true, traceId: 'tr-exit' }],
          },
        });
        await client.request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'w-close',
            viewEntries: [{ entryId: 'ec1', entryKind: 'tool', active: true, traceId: 'tr-close' }],
          },
        });
        await client.request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'w-live',
            viewEntries: [{ entryId: 'el-shared', entryKind: 'tool', active: true, traceId: 'tr-shared' }],
          },
        });

        assert.equal(getTraceRow(db, 'tr-kill')?.pinned, 1);
        assert.equal(getTraceRow(db, 'tr-exit')?.pinned, 1);
        assert.equal(getTraceRow(db, 'tr-close')?.pinned, 1);
        assert.equal(getTraceRow(db, 'tr-shared')?.pinned, 1);

        // Transition each worker to a terminal state via its respective path
        await client.request({ op: 'actor.kill', actorId: 'w-kill', reason: 'done' });
        await client.request({
          op: 'boundary.commit',
          boundary: { actorId: 'w-exit', actorStatus: 'exited' },
        });
        await client.request({
          op: 'actor.upsert',
          actor: { id: 'w-close', kind: 'worker', name: 'w-close', status: 'closed' },
        });

        // All 3 terminal actors must have 0 active view_entries
        for (const id of ['w-kill', 'w-exit', 'w-close']) {
          const cnt = Number(
            (
              db.raw
                .prepare('SELECT COUNT(*) AS c FROM view_entries WHERE actor_id = ? AND active = 1')
                .get(id) as { c: number }
            ).c,
          );
          assert.equal(cnt, 0, `${id} must have 0 active view_entries after terminal transition`);
        }

        // Exclusive traces must be unpinned; shared trace must remain pinned for w-live
        assert.equal(getTraceRow(db, 'tr-kill')?.pinned, 0);
        assert.equal(getTraceRow(db, 'tr-exit')?.pinned, 0);
        assert.equal(getTraceRow(db, 'tr-close')?.pinned, 0);
        assert.equal(getTraceRow(db, 'tr-shared')?.pinned, 1);

        // GC at +15 days reclaims all 3 exclusive traces and preserves tr-shared
        const gc = await runCasGcAsync(db, tracesDir, { now: t0 + 15 * DAY_MS });
        assert.equal(gc.sweptIndexRows, 3);
        assert.equal(fs.existsSync(trKill.blobPath), false);
        assert.equal(fs.existsSync(trExit.blobPath), false);
        assert.equal(fs.existsSync(trClose.blobPath), false);
        assert.equal(fs.existsSync(trShared.blobPath), true);
      } finally {
        await client.close();
        await server.close();
        db.close();
        await fsp.rm(tmp, { recursive: true, force: true });
      }
    });

    it('F7: boundary.commit registers waits atomically (same SQLite tx, idempotent on replay, rolled back on STALE)', async () => {
      const tmp = await makeTempDir('leaf-f7-');
      const db = openKernelDb(path.join(tmp, 'state.db'));
      const tracesDir = path.join(tmp, 'traces');
      const sockPath = path.join(tmp, 'kernel.sock');
      const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
      const client = new KernelClient(sockPath);

      try {
        await server.start();
        await client.connect();

        await client.request({
          op: 'actor.upsert',
          actor: { id: 'a-wait', kind: 'worker', name: 'a-wait', status: 'idle' },
        });
        await client.request({
          op: 'issue.create',
          issue: { id: 'I77', num: 77, title: 'Tracked issue for F7 wait' },
        });

        const posted = await client.request<{ inboxSeq: number }>({
          op: 'inbox.post',
          message: {
            targetActorId: 'a-wait',
            senderId: 'user',
            kind: 'message',
            payload: { text: 'wait on I77' },
          },
        });

        // 1. Failing boundary.commit (STALE) must NOT register the wait
        await assert.rejects(
          () =>
            client.request({
              op: 'boundary.commit',
              boundary: {
                actorId: 'a-wait',
                expectedSyncSeq: 0,
                drainInboxSeqs: [posted.inboxSeq],
                waits: [
                  {
                    actorId: 'a-wait',
                    waitKind: 'issue',
                    targetId: 'I77',
                    nextHint: 'should not persist',
                  },
                ],
              },
            }),
          (err: Error & { code?: string }) => err.code === 'STALE',
        );
        const waitsAfterStale = db.raw
          .prepare("SELECT * FROM actor_waits WHERE actor_id = 'a-wait'")
          .all();
        assert.equal(waitsAfterStale.length, 0);

        // 2. Successful boundary.commit atomically drains inbox AND registers wait
        const commitReq = {
          op: 'boundary.commit' as const,
          boundary: {
            actorId: 'a-wait',
            idempotencyKey: 'batch-wait-1',
            actorStatus: 'idle',
            drainInboxSeqs: [posted.inboxSeq],
            waits: [
              {
                actorId: 'a-wait',
                waitKind: 'issue' as const,
                targetId: 'I77',
                nextHint: 'resume after I77',
              },
            ],
          },
        };
        const first = await client.request<{ drained: number; idempotent?: boolean }>(commitReq);
        assert.equal(first.drained, 1);

        const waitsAfterCommit = db.raw
          .prepare("SELECT wait_kind, target_id, next_hint, status FROM actor_waits WHERE actor_id = 'a-wait'")
          .all() as Array<{ wait_kind: string; target_id: string; next_hint: string; status: string }>;
        assert.equal(waitsAfterCommit.length, 1);
        assert.deepEqual(
          { ...waitsAfterCommit[0] },
          {
            wait_kind: 'issue',
            target_id: 'I77',
            next_hint: 'resume after I77',
            status: 'waiting',
          },
        );

        // 3. Replaying with same idempotencyKey must NOT duplicate the wait row
        const replay = await client.request<{ idempotent?: boolean }>(commitReq);
        assert.equal(replay.idempotent, true);
        const waitsAfterReplay = db.raw
          .prepare("SELECT id FROM actor_waits WHERE actor_id = 'a-wait'")
          .all();
        assert.equal(waitsAfterReplay.length, 1);
      } finally {
        await client.close();
        await server.close();
        db.close();
        await fsp.rm(tmp, { recursive: true, force: true });
      }
    });
  });
}
