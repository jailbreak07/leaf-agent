import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import { DEFAULT_SOON_WAKEUP_MS, ReadOnlyLocalStore } from '../src/index.ts';

describe('ReadOnlyLocalStore.findCandidateActors & actors.get', () => {
  const tempDirs: string[] = [];

  function makeDir(prefix = 'leaf-store-ro-candidates-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function insertActor(
    db: KernelDb,
    actor: {
      id: string;
      kind?: 'root' | 'project' | 'worker' | 'command';
      name?: string;
      parentId?: string | null;
      projectId?: string | null;
      status?: string;
      model?: string | null;
      workDir?: string | null;
      budgetCents?: number;
      spentCents?: number;
      updatedAt?: number;
    },
  ): void {
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        actor.id,
        actor.kind ?? 'worker',
        actor.name ?? actor.id,
        actor.parentId ?? null,
        actor.projectId ?? null,
        actor.status ?? 'idle',
        actor.model ?? 'mock/m1',
        actor.workDir ?? null,
        actor.budgetCents ?? 1000,
        actor.spentCents ?? 0,
        actor.updatedAt ?? 1_700_000_000_000,
      );
  }

  function insertInbox(
    db: KernelDb,
    item: {
      targetActorId: string;
      senderId?: string;
      kind?: string;
      readUrgency?: string;
      deliverAt: number;
      createdAt: number;
      drainedAt?: number | null;
      payload?: Record<string, unknown>;
    },
  ): number {
    const res = db.raw
      .prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.targetActorId,
        item.senderId ?? 'root',
        item.kind ?? 'message',
        JSON.stringify(item.payload ?? {}),
        item.readUrgency ?? 'now',
        item.deliverAt,
        item.drainedAt ?? null,
        item.createdAt,
      );
    return Number(res.lastInsertRowid);
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('excludes blocked actor statuses, user target, drained items, and future deliver_at', () => {
    const dir = makeDir();
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const now = 1_700_000_000_000;
    const db = openKernelDb(dbPath);

    try {
      const excludedStatuses = ['running', 'held', 'exited', 'killed', 'closed'];
      for (const status of excludedStatuses) {
        const id = `actor-${status}`;
        insertActor(db, { id, status, updatedAt: now });
        insertInbox(db, { targetActorId: id, readUrgency: 'now', deliverAt: now - 10, createdAt: now - 10 });
      }

      // 'user' target must always be excluded even if present in actors table
      insertActor(db, { id: 'user', status: 'idle', updatedAt: now });
      insertInbox(db, { targetActorId: 'user', readUrgency: 'now', deliverAt: now - 10, createdAt: now - 10 });

      // Drained item must be excluded
      insertActor(db, { id: 'actor-drained', status: 'idle', updatedAt: now });
      insertInbox(db, {
        targetActorId: 'actor-drained',
        readUrgency: 'now',
        deliverAt: now - 10,
        createdAt: now - 10,
        drainedAt: now - 5,
      });

      // Future deliver_at must be excluded
      insertActor(db, { id: 'actor-future', status: 'idle', updatedAt: now });
      insertInbox(db, {
        targetActorId: 'actor-future',
        readUrgency: 'now',
        deliverAt: now + 5000,
        createdAt: now - 10,
      });

      // Eligible actors
      insertActor(db, { id: 'actor-idle', status: 'idle', updatedAt: now });
      insertInbox(db, { targetActorId: 'actor-idle', readUrgency: 'now', deliverAt: now, createdAt: now });

      insertActor(db, { id: 'actor-waiting', status: 'waiting', updatedAt: now });
      insertInbox(db, { targetActorId: 'actor-waiting', readUrgency: 'now', deliverAt: now - 1, createdAt: now - 1 });

      const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        assert.deepEqual(store.findCandidateActors(now), ['actor-idle', 'actor-waiting']);
      } finally {
        store.close();
      }
    } finally {
      db.close();
    }
  });

  it('enforces read_urgency: ignores next, defers soon until soonWakeupMs, dispatches now and interrupt immediately', () => {
    const dir = makeDir();
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const baseTime = 1_700_000_000_000;
    const soonWakeupMs = 60_000;
    const db = openKernelDb(dbPath);

    try {
      assert.equal(DEFAULT_SOON_WAKEUP_MS, 30 * 60_000);

      insertActor(db, { id: 'a-next', status: 'idle', updatedAt: baseTime });
      insertActor(db, { id: 'a-soon-created', status: 'idle', updatedAt: baseTime });
      insertActor(db, { id: 'a-soon-delivered', status: 'idle', updatedAt: baseTime });
      insertActor(db, { id: 'a-now', status: 'idle', updatedAt: baseTime });
      insertActor(db, { id: 'a-interrupt', status: 'idle', updatedAt: baseTime });

      // 'next' never wakes even after long elapsed time
      insertInbox(db, {
        targetActorId: 'a-next',
        readUrgency: 'next',
        createdAt: baseTime - 10_000_000,
        deliverAt: baseTime - 10_000_000,
      });
      // 'soon' anchored on created_at === deliver_at === baseTime
      insertInbox(db, {
        targetActorId: 'a-soon-created',
        readUrgency: 'soon',
        createdAt: baseTime,
        deliverAt: baseTime,
      });
      // 'soon' where deliver_at > created_at: must wait soonWakeupMs after MAX(created_at, deliver_at)
      insertInbox(db, {
        targetActorId: 'a-soon-delivered',
        readUrgency: 'soon',
        createdAt: baseTime,
        deliverAt: baseTime + 5_000,
      });
      // 'now' dispatches immediately
      insertInbox(db, {
        targetActorId: 'a-now',
        readUrgency: 'now',
        createdAt: baseTime,
        deliverAt: baseTime,
      });
      // 'interrupt' dispatches immediately
      insertInbox(db, {
        targetActorId: 'a-interrupt',
        readUrgency: 'interrupt',
        createdAt: baseTime,
        deliverAt: baseTime,
      });

      const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        // Immediately at baseTime: only 'now' and 'interrupt' qualify
        assert.deepEqual(store.findCandidateActors(baseTime, new Set(), soonWakeupMs), [
          'a-now',
          'a-interrupt',
        ]);

        // 1ms before soonWakeupMs elapses for a-soon-created: still deferred
        assert.deepEqual(
          store.findCandidateActors(baseTime + soonWakeupMs - 1, new Set(), soonWakeupMs),
          ['a-now', 'a-interrupt'],
        );

        // Exactly at baseTime + soonWakeupMs: a-soon-created becomes eligible (ordered before a-now by seq)
        assert.deepEqual(
          store.findCandidateActors(baseTime + soonWakeupMs, new Set(), soonWakeupMs),
          ['a-soon-created', 'a-now', 'a-interrupt'],
        );

        // 1ms before deliver_at + soonWakeupMs: a-soon-delivered still deferred
        assert.deepEqual(
          store.findCandidateActors(baseTime + 5_000 + soonWakeupMs - 1, new Set(), soonWakeupMs),
          ['a-soon-created', 'a-now', 'a-interrupt'],
        );

        // At deliver_at + soonWakeupMs: a-soon-delivered also eligible, 'next' still excluded
        assert.deepEqual(
          store.findCandidateActors(baseTime + 5_000 + soonWakeupMs, new Set(), soonWakeupMs),
          ['a-soon-created', 'a-soon-delivered', 'a-now', 'a-interrupt'],
        );
      } finally {
        store.close();
      }
    } finally {
      db.close();
    }
  });

  it('excludes excludedActorIds, respects limit, and orders by MIN(inbox.seq) ASC', () => {
    const dir = makeDir();
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const now = 1_700_000_000_000;
    const db = openKernelDb(dbPath);

    try {
      for (const id of ['a1', 'a2', 'a3', 'a4']) {
        insertActor(db, { id, status: 'idle', updatedAt: now });
      }

      // Insert in non-alphabetical FIFO order: a3 (seq 1), a1 (seq 2), a4 (seq 3), a2 (seq 4), a3 again (seq 5)
      insertInbox(db, { targetActorId: 'a3', readUrgency: 'now', deliverAt: now, createdAt: now });
      insertInbox(db, { targetActorId: 'a1', readUrgency: 'now', deliverAt: now, createdAt: now });
      insertInbox(db, { targetActorId: 'a4', readUrgency: 'now', deliverAt: now, createdAt: now });
      insertInbox(db, { targetActorId: 'a2', readUrgency: 'now', deliverAt: now, createdAt: now });
      insertInbox(db, { targetActorId: 'a3', readUrgency: 'now', deliverAt: now, createdAt: now });

      const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        // Full FIFO order by MIN(seq) ASC, deduplicated per actor
        assert.deepEqual(store.findCandidateActors(now), ['a3', 'a1', 'a4', 'a2']);

        // Respects limit
        assert.deepEqual(store.findCandidateActors(now, new Set(), DEFAULT_SOON_WAKEUP_MS, 2), [
          'a3',
          'a1',
        ]);

        // Excludes excludedActorIds and preserves FIFO order + limit
        assert.deepEqual(
          store.findCandidateActors(now, new Set(['a3', 'a4']), DEFAULT_SOON_WAKEUP_MS, 10),
          ['a1', 'a2'],
        );
        assert.deepEqual(
          store.findCandidateActors(now, new Set(['a3']), DEFAULT_SOON_WAKEUP_MS, 2),
          ['a1', 'a4'],
        );
      } finally {
        store.close();
      }
    } finally {
      db.close();
    }
  });

  it('actors.get returns matching ActorRecord or undefined', () => {
    const dir = makeDir();
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const now = 1_700_000_000_000;
    const db = openKernelDb(dbPath);

    try {
      insertActor(db, {
        id: 'worker-42',
        kind: 'worker',
        name: 'Builder 42',
        parentId: 'proj-1',
        projectId: 'proj-1',
        status: 'idle',
        model: 'openai/gpt-5',
        workDir: '/tmp/wt-42',
        budgetCents: 2500,
        spentCents: 120,
        updatedAt: now,
      });

      const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const found = store.actors.get('worker-42');
        assert.deepEqual(found, {
          id: 'worker-42',
          kind: 'worker',
          name: 'Builder 42',
          parentId: 'proj-1',
          projectId: 'proj-1',
          status: 'idle',
          statusLine: null,
          model: 'openai/gpt-5',
          workDir: '/tmp/wt-42',
          budgetCents: 2500,
          spentCents: 120,
          issueId: null,
          updatedAt: now,
        });
        assert.equal(store.actors.get('nonexistent-actor'), undefined);
      } finally {
        store.close();
      }
    } finally {
      db.close();
    }
  });
});
