import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  EXPIRED_TOOL_PLACEHOLDER,
  KernelClient,
  KernelServer,
  openKernelDb,
  putTrace,
  readTrace,
  runCasGcAsync,
} from '../src/index.ts';
import { makeTmpDir } from './helpers.ts';

const DAY_MS = 86_400_000;

function getPinnedFlag(db: ReturnType<typeof openKernelDb>, traceId: string): number | null {
  const row = db.raw
    .prepare('SELECT pinned FROM trace_index WHERE id = ?')
    .get(traceId) as { pinned: number } | undefined;
  return row ? Number(row.pinned) : null;
}

describe('Active view_entries trace pinning against 14-day CAS GC', () => {
  it('pins active traces on boundary.commit (surviving 14-day GC) and unpins them on compact.commit', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    const db = openKernelDb(dbPath);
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
        actor: { id: 'a1', kind: 'worker', name: 'PinWorker', budgetCents: 1000 },
      });

      const t0 = 1_700_000_000_000;
      const gcNow = t0 + 20 * DAY_MS;

      // Put 3 traces with 14-day retention and pinned = false
      const trOld = putTrace(db, tracesDir, 'tr-old', 'old active prefix content', {
        retentionDays: 14,
        pinned: false,
        now: t0,
      });
      const trPost = putTrace(db, tracesDir, 'tr-post', 'post-watermark preserved content', {
        retentionDays: 14,
        pinned: false,
        now: t0,
      });
      const trInactive = putTrace(db, tracesDir, 'tr-inactive', 'inactive entry content', {
        retentionDays: 14,
        pinned: false,
        now: t0,
      });
      for (const tr of [trOld, trPost, trInactive]) {
        fs.utimesSync(tr.blobPath, t0 / 1000, t0 / 1000);
      }

      assert.equal(getPinnedFlag(db, 'tr-old'), 0);
      assert.equal(getPinnedFlag(db, 'tr-post'), 0);
      assert.equal(getPinnedFlag(db, 'tr-inactive'), 0);

      // boundary.commit inserts active view_entries (should pin tr-old, tr-inline, tr-post)
      // and an inactive view_entry (should NOT pin tr-inactive)
      await client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'a1',
          traces: [
            {
              id: 'tr-inline',
              sha256: trOld.sha256,
              bytes: trOld.bytes,
              compressedBytes: trOld.compressedBytes,
              codec: 'zstd',
              expiresAt: t0 + 14 * DAY_MS,
              pinned: false,
            },
          ],
          viewEntries: [
            { entryId: 'e-inactive', entryKind: 'tool', position: 0, active: false, traceId: 'tr-inactive' },
            { entryId: 'e1', entryKind: 'tool', position: 1, active: true, traceId: 'tr-old' },
            { entryId: 'e2', entryKind: 'tool', position: 2, active: true, traceId: 'tr-inline' },
            { entryId: 'e3', entryKind: 'tool', position: 3, active: true, traceId: 'tr-post' },
          ],
        },
      });

      assert.equal(getPinnedFlag(db, 'tr-old'), 1, 'active view_entry trace must be pinned');
      assert.equal(getPinnedFlag(db, 'tr-inline'), 1, 'inline trace referenced by active view_entry must be pinned');
      assert.equal(getPinnedFlag(db, 'tr-post'), 1, 'post-watermark active trace must be pinned');
      assert.equal(getPinnedFlag(db, 'tr-inactive'), 0, 'inactive view_entry trace must remain unpinned');

      // 14-day+ GC must preserve pinned active traces and sweep only tr-inactive
      const gcBeforeCompact = await runCasGcAsync(db, tracesDir, { now: gcNow });
      assert.equal(gcBeforeCompact.sweptIndexRows, 1);
      assert.equal(fs.existsSync(trInactive.blobPath), false);
      assert.equal(fs.existsSync(trOld.blobPath), true);
      assert.equal(fs.existsSync(trPost.blobPath), true);

      const readOldActive = readTrace(db, tracesDir, 'tr-old', gcNow);
      assert.equal(readOldActive.hit, true);
      assert.equal(readOldActive.content, 'old active prefix content');

      // Compact up to watermarkPos = 2 (deactivates e1 & e2, preserves e3)
      const compactRes = await client.request<{ compactNoteId: string }>({
        op: 'compact.commit',
        compact: {
          actorId: 'a1',
          watermarkPos: 2,
          notes: [{ id: 'note-compact-1', content: 'Compacted summary of turns 1-2' }],
        },
      });

      assert.equal(getPinnedFlag(db, 'tr-old'), 0, 'deactivated tr-old must be unpinned');
      assert.equal(getPinnedFlag(db, 'tr-inline'), 0, 'deactivated tr-inline must be unpinned');
      assert.equal(getPinnedFlag(db, 'tr-post'), 1, 'preserved post-watermark tr-post must remain pinned');
      assert.equal(
        getPinnedFlag(db, compactRes.compactNoteId),
        1,
        'newly inserted compact note trace must remain pinned',
      );

      // Now GC past 14 days sweeps the deactivated & unpinned traces while keeping tr-post and compact note
      const gcAfterCompact = await runCasGcAsync(db, tracesDir, { now: gcNow });
      assert.equal(gcAfterCompact.sweptIndexRows, 2);
      assert.equal(fs.existsSync(trOld.blobPath), false);
      assert.equal(fs.existsSync(trPost.blobPath), true);

      const readOldAfter = readTrace(db, tracesDir, 'tr-old', gcNow);
      assert.equal(readOldAfter.hit, false);
      assert.equal(readOldAfter.content, EXPIRED_TOOL_PLACEHOLDER);

      const readPostAfter = readTrace(db, tracesDir, 'tr-post', gcNow);
      assert.equal(readPostAfter.hit, true);
      assert.equal(readPostAfter.content, 'post-watermark preserved content');

      const readCompactAfter = readTrace(db, tracesDir, compactRes.compactNoteId, gcNow);
      assert.equal(readCompactAfter.hit, true);
      assert.equal(readCompactAfter.content, 'Compacted summary of turns 1-2');
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a trace pinned after compact.commit if still referenced by another active view_entry', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    const db = openKernelDb(dbPath);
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
        actor: { id: 'a1', kind: 'worker', name: 'SharedWorker1', budgetCents: 1000 },
      });

      const t0 = 1_700_000_000_000;
      putTrace(db, tracesDir, 'tr-shared', 'shared active trace payload', {
        retentionDays: 14,
        pinned: false,
        now: t0,
      });

      await client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'a1',
          viewEntries: [
            { entryId: 'e1', entryKind: 'tool', position: 1, active: true, traceId: 'tr-shared' },
            { entryId: 'e2', entryKind: 'tool', position: 2, active: true, traceId: 'tr-shared' },
          ],
        },
      });

      assert.equal(getPinnedFlag(db, 'tr-shared'), 1);

      // Compact only pos <= 1; e2 at pos 2 still actively references tr-shared
      await client.request({
        op: 'compact.commit',
        compact: {
          actorId: 'a1',
          watermarkPos: 1,
          notes: [{ content: 'Partial compact' }],
        },
      });

      assert.equal(
        getPinnedFlag(db, 'tr-shared'),
        1,
        'tr-shared must stay pinned while e2 is still active',
      );

      // Compact all remaining active entries -> now tr-shared has 0 active refs
      await client.request({
        op: 'compact.commit',
        compact: {
          actorId: 'a1',
          notes: [{ content: 'Full compact' }],
        },
      });

      assert.equal(
        getPinnedFlag(db, 'tr-shared'),
        0,
        'tr-shared must be unpinned once no active view_entries reference it',
      );
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
