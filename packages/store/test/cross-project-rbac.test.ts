import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { indexInboxInTx, indexMessageMetaInTx, openKernelDb, rebuildAllSearchIndexesInTx } from '../../kernel/src/index.ts';
import {
  EXPIRED_TOOL_PLACEHOLDER,
  ReadOnlyStoreContext,
  SearchReadOnlyQueries,
  canActorReadInboxActors,
  canActorReadInboxRow,
  resolveCatEntry,
  withReadOnlyDb,
} from '../src/index.ts';
import { collectVisibleInboxActorIds } from '../src/queries.ts';
import { useTempDirs } from './helpers/tmp.ts';

describe('D16 Security P0: Cross-project search & ctx show (resolveCatEntry) RBAC isolation', () => {
  const { makeStoreEnv: makeEnv } = useTempDirs('leaf-d16-rbac-');

  function writeRawCasBlob(
    db: ReturnType<typeof openKernelDb>,
    tracesDir: string,
    id: string,
    content: string,
    now: number,
  ) {
    const sha = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
    const blobDir = path.join(tracesDir, sha.slice(0, 2));
    fs.mkdirSync(blobDir, { recursive: true });
    fs.writeFileSync(path.join(blobDir, `${sha}.raw`), content, 'utf8');
    db.raw
      .prepare(
        `INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned)
         VALUES (?, ?, ?, ?, 'raw', ?, NULL, 1)`,
      )
      .run(id, sha, Buffer.byteLength(content), Buffer.byteLength(content), now);
  }

  it('opens workspace read-only context retrieval (issues, memories, deliverables, inbox, messages) to registered actors while failing closed on blank/unknown actorId', async () => {
    const { dbPath, tracesDir } = makeEnv();
    const db = openKernelDb(dbPath);
    const now = 1_770_000_000_000;
    const token = 'CobaltPhoenixAnchor';
    const shortToken = 'QX';
    let seqProj1 = 0;
    let seqProj2 = 0;

    try {
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
         VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
      );
      insActor.run('agent1', 'root', 'Root', null, null, now);
      insActor.run('proj1', 'worker', 'Project One', 'agent1', 'proj1', now);
      insActor.run('proj2', 'worker', 'Project Two', 'agent1', 'proj2', now);
      insActor.run('w1', 'worker', 'Worker One', 'proj1', 'proj1', now);
      insActor.run('w1-child', 'worker', 'Worker One Child', 'w1', 'proj1', now);
      insActor.run('w2', 'worker', 'Worker Two', 'proj1', 'proj1', now);
      insActor.run('w-proj2', 'worker', 'Project Two Worker', 'proj2', 'proj2', now);
      insActor.run('w-root', 'worker', 'Root Worker', 'agent1', null, now);

      // 1. Seed issues across proj1, proj2 (including 35 noisy proj2 issues to verify SQL pushdown avoids starvation), root-private, and worker-assigned
      const insIssue = db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, participants, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, 'todo', 2, ?, ?, ?, ?, ?, '{}')`,
      );
      insIssue.run('I101', 101, `Proj1 Issue ${token}`, `Body ${token} ${shortToken}`, 'proj1', 'agent1', '["proj1"]', now + 1, now + 1);
      insIssue.run('I201', 201, `Proj2 Secret ${token}`, `Secret ${token} ${shortToken}`, 'w-proj2', 'proj2', '["proj2","w-proj2"]', now + 2, now + 2);
      insIssue.run('I301', 301, `Root Private ${token}`, `Owner private ${token} ${shortToken}`, 'agent1', 'agent1', '[]', now + 3, now + 3);
      insIssue.run('I302', 302, `RootWorker Assigned ${token}`, `Assigned to w-root ${token} ${shortToken}`, 'w-root', 'agent1', '["w-root"]', now + 4, now + 4);
      insIssue.run('I303', 303, `W1 Participant ${token}`, `Participant w1 ${token} ${shortToken}`, 'agent1', 'agent1', '["w1"]', now + 5, now + 5);
      for (let i = 0; i < 35; i += 1) {
        insIssue.run(
          `I2${String(10 + i)}`,
          210 + i,
          `Proj2 Bulk ${token} ${token} #${i}`,
          `${token} ${token} ${shortToken} bulk`,
          'proj2',
          'proj2',
          '[]',
          now + 100 + i,
          now + 100 + i,
        );
      }

      // 2. Seed system-pinned notes in messages_meta with global, project-scoped, actor-scoped, root-scoped, and exclude-rule scopes
      const insPinStmt = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, 'agent1', NULL, 'system', 'note', ?, NULL, 10, 0, ?, ?)`,
      );
      const insMem = {
        run: (id: string, scope: string, topic: string, content: string, ts: number, _updatedAt: number) =>
          insPinStmt.run(
            id,
            topic,
            ts,
            JSON.stringify({
              systemPin: true,
              scope,
              topic,
              content,
              pinnedBy: 'agent1',
              pinnedAt: ts,
            }),
          ),
      };
      insMem.run('mem-global', 'global', `Global ${token}`, `Shared policy ${token} ${shortToken}`, now + 1, now + 1);
      insMem.run('mem-proj1', 'project:proj1', `Proj1 Mem ${token}`, `Proj1 notes ${token} ${shortToken}`, now + 2, now + 2);
      insMem.run('mem-proj2', 'project:proj2', `Proj2 Mem ${token}`, `Proj2 secret ${token} ${shortToken}`, now + 3, now + 3);
      insMem.run('mem-root', 'root', `Root Mem ${token}`, `Root secret ${token} ${shortToken}`, now + 4, now + 4);
      insMem.run('mem-w1', 'actor:w1', `W1 Mem ${token}`, `Worker1 private ${token} ${shortToken}`, now + 5, now + 5);
      insMem.run('mem-wproj2', 'actor:w-proj2', `WProj2 Mem ${token}`, `WorkerProj2 secret ${token} ${shortToken}`, now + 6, now + 6);
      insMem.run(
        'mem-excl-proj1',
        JSON.stringify([{ roles: ['*'], exclude: ['proj1'] }]),
        `Excl Proj1 ${token}`,
        `Hidden from proj1 ${token} ${shortToken}`,
        now + 7,
        now + 7,
      );

      // 3. Seed inbox & messages_meta
      const insInbox = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES (?, ?, 'issue_say', ?, ?, 'normal', ?, NULL, ?)`,
      );
      const rIbProj1 = insInbox.run('w1', 'proj1', 'I101', JSON.stringify({ text: `Proj1 inbox ${token} ${shortToken}` }), now + 1, now + 1);
      const rIbProj2 = insInbox.run('w-proj2', 'proj2', 'I201', JSON.stringify({ text: `Proj2 inbox ${token} ${shortToken}` }), now + 2, now + 2);
      seqProj1 = Number(rIbProj1.lastInsertRowid);
      seqProj2 = Number(rIbProj2.lastInsertRowid);

      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, NULL, 'assistant', 'say', '', NULL, 10, 0, ?, ?)`,
      );
      insMsg.run('msg-w1', 'w1', now + 1, JSON.stringify({ content: `W1 msg ${token} ${shortToken}` }));
      insMsg.run('msg-wproj2', 'w-proj2', now + 2, JSON.stringify({ content: `Proj2 msg ${token} ${shortToken}` }));

      // 4. Seed deliverables across all 4 source_kind types (issue, inbox, hist, mem)
      const insDeliv = db.raw.prepare(
        `INSERT INTO deliverables
          (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title)
         VALUES (?, ?, 0, ?, ?, 'md', 'embed', ?, ?, ?, 0, ?)`,
      );
      insDeliv.run('issue', 'I101', '/ws/proj1/spec.md', 'proj1-spec.md', 'body:I101', 'agent1', now + 1, `Proj1 Issue Deliv ${token} ${shortToken}`);
      insDeliv.run('issue', 'I201', '/ws/proj2/secret.md', 'proj2-secret.md', 'body:I201', 'agent1', now + 2, `Proj2 Issue Deliv ${token} ${shortToken}`);
      insDeliv.run('inbox', String(seqProj1), '/ws/proj1/ib.md', 'proj1-ib.md', `inbox:${seqProj1}`, 'proj1', now + 3, `Proj1 Inbox Deliv ${token} ${shortToken}`);
      insDeliv.run('inbox', String(seqProj2), '/ws/proj2/ib.md', 'proj2-ib.md', `inbox:${seqProj2}`, 'proj2', now + 4, `Proj2 Inbox Deliv ${token} ${shortToken}`);
      insDeliv.run('hist', 'msg-w1', '/ws/proj1/hist.md', 'proj1-hist.md', 'msg-w1', 'w1', now + 5, `Proj1 Hist Deliv ${token} ${shortToken}`);
      insDeliv.run('hist', 'msg-wproj2', '/ws/proj2/hist.md', 'proj2-hist.md', 'msg-wproj2', 'w-proj2', now + 6, `Proj2 Hist Deliv ${token} ${shortToken}`);
      insDeliv.run('mem', 'mem-global', '/ws/shared/guide.md', 'shared-guide.md', 'mem-global', 'agent1', now + 7, `Global Mem Deliv ${token} ${shortToken}`);
      insDeliv.run('mem', 'mem-proj2', '/ws/proj2/mem.md', 'proj2-mem.md', 'mem-proj2', 'agent1', now + 8, `Proj2 Mem Deliv ${token} ${shortToken}`);

      rebuildAllSearchIndexesInTx(db.raw);
    } finally {
      db.close();
    }

    const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(storeCtx);
      const scopes = 'issues,memories,deliverables,inbox,messages';

      // A. Root (agent1) and unscoped Owner see everything across projects
      const rootHits = new Set((await queries.searchAsync(token, 100, scopes, { actorId: 'agent1' })).hits.map((h) => h.id));
      assert.ok(rootHits.has('I101'));
      assert.ok(rootHits.has('I201'));
      assert.ok(rootHits.has('I301'));
      assert.ok(rootHits.has('mem-proj1'));
      assert.ok(rootHits.has('mem-proj2'));
      assert.ok(rootHits.has('mem-root'));
      assert.ok(rootHits.has('issue:I101:0'));
      assert.ok(rootHits.has('issue:I201:0'));
      assert.ok(rootHits.has('mem:mem-proj2:0'));

      const ownerHits = new Set((await queries.searchAsync(token, 100, scopes)).hits.map((h) => h.id));
      assert.ok(ownerHits.has('I201') && ownerHits.has('I301') && ownerHits.has('mem-proj2'));

      // B. Project actor proj1:
      //    - All registered workspace actors have unified read-only visibility across
      //      issues, memories, deliverables, inbox, and messages.
      const proj1IssueHits = new Set((await queries.searchAsync(token, 50, 'issues', { actorId: 'proj1' })).hits.map((h) => h.id));
      assert.ok(proj1IssueHits.has('I101'));
      assert.ok(proj1IssueHits.has('I201'), 'registered actor proj1 can search workspace issues');
      assert.ok(proj1IssueHits.has('I301'), 'registered actor proj1 can search root-created workspace issues');
      assert.ok(proj1IssueHits.has('I302'));
      assert.ok(proj1IssueHits.has('I303'));

      const proj1MemHits = new Set((await queries.searchAsync(token, 20, 'memories', { actorId: 'proj1' })).hits.map((h) => h.id));
      assert.ok(proj1MemHits.has('mem-global'));
      assert.ok(proj1MemHits.has('mem-proj1'));
      assert.ok(proj1MemHits.has('mem-w1'));
      assert.ok(proj1MemHits.has('mem-proj2'), 'registered actor proj1 can read workspace memories');
      assert.ok(proj1MemHits.has('mem-root'), 'registered actor proj1 can read root workspace memories');
      assert.ok(proj1MemHits.has('mem-wproj2'));
      assert.ok(proj1MemHits.has('mem-excl-proj1'));

      const proj1DelivHits = new Set((await queries.searchAsync(token, 20, 'deliverables', { actorId: 'proj1' })).hits.map((h) => h.id));
      assert.ok(proj1DelivHits.has('issue:I101:0'));
      assert.ok(proj1DelivHits.has('issue:I201:0'), 'registered actor proj1 can search workspace deliverables');
      assert.ok(proj1DelivHits.has('hist:msg-w1:0'));
      assert.ok(proj1DelivHits.has('mem:mem-global:0'));

      const proj1InboxMsgHits = new Set(
        (await queries.searchAsync(token, 20, 'inbox,messages', { actorId: 'proj1' })).hits.map((h) => h.id),
      );
      assert.ok(proj1InboxMsgHits.has(`inbox:${seqProj1}`));
      assert.ok(proj1InboxMsgHits.has('msg-w1'));
      assert.ok(proj1InboxMsgHits.has(`inbox:${seqProj2}`), 'registered actor proj1 can read workspace inbox');
      assert.ok(proj1InboxMsgHits.has('msg-wproj2'), 'registered actor proj1 can read workspace messages');

      // C. Worker w1 (in proj1) and w2 (sibling in proj1)
      const w1Hits = new Set((await queries.searchAsync(token, 100, scopes, { actorId: 'w1' })).hits.map((h) => h.id));
      assert.ok(w1Hits.has('I101'));
      assert.ok(w1Hits.has('I201'), 'registered worker w1 can search workspace issues');
      assert.ok(w1Hits.has('I301'));
      assert.ok(w1Hits.has('I303'));
      assert.ok(w1Hits.has('mem-global'));
      assert.ok(w1Hits.has('mem-proj1'));
      assert.ok(w1Hits.has('mem-w1'));
      assert.ok(w1Hits.has('mem-proj2'));
      assert.ok(w1Hits.has('mem-root'));
      assert.ok(w1Hits.has('mem-excl-proj1'));
      assert.ok(w1Hits.has('issue:I101:0'));
      assert.ok(w1Hits.has('issue:I201:0'), 'registered worker w1 can search workspace deliverables');
      assert.ok(w1Hits.has('mem:mem-global:0'));
      assert.ok(w1Hits.has(`inbox:${seqProj1}`));
      assert.ok(w1Hits.has('msg-w1'));
      assert.ok(w1Hits.has(`inbox:${seqProj2}`), 'registered worker w1 can search workspace inbox');
      assert.ok(w1Hits.has('msg-wproj2'), 'registered worker w1 can search workspace messages');

      const w2MemHits = new Set((await queries.searchAsync(token, 20, 'memories', { actorId: 'w2' })).hits.map((h) => h.id));
      assert.ok(w2MemHits.has('mem-global'));
      assert.ok(w2MemHits.has('mem-proj1'));
      assert.ok(w2MemHits.has('mem-w1'));
      assert.ok(w2MemHits.has('mem-proj2'));

      // D. Root-scoped worker w-root (project_id = NULL) sees workspace issues, deliverables, inbox & messages
      const wRootIssues = new Set((await queries.searchAsync(token, 50, 'issues', { actorId: 'w-root' })).hits.map((h) => h.id));
      assert.ok(wRootIssues.has('I302'));
      assert.ok(wRootIssues.has('I101'));
      assert.ok(wRootIssues.has('I201'));
      assert.ok(wRootIssues.has('I301'));
      const wRootInboxMsg = new Set(
        (await queries.searchAsync(token, 20, 'inbox,messages', { actorId: 'w-root' })).hits.map((h) => h.id),
      );
      assert.ok(wRootInboxMsg.has(`inbox:${seqProj1}`), 'w-root can read workspace inbox');
      assert.ok(wRootInboxMsg.has(`inbox:${seqProj2}`), 'w-root can read workspace inbox');
      assert.ok(wRootInboxMsg.has('msg-w1'), 'w-root can read workspace messages');

      // E. 2-char LIKE fallback has identical workspace visibility for registered actors
      const likeProj1 = new Set((await queries.searchAsync(shortToken, 100, scopes, { actorId: 'proj1' })).hits.map((h) => h.id));
      assert.ok(likeProj1.has('I101'));
      assert.ok(likeProj1.has('mem-proj1'));
      assert.ok(likeProj1.has('mem-proj2'));
      assert.ok(likeProj1.has('mem-root'));
      assert.ok(likeProj1.has('issue:I101:0'));
      assert.ok(likeProj1.has(`inbox:${seqProj2}`));
      assert.ok(likeProj1.has('msg-wproj2'));

      // F. Blank & unknown actorId fail closed across all scopes (both FTS and LIKE)
      assert.equal((await queries.searchAsync(token, 50, scopes, { actorId: '' })).hits.length, 0);
      assert.equal((await queries.searchAsync(token, 50, scopes, { actorId: '   ' })).hits.length, 0);
      assert.equal((await queries.searchAsync(token, 50, scopes, { actorId: 'ghost-actor' })).hits.length, 0);
      assert.equal((await queries.searchAsync(shortToken, 50, scopes, { actorId: 'ghost-actor' })).hits.length, 0);
    } finally {
      storeCtx.close();
    }
  });

  it('enforces RBAC in resolveCatEntry (ctx show) across CAS trace_index, messages_meta, bare numeric/legacy note IDs, view_entries, pinned notes, and issue notes', () => {
    const { dbPath, tracesDir } = makeEnv();
    const db = openKernelDb(dbPath);
    const now = 1_770_000_000_000;

    try {
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
         VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
      );
      insActor.run('agent1', 'root', 'Root', null, null, now);
      insActor.run('proj1', 'worker', 'Project One', 'agent1', 'proj1', now);
      insActor.run('proj2', 'worker', 'Project Two', 'agent1', 'proj2', now);
      insActor.run('w1', 'worker', 'Worker One', 'proj1', 'proj1', now);
      insActor.run('w2', 'worker', 'Worker Two', 'proj1', 'proj1', now);
      insActor.run('w-proj2', 'worker', 'Project Two Worker', 'proj2', 'proj2', now);

      const insIssue = db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, participants, created_at, updated_at, meta)
         VALUES (?, ?, ?, '', 'todo', 2, ?, ?, '[]', ?, ?, '{}')`,
      );
      insIssue.run('I101', 101, 'Proj1 Issue', 'proj1', 'proj1', now, now);
      insIssue.run('I201', 201, 'Proj2 Issue', 'proj2', 'proj2', now, now);

      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, NULL, ?, ?, ?, ?, 10, 0, ?, ?)`,
      );

      // 1. proj2 private note backed by BOTH CAS trace_index AND messages_meta (plus legacyId)
      writeRawCasBlob(db, tracesDir, 'note50', 'PROJ2_CAS_SECRET_NOTE50', now);
      insMsg.run(
        'note50',
        'proj2',
        'assistant',
        'note',
        'proj2 secret summary',
        'note50',
        now,
        JSON.stringify({ content: 'PROJ2_CAS_SECRET_NOTE50', legacyId: 'note-proj2hex' }),
      );

      // 2. w-proj2 tool output with distinct trace_id in CAS trace_index
      writeRawCasBlob(db, tracesDir, 'trace-proj2-99', 'PROJ2_TOOL99_CAS_SECRET', now);
      insMsg.run(
        'tool99',
        'w-proj2',
        'tool',
        'tool',
        'tool99 summary',
        'trace-proj2-99',
        now,
        '{}',
      );

      // 3. view_entries-only trace (no messages_meta row) belonging to w-proj2
      writeRawCasBlob(db, tracesDir, 'tool-view-proj2', 'PROJ2_VIEW_ONLY_SECRET', now);
      db.raw
        .prepare(
          `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at)
           VALUES ('w-proj2', 'tool-view-proj2', 'tool', 1, 1, 10, 'tool-view-proj2', ?, ?)`,
        )
        .run(now, now);

      // 4. Orphan trace in trace_index (no messages_meta, no view_entries)
      writeRawCasBlob(db, tracesDir, 'trace-orphan-secret', 'ORPHAN_CAS_SECRET', now);

      // 5. Sibling worker w2 message in proj1
      insMsg.run('msg-w2', 'w2', 'assistant', 'say', 'w2 private message', null, now, JSON.stringify({ content: 'W2_PRIVATE_MSG' }));

      // 6. System-pinned notes: global, root-only, proj1-only
      insMsg.run(
        'note-global-pin',
        'agent1',
        'assistant',
        'note',
        'global pin',
        null,
        now,
        JSON.stringify({ systemPin: true, scope: 'global', content: 'GLOBAL_PIN_CONTENT' }),
      );
      insMsg.run(
        'note-root-pin',
        'agent1',
        'assistant',
        'note',
        'root pin',
        null,
        now,
        JSON.stringify({ systemPin: true, scope: 'root', content: 'ROOT_ONLY_PIN_SECRET' }),
      );
      insMsg.run(
        'note-proj1-pin',
        'proj1',
        'assistant',
        'note',
        'proj1 pin',
        null,
        now,
        JSON.stringify({ systemPin: true, scope: 'project:proj1', content: 'PROJ1_PIN_CONTENT' }),
      );

      // 7. Issue-attached notes (I101 in proj1, I201 in proj2)
      insMsg.run(
        'note-issue-proj1',
        'proj1',
        'assistant',
        'note',
        'proj1 issue note',
        null,
        now,
        JSON.stringify({ issue: 'I101', content: 'PROJ1_ISSUE_NOTE' }),
      );
      insMsg.run(
        'note-issue-proj2',
        'proj2',
        'assistant',
        'note',
        'proj2 issue note',
        null,
        now,
        JSON.stringify({ issue: 'I201', content: 'PROJ2_ISSUE_NOTE_SECRET' }),
      );
    } finally {
      db.close();
    }

    withReadOnlyDb(dbPath, (ro) => {
      // Root (agent1) and unscoped caller retain full visibility
      for (const viewerOpts of [{ viewerActorId: 'agent1' }, undefined]) {
        assert.equal(resolveCatEntry(ro, tracesDir, 'note50', now, viewerOpts)?.content, 'PROJ2_CAS_SECRET_NOTE50');
        assert.equal(resolveCatEntry(ro, tracesDir, '50', now, viewerOpts)?.content, 'PROJ2_CAS_SECRET_NOTE50');
        assert.equal(resolveCatEntry(ro, tracesDir, 'note-proj2hex', now, viewerOpts)?.content, 'PROJ2_CAS_SECRET_NOTE50');
        assert.equal(resolveCatEntry(ro, tracesDir, 'tool99', now, viewerOpts)?.content, 'PROJ2_TOOL99_CAS_SECRET');
        assert.equal(resolveCatEntry(ro, tracesDir, 'trace-proj2-99', now, viewerOpts)?.content, 'PROJ2_TOOL99_CAS_SECRET');
        assert.equal(resolveCatEntry(ro, tracesDir, 'tool-view-proj2', now, viewerOpts)?.content, 'PROJ2_VIEW_ONLY_SECRET');
        assert.equal(resolveCatEntry(ro, tracesDir, 'trace-orphan-secret', now, viewerOpts)?.content, 'ORPHAN_CAS_SECRET');
        assert.equal(resolveCatEntry(ro, tracesDir, 'note-root-pin', now, viewerOpts)?.content, 'ROOT_ONLY_PIN_SECRET');
      }

      // proj1, w1, proj2 (registered actors): can read workspace notes, pins, messages, tools & view_entries,
      // while unowned orphan CAS traces stay restricted to root.
      for (const regViewer of ['proj1', 'w1', 'proj2']) {
        assert.equal(resolveCatEntry(ro, tracesDir, 'note50', now, { viewerActorId: regViewer })?.content, 'PROJ2_CAS_SECRET_NOTE50');
        assert.equal(resolveCatEntry(ro, tracesDir, '50', now, { viewerActorId: regViewer })?.content, 'PROJ2_CAS_SECRET_NOTE50');
        assert.equal(resolveCatEntry(ro, tracesDir, 'note-proj2hex', now, { viewerActorId: regViewer })?.content, 'PROJ2_CAS_SECRET_NOTE50');
        assert.equal(resolveCatEntry(ro, tracesDir, 'tool99', now, { viewerActorId: regViewer })?.content, 'PROJ2_TOOL99_CAS_SECRET');
        assert.equal(resolveCatEntry(ro, tracesDir, 'trace-proj2-99', now, { viewerActorId: regViewer })?.content, 'PROJ2_TOOL99_CAS_SECRET');
        assert.equal(resolveCatEntry(ro, tracesDir, 'tool-view-proj2', now, { viewerActorId: regViewer })?.content, 'PROJ2_VIEW_ONLY_SECRET');
        assert.equal(resolveCatEntry(ro, tracesDir, 'msg-w2', now, { viewerActorId: regViewer })?.content, 'W2_PRIVATE_MSG');
        assert.equal(resolveCatEntry(ro, tracesDir, 'note-global-pin', now, { viewerActorId: regViewer })?.content, 'GLOBAL_PIN_CONTENT');
        assert.equal(resolveCatEntry(ro, tracesDir, 'note-root-pin', now, { viewerActorId: regViewer })?.content, 'ROOT_ONLY_PIN_SECRET');
        assert.equal(resolveCatEntry(ro, tracesDir, 'note-proj1-pin', now, { viewerActorId: regViewer })?.content, 'PROJ1_PIN_CONTENT');
        assert.equal(resolveCatEntry(ro, tracesDir, 'note-issue-proj1', now, { viewerActorId: regViewer })?.content, 'PROJ1_ISSUE_NOTE');
        assert.equal(resolveCatEntry(ro, tracesDir, 'note-issue-proj2', now, { viewerActorId: regViewer })?.content, 'PROJ2_ISSUE_NOTE_SECRET');
        // Unowned orphan CAS trace stays fail-closed for non-root actors
        assert.equal(resolveCatEntry(ro, tracesDir, 'trace-orphan-secret', now, { viewerActorId: regViewer }), null);
      }

      // Blank & unknown viewerActorId fail closed for all targets
      for (const badViewer of ['', '   ', 'ghost-actor']) {
        assert.equal(resolveCatEntry(ro, tracesDir, 'note-global-pin', now, { viewerActorId: badViewer }), null);
        assert.equal(resolveCatEntry(ro, tracesDir, 'note50', now, { viewerActorId: badViewer }), null);
        assert.equal(resolveCatEntry(ro, tracesDir, 'tool-view-proj2', now, { viewerActorId: badViewer }), null);
        assert.equal(resolveCatEntry(ro, tracesDir, 'trace-orphan-secret', now, { viewerActorId: badViewer }), null);
      }
    });
  });

  it('allows bootstrap root agent1 only on empty actors table, and returns expired placeholder for unowned expired/missing toolN without leaking active traces', () => {
    const now = 1_770_000_000_000;

    // 1. Fresh DB with completely empty `actors` table
    const fresh = makeEnv();
    const freshDb = openKernelDb(fresh.dbPath);
    try {
      writeRawCasBlob(freshDb, fresh.tracesDir, 'tool900', 'FRESH_TOOL900_CONTENT', now);
      // Expired unowned tool trace
      const expSha = crypto.createHash('sha256').update('expired-body', 'utf8').digest('hex');
      freshDb.raw
        .prepare(
          `INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned)
           VALUES ('tool42', ?, 12, 12, 'raw', ?, ?, 0)`,
        )
        .run(expSha, now - 5000, now - 1000);
      // Expired unowned non-tool trace
      freshDb.raw
        .prepare(
          `INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned)
           VALUES ('note-expired-orphan', ?, 12, 12, 'raw', ?, ?, 0)`,
        )
        .run(expSha, now - 5000, now - 1000);
    } finally {
      freshDb.close();
    }

    withReadOnlyDb(fresh.dbPath, (ro) => {
      // Canonical root `agent1` works on unseeded DB
      assert.equal(resolveCatEntry(ro, fresh.tracesDir, 'tool900', now, { viewerActorId: 'agent1' })?.content, 'FRESH_TOOL900_CONTENT');
      // Arbitrary non-root viewer still cannot read active orphan trace
      assert.equal(resolveCatEntry(ro, fresh.tracesDir, 'tool900', now, { viewerActorId: 'w1' }), null);
      assert.equal(resolveCatEntry(ro, fresh.tracesDir, 'tool900', now, { viewerActorId: 'ghost-actor' }), null);
      // Expired or missing toolN returns placeholder for non-root viewer (zero active content leak)
      const expTool = resolveCatEntry(ro, fresh.tracesDir, 'tool42', now, { viewerActorId: 'w1' });
      assert.equal(expTool?.expired, true);
      assert.equal(expTool?.content, EXPIRED_TOOL_PLACEHOLDER);
      const missingTool = resolveCatEntry(ro, fresh.tracesDir, 'tool9999', now, { viewerActorId: 'w1' });
      assert.equal(missingTool?.expired, true);
      assert.equal(missingTool?.content, EXPIRED_TOOL_PLACEHOLDER);
      // Expired unowned non-tool entry stays fail-closed (no existence oracle)
      assert.equal(resolveCatEntry(ro, fresh.tracesDir, 'note-expired-orphan', now, { viewerActorId: 'w1' }), null);
    });

    // 2. Populated DB WITHOUT an `agent1` row: `agent1` MUST NOT get bootstrap root bypass
    const pop = makeEnv();
    const popDb = openKernelDb(pop.dbPath);
    try {
      popDb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
           VALUES ('master', 'root', 'Master', NULL, NULL, 'idle', ?),
                  ('proj2', 'worker', 'Proj2', 'master', 'proj2', 'idle', ?)`,
        )
        .run(now, now);
      writeRawCasBlob(popDb, pop.tracesDir, 'tool-orphan-active', 'ACTIVE_ORPHAN_SECRET', now);
      writeRawCasBlob(popDb, pop.tracesDir, 'note-proj2', 'PROJ2_SECRET', now);
      popDb.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES ('note-proj2', 'proj2', NULL, 'assistant', 'note', 'secret', 'note-proj2', 10, 0, ?, '{}')`,
        )
        .run(now);
    } finally {
      popDb.close();
    }

    withReadOnlyDb(pop.dbPath, (ro) => {
      assert.equal(resolveCatEntry(ro, pop.tracesDir, 'tool-orphan-active', now, { viewerActorId: 'agent1' }), null);
      assert.equal(resolveCatEntry(ro, pop.tracesDir, 'note-proj2', now, { viewerActorId: 'agent1' }), null);
      assert.equal(resolveCatEntry(ro, pop.tracesDir, 'note-proj2', now, { viewerActorId: 'master' })?.content, 'PROJ2_SECRET');
    });

    // 3. Populated DB where `agent1` is explicitly registered as `worker`: NEVER treated as root
    const workerAgent1 = makeEnv();
    const workerDb = openKernelDb(workerAgent1.dbPath);
    try {
      workerDb.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
           VALUES ('root', 'root', 'Root', NULL, NULL, 'idle', ?),
                  ('agent1', 'worker', 'Worker Agent1', 'root', NULL, 'idle', ?)`,
        )
        .run(now, now);
      writeRawCasBlob(workerDb, workerAgent1.tracesDir, 'tool-orphan-active', 'ACTIVE_ORPHAN_SECRET', now);
    } finally {
      workerDb.close();
    }

    withReadOnlyDb(workerAgent1.dbPath, (ro) => {
      assert.equal(resolveCatEntry(ro, workerAgent1.tracesDir, 'tool-orphan-active', now, { viewerActorId: 'agent1' }), null);
      assert.equal(resolveCatEntry(ro, workerAgent1.tracesDir, 'tool-orphan-active', now, { viewerActorId: 'root' })?.content, 'ACTIVE_ORPHAN_SECRET');
    });
  });

  it('P1-9: collectVisibleInboxActorIds works cleanly on legacy schemas without actors.parent_id (both non-project and project UNION variants)', () => {
    // Variant 1: legacy `actors` table with NO `parent_id` and NO `project_id`
    const legacyNoProject = new DatabaseSync(':memory:');
    try {
      legacyNoProject.exec(`
        CREATE TABLE actors (id TEXT PRIMARY KEY, kind TEXT NOT NULL);
        INSERT INTO actors (id, kind) VALUES ('agent1', 'root'), ('w1', 'worker'), ('w2', 'worker');
      `);
      assert.equal(collectVisibleInboxActorIds(legacyNoProject, 'w1'), null);
      assert.equal(collectVisibleInboxActorIds(legacyNoProject, 'agent1'), null);
      assert.equal(collectVisibleInboxActorIds(legacyNoProject, 'ghost')?.size, 0);
    } finally {
      legacyNoProject.close();
    }

    // Variant 2: legacy `actors` table with `project_id` but NO `parent_id`
    const legacyWithProject = new DatabaseSync(':memory:');
    try {
      legacyWithProject.exec(`
        CREATE TABLE actors (id TEXT PRIMARY KEY, kind TEXT NOT NULL, project_id TEXT);
        INSERT INTO actors (id, kind, project_id) VALUES
          ('agent1', 'root', NULL),
          ('proj1', 'worker', 'proj1'),
          ('w1', 'worker', 'proj1'),
          ('w2', 'worker', 'proj2');
      `);
      assert.equal(collectVisibleInboxActorIds(legacyWithProject, 'proj1'), null);
      assert.equal(collectVisibleInboxActorIds(legacyWithProject, 'w1'), null);
      assert.equal(collectVisibleInboxActorIds(legacyWithProject, 'ghost')?.size, 0);
    } finally {
      legacyWithProject.close();
    }
  });

  it('guarantees 100% search -> show parity for registered workers across regular notes, systemPin notes, compact handoffs, and cross-actor inbox while blocking unknown actors and orphan traces', async () => {
    const { dbPath, tracesDir } = makeEnv('leaf-i4069-');
    const db = openKernelDb(dbPath);
    const now = 1_795_000_100_000;
    const token = 'UnifiedContextParity4069';

    try {
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
         VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
      );
      insActor.run('agent1', 'root', 'Coordinator', null, null, now);
      insActor.run('w-cold', 'worker', 'Cold Worker', 'agent1', null, now);
      insActor.run('w-prior', 'worker', 'Prior Worker', 'agent1', null, now);

      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, NULL, 'assistant', ?, ?, NULL, 20, 0, ?, ?)`,
      );
      const addMsg = (id: string, actorId: string, kind: string, content: string, extraMeta: Record<string, unknown> = {}) => {
        const meta = { content, ...extraMeta };
        const r = insMsg.run(id, actorId, kind, content.slice(0, 80), now, JSON.stringify(meta));
        indexMessageMetaInTx(db.raw, {
          rowid: Number(r.lastInsertRowid),
          id,
          actorId,
          role: 'assistant',
          kind,
          summary: content.slice(0, 80),
          meta,
        });
      };

      // Regular workspace notes without linked issue (previously hit search, failed show!)
      addMsg('note11', 'agent1', 'note', `${token} architecture overview note`);
      addMsg('note137', 'w-prior', 'note', `${token} prior worker analysis note`);
      // Active systemPin decision notes with worker-excluding scopes (previously hidden in both search & show!)
      addMsg('note204', 'agent1', 'note', `${token} root-only policy decision`, {
        systemPin: true,
        scope: JSON.stringify([{ roles: ['root', 'project'], exclude: ['worker'] }]),
        topic: 'Root policy',
        pinnedAt: now,
      });
      addMsg('note205', 'agent1', 'note', `${token} strict root decision`, {
        systemPin: true,
        scope: 'root',
        topic: 'Strict root',
        pinnedAt: now,
      });
      // Compact handoff owned by root
      addMsg('note301', 'agent1', 'compact', `${token} coordinator compact handoff`);

      // Cross-actor inbox records (Owner -> agent1, agent1 -> w-prior)
      const insInbox = db.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'normal', ?, NULL, ?)`,
      );
      const rOwnerIb = insInbox.run(
        'agent1',
        'user',
        'message',
        'I4069',
        JSON.stringify({ body: `${token} owner verbatim instruction` }),
        now + 10,
        now + 10,
      );
      const ownerSeq = Number(rOwnerIb.lastInsertRowid);
      indexInboxInTx(db.raw, {
        seq: ownerSeq,
        senderId: 'user',
        targetActorId: 'agent1',
        refId: 'I4069',
        kind: 'message',
        payload: { body: `${token} owner verbatim instruction` },
      });

      const rPriorIb = insInbox.run(
        'w-prior',
        'agent1',
        'message',
        'I4069',
        JSON.stringify({ message: `${token} prior worker delegation` }),
        now + 20,
        now + 20,
      );
      const priorSeq = Number(rPriorIb.lastInsertRowid);
      indexInboxInTx(db.raw, {
        seq: priorSeq,
        senderId: 'agent1',
        targetActorId: 'w-prior',
        refId: 'I4069',
        kind: 'message',
        payload: { message: `${token} prior worker delegation` },
      });

      // Unowned orphan CAS trace (must still remain root-only)
      const orphanBody = 'UNOWNED_ORPHAN_CAS_TRACE';
      writeRawCasBlob(db, tracesDir, 'trace-orphan-4069', orphanBody, now);

      const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const queries = new SearchReadOnlyQueries(storeCtx);
        const searchRes = await queries.searchAsync(token, 50, 'messages,inbox,memories', { actorId: 'w-cold' });
        const hitIds = new Set(searchRes.hits.map((h) => h.id));

        for (const expectedId of [
          'note11',
          'note137',
          'note204',
          'note205',
          'note301',
          `inbox:${ownerSeq}`,
          `inbox:${priorSeq}`,
        ]) {
          assert.equal(hitIds.has(expectedId), true, `w-cold search should find ${expectedId}`);
        }

        // 100% search -> show parity: EVERY hit from search resolves via resolveCatEntry for w-cold
        for (const hit of searchRes.hits) {
          const shown = resolveCatEntry(storeCtx.db, tracesDir, hit.id, now + 100, {
            viewerActorId: 'w-cold',
          });
          assert.ok(shown && shown.found, `w-cold resolveCatEntry must succeed for search hit ${hit.id}`);
          assert.ok(shown.content.includes(token), `w-cold resolveCatEntry content mismatch for ${hit.id}`);
        }

        // 3-part inbox:<actor>:<seq> and inbox visibility helpers allow registered worker
        assert.equal(collectVisibleInboxActorIds(storeCtx.db, 'w-cold'), null);
        assert.equal(canActorReadInboxActors(storeCtx.db, 'w-cold', ['agent1']), true);
        assert.equal(
          canActorReadInboxRow(storeCtx.db, 'w-cold', { target_actor_id: 'agent1', sender_id: 'user' }),
          true,
        );
        assert.equal(
          resolveCatEntry(storeCtx.db, tracesDir, `inbox:agent1:${ownerSeq}`, now + 100, {
            viewerActorId: 'w-cold',
          })?.content,
          `${token} owner verbatim instruction`,
        );

        // Orphan unowned CAS trace stays root-only
        assert.equal(
          resolveCatEntry(storeCtx.db, tracesDir, 'trace-orphan-4069', now + 100, {
            viewerActorId: 'w-cold',
          }),
          null,
        );
        assert.equal(
          resolveCatEntry(storeCtx.db, tracesDir, 'trace-orphan-4069', now + 100, {
            viewerActorId: 'agent1',
          })?.content,
          orphanBody,
        );

        // Unregistered / blank actors remain fail-closed across search, show, and inbox helpers
        for (const badActor of ['', '   ', 'unregistered-worker']) {
          assert.equal((await queries.searchAsync(token, 50, 'messages,inbox,memories', { actorId: badActor })).hits.length, 0);
          assert.equal(collectVisibleInboxActorIds(storeCtx.db, badActor)?.size, 0);
          assert.equal(canActorReadInboxActors(storeCtx.db, badActor, ['agent1']), false);
          assert.equal(
            resolveCatEntry(storeCtx.db, tracesDir, 'note11', now + 100, { viewerActorId: badActor }),
            null,
          );
          assert.equal(
            resolveCatEntry(storeCtx.db, tracesDir, `inbox:${ownerSeq}`, now + 100, { viewerActorId: badActor }),
            null,
          );
        }
      } finally {
        storeCtx.close();
      }
    } finally {
      db.close();
    }
  });
});
