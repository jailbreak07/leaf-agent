import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelClient, KernelServer, openKernelDb } from '../src/index.ts';
import { makeTmpDir as makeTempDir } from './helpers/tmp.ts';

describe('compact.commit Watermark-CAS (T5 late-input preservation)', () => {
  it('preserves late-arriving view_entries at position > watermarkPos while deactivating <= watermarkPos', async () => {
    const tmp = await makeTempDir('leaf-compact-watermark-');
    const db = openKernelDb(path.join(tmp, 'state.db'));
    const tracesDir = path.join(tmp, 'traces');
    const sockPath = path.join(tmp, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sockPath,
      tracesDir,
      groupCommitMs: 2,
    });
    const client = new KernelClient(sockPath);

    try {
      await server.start();
      await client.connect();

      await client.request({
        op: 'actor.upsert',
        actor: { id: 'actor-t5', kind: 'worker', name: 'w-t5', status: 'idle' },
      });

      // Seed 3 active entries before compaction begins (positions 1, 2, 3)
      const n1 = await client.request<{ id: string; position: number }>({
        op: 'note.create',
        note: { actorId: 'actor-t5', id: 'entry-1', content: 'turn 1 context' },
      });
      const n2 = await client.request<{ id: string; position: number }>({
        op: 'note.create',
        note: { actorId: 'actor-t5', id: 'entry-2', content: 'turn 2 context' },
      });
      const n3 = await client.request<{ id: string; position: number }>({
        op: 'note.create',
        note: { actorId: 'actor-t5', id: 'entry-3', content: 'turn 3 context' },
      });
      assert.deepEqual([n1.position, n2.position, n3.position], [1, 2, 3]);

      // Snapshot watermark before compaction runs
      const watermarkPos = n3.position;

      // Late-arriving entries arrive while compaction is in flight (positions 4, 5)
      const late1 = await client.request<{ id: string; position: number }>({
        op: 'note.create',
        note: { actorId: 'actor-t5', id: 'late-inbox-4', content: 'urgent user message 4' },
      });
      const late2 = await client.request<{ id: string; position: number }>({
        op: 'note.create',
        note: { actorId: 'actor-t5', id: 'late-inbox-5', content: 'urgent user message 5' },
      });
      assert.deepEqual([late1.position, late2.position], [4, 5]);

      // Commit compact with watermarkPos=3
      const commitRes = await client.request<{
        watermarkPos: number;
        deactivated: number;
        deactivatedCount: number;
        preservedCount: number;
        noteIds: string[];
        compactNoteId: string;
        seq: number;
      }>({
        op: 'compact.commit',
        compact: {
          actorId: 'actor-t5',
          watermarkPos,
          notes: [
            { id: 'summary-part-1', content: 'intermediate note', sources: ['entry-1', 'entry-2'] },
            { id: 'compact-handoff', content: 'final compact summary', sources: ['entry-3'] },
          ],
        },
      });

      assert.equal(commitRes.watermarkPos, 3);
      assert.equal(commitRes.deactivated, 3);
      assert.equal(commitRes.deactivatedCount, 3);
      assert.equal(commitRes.preservedCount, 2);
      assert.equal(commitRes.compactNoteId, 'compact-handoff');
      assert.deepEqual(commitRes.noteIds, ['summary-part-1', 'compact-handoff']);

      // Verify exact active/inactive view_entries in SQLite
      const activeRows = db.raw
        .prepare(
          `SELECT entry_id, entry_kind, position, active
           FROM view_entries
           WHERE actor_id = ? AND active = 1
           ORDER BY position ASC`,
        )
        .all('actor-t5') as Array<{
        entry_id: string;
        entry_kind: string;
        position: number;
        active: number;
      }>;

      assert.deepEqual(
        activeRows.map((r) => ({ id: r.entry_id, kind: r.entry_kind, pos: r.position })),
        [
          { id: 'compact-handoff', kind: 'compact', pos: 5 },
          { id: 'late-inbox-4', kind: 'note', pos: 6 },
          { id: 'late-inbox-5', kind: 'note', pos: 7 },
        ],
      );

      // Subsequent note.create appends strictly after shifted preserved entries (pos 8)
      const afterCompact = await client.request<{ id: string; position: number }>({
        op: 'note.create',
        note: { actorId: 'actor-t5', id: 'post-compact-8', content: 'turn after compact' },
      });
      assert.equal(afterCompact.position, 8);

      const inactiveRows = db.raw
        .prepare(
          `SELECT entry_id, position FROM view_entries
           WHERE actor_id = ? AND active = 0
           ORDER BY position ASC`,
        )
        .all('actor-t5') as Array<{ entry_id: string; position: number }>;

      assert.deepEqual(
        inactiveRows.map((r) => ({ id: r.entry_id, pos: r.position })),
        [
          { id: 'entry-1', pos: 1 },
          { id: 'entry-2', pos: 2 },
          { id: 'entry-3', pos: 3 },
          { id: 'summary-part-1', pos: 4 },
        ],
      );
    } finally {
      await client.close();
      await server.close();
      db.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('computes max active watermark cleanly when watermarkPos is omitted and rejects invalid values', async () => {
    const tmp = await makeTempDir('leaf-compact-default-wm-');
    const db = openKernelDb(path.join(tmp, 'state.db'));
    const sockPath = path.join(tmp, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 2,
    });
    const client = new KernelClient(sockPath);

    try {
      await server.start();
      await client.connect();

      await client.request({
        op: 'actor.upsert',
        actor: { id: 'actor-default', kind: 'worker', name: 'w-def', status: 'idle' },
      });

      await client.request({
        op: 'note.create',
        note: { actorId: 'actor-default', id: 'e1', content: 'first' },
      });
      await client.request({
        op: 'note.create',
        note: { actorId: 'actor-default', id: 'e2', content: 'second' },
      });

      // Invalid watermarkPos should be rejected
      await assert.rejects(
        () =>
          client.request({
            op: 'compact.commit',
            compact: {
              actorId: 'actor-default',
              watermarkPos: -1,
              notes: [{ id: 'bad', content: 'bad' }],
            },
          }),
        /non-negative integer/,
      );

      // Omitted watermarkPos computes current max active position (2)
      const res = await client.request<{
        watermarkPos: number;
        deactivatedCount: number;
        preservedCount: number;
        compactNoteId: string;
      }>({
        op: 'compact.commit',
        compact: {
          actorId: 'actor-default',
          notes: [{ id: 'compact-final', content: 'compacted state' }],
        },
      });

      assert.equal(res.watermarkPos, 2);
      assert.equal(res.deactivatedCount, 2);
      assert.equal(res.preservedCount, 0);
      assert.equal(res.compactNoteId, 'compact-final');
    } finally {
      await client.close();
      await server.close();
      db.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('B2: watermarkPos=0 inserts compact note ahead of all existing entries without inversion', async () => {
    const tmp = await makeTempDir('leaf-compact-wm0-');
    const db = openKernelDb(path.join(tmp, 'state.db'));
    const sockPath = path.join(tmp, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sockPath,
      groupCommitMs: 2,
    });
    const client = new KernelClient(sockPath);

    try {
      await server.start();
      await client.connect();

      await client.request({
        op: 'actor.upsert',
        actor: { id: 'actor-wm0', kind: 'worker', name: 'w-wm0', status: 'idle' },
      });
      await client.request({
        op: 'note.create',
        note: { actorId: 'actor-wm0', id: 'recent-1', content: 'recent 1' },
      });
      await client.request({
        op: 'note.create',
        note: { actorId: 'actor-wm0', id: 'recent-2', content: 'recent 2' },
      });

      const res = await client.request<{
        watermarkPos: number;
        deactivatedCount: number;
        preservedCount: number;
        compactNoteId: string;
      }>({
        op: 'compact.commit',
        compact: {
          actorId: 'actor-wm0',
          watermarkPos: 0,
          notes: [{ id: 'compact-preface', content: 'prior summary' }],
        },
      });

      assert.equal(res.watermarkPos, 0);
      assert.equal(res.deactivatedCount, 0);
      assert.equal(res.preservedCount, 2);

      const activeRows = db.raw
        .prepare(
          `SELECT entry_id, position FROM view_entries
           WHERE actor_id = ? AND active = 1
           ORDER BY position ASC`,
        )
        .all('actor-wm0') as Array<{ entry_id: string; position: number }>;

      assert.deepEqual(
        activeRows.map((r) => ({ id: r.entry_id, pos: r.position })),
        [
          { id: 'compact-preface', pos: 1 },
          { id: 'recent-1', pos: 2 },
          { id: 'recent-2', pos: 3 },
        ],
      );
    } finally {
      await client.close();
      await server.close();
      db.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
