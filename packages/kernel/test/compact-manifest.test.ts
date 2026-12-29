import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelClient, KernelServer, openKernelDb } from '../src/index.ts';
import { makeTmpDir as makeTempDir } from './helpers/tmp.ts';

describe('compact.commit manifest-style keepIds', () => {
  it('preserves kept entries & pinned traces across multi-round compacts while keeping chronological order with post-watermark entries', async () => {
    const tmp = await makeTempDir('leaf-compact-manifest-');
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
        actor: { id: 'proj-m1', kind: 'root', name: 'ManifestRoot', status: 'idle' },
      });

      // Seed entries before watermark: A (pos 1), log1 (pos 2), B (pos 3)
      await client.request({ op: 'note.create', note: { actorId: 'proj-m1', id: 'entry-A', content: 'Original requirement A' } });
      await client.request({ op: 'note.create', note: { actorId: 'proj-m1', id: 'log-1', content: 'Noisy build log 1' } });
      await client.request({ op: 'note.create', note: { actorId: 'proj-m1', id: 'entry-B', content: 'Key architecture decision B' } });
      // Post-watermark entry arriving during Round 1 compact (pos 4)
      await client.request({ op: 'note.create', note: { actorId: 'proj-m1', id: 'late-1', content: 'Late urgent message' } });

      // Round 1: watermarkPos = 3, keep A & B (with duplicate + whitespace to verify trim/dedup), fold log-1
      const r1 = await client.request<{
        watermarkPos: number;
        keptIds: string[];
        keptCount: number;
        missingKeepIds: string[];
        deactivated: number;
        deactivatedCount: number;
        preservedCount: number;
        noteIds: string[];
        compactNoteId: string;
        compactCount: number;
        dreamTriggered: boolean;
        seq: number;
      }>({
        op: 'compact.commit',
        compact: {
          actorId: 'proj-m1',
          watermarkPos: 3,
          keepIds: [' entry-B ', 'entry-A', 'entry-A', 'late-1', 'nonexistent-id'],
          notes: [{ id: 'cmp-1', content: 'Round 1 folded log-1', sources: ['log-1'] }],
        },
      });

      assert.equal(r1.watermarkPos, 3);
      assert.deepEqual(r1.keptIds, ['entry-A', 'entry-B'], 'keptIds must be in chronological order of active entries');
      assert.equal(r1.keptCount, 2);
      assert.deepEqual(
        r1.missingKeepIds,
        ['nonexistent-id'],
        'missingKeepIds must report absent IDs without falsely flagging post-watermark active entries like late-1',
      );
      assert.equal(r1.deactivated, 1);
      assert.equal(r1.deactivatedCount, 1);
      assert.equal(r1.preservedCount, 1);
      assert.equal(r1.compactNoteId, 'cmp-1');
      assert.equal(r1.compactCount, 1);
      assert.equal(r1.dreamTriggered, false);

      // Verify chronological active view_entries: A (1), B (3), cmp-1 (4), late-1 (5)
      const active1 = db.raw
        .prepare(`SELECT entry_id, entry_kind, position FROM view_entries WHERE actor_id = 'proj-m1' AND active = 1 ORDER BY position ASC`)
        .all() as Array<{ entry_id: string; entry_kind: string; position: number }>;
      assert.deepEqual(
        active1.map((r) => ({ entry_id: r.entry_id, entry_kind: r.entry_kind, position: r.position })),
        [
          { entry_id: 'entry-A', entry_kind: 'note', position: 1 },
          { entry_id: 'entry-B', entry_kind: 'note', position: 3 },
          { entry_id: 'cmp-1', entry_kind: 'compact', position: 4 },
          { entry_id: 'late-1', entry_kind: 'note', position: 5 },
        ],
      );

      // Verify traces: only kept entries A, B and the handoff are pinned. late-1 is beyond the watermark.
      const traceStates1 = Object.fromEntries(
        (db.raw.prepare(`SELECT id, pinned FROM trace_index`).all() as Array<{ id: string; pinned: number }>)
          .map((row) => [row.id, row.pinned]),
      );
      assert.equal(traceStates1['entry-A'], 1);
      assert.equal(traceStates1['entry-B'], 1);
      assert.equal(traceStates1['cmp-1'], 1);
      assert.equal(traceStates1['late-1'], 0);
      assert.equal(traceStates1['log-1'], 0);

      // Verify keptIds recorded in compact note meta JSON and sync_actions event payload
      const cmpMsg = db.raw.prepare(`SELECT meta FROM messages_meta WHERE id = 'cmp-1'`).get() as { meta: string };
      assert.deepEqual(JSON.parse(cmpMsg.meta).keptIds, ['entry-A', 'entry-B']);

      const syncRow = db.raw
        .prepare(`SELECT payload FROM sync_actions WHERE seq = ?`)
        .get(r1.seq) as { payload: string };
      const syncPayload = JSON.parse(syncRow.payload) as { keptIds: string[]; keptCount: number };
      assert.deepEqual(syncPayload.keptIds, ['entry-A', 'entry-B']);
      assert.equal(syncPayload.keptCount, 2);

      // Add C (pos 6) and log-2 (pos 7) for Round 2
      await client.request({ op: 'note.create', note: { actorId: 'proj-m1', id: 'entry-C', content: 'Milestone C' } });
      await client.request({ op: 'note.create', note: { actorId: 'proj-m1', id: 'log-2', content: 'Verbose test output 2' } });

      // Round 2: keep A, B & C; fold cmp-1, late-1, log-2
      const r2 = await client.request<{
        keptIds: string[];
        keptCount: number;
        deactivatedCount: number;
        compactNoteId: string;
        compactCount: number;
        dreamTriggered: boolean;
      }>({
        op: 'compact.commit',
        compact: {
          actorId: 'proj-m1',
          keepIds: ['entry-A', 'entry-B', 'entry-C'],
          notes: [{ id: 'cmp-2', content: 'Round 2 folded log-2', sources: ['log-2'] }],
        },
      });

      assert.deepEqual(r2.keptIds, ['entry-A', 'entry-B', 'entry-C']);
      assert.equal(r2.keptCount, 3);
      assert.equal(r2.deactivatedCount, 3); // cmp-1, late-1, log-2
      assert.equal(r2.compactCount, 2);
      assert.equal(r2.dreamTriggered, false);

      // A, B, C remain active at their original positions + cmp-2 after them; traces stay pinned
      const active2 = db.raw
        .prepare(`SELECT entry_id, entry_kind, position FROM view_entries WHERE actor_id = 'proj-m1' AND active = 1 ORDER BY position ASC`)
        .all() as Array<{ entry_id: string; entry_kind: string; position: number }>;
      assert.deepEqual(
        active2.map((r) => ({ entry_id: r.entry_id, entry_kind: r.entry_kind, position: r.position })),
        [
          { entry_id: 'entry-A', entry_kind: 'note', position: 1 },
          { entry_id: 'entry-B', entry_kind: 'note', position: 3 },
          { entry_id: 'entry-C', entry_kind: 'note', position: 6 },
          { entry_id: 'cmp-2', entry_kind: 'compact', position: 8 },
        ],
      );

      const traceStates2 = Object.fromEntries(
        (db.raw.prepare(`SELECT id, pinned FROM trace_index`).all() as Array<{ id: string; pinned: number }>)
          .map((row) => [row.id, row.pinned]),
      );
      assert.equal(traceStates2['entry-A'], 1);
      assert.equal(traceStates2['entry-B'], 1);
      assert.equal(traceStates2['entry-C'], 1);
      assert.equal(traceStates2['cmp-2'], 1);
      assert.equal(traceStates2['cmp-1'], 0);
      assert.equal(traceStates2['log-2'], 0);

      // Round 3: keep A, B & C while folding cmp-2 (retired Dream scheduler never triggers)
      const r3 = await client.request<{
        keptIds: string[];
        keptCount: number;
        deactivatedCount: number;
        compactCount: number;
        dreamTriggered: boolean;
        dreamActorId?: string;
      }>({
        op: 'compact.commit',
        compact: {
          actorId: 'proj-m1',
          keepIds: ['entry-A', 'entry-B', 'entry-C'],
          notes: [{ id: 'cmp-3', content: 'Round 3 checkpoint', sources: ['cmp-2'] }],
        },
      });
      assert.deepEqual(r3.keptIds, ['entry-A', 'entry-B', 'entry-C']);
      assert.equal(r3.keptCount, 3);
      assert.equal(r3.deactivatedCount, 1);
      assert.equal(r3.compactCount, 3);
      assert.equal(r3.dreamTriggered, false);
      assert.equal(r3.dreamActorId, undefined);

      // Round 4: non-multiple of 3 -> does not trigger Dream
      const r4 = await client.request<{
        keptIds: string[];
        keptCount: number;
        deactivatedCount: number;
        compactCount: number;
        dreamTriggered: boolean;
        dreamActorId?: string;
      }>({
        op: 'compact.commit',
        compact: {
          actorId: 'proj-m1',
          keepIds: ['entry-A', 'entry-B', 'entry-C'],
          notes: [{ id: 'cmp-4', content: 'Round 4 checkpoint', sources: ['cmp-3'] }],
        },
      });
      assert.equal(r4.compactCount, 4);
      assert.equal(r4.dreamTriggered, false);
      assert.equal(r4.dreamActorId, undefined);

      // Keeping ALL non-compact active entries on a fresh actor -> nonKeptActiveToCompact === 0 -> empty sources: [] allowed
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'proj-keep-all', kind: 'worker', name: 'KeepAll', status: 'idle' },
      });
      await client.request({ op: 'note.create', note: { actorId: 'proj-keep-all', id: 'ka-1', content: 'Keep all entry' } });
      const rKeepAll = await client.request<{ keptIds: string[]; keptCount: number; deactivatedCount: number }>({
        op: 'compact.commit',
        compact: {
          actorId: 'proj-keep-all',
          keepIds: ['ka-1'],
          notes: [{ id: 'cmp-ka-1', content: 'Keep-all checkpoint', sources: [] }],
        },
      });
      assert.deepEqual(rKeepAll.keptIds, ['ka-1']);
      assert.equal(rKeepAll.keptCount, 1);
      assert.equal(rKeepAll.deactivatedCount, 0);
    } finally {
      await client.close();
      await server.close();
      db.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('rejects invalid keepIds with INVALID_COMPACT_KEEP_IDS, validates sources for non-kept entries, and preserves idempotency replay', async () => {
    const tmp = await makeTempDir('leaf-compact-manifest-edge-');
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
        actor: { id: 'w-edge', kind: 'worker', name: 'w-edge', status: 'idle' },
      });
      await client.request({ op: 'note.create', note: { actorId: 'w-edge', id: 'keep-1', content: 'Keep me' } });
      await client.request({ op: 'note.create', note: { actorId: 'w-edge', id: 'drop-1', content: 'Drop me' } });

      // Invalid keepIds: non-array, blank string, non-string element
      for (const badKeepIds of ['keep-1', [''], ['   '], [123], ['keep-1', null]]) {
        await assert.rejects(
          () =>
            client.request({
              op: 'compact.commit',
              compact: {
                actorId: 'w-edge',
                keepIds: badKeepIds as unknown as string[],
                notes: [{ id: 'bad-k', content: 'x', sources: ['drop-1'] }],
              },
            }),
          (err: unknown) => (err as { code?: string })?.code === 'INVALID_COMPACT_KEEP_IDS',
        );
      }

      // When non-kept entries exist (drop-1), empty sources: [] MUST still fail with INVALID_COMPACT_SOURCES
      await assert.rejects(
        () =>
          client.request({
            op: 'compact.commit',
            compact: {
              actorId: 'w-edge',
              keepIds: ['keep-1'],
              notes: [{ id: 'bad-src', content: 'summary', sources: [] }],
            },
          }),
        (err: unknown) => (err as { code?: string })?.code === 'INVALID_COMPACT_SOURCES',
      );

      // Idempotency replay preserves keptIds, keptCount, and missingKeepIds
      const req = {
        op: 'compact.commit' as const,
        compact: {
          actorId: 'w-edge',
          keepIds: ['keep-1', 'ghost-404'],
          idempotencyKey: 'idem-keep-1',
          notes: [{ id: 'cmp-idem', content: 'folded drop-1', sources: ['drop-1'] }],
        },
      };
      const first = await client.request<{
        keptIds: string[];
        keptCount: number;
        missingKeepIds: string[];
        deactivatedCount: number;
        compactNoteId: string;
        seq: number;
        idempotent?: boolean;
      }>(req);
      assert.equal(first.idempotent, undefined);
      assert.deepEqual(first.keptIds, ['keep-1']);
      assert.equal(first.keptCount, 1);
      assert.deepEqual(first.missingKeepIds, ['ghost-404']);
      assert.equal(first.deactivatedCount, 1);

      const second = await client.request<typeof first>(req);
      assert.equal(second.idempotent, true);
      assert.deepEqual(second.keptIds, ['keep-1']);
      assert.equal(second.keptCount, 1);
      assert.deepEqual(second.missingKeepIds, ['ghost-404']);
      assert.equal(second.seq, first.seq);
      assert.equal(second.compactNoteId, first.compactNoteId);

      // Backward compatibility: omitting keepIds deactivates all active entries up to watermark
      const legacy = await client.request<{
        keptIds: string[];
        keptCount: number;
        deactivatedCount: number;
        compactNoteId: string;
      }>({
        op: 'compact.commit',
        compact: {
          actorId: 'w-edge',
          notes: [{ id: 'cmp-legacy', content: 'full compact', sources: ['keep-1', 'cmp-idem'] }],
        },
      });
      assert.deepEqual(legacy.keptIds, []);
      assert.equal(legacy.keptCount, 0);
      assert.equal(legacy.deactivatedCount, 2);
      assert.equal(legacy.compactNoteId, 'cmp-legacy');
    } finally {
      await client.close();
      await server.close();
      db.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('materializes undrained same-turn inbox:<actor>:<seq> on compact.commit --keep idempotently without duplicating rows or resurrecting deactivated entries', async () => {
    const tmp = await makeTempDir('leaf-compact-same-turn-inbox-');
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
        actor: { id: 'proj-inbox-keep', kind: 'root', name: 'InboxKeep', status: 'idle' },
      });
      await client.request({
        op: 'note.create',
        note: { actorId: 'proj-inbox-keep', id: 'old-log-1', content: 'Old noisy log' },
      });
      const posted = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'proj-inbox-keep',
          senderId: 'user',
          kind: 'input',
          payload: {
            goal: ' ', body: 'Same-turn critical Owner instruction', message: 'fallback',
            issue: 'I' + 31, issueIds: ['I' + 32], cc: true, external: false, dream: true,
            attachments: [{ url: '/api/files/document', base64: 'omit' }],
            images: ['/api/images/picture'], files: ['/api/files/document'],
          },
        },
      });
      const inboxId = `inbox:proj-inbox-keep:${posted.inboxSeq}`;

      // First compact keeps the in-flight undrained inbox entry before any boundary.commit ran
      const c1 = await client.request<{
        keptIds: string[];
        keptCount: number;
        missingKeepIds: string[];
        deactivatedCount: number;
        compactNoteId: string;
      }>({
        op: 'compact.commit',
        compact: {
          actorId: 'proj-inbox-keep',
          keepIds: [inboxId],
          notes: [{ id: 'cmp-st-1', content: 'Folded old-log-1', sources: ['old-log-1'] }],
        },
      });
      assert.deepEqual(c1.keptIds, [inboxId]);
      assert.equal(c1.keptCount, 1);
      assert.deepEqual(c1.missingKeepIds, []);
      assert.equal(c1.deactivatedCount, 1);

      const saved = db.raw.prepare('SELECT summary, meta FROM messages_meta WHERE id = ?').get(inboxId)!;
      assert.equal(saved.summary, 'Same-turn critical Owner instruction');
      const meta = JSON.parse(String(saved.meta));
      for (const fields of [meta, meta.inboxPayloadMeta]) {
        assert.deepEqual(fields.images, ['/api/images/picture']);
        assert.deepEqual(fields.files, ['/api/files/document']);
        assert.deepEqual(fields.attachments, [{ url: '/api/files/document' }]);
        assert.equal(fields.issueId, 'I' + 31);
        assert.deepEqual(fields.issueIds, ['I' + 32]);
        assert.equal(fields.cc, true);
        assert.equal(fields.external, false);
        assert.equal(fields.dream, true);
      }

      // Verify chronological order: inbox:<actor>:<seq> (active=1) precedes cmp-st-1 (active=1)
      const active1 = db.raw
        .prepare(`SELECT entry_id, entry_kind, position FROM view_entries WHERE actor_id = 'proj-inbox-keep' AND active = 1 ORDER BY position ASC`)
        .all() as Array<{ entry_id: string; entry_kind: string; position: number }>;
      assert.deepEqual(
        active1.map((r) => ({ entry_id: r.entry_id, entry_kind: r.entry_kind })),
        [
          { entry_id: inboxId, entry_kind: 'user' },
          { entry_id: 'cmp-st-1', entry_kind: 'compact' },
        ],
      );

      // Second compact keeping the same inboxId again MUST NOT duplicate view_entries or messages_meta rows
      const c2 = await client.request<{ keptIds: string[]; keptCount: number; missingKeepIds: string[] }>({
        op: 'compact.commit',
        compact: {
          actorId: 'proj-inbox-keep',
          keepIds: [`inbox:${posted.inboxSeq}`],
          notes: [{ id: 'cmp-st-2', content: 'Second compact round', sources: ['cmp-st-1'] }],
        },
      });
      assert.deepEqual(c2.keptIds, [inboxId]);
      assert.equal(c2.keptCount, 1);
      assert.deepEqual(c2.missingKeepIds, []);
      const inboxViewRows = db.raw
        .prepare(`SELECT COUNT(*) AS c FROM view_entries WHERE actor_id = 'proj-inbox-keep' AND entry_id = ?`)
        .get(inboxId) as { c: number };
      assert.equal(inboxViewRows.c, 1, 'repeated keep must never create duplicate view_entries rows');

      // Third compact WITHOUT keepIds deactivates inboxId; fourth compact requesting inboxId MUST report it missing (never resurrect)
      await client.request({
        op: 'compact.commit',
        compact: {
          actorId: 'proj-inbox-keep',
          notes: [{ id: 'cmp-st-3', content: 'Drop everything', sources: [inboxId, 'cmp-st-2'] }],
        },
      });
      const c4 = await client.request<{ keptIds: string[]; missingKeepIds: string[] }>({
        op: 'compact.commit',
        compact: {
          actorId: 'proj-inbox-keep',
          keepIds: [inboxId],
          notes: [{ id: 'cmp-st-4', content: 'Try resurrect', sources: ['cmp-st-3'] }],
        },
      });
      assert.deepEqual(c4.keptIds, []);
      assert.deepEqual(c4.missingKeepIds, [inboxId]);

      const actorId = 'proj-inbox-keep';
      const { inboxSeq } = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post', message: { targetActorId: actorId, senderId: 'user', kind: 'input', payload: { message: 'drained' } },
      });
      db.raw.prepare('UPDATE inbox SET drained_at = created_at WHERE seq = ?').run(inboxSeq);
      const drained = `inbox:${actorId}:${inboxSeq}`;
      const other = `inbox:other:${inboxSeq}`;
      const c5 = await client.request<typeof c4>({
        op: 'compact.commit',
        compact: { actorId, keepIds: [`inbox:${inboxSeq}`, drained, other, `inbox:${posted.inboxSeq}`],
          notes: [{ content: 'Drained before settlement' }] },
      });
      assert.deepEqual(c5.keptIds, [drained]);
      assert.deepEqual(c5.missingKeepIds, [other, inboxId]);
      assert.equal(db.raw.prepare('SELECT summary FROM messages_meta WHERE id = ?').get(drained)?.summary, 'drained');
    } finally {
      await client.close();
      await server.close();
      db.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('hygiene guard: filters kind=compact and systemPin notes from keepIds while preserving valid inbox/note/issue IDs and idempotency replay', async () => {
    const tmp = await makeTempDir('leaf-compact-keep-hygiene-');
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
        actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle' },
      });
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'w-hyg', kind: 'worker', name: 'HygieneWorker', parentId: 'root', status: 'idle' },
      });

      // 1. Global systemPin note created by Root (not attached to w-hyg view, like global pinned notes in <memory>)
      await client.request({
        op: 'note.create',
        note: {
          actorId: 'root',
          id: 'note-syspin-global',
          content: 'Global Owner boundary rule',
          systemPin: true,
          scope: '*',
          topic: 'owner-boundary',
        },
      });

      // 2. View-attached systemPin note on w-hyg (created normal then pinned via note.pin)
      await client.request({
        op: 'note.create',
        note: { actorId: 'w-hyg', id: 'note-syspin-attached', content: 'Pinned local rule' },
      });
      await client.request({
        op: 'note.pin',
        actorId: 'root',
        noteId: 'note-syspin-attached',
        scope: 'actor:w-hyg',
        topic: 'local-rule',
      });

      // 3. Previously system-pinned note that was later unpinned -> eligible to keep again!
      await client.request({
        op: 'note.create',
        note: { actorId: 'w-hyg', id: 'note-unpinned', content: 'Unpinned note still in view' },
      });
      await client.request({
        op: 'note.pin',
        actorId: 'root',
        noteId: 'note-unpinned',
        scope: 'actor:w-hyg',
        topic: 'temp-pin',
      });
      await client.request({
        op: 'note.unpin',
        actorId: 'root',
        noteId: 'note-unpinned',
        reason: 'no longer global',
      });

      // 4. Normal note, issue-prefixed note/entry, and raw undrained inbox message -> all valid keepIds!
      await client.request({
        op: 'note.create',
        note: { actorId: 'w-hyg', id: 'note-valid-1', content: 'Important design decision' },
      });
      await client.request({
        op: 'note.create',
        note: { actorId: 'w-hyg', id: 'issue-I4347-spec', content: 'Issue I4347 spec snapshot' },
      });
      const inboxPosted = await client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-hyg',
          senderId: 'root',
          kind: 'goal',
          payload: { text: 'Implement deterministic I4347 fixes' },
        },
      });
      const inboxId = `inbox:w-hyg:${inboxPosted.inboxSeq}`;

      // 5. Round 1 compact produces old kind='compact' handoff `cmp-old-1`
      const r1 = await client.request<{
        keptIds: string[];
        filteredKeepIds: string[];
        filteredKeepCount: number;
        compactNoteId: string;
      }>({
        op: 'compact.commit',
        compact: {
          actorId: 'w-hyg',
          keepIds: ['note-valid-1', 'issue-I4347-spec', 'note-unpinned', inboxId],
          notes: [{ id: 'cmp-old-1', content: 'Round 1 handoff', sources: ['note-syspin-attached'] }],
        },
      });
      assert.equal(r1.compactNoteId, 'cmp-old-1');
      assert.deepEqual(r1.keptIds, ['note-unpinned', 'note-valid-1', 'issue-I4347-spec', inboxId]);
      assert.deepEqual(r1.filteredKeepIds, []);
      assert.equal(r1.filteredKeepCount, 0);

      // Re-attach a fresh view-attached systemPin note to verify deactivation + trace pin preservation on Round 2
      await client.request({
        op: 'note.create',
        note: {
          actorId: 'w-hyg',
          id: 'note-syspin-view2',
          content: 'Attached system-pinned note 2',
          systemPin: true,
          scope: 'actor:w-hyg',
          topic: 'view-pin-2',
          attachToView: true,
        },
      });

      // 6. Round 2 accidentally passes old compact note `cmp-old-1`, global `note-syspin-global`,
      //    view-attached `note-syspin-view2`, valid IDs, and one truly missing ID.
      const r2Req = {
        op: 'compact.commit' as const,
        compact: {
          actorId: 'w-hyg',
          idempotencyKey: 'idem-hygiene-r2',
          keepIds: [
            'cmp-old-1',
            'note-syspin-global',
            'note-syspin-view2',
            'note-valid-1',
            'issue-I4347-spec',
            'note-unpinned',
            inboxId,
            'missing-999',
          ],
          notes: [{ id: 'cmp-new-2', content: 'Round 2 clean handoff', sources: ['cmp-old-1'] }],
        },
      };
      const r2 = await client.request<{
        keptIds: string[];
        keptCount: number;
        missingKeepIds: string[];
        filteredKeepIds: string[];
        filteredKeepCount: number;
        filteredKeepReasons?: Record<string, string>;
        deactivatedCount: number;
        compactNoteId: string;
        seq: number;
      }>(r2Req);

      assert.deepEqual(r2.keptIds, ['note-unpinned', 'note-valid-1', 'issue-I4347-spec', inboxId]);
      assert.equal(r2.keptCount, 4);
      assert.deepEqual(r2.filteredKeepIds, ['cmp-old-1', 'note-syspin-global', 'note-syspin-view2']);
      assert.equal(r2.filteredKeepCount, 3);
      assert.deepEqual(r2.filteredKeepReasons, {
        'cmp-old-1': 'compact',
        'note-syspin-global': 'system_pin',
        'note-syspin-view2': 'system_pin',
      });
      assert.deepEqual(
        r2.missingKeepIds,
        ['missing-999'],
        'filtered IDs must NOT be falsely reported as missingKeepIds',
      );
      assert.equal(r2.deactivatedCount, 2, 'cmp-old-1 and note-syspin-view2 must be deactivated from view_entries');

      // Verify active view_entries has NO old compact handoff and NO systemPin note
      const active2 = db.raw
        .prepare(`SELECT entry_id, entry_kind FROM view_entries WHERE actor_id = 'w-hyg' AND active = 1 ORDER BY position ASC`)
        .all() as Array<{ entry_id: string; entry_kind: string }>;
      assert.deepEqual(
        active2.map((r) => r.entry_id),
        ['note-unpinned', 'note-valid-1', 'issue-I4347-spec', inboxId, 'cmp-new-2'],
      );

      // Verify trace pin hygiene: cmp-old-1 unpinned, while systemPin notes remain pinned!
      const traces = Object.fromEntries(
        (db.raw.prepare(`SELECT id, pinned FROM trace_index`).all() as Array<{ id: string; pinned: number }>)
          .map((row) => [row.id, row.pinned]),
      );
      assert.equal(traces['cmp-old-1'], 0, 'old compact note trace must be unpinned once deactivated');
      assert.equal(traces['note-syspin-global'], 1, 'global systemPin trace must remain pinned');
      assert.equal(traces['note-syspin-view2'], 1, 'view-attached systemPin trace must remain pinned even after view deactivation');
      assert.equal(traces['note-valid-1'], 1);

      // Verify idempotency replay preserves filteredKeepIds, filteredKeepCount, and filteredKeepReasons
      const r2Replay = await client.request<typeof r2 & { idempotent?: boolean }>(r2Req);
      assert.equal(r2Replay.idempotent, true);
      assert.deepEqual(r2Replay.filteredKeepIds, ['cmp-old-1', 'note-syspin-global', 'note-syspin-view2']);
      assert.equal(r2Replay.filteredKeepCount, 3);
      assert.deepEqual(r2Replay.filteredKeepReasons, {
        'cmp-old-1': 'compact',
        'note-syspin-global': 'system_pin',
        'note-syspin-view2': 'system_pin',
      });
      assert.deepEqual(r2Replay.keptIds, r2.keptIds);
      assert.deepEqual(r2Replay.missingKeepIds, ['missing-999']);

      // Verify passing an already-deactivated (inactive) old compact note is still filtered (not missing)
      const r3 = await client.request<{
        keptIds: string[];
        missingKeepIds: string[];
        filteredKeepIds: string[];
        filteredKeepCount: number;
        filteredKeepReasons?: Record<string, string>;
      }>({
        op: 'compact.commit',
        compact: {
          actorId: 'w-hyg',
          keepIds: ['cmp-old-1', 'cmp-new-2', 'note-valid-1'],
          notes: [{ id: 'cmp-new-3', content: 'Round 3 handoff', sources: ['cmp-new-2'] }],
        },
      });
      assert.deepEqual(r3.keptIds, ['note-valid-1']);
      assert.deepEqual(r3.filteredKeepIds, ['cmp-old-1', 'cmp-new-2']);
      assert.equal(r3.filteredKeepCount, 2);
      assert.deepEqual(r3.filteredKeepReasons, {
        'cmp-old-1': 'compact',
        'cmp-new-2': 'compact',
      });
      assert.deepEqual(r3.missingKeepIds, []);
    } finally {
      await client.close();
      await server.close();
      db.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
