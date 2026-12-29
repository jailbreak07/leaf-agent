import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  indexIssueInTx,
  indexMessageMetaInTx,
  openKernelDb,
  rebuildAllSearchIndexesInTx,
  upsertContextEmbeddingInTx,
} from '../../kernel/src/index.ts';
import {
  DEFAULT_EMBEDDING_DIMS,
  computeEmbeddingContentHash,
} from '../../platform/src/index.ts';
import {
  PinScopeValidationError,
  ReadOnlyStoreContext,
  SearchReadOnlyQueries,
  buildActorScopes,
  listPinnedNotesByScopes,
  listPinnedNotesForActor,
  matchesPinnedScopes,
  parseAndNormalizePinScope,
} from '../src/index.ts';
import { formatPinnedNoteScopeLabel } from '../src/gateway-record-ro.ts';
import { basisVec, createFullStoreFixture } from './helpers/db.ts';
import { useTempDirs } from './helpers/tmp.ts';

describe('pinned notes scope SSoT & search RBAC', () => {
  const { makeStoreEnv } = useTempDirs('leaf-pinned-notes-rbac-');

  it('accepts valid legacy/string scopes and JSON rule arrays', () => {
    const validStrings: Array<[string, string, boolean]> = [
      ['global', 'global', true],
      ['  workspace  ', 'workspace', true],
      ['all', 'all', true],
      ['owner', 'owner', true],
      ['*', '*', true],
      ['root', 'root', true],
      ['master', 'master', true],
      ['project', 'project', true],
      ['worker', 'worker', true],
      ['actor:agent1', 'actor:agent1', false],
      ['project:agent208', 'project:agent208', false],
      ['subtree:proj-a', 'subtree:proj-a', false],
      ['proj-1', 'proj-1', false],
      ['proj-alpha', 'proj-alpha', false],
      ['agent1', 'agent1', false],
      ['agent208', 'agent208', false],
      ['worker_2', 'worker_2', false],
    ];

    for (const [raw, expectedNorm, expectedWildcard] of validStrings) {
      const parsed = parseAndNormalizePinScope(raw);
      assert.equal(parsed.kind, 'string', `expected string kind for ${raw}`);
      assert.equal(parsed.normalized, expectedNorm);
      assert.equal(parsed.hasWildcard, expectedWildcard, `wildcard mismatch for ${raw}`);
    }

    const arrRoles = parseAndNormalizePinScope('[{"roles":["project","root"]}]');
    assert.equal(arrRoles.kind, 'rules');
    assert.equal(arrRoles.normalized, '[{"roles":["project","root"]}]');
    assert.equal(arrRoles.hasWildcard, true);

    const arrSubtree = parseAndNormalizePinScope('[{"subtree":["proj-a"],"exclude":["worker-2"]}]');
    assert.equal(arrSubtree.kind, 'rules');
    assert.equal(arrSubtree.normalized, '[{"subtree":["proj-a"],"exclude":["worker-2"]}]');
    assert.equal(arrSubtree.hasWildcard, false);

    const arrStrings = parseAndNormalizePinScope('["project","root"]');
    assert.equal(arrStrings.kind, 'rules');
    assert.equal(arrStrings.normalized, '["project","root"]');
    assert.equal(arrStrings.hasWildcard, true);
  });

  it('auto-normalizes single valid JSON rule objects into [rule]', () => {
    const objRoles = parseAndNormalizePinScope('{"roles":["project","root"]}');
    assert.equal(objRoles.kind, 'rules');
    assert.equal(objRoles.normalized, '[{"roles":["project","root"]}]');
    assert.equal(objRoles.hasWildcard, true);

    const objInclude = parseAndNormalizePinScope('{"include":["agent1","project:proj-a"]}');
    assert.equal(objInclude.kind, 'rules');
    assert.equal(objInclude.normalized, '[{"include":["agent1","project:proj-a"]}]');
    assert.equal(objInclude.hasWildcard, false);

    const objSubtree = parseAndNormalizePinScope('{"subtree":["proj-a"],"exclude":["worker-a2"]}');
    assert.equal(objSubtree.kind, 'rules');
    assert.equal(objSubtree.normalized, '[{"subtree":["proj-a"],"exclude":["worker-a2"]}]');
    assert.equal(objSubtree.hasWildcard, false);
  });

  it('rejects malformed JSON, unknown keys, empty rules, and garbage strings with INVALID_ARGUMENT', () => {
    const invalidScopes = [
      '', '   ', '{bad:1}', '{"bad":1}', '[{"bad":1}]', '[{"roles":["project"]', '{}', '[]', '[{}]',
      '{"roles":[]}', '{"roles":"project"}', '{"roles":["nonexistent_role"]}', '{"exclude":["agent9"]}',
      '{"include":["subtree:proj-a"]}', '{"subtree":["subtree:proj-a"]}', '[123]', '[null]', '[[]]',
      'unknown:proj-1', 'roles:[project]', 'role:project', 'actor:', 'project: ', 'subtree:',
      'hello world', 'proj-1,proj-2', 'null', 'true', 'false', '"global"',
      'globall', 'projcts', 'constructor', 'toString', 'prototype', 'valueOf', 'hasOwnProperty', '__proto__',
      '{"include":["globall"]}', '{"include":["constructor"]}', '{"subtree":["projcts"]}',
      '{"roles":["worker"],"exclude":["toString"]}', 'actor:constructor', 'project:prototype', 'subtree:hasOwnProperty',
    ];

    for (const bad of invalidScopes) {
      assert.throws(
        () => parseAndNormalizePinScope(bad),
        (err: unknown) => {
          assert.ok(err instanceof PinScopeValidationError, `expected PinScopeValidationError for ${JSON.stringify(bad)}`);
          assert.equal(err.code, 'INVALID_ARGUMENT');
          return true;
        },
        `Expected INVALID_ARGUMENT for invalid scope ${JSON.stringify(bad)}`,
      );
    }
  });

  it('matchesPinnedScopes and listPinnedNotesByScopes match both normalized rules and historical un-bracketed JSON objects', () => {
    const { dbPath } = makeStoreEnv('leaf-i3572-store-');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE messages_meta (
          id TEXT PRIMARY KEY,
          actor_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          summary TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          meta TEXT NOT NULL
        );
      `);
      const now = Date.now();
      const ins = db.prepare(
        `INSERT INTO messages_meta (id, actor_id, kind, summary, created_at, meta)
         VALUES (?, ?, 'note', ?, ?, ?)`,
      );
      ins.run(
        'note-legacy-obj', 'agent1', 'Legacy single-object rule', now - 10,
        JSON.stringify({
          systemPin: true, scope: '{"roles":["project","root"]}', topic: 'LegacyObj',
          content: 'Legacy single-object rule', pinnedBy: 'agent1', pinnedAt: now - 10,
        }),
      );
      ins.run(
        'note-norm-arr', 'agent1', 'Normalized array rule', now,
        JSON.stringify({
          systemPin: true, scope: parseAndNormalizePinScope('{"roles":["project","root"]}').normalized, topic: 'NormArr',
          content: 'Normalized array rule', pinnedBy: 'agent1', pinnedAt: now,
        }),
      );

      const projScopes = buildActorScopes({ id: 'agent208', kind: 'project', parentId: 'agent1', projectId: 'agent208' });
      const rootScopes = buildActorScopes({ id: 'agent1', kind: 'root' });
      const workerScopes = buildActorScopes({ id: 'worker-1', kind: 'worker', parentId: 'agent208', projectId: 'agent208' });

      assert.equal(matchesPinnedScopes('{"roles":["project","root"]}', projScopes), true);
      assert.equal(matchesPinnedScopes('{"roles":["project","root"]}', rootScopes), true);
      assert.equal(matchesPinnedScopes('{"roles":["project","root"]}', workerScopes), false);
      assert.equal(matchesPinnedScopes('{bad:1}', projScopes), false);

      assert.deepEqual(
        listPinnedNotesByScopes(db, projScopes, 50, { actorId: 'agent208', projectId: 'agent208' }).map((n) => n.id),
        ['note-norm-arr', 'note-legacy-obj'],
      );
      assert.deepEqual(
        listPinnedNotesByScopes(db, rootScopes, 50, { actorId: 'agent1' }).map((n) => n.id),
        ['note-norm-arr', 'note-legacy-obj'],
      );
      assert.deepEqual(
        listPinnedNotesByScopes(db, workerScopes, 50, { actorId: 'worker-1', projectId: 'agent208' }).map((n) => n.id),
        [],
      );
    } finally {
      db.close();
    }
  });

  it('enforces actor scope on systemPin notes across direct entity hit, lexical search, 1-hop graph expansion, and dense vector recall', async () => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-i3808-pin-rbac-');
    const db = openKernelDb(dbPath);
    const now = 1_790_000_000_000;
    const dims = DEFAULT_EMBEDDING_DIMS;

    try {
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
         VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
      );
      insActor.run('agent1', 'root', 'Master', null, null, now);
      insActor.run('proj1', 'worker', 'Proj1', 'agent1', null, now);
      insActor.run('proj2', 'worker', 'Proj2', 'agent1', null, now);
      insActor.run('w-proj1', 'worker', 'WProj1', 'proj1', 'proj1', now);
      insActor.run('w-other', 'worker', 'WOther', 'agent1', null, now);

      const issRes = db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES ('I808', 808, 'GraphAnchorToken808 hub', 'Connects to pinned notes', 'todo', 1, ?, ?, '{}')`,
        )
        .run(now, now);
      indexIssueInTx(db.raw, {
        rowid: Number(issRes.lastInsertRowid),
        id: 'I808',
        title: 'GraphAnchorToken808 hub',
        body: 'Connects to pinned notes',
      });

      const insNote = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
         VALUES (?, ?, 'assistant', 'note', ?, NULL, ?, ?)`,
      );
      const insEdge = db.raw.prepare(
        `INSERT INTO search_edges (src_kind, src_id, dst_kind, dst_id, edge_type, weight, valid_at, invalid_at, updated_at)
         VALUES ('issue', 'I808', 'note', ?, 'issue_note', 1.0, ?, NULL, ?)`,
      );

      const notes = [
        { id: 'note-pin-global', actorId: 'agent1', summary: 'PinSecretCommon808 global rule', meta: { systemPin: true, scope: 'global', content: 'PinSecretCommon808 GLOBAL_TOKEN_808' } },
        { id: 'note-pin-root', actorId: 'agent1', summary: 'PinSecretCommon808 root only policy', meta: { systemPin: true, scope: 'root', content: 'PinSecretCommon808 ROOT_SECRET_808' } },
        { id: 'note-pin-root-json', actorId: 'agent1', summary: 'PinSecretCommon808 json root rule', meta: { systemPin: true, scope: JSON.stringify([{ roles: ['root'] }]), content: 'PinSecretCommon808 JSON_ROOT_SECRET_808' } },
        { id: 'note-pin-proj1', actorId: 'proj1', summary: 'PinSecretCommon808 proj1 rule', meta: { systemPin: true, scope: 'project:proj1', content: 'PinSecretCommon808 PROJ1_PIN_808' } },
        { id: 'note-pin-proj2', actorId: 'proj2', summary: 'PinSecretCommon808 proj2 secret', meta: { systemPin: true, scope: 'project:proj2', content: 'PinSecretCommon808 PROJ2_SECRET_808' } },
        { id: 'note-pin-w-other', actorId: 'agent1', summary: 'PinSecretCommon808 actor w-other secret', meta: { systemPin: true, scope: 'actor:w-other', content: 'PinSecretCommon808 ACTOR_WOTHER_SECRET_808' } },
        { id: 'note-regular-open', actorId: 'agent1', summary: 'PinSecretCommon808 regular workspace note', meta: { content: 'PinSecretCommon808 REGULAR_OPEN_808' } },
      ];

      for (const n of notes) {
        const metaStr = JSON.stringify(n.meta);
        const r = insNote.run(n.id, n.actorId, n.summary, now, metaStr);
        indexMessageMetaInTx(db.raw, {
          rowid: Number(r.lastInsertRowid), id: n.id, actorId: n.actorId,
          role: 'assistant', kind: 'note', summary: n.summary, meta: metaStr,
        });
        insEdge.run(n.id, now, now);
        upsertContextEmbeddingInTx(db.raw, {
          docId: `note:${n.id}`, contentHash: computeEmbeddingContentHash(n.id),
          vector: basisVec(dims, 7), updatedAt: now,
        });
      }
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);
      const allExpected = [
        'note-pin-global', 'note-pin-root', 'note-pin-root-json',
        'note-pin-proj1', 'note-pin-proj2', 'note-pin-w-other', 'note-regular-open',
      ];

      for (const actorId of ['w-proj1', 'w-other', 'agent1']) {
        for (const id of ['note-pin-root', 'note-pin-proj1', 'note-pin-proj2', 'note-pin-w-other']) {
          const direct = await queries.searchAsync(id, 10, 'messages', { actorId });
          assert.equal(direct.hits.some((h) => h.id === id), true, `${actorId} should direct-hit ${id}`);
        }
        const lexIds = new Set((await queries.searchAsync('PinSecretCommon808', 20, 'messages', { actorId })).hits.map((h) => h.id));
        for (const expected of allExpected) {
          assert.equal(lexIds.has(expected), true, `${actorId} should lexically find ${expected}`);
        }
        const graphIds = new Set((await queries.searchAsync('GraphAnchorToken808', 20, 'all', { actorId })).hits.map((h) => h.id));
        assert.equal(graphIds.has('I808'), true);
        for (const expected of allExpected) {
          assert.equal(graphIds.has(expected), true, `${actorId} should graph-expand ${expected}`);
        }
        const dense = await queries.searchAsync('unrelated semantic probe', 20, 'messages', {
          actorId, dense: { enabled: true, queryVector: basisVec(dims, 7) },
        });
        const denseIds = new Set(dense.hits.map((h) => h.id));
        for (const expected of allExpected) {
          assert.equal(denseIds.has(expected), true, `${actorId} should dense-recall ${expected}`);
        }
      }

      for (const badActorId of ['', '   ', 'unregistered-actor']) {
        assert.equal((await queries.searchAsync('note-pin-root', 10, 'messages', { actorId: badActorId })).hits.length, 0);
        assert.equal((await queries.searchAsync('PinSecretCommon808', 20, 'messages', { actorId: badActorId })).hits.length, 0);
        assert.equal((await queries.searchAsync('GraphAnchorToken808', 20, 'all', { actorId: badActorId })).hits.length, 0);
        const denseBad = await queries.searchAsync('unrelated semantic probe', 20, 'messages', {
          actorId: badActorId, dense: { enabled: true, queryVector: basisVec(dims, 7) },
        });
        assert.equal(denseBad.hits.length, 0);
      }
    } finally {
      roCtx.close();
    }
  });

  it('prevents raw parentId root-note leak, evaluates roles strictly, and emits dream role', () => {
    const { dir, dbPath, tracesDir, rw } = createFullStoreFixture('leaf-pinned-p1-1-');
    try {
      const now = 1_776_000_000_000;
      const insActor = rw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
         VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
      );
      insActor.run('root', 'root', 'Master', null, null, now);
      insActor.run('proj-a', 'worker', 'ProjA', 'root', 'proj-a', now);
      insActor.run('worker-under-root', 'worker', 'WR', 'root', null, now);
      insActor.run('worker-proj-root', 'worker', 'WPR', 'root', 'root', now);
      insActor.run('worker-proj-a', 'worker', 'WPA', 'proj-a', 'proj-a', now);
      insActor.run('dream-proj-a-c4', 'worker', 'DreamA', 'proj-a', 'proj-a', now);

      const insNote = rw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, 'root', 'assistant', 'note', ?, ?, ?)`,
      );
      insNote.run('n-root-str', 'Root only', now + 1, JSON.stringify({ systemPin: true, scope: 'root', content: 'Root secret' }));
      insNote.run(
        'n-roles-rp',
        'Root+Proj only',
        now + 2,
        JSON.stringify({ systemPin: true, scope: '[{"roles":["root","project"]}]', content: 'Lead rule' }),
      );
      insNote.run(
        'n-excl-root',
        'All except root',
        now + 3,
        JSON.stringify({ systemPin: true, scope: '[{"roles":["*"],"exclude":["root"]}]', content: 'Non-root rule' }),
      );
      insNote.run(
        'n-subtree-root',
        'Subtree root',
        now + 4,
        JSON.stringify({ systemPin: true, scope: 'subtree:root', content: 'Everyone under root' }),
      );
      insNote.run(
        'n-subtree-proj-a',
        'Subtree proj-a',
        now + 5,
        JSON.stringify({ systemPin: true, scope: 'subtree:proj-a', content: 'Everyone under proj-a' }),
      );
      insNote.run(
        'n-dream-only',
        'Dream only',
        now + 6,
        JSON.stringify({ systemPin: true, scope: 'dream', content: 'Dream guidance' }),
      );
      insNote.run(
        'n-excl-dream',
        'ProjA except dream',
        now + 7,
        JSON.stringify({ systemPin: true, scope: '[{"subtree":["proj-a"],"exclude":["dream"]}]', content: 'No dream' }),
      );

      // Direct scope checks
      const workerRootScopes = buildActorScopes({ id: 'worker-under-root', kind: 'worker', parentId: 'root', projectId: null });
      assert.equal(workerRootScopes.includes('root'), false);
      assert.equal(matchesPinnedScopes('root', workerRootScopes), false);
      assert.equal(matchesPinnedScopes('[{"roles":["root","project"]}]', workerRootScopes), false);
      assert.equal(matchesPinnedScopes('[{"roles":["*"],"exclude":["root"]}]', workerRootScopes), true);

      // Strict item.roles evaluation (must NOT match arbitrary opts.actorId / opts.projectId)
      assert.equal(matchesPinnedScopes('[{"roles":["root"]}]', ['worker'], { actorId: 'root', projectId: 'root' }), false);
      assert.equal(matchesPinnedScopes('[{"roles":["project"]}]', ['worker'], { actorId: 'project', projectId: 'project' }), false);

      // Dream role emission
      const dreamScopes = buildActorScopes({ id: 'dream-proj-a-c4', kind: 'worker', parentId: 'proj-a', projectId: 'proj-a' });
      assert.equal(dreamScopes.includes('dream'), true);
      assert.equal(matchesPinnedScopes('dream', dreamScopes), true);
      assert.equal(matchesPinnedScopes('[{"roles":["*"],"exclude":["dream"]}]', dreamScopes), false);

      const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const rootIds = listPinnedNotesForActor(ctx.db, { id: 'root', kind: 'root' }).map((n) => n.id);
        assert.deepEqual(rootIds, ['n-subtree-root', 'n-roles-rp', 'n-root-str']);

        const wrIds = listPinnedNotesForActor(ctx.db, { id: 'worker-under-root', kind: 'worker', parentId: 'root', projectId: null }).map((n) => n.id);
        assert.deepEqual(wrIds, ['n-subtree-root', 'n-excl-root']);

        const wprIds = listPinnedNotesForActor(ctx.db, { id: 'worker-proj-root', kind: 'worker', parentId: 'root', projectId: 'root' }).map((n) => n.id);
        assert.deepEqual(wprIds, ['n-subtree-root', 'n-excl-root']);

        const wpaIds = listPinnedNotesForActor(ctx.db, { id: 'worker-proj-a', kind: 'worker', parentId: 'proj-a', projectId: 'proj-a' }).map((n) => n.id);
        assert.deepEqual(wpaIds, ['n-excl-dream', 'n-subtree-proj-a', 'n-excl-root']);

        const dreamIds = listPinnedNotesForActor(ctx.db, { id: 'dream-proj-a-c4', kind: 'worker', parentId: 'proj-a', projectId: 'proj-a' }).map((n) => n.id);
        assert.deepEqual(dreamIds, ['n-dream-only', 'n-subtree-proj-a', 'n-excl-root']);
      } finally {
        ctx.close();
      }
    } finally {
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('--scope memories searches active systemPin notes alongside legacy memories and honors unpinnedAt, --include-invalidated, and --as-of', async () => {
    const { dbPath, tracesDir } = makeStoreEnv('leaf-pinned-i4070-');
    const db = openKernelDb(dbPath);
    const tCreated = 1_790_000_000_000;
    const tMid = tCreated + 10_000;
    const tUnpinned = tCreated + 20_000;
    const tAfter = tCreated + 30_000;
    const token = 'PinnedMemoryScope4070';
    const shortToken = 'Q7';
    const dims = DEFAULT_EMBEDDING_DIMS;

    try {
      const insActor = db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
         VALUES (?, ?, ?, ?, ?, 'idle', ?)`,
      );
      insActor.run('agent1', 'root', 'Coordinator', null, null, tCreated);
      insActor.run('w1', 'worker', 'Worker', 'agent1', null, tCreated);

      const insNote = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, 'agent1', NULL, 'assistant', 'note', ?, NULL, 20, 0, ?, ?)`,
      );
      const addNote = (id: string, createdAt: number, content: string, metaExtra: Record<string, unknown>) => {
        const meta = { content, ...metaExtra };
        const r = insNote.run(id, content.slice(0, 80), createdAt, JSON.stringify(meta));
        indexMessageMetaInTx(db.raw, {
          rowid: Number(r.lastInsertRowid),
          id,
          actorId: 'agent1',
          role: 'assistant',
          kind: 'note',
          summary: content.slice(0, 80),
          meta,
        });
      };

      // 1. Actively pinned systemPin note (legacy `memories` table is intentionally 0 rows initially!)
      addNote('note401', tCreated, `${token} ${shortToken} active owner language rule`, {
        systemPin: true,
        scope: 'root',
        topic: 'Owner language rule',
        pinnedAt: tCreated,
      });

      // 2. Unpinned via note.unpin (`systemPin: false, unpinnedAt: tUnpinned`)
      addNote('note402', tCreated, `${token} ${shortToken} plain unpinned historical rule`, {
        systemPin: false,
        scope: 'global',
        topic: 'Plain unpinned rule',
        pinnedAt: tCreated,
        unpinnedAt: tUnpinned,
      });

      // 3. Legacy/manual unpinned shape (`systemPin: true, unpinnedAt: tUnpinned`)
      addNote('note403', tCreated, `${token} ${shortToken} legacy unpinnedAt rule`, {
        systemPin: true,
        scope: 'global',
        pinnedAt: tCreated,
        unpinnedAt: tUnpinned,
      });

      // 4. Superseded unpinned note (`systemPin: false, unpinnedAt: tUnpinned, invalidAt: tUnpinned`)
      addNote('note404', tCreated, `${token} ${shortToken} superseded old rule`, {
        systemPin: false,
        scope: 'global',
        pinnedAt: tCreated,
        unpinnedAt: tUnpinned,
        invalidAt: tUnpinned,
        supersededBy: 'note401',
      });

      // 5. Ordinary non-pinned note (must NEVER appear in `--scope memories`)
      addNote('note405', tCreated, `${token} ${shortToken} ordinary non-pinned note`, {});

      // Seed dense embeddings for note401 (active pin) and note405 (ordinary note)
      upsertContextEmbeddingInTx(db.raw, {
        docId: 'note:note401',
        contentHash: computeEmbeddingContentHash('note401'),
        vector: basisVec(dims, 11),
        updatedAt: tCreated,
      });
      upsertContextEmbeddingInTx(db.raw, {
        docId: 'note:note405',
        contentHash: computeEmbeddingContentHash('note405'),
        vector: basisVec(dims, 11),
        updatedAt: tCreated,
      });

      const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const queries = new SearchReadOnlyQueries(storeCtx);

        // Live `--scope memories` with 0-row legacy `memories` table: finds active pin for both root & worker
        for (const actorId of ['agent1', 'w1']) {
          const live = await queries.searchAsync(token, 20, 'memories', { actorId });
          const ids = live.hits.map((h) => h.id);
          assert.deepEqual(ids, ['note401'], `${actorId} live memories search must return only active systemPin note401`);

          // 2-char LIKE fallback also works
          const liveLike = await queries.searchAsync(shortToken, 20, 'memories', { actorId });
          assert.deepEqual(liveLike.hits.map((h) => h.id), ['note401']);

          // Direct entity ID lookup in `--scope memories`
          assert.deepEqual((await queries.searchAsync('note401', 10, 'memories', { actorId })).hits.map((h) => h.id), ['note401']);
          assert.deepEqual((await queries.searchAsync('note405', 10, 'memories', { actorId })).hits.map((h) => h.id), []);
        }

        // Dense recall under `--scope memories` recalls active systemPin note401, NOT ordinary note405
        const denseMem = await queries.searchAsync('unrelated semantic query', 20, 'memories', {
          actorId: 'w1',
          dense: { enabled: true, queryVector: basisVec(dims, 11) },
        });
        assert.deepEqual(denseMem.hits.map((h) => h.id), ['note401']);

        // Live `--include-invalidated`: includes active + all unpinned systemPin notes, still excludes ordinary note405
        const withInv = await queries.searchAsync(token, 20, 'memories', { actorId: 'w1', includeInvalidated: true });
        assert.deepEqual(withInv.hits.map((h) => h.id).sort(), ['note401', 'note402', 'note403', 'note404']);

        // `--as-of` before creation -> 0 hits
        const beforeCreate = await queries.searchAsync(token, 20, 'memories', { actorId: 'w1', asOfTs: tCreated - 1 });
        assert.equal(beforeCreate.hits.length, 0);

        // `--as-of tMid` (created <= tMid < unpinnedAt) -> all 4 were actively pinned at tMid
        const atMid = await queries.searchAsync(token, 20, 'memories', { actorId: 'w1', asOfTs: tMid });
        assert.deepEqual(atMid.hits.map((h) => h.id).sort(), ['note401', 'note402', 'note403', 'note404']);

        // `--as-of tAfter` (tAfter >= unpinnedAt, default) -> only note401 remains active
        const atAfter = await queries.searchAsync(token, 20, 'memories', { actorId: 'w1', asOfTs: tAfter });
        assert.deepEqual(atAfter.hits.map((h) => h.id), ['note401']);

        // `--as-of tAfter --include-invalidated` -> all 4 historical/active pins returned
        const atAfterInv = await queries.searchAsync(token, 20, 'memories', {
          actorId: 'w1',
          asOfTs: tAfter,
          includeInvalidated: true,
        });
        assert.deepEqual(atAfterInv.hits.map((h) => h.id).sort(), ['note401', 'note402', 'note403', 'note404']);

        // `--scope all` deduplicates note401 (never emits duplicate hits for the same note)
        const allRes = await queries.searchAsync(token, 20, 'all', { actorId: 'w1' });
        const note401Hits = allRes.hits.filter((h) => h.id === 'note401');
        assert.equal(note401Hits.length, 1, 'note401 must appear exactly once in --scope all');

        // Adding a second systemPin note in messages_meta returns both active pinned notes
        db.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
             VALUES ('note406', 'root', NULL, 'system', 'note', ?, NULL, 10, 0, ?, ?)`,
          )
          .run(
            `${token} second pin`,
            tCreated,
            JSON.stringify({
              systemPin: true,
              scope: 'global',
              topic: `${token} second topic`,
              content: `${token} second content`,
              pinnedBy: 'root',
              pinnedAt: tCreated,
            }),
          );
        rebuildAllSearchIndexesInTx(db.raw);

        const merged = await queries.searchAsync(token, 20, 'memories', { actorId: 'w1' });
        assert.deepEqual(merged.hits.map((h) => h.id).sort(), ['note401', 'note406']);
      } finally {
        storeCtx.close();
      }
    } finally {
      db.close();
    }
  });

  describe('pinned note scope labels', () => {
    const rootOnly = { workerVisible: false, visibility: 'root-only' as const, orphanedTarget: false };

    it('does not collapse excluded or compound dream rules into root-only labels', () => {
      const forbidden = new Set(['仅主对话', '主对话与项目助手']);
      for (const scope of [
        '[{"roles":["root"],"exclude":["actor:agent1"]}]',
        '[{"roles":["root","project"],"exclude":["dream"]}]',
        '[{"roles":["root","dream"]}]',
        '[{"roles":["root","project","dream"]}]',
      ]) {
        assert.equal(forbidden.has(formatPinnedNoteScopeLabel(scope, rootOnly)), false, scope);
      }
    });

    it('preserves established labels for simple role scopes', () => {
      assert.equal(formatPinnedNoteScopeLabel('[{"roles":["root","project"]}]', rootOnly), '主对话与项目助手');
      assert.equal(formatPinnedNoteScopeLabel('[{"roles":["dream"]}]', rootOnly), '仅后台整理');
    });
  });
});
