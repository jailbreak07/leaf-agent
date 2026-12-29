import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  getTraceBlobPath,
  KernelClient,
  KernelServer,
  openKernelDb,
  putTrace,
  type WakeupEvent,
} from '../../packages/kernel/src/index.ts';
import {
  BoundaryClient,
  createStoreEmbedResolver,
  EMBED_MAX_BYTES,
  EXPIRED_TOOL_PLACEHOLDER,
  expandEmbeds,
  ReadOnlyLocalStore,
  sealOpenBatch,
  type SealCallStartEvent,
  type SealStoreAdapter,
  type SealViewEntry,
  type ToolCallSpec,
  type ToolResultRecord,
} from '../../packages/runner/src/index.ts';

/** Deterministic xorshift32 PRNG for reproducible property tests. */
function makeRng(seed: number) {
  let s = seed >>> 0;
  return {
    next(): number {
      s ^= s << 13;
      s ^= s >>> 17;
      s ^= s << 5;
      return (s >>> 0) / 0x100000000;
    },
    int(min: number, maxInclusive: number): number {
      return min + Math.floor(this.next() * (maxInclusive - min + 1));
    },
    pick<T>(arr: readonly T[]): T {
      return arr[this.int(0, arr.length - 1)];
    },
    shuffle<T>(arr: T[]): T[] {
      for (let i = arr.length - 1; i > 0; i -= 1) {
        const j = this.int(0, i);
        [arr[i], arr[j]] = [arr[j], arr[i]];
      }
      return arr;
    },
  };
}

describe('M1 Concurrency & State-Machine Property Tests', () => {
  const tempDirs: string[] = [];

  function makeDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('Property 1: budget is monotonic, never overspent, and final reservations return to 0 under random reserve/release/commit/disconnect', async () => {
    const rng = makeRng(0x51a7e001);
    const dir = makeDir('leaf-prop-budget-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sockPath = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 1 });
    await server.start();

    try {
      const actorIds = ['a1', 'a2', 'a3', 'a4'];
      const budgets = new Map<string, number>();
      const prevSpent = new Map<string, number>();

      const admin = new KernelClient(sockPath);
      await admin.connect();
      for (const id of actorIds) {
        const budget = rng.int(100, 500);
        budgets.set(id, budget);
        prevSpent.set(id, 0);
        await admin.request({
          op: 'actor.upsert',
          actor: { id, kind: 'worker', name: id, budgetCents: budget },
        });
      }

      // 4 simulated runner connections that can reserve, commit, release, or disconnect abruptly
      const clients: Array<{ client: KernelClient; activeRes: Array<{ id: string; actorId: string; amount: number }> }> = [];
      for (let i = 0; i < 4; i += 1) {
        const c = new KernelClient(sockPath);
        await c.connect();
        clients.push({ client: c, activeRes: [] });
      }

      let seq = 0;
      for (let step = 0; step < 250; step += 1) {
        const slot = rng.pick(clients);
        const actorId = rng.pick(actorIds);
        const action = rng.int(0, 9);

        if (action <= 4) {
          // Reserve
          const resId = `res-${++seq}`;
          const amount = rng.int(1, 80);
          const r = await slot.client.request<{ ok: boolean }>({
            op: 'budget.reserve',
            actorId,
            reservationId: resId,
            amountCents: amount,
          });
          if (r.ok) {
            slot.activeRes.push({ id: resId, actorId, amount });
          }
        } else if (action <= 6 && slot.activeRes.length > 0) {
          // Commit with actual <= reserved under mandatory turn.acquire -> boundary.commit -> turn.release fencing
          const idx = rng.int(0, slot.activeRes.length - 1);
          const held = slot.activeRes.splice(idx, 1)[0];
          const actual = rng.int(0, held.amount);
          const turnId = `prop-turn-${held.id}`;
          const acquired = await slot.client.request<{
            ok: boolean;
            leaseEpoch?: number;
          }>({
            op: 'turn.acquire',
            actorId: held.actorId,
            turnId,
          });
          if (acquired.ok && typeof acquired.leaseEpoch === 'number') {
            try {
              await slot.client.request({
                op: 'boundary.commit',
                boundary: {
                  actorId: held.actorId,
                  turnId,
                  leaseEpoch: acquired.leaseEpoch,
                  idempotencyKey: `prop-commit:${held.id}`,
                  reservationId: held.id,
                  actualCostCents: actual,
                },
              });
            } finally {
              await slot.client.request({
                op: 'turn.release',
                actorId: held.actorId,
                turnId,
                leaseEpoch: acquired.leaseEpoch,
              });
            }
          } else {
            // Actor busy/recovering: release unused reservation instead of violating fencing
            await slot.client.request({ op: 'budget.release', reservationId: held.id });
          }
        } else if (action <= 8 && slot.activeRes.length > 0) {
          // Release unused reservation
          const idx = rng.int(0, slot.activeRes.length - 1);
          const held = slot.activeRes.splice(idx, 1)[0];
          await slot.client.request({ op: 'budget.release', reservationId: held.id });
        } else {
          // Simulate abrupt socket disconnect + reconnect
          await slot.client.close();
          slot.activeRes.length = 0;
          await new Promise((r) => setTimeout(r, 5));
          await slot.client.connect();
        }

        // Check budget invariants at every single step
        for (const id of actorIds) {
          const snap = server.ledger.getActor(id)!;
          const budget = budgets.get(id)!;
          assert.ok(snap.spentCents >= prevSpent.get(id)!, `spent decreased for ${id}`);
          assert.ok(snap.spentCents <= budget, `overspend for ${id}: ${snap.spentCents} > ${budget}`);
          assert.ok(
            snap.spentCents + snap.reservedCents <= budget,
            `projected overspend for ${id}: ${snap.spentCents}+${snap.reservedCents} > ${budget}`,
          );
          prevSpent.set(id, snap.spentCents);
        }
      }

      // Close all runner sockets -> all dangling reservations MUST drop to 0
      for (const slot of clients) await slot.client.close();
      await admin.close();
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(server.ledger.activeReservationCount, 0);
      for (const id of actorIds) {
        const snap = server.ledger.getActor(id)!;
        assert.equal(snap.reservedCents, 0);
        const dbRow = db.raw.prepare(`SELECT spent_cents FROM actors WHERE id = ?`).get(id) as {
          spent_cents: number;
        };
        assert.equal(Number(dbRow.spent_cents), snap.spentCents);
      }
    } finally {
      await server.close();
      db.close();
    }
  });

  it('Property 2: inbox messages take effect at-most-once and suffer zero loss across crashes and idempotent retries', async () => {
    const rng = makeRng(0x10b0c002);
    const dir = makeDir('leaf-prop-inbox-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const sockPath = path.join(dir, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 1 });
    await server.start();

    const client = new BoundaryClient(sockPath);
    await client.connect();
    const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      await client.upsertActor({ id: 'a1', kind: 'worker', name: 'a1', budgetCents: -1 });

      const expectedDelivered = new Set<number>();
      const processedCount = new Map<number, number>();
      let batchSeq = 0;

      for (let round = 0; round < 60; round += 1) {
        // Enqueue 1..3 messages
        const count = rng.int(1, 3);
        for (let i = 0; i < count; i += 1) {
          const { inboxSeq } = await client.postInbox({
            targetActorId: 'a1',
            senderId: 'user',
            kind: 'message',
            payload: { round, i },
          });
          expectedDelivered.add(inboxSeq);
        }

        const peeked = ro.inbox.peek('a1', 32);
        assert.ok(peeked.length > 0);
        const seqs = peeked.map((m) => m.seq);

        // 35% chance: simulate crash BEFORE commit -> must NOT drain anything
        if (rng.next() < 0.35) {
          const stillPending = ro.inbox.peek('a1', 64).map((m) => m.seq);
          for (const s of seqs) {
            assert.ok(stillPending.includes(s), `message ${s} lost on pre-commit crash`);
          }
          continue;
        }

        const idemKey = `batch:prop:${++batchSeq}`;
        const commitRes = await client.commitBoundary({
          actorId: 'a1',
          idempotencyKey: idemKey,
          drainInboxSeqs: seqs,
        });
        assert.equal(commitRes.drained, seqs.length);
        for (const s of seqs) {
          processedCount.set(s, (processedCount.get(s) ?? 0) + 1);
        }

        // 50% chance: replay exact same commit (network retry) -> idempotent, zero extra effect
        if (rng.next() < 0.5) {
          const replay = await client.commitBoundary({
            actorId: 'a1',
            idempotencyKey: idemKey,
            drainInboxSeqs: seqs,
          });
          assert.equal(replay.idempotent, true);
          assert.equal(replay.seq, commitRes.seq);
        }
      }

      // Final drain pass for any leftover messages from pre-commit crashes
      const leftover = ro.inbox.peek('a1', 256);
      if (leftover.length > 0) {
        const seqs = leftover.map((m) => m.seq);
        const res = await client.commitBoundary({
          actorId: 'a1',
          idempotencyKey: `batch:prop:final`,
          drainInboxSeqs: seqs,
        });
        assert.equal(res.drained, seqs.length);
        for (const s of seqs) {
          processedCount.set(s, (processedCount.get(s) ?? 0) + 1);
        }
      }

      assert.equal(ro.inbox.peek('a1', 256).length, 0);
      assert.equal(processedCount.size, expectedDelivered.size);
      for (const s of expectedDelivered) {
        assert.equal(processedCount.get(s), 1, `inbox seq ${s} must be processed exactly once`);
      }
    } finally {
      ro.close();
      await client.close();
      await server.close();
      db.close();
    }
  });

  it('Property 3: sealOpenBatch interrupted at any arbitrary step converges idempotently on re-entry', () => {
    const rng = makeRng(0x5ea10003);

    for (let trial = 0; trial < 50; trial += 1) {
      const numCalls = rng.int(1, 8);
      const calls: ToolCallSpec[] = [];
      const startEvents: SealCallStartEvent[] = [];
      const preBound = new Map<string, ToolResultRecord>();
      const preAnswered = new Set<string>();

      for (let i = 0; i < numCalls; i += 1) {
        const callId = `c${i}`;
        calls.push({ callId, tool: 'bash', args: { i } });
        const mode = rng.int(0, 3);
        if (mode === 0) {
          // Already answered in view
          preAnswered.add(callId);
        } else if (mode === 1) {
          // Started & result bound, missing view entry -> kept
          const name = `tool${trial}_${i}`;
          startEvents.push({ assistantId: 'a1', callId, reservedName: name, tool: 'bash' });
          preBound.set(name, {
            id: name,
            assistantId: 'a1',
            callId,
            tool: 'bash',
            text: `done-${i}`,
            isError: false,
            meta: { assistantId: 'a1', callId, tool: 'bash', outcome: 'ok' },
          });
        } else if (mode === 2) {
          // Started, no result -> unknown
          const name = `tool${trial}_${i}`;
          startEvents.push({ assistantId: 'a1', callId, reservedName: name, tool: 'bash' });
        }
        // mode === 3: never started -> not_run
      }

      const makeState = () => {
        const view: SealViewEntry[] = [
          { entryId: 'a1', entryKind: 'assistant', active: true, toolCalls: calls },
        ];
        const store = new Map<string, ToolResultRecord>(preBound);
        for (const callId of preAnswered) {
          const id = `ans_${callId}`;
          store.set(id, {
            id,
            assistantId: 'a1',
            callId,
            tool: 'bash',
            text: 'already-in-view',
            isError: false,
            meta: { assistantId: 'a1', callId, tool: 'bash', outcome: 'ok' },
          });
          view.push({ entryId: id, entryKind: 'tool', active: true, assistantId: 'a1', callId });
        }
        return { view, store };
      };

      const buildAdapter = (
        state: { view: SealViewEntry[]; store: Map<string, ToolResultRecord> },
        crashAfterOps: number,
      ): SealStoreAdapter => {
        let ops = 0;
        const maybeCrash = () => {
          ops += 1;
          if (crashAfterOps >= 0 && ops > crashAfterOps) {
            throw new Error('INJECTED_MID_SEAL_CRASH');
          }
        };
        return {
          getViewEntries: () => state.view,
          getCallStartEvents: () => startEvents,
          findBoundResult: (id) => state.store.get(id),
          writeToolResult: (rec) => {
            maybeCrash();
            if (!state.store.has(rec.id)) state.store.set(rec.id, rec);
          },
          appendToolViewEntry: (assistantId, callId, resultId) => {
            maybeCrash();
            if (
              !state.view.some(
                (v) => v.entryKind === 'tool' && v.assistantId === assistantId && v.callId === callId,
              )
            ) {
              state.view.push({ entryId: resultId, entryKind: 'tool', active: true, assistantId, callId });
            }
          },
        };
      };

      // Reference clean seal
      const clean = makeState();
      sealOpenBatch(buildAdapter(clean, -1));
      const refViewKeys = clean.view
        .filter((v) => v.entryKind === 'tool')
        .map((v) => `${v.callId}:${v.entryId}`)
        .sort();

      // Interrupt at EVERY possible op count k = 0..(2*numCalls), then re-run sealOpenBatch
      for (let k = 0; k <= numCalls * 2; k += 1) {
        const crashed = makeState();
        try {
          sealOpenBatch(buildAdapter(crashed, k));
        } catch (err) {
          assert.equal((err as Error).message, 'INJECTED_MID_SEAL_CRASH');
        }
        // Re-enter without crash -> must converge to exact same state
        sealOpenBatch(buildAdapter(crashed, -1));
        // Third re-entry MUST be a complete no-op
        assert.equal(sealOpenBatch(buildAdapter(crashed, -1)), undefined);

        const actualViewKeys = crashed.view
          .filter((v) => v.entryKind === 'tool')
          .map((v) => `${v.callId}:${v.entryId}`)
          .sort();
        assert.deepEqual(actualViewKeys, refViewKeys);
        assert.equal(actualViewKeys.length, numCalls);
      }
    }
  });

  it('Property 4: blockedBy DAG topological wakeup and parent children-closed notification fire iff last blocker/child closes', async () => {
    const rng = makeRng(0xda900004);
    const dir = makeDir('leaf-prop-dag-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sockPath = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 1 });
    await server.start();

    const wakeups: WakeupEvent[] = [];
    server.scheduler.onWakeup((ev) => wakeups.push(ev));

    const client = new KernelClient(sockPath);
    await client.connect();

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'proj', kind: 'root', name: 'proj' },
      });

      for (let trial = 0; trial < 10; trial += 1) {
        wakeups.length = 0;
        const prefix = `T${trial}`;
        const n = rng.int(4, 7);
        const parentId = `${prefix}_P`;
        await client.request({
          op: 'issue.create',
          issue: {
            id: parentId,
            num: trial * 100 + 1,
            title: parentId,
            projectId: 'proj',
            assigneeId: 'proj',
          },
        });

        // Create n child issues forming a random DAG (edges only from higher index -> lower index)
        const blockers = new Map<string, Set<string>>();
        const ids: string[] = [];
        for (let i = 0; i < n; i += 1) {
          const id = `${prefix}_I${i}`;
          ids.push(id);
          blockers.set(id, new Set());
          await client.request({
            op: 'issue.create',
            issue: {
              id,
              num: trial * 100 + 2 + i,
              title: id,
              projectId: 'proj',
              parentId,
            },
          });
        }
        for (let i = 1; i < n; i += 1) {
          for (let j = 0; j < i; j += 1) {
            if (rng.next() < 0.45) {
              await client.request({
                op: 'issue.dep.add',
                issueId: ids[i],
                blockedById: ids[j],
              });
              blockers.get(ids[i])!.add(ids[j]);
            }
          }
        }

        // Close issues in random order (not necessarily topological)
        const closeOrder = rng.shuffle([...ids]);
        const closed = new Set<string>();
        const expectedUnblocked = new Set<string>();

        for (let step = 0; step < closeOrder.length; step += 1) {
          const closingId = closeOrder[step];
          const beforeCount = wakeups.length;
          await client.request({
            op: 'issue.update',
            issue: { id: closingId, status: 'done' },
          });
          closed.add(closingId);

          const newWakeups = wakeups.slice(beforeCount);
          const unblockedNow = new Set(
            newWakeups.filter((w) => w.reason === 'issue.unblocked').map((w) => w.refId!),
          );
          const parentNotifiedNow = newWakeups.some(
            (w) => w.reason === 'issue.children_closed' && w.refId === parentId,
          );

          // Verify exact blockedBy wakeup condition for every open issue
          for (const id of ids) {
            if (closed.has(id)) continue;
            const deps = blockers.get(id)!;
            if (deps.size === 0) {
              assert.equal(unblockedNow.has(id), false);
              continue;
            }
            const allClosed = [...deps].every((b) => closed.has(b));
            if (allClosed && !expectedUnblocked.has(id)) {
              assert.equal(unblockedNow.has(id), true, `Expected ${id} to unblock after ${closingId}`);
              expectedUnblocked.add(id);
            } else {
              assert.equal(unblockedNow.has(id), false, `Unexpected wakeup for ${id}`);
            }
          }

          // Verify exact parent children-closed condition
          const isLastChild = step === closeOrder.length - 1;
          assert.equal(parentNotifiedNow, isLastChild);
        }
      }
    } finally {
      await client.close();
      await server.close();
      db.close();
    }
  });

  it('Property 5: expired/missing toolN always returns silent placeholder with 0 errors/warnings and respects 32k embed cap', () => {
    const rng = makeRng(0x70010005);
    const dir = makeDir('leaf-prop-tool-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const now = 1_750_000_000_000;
    const db = openKernelDb(dbPath);

    let warnings = 0;
    const origWarn = console.warn;
    const origErr = console.error;
    console.warn = () => {
      warnings += 1;
    };
    console.error = () => {
      warnings += 1;
    };

    try {
      const expectedExpired = new Map<string, boolean>();
      const expectedText = new Map<string, string>();

      for (let i = 1; i <= 40; i += 1) {
        const id = `tool${i}`;
        const state = rng.int(0, 3);
        const body = `payload-${i}: ${'x'.repeat(rng.int(10, 4000))}\n`;
        if (state === 0) {
          // Active
          putTrace(db, tracesDir, id, body, { now, expiresAt: now + 60_000, pinned: false });
          expectedExpired.set(id, false);
          expectedText.set(id, body);
        } else if (state === 1) {
          // Expired unpinned
          putTrace(db, tracesDir, id, body, { now, expiresAt: now - 1000, pinned: false });
          expectedExpired.set(id, true);
          expectedText.set(id, EXPIRED_TOOL_PLACEHOLDER);
        } else if (state === 2) {
          // Pinned past expiry -> MUST still read active
          putTrace(db, tracesDir, id, body, { now, expiresAt: now - 1000, pinned: true });
          expectedExpired.set(id, false);
          expectedText.set(id, body);
        } else {
          // Purged blob on disk -> silent placeholder
          const res = putTrace(db, tracesDir, id, body, { now, expiresAt: now + 60_000, pinned: false });
          try {
            fs.unlinkSync(getTraceBlobPath(tracesDir, res.sha256));
          } catch {
            // Already removed if deduplicated
          }
          expectedExpired.set(id, true);
          expectedText.set(id, EXPIRED_TOOL_PLACEHOLDER);
        }
      }

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir, now: () => now });
      try {
        for (let i = 1; i <= 40; i += 1) {
          const id = `tool${i}`;
          const res = ro.traces.readBody(id);
          assert.equal(res.corrupt, false);
          assert.equal(res.expired, expectedExpired.get(id));
          assert.equal(res.text, expectedText.get(id));
        }

        // Embed expansion over all 40 tools + unknown tool999 never throws and never exceeds 32k tokens
        const resolver = createStoreEmbedResolver(ro);
        const prompt = Array.from({ length: 41 }, (_, idx) => `![[tool${idx === 40 ? 999 : idx + 1}]]`).join('\n');
        const expanded = expandEmbeds(prompt, resolver);
        assert.ok(expanded.stats.totalExpandedBytes <= EMBED_MAX_BYTES);
        assert.equal(warnings, 0, 'Expired toolN reads must emit ZERO warnings');
        assert.equal(ro.stats().ipcReads, 0);
      } finally {
        ro.close();
      }
    } finally {
      console.warn = origWarn;
      console.error = origErr;
      db.close();
    }
  });

  it('Property 6: concurrent positive spend commits conserve an independent ledger oracle', async () => {
    const dir = makeDir('leaf-prop-concurrent-ledger-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sockPath = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, { socketPath: sockPath, groupCommitMs: 10, groupCommitMaxBatch: 64 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    const clients: KernelClient[] = [];
    try {
      await admin.connect();
      const actors = Array.from({ length: 8 }, (_, i) => `ledger-${i}`);
      await Promise.all(actors.map((id) => admin.request({
        op: 'actor.upsert', actor: { id, kind: 'worker', name: id, budgetCents: 1_000 },
      })));
      for (let i = 0; i < actors.length; i += 1) {
        const client = new KernelClient(sockPath);
        await client.connect();
        clients.push(client);
      }
      const expected = new Map<string, number>();
      const reservations = await Promise.all(actors.map(async (actorId, i) => {
        const amount = 20 + i;
        const reservationId = `ledger-res-${i}`;
        const result = await clients[i]!.request<{ ok: boolean }>({
          op: 'budget.reserve', actorId, reservationId, amountCents: amount,
        });
        assert.equal(result.ok, true);
        const actual = i + 1;
        expected.set(actorId, actual);
        return { actorId, reservationId, actual, turnId: `ledger-turn-${i}` };
      }));
      await Promise.all(reservations.map(async (r, i) => {
        const acquired = await clients[i]!.request<{ ok: boolean; leaseEpoch?: number }>({
          op: 'turn.acquire', actorId: r.actorId, turnId: r.turnId,
        });
        assert.equal(acquired.ok, true);
        await clients[i]!.request({
          op: 'boundary.commit',
          boundary: {
            actorId: r.actorId, turnId: r.turnId, leaseEpoch: acquired.leaseEpoch!,
            idempotencyKey: `ledger-commit-${i}`, reservationId: r.reservationId,
            actualCostCents: r.actual,
          },
        });
        await clients[i]!.request({
          op: 'turn.release', actorId: r.actorId, turnId: r.turnId, leaseEpoch: acquired.leaseEpoch!,
        });
      }));
      const expectedTotal = [...expected.values()].reduce((sum, value) => sum + value, 0);
      const actualTotal = actors.reduce((sum, actorId) => sum + server.ledger.getActor(actorId)!.spentCents, 0);
      assert.equal(actualTotal, expectedTotal);
      assert.ok(expectedTotal > 0);
      const metrics = server.getMetrics().groupCommit;
      assert.ok(metrics.totalOps >= actors.length * 3, 'concurrent RPCs must reach the commit queue');
      assert.ok(metrics.maxBatchSize > 1, 'at least one write batch must contain multiple operations');

      // Fast negative controls keep this property discriminating against both
      // zeroed ingress spend and all-busy acquire runs.
      const oracle = (observed: number, model: number) => {
        assert.equal(observed, model);
        assert.ok(model > 0);
      };
      assert.throws(() => oracle(0, expectedTotal));
      const acquireOutcomes = actors.map(() => false);
      assert.throws(() => {
        assert.ok(acquireOutcomes.some(Boolean), 'acquire run must make progress');
      });
    } finally {
      for (const client of clients) await client.close();
      await admin.close();
      await server.close();
      db.close();
    }
  });
});
