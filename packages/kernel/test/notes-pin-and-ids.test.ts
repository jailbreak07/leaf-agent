import { searchHits } from './search-hits.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ReadOnlyLocalStore,
  ReadOnlyStoreContext,
  resolveCatEntry,
  SearchReadOnlyQueries,
} from '../../store/src/index.ts';
import {
  buildActorScopes,
  KernelClient,
  KernelServer,
  listPinnedNotesByScopes,
  listPinnedNotesForActor,
  openKernelDb,
  putTrace,
  type WakeupEvent,
} from '../src/index.ts';
import { allocateNextNoteId, normalizeNoteLookupId } from '../src/protocol/handlers/note-pin.ts';
import { makeTmpDir, startTestKernel } from './helpers.ts';

function isInvalidArgument(err: unknown): boolean {
  return err instanceof Error && (err as { code?: string }).code === 'INVALID_ARGUMENT';
}

describe('Notes & Pins: governance, scope normalization/validation, and legacy memories', () => {
  it('enforces who-pins-unpins governance, subtree+exclude scopes, and legacy memories compatibility', async () => {
    const k = await startTestKernel({ prefix: 'leaf-note-pin-gov-' });

    try {
      await k.client.request({ op: 'actor.upsert', actor: { id: 'root', kind: 'root', name: 'Master', status: 'idle' } });
      const nowSeed = Date.now();
      const insertLegacyProject = k.db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, 'worker', ?, 'root', ?, 'idle', ?)`,
      );
      insertLegacyProject.run('proj-a', 'A', 'proj-a', nowSeed);
      insertLegacyProject.run('proj-b', 'B', 'proj-b', nowSeed);
      await k.client.request({ op: 'actor.upsert', actor: { id: 'worker-a1', kind: 'worker', name: 'WA1', parentId: 'proj-a', projectId: 'proj-a', status: 'idle' } });
      await k.client.request({ op: 'actor.upsert', actor: { id: 'worker-a2', kind: 'worker', name: 'WA2', parentId: 'proj-a', projectId: 'proj-a', status: 'idle' } });
      await k.client.request({ op: 'actor.upsert', actor: { id: 'grandchild-a1', kind: 'worker', name: 'GCA1', parentId: 'worker-a1', projectId: 'proj-a', status: 'idle' } });
      await k.client.request({ op: 'actor.upsert', actor: { id: 'grandchild-a2', kind: 'worker', name: 'GCA2', parentId: 'worker-a2', projectId: 'proj-a', status: 'idle' } });
      await k.client.request({ op: 'actor.upsert', actor: { id: 'dream-root-c3', kind: 'worker', name: 'dream-root-c3', parentId: 'root', status: 'idle' } });
      await k.client.request({
        op: 'inbox.post',
        message: { targetActorId: 'dream-root-c3', senderId: 'root', kind: 'dream', payload: { dream: true, sourceActorId: 'root' } },
      });
      await k.client.request({ op: 'actor.upsert', actor: { id: 'dream-proj-a-c3', kind: 'worker', name: 'dream-proj-a-c3', parentId: 'proj-a', projectId: 'proj-a', status: 'idle' } });
      await k.client.request({
        op: 'inbox.post',
        message: { targetActorId: 'dream-proj-a-c3', senderId: 'proj-a', kind: 'dream', payload: { dream: true, sourceActorId: 'proj-a' } },
      });
      await k.client.request({ op: 'actor.upsert', actor: { id: 'dream-unverified-c3', kind: 'worker', name: 'dream-unverified-c3', parentId: 'root', status: 'idle' } });

      const subtreeScope = JSON.stringify([{ subtree: ['proj-a'], exclude: ['worker-a2'] }]);
      await assert.rejects(
        () => k.client.request({
          op: 'note.create',
          note: { actorId: 'proj-a', content: 'Legacy project subtree pin denied', systemPin: true, scope: subtreeScope },
        }),
        /FORBIDDEN|Forbidden/i,
      );

      const pinnedNote = await k.client.request<{ id: string; position: number; systemPin: boolean }>({
        op: 'note.create',
        note: {
          id: 'note-subtree-1',
          actorId: 'root',
          content: 'Always run ratchets before committing.',
          systemPin: true,
          scope: subtreeScope,
          topic: 'Ratchets Rule',
        },
      });
      assert.equal(pinnedNote.systemPin, true);
      assert.equal(pinnedNote.position, -1, 'systemPin notes must default attachToView=false');

      const traceRow = k.db.raw.prepare(`SELECT pinned, expires_at FROM trace_index WHERE id = ?`).get('note-subtree-1') as { pinned: number; expires_at: number | null };
      assert.equal(traceRow.pinned, 1);
      assert.equal(traceRow.expires_at, null);

      const forProjA = listPinnedNotesForActor(k.db.raw, { id: 'proj-a', kind: 'project', parentId: 'root', projectId: 'proj-a' });
      const forWA1 = listPinnedNotesForActor(k.db.raw, { id: 'worker-a1', kind: 'worker', parentId: 'proj-a', projectId: 'proj-a' });
      const forGCA1 = listPinnedNotesForActor(k.db.raw, { id: 'grandchild-a1', kind: 'worker', parentId: 'worker-a1', projectId: 'proj-a' });
      const forWA2 = listPinnedNotesForActor(k.db.raw, { id: 'worker-a2', kind: 'worker', parentId: 'proj-a', projectId: 'proj-a' });
      const forGCA2 = listPinnedNotesForActor(k.db.raw, { id: 'grandchild-a2', kind: 'worker', parentId: 'worker-a2', projectId: 'proj-a' });
      const forProjB = listPinnedNotesForActor(k.db.raw, { id: 'proj-b', kind: 'project', parentId: 'root', projectId: 'proj-b' });

      assert.deepEqual(forProjA.map((n) => n.id), ['note-subtree-1']);
      assert.deepEqual(forWA1.map((n) => n.id), ['note-subtree-1']);
      assert.deepEqual(forGCA1.map((n) => n.id), ['note-subtree-1']);
      assert.deepEqual(forWA2.map((n) => n.id), []);
      assert.deepEqual(forGCA2.map((n) => n.id), []);
      assert.deepEqual(forProjB.map((n) => n.id), []);

      await assert.rejects(
        () => k.client.request({ op: 'note.unpin', noteId: 'note-subtree-1', actorId: 'proj-b' }),
        /FORBIDDEN|Forbidden/i,
      );
      await assert.rejects(
        () => k.client.request({ op: 'note.unpin', noteId: 'note-subtree-1', actorId: 'proj-b', reason: 'dream' }),
        /FORBIDDEN|Forbidden/i,
      );
      await assert.rejects(
        () => k.client.request({ op: 'note.pin', noteId: 'note-subtree-1', actorId: 'worker-a1', scope: 'actor:worker-a1' }),
        /FORBIDDEN|Forbidden/i,
      );
      await assert.rejects(
        () => k.client.request({
          op: 'note.create',
          note: { actorId: 'worker-a1', content: 'prompt injection', systemPin: true, scope: 'global' },
        }),
        /FORBIDDEN|Forbidden/i,
      );
      await assert.rejects(
        () => k.client.request({
          op: 'note.create',
          note: { actorId: 'worker-a1', content: 'prompt injection', systemPin: true, scope: 'project:proj-a' },
        }),
        /FORBIDDEN|Forbidden/i,
      );

      await k.client.request({
        op: 'note.create',
        note: { id: 'note-root-policy', actorId: 'root', content: 'Root policy', systemPin: true, scope: 'global' },
      });
      await assert.rejects(
        () => k.client.request({ op: 'note.unpin', noteId: 'note-root-policy', actorId: 'dream-proj-a-c3', reason: 'dream' }),
        /FORBIDDEN|Forbidden/i,
      );
      await assert.rejects(
        () => k.client.request({
          op: 'note.create',
          note: { actorId: 'dream-proj-a-c3', content: 'Escape attempt', systemPin: true, scope: 'global' },
        }),
        /FORBIDDEN|Forbidden/i,
      );
      await assert.rejects(
        () => k.client.request({ op: 'note.unpin', noteId: 'note-subtree-1', actorId: 'dream-spoofed-c3', reason: 'dream' }),
        /FORBIDDEN|Forbidden/i,
      );
      await assert.rejects(
        () => k.client.request({ op: 'note.unpin', noteId: 'note-subtree-1', actorId: 'dream-unverified-c3', reason: 'dream' }),
        /FORBIDDEN|Forbidden/i,
      );
      await assert.rejects(
        () => k.client.request({
          op: 'note.create',
          note: { actorId: 'dream-unverified-c3', content: 'Forged dream pin', systemPin: true, scope: 'project:proj-a' },
        }),
        /FORBIDDEN|Forbidden/i,
      );

      await assert.rejects(
        () => k.client.request({
          op: 'note.create',
          note: {
            id: 'note-dream-proj-a',
            actorId: 'dream-proj-a-c3',
            content: 'Legacy project dream pin denied',
            systemPin: true,
            scope: 'project:proj-a',
          },
        }),
        /FORBIDDEN|Forbidden/i,
      );
      await assert.rejects(
        () => k.client.request({ op: 'note.unpin', noteId: 'note-subtree-1', actorId: 'dream-proj-a-c3', reason: 'dream' }),
        /FORBIDDEN|Forbidden/i,
      );

      const dreamPin = await k.client.request<{ id: string; systemPin: boolean }>({
        op: 'note.create',
        note: {
          id: 'note-dream-root-a',
          actorId: 'dream-root-c3',
          content: 'Distilled root invariant',
          systemPin: true,
          scope: 'project:proj-a',
        },
      });
      assert.equal(dreamPin.systemPin, true);
      const dreamUnpin = await k.client.request<{ unpinned: boolean; source: string }>({
        op: 'note.unpin',
        noteId: 'note-subtree-1',
        actorId: 'dream-root-c3',
        reason: 'dream',
      });
      assert.equal(dreamUnpin.unpinned, true);
      assert.equal(dreamUnpin.source, 'note');
      await assert.rejects(
        () => k.client.request({ op: 'note.unpin', noteId: 'note-dream-root-a', actorId: 'proj-a' }),
        /FORBIDDEN|Forbidden|PERMISSION_DENIED/i,
      );
      await k.client.request({ op: 'note.unpin', noteId: 'note-dream-root-a', actorId: 'root' });
      await k.client.request({ op: 'note.unpin', noteId: 'note-root-policy', actorId: 'root' });
      assert.equal(listPinnedNotesForActor(k.db.raw, { id: 'proj-a', kind: 'project', parentId: 'root', projectId: 'proj-a' }).length, 0);

      const legacyNote = {
        id: 'note-promoted', actorId: 'proj-a', content: 'Promoted durable note', attachToView: true, pinned: true,
      };
      await k.client.request({ op: 'note.create', note: legacyNote });
      assert.equal(k.db.raw.prepare("SELECT pinned FROM trace_index WHERE id = 'note-promoted'").get()?.pinned, 0);
      await k.client.request({
        op: 'note.pin',
        noteId: 'note-promoted',
        actorId: 'proj-a',
        scope: 'actor:proj-a',
      });
      await k.client.request({
        op: 'compact.commit',
        compact: { actorId: 'proj-a', skipDream: true, notes: [{ content: 'Compact after promotion', sources: ['note-promoted'] }] },
      });
      const promotedTrace = k.db.raw.prepare(`SELECT pinned, expires_at FROM trace_index WHERE id = ?`).get('note-promoted') as { pinned: number; expires_at: number | null };
      assert.equal(promotedTrace.pinned, 1, 'promoted system-pinned note trace must stay pinned after compact');
      await k.client.request({ op: 'note.unpin', noteId: 'note-promoted', actorId: 'proj-a' });

      await k.client.request({
        op: 'note.create',
        note: { id: 'note-w1', actorId: 'worker-a1', content: 'Worker local invariant' },
      });
      await k.client.request({
        op: 'note.pin',
        noteId: 'note-w1',
        actorId: 'worker-a1',
        scope: 'actor:worker-a1',
        topic: 'Local',
      });
      await assert.rejects(
        () => k.client.request({ op: 'note.unpin', noteId: 'note-w1', actorId: 'worker-a2' }),
        /FORBIDDEN|Forbidden/i,
      );
      await assert.rejects(
        () => k.client.request({ op: 'note.unpin', noteId: 'note-w1', actorId: 'proj-a' }),
        /FORBIDDEN|Forbidden|PERMISSION_DENIED/i,
      );
      const ancUnpin = await k.client.request<{ unpinned: boolean }>({
        op: 'note.unpin',
        noteId: 'note-w1',
        actorId: 'root',
      });
      assert.equal(ancUnpin.unpinned, true);

      await k.client.request({
        op: 'note.create',
        note: {
          id: 'pin-global-1',
          actorId: 'root',
          systemPin: true,
          scope: 'global',
          topic: 'Global Rule',
          content: 'Global pinned rule',
        },
      });
      await k.client.request({
        op: 'note.create',
        note: {
          id: 'pin-proj-a',
          actorId: 'root',
          systemPin: true,
          scope: 'project:proj-a',
          topic: 'ProjA Rule',
          content: 'ProjA only',
        },
      });
      const combined = listPinnedNotesForActor(k.db.raw, { id: 'proj-a', kind: 'project', parentId: 'root', projectId: 'proj-a' });
      assert.equal(combined.length, 2);

      await assert.rejects(
        () => k.client.request({ op: 'note.unpin', noteId: 'pin-global-1', actorId: 'worker-a1' }),
        /FORBIDDEN|Forbidden/i,
      );
      await assert.rejects(
        () => k.client.request({ op: 'note.unpin', noteId: 'pin-global-1', actorId: 'proj-a' }),
        /FORBIDDEN|Forbidden|PERMISSION_DENIED/i,
      );
      await assert.rejects(
        () => k.client.request({ op: 'note.unpin', noteId: 'pin-proj-a', actorId: 'proj-a' }),
        /FORBIDDEN|Forbidden|PERMISSION_DENIED/i,
      );
      const projPinUnpin = await k.client.request<{ unpinned: boolean; source: string }>({
        op: 'note.unpin',
        noteId: 'pin-proj-a',
        actorId: 'root',
      });
      assert.equal(projPinUnpin.unpinned, true);
      assert.equal(projPinUnpin.source, 'note');
      const rootPinUnpin = await k.client.request<{ unpinned: boolean; source: string }>({
        op: 'note.unpin',
        noteId: 'pin-global-1',
        actorId: 'root',
      });
      assert.equal(rootPinUnpin.unpinned, true);
      assert.equal(rootPinUnpin.source, 'note');
    } finally {
      await k.cleanup();
    }
  });

  it('normalizes single-object scope for root/project callers, exposes immediately via listPinnedNotesByScopes, and rejects invalid scopes with INVALID_ARGUMENT', async () => {
    const k = await startTestKernel({ prefix: 'leaf-note-scope-val-' });

    try {
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      });
      const nowSeed = Date.now();
      const insertLegacyProject = k.db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, 'worker', ?, 'agent1', ?, 'idle', ?)`,
      );
      insertLegacyProject.run('agent208', 'ProjMain', 'agent208', nowSeed);
      insertLegacyProject.run('proj-other', 'ProjOther', 'proj-other', nowSeed);
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'worker-1', kind: 'worker', name: 'W1', parentId: 'agent208', projectId: 'agent208', status: 'idle' },
      });
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'dream-agent1-c4', kind: 'worker', name: 'DreamRoot', parentId: 'agent1', status: 'idle' },
      });
      await k.client.request({
        op: 'inbox.post',
        message: { targetActorId: 'dream-agent1-c4', senderId: 'agent1', kind: 'dream', payload: { dream: true, sourceActorId: 'agent1' } },
      });
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'dream-proj-c4', kind: 'worker', name: 'DreamProj', parentId: 'agent208', projectId: 'agent208', status: 'idle' },
      });
      await k.client.request({
        op: 'inbox.post',
        message: { targetActorId: 'dream-proj-c4', senderId: 'agent208', kind: 'dream', payload: { dream: true, sourceActorId: 'agent208' } },
      });

      const rootCreate = await k.client.request<{ id: string; scope: string; systemPin: boolean }>({
        op: 'note.create',
        note: {
          id: 'note-root-obj',
          actorId: 'agent1',
          content: 'Cross-role invariant from root',
          systemPin: true,
          scope: '{"roles":["project","root"]}',
        },
      });
      assert.equal(rootCreate.systemPin, true);
      assert.equal(rootCreate.scope, '[{"roles":["project","root"]}]');

      const storedMetaRow = k.db.raw
        .prepare(`SELECT meta FROM messages_meta WHERE id = ?`)
        .get('note-root-obj') as { meta: string };
      assert.equal(JSON.parse(storedMetaRow.meta).scope, '[{"roles":["project","root"]}]');

      const projScopes = buildActorScopes({ id: 'agent208', kind: 'project', parentId: 'agent1', projectId: 'agent208' });
      const rootScopes = buildActorScopes({ id: 'agent1', kind: 'root' });
      const workerScopes = buildActorScopes({ id: 'worker-1', kind: 'worker', parentId: 'agent208', projectId: 'agent208' });

      assert.deepEqual(
        listPinnedNotesByScopes(k.db.raw, projScopes, 50, { actorId: 'agent208', projectId: 'agent208' }).map((n) => n.id),
        ['note-root-obj'],
      );
      assert.deepEqual(
        listPinnedNotesByScopes(k.db.raw, rootScopes, 50, { actorId: 'agent1' }).map((n) => n.id),
        ['note-root-obj'],
      );
      assert.deepEqual(
        listPinnedNotesByScopes(k.db.raw, workerScopes, 50, { actorId: 'worker-1', projectId: 'agent208' }).map((n) => n.id),
        [],
      );

      await k.client.request({
        op: 'note.create',
        note: { id: 'note-promote-obj', actorId: 'agent208', content: 'Promoted project rule' },
      });
      await assert.rejects(
        () =>
          k.client.request({
            op: 'note.pin',
            noteId: 'note-promote-obj',
            actorId: 'agent208',
            scope: '{"subtree":["agent208"]}',
          }),
        /FORBIDDEN|Forbidden/i,
      );
      const pinRes = await k.client.request<{ id: string; scope: string }>({
        op: 'note.pin',
        noteId: 'note-promote-obj',
        actorId: 'agent1',
        scope: '{"subtree":["agent208"]}',
      });
      assert.equal(pinRes.scope, '[{"subtree":["agent208"]}]');

      const badScopes = [
        '{bad:1}',
        '{"bad":1}',
        '[{"roles":["project"]',
        '{}',
        '[]',
        '{"roles":[]}',
        '{"exclude":["worker-1"]}',
        'unknown:agent1',
        'hello world',
        'globall',
        'projcts',
        'constructor',
        'toString',
        'prototype',
        'valueOf',
        'hasOwnProperty',
        '',
      ];
      for (const badScope of badScopes) {
        await assert.rejects(
          () =>
            k.client.request({
              op: 'note.create',
              note: { actorId: 'agent1', content: 'bad', systemPin: true, scope: badScope },
            }),
          isInvalidArgument,
          `root note.create must reject ${JSON.stringify(badScope)} with INVALID_ARGUMENT`,
        );
        await assert.rejects(
          () =>
            k.client.request({
              op: 'note.pin',
              noteId: 'note-promote-obj',
              actorId: 'agent1',
              scope: badScope,
            }),
          isInvalidArgument,
          `root note.pin must reject ${JSON.stringify(badScope)} with INVALID_ARGUMENT`,
        );
      }

      const rootDreamPin = await k.client.request<{ id: string; scope: string }>({
        op: 'note.create',
        note: {
          id: 'note-dream-root',
          actorId: 'dream-agent1-c4',
          content: 'Root dream distilled rule',
          systemPin: true,
          scope: '{"roles":["project","root"]}',
        },
      });
      assert.equal(rootDreamPin.scope, '[{"roles":["project","root"]}]');

      for (const forbiddenScope of ['{"subtree":["agent208"]}', '{"roles":["project"]}', 'global', 'project:proj-other', 'worker']) {
        await assert.rejects(
          () =>
            k.client.request({
              op: 'note.create',
              note: {
                actorId: 'dream-proj-c4',
                content: 'Escape attempt',
                systemPin: true,
                scope: forbiddenScope,
              },
            }),
          /FORBIDDEN|Forbidden/i,
          `legacy project Dream worker must be rejected for scope ${forbiddenScope}`,
        );
      }
    } finally {
      await k.cleanup();
    }
  });
});

describe('Numeric Note IDs: sequential allocation, hex migration, and alias/legacyId resolution', () => {
  it('allocates sequential note1..noteN across note.create and compact.commit, skips collisions, and preserves explicit IDs', async () => {
    const k = await startTestKernel({ prefix: 'leaf-note-alloc-' });

    try {
      await k.client.request({
        op: 'actor.upsert',
        actor: { id: 'proj-alpha', kind: 'root', name: 'Alpha', status: 'idle' },
      });

      const now = Date.now();
      k.db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES ('note2', 'proj-alpha', NULL, 'system', 'note', 'Pre-existing note2', NULL, 5, 0, ?, '{}')`,
        )
        .run(now);
      putTrace(k.db, k.tracesDir, 'note4', 'Pre-existing trace4', { pinned: true, now });

      const c1 = await k.client.request<{ id: string }>({
        op: 'note.create',
        note: { actorId: 'proj-alpha', content: 'First auto note' },
      });
      assert.equal(c1.id, 'note1');

      const c2 = await k.client.request<{ id: string }>({
        op: 'note.create',
        note: { actorId: 'proj-alpha', content: 'Second auto note' },
      });
      assert.equal(c2.id, 'note3');

      const cmp = await k.client.request<{ noteIds: string[]; compactNoteId: string }>({
        op: 'compact.commit',
        compact: {
          actorId: 'proj-alpha',
          notes: [
            { content: 'Intermediate compact note', sources: ['note1'] },
            { content: 'Final compact handoff', sources: ['note1', 'note3'] },
          ],
        },
      });
      assert.deepEqual(cmp.noteIds, ['note5', 'note6']);
      assert.equal(cmp.compactNoteId, 'note6');

      const custom = await k.client.request<{ id: string }>({
        op: 'note.create',
        note: { id: 'note-42', actorId: 'proj-alpha', content: 'Custom explicit ID' },
      });
      assert.equal(custom.id, 'note-42');

      const c3 = await k.client.request<{ id: string }>({
        op: 'note.create',
        note: { actorId: 'proj-alpha', content: 'Next auto note after explicit' },
      });
      assert.equal(c3.id, 'note7');

      const metaRow = k.db.raw
        .prepare(`SELECT val FROM kernel_meta WHERE key = 'next_note_num'`)
        .get() as { val: string };
      assert.equal(metaRow.val, '8');
      assert.equal(allocateNextNoteId(k.db.raw), 'note8');
    } finally {
      await k.cleanup();
    }
  });

});

describe('retired memory.set / memory.delete RPC removal', () => {
  it('omits memories table on fresh DBs and rejects memory.set / memory.delete as unknown ops', async () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    const sock = path.join(dir, 'kernel.sock');
    const server = new KernelServer(db, {
      socketPath: sock,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const client = new KernelClient(sock);

    await server.start();
    await client.connect();
    try {
      assert.equal(
        db.raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories'`).get(),
        undefined,
      );
      await assert.rejects(
        () =>
          client.request({
            op: 'memory.set',
            memory: { id: 'mem-1', scope: 'global', topic: 'retired', content: 'retired' },
            actorId: 'root',
          } as never),
        /Unknown op: memory\.set/,
      );
      await assert.rejects(
        () =>
          client.request({
            op: 'memory.delete',
            memoryId: 'mem-1',
            actorId: 'root',
          } as never),
        /Unknown op: memory\.delete/,
      );
    } finally {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
