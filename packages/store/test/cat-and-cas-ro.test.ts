import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import {
  CAS_CODEC,
  EXPIRED_TOOL_PLACEHOLDER,
  ReadOnlyLocalStore,
  ReadOnlyStoreContext,
  SHA256_HEX_RE,
  SearchReadOnlyQueries,
  canActorReadInboxActors,
  canActorReadInboxRow,
  canActorReadMemoryScope,
  collectVisibleInboxActorIds,
  extractInboxPayloadBody,
  getTraceBlobPath,
  isValidTraceCodec,
  isValidTraceSha256,
  listTraceTurnsPage,
  readTrace,
  readTraceBlob,
  readTraceText,
  resolveActorVisibilityScope,
  resolveCatEntry,
  resolveMetaSteps,
  traceFilePath,
  withReadOnlyDb,
} from '../src/index.ts';
import { createFullStoreFixture, writeZstTrace } from './helpers/db.ts';
import { useTempDirs } from './helpers/tmp.ts';

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function writeCasBlob(
  tracesDir: string,
  text: string,
  codec: 'raw' | 'zstd' = 'raw',
): { sha256: string; bytes: number; compressedBytes: number } {
  const raw = Buffer.from(text, 'utf8');
  const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
  const out = codec === 'zstd' ? zstdCompressSync(raw) : raw;
  const fp = traceFilePath(tracesDir, sha256, codec);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, out);
  return { sha256, bytes: raw.byteLength, compressedBytes: out.byteLength };
}

function openCatCasFixture(
  makeStoreEnv: (prefix?: string) => { dir: string; dbPath: string; tracesDir: string },
  prefix: string,
): { dir: string; dbPath: string; tracesDir: string; rw: DatabaseSync } {
  return createFullStoreFixture(prefix, { env: makeStoreEnv(prefix) });
}

describe('resolveCatEntry inbox:<seq>, extractInboxPayloadBody & strict RBAC', () => {
  const { makeStoreEnv } = useTempDirs('leaf-cat-cas-');

  function makeDb() {
    const { dbPath, tracesDir, rw } = openCatCasFixture(makeStoreEnv, 'leaf-i3583-store-');

    const insertActor = rw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status) VALUES (?, ?, ?, ?, ?, 'idle')`,
    );
    insertActor.run('agent1', 'root', 'Root', null, null);
    insertActor.run('proj1', 'worker', 'Project One', 'agent1', 'proj1');
    insertActor.run('proj2', 'worker', 'Project Two', 'agent1', 'proj2');
    insertActor.run('w1', 'worker', 'Worker One', 'proj1', 'proj1');
    insertActor.run('w1-child', 'worker', 'Worker One Child', 'w1', 'proj1');
    insertActor.run('w2', 'worker', 'Worker Two', 'proj1', 'proj1');
    insertActor.run('w-proj2', 'worker', 'Project Two Worker', 'proj2', 'proj2');

    const now = 1_700_000_000_000;
    const longBody = [
      'Line 1: Owner 82428 directive with full untruncated context exceeding seventy-two characters easily.',
      'Line 2: Pillar #2 first-class inbox read CLI must never truncate $.body payloads.',
      'Line 3: Final verification line.',
    ].join('\n');

    const insertInbox = rw.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertInbox.run('w1', 'user', 'message', 'I3583', JSON.stringify({ body: longBody }), now, null, now + 1000, now);
    insertInbox.run('w1', 'proj1', 'issue_say', 'I3583', JSON.stringify({ text: 'issue say text body' }), now, null, null, now + 10);
    insertInbox.run('w1-child', 'w1', 'delegate', null, JSON.stringify({ cli: 'agy', goal: 'implement sub-task' }), now, null, null, now + 20);
    insertInbox.run('w2', 'agent1', 'worker_completed', null, JSON.stringify({ message: 'secret w2 completion payload' }), now, null, now + 2000, now + 30);
    insertInbox.run('w1', 'w2', 'message', null, 'plain text without json wrapper', now, null, null, now + 40);
    insertInbox.run('agent1', 'user', 'message', null, JSON.stringify({ body: 'PRIVATE_ROOT_OWNER_SECRET' }), now, null, now + 3000, now + 50);
    insertInbox.run('proj2', 'user', 'message', null, JSON.stringify({ body: 'PRIVATE_PROJ2_SECRET' }), now, null, now + 4000, now + 60);
    insertInbox.run('w-proj2', 'proj2', 'delegate', null, JSON.stringify({ goal: 'PRIVATE_PROJ2_WORKER_GOAL' }), now, null, null, now + 70);

    const rootMatText = 'MATERIALIZED_ROOT_OWNER_SECRET';
    const rootBlob = writeCasBlob(tracesDir, rootMatText, 'raw');
    rw.prepare(
      `INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned)
       VALUES (?, ?, ?, ?, 'raw', ?, NULL, 1)`,
    ).run('inbox:agent1:6', rootBlob.sha256, rootBlob.bytes, rootBlob.compressedBytes, now);
    rw.prepare(
      `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
       VALUES (?, 'agent1', 'user', 'input', 'root secret', 'inbox:agent1:6', ?, ?)`,
    ).run('inbox:agent1:6', now, JSON.stringify({ content: rootMatText }));

    rw.prepare(
      `INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned)
       VALUES (?, ?, ?, ?, 'raw', ?, NULL, 1)`,
    ).run('inbox:agent1:998', rootBlob.sha256, rootBlob.bytes, rootBlob.compressedBytes, now);
    rw.prepare(
      `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
       VALUES ('inbox:agent1:998', 'agent1', 'user', 'input', 'pruned cas root secret', 'inbox:agent1:998', ?, ?)`,
    ).run(now, JSON.stringify({ content: rootMatText }));

    rw.prepare(
      `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
       VALUES ('inbox:agent1:999', 'agent1', 'user', 'input', 'pruned root secret', NULL, ?, ?)`,
    ).run(now, JSON.stringify({ content: 'PRUNED_INBOX_ROOT_SECRET' }));

    rw.close();
    return { dbPath, tracesDir, now, longBody };
  }

  it('extractInboxPayloadBody follows priority body -> text -> goal -> message -> rawPayload', () => {
    assert.equal(
      extractInboxPayloadBody(JSON.stringify({ body: 'B', text: 'T', goal: 'G', message: 'M' })),
      'B',
    );
    assert.equal(
      extractInboxPayloadBody(JSON.stringify({ text: 'T', goal: 'G', message: 'M' })),
      'T',
    );
    assert.equal(
      extractInboxPayloadBody(JSON.stringify({ goal: 'G', message: 'M' })),
      'G',
    );
    assert.equal(
      extractInboxPayloadBody(JSON.stringify({ message: 'M' })),
      'M',
    );
    assert.equal(extractInboxPayloadBody(JSON.stringify('bare json string')), 'bare json string');
    assert.equal(extractInboxPayloadBody('plain non-json text'), 'plain non-json text');
    const fallbackObj = JSON.stringify({ status: 'ok', count: 3 });
    assert.equal(extractInboxPayloadBody(fallbackObj), fallbackObj);
  });

  it('resolveCatEntry supports 2-part inbox:<seq>, 3-part inbox:<actor>:<seq>, and case-insensitive prefix', () => {
    const { dbPath, tracesDir, now, longBody } = makeDb();
    withReadOnlyDb(dbPath, (ro) => {
      const r1 = resolveCatEntry(ro, tracesDir, 'inbox:1', now);
      assert.ok(r1);
      assert.equal(r1.found, true);
      assert.equal(r1.expired, false);
      assert.equal(r1.id, 'inbox:1');
      assert.equal(r1.content, longBody);

      assert.equal(resolveCatEntry(ro, tracesDir, 'INBOX:2', now)?.content, 'issue say text body');
      assert.equal(resolveCatEntry(ro, tracesDir, 'INBOX:w1-child:3', now)?.content, 'implement sub-task');
      assert.equal(resolveCatEntry(ro, tracesDir, 'inbox:4', now)?.content, 'secret w2 completion payload');
      assert.equal(resolveCatEntry(ro, tracesDir, 'inbox:5', now)?.content, 'plain text without json wrapper');

      assert.equal(resolveCatEntry(ro, tracesDir, 'inbox:w1:1', now)?.content, longBody);
      assert.equal(resolveCatEntry(ro, tracesDir, 'inbox:w2:1', now), null);

      assert.equal(resolveCatEntry(ro, tracesDir, 'inbox:99999', now), null);
      assert.equal(resolveCatEntry(ro, tracesDir, 'inbox:0', now), null);
    });
  });

  it('enforces strict RBAC for root, project-subtree, worker-subtree, materialized inbox rows, and blank viewers', () => {
    const { dbPath, tracesDir, now } = makeDb();
    withReadOnlyDb(dbPath, (ro) => {
      for (const badViewer of ['', '   ', 'ghost-actor']) {
        assert.equal(canActorReadInboxRow(ro, badViewer, { target_actor_id: 'w1', sender_id: 'user' }), false);
        assert.equal(collectVisibleInboxActorIds(ro, badViewer)?.size, 0);
        assert.equal(resolveCatEntry(ro, tracesDir, 'inbox:1', now, { viewerActorId: badViewer }), null);
        assert.equal(resolveCatEntry(ro, tracesDir, 'inbox:agent1:6', now, { viewerActorId: badViewer }), null);
        assert.equal(resolveCatEntry(ro, tracesDir, 'inbox:agent1:998', now, { viewerActorId: badViewer }), null);
        assert.equal(resolveCatEntry(ro, tracesDir, 'inbox:agent1:999', now, { viewerActorId: badViewer }), null);
        assert.equal(resolveCatEntry(ro, tracesDir, 'inbox:999', now, { viewerActorId: badViewer }), null);
      }

      for (const registeredViewer of ['agent1', 'proj1', 'w1', 'w2']) {
        assert.equal(collectVisibleInboxActorIds(ro, registeredViewer), null);
        assert.equal(canActorReadInboxActors(ro, registeredViewer, ['agent1']), true);
        assert.equal(canActorReadInboxActors(ro, registeredViewer, ['proj2']), true);
        assert.equal(canActorReadInboxActors(ro, registeredViewer, ['w-proj2']), true);
        assert.equal(
          resolveCatEntry(ro, tracesDir, 'inbox:1', now, { viewerActorId: registeredViewer })?.found,
          true,
        );
        assert.equal(
          resolveCatEntry(ro, tracesDir, 'inbox:3', now, { viewerActorId: registeredViewer })?.content,
          'implement sub-task',
        );
        assert.equal(
          resolveCatEntry(ro, tracesDir, 'inbox:4', now, { viewerActorId: registeredViewer })?.content,
          'secret w2 completion payload',
        );
        assert.equal(
          resolveCatEntry(ro, tracesDir, 'inbox:5', now, { viewerActorId: registeredViewer })?.content,
          'plain text without json wrapper',
        );
        assert.equal(
          resolveCatEntry(ro, tracesDir, 'inbox:6', now, { viewerActorId: registeredViewer })?.content,
          'PRIVATE_ROOT_OWNER_SECRET',
        );
        assert.equal(
          resolveCatEntry(ro, tracesDir, 'inbox:agent1:6', now, { viewerActorId: registeredViewer })?.content,
          'PRIVATE_ROOT_OWNER_SECRET',
        );
        assert.equal(
          resolveCatEntry(ro, tracesDir, 'INBOX:agent1:6', now, { viewerActorId: registeredViewer })?.content,
          'PRIVATE_ROOT_OWNER_SECRET',
        );
        assert.equal(
          resolveCatEntry(ro, tracesDir, 'inbox:agent1:998', now, { viewerActorId: registeredViewer })?.content,
          'MATERIALIZED_ROOT_OWNER_SECRET',
        );
        assert.equal(
          resolveCatEntry(ro, tracesDir, 'inbox:998', now, { viewerActorId: registeredViewer })?.content,
          'MATERIALIZED_ROOT_OWNER_SECRET',
        );
        assert.equal(
          resolveCatEntry(ro, tracesDir, 'inbox:agent1:999', now, { viewerActorId: registeredViewer })?.content,
          'PRUNED_INBOX_ROOT_SECRET',
        );
        assert.equal(
          resolveCatEntry(ro, tracesDir, 'inbox:999', now, { viewerActorId: registeredViewer })?.content,
          'PRUNED_INBOX_ROOT_SECRET',
        );
        assert.equal(
          resolveCatEntry(ro, tracesDir, 'inbox:7', now, { viewerActorId: registeredViewer })?.content,
          'PRIVATE_PROJ2_SECRET',
        );
        assert.equal(
          resolveCatEntry(ro, tracesDir, 'inbox:8', now, { viewerActorId: registeredViewer })?.content,
          'PRIVATE_PROJ2_WORKER_GOAL',
        );
      }
    });
  });

  it('keeps canonical unexpanded inbox payload across unconsumed, consumed-with-embeds, pruned, 2-part, 3-part, and timer refs', () => {
    const { dbPath, tracesDir, rw } = openCatCasFixture(makeStoreEnv, 'leaf-inbox-canonical-');
    const now = 1_760_000_000_000;
    rw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status) VALUES ('agent1', 'root', 'Root', NULL, NULL, 'idle')`,
    ).run();

    const rawBody = ['Header line', '![[note1]]', 'Footer line'].join('\n');
    const expandedSummary = [
      'Header line',
      '<embed id="note1" kind="note">',
      ...Array.from({ length: 100 }, (_, i) => `expanded note line ${i + 1}`),
      '</embed>',
      'Footer line',
    ].join('\n');

    const insertInbox = rw.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at)
       VALUES ('agent1', 'user', 'message', NULL, ?, ?, NULL, ?, ?)`,
    );
    const unconsumedSeq = Number(
      insertInbox.run(JSON.stringify({ body: rawBody }), now, null, now).lastInsertRowid,
    );
    const consumedSeq = Number(
      insertInbox.run(JSON.stringify({ body: rawBody }), now, now + 50, now + 10).lastInsertRowid,
    );
    const timerSeq = Number(
      rw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at)
           VALUES ('agent1', 'agent1', 'timer', NULL, ?, ?, 'k-timer', NULL, ?)`,
        )
        .run(JSON.stringify({ body: rawBody }), now + 60_000, now + 20).lastInsertRowid,
    );

    rw.prepare(
      `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
       VALUES (?, 'agent1', 'user', 'user', ?, NULL, ?, ?)`,
    ).run(
      `inbox:agent1:${consumedSeq}`,
      expandedSummary,
      now + 50,
      JSON.stringify({ inboxSeq: consumedSeq, senderId: 'user', inboxKind: 'message', inboxOriginalText: rawBody }),
    );

    // Pruned inbox row (deleted from `inbox`, retained in `messages_meta` with expanded summary + inboxOriginalText)
    const prunedSeq = 777;
    rw.prepare(
      `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
       VALUES (?, 'agent1', 'user', 'user', ?, NULL, ?, ?)`,
    ).run(
      `inbox:agent1:${prunedSeq}`,
      expandedSummary,
      now + 60,
      JSON.stringify({ inboxSeq: prunedSeq, senderId: 'user', inboxKind: 'message', inboxOriginalText: rawBody }),
    );
    rw.close();

    withReadOnlyDb(dbPath, (ro) => {
      for (const ref of [
        `inbox:${unconsumedSeq}`,
        `inbox:agent1:${unconsumedSeq}`,
        `INBOX:agent1:${unconsumedSeq}`,
        `inbox:${consumedSeq}`,
        `inbox:agent1:${consumedSeq}`,
        `INBOX:agent1:${consumedSeq}`,
        `timer:${timerSeq}`,
        `inbox:${timerSeq}`,
        `inbox:agent1:${prunedSeq}`,
        `INBOX:agent1:${prunedSeq}`,
        `inbox:${prunedSeq}`,
      ]) {
        const entry = resolveCatEntry(ro, tracesDir, ref, now, { viewerActorId: 'agent1' });
        assert.ok(entry, `expected ${ref} to resolve`);
        assert.equal(entry.content, rawBody, `${ref} must resolve canonical unexpanded body`);
      }
      // Wrong actor in 3-part ref must still fail closed even when seq exists for agent1
      assert.equal(resolveCatEntry(ro, tracesDir, `inbox:other:${consumedSeq}`, now, { viewerActorId: 'agent1' }), null);
    });
  });
});

describe('resolveCatEntry & ReadOnlyLocalStore inline fallback on missing/expired CAS blob', () => {
  const { makeStoreEnv } = useTempDirs('leaf-i3699-store-');

  function setupFixture() {
    const { dbPath, tracesDir, rw } = openCatCasFixture(makeStoreEnv, 'leaf-i3699-store-');
    const now = 1_750_000_000_000;

    const insertTrace = rw.prepare(
      `INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned)
       VALUES (?, ?, ?, ?, 'zstd', ?, ?, ?)`,
    );
    const insertMsg = rw.prepare(
      `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
       VALUES (?, 'root', ?, ?, ?, ?, ?, ?)`,
    );

    insertTrace.run('note114', sha256Hex('note114'), 200, 100, now, null, 1);
    insertMsg.run(
      'note114',
      'assistant',
      'note',
      'Short summary 114',
      'note114',
      now,
      JSON.stringify({
        systemPin: true,
        content: 'Full inline content for note114\nLine 2 of note114',
      }),
    );

    insertTrace.run('note139', sha256Hex('note139'), 120, 60, now - 10_000, now - 1_000, 0);
    insertMsg.run(
      'note139',
      'assistant',
      'note',
      'Fallback summary for note139 when meta.content is absent',
      'note139',
      now,
      JSON.stringify({ systemPin: true }),
    );

    insertTrace.run('note-a1b2c3d4', sha256Hex('note-a1b2c3d4'), 300, 150, now, null, 1);
    insertMsg.run(
      'note37',
      'assistant',
      'note',
      'Short summary 37',
      'note-a1b2c3d4',
      now,
      JSON.stringify({
        legacyId: 'note-a1b2c3d4',
        systemPin: true,
        content: 'Full inline content for migrated note37',
      }),
    );

    insertTrace.run('note-expired65', sha256Hex('note-expired65'), 150, 75, now - 5_000, now - 100, 0);
    insertMsg.run(
      'note65',
      'assistant',
      'note',
      'Summary 65',
      'note-expired65',
      now,
      JSON.stringify({
        legacyId: 'note-expired65',
        content: 'Full inline content for expired-trace note65',
      }),
    );

    const liveBlob = writeCasBlob(tracesDir, 'Fresh full CAS blob body for note200', 'zstd');
    insertTrace.run('note200', liveBlob.sha256, liveBlob.bytes, liveBlob.compressedBytes, now, null, 1);
    insertMsg.run(
      'note200',
      'assistant',
      'note',
      'Truncated summary 200',
      'note200',
      now,
      JSON.stringify({ content: 'Inline fallback 200' }),
    );

    insertTrace.run('noteEmpty', sha256Hex('noteEmpty'), 10, 10, now, null, 1);
    insertMsg.run('noteEmpty', 'assistant', 'note', '', 'noteEmpty', now, '{}');

    insertTrace.run('tool42', sha256Hex('tool42'), 400, 120, now, null, 0);
    insertMsg.run(
      'tool42',
      'tool',
      'tool',
      'tool summary must not replace expired placeholder',
      'tool42',
      now,
      JSON.stringify({ content: 'tool meta.content must not replace expired placeholder' }),
    );

    insertTrace.run('tool43', sha256Hex('tool43'), 400, 120, now - 10_000, now - 500, 0);
    insertMsg.run('tool43', 'tool', 'tool', 'expired tool summary', 'tool43', now, '{}');

    insertTrace.run('trace-orphan-missing', sha256Hex('orphan'), 50, 30, now, null, 0);
    insertTrace.run('trace-orphan-expired', sha256Hex('orphan2'), 50, 30, now - 5_000, now - 10, 0);

    rw.close();
    return { dbPath, tracesDir, now };
  }

  it('resolveCatEntry falls back to inline meta.content/summary for non-tool notes (id === trace_id and id !== trace_id)', () => {
    const { dbPath, tracesDir, now } = setupFixture();

    withReadOnlyDb(dbPath, (ro) => {
      assert.deepEqual(resolveCatEntry(ro, tracesDir, 'note114', now), {
        found: true,
        expired: false,
        id: 'note114',
        content: 'Full inline content for note114\nLine 2 of note114',
      });
      assert.deepEqual(resolveCatEntry(ro, tracesDir, '114', now), {
        found: true,
        expired: false,
        id: 'note114',
        content: 'Full inline content for note114\nLine 2 of note114',
      });
      assert.deepEqual(resolveCatEntry(ro, tracesDir, 'note139', now), {
        found: true,
        expired: false,
        id: 'note139',
        content: 'Fallback summary for note139 when meta.content is absent',
      });
      assert.deepEqual(resolveCatEntry(ro, tracesDir, 'note37', now), {
        found: true,
        expired: false,
        id: 'note37',
        content: 'Full inline content for migrated note37',
      });
      assert.deepEqual(resolveCatEntry(ro, tracesDir, 'note-a1b2c3d4', now), {
        found: true,
        expired: false,
        id: 'note37',
        content: 'Full inline content for migrated note37',
      });
      assert.deepEqual(resolveCatEntry(ro, tracesDir, 'note65', now), {
        found: true,
        expired: false,
        id: 'note65',
        content: 'Full inline content for expired-trace note65',
      });
      assert.deepEqual(resolveCatEntry(ro, tracesDir, 'note200', now), {
        found: true,
        expired: false,
        id: 'note200',
        content: 'Fresh full CAS blob body for note200',
      });
    });
  });

  it('resolveCatEntry strictly preserves [output expired] for tool*, empty-inline notes, and orphan traces', () => {
    const { dbPath, tracesDir, now } = setupFixture();

    withReadOnlyDb(dbPath, (ro) => {
      assert.deepEqual(resolveCatEntry(ro, tracesDir, 'tool42', now), {
        found: true,
        expired: true,
        id: 'tool42',
        content: EXPIRED_TOOL_PLACEHOLDER,
      });
      assert.deepEqual(resolveCatEntry(ro, tracesDir, 'tool43', now), {
        found: true,
        expired: true,
        id: 'tool43',
        content: EXPIRED_TOOL_PLACEHOLDER,
      });
      assert.deepEqual(resolveCatEntry(ro, tracesDir, 'tool9999', now), {
        found: false,
        expired: true,
        id: 'tool9999',
        content: EXPIRED_TOOL_PLACEHOLDER,
      });
      assert.deepEqual(resolveCatEntry(ro, tracesDir, 'noteEmpty', now), {
        found: true,
        expired: true,
        id: 'noteEmpty',
        content: EXPIRED_TOOL_PLACEHOLDER,
      });
      assert.deepEqual(resolveCatEntry(ro, tracesDir, 'trace-orphan-missing', now), {
        found: true,
        expired: true,
        id: 'trace-orphan-missing',
        content: EXPIRED_TOOL_PLACEHOLDER,
      });
      assert.deepEqual(resolveCatEntry(ro, tracesDir, 'trace-orphan-expired', now), {
        found: true,
        expired: true,
        id: 'trace-orphan-expired',
        content: EXPIRED_TOOL_PLACEHOLDER,
      });
      assert.equal(resolveCatEntry(ro, tracesDir, 'nonexistent-note', now), null);
    });
  });

  it('ReadOnlyLocalStore.messages.readBody mirrors inline fallback for notes and keeps tool* expired', () => {
    const { dbPath, tracesDir, now } = setupFixture();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir, now: () => now });
    try {
      const n114 = store.messages.readBody('note114');
      assert.equal(n114.expired, false);
      assert.equal(n114.corrupt, false);
      assert.equal(n114.text, 'Full inline content for note114\nLine 2 of note114');

      const n139 = store.messages.readBody('note139');
      assert.equal(n139.expired, false);
      assert.equal(n139.corrupt, false);
      assert.equal(n139.text, 'Fallback summary for note139 when meta.content is absent');

      const n37 = store.messages.readBody('note37');
      assert.equal(n37.expired, false);
      assert.equal(n37.corrupt, false);
      assert.equal(n37.text, 'Full inline content for migrated note37');

      const legacy37 = store.messages.readBody('note-a1b2c3d4');
      assert.equal(legacy37.expired, false);
      assert.equal(legacy37.corrupt, false);
      assert.equal(legacy37.text, 'Full inline content for migrated note37');

      const n200 = store.messages.readBody('note200');
      assert.equal(n200.expired, false);
      assert.equal(n200.corrupt, false);
      assert.equal(n200.text, 'Fresh full CAS blob body for note200');

      assert.equal(store.stats().expiredPlaceholders, 0);

      const t42 = store.messages.readBody('tool42');
      assert.equal(t42.expired, true);
      assert.equal(t42.text, EXPIRED_TOOL_PLACEHOLDER);

      const t43 = store.messages.readBody('tool43');
      assert.equal(t43.expired, true);
      assert.equal(t43.text, EXPIRED_TOOL_PLACEHOLDER);
      assert.equal(store.stats().expiredPlaceholders, 2);
    } finally {
      store.close();
    }
  });
});

describe('worker visibility for parent compact notes & inbox', () => {
  const { makeStoreEnv } = useTempDirs('leaf-worker-vis-');

  function makeDb() {
    const { dbPath, tracesDir, rw } = openCatCasFixture(makeStoreEnv, 'leaf-worker-vis-');
    const now = 1_797_230_500_000;
    const insActor = rw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, read_only)
       VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
    );
    insActor.run('agent1', 'root', 'Master', null, null, 0);
    insActor.run('proj1', 'root', 'Project One', 'agent1', 'proj1', 0);
    insActor.run('w-proj1', 'worker', 'Proj1Worker', 'proj1', 'proj1', 0);
    insActor.run('w-proj1-ro', 'worker', 'Proj1RoWorker', 'proj1', 'proj1', 1);
    const insInbox = rw.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
       VALUES (?, ?, ?, NULL, ?, ?, ?)`,
    );
    insInbox.run('agent1', 'user', 'input', JSON.stringify({ text: 'Owner verbatim directive for agent1' }), now, now);
    insInbox.run('proj1', 'user', 'input', JSON.stringify({ text: 'Owner directive for proj1' }), now, now);

    const insMsg = rw.prepare(
      `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insView = rw.prepare(
      `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id)
       VALUES (?, ?, ?, ?, 1, 100, ?)`,
    );
    const insTrace = rw.prepare(
      `INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned)
       VALUES (?, ?, ?, ?, 'raw', ?, NULL, 0)`,
    );

    insMsg.run('note201', 'proj1', 'system', 'compact', 'Full proj1 compact handoff', null, now, JSON.stringify({ content: 'Full proj1 compact handoff' }));
    insView.run('proj1', 'note201', 'compact', 1, null);
    const orphanBlob = writeCasBlob(tracesDir, 'ORPHAN_TRACE_SECRET', 'raw');
    insTrace.run('tool-orphan', orphanBlob.sha256, orphanBlob.bytes, orphanBlob.bytes, now);

    rw.close();
    return { dbPath, tracesDir, now };
  }

  it('blocks orphan traces for workers and fails closed for unregistered actors', () => {
    const { dbPath, tracesDir, now } = makeDb();
    withReadOnlyDb(dbPath, (ro) => {
      for (const workerId of ['w-proj1', 'w-proj1-ro']) {
        assert.equal(
          resolveCatEntry(ro, tracesDir, 'note201', now, { viewerActorId: workerId })?.content,
          'Full proj1 compact handoff',
        );
        assert.equal(resolveCatEntry(ro, tracesDir, 'tool-orphan', now, { viewerActorId: workerId }), null);
      }
      for (const unknownActor of ['', '   ', 'unregistered']) {
        const scope = resolveActorVisibilityScope(ro, unknownActor);
        assert.equal(scope.actorExists, false);
        assert.equal(resolveCatEntry(ro, tracesDir, 'note201', now, { viewerActorId: unknownActor }), null);
        assert.equal(resolveCatEntry(ro, tracesDir, 'inbox:proj1:2', now, { viewerActorId: unknownActor }), null);
        assert.equal(
          canActorReadInboxRow(ro, unknownActor, { target_actor_id: 'proj1', sender_id: 'user' }),
          false,
        );
      }
    });
  });

  it('keeps canonical unexpanded inbox payload across unconsumed, consumed-with-embeds, pruned, 2-part, 3-part, and timer refs', () => {
    const { dbPath, tracesDir, rw } = openCatCasFixture(makeStoreEnv, 'leaf-inbox-canonical-');
    const now = 1_760_000_000_000;
    rw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status) VALUES ('agent1', 'root', 'Root', NULL, NULL, 'idle')`,
    ).run();

    const rawBody = ['Header line', '![[note1]]', 'Footer line'].join('\n');
    const expandedSummary = [
      'Header line',
      '<embed id="note1" kind="note">',
      ...Array.from({ length: 100 }, (_, i) => `expanded note line ${i + 1}`),
      '</embed>',
      'Footer line',
    ].join('\n');

    const insertInbox = rw.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at)
       VALUES ('agent1', 'user', 'message', NULL, ?, ?, NULL, ?, ?)`,
    );
    const unconsumedSeq = Number(
      insertInbox.run(JSON.stringify({ body: rawBody }), now, null, now).lastInsertRowid,
    );
    const consumedSeq = Number(
      insertInbox.run(JSON.stringify({ body: rawBody }), now, now + 50, now + 10).lastInsertRowid,
    );
    const timerSeq = Number(
      rw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at)
           VALUES ('agent1', 'agent1', 'timer', NULL, ?, ?, 'k-timer', NULL, ?)`,
        )
        .run(JSON.stringify({ body: rawBody }), now + 60_000, now + 20).lastInsertRowid,
    );

    rw.prepare(
      `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
       VALUES (?, 'agent1', 'user', 'user', ?, NULL, ?, ?)`,
    ).run(
      `inbox:agent1:${consumedSeq}`,
      expandedSummary,
      now + 50,
      JSON.stringify({ inboxSeq: consumedSeq, senderId: 'user', inboxKind: 'message', inboxOriginalText: rawBody }),
    );

    // Pruned inbox row (deleted from `inbox`, retained in `messages_meta` with expanded summary + inboxOriginalText)
    const prunedSeq = 777;
    rw.prepare(
      `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
       VALUES (?, 'agent1', 'user', 'user', ?, NULL, ?, ?)`,
    ).run(
      `inbox:agent1:${prunedSeq}`,
      expandedSummary,
      now + 60,
      JSON.stringify({ inboxSeq: prunedSeq, senderId: 'user', inboxKind: 'message', inboxOriginalText: rawBody }),
    );
    rw.close();

    withReadOnlyDb(dbPath, (ro) => {
      for (const ref of [
        `inbox:${unconsumedSeq}`,
        `inbox:agent1:${unconsumedSeq}`,
        `INBOX:agent1:${unconsumedSeq}`,
        `inbox:${consumedSeq}`,
        `inbox:agent1:${consumedSeq}`,
        `INBOX:agent1:${consumedSeq}`,
        `timer:${timerSeq}`,
        `inbox:${timerSeq}`,
        `inbox:agent1:${prunedSeq}`,
        `INBOX:agent1:${prunedSeq}`,
        `inbox:${prunedSeq}`,
      ]) {
        const entry = resolveCatEntry(ro, tracesDir, ref, now, { viewerActorId: 'agent1' });
        assert.ok(entry, `expected ${ref} to resolve`);
        assert.equal(entry.content, rawBody, `${ref} must resolve canonical unexpanded body`);
      }
      // Wrong actor in 3-part ref must still fail closed even when seq exists for agent1
      assert.equal(resolveCatEntry(ro, tracesDir, `inbox:other:${consumedSeq}`, now, { viewerActorId: 'agent1' }), null);
    });
  });
});

describe('cas-ro strict sha256/codec validation, root boundary, and symlink defense', () => {
  const { makeStoreEnv } = useTempDirs('leaf-i4269-cas-ro-');

  it('validates 64-char lowercase hex sha256 and raw|zstd codec allowlist in path builders', () => {
    const { tracesDir, rw } = openCatCasFixture(makeStoreEnv, 'leaf-i4269-cas-ro-');
    try {
      const validSha = sha256Hex('valid-blob-content');
      assert.equal(SHA256_HEX_RE.test(validSha), true);
      assert.equal(isValidTraceSha256(validSha), true);
      assert.equal(isValidTraceCodec('raw'), true);
      assert.equal(isValidTraceCodec('zstd'), true);
      assert.equal(isValidTraceCodec('gzip'), false);

      const expectedZst = path.resolve(tracesDir, validSha.slice(0, 2), `${validSha}.zst`);
      const expectedRaw = path.resolve(tracesDir, validSha.slice(0, 2), `${validSha}.raw`);
      assert.equal(traceFilePath(tracesDir, validSha), expectedZst);
      assert.equal(traceFilePath(tracesDir, validSha, 'zstd'), expectedZst);
      assert.equal(traceFilePath(tracesDir, validSha, 'raw'), expectedRaw);
      assert.equal(getTraceBlobPath(tracesDir, validSha), expectedZst);

      const invalidShas = [
        '',
        'deadbeef',
        '../secret',
        '../../etc/passwd',
        `../${'a'.repeat(61)}`,
        `${'a'.repeat(30)}/../${'b'.repeat(30)}`,
        `..\\${'a'.repeat(61)}`,
        validSha.toUpperCase(),
        `${validSha}a`,
        validSha.slice(0, 63),
        ` ${validSha}`,
        `${validSha}\n`,
        `${validSha.slice(0, 63)}g`,
        `${validSha.slice(0, 63)}\0`,
      ];
      for (const badSha of invalidShas) {
        assert.equal(isValidTraceSha256(badSha), false, `expected invalid sha256: ${JSON.stringify(badSha)}`);
        assert.throws(
          () => traceFilePath(tracesDir, badSha, 'raw'),
          (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ERR_INVALID_TRACE_SHA256',
          `traceFilePath must reject bad sha256: ${JSON.stringify(badSha)}`,
        );
        assert.throws(
          () => getTraceBlobPath(tracesDir, badSha),
          (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ERR_INVALID_TRACE_SHA256',
          `getTraceBlobPath must reject bad sha256: ${JSON.stringify(badSha)}`,
        );
      }

      const invalidCodecs = ['', 'gzip', 'brotli', 'RAW', 'ZSTD', 'raw/../evil', 'zst'];
      for (const badCodec of invalidCodecs) {
        assert.equal(isValidTraceCodec(badCodec), false);
        assert.throws(
          () => traceFilePath(tracesDir, validSha, badCodec),
          (err: unknown) =>
            (err as NodeJS.ErrnoException)?.code === 'ERR_INVALID_TRACE_CODEC' &&
            /Unsupported trace codec/.test(String((err as Error)?.message)),
        );
      }

      assert.throws(
        () => traceFilePath('', validSha, 'zstd'),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ERR_INVALID_TRACES_DIR',
      );
      assert.throws(
        () => traceFilePath(`${tracesDir}\0bad`, validSha, 'zstd'),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ERR_INVALID_TRACES_DIR',
      );
    } finally {
      rw.close();
    }
  });

  it('blocks ../ path traversal in readTraceBlob even when matching .raw/.zst files exist outside tracesDir', () => {
    const { dir, tracesDir, rw } = openCatCasFixture(makeStoreEnv, 'leaf-i4269-cas-ro-');
    try {
      fs.writeFileSync(path.join(dir, 'secret.raw'), 'TOP_SECRET_RAW_PAYLOAD');
      fs.writeFileSync(path.join(dir, 'secret.zst'), zstdCompressSync(Buffer.from('TOP_SECRET_ZSTD_PAYLOAD')));

      const traversalPayloads = [
        '../secret',
        '../../secret',
        '../traces/../secret',
        `../${path.basename(dir)}/secret`,
        '..\\secret',
      ];
      for (const payload of traversalPayloads) {
        assert.throws(
          () => readTraceBlob(tracesDir, payload, 'raw'),
          (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ERR_INVALID_TRACE_SHA256',
        );
        assert.throws(
          () => readTraceBlob(tracesDir, payload, 'zstd'),
          (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ERR_INVALID_TRACE_SHA256',
        );
      }

      const missingSha = '0'.repeat(64);
      assert.equal(readTraceBlob(tracesDir, missingSha, 'zstd'), undefined);
      assert.equal(readTraceBlob(path.join(dir, 'nonexistent-traces'), missingSha, 'zstd'), undefined);
    } finally {
      rw.close();
    }
  });

  it('refuses symlinked blob files, symlinked shard directories, and non-regular files while allowing regular blobs under symlinked parent roots', () => {
    const { dir, tracesDir, rw } = openCatCasFixture(makeStoreEnv, 'leaf-i4269-cas-ro-');
    try {
      const outsideDir = path.join(dir, 'outside');
      fs.mkdirSync(outsideDir, { recursive: true });
      const outsideRaw = path.join(outsideDir, 'leak.raw');
      const outsideZst = path.join(outsideDir, 'leak.zst');
      fs.writeFileSync(outsideRaw, 'OUTSIDE_RAW_SECRET');
      fs.writeFileSync(outsideZst, zstdCompressSync(Buffer.from('OUTSIDE_ZSTD_SECRET')));

      const leafRawSha = sha256Hex('leaf-symlink-raw');
      const leafRawPath = traceFilePath(tracesDir, leafRawSha, 'raw');
      fs.mkdirSync(path.dirname(leafRawPath), { recursive: true });
      fs.symlinkSync(outsideRaw, leafRawPath);
      assert.throws(
        () => readTraceBlob(tracesDir, leafRawSha, 'raw'),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ERR_TRACE_SYMLINK',
      );

      const leafZstSha = sha256Hex('leaf-symlink-zst');
      const leafZstPath = traceFilePath(tracesDir, leafZstSha, 'zstd');
      fs.mkdirSync(path.dirname(leafZstPath), { recursive: true });
      fs.symlinkSync(outsideZst, leafZstPath);
      assert.throws(
        () => readTraceBlob(tracesDir, leafZstSha, 'zstd'),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ERR_TRACE_SYMLINK',
      );

      const legitSha = sha256Hex('legit-inside-blob');
      const legitPath = traceFilePath(tracesDir, legitSha, 'raw');
      fs.mkdirSync(path.dirname(legitPath), { recursive: true });
      fs.writeFileSync(legitPath, 'LEGIT_CONTENT');
      assert.equal(readTraceBlob(tracesDir, legitSha, 'raw')?.toString('utf8'), 'LEGIT_CONTENT');

      const insideLinkSha = sha256Hex('inside-symlink-blob');
      const insideLinkPath = traceFilePath(tracesDir, insideLinkSha, 'raw');
      fs.mkdirSync(path.dirname(insideLinkPath), { recursive: true });
      fs.symlinkSync(legitPath, insideLinkPath);
      assert.throws(
        () => readTraceBlob(tracesDir, insideLinkSha, 'raw'),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ERR_TRACE_SYMLINK',
      );

      const danglingSha = sha256Hex('dangling-symlink-blob');
      const danglingPath = traceFilePath(tracesDir, danglingSha, 'raw');
      fs.mkdirSync(path.dirname(danglingPath), { recursive: true });
      fs.symlinkSync(path.join(outsideDir, 'does-not-exist.raw'), danglingPath);
      assert.throws(
        () => readTraceBlob(tracesDir, danglingSha, 'raw'),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ERR_TRACE_SYMLINK',
      );

      const shardSymlinkSha = `ff${'1'.repeat(62)}`;
      fs.writeFileSync(path.join(outsideDir, `${shardSymlinkSha}.raw`), 'SHARD_ESCAPE_SECRET');
      fs.symlinkSync(outsideDir, path.join(tracesDir, 'ff'));
      assert.throws(
        () => readTraceBlob(tracesDir, shardSymlinkSha, 'raw'),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ERR_TRACE_SYMLINK',
      );

      const dirAtBlobSha = `ee${'2'.repeat(62)}`;
      const dirAtBlobPath = traceFilePath(tracesDir, dirAtBlobSha, 'raw');
      fs.mkdirSync(dirAtBlobPath, { recursive: true });
      assert.throws(
        () => readTraceBlob(tracesDir, dirAtBlobSha, 'raw'),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ERR_TRACE_NOT_REGULAR_FILE',
      );

      const fileAtShardSha = `dd${'3'.repeat(62)}`;
      fs.writeFileSync(path.join(tracesDir, 'dd'), 'not-a-directory');
      assert.throws(
        () => readTraceBlob(tracesDir, fileAtShardSha, 'raw'),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ERR_TRACE_NOT_REGULAR_FILE',
      );

      const parentAlias = path.join(dir, 'parent-alias');
      fs.symlinkSync(dir, parentAlias);
      const aliasedTracesDir = path.join(parentAlias, 'traces');
      assert.equal(readTraceBlob(aliasedTracesDir, legitSha, 'raw')?.toString('utf8'), 'LEGIT_CONTENT');

      assert.throws(
        () => readTraceBlob(tracesDir, legitSha, 'raw', { maxDiskBytes: 4 }),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ERR_TRACE_BLOB_TOO_LARGE',
      );
      assert.throws(
        () => readTraceBlob(tracesDir, legitSha, 'raw', { maxDecompressedBytes: 4 }),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ERR_TRACE_BLOB_TOO_LARGE',
      );
    } finally {
      rw.close();
    }
  });

  it('prevents readTrace, readTraceText, resolveMetaSteps, and ReadOnlyLocalStore from reading outside files via poisoned DB rows or symlinks', () => {
    const { dir, dbPath, tracesDir, rw } = openCatCasFixture(makeStoreEnv, 'leaf-i4269-cas-ro-');
    try {
      const now = 20_000;
      const outsideRaw = path.join(dir, 'outside-secret.raw');
      fs.writeFileSync(outsideRaw, 'DB_POISON_RAW_SECRET');
      const outsideStepsZst = path.join(dir, 'outside-steps.zst');
      fs.writeFileSync(
        outsideStepsZst,
        zstdCompressSync(Buffer.from(JSON.stringify([{ kind: 'thinking', text: 'LEAKED_STEP' }]))),
      );

      const symSha = sha256Hex('symlinked-trace-row');
      const symBlobPath = traceFilePath(tracesDir, symSha, 'raw');
      fs.mkdirSync(path.dirname(symBlobPath), { recursive: true });
      fs.symlinkSync(outsideRaw, symBlobPath);

      const symStepsSha = sha256Hex('symlinked-steps-blob');
      const symStepsPath = traceFilePath(tracesDir, symStepsSha, CAS_CODEC);
      fs.mkdirSync(path.dirname(symStepsPath), { recursive: true });
      fs.symlinkSync(outsideStepsZst, symStepsPath);

      const okText = 'legitimate trace payload';
      const okBlob = writeCasBlob(tracesDir, okText, 'zstd');

      const insertTrace = rw.prepare(
        `INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertTrace.run('tool-escape', '../outside-secret', 20, 20, 'raw', now, null, 1);
      insertTrace.run('tool-badcodec', okBlob.sha256, 20, 20, 'gzip', now, null, 1);
      insertTrace.run('tool-upper', okBlob.sha256.toUpperCase(), 20, 20, 'zstd', now, null, 1);
      insertTrace.run('tool-symlink', symSha, 20, 20, 'raw', now, null, 1);
      insertTrace.run('tool-ok', okBlob.sha256, okBlob.bytes, okBlob.compressedBytes, 'zstd', now, null, 1);

      withReadOnlyDb(dbPath, (ro) => {
        for (const badId of ['tool-escape', 'tool-badcodec', 'tool-upper', 'tool-symlink']) {
          const res = readTrace(ro, tracesDir, badId, now);
          assert.equal(res.hit, false, `${badId} must fail closed`);
          if (!res.hit) {
            assert.equal(res.reason, 'missing_blob');
            assert.equal(res.content, EXPIRED_TOOL_PLACEHOLDER);
          }
          assert.equal(readTraceText(ro, tracesDir, badId, now), EXPIRED_TOOL_PLACEHOLDER);
        }

        const okRes = readTrace(ro, tracesDir, 'tool-ok', now);
        assert.equal(okRes.hit, true);
        if (okRes.hit) {
          assert.equal(okRes.content, okText);
        }
      });

      assert.equal(resolveMetaSteps({ stepsCasSha256: symStepsSha }, tracesDir), undefined);
      assert.equal(resolveMetaSteps({ stepsCasSha256: '../outside-steps' }, tracesDir), undefined);

      const store = new ReadOnlyLocalStore({ dbPath, tracesDir, now: () => now });
      try {
        for (const badId of ['tool-escape', 'tool-badcodec', 'tool-upper', 'tool-symlink']) {
          const body = store.traces.readBody(badId);
          assert.equal(body.text.includes('SECRET'), false, `${badId} must never leak outside content`);
          assert.notEqual(body.text, 'DB_POISON_RAW_SECRET');
        }
        const okBody = store.traces.readBody('tool-ok');
        assert.equal(okBody.corrupt, false);
        assert.equal(okBody.expired, false);
        assert.equal(okBody.text, okText);
      } finally {
        store.close();
      }
    } finally {
      rw.close();
    }
  });

  it('readTraceBlobAsync and resolveMetaStepsAsync hydrate zstd/raw blobs off-thread with identical security bounds', async () => {
    const { readTraceBlobAsync, resolveMetaStepsAsync } = await import('../src/cas-ro.ts');
    const { dir, tracesDir, rw } = openCatCasFixture(makeStoreEnv, 'leaf-cas-async-');
    try {
      const stepsPayload = [
        { kind: 'tool', toolName: 'run_command', detail: 'npm run typecheck', output: 'Command exited with code 0.', exitCode: 0, ts: 1000, endTs: 2000 },
      ];
      const zstBlob = writeCasBlob(tracesDir, JSON.stringify(stepsPayload), 'zstd');
      const rawBlob = writeCasBlob(tracesDir, 'plain raw trace text', 'raw');

      const zstBuf = await readTraceBlobAsync(tracesDir, zstBlob.sha256, 'zstd');
      assert.equal(zstBuf?.toString('utf8'), JSON.stringify(stepsPayload));
      const rawBuf = await readTraceBlobAsync(tracesDir, rawBlob.sha256, 'raw');
      assert.equal(rawBuf?.toString('utf8'), 'plain raw trace text');

      const missing = await readTraceBlobAsync(tracesDir, '0'.repeat(64), 'zstd');
      assert.equal(missing, undefined);

      const resolved = await resolveMetaStepsAsync({ stepsCasSha256: zstBlob.sha256 }, tracesDir);
      assert.deepEqual(resolved, stepsPayload);

      // Symlink escape must reject fail-closed in async mode too
      const outside = path.join(dir, 'outside-async-secret.txt');
      fs.writeFileSync(outside, 'TOP_SECRET_ASYNC', 'utf8');
      const symSha = 'b'.repeat(64);
      fs.mkdirSync(path.join(tracesDir, symSha.slice(0, 2)), { recursive: true });
      fs.symlinkSync(outside, path.join(tracesDir, symSha.slice(0, 2), `${symSha}.zst`));
      await assert.rejects(() => readTraceBlobAsync(tracesDir, symSha, 'zstd'), { code: 'ERR_TRACE_SYMLINK' });
      assert.equal(await resolveMetaStepsAsync({ stepsCasSha256: symSha }, tracesDir), undefined);
    } finally {
      rw.close();
    }
  });

  it('readRecord checks messages_meta before trace_index so notes/compacts retain metadata, kind, files, and quote', () => {
    const { dir, dbPath, tracesDir, rw } = createFullStoreFixture('leaf-cas-p1-20-');
    try {
      const now = 1_776_000_000_123;
      rw.prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', ?)`).run(now);
      writeZstTrace(rw, tracesDir, 'note77', 'Compact Summary Heading\nAttached [[docs/spec.md]]', { pinned: 1, createdAt: now });
      rw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
         VALUES ('note77', 'proj-alpha', 'assistant', 'compact', 'short summary', 'note77', ?, '{}')`,
      ).run(now);

      // Expired tool that also exists in messages_meta
      writeZstTrace(rw, tracesDir, 'tool77', 'expired tool output', { expiresAt: now - 1000, createdAt: now - 5000 });
      rw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
         VALUES ('tool77', 'proj-alpha', 'assistant', 'tool', 'ran cmd', 'tool77', ?, '{}')`,
      ).run(now - 5000);

      // Standalone trace without messages_meta
      writeZstTrace(rw, tracesDir, 'tool88', 'standalone trace line', { createdAt: now });

      const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const searchRo = new SearchReadOnlyQueries<string>(ctx, {
          extractFileLinks: (text) => [...text.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1]!),
        });
        const compact = searchRo.readRecord('note77', { quote: true, now });
        assert.ok(compact);
        assert.equal(compact.kind, 'compact');
        assert.equal(compact.from, 'proj-alpha');
        assert.equal(compact.at, now);
        assert.equal(compact.title, 'Compact Summary Heading');
        assert.deepEqual(compact.files, ['docs/spec.md']);
        assert.equal(compact.quote?.from, 'proj-alpha');
        assert.equal(compact.quote?.at, now);

        const expiredTool = searchRo.readRecord('tool77', { now });
        assert.ok(expiredTool);
        assert.equal(expiredTool.expired, true);
        assert.equal(expiredTool.text, EXPIRED_TOOL_PLACEHOLDER);

        const standalone = searchRo.readRecord('tool88', { now });
        assert.ok(standalone);
        assert.equal(standalone.expired, false);
        assert.equal(standalone.text, 'standalone trace line');
      } finally {
        ctx.close();
      }
    } finally {
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ReadOnlyLocalStore.readTraceBody handles corrupt .zst blobs without throwing', () => {
    const { dir, dbPath, tracesDir, rw } = createFullStoreFixture('leaf-cas-p1-21-');
    try {
      const now = 1_776_000_000_000;
      const toolSha = writeZstTrace(rw, tracesDir, 'tool55', 'valid tool text', { createdAt: now });
      const msgSha = writeZstTrace(rw, tracesDir, 'msg55', 'valid msg text', { createdAt: now });

      // Corrupt both .zst blobs on disk with invalid zstd frame bytes
      fs.writeFileSync(traceFilePath(tracesDir, toolSha, 'zstd'), Buffer.from('corrupt-zstd-payload-1'));
      fs.writeFileSync(traceFilePath(tracesDir, msgSha, 'zstd'), Buffer.from('corrupt-zstd-payload-2'));

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir, now: () => now });
      try {
        const toolRes = ro.traces.readBody('tool55');
        assert.equal(toolRes.expired, true);
        assert.equal(toolRes.corrupt, false);
        assert.equal(toolRes.text, EXPIRED_TOOL_PLACEHOLDER);

        const msgRes = ro.traces.readBody('msg55');
        assert.equal(msgRes.expired, false);
        assert.equal(msgRes.corrupt, true);
        assert.equal(msgRes.text, '');
        assert.equal(msgRes.bytes, 0);
      } finally {
        ro.close();
      }
    } finally {
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolveCatEntry returns structured provenance for cli_history entries and listTraceTurnsPage strips synthetic msg-trace: prefix', () => {
    const { dir, dbPath, tracesDir, rw } = createFullStoreFixture('leaf-provenance-trace-');
    try {
      const now = Date.parse('2026-12-28T08:15:00.000Z');
      rw.prepare(`
        INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, created_at, meta)
        VALUES (?, 'root', NULL, 'system', 'cli_history', ?, NULL, ?, ?)
      `).run(
        'cli-history-abcd1234',
        'demo-app: Refactor cache layer',
        now,
        JSON.stringify({
          source: 'claude',
          projectPath: '/workspace/demo-app',
          projectName: 'demo-app',
          sessionId: 'sess-99',
          content: 'Refactor cache layer\n\n助手结论：Switched to bounded LRU.',
        }),
      );

      const manifestSha = 'a'.repeat(64);
      rw.exec(`
        CREATE TABLE IF NOT EXISTS trace_context_refs (
          message_id TEXT NOT NULL,
          sha256 TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS trace_annotations (
          id TEXT PRIMARY KEY,
          actor_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          section TEXT NOT NULL,
          tag TEXT NOT NULL,
          severity TEXT NOT NULL DEFAULT 'info',
          summary TEXT NOT NULL,
          evidence_refs TEXT NOT NULL DEFAULT '[]',
          created_at INTEGER NOT NULL
        );
      `);
      rw.prepare(`
        INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, created_at, meta)
        VALUES ('msg-trace-target-1', 'agent1', NULL, 'assistant', 'assistant', 'Completed check', NULL, ?, ?)
      `).run(
        now + 1000,
        JSON.stringify({
          contextManifestCasSha256: manifestSha,
          detailsReclaimed: 1,
          contextSummary: { headline: 'Completed check' },
        }),
      );

      withReadOnlyDb(dbPath, (ro) => {
        const entry = resolveCatEntry(ro, tracesDir, 'cli-history-abcd1234', now);
        assert.ok(entry);
        assert.equal(entry.kind, 'cli_history');
        assert.equal(entry.source, 'claude');
        assert.equal(entry.projectPath, '/workspace/demo-app');
        assert.equal(entry.projectName, 'demo-app');
        assert.equal(entry.sessionId, 'sess-99');
        assert.equal(entry.createdAt, now);
        assert.match(entry.content, /Switched to bounded LRU/);

        const bySyntheticTurn = listTraceTurnsPage(ro, { actorId: 'agent1', turnId: 'msg-trace:msg-trace-target-1' });
        assert.equal(bySyntheticTurn.turns.length, 1);
        assert.equal(bySyntheticTurn.turns[0]?.messageId, 'msg-trace-target-1');

        const bySyntheticMsg = listTraceTurnsPage(ro, { actorId: 'agent1', messageId: 'msg-trace:msg-trace-target-1' });
        assert.equal(bySyntheticMsg.turns.length, 1);
        assert.equal(bySyntheticMsg.turns[0]?.messageId, 'msg-trace-target-1');
      });
    } finally {
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
