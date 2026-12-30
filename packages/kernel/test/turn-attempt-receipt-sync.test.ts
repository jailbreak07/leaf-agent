import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  claimTurnAttemptInTx,
  openKernelDb,
  recordTurnAttemptBoundaryProgressInTx,
  settleRunningTurnAttemptOnReleaseInTx,
} from '../src/index.ts';
import { makeTmpDir } from './helpers.ts';

function seedInbox(db: ReturnType<typeof openKernelDb>, actorId: string, senderId = 'user', kind = 'user_message'): number {
  const row = db.raw.prepare(
    `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
     VALUES (?, ?, ?, '{}', 'now', 1000, 1000)`,
  ).run(actorId, senderId, kind);
  return Number(row.lastInsertRowid);
}

describe('turn attempt receipt sync rollback', () => {
  it('publishes a receipt-only upsert when a terminal boundary leaves a claimed owner row undrained', () => {
    const db = openKernelDb(path.join(makeTmpDir(), 'state.db'));
    try {
      let seq = 0;
      db.inTransaction(() => {
        seq = seedInbox(db, 'worker');
        const claim = claimTurnAttemptInTx(db.raw, {
          actorId: 'worker', turnId: 'turn-1', leaseEpoch: 1, attemptId: 'attempt-1', ownerConnId: 'conn', now: 1000,
        });
        assert.deepEqual(claim.claimedInboxSeqs, [seq]);
        recordTurnAttemptBoundaryProgressInTx(db.raw, {
          actorId: 'worker', turnId: 'turn-1', leaseEpoch: 1, now: 1100,
          settlement: { status: 'failed', failureReason: 'runner_disconnect' },
        });
      });

      const actions = db.raw.prepare(
        `SELECT entity_id, op, payload FROM sync_actions WHERE entity_type = 'inbox' ORDER BY seq`,
      ).all() as Array<{ entity_id: string; op: string; payload: string }>;
      assert.deepEqual(actions.map(action => ({ ...action })), [{ entity_id: String(seq), op: 'upsert', payload: JSON.stringify({ seq, receiptOnly: true }) }]);
      assert.equal((db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(seq) as { drained_at: number | null }).drained_at, null);
      assert.equal((db.raw.prepare('SELECT status FROM turn_attempt_inbox WHERE inbox_seq = ?').get(seq) as { status: string }).status, 'failed');
    } finally {
      db.close();
    }
  });

  it('publishes rollback receipts for lease release and excludes non-chat rows', () => {
    const db = openKernelDb(path.join(makeTmpDir(), 'state.db'));
    try {
      let releaseSeq = 0;
      db.inTransaction(() => {
        releaseSeq = seedInbox(db, 'worker');
        const excludedSeq = seedInbox(db, 'worker', 'system', 'message');
        claimTurnAttemptInTx(db.raw, {
          actorId: 'worker', turnId: 'turn-2', leaseEpoch: 2, attemptId: 'attempt-2', ownerConnId: 'conn', now: 1000,
          explicitInboxSeqs: [releaseSeq, excludedSeq],
        });
        const settled = settleRunningTurnAttemptOnReleaseInTx(db.raw, {
          actorId: 'worker', turnId: 'turn-2', leaseEpoch: 2, now: 1200, status: 'interrupted',
          failureReason: 'runner_disconnected_mid_turn',
        });
        assert.equal(settled, 1);
      });

      const actions = db.raw.prepare(
        `SELECT entity_id, payload FROM sync_actions WHERE entity_type = 'inbox' ORDER BY seq`,
      ).all() as Array<{ entity_id: string; payload: string }>;
      assert.deepEqual(actions.map(action => ({ ...action })), [{ entity_id: String(releaseSeq), payload: JSON.stringify({ seq: releaseSeq, receiptOnly: true }) }]);
    } finally {
      db.close();
    }
  });

  it('publishes the old receipt when a newer lease interrupts or supersedes a running attempt', () => {
    const db = openKernelDb(path.join(makeTmpDir(), 'state.db'));
    try {
      let interruptedSeq = 0;
      let supersededSeq = 0;
      db.inTransaction(() => {
        interruptedSeq = seedInbox(db, 'worker-interrupted');
        claimTurnAttemptInTx(db.raw, {
          actorId: 'worker-interrupted', turnId: 'turn-old', leaseEpoch: 1, attemptId: 'attempt-old', ownerConnId: 'conn', now: 1000,
        });
        claimTurnAttemptInTx(db.raw, {
          actorId: 'worker-interrupted', turnId: 'turn-new', leaseEpoch: 2, attemptId: 'attempt-new', ownerConnId: 'conn', now: 1200,
          priorRunningStatus: 'interrupted',
        });

        supersededSeq = seedInbox(db, 'worker-superseded');
        claimTurnAttemptInTx(db.raw, {
          actorId: 'worker-superseded', turnId: 'turn-old', leaseEpoch: 1, attemptId: 'attempt-old', ownerConnId: 'conn', now: 1000,
        });
        claimTurnAttemptInTx(db.raw, {
          actorId: 'worker-superseded', turnId: 'turn-new', leaseEpoch: 2, attemptId: 'attempt-new', ownerConnId: 'conn', now: 1200,
        });
      });

      const actions = db.raw.prepare(
        `SELECT entity_id, payload FROM sync_actions WHERE entity_type = 'inbox' ORDER BY seq`,
      ).all() as Array<{ entity_id: string; payload: string }>;
      assert.deepEqual(actions.map(action => ({ ...action })), [
        { entity_id: String(interruptedSeq), payload: JSON.stringify({ seq: interruptedSeq, receiptOnly: true }) },
        { entity_id: String(supersededSeq), payload: JSON.stringify({ seq: supersededSeq, receiptOnly: true }) },
      ]);
    } finally {
      db.close();
    }
  });
});
