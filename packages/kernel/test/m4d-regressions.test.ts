import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  type KernelNotify,
} from '../src/index.ts';
import { makeTmpDir, waitFor } from './helpers.ts';

describe('M4-D Kernel Regressions (B-F6, B-F8, B-F9, B-F10, B-F11, C-F10)', () => {
  it('B-F8a: prevents 200% double-spend when a runner disconnects during GroupCommit window', async () => {
    const dir = makeTmpDir('leaf-bf8-race-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 250,
      idleSweepIntervalMs: 0,
    });
    await server.start();

    const admin = new KernelClient(sock);
    const c1 = new KernelClient(sock);
    const c2 = new KernelClient(sock);
    await admin.connect();
    await c1.connect();
    await c2.connect();

    try {
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'race', kind: 'worker', name: 'race', budgetCents: 100 },
      });
      const postRes = await admin.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'race',
          senderId: 'user',
          kind: 'user_message',
          payload: { text: 'go' },
        },
      });

      const acq1 = await c1.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'race',
        turnId: 't1',
      });
      assert.equal(acq1.ok, true);

      const res1 = await c1.request<{ ok: boolean }>({
        op: 'budget.reserve',
        actorId: 'race',
        reservationId: 'res1',
        amountCents: 100,
      });
      assert.equal(res1.ok, true);

      // Enqueue boundary.commit inside the 30ms GroupCommit window, then abruptly close c1 before flush
      c1
        .request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'race',
            turnId: 't1',
            leaseEpoch: acq1.leaseEpoch,
            reservationId: 'res1',
            actualCostCents: 100,
            drainInboxSeqs: [postRes.inboxSeq],
          },
        })
        .catch(() => {});

      await new Promise((r) => setTimeout(r, 3));
      await c1.close();

      // Immediately after c1 disconnects (while c1's commit is still queued):
      // c2 must NOT be able to acquire the turn lock OR double-reserve the budget
      const acq2Early = await c2.request<{ ok: boolean; reason?: string }>({
        op: 'turn.acquire',
        actorId: 'race',
        turnId: 't2',
      });
      assert.equal(acq2Early.ok, false);
      assert.equal(acq2Early.reason, 'actor_busy');

      const res2Early = await c2.request<{ ok: boolean; reason?: string }>({
        op: 'budget.reserve',
        actorId: 'race',
        reservationId: 'res2',
        amountCents: 100,
      });
      assert.equal(res2Early.ok, false);
      assert.equal(res2Early.reason, 'budget_exceeded');

      // Wait for GroupCommit to flush c1's pending commit and settle deferred disconnect cleanup
      await waitFor(() => {
        const row = db.raw
          .prepare(`SELECT spent_cents FROM actors WHERE id = 'race'`)
          .get() as { spent_cents: number } | undefined;
        return Number(row?.spent_cents ?? 0) === 100 && !server.scheduler.getActiveTurn('race');
      }, 2000);

      // After flush, turn lock is released, reservation count is 0, and budget is still exhausted
      assert.equal(server.ledger.activeReservationCount, 0);
      const res2After = await c2.request<{ ok: boolean; reason?: string }>({
        op: 'budget.reserve',
        actorId: 'race',
        reservationId: 'res2-after',
        amountCents: 1,
      });
      assert.equal(res2After.ok, false);
      assert.equal(res2After.reason, 'budget_exceeded');

      const finalRow = db.raw
        .prepare(`SELECT budget_cents, spent_cents FROM actors WHERE id = 'race'`)
        .get() as { budget_cents: number; spent_cents: number };
      assert.equal(finalRow.budget_cents, 100);
      assert.equal(finalRow.spent_cents, 100);
    } finally {
      await c2.close();
      await c1.close();
      await admin.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('B-F8a-rollback: releases deferred reservation and turn lock when queued commit fails after disconnect', async () => {
    const dir = makeTmpDir('leaf-bf8-fail-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 25,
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
        actor: { id: 'fail-race', kind: 'worker', name: 'fail-race', budgetCents: 100 },
      });
      await c1.request({ op: 'turn.acquire', actorId: 'fail-race', turnId: 't1' });
      const r1 = await c1.request<{ ok: boolean }>({
        op: 'budget.reserve',
        actorId: 'fail-race',
        reservationId: 'res-fail',
        amountCents: 80,
      });
      assert.equal(r1.ok, true);

      // Enqueue a boundary.commit that WILL fail with STALE (expectedSyncSeq: 0 < actor upsert seq)
      c1
        .request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'fail-race',
            turnId: 't1',
            expectedSyncSeq: 0,
            reservationId: 'res-fail',
            actualCostCents: 80,
          },
        })
        .catch(() => {});

      await new Promise((r) => setTimeout(r, 3));
      await c1.close();

      // Wait for failed commit to settle and deferred cleanup to release both lock and reservation
      await waitFor(
        () =>
          server.ledger.activeReservationCount === 0 &&
          !server.scheduler.getActiveTurn('fail-race'),
        2000,
      );

      // c2 can now cleanly acquire turn and reserve full 100 cents
      const acq2 = await c2.request<{ ok: boolean }>({
        op: 'turn.acquire',
        actorId: 'fail-race',
        turnId: 't2',
      });
      assert.equal(acq2.ok, true);
      const r2 = await c2.request<{ ok: boolean }>({
        op: 'budget.reserve',
        actorId: 'fail-race',
        reservationId: 'res-ok',
        amountCents: 100,
      });
      assert.equal(r2.ok, true);
    } finally {
      await c2.close();
      await c1.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('B-F8b: actor.upsert preserves existing budget_cents when budgetCents is omitted', async () => {
    const dir = makeTmpDir('leaf-bf8-budget-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    await server.start();
    const client = new KernelClient(sock);
    await client.connect();

    try {
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'w-budget', kind: 'worker', name: 'w-budget', budgetCents: 250 },
      });

      // Upsert again without budgetCents -> must preserve 250 in both SQLite and SpendLedgerMap
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'w-budget', kind: 'worker', name: 'w-budget-renamed', status: 'running' },
      });

      const dbRow = db.raw
        .prepare(`SELECT budget_cents, name, status FROM actors WHERE id = 'w-budget'`)
        .get() as { budget_cents: number; name: string; status: string };
      assert.equal(dbRow.budget_cents, 250);
      assert.equal(dbRow.name, 'w-budget-renamed');
      assert.equal(dbRow.status, 'running');
      assert.equal(server.ledger.getActor('w-budget')?.budgetCents, 250);

      // Trying to reserve 251 must fail with budget_exceeded (proving in-memory ledger kept 250)
      const over = await client.request<{ ok: boolean; reason?: string }>({
        op: 'budget.reserve',
        actorId: 'w-budget',
        reservationId: 'over-1',
        amountCents: 251,
      });
      assert.equal(over.ok, false);
      assert.equal(over.reason, 'budget_exceeded');

      // Explicit budgetCents update still works
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'w-budget', kind: 'worker', name: 'w-budget-renamed', budgetCents: 500 },
      });
      assert.equal(server.ledger.getActor('w-budget')?.budgetCents, 500);
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('B-F11: inbox.post with readUrgency="interrupt" immediately pushes interrupt notify to active turn socket', async () => {
    const dir = makeTmpDir('leaf-bf11-int-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    await server.start();

    const rConn = new KernelClient(sock);
    const sConn = new KernelClient(sock);
    await rConn.connect();
    await sConn.connect();

    const notifies: KernelNotify[] = [];
    rConn.onNotify((n) => notifies.push(n));

    try {
      await sConn.request({
        op: 'actor.upsert',
        actor: { id: 'busy-agent', kind: 'worker', name: 'busy-agent', status: 'idle' },
      });

      await rConn.request({
        op: 'turn.acquire',
        actorId: 'busy-agent',
        turnId: 't1',
      });

      const posted = await sConn.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'busy-agent',
          senderId: 'user',
          kind: 'user_message',
          readUrgency: 'interrupt',
          payload: { text: 'STOP!', reason: 'user_stop' },
        },
      });

      await waitFor(() => notifies.some((n) => n.event === 'interrupt'), 2000);

      const n = notifies.find((x) => x.event === 'interrupt')!;
      assert.equal(n.type, 'notify');
      assert.equal(n.event, 'interrupt');
      assert.equal(n.actorId, 'busy-agent');
      assert.equal(n.reason, 'user_stop');
      assert.equal(n.inboxSeq, posted.inboxSeq);
    } finally {
      await rConn.close();
      await sConn.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('B-F9 & B-F10: boundary.commit refuses resurrecting killed/closed actor and blocks cross-actor message/trace ID clobbering', async () => {
    const dir = makeTmpDir('leaf-bf9-10-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    await server.start();
    const client = new KernelClient(sock);
    await client.connect();

    try {
      // B-F9: Killed actor cannot be resurrected back to idle/running by boundary.commit
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'victim', kind: 'worker', name: 'victim', status: 'running' },
      });
      await client.request({
        op: 'actor.kill',
        actorId: 'victim',
        reason: 'stop_now',
      });

      await assert.rejects(
        () =>
          client.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'victim',
              turnId: 't-stale',
              actorStatus: 'idle',
            },
          }),
        (err: Error & { code?: string }) => {
          assert.equal(err.code, 'ACTOR_TERMINATED');
          return true;
        },
      );

      const victimRow = db.raw
        .prepare(`SELECT status FROM actors WHERE id = 'victim'`)
        .get() as { status: string };
      assert.equal(victimRow.status, 'killed');

      // Closed actor also cannot be resurrected to running
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'closed-actor', kind: 'worker', name: 'closed-actor', status: 'closed' },
      });
      await assert.rejects(
        () =>
          client.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'closed-actor',
              actorStatus: 'running',
            },
          }),
        (err: Error & { code?: string }) => {
          assert.equal(err.code, 'ACTOR_TERMINATED');
          return true;
        },
      );

      // B-F10: Cross-actor toolN overwrite on messages_meta and trace_index must be rejected
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent-a', kind: 'worker', name: 'A' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'agent-b', kind: 'worker', name: 'B' },
      });

      const acqA = await client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'agent-a', turnId: 'ta' });
      const acqB = await client.request<{ ok: boolean; leaseEpoch?: number }>({ op: 'turn.acquire', actorId: 'agent-b', turnId: 'tb' });

      await client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'agent-a',
          turnId: 'ta',
          leaseEpoch: acqA.leaseEpoch,
          traces: [{ id: 'tool1', sha256: 'a'.repeat(64), bytes: 20 }],
          messages: [
            {
              id: 'tool1',
              role: 'tool',
              kind: 'tool',
              summary: 'AGENT_A_SECRET_OUTPUT',
              traceId: 'tool1',
            },
          ],
          viewEntries: [
            { entryId: 'tool1', entryKind: 'tool', position: 1, traceId: 'tool1' },
          ],
        },
      });

      // agent-b attempts to overwrite tool1 in messages_meta + trace_index
      await assert.rejects(
        () =>
          client.request({
            op: 'boundary.commit',
            boundary: {
              actorId: 'agent-b',
              turnId: 'tb',
              leaseEpoch: acqB.leaseEpoch,
              traces: [{ id: 'tool1', sha256: 'b'.repeat(64), bytes: 24 }],
              messages: [
                {
                  id: 'tool1',
                  role: 'tool',
                  kind: 'tool',
                  summary: 'AGENT_B_CLOBBERED_OUTPUT',
                  traceId: 'tool1',
                },
              ],
            },
          }),
        (err: Error & { code?: string }) => {
          assert.equal(err.code, 'ID_CONFLICT');
          return true;
        },
      );

      // Verify agent-a's message and trace are completely untouched
      const msgRow = db.raw
        .prepare(`SELECT actor_id, summary FROM messages_meta WHERE id = 'tool1'`)
        .get() as { actor_id: string; summary: string };
      assert.equal(msgRow.actor_id, 'agent-a');
      assert.equal(msgRow.summary, 'AGENT_A_SECRET_OUTPUT');

      const traceRow = db.raw
        .prepare(`SELECT sha256 FROM trace_index WHERE id = 'tool1'`)
        .get() as { sha256: string };
      assert.equal(traceRow.sha256, 'a'.repeat(64));
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('C-F10: kernel entry point starts normally when invoked through a symlinked directory or file', async () => {
    const dir = makeTmpDir('leaf-cf10-sym-');
    const kernelRoot = path.resolve(import.meta.dirname, '..');
    const symlinkDir = path.join(dir, 'current-kernel');
    const symlinkEntry = path.join(dir, 'kernel-bin.ts');
    const dataDir = path.join(dir, 'data');

    fs.symlinkSync(kernelRoot, symlinkDir);
    fs.symlinkSync(path.join(kernelRoot, 'src', 'index.ts'), symlinkEntry);

    const runEntry = (entryPath: string, dataSubdir: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [entryPath], {
          env: {
            // Inherited state and trace overrides take precedence over LEAF_DATA_DIR.
            ...process.env,
            LEAF_STATE_DB: path.join(dataSubdir, 'state.db'),
            LEAF_TRACES_DIR: path.join(dataSubdir, 'traces'),
            LEAF_KERNEL_SOCK: path.join(dataSubdir, 'kernel.sock'),
            LEAF_DATA_DIR: dataSubdir,
            LEAF_IDLE_SWEEP_INTERVAL_MS: '0',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        let done = false;

        const timer = setTimeout(() => {
          if (!done) {
            done = true;
            child.kill('SIGKILL');
            reject(new Error(`Timed out waiting for kernel.started (stdout=${stdout}, stderr=${stderr})`));
          }
        }, 5000);

        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          if (!done && stdout.includes('"event":"kernel.started"')) {
            done = true;
            clearTimeout(timer);
            child.kill('SIGTERM');
            child.once('close', () => resolve(stdout));
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        child.on('close', (code) => {
          if (!done) {
            done = true;
            clearTimeout(timer);
            reject(new Error(`Kernel exited early with code ${code} (stdout=${stdout}, stderr=${stderr})`));
          }
        });
      });

    try {
      const outDir = await runEntry(path.join(symlinkDir, 'src', 'index.ts'), path.join(dataDir, 'd1'));
      assert.match(outDir, /"event":"kernel\.started"/);

      const outFile = await runEntry(symlinkEntry, path.join(dataDir, 'd2'));
      assert.match(outFile, /"event":"kernel\.started"/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F3-2: prevents disconnect double-spend when boundary.commit omits optional reservationId', async () => {
    const dir = makeTmpDir('leaf-f32-omit-res-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 200,
      idleSweepIntervalMs: 0,
    });
    await server.start();

    const admin = new KernelClient(sock);
    const connA = new KernelClient(sock);
    const connB = new KernelClient(sock);
    await admin.connect();
    await connA.connect();
    await connB.connect();

    try {
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'omit-res', kind: 'worker', name: 'omit-res', budgetCents: 100 },
      });

      const rA = await connA.request<{ ok: boolean }>({
        op: 'budget.reserve',
        actorId: 'omit-res',
        reservationId: 'res-2',
        amountCents: 80,
      });
      assert.equal(rA.ok, true);

      // Queue boundary.commit WITHOUT reservationId, then abruptly disconnect connA before flush
      connA
        .request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'omit-res',
            actualCostCents: 80,
          },
        })
        .catch(() => {});

      await new Promise((r) => setTimeout(r, 5));
      await connA.close();

      // Immediately after connA disconnects (commit still queued):
      // res-2 must stay deferred so connB cannot double-reserve 80 cents
      const rBEarly = await connB.request<{ ok: boolean; reason?: string }>({
        op: 'budget.reserve',
        actorId: 'omit-res',
        reservationId: 'res-b-early',
        amountCents: 80,
      });
      assert.equal(rBEarly.ok, false);
      assert.equal(rBEarly.reason, 'budget_exceeded');

      // Wait for GroupCommit to flush connA's 80-cent debit and settle deferred cleanup
      await waitFor(() => {
        const row = db.raw
          .prepare(`SELECT spent_cents FROM actors WHERE id = 'omit-res'`)
          .get() as { spent_cents: number } | undefined;
        return Number(row?.spent_cents ?? 0) === 80 && server.ledger.activeReservationCount === 0;
      }, 2000);

      // After flush: spent_cents=80, res-2 released, connB still cannot spend another 80
      const rBAfterOver = await connB.request<{ ok: boolean; reason?: string }>({
        op: 'budget.reserve',
        actorId: 'omit-res',
        reservationId: 'res-b-over',
        amountCents: 80,
      });
      assert.equal(rBAfterOver.ok, false);
      assert.equal(rBAfterOver.reason, 'budget_exceeded');

      // Remaining 20 cents IS available to connB
      const rBAfterValid = await connB.request<{ ok: boolean }>({
        op: 'budget.reserve',
        actorId: 'omit-res',
        reservationId: 'res-b-20',
        amountCents: 20,
      });
      assert.equal(rBAfterValid.ok, true);

      const finalRow = db.raw
        .prepare(`SELECT budget_cents, spent_cents FROM actors WHERE id = 'omit-res'`)
        .get() as { budget_cents: number; spent_cents: number };
      assert.equal(finalRow.budget_cents, 100);
      assert.equal(finalRow.spent_cents, 80);
    } finally {
      await connB.close();
      await connA.close();
      await admin.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('F3-2-rollback: releases deferred reservation when omitted-reservationId commit fails after disconnect', async () => {
    const dir = makeTmpDir('leaf-f32-fail-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 40,
      idleSweepIntervalMs: 0,
    });
    await server.start();

    const connA = new KernelClient(sock);
    const connB = new KernelClient(sock);
    await connA.connect();
    await connB.connect();

    try {
      await connA.request({
        op: 'actor.upsert',
        actor: { id: 'omit-fail', kind: 'worker', name: 'omit-fail', budgetCents: 100 },
      });
      const rA = await connA.request<{ ok: boolean }>({
        op: 'budget.reserve',
        actorId: 'omit-fail',
        reservationId: 'res-omit-fail',
        amountCents: 80,
      });
      assert.equal(rA.ok, true);

      // Queue a commit that fails with STALE (expectedSyncSeq: 0) and omits reservationId
      connA
        .request({
          op: 'boundary.commit',
          boundary: {
            actorId: 'omit-fail',
            expectedSyncSeq: 0,
            actualCostCents: 80,
          },
        })
        .catch(() => {});

      await new Promise((r) => setTimeout(r, 5));
      await connA.close();

      await waitFor(() => server.ledger.activeReservationCount === 0, 2000);

      // After failed commit settles, full 80 cents is available again to connB
      const rB = await connB.request<{ ok: boolean }>({
        op: 'budget.reserve',
        actorId: 'omit-fail',
        reservationId: 'res-b-recovered',
        amountCents: 80,
      });
      assert.equal(rB.ok, true);
    } finally {
      await connB.close();
      await connA.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('W7-cross-conn: prevents double-spend when reservation owner disconnects during another connection GroupCommit window', async () => {
    const dir = makeTmpDir('leaf-w7-cross-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 250,
      idleSweepIntervalMs: 0,
    });
    await server.start();

    const admin = new KernelClient(sock);
    const connA = new KernelClient(sock);
    const connB = new KernelClient(sock);
    const connC = new KernelClient(sock);
    await admin.connect();
    await connA.connect();
    await connB.connect();
    await connC.connect();

    try {
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'cross-conn-race', kind: 'worker', name: 'cross-conn-race', budgetCents: 100 },
      });

      // connA reserves 80/100
      const rA = await connA.request<{ ok: boolean }>({
        op: 'budget.reserve',
        actorId: 'cross-conn-race',
        reservationId: 'res-cross-1',
        amountCents: 80,
      });
      assert.equal(rA.ok, true);

      const acqB = await connB.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'cross-conn-race',
        turnId: 'turn-cross-1',
      });
      assert.equal(acqB.ok, true);

      // connB submits boundary.commit referencing connA's reservation, queued in GroupCommit
      const commitPromise = connB.request<{ spentCents: number }>({
        op: 'boundary.commit',
        boundary: {
          actorId: 'cross-conn-race',
          turnId: 'turn-cross-1',
          leaseEpoch: acqB.leaseEpoch,
          reservationId: 'res-cross-1',
          actualCostCents: 80,
        },
      });

      await waitFor(() => server.getMetrics().groupCommit.pendingOps >= 1, 1000);

      // connA disconnects while connB's commit is still queued
      await connA.close();
      await waitFor(() => server.getMetrics().activeConnections === 3, 1000);

      // While connB's commit is still in-flight, res-cross-1 must remain deferred so connC cannot overspend
      const rCEarly = await connC.request<{ ok: boolean; reason?: string }>({
        op: 'budget.reserve',
        actorId: 'cross-conn-race',
        reservationId: 'res-c-early',
        amountCents: 80,
      });
      assert.equal(rCEarly.ok, false);
      assert.equal(rCEarly.reason, 'budget_exceeded');

      // Wait for GroupCommit to flush connB's commit
      const commitRes = await commitPromise;
      assert.equal(commitRes.spentCents, 80);

      // Ledger settles cleanly: spentCents=80, reservedCents=0, no active reservations
      const actorLedger = server.ledger.getActor('cross-conn-race');
      assert.ok(actorLedger);
      assert.equal(actorLedger.spentCents, 80);
      assert.equal(actorLedger.reservedCents, 0);
      assert.equal(server.ledger.activeReservationCount, 0);

      // connC still cannot overspend 80, but can reserve the remaining 20
      const rCOver = await connC.request<{ ok: boolean; reason?: string }>({
        op: 'budget.reserve',
        actorId: 'cross-conn-race',
        reservationId: 'res-c-over',
        amountCents: 80,
      });
      assert.equal(rCOver.ok, false);
      assert.equal(rCOver.reason, 'budget_exceeded');

      const rCValid = await connC.request<{ ok: boolean }>({
        op: 'budget.reserve',
        actorId: 'cross-conn-race',
        reservationId: 'res-c-20',
        amountCents: 20,
      });
      assert.equal(rCValid.ok, true);

      const finalRow = db.raw
        .prepare(`SELECT budget_cents, spent_cents FROM actors WHERE id = 'cross-conn-race'`)
        .get() as { budget_cents: number; spent_cents: number };
      assert.equal(finalRow.budget_cents, 100);
      assert.equal(finalRow.spent_cents, 80);
    } finally {
      await connC.close();
      await connB.close();
      await connA.close();
      await admin.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('W7-cross-conn-rollback: releases deferred reservation when cross-connection commit fails after owner disconnects', async () => {
    const dir = makeTmpDir('leaf-w7-cross-fail-');
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 60,
      idleSweepIntervalMs: 0,
    });
    await server.start();

    const admin = new KernelClient(sock);
    const connA = new KernelClient(sock);
    const connB = new KernelClient(sock);
    const connC = new KernelClient(sock);
    await admin.connect();
    await connA.connect();
    await connB.connect();
    await connC.connect();

    try {
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'cross-conn-fail', kind: 'worker', name: 'cross-conn-fail', budgetCents: 100 },
      });

      // connA reserves 80/100
      const rA = await connA.request<{ ok: boolean }>({
        op: 'budget.reserve',
        actorId: 'cross-conn-fail',
        reservationId: 'res-cross-fail',
        amountCents: 80,
      });
      assert.equal(rA.ok, true);

      const acqBFail = await connB.request<{ ok: boolean; leaseEpoch?: number }>({
        op: 'turn.acquire',
        actorId: 'cross-conn-fail',
        turnId: 'turn-cross-fail-1',
      });
      assert.equal(acqBFail.ok, true);

      // connB submits a boundary.commit referencing res-cross-fail that will fail with STALE
      const commitPromise = connB.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'cross-conn-fail',
          turnId: 'turn-cross-fail-1',
          leaseEpoch: acqBFail.leaseEpoch,
          expectedSyncSeq: 0,
          reservationId: 'res-cross-fail',
          actualCostCents: 80,
        },
      });

      await waitFor(() => server.getMetrics().groupCommit.pendingOps >= 1, 1000);

      // connA disconnects while connB's commit is still queued
      await connA.close();
      await waitFor(() => server.getMetrics().activeConnections === 3, 1000);

      // Commit fails with STALE
      await assert.rejects(commitPromise, /STALE|Stale/i);

      // Deferred reservation owned by disconnected connA must be released so no budget leaks
      await waitFor(() => server.ledger.activeReservationCount === 0, 2000);

      const actorLedger = server.ledger.getActor('cross-conn-fail');
      assert.ok(actorLedger);
      assert.equal(actorLedger.spentCents, 0);
      assert.equal(actorLedger.reservedCents, 0);

      // Full budget is available again to connC
      const rC = await connC.request<{ ok: boolean }>({
        op: 'budget.reserve',
        actorId: 'cross-conn-fail',
        reservationId: 'res-c-recovered',
        amountCents: 100,
      });
      assert.equal(rC.ok, true);
    } finally {
      await connC.close();
      await connB.close();
      await connA.close();
      await admin.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
