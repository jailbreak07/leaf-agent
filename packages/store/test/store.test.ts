import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { openKernelDb } from '../../kernel/src/index.ts';
import {
  AgentRoundsReadOnlyQueries,
  AgentsReadOnlyQueries,
  AUTOPILOT_HISTORY_KEYS,
  autopilotDirection,
  batchLoadAgentStats,
  batchLoadIssueDeps,
  buildActorPath,
  buildActorScopes,
  buildInboxReceipt,
  buildIssueHistory,
  CANONICAL_ISSUE_STATUSES,
  CAS_CODEC,
  classifySystemFeedItem,
  CLOSED_ISSUE_SQL,
  CLOSED_ISSUE_STATUSES,
  collectActorAncestors,
  DEFAULT_CAS_CACHE_MAX_BYTES,
  DEFAULT_CAS_CACHE_MAX_ENTRIES,
  deriveNoteTopic,
  EMPTY_OBJ,
  estimateNoteTokens,
  EXPIRED_TOOL_PLACEHOLDER,
  extractPromptTokensFromTuple,
  FeedReadOnlyQueries,
  getDbSchemaVersion,
  getTableColumns,
  getTableIndexes,
  getTraceBlobPath,
  hasTable,
  hasTableColumn,
  INBOX_SEQ_BASE,
  inferRecordKind,
  isCanonicalIssueStatus,
  isClosedIssueStatus,
  isIssueDeferred,
  isIssueReadyToRun,
  IssueNotesIndex,
  listPinnedNotesByScopes,
  queryBootstrapRawSnapshot,
  listPinnedNotesForActor,
  matchesPinnedScopes,
  normalizeDeferUntil,
  normalizeIssueId,
  normalizeIssueStatus,
  openReadOnlyDb,
  OverviewReadOnlyQueries,
  parseJsonObject,
  parseParticipants,
  projectIssueListItem,
  queryActorStatusSnapshot,
  queryIssueDetail,
  queryIssueList,
  queryIssueListPage,
  queryLatestIssueReceipts,
  queryPendingInboxRows,
  queryPendingTimedInboxRows,
  queryPsActorsSnapshot,
  queryWaitTargetState,
  readAutopilotDiscovery,
  readAutopilotUntil,
  ReadOnlyLocalStore,
  ReadOnlyStoreContext,
  readTrace,
  readTraceBlob,
  readTraceText,
  requireValidIssueId,
  resolveCatEntry,
  resolveMetaSteps,
  safeParseJson,
  safeParseJsonOrEmpty,
  SearchReadOnlyQueries,
  sliceRecordText,
  traceFilePath,
  withPinnedDbSchema,
  withReadOnlyDb,
} from '../src/index.ts';
import { getCachedPreparedStatement } from '../src/db.ts';
import { createFullStoreFixture } from './helpers/db.ts';

function makeFixture(): { dir: string; dbPath: string; tracesDir: string; rw: DatabaseSync } {
  return createFullStoreFixture('leaf-store-pkg-', { withIssuesFts: true });
}

it('requires an explicit opt-in and a live lease for automatic discovery', t => {
  const db = openKernelDb(':memory:');
  t.after(() => db.close());
  const rw = db.raw;
  const allow = (now: number) => readAutopilotDiscovery(rw, readAutopilotUntil(rw, now));
  const write = rw.prepare('INSERT OR REPLACE INTO kernel_meta(key, val, updated_at) VALUES (?, ?, 1)');
  write.run('autopilotUntil', '500');
  assert.equal(allow(1), false);
  write.run('autopilotDiscovery', 'true');
  assert.equal(allow(1), false);
  write.run('autopilotDiscovery', '1');
  assert.equal(allow(1), true);
  assert.equal(allow(500), false);
  assert.ok(AUTOPILOT_HISTORY_KEYS.includes('autopilotDiscovery'));
  for (const mode of ['timed', 'continuous'] as const) {
    assert.doesNotMatch(autopilotDirection(mode), /discovery skill/);
    assert.match(autopilotDirection(mode, true), /When none are ready, use the discovery skill/);
  }
  assert.match(autopilotDirection('once'), /discovery skill.*one round.*stop/);
});

function writeCasFixture(
  rw: DatabaseSync,
  tracesDir: string,
  id: string,
  text: string,
  opts: { codec?: 'zstd' | 'raw'; expiresAt?: number | null; pinned?: boolean; createdAt?: number } = {},
): { sha256: string; blobPath: string } {
  const codec = opts.codec ?? 'zstd';
  const buf = Buffer.from(text, 'utf8');
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const blobPath = traceFilePath(tracesDir, sha256, codec);
  fs.mkdirSync(path.dirname(blobPath), { recursive: true });
  const payload = codec === 'zstd' ? zstdCompressSync(buf) : buf;
  fs.writeFileSync(blobPath, payload);
  rw.prepare(
    `INSERT INTO trace_index (id, sha256, bytes, compressed_bytes, codec, created_at, expires_at, pinned)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    sha256,
    buf.byteLength,
    payload.byteLength,
    codec,
    opts.createdAt ?? 1000,
    opts.expiresAt ?? null,
    opts.pinned ? 1 : 0,
  );
  return { sha256, blobPath };
}

describe('@leaf/store db primitives', () => {
  it('opens strict read-only handles, rejects writes, and inspects columns', () => {
    const { dir, dbPath, rw } = makeFixture();
    try {
      const ro = openReadOnlyDb(dbPath, { busyTimeoutMs: 2000, cacheSizeKb: 4096 });
      try {
        assert.throws(
          () => ro.exec(`INSERT INTO actors (id, kind, name, updated_at) VALUES ('w1', 'worker', 'w1', 1)`),
          /readonly|attempt to write/i,
        );
        const cols = getTableColumns(ro, 'actors');
        assert.ok(cols.has('id'));
        assert.ok(cols.has('read_only'));
        assert.equal(hasTableColumn(ro, 'actors', 'issue_id'), true);
        assert.equal(hasTableColumn(ro, 'actors', 'no_such_col'), false);
        assert.throws(() => getTableColumns(ro, 'actors; DROP TABLE actors'), /Invalid SQLite table name/);
      } finally {
        ro.close();
      }

      const count = withReadOnlyDb(dbPath, (db) => {
        const row = db.prepare('SELECT COUNT(*) AS c FROM actors').get() as { c: number };
        return Number(row.c);
      });
      assert.equal(count, 0);
    } finally {
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('provides EMPTY_OBJ, parseJsonObject, and safeParseJson', () => {
    assert.ok(Object.isFrozen(EMPTY_OBJ));
    assert.deepEqual(EMPTY_OBJ, {});
    assert.deepEqual(parseJsonObject('{"a":1}'), { a: 1 });
    assert.deepEqual(parseJsonObject('[1,2,3]'), {});
    assert.deepEqual(parseJsonObject('not-json'), {});
    assert.deepEqual(parseJsonObject(null), {});
    assert.deepEqual(safeParseJson('[1,2]'), [1, 2]);
    assert.equal(safeParseJson('bad'), undefined);
    assert.equal(safeParseJson('bad', 42), 42);
  });

  it('caches schema probes and statements inside withPinnedDbSchema and invalidates across external DDL', () => {
    const { dir, dbPath, rw } = makeFixture();
    try {
      const ro = openReadOnlyDb(dbPath, { busyTimeoutMs: 2000, cacheSizeKb: 4096 });
      try {
        const executed: string[] = [];
        let recording = false;
        const origPrepare = ro.prepare.bind(ro);
        ro.prepare = ((sql: string) => {
          const stmt = origPrepare(sql);
          for (const method of ['get', 'all'] as const) {
            const orig = stmt[method].bind(stmt);
            stmt[method] = ((...args: unknown[]) => {
              if (recording) executed.push(sql.replace(/\s+/g, ' ').trim());
              return (orig as (...a: unknown[]) => unknown)(...args);
            }) as typeof stmt[typeof method];
          }
          return stmt;
        }) as typeof ro.prepare;

        // Cold population outside pin
        assert.equal(hasTable(ro, 'actors'), true);
        assert.equal(hasTable(ro, 'dynamic_ext_table'), false);
        assert.equal(hasTableColumn(ro, 'actors', 'issue_id'), true);
        assert.equal(hasTableColumn(ro, 'actors', 'extra_col'), false);
        assert.equal(getTableIndexes(ro, 'actors').has('idx_dynamic_actors_name'), false);
        assert.notEqual(getCachedPreparedStatement(ro, 'SELECT id FROM actors LIMIT 1'), null);

        // Warm pinned scope: at most 1 PRAGMA schema_version and 0 sqlite_master/table_info/index_list probes
        executed.length = 0;
        recording = true;
        withPinnedDbSchema(ro, () => {
          for (let i = 0; i < 4; i += 1) {
            assert.equal(hasTable(ro, 'actors'), true);
            assert.equal(hasTable(ro, 'dynamic_ext_table'), false);
            assert.equal(hasTableColumn(ro, 'actors', 'issue_id'), true);
            assert.equal(getTableColumns(ro, 'actors').has('id'), true);
            assert.equal(getTableIndexes(ro, 'actors').has('idx_dynamic_actors_name'), false);
            assert.notEqual(getDbSchemaVersion(ro), null);
            assert.notEqual(getCachedPreparedStatement(ro, 'SELECT id FROM actors LIMIT 1'), null);
          }
        });
        recording = false;

        const schemaProbes = executed.filter((s) => /PRAGMA schema_version/i.test(s));
        const catalogProbes = executed.filter((s) => /sqlite_master|table_info|index_list/i.test(s));
        assert.equal(schemaProbes.length, 1, `expected 1 PRAGMA schema_version in pinned scope, got ${schemaProbes.length}`);
        assert.equal(catalogProbes.length, 0, `expected 0 warm catalog probes in pinned scope, got ${catalogProbes.join('; ')}`);

        // External DDL must invalidate all cached metadata and prepared statements immediately
        rw.exec(`
          CREATE TABLE dynamic_ext_table (k TEXT PRIMARY KEY);
          ALTER TABLE actors ADD COLUMN extra_col TEXT;
          CREATE INDEX idx_dynamic_actors_name ON actors(name);
        `);
        assert.equal(hasTable(ro, 'dynamic_ext_table'), true);
        assert.equal(hasTableColumn(ro, 'actors', 'extra_col'), true);
        assert.equal(getTableIndexes(ro, 'actors').has('idx_dynamic_actors_name'), true);
        assert.notEqual(getCachedPreparedStatement(ro, 'SELECT k FROM dynamic_ext_table LIMIT 1'), null);

        // External DROP TABLE must invalidate back to false / null immediately
        rw.exec(`DROP TABLE dynamic_ext_table;`);
        assert.equal(hasTable(ro, 'dynamic_ext_table'), false);
        assert.equal(getCachedPreparedStatement(ro, 'SELECT k FROM dynamic_ext_table LIMIT 1'), null);
      } finally {
        ro.close();
      }
    } finally {
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('@leaf/store cas-ro primitives', () => {
  it('reads zstd and raw blobs and handles hit/expired/missing_index/missing_blob', () => {
    const { dir, dbPath, tracesDir, rw } = makeFixture();
    try {
      assert.equal(CAS_CODEC, 'zstd');
      const now = 10_000;
      const zst = writeCasFixture(rw, tracesDir, 'tool1', 'hello zstd world', {
        codec: 'zstd',
        expiresAt: now + 5000,
      });
      assert.equal(zst.blobPath, getTraceBlobPath(tracesDir, zst.sha256));

      const raw = writeCasFixture(rw, tracesDir, 'tool2', 'hello raw world', {
        codec: 'raw',
        expiresAt: now + 5000,
      });
      assert.ok(raw.blobPath.endsWith('.raw'));

      writeCasFixture(rw, tracesDir, 'tool3', 'expired body', {
        codec: 'zstd',
        expiresAt: now - 1,
        pinned: false,
      });
      writeCasFixture(rw, tracesDir, 'tool4', 'pinned past expiry', {
        codec: 'zstd',
        expiresAt: now - 1,
        pinned: true,
      });
      const purged = writeCasFixture(rw, tracesDir, 'tool5', 'to be deleted', {
        codec: 'zstd',
        expiresAt: now + 5000,
      });
      fs.unlinkSync(purged.blobPath);

      withReadOnlyDb(dbPath, (ro) => {
        const hit1 = readTrace(ro, tracesDir, 'tool1', now);
        assert.equal(hit1.hit, true);
        if (hit1.hit) assert.equal(hit1.content, 'hello zstd world');

        assert.equal(readTraceText(ro, tracesDir, 'tool2', now), 'hello raw world');
        assert.equal(readTraceText({ raw: ro }, tracesDir, 'tool4', now), 'pinned past expiry');

        const exp = readTrace(ro, tracesDir, 'tool3', now);
        assert.equal(exp.hit, false);
        if (!exp.hit) {
          assert.equal(exp.reason, 'expired');
          assert.equal(exp.content, EXPIRED_TOOL_PLACEHOLDER);
        }

        const missIdx = readTrace(ro, tracesDir, 'tool999', now);
        assert.equal(missIdx.hit, false);
        if (!missIdx.hit) assert.equal(missIdx.reason, 'missing_index');

        const missBlob = readTrace(ro, tracesDir, 'tool5', now);
        assert.equal(missBlob.hit, false);
        if (!missBlob.hit) assert.equal(missBlob.reason, 'missing_blob');

        assert.equal(readTraceBlob(tracesDir, 'deadbeef'.repeat(8), 'zstd'), undefined);
        assert.throws(() => readTraceBlob(tracesDir, 'deadbeef', 'zstd'), /Invalid trace sha256/);
        assert.throws(() => readTraceBlob(tracesDir, zst.sha256, 'gzip'), /Unsupported trace codec/);
      });
    } finally {
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('@leaf/store issue-status helpers', () => {
  it('normalizes canonical and legacy issue statuses, participants, deferrals, and IDs', () => {
    assert.deepEqual([...CANONICAL_ISSUE_STATUSES], ['todo', 'doing', 'done', 'cancelled']);
    assert.deepEqual([...CLOSED_ISSUE_STATUSES], ['done', 'cancelled']);
    assert.equal(isCanonicalIssueStatus('doing'), true);
    assert.equal(isCanonicalIssueStatus('open'), false);
    assert.equal(isClosedIssueStatus('done'), true);
    assert.equal(isClosedIssueStatus('closed'), true);
    assert.equal(isClosedIssueStatus('todo'), false);

    assert.equal(normalizeIssueStatus('in_progress'), 'doing');
    assert.equal(normalizeIssueStatus('waiting'), null);
    assert.equal(normalizeIssueStatus('open', { stage: 'doing' }), 'doing');
    assert.equal(normalizeIssueStatus('closed', { closeReason: 'not_planned' }), 'cancelled');
    assert.equal(normalizeIssueStatus('closed'), 'done');
    assert.equal(normalizeIssueStatus('bogus'), null);

    assert.deepEqual(parseParticipants('["a","b","a"," "]'), ['a', 'b']);
    assert.deepEqual(parseParticipants('x, y, x'), ['x', 'y']);

    assert.equal(normalizeDeferUntil('forever'), -1);
    assert.equal(normalizeDeferUntil('none'), null);
    assert.equal(isIssueDeferred(-1, 100), true);
    assert.equal(isIssueDeferred(200, 100), true);
    assert.equal(isIssueDeferred(50, 100), false);

    assert.equal(normalizeIssueId('i3532'), 'I3532');
    assert.equal(normalizeIssueId(''), null);
    assert.equal(normalizeIssueId('I0'), undefined);
    assert.equal(requireValidIssueId('I42'), 'I42');
    assert.throws(() => requireValidIssueId('bad'), /Invalid issueId/);
  });
});

describe('@leaf/store pinned-notes helpers', () => {
  it('evaluates scopes, subtrees, exclusions, and ordering on system-pinned notes', () => {
    const { dir, dbPath, rw } = makeFixture();
    try {
      rw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', 1000)`,
      ).run('root', 'root', 'root', null, null);
      rw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', 1000)`,
      ).run('proj1', 'worker', 'Project 1', 'root', null);
      rw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', 1000)`,
      ).run('lead1', 'worker', 'Lead 1', 'proj1', 'proj1');
      rw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', 1000)`,
      ).run('worker1', 'worker', 'Worker 1', 'lead1', 'proj1');

      rw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES ('pin1', 'root', 'assistant', 'note', 'summary', 100, ?)`,
      ).run(
        JSON.stringify({
          systemPin: true,
          scope: 'subtree:proj1',
          topic: 'Proj Rule',
          content: 'Subtree pinned note',
          pinnedBy: 'root',
          pinnedAt: 101,
          sources: ['msg1'],
        }),
      );
      rw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES ('mem2', 'root', 'system', 'note', 'Worker Tip', 95, ?)`,
      ).run(
        JSON.stringify({
          systemPin: true,
          scope: '[{"roles":["worker"],"exclude":["other"]}]',
          topic: 'Worker Tip',
          content: 'Role-scoped pin ok',
          pinnedBy: 'root',
          pinnedAt: 95,
          sources: ['m2'],
        }),
      );
      rw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES ('pin-global', 'root', 'system', 'note', 'Global Rule', 90, ?)`,
      ).run(
        JSON.stringify({
          systemPin: true,
          scope: 'global',
          topic: 'Global Rule',
          content: 'Global pin ok',
          pinnedBy: 'root',
          pinnedAt: 90,
          sources: [],
        }),
      );

      assert.equal(deriveNoteTopic('# Hello World\nsecond line'), 'Hello World');
      assert.ok(estimateNoteTokens('hello world') >= 1);

      withReadOnlyDb(dbPath, (ro) => {
        const ancestors = collectActorAncestors(ro, 'worker1');
        assert.deepEqual(ancestors, ['proj1', 'lead1']);

        const scopes = buildActorScopes({ id: 'worker1', kind: 'worker', parentId: 'proj1', projectId: 'proj1' });
        assert.equal(matchesPinnedScopes('subtree:proj1', scopes, { actorId: 'worker1', ancestorIds: ancestors }), true);
        assert.equal(
          matchesPinnedScopes('[{"subtree":["proj1"],"exclude":["worker1"]}]', scopes, {
            actorId: 'worker1',
            ancestorIds: ancestors,
          }),
          false,
        );

        const notes = listPinnedNotesForActor(ro, {
          id: 'worker1',
          kind: 'worker',
          parentId: 'proj1',
          projectId: 'proj1',
        });
        assert.equal(notes.length, 3);
        assert.equal(notes[0].id, 'pin1');
        assert.equal(notes[0].source, 'note');
        assert.equal(notes[0].content, 'Subtree pinned note');
        assert.equal(notes[1].id, 'mem2');
        assert.equal(notes[1].source, 'note');
        assert.equal(notes[2].id, 'pin-global');

        const limited = listPinnedNotesByScopes(ro, ['global'], 1);
        assert.equal(limited.length, 1);
        assert.equal(limited[0]?.id, 'pin-global');
      });
    } finally {
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('@leaf/store ReadOnlyLocalStore & queries.ts', () => {
  it('selects active actors before applying the default 100-row limit', () => {
    const { dir, dbPath, tracesDir, rw } = makeFixture();
    const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const insert = rw.prepare("INSERT INTO actors (id, kind, name, status, updated_at) VALUES (?, 'worker', ?, ?, ?)");
      insert.run('long', 'long', 'running', 1);
      for (let i = 0; i < 120; i++) insert.run(`done-${i}`, `done-${i}`, 'exited', i + 2);
      const queries = new AgentsReadOnlyQueries(ctx);
      const history = queries.listAgents();
      assert.equal(history.agents.length, 100);
      assert.ok(history.agents.every(a => a.status === 'exited'));
      const active = queries.listAgents({ activeOnly: true });
      assert.deepEqual(active.agents.map(a => a.id), ['long']);
      assert.equal(active.total, 1);
      assert.equal(active.more, false);
    } finally {
      ctx.close();
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prioritizes eligible roots before LIMIT and keeps FIFO within each group', () => {
    const { dir, dbPath, tracesDir, rw } = makeFixture();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
    try {
      for (const id of ['w2', 'r2', 'w1', 'r1', 'running', 'future']) {
        rw.prepare('INSERT INTO actors (id, kind, name, status, updated_at) VALUES (?, ?, ?, ?, 1)')
          .run(id, id.startsWith('w') ? 'worker' : 'root', id, id === 'running' ? 'running' : 'idle');
        rw.prepare("INSERT INTO inbox (target_actor_id, sender_id, kind, deliver_at, created_at) VALUES (?, 'user', 'goal', ?, 1)")
          .run(id, id === 'future' ? 101 : 1);
      }
      assert.deepEqual(store.findCandidateActors(100), ['r2', 'r1', 'w2', 'w1']);
      assert.deepEqual(store.findCandidateActors(100, new Set(), 0, 1), ['r2']);
      assert.deepEqual(store.findCandidateActors(100, new Set(['r2']), 0, 1), ['r1']);
      assert.deepEqual(store.findCandidateActors(100, new Set(['r1', 'r2'])), ['w2', 'w1']);
    } finally {
      store.close();
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports ReadOnlyLocalStore end-to-end reads, caching, and candidate discovery', () => {
    const { dir, dbPath, tracesDir, rw } = makeFixture();
    let now = 50_000;
    try {
      rw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, read_only, updated_at)
         VALUES ('a1', 'worker', 'Worker A', 'root', 'p1', 'idle', 'test-model', '/tmp', 100, 12, 1, 50000)`,
      ).run();
      rw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
         VALUES ('a1', 'root', 'goal', 'I1', '{"goal":"ship it"}', 'now', 40000, 39000)`,
      ).run();
      writeCasFixture(rw, tracesDir, 'tool1', 'tool output cached', { expiresAt: 90_000 });
      rw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES ('m1', 'a1', 'tool', 'tool_result', 'sum', 'tool1', 10, 0, 41000, '{}')`,
      ).run();
      rw.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at)
         VALUES ('a1', 'm1', 'tool', 1, 1, 10, 'tool1', 41000, 41000)`,
      ).run();
      rw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at)
         VALUES ('I1', 1, 'Parent', 'body', 'doing', 1, 'a1', 1000, 2000)`,
      ).run();
      rw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, parent_id, created_at, updated_at)
         VALUES ('I2', 2, 'Child', 'child body', 'todo', 2, 'I1', 1001, 2001)`,
      ).run();
      rw.prepare(`INSERT INTO issue_deps (issue_id, blocked_by_id) VALUES ('I1', 'I2')`).run();
      rw.prepare(
        `INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (50000, 'actor', 'a1', 'upsert', '{}')`,
      ).run();

      const store = new ReadOnlyLocalStore({ dbPath, tracesDir, now: () => now });
      try {
        const actor = store.actors.get('a1');
        assert.equal(actor?.id, 'a1');
        assert.equal(actor?.name, 'Worker A');

        assert.deepEqual(store.findCandidateActors(now), ['a1']);
        assert.deepEqual(store.findCandidateActors(now, new Set(['a1'])), []);

        assert.equal(store.inbox.peek('a1').length, 1);
        assert.equal(store.inbox.sentSince('root', 0).length, 1);
        assert.equal(store.view.entries('a1', true).length, 1);
        assert.equal(store.issues.get('I1')?.title, 'Parent');
        assert.deepEqual(store.issues.listBlockedBy('I1'), ['I2']);
        assert.equal(store.issues.listChildren('I1').length, 1);
        assert.equal(store.lastSyncSeq(), 1);
        assert.equal(store.actorLatestSyncSeq('a1'), 1);

        const first = store.withReadBatch(() => {
          assert.equal(store.messages.get('m1')?.traceId, 'tool1');
          return store.messages.readBody('m1');
        });
        assert.equal(first.text, 'tool output cached');
        assert.equal(first.fromCache, false);

        const second = store.traces.readBody('tool1');
        assert.equal(second.text, 'tool output cached');
        assert.equal(second.fromCache, true);

        const missingTool = store.traces.readBody('tool404');
        assert.equal(missingTool.expired, true);
        assert.equal(missingTool.text, EXPIRED_TOOL_PLACEHOLDER);

        const missingMsg = store.traces.readBody('msg404');
        assert.equal(missingMsg.corrupt, true);

        const stats = store.stats();
        assert.equal(stats.ipcReads, 0);
        assert.equal(stats.casHits, 1);
        assert.equal(stats.expiredPlaceholders, 1);
      } finally {
        store.close();
      }
    } finally {
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('executes shared CLI read-only queries accurately', () => {
    const { dir, dbPath, tracesDir, rw } = makeFixture();
    const now = 100_000;
    try {
      rw.exec(`
        CREATE TABLE turn_attempts (
          actor_id TEXT, attempt_id TEXT, status TEXT, PRIMARY KEY (actor_id, attempt_id)
        );
        CREATE TABLE turn_attempt_inbox (
          actor_id TEXT, attempt_id TEXT, inbox_seq INTEGER, status TEXT,
          PRIMARY KEY (actor_id, inbox_seq, attempt_id)
        );
      `);
      rw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, status_line, model, work_dir, issue_id, updated_at)
         VALUES ('root', 'root', 'Root', NULL, NULL, 'idle', NULL, 'm0', '/w', NULL, 90000)`,
      ).run();
      rw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, status_line, model, work_dir, issue_id, updated_at)
         VALUES ('w1', 'worker', 'Worker1', 'root', 'p1', 'running', 'working', 'm1', '/w1', 'I10', 95000)`,
      ).run();
      rw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, updated_at)
         VALUES ('w2', 'worker', 'Worker2', 'root', 'p1', 'exited', 80000)`,
      ).run();
      rw.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, trace_id, created_at, updated_at)
         VALUES ('w1', 'msg1', 'message', 1, 1, 42, NULL, 91000, 91000)`,
      ).run();
      rw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, trace_id, created_at, meta)
         VALUES ('note1', 'root', 'assistant', 'note', 'sum', NULL, 91000, '{"content":"inline note content"}')`,
      ).run();
      rw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES ('cmp1', 'root', 'assistant', 'compact', 'compacted', 92000, '{}')`,
      ).run();
      writeCasFixture(rw, tracesDir, 'tool7', 'cas trace body', { expiresAt: now + 60_000 });
      rw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, created_at)
         VALUES ('w1', 'user', 'message', NULL, '{"text":"hello w1"}', 95000, NULL, 95000)`,
      ).run();
      rw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, created_at)
         VALUES ('w1', 'root', 'timer', NULL, '{"body":"later"}', 150000, 'k1', 96000)`,
      ).run();
      rw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, created_at)
         VALUES ('root', 'root', 'issue_say', 'I10', '{"text":"progress note"}', 94000, NULL, 94000)`,
      ).run();
      rw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, participants, defer_until, created_at, updated_at, meta)
         VALUES ('I10', 10, 'Extract store package', 'FTS trigram searchable body', 'doing', 1, 'w1', '["w1","root"]', NULL, 90000, 95000, '{"result":"wip"}')`,
      ).run();
      rw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, defer_until, created_at, updated_at)
         VALUES ('I11', 11, 'Done blocker', 'finished', 'done', 2, NULL, NULL, 89000, 91000)`,
      ).run();
      rw.prepare(`INSERT INTO issue_deps (issue_id, blocked_by_id) VALUES ('I10', 'I11')`).run();
      rw.prepare(`INSERT INTO actor_waits (id, actor_id, status) VALUES ('wait1', 'root', 'waiting')`).run();

      withReadOnlyDb(dbPath, (ro) => {
        // resolveCatEntry
        assert.equal(resolveCatEntry(ro, tracesDir, 'tool7', now)?.content, 'cas trace body');
        assert.equal(resolveCatEntry(ro, tracesDir, 'note1', now)?.content, 'inline note content');
        assert.equal(resolveCatEntry(ro, tracesDir, 'inbox:w1:1', now)?.content, 'hello w1');
        assert.equal(resolveCatEntry(ro, tracesDir, 'tool999', now)?.content, EXPIRED_TOOL_PLACEHOLDER);
        assert.equal(resolveCatEntry(ro, tracesDir, 'unknown-entry', now), null);

        // queryActorStatusSnapshot
        const snap = queryActorStatusSnapshot(ro, 'root', now);
        assert.equal(snap.compactCount, 1);
        assert.equal(snap.completedCompacts, 1);
        assert.equal(snap.contextWindowTokens, null);
        assert.equal(snap.compactAtTokens, 200_000);
        assert.equal(snap.contextUtilizationPct, null);
        assert.equal(snap.isFreshPostCompactSession, true);
        assert.equal(snap.openIssues, 1);
        assert.equal(snap.waitingCount, 1);

        // queryIssueList (active, FTS >=3 chars, LIKE <3 chars, invalid status)
        const active = queryIssueList(ro, { status: 'active', participantId: 'w1', nowMs: now });
        assert.equal(active.length, 1);
        assert.equal(active[0].id, 'I10');
        assert.deepEqual(active[0].participants, ['w1', 'root']);

        const fts = queryIssueList(ro, { status: 'all', grep: 'trigram', nowMs: now });
        assert.equal(fts.length, 1);
        assert.equal(fts[0].id, 'I10');

        const shortLike = queryIssueList(ro, { status: 'all', grep: 'FT', nowMs: now });
        assert.equal(shortLike.length, 1);

        assert.throws(() => queryIssueList(ro, { status: 'not_a_real_status' }), /Unknown --status filter/);

        // queryIssueDetail
        const detail = queryIssueDetail(ro, 'I10', 5);
        assert.ok(detail);
        assert.equal(detail.blockers.length, 1);
        assert.equal(detail.replies.length, 1);
        assert.equal(detail.replies[0].text, 'progress note');
        assert.equal(detail.meta.result, 'wip');
        assert.equal(queryIssueDetail(ro, 'I999'), null);

        // queryWaitTargetState
        assert.equal(queryWaitTargetState(ro, 'issue', 'I11').satisfied, true);
        assert.equal(queryWaitTargetState(ro, 'issue', 'I10').satisfied, false);
        assert.equal(queryWaitTargetState(ro, 'agent', 'w2').satisfied, true);
        assert.equal(queryWaitTargetState(ro, 'agent', 'w1').satisfied, false);
        assert.equal(queryWaitTargetState(ro, 'owner', 'w1').satisfied, true);
        assert.equal(queryWaitTargetState(ro, 'owner', 'root').satisfied, false);

        // buildActorPath & queryPsActorsSnapshot
        const psFull = queryPsActorsSnapshot(ro, { showAll: false, showFull: true });
        assert.equal(psFull.actors.length, 2);
        const w1Row = psFull.actors.find((a) => a.id === 'w1');
        assert.equal(w1Row?.path, 'Root / Worker1');
        assert.equal(
          buildActorPath('w1', new Map([['root', { id: 'root', name: 'Root', parent_id: null }], ['w1', { id: 'w1', name: 'Worker1', parent_id: 'root' }]])),
          'Root / Worker1',
        );

        // queryPendingInboxRows & queryPendingTimedInboxRows
        const ready = queryPendingInboxRows(ro, 'w1', now);
        assert.equal(ready.length, 1);
        assert.equal(ready[0].sender_id, 'user');
        // A terminal attempt cannot hide a retry even if its child still says running.
        rw.exec("INSERT INTO turn_attempts VALUES ('w1', 'a', 'interrupted')");
        rw.prepare("INSERT INTO turn_attempt_inbox VALUES ('w1', 'a', ?, 'running')").run(ready[0].seq);
        assert.deepEqual(queryPendingInboxRows(ro, 'w1', now), ready);
        const timedW1 = queryPendingTimedInboxRows(ro, 'w1', now, false);
        assert.equal(timedW1.length, 1);
        assert.equal(timedW1[0].dedup_key, 'k1');
        const timedAll = queryPendingTimedInboxRows(ro, 'other', now, true);
        assert.equal(timedAll.length, 1);
      });
    } finally {
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('@leaf/store Layer-1 Gateway read-only query modules', () => {
  it('supports ReadOnlyStoreContext, issues/deps/notes/receipts, agents/rounds, search/CAS, feed, and overview queries', async () => {
    const { dir, dbPath, tracesDir, rw } = createFullStoreFixture('leaf-store-gw-ro-', {
      withIssuesFts: true,
    });
    try {

      const now = 1_750_000_000_000;
      rw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, issue_id, status, model, budget_cents, spent_cents, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'root', 'root', 'Master', null, null, null, 'idle', 'claude', 10000, 120, now,
      );
      rw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, issue_id, status, model, budget_cents, spent_cents, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'w1', 'worker', 'WorkerOne', 'root', 'p1', 'I1', 'running', 'claude', 5000, 50, now + 50,
      );
      rw.prepare(`INSERT INTO actors (id, kind, name, parent_id, project_id, issue_id, status, model, budget_cents, spent_cents, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'cmd1', 'command', 'Watcher', 'root', 'p1', null, 'running', null, -1, 0, now + 60,
      );

      rw.prepare(`INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'I1', 1, 'Migrate gateway store', 'Move RO SQLite queries into @leaf/store', 'doing', 1, 'w1', now - 1000, now, JSON.stringify({ stage: 'doing' }),
      );
      rw.prepare(`INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'I2', 2, 'Blocker issue', 'Already closed blocker', 'done', 2, 'root', now - 2000, now - 500, '{}',
      );
      rw.prepare(`INSERT INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES ('I1', 'I2', ?)`).run(now - 900);

      writeCasFixture(rw, tracesDir, 'tool42', 'line1\nline2\nline3');
      rw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'note1', 'w1', 't1', 'assistant', 'note', 'Issue progress note', null, 12, 1, now + 10, JSON.stringify({ issue: 'I1', content: 'Detailed progress note' }),
      );
      rw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'tool42', 'w1', 't1', 'assistant', 'tool', 'Ran check', 'tool42', 20, 2, now + 20, JSON.stringify({ tool: 'bash', ok: true }),
      );
      rw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'msg1', 'root', 't2', 'assistant', 'message', 'All checks green', null, 15, 3, now + 30, JSON.stringify({ to: 'user', kind: 'report' }),
      );

      rw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'w1', 'user', 'user_message', 'I1', JSON.stringify({ text: 'Please finish migration' }), now, null, now + 40,
      );
      rw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'user', 'root', 'report', 'I1', JSON.stringify({ text: 'Migration ready for review' }), now, null, now + 45,
      );
      rw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'root', 'im:slack:u1', 'user_message', null, JSON.stringify({ text: 'Ping', conversationId: 'conv-123' }), now + 60_000, null, now + 48,
      );

      rw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        'mem1',
        'root',
        null,
        'system',
        'note',
        'Store Layer',
        null,
        10,
        0,
        now + 5,
        JSON.stringify({
          systemPin: true,
          scope: 'global',
          topic: 'Store Layer',
          content: 'Keep @leaf/store strictly Layer-1',
          sources: ['note1'],
          pinnedBy: 'root',
          pinnedAt: now + 5,
        }),
      );
      rw.prepare(`INSERT INTO actor_waits (id, actor_id, wait_kind, until_at, next_hint, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
        'wait1', 'w1', 'until', now + 120_000, 'recheck build', 'waiting', now,
      );
      rw.prepare(`INSERT INTO sync_actions (ts, entity_type, entity_id, op, payload) VALUES (?, ?, ?, ?, ?)`).run(
        now, 'issue', 'I1', 'create', JSON.stringify({ title: 'Migrate gateway store', status: 'doing' }),
      );

      const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir, buildId: 'test-build' });
      try {
        assert.equal(CLOSED_ISSUE_SQL, "('done', 'cancelled')");
        assert.equal(ctx.consoleSeenCol, 'console_seen_at');
        assert.equal(ctx.getRootActorId(), 'root');
        assert.equal(ctx.getLatestSyncSeq(), 1);
        assert.ok(ctx.getLatestFeedSeq() > INBOX_SEQ_BASE);

        // Issues, deps, notes, receipts, history
        const page = queryIssueListPage(ctx, { state: 'open' });
        assert.equal(page.counts.open, 1);
        assert.equal(page.counts.closed, 1);
        assert.equal(page.rows.length, 1);
        const deps = batchLoadIssueDeps(ctx.db, ['I1', 'I2']);
        assert.deepEqual(deps.blockedByMap.get('I1'), ['I2']);
        assert.deepEqual(deps.blocksMap.get('I2'), ['I1']);
        assert.equal(isIssueReadyToRun(ctx.db, 'open', ['I2']), true);
        const projected = projectIssueListItem(page.rows[0]!, 'root', new Set(['I1']), deps.blockedByMap, deps.blocksMap);
        assert.equal(projected.state, 'open');
        assert.equal(projected.stage, 'doing');
        assert.equal(projected.column, 'doing');
        assert.equal(projected.assignee, 'w1');
        assert.deepEqual(projected.blockedBy, ['I2']);
        assert.deepEqual(projected.blocks, []);
        assert.equal(projected.createdBy, 'root');
        assert.equal(projected.createdAt, now - 1000);
        assert.equal(projected.updatedAt, now);
        assert.equal('body' in projected, false);
        for (const retiredKey of [
          'handle', 'no', 'note', 'versions', 'notes', 'sources', 'dependsOn',
          'unlocks', 'ready', 'changes', 'progress', 'summary', 'card', 'preview',
          'updatedBy', 'stateAt',
        ]) {
          assert.equal(retiredKey in projected, false, `retired v1 field ${retiredKey} must be omitted`);
        }

        const notesIdx = new IssueNotesIndex(ctx);
        assert.equal(notesIdx.getNotesForIssue('I1').length, 1);
        assert.equal(notesIdx.getNotesForIssue('I1')[0]?.text, 'Detailed progress note');

        const receiptRes = queryLatestIssueReceipts(ctx.db, ['I1'], 'root');
        assert.equal(receiptRes.hasLiveInbox.has('I1'), true);
        assert.equal(buildInboxReceipt({ seq: 1, target_actor_id: 'w1', created_at: now + 40 }, undefined, 'root').replyId, 'inbox:1');

        const hist = buildIssueHistory(
          projected,
          projected.meta,
          [{ seq: 1, ts: now, entity_type: 'issue', entity_id: 'I1', op: 'create', payload: { title: 'Migrate gateway store' } }],
          { rootId: 'root', metaNote: 'body:I1', createdBy: 'root', updatedBy: 'root', defaultStage: 'doing', blockedBy: ['I2'] },
        );
        assert.equal(hist.length, 1);
        assert.equal(hist[0]?.type, 'created');

        // buildIssueHistory preserves explicit user/worker actors, detects reopen transitions,
        // and recovers legacy close actors from issue_close_events when sync_actions lacks `by`.
        const histI5103 = buildIssueHistory(
          { ...projected, id: 'I5103', num: 5103, title: 'User close & reopen' },
          {},
          [
            { seq: 10, ts: now, entity_type: 'issue', entity_id: 'I5103', op: 'upsert', payload: { status: 'todo', createdBy: 'user', by: 'user', action: 'create' } },
            { seq: 11, ts: now + 1000, entity_type: 'issue', entity_id: 'I5103', op: 'upsert', payload: { status: 'done', closeEventId: 77 } },
            { seq: 12, ts: now + 2000, entity_type: 'issue', entity_id: 'I5103', op: 'upsert', payload: { status: 'todo', by: 'user', action: 'reopen' } },
            { seq: 13, ts: now + 3000, entity_type: 'issue', entity_id: 'I5103', op: 'upsert', payload: { status: 'doing', by: 'w1', action: 'update' } },
            { seq: 14, ts: now + 4000, entity_type: 'issue', entity_id: 'I5103', op: 'upsert', payload: { status: 'done', by: 'w1', action: 'close', closeEventId: 78 } },
            { seq: 15, ts: now + 5000, entity_type: 'issue', entity_id: 'I5103', op: 'upsert', payload: { status: 'todo' } },
          ],
          {
            rootId: 'root',
            metaNote: 'body:I5103',
            createdBy: 'user',
            updatedBy: 'root',
            defaultStage: 'todo',
            blockedBy: [],
            closeEvents: [
              { id: 78, status: 'done', closedBy: 'w1', inboxSeq: 202, createdAt: now + 4000 },
              { id: 77, status: 'done', closedBy: 'user', inboxSeq: 201, createdAt: now + 1000 },
            ],
          },
        );
        assert.deepEqual(
          histI5103.map((e) => ({ type: e.type, by: e.by, stage: e.stage })),
          [
            { type: 'created', by: 'user', stage: 'todo' },
            { type: 'closed', by: 'user', stage: 'done' },
            { type: 'reopened', by: 'user', stage: 'todo' },
            { type: 'updated', by: 'w1', stage: 'doing' },
            { type: 'closed', by: 'w1', stage: 'done' },
            { type: 'reopened', by: 'root', stage: 'todo' },
          ],
        );

        // Agents, batch stats, rounds
        const agentStats = batchLoadAgentStats(ctx.db, ['root', 'w1']);
        assert.equal(agentStats.kidsStatsMap.get('root')?.kids, 2);
        const agentsRo = new AgentsReadOnlyQueries(ctx);
        assert.equal(queryBootstrapRawSnapshot(ctx.db, { actorSelectCols: ctx.actorSelectCols }).issueRows.length, 1);
        assert.equal(agentsRo.getSync(0, 10).actions.length, 1);
        assert.equal(agentsRo.listAgents({ kind: 'worker' }).agents[0]?.issueId, 'I1');
        assert.equal(agentsRo.listPendingUserInbox(now + 100).length, 1);
        assert.equal(agentsRo.getLatestInboundConversation('slack'), 'conv-123');
        assert.equal(agentsRo.getHealth().openIssuesCount, 1);

        const roundsRo = new AgentRoundsReadOnlyQueries(ctx);
        const rounds = roundsRo.listAgentRounds('w1', 10);
        assert.equal(rounds.rounds.length, 2);

        // Search & cold CAS record read
        const searchRo = new SearchReadOnlyQueries(ctx);
        const found = await searchRo.searchAsync('Layer-1', 10, 'memories');
        assert.equal(found.hits.length, 1);
        assert.equal(found.hits[0]?.kind, 'message');
        assert.equal(found.hits[0]?.message_kind, 'note');
        const toolView = searchRo.readRecord('tool42', { lines: '2-3', now });
        assert.equal(toolView?.text, 'line2\nline3');
        assert.equal(searchRo.readRecord('tool999', { now })?.expired, true);
        assert.equal(searchRo.listNotes().notes.length, 2);
        assert.equal(searchRo.getNoteById('mem1')?.summary, 'Store Layer');

        // Feed & inbox row lookup
        const feedRo = new FeedReadOnlyQueries(ctx);
        const recent = feedRo.readUnifiedRecentFeed(10, 'root');
        assert.ok(recent.length >= 2);
        assert.equal(feedRo.getInboxRowBySeq(1)?.ref, 'inbox:1');

        // Settings (overview_blocks retired -> always {}), timers
        const overviewRo = new OverviewReadOnlyQueries(ctx);
        assert.equal(overviewRo.listTimers(now).timers.length, 2);

        // Record helper spot checks
        assert.equal(classifySystemFeedItem('Hook foo (ok)'), 'hook');
        assert.equal(inferRecordKind('tool42'), 'tool');
        assert.equal(safeParseJsonOrEmpty('{}'), EMPTY_OBJ);
        assert.equal(sliceRecordText('a\nb\nc', { lines: '1-2' }).text, 'a\nb');
      } finally {
        ctx.close();
      }
    } finally {
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('A2: findLatestCompactId (<5ms on 1,200 large rows) and listRecentByActor (limit/kinds/afterSeq)', () => {
    const { dir, dbPath, tracesDir, rw } = makeFixture();
    try {
      rw.exec(
        `CREATE INDEX IF NOT EXISTS idx_messages_actor_created ON messages_meta(actor_id, created_at);
         CREATE INDEX IF NOT EXISTS idx_messages_actor_kind_created ON messages_meta(actor_id, kind, created_at);`,
      );
      const insertMsg = rw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const bigPayload = JSON.stringify({
        blob: 'A'.repeat(12_000),
        runtimeId: 'rt-1',
      });
      const baseTs = 1_700_000_000_000;
      rw.exec('BEGIN');
      for (let i = 1; i <= 1200; i += 1) {
        const isCompact = i === 300 || i === 950;
        insertMsg.run(
          isCompact ? `cmp-${i}` : `m-${i}`,
          'actor-big',
          `t-${i}`,
          isCompact ? 'system' : i % 2 === 0 ? 'assistant' : 'user',
          isCompact ? 'compact' : i % 2 === 0 ? 'assistant' : 'user',
          `summary-${i}`,
          null,
          100,
          0,
          baseTs + i,
          isCompact ? JSON.stringify({ content: `handoff-${i}` }) : bigPayload,
        );
      }
      rw.exec('COMMIT');

      const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        // Warm prepared statement, then measure findLatestCompactId
        const firstId = store.messages.findLatestCompactId('actor-big');
        assert.equal(firstId, 'cmp-950');
        assert.equal(store.findLatestCompactId('actor-none'), null);

        const t0 = performance.now();
        const found = store.messages.findLatestCompactId('actor-big');
        const elapsedMs = performance.now() - t0;
        assert.equal(found, 'cmp-950');
        assert.ok(
          elapsedMs < 5,
          `expected findLatestCompactId on 1,200 large rows to run in <5ms, took ${elapsedMs.toFixed(2)}ms`,
        );

        // listRecentByActor: bounded DESC order
        const recent5 = store.messages.listRecentByActor('actor-big', { limit: 5 });
        assert.deepEqual(
          recent5.map((m) => m.id),
          ['m-1200', 'm-1199', 'm-1198', 'm-1197', 'm-1196'],
        );

        // listRecentByActor: filtered by kinds
        const recentCompacts = store.messages.listRecentByActor('actor-big', {
          limit: 10,
          kinds: ['compact'],
        });
        assert.deepEqual(
          recentCompacts.map((m) => m.id),
          ['cmp-950', 'cmp-300'],
        );
        assert.deepEqual(store.messages.listRecentByActor('actor-big', { kinds: [] }), []);

        // listRecentByActor: filtered by afterSeq (SQLite rowid)
        const cmpRow = rw
          .prepare(`SELECT rowid FROM messages_meta WHERE id = 'cmp-950'`)
          .get() as { rowid: number };
        const afterCompact = store.messages.listRecentByActor('actor-big', {
          limit: 3,
          kinds: ['assistant'],
          afterSeq: cmpRow.rowid,
        });
        assert.deepEqual(
          afterCompact.map((m) => m.id),
          ['m-1200', 'm-1198', 'm-1196'],
        );
      } finally {
        store.close();
      }
    } finally {
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('A2: ReadOnlyLocalStore.casCache enforces bounded LRU by entry count, byte budget, promotion on hit, and skips oversized blobs', () => {
    const { dir, dbPath, tracesDir, rw } = makeFixture();
    try {
      const writeCas = (text: string): string => {
        const buf = Buffer.from(text, 'utf8');
        const sha = crypto.createHash('sha256').update(buf).digest('hex');
        const fp = getTraceBlobPath(tracesDir, sha);
        fs.mkdirSync(path.dirname(fp), { recursive: true });
        fs.writeFileSync(fp, zstdCompressSync(buf));
        return sha;
      };

      // 1. Verify defaults are 256 entries / 32 MiB
      assert.equal(DEFAULT_CAS_CACHE_MAX_ENTRIES, 256);
      assert.equal(DEFAULT_CAS_CACHE_MAX_BYTES, 32 * 1024 * 1024);

      // 2. LRU promotion on read hit + maxEntries eviction (limit = 3)
      const shaA = writeCas('alpha-payload');
      const shaB = writeCas('bravo-payload');
      const shaC = writeCas('charlie-payload');
      const shaD = writeCas('delta-payload');

      const entryStore = new ReadOnlyLocalStore({
        dbPath,
        tracesDir,
        casCacheMaxEntries: 3,
        casCacheMaxBytes: 1024 * 1024,
      });
      try {
        assert.equal(entryStore.traces.readBlobText(shaA), 'alpha-payload');
        assert.equal(entryStore.traces.readBlobText(shaB), 'bravo-payload');
        assert.equal(entryStore.traces.readBlobText(shaC), 'charlie-payload');
        assert.equal(entryStore.stats().casReads, 3);
        assert.equal(entryStore.stats().casHits, 0);

        // Hit shaA -> promotes shaA to MRU (LRU order is now B, C, A)
        assert.equal(entryStore.traces.readBlobText(shaA), 'alpha-payload');
        assert.equal(entryStore.stats().casHits, 1);

        // Insert shaD -> must evict shaB (oldest unused), keeping C, A, D
        assert.equal(entryStore.traces.readBlobText(shaD), 'delta-payload');
        assert.equal(entryStore.stats().casReads, 4);

        // shaA is still cached (hit!), shaB was evicted (miss -> casReads increments)
        assert.equal(entryStore.traces.readBlobText(shaA), 'alpha-payload');
        assert.equal(entryStore.stats().casHits, 2);
        assert.equal(entryStore.stats().casReads, 4);

        assert.equal(entryStore.traces.readBlobText(shaB), 'bravo-payload');
        assert.equal(entryStore.stats().casReads, 5);
      } finally {
        entryStore.close();
      }

      // 3. Byte-budget eviction (accurate UTF-8 byte length) + skipping oversized single entries
      const utf8Ten = '你好世界!!'; // 4*3 + 2 = 14 bytes
      const sha1 = writeCas(utf8Ten); // 14 bytes
      const sha2 = writeCas('b'.repeat(14)); // 14 bytes
      const sha3 = writeCas('c'.repeat(14)); // 14 bytes
      const shaOversized = writeCas('Z'.repeat(64)); // 64 bytes > maxBytes=30

      const byteStore = new ReadOnlyLocalStore({
        dbPath,
        tracesDir,
        casCacheMaxEntries: 100,
        casCacheMaxBytes: 30,
      });
      try {
        assert.equal(byteStore.traces.readBlobText(sha1), utf8Ten);
        assert.equal(byteStore.traces.readBlobText(sha2), 'b'.repeat(14));

        // Reading oversized blob returns its text cleanly, skips caching, and does NOT evict existing entries
        assert.equal(byteStore.traces.readBlobText(shaOversized), 'Z'.repeat(64));

        // Reading sha3 (14 bytes) exceeds 30-byte budget (28+14=42) -> evicts oldest (sha1), keeping sha2+sha3 (28 bytes)
        assert.equal(byteStore.traces.readBlobText(sha3), 'c'.repeat(14));

        const hitsBefore = byteStore.stats().casHits;
        assert.equal(byteStore.traces.readBlobText(sha2), 'b'.repeat(14));
        assert.equal(byteStore.stats().casHits, hitsBefore + 1, 'sha2 must remain cached');

        const readsBefore = byteStore.stats().casReads;
        assert.equal(byteStore.traces.readBlobText(sha1), utf8Ten);
        assert.equal(byteStore.stats().casReads, readsBefore + 1, 'sha1 must have been evicted by byte cap');
      } finally {
        byteStore.close();
      }

      // 4. Verify non-finite cache options fall back to defaults cleanly
      const guardedStore = new ReadOnlyLocalStore({
        dbPath,
        tracesDir,
        casCacheMaxEntries: Number.NaN,
        casCacheMaxBytes: Number.POSITIVE_INFINITY,
      });
      try {
        assert.equal(guardedStore.traces.readBlobText(shaA), 'alpha-payload');
        assert.equal(guardedStore.traces.readBlobText(shaA), 'alpha-payload');
        assert.equal(guardedStore.stats().casHits, 1);
      } finally {
        guardedStore.close();
      }

      // 5. Verify resolveMetaSteps & readTraceBlob security/safety guards:
      //    strict lowercase SHA-256, corrupt zstd, non-array JSON, on-disk size cap, and 32 MiB zstd bomb cap
      assert.equal(resolveMetaSteps({ stepsCasSha256: '../etc/passwd' }, tracesDir), undefined);
      assert.equal(resolveMetaSteps({ stepsCasSha256: '0'.repeat(64) }, tracesDir), undefined);

      // Strict lowercase SHA-256 rejects uppercase hex even if a matching blob exists on disk
      const validStepsSha = writeCas(JSON.stringify([{ kind: 'thinking', text: 'ok' }]));
      assert.deepEqual(resolveMetaSteps({ stepsCasSha256: validStepsSha }, tracesDir), [
        { kind: 'thinking', text: 'ok' },
      ]);
      assert.equal(
        resolveMetaSteps({ stepsCasSha256: validStepsSha.toUpperCase() }, tracesDir),
        undefined,
        'uppercase SHA-256 must be rejected by strict lowercase regex',
      );

      // Malformed / corrupt zstd bytes at a valid lowercase sha path -> returns undefined cleanly
      const corruptSha = 'a'.repeat(64);
      const corruptPath = getTraceBlobPath(tracesDir, corruptSha);
      fs.mkdirSync(path.dirname(corruptPath), { recursive: true });
      fs.writeFileSync(corruptPath, Buffer.from('not-valid-zstd-payload-!@#$'));
      assert.equal(resolveMetaSteps({ stepsCasSha256: corruptSha }, tracesDir), undefined);

      // Valid zstd containing non-array JSON -> returns undefined cleanly
      const nonArraySha = writeCas(JSON.stringify({ not: 'an-array' }));
      assert.equal(resolveMetaSteps({ stepsCasSha256: nonArraySha }, tracesDir), undefined);

      // On-disk stat size cap -> readTraceBlob throws ERR_TRACE_BLOB_TOO_LARGE and resolveMetaSteps returns undefined
      const diskCapSha = writeCas(JSON.stringify([{ kind: 'tool', output: 'x'.repeat(2048) }]));
      assert.throws(
        () => readTraceBlob(tracesDir, diskCapSha, 'zstd', { maxDiskBytes: 16 }),
        /exceeds max disk size/,
      );
      assert.equal(
        resolveMetaSteps({ stepsCasSha256: diskCapSha }, tracesDir, { maxDiskBytes: 16 }),
        undefined,
      );

      // Real 33 MiB zstd bomb (~1 KB on disk) rejected by default 32 MiB zstdDecompressSync maxOutputLength cap
      const bombJson = `["${'a'.repeat(33 * 1024 * 1024)}"]`;
      const bombSha = writeCas(bombJson);
      assert.throws(
        () => readTraceBlob(tracesDir, bombSha, 'zstd'),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE',
      );
      assert.equal(
        resolveMetaSteps({ stepsCasSha256: bombSha }, tracesDir),
        undefined,
        '33 MiB zstd bomb must return undefined cleanly instead of OOMing',
      );
    } finally {
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('extractPromptTokensFromTuple honors legacy additive engine markers before subset heuristics and avoids cold cacheWrite double-counting', () => {
    // 1. Legacy additive rows where input >= cacheRead and total_tokens = input + output:
    //    MUST stay additive (input + cacheRead = 100k), NOT misclassified as subset (80k).
    const baseUsage = { inputTokens: 80_000, outputTokens: 2_000, cacheReadTokens: 20_000, totalTokens: 82_000 };
    const makeTuple = (overrides: {
      agySessionId?: string | null;
      runtimeMode?: string | null;
      continuationKey?: string | null;
      delegateProvider?: string | null;
      engine?: string | null;
    }) => [
      baseUsage, 80_000, null, 20_000, 0, 2_000, null, 82_000, null,
      overrides.agySessionId ?? null,
      overrides.runtimeMode ?? null,
      overrides.continuationKey ?? null,
      overrides.delegateProvider ?? null,
      overrides.engine ?? null,
    ];
    for (const marker of [
      { agySessionId: 'sess-legacy-1' },
      { runtimeMode: 'agy-cli' },
      { continuationKey: 'agy' },
      { continuationKey: 'claude' },
      { engine: 'pool:agy' },
      { engine: 'delegate:claude' },
    ]) {
      const res = extractPromptTokensFromTuple(makeTuple(marker));
      assert.equal(res.promptTokens, 100_000, `marker ${JSON.stringify(marker)} must stay additive`);
      assert.equal(res.cacheReadTokens, 20_000);
    }

    // 2. Legacy cold cache-write row (cacheRead === 0 && cacheWrite > 0):
    //    subsetByTotal must match so cacheWriteTokens is NOT double-counted (50k, not 95k).
    const legacyPiCoreColdWrite = extractPromptTokensFromTuple([
      { inputTokens: 50_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 45_000, totalTokens: 51_000 },
      50_000, null, 0, 45_000, 1_000, null, 51_000, null, null, null, null, null, null,
    ]);
    assert.equal(legacyPiCoreColdWrite.promptTokens, 50_000);
    assert.equal(legacyPiCoreColdWrite.cacheReadTokens, 0);

    // 3. Antigravity ACP row with explicit subset flag (`inputTokensIncludesCache: true`):
    //    even with `agySessionId` / `delegate:agy` markers present, cached tokens must NOT be double-added.
    const agyAcpSubset = extractPromptTokensFromTuple([
      {
        inputTokens: 1_000,
        outputTokens: 300,
        cacheReadTokens: 800,
        totalTokens: 1_300,
        inputTokensIncludesCache: true,
      },
      1_000, null, 800, 0, 300, 1_000, 1_300, null,
      'acp-sess-1', 'agy-cli', 'agy', 'agy', 'delegate:agy',
    ]);
    assert.equal(agyAcpSubset.promptTokens, 1_000);
    assert.equal(agyAcpSubset.uncachedInputTokens, 200);
    assert.equal(agyAcpSubset.cacheReadTokens, 800);
    assert.equal(agyAcpSubset.outputTokens, 300);
  });

  it('P2-10: gates listAgents nextAfter by useRowidOrder', () => {
    const { dir, dbPath, tracesDir, rw } = createFullStoreFixture('leaf-store-p2-10-');
    try {
      const now = 1_776_000_000_000;
      const insActor = rw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insActor.run('root', 'root', 'Master', null, null, 'idle', 2000, 30, now);
      insActor.run('proj-alpha', 'worker', 'Alpha', 'root', null, 'idle', 1000, 120, now + 10);
      insActor.run('w-alpha', 'worker', 'WA', 'proj-alpha', 'proj-alpha', 'idle', 500, 80, now + 20);
      insActor.run('ex1', 'worker', 'Ex1', 'proj-alpha', 'proj-alpha', 'exited', -1, 0, now + 30);
      insActor.run('ex2', 'worker', 'Ex2', 'proj-alpha', 'proj-alpha', 'exited', -1, 0, now + 40);
      insActor.run('ex3', 'worker', 'Ex3', 'proj-alpha', 'proj-alpha', 'exited', -1, 0, now + 50);

      const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        // listAgents: default updated_at order must NOT emit nextAfter
        const agentsRo = new AgentsReadOnlyQueries(ctx);
        const pageUpdatedAt = agentsRo.listAgents({ status: 'idle', limit: 2 });
        assert.equal(pageUpdatedAt.more, true);
        assert.ok(pageUpdatedAt.nextCursor);
        assert.equal(pageUpdatedAt.nextAfter, undefined);

        // listAgents: rowid order (status='exited') MUST emit nextAfter
        const pageExited = agentsRo.listAgents({ status: 'exited', limit: 2 });
        assert.equal(pageExited.more, true);
        assert.equal(typeof pageExited.nextAfter, 'number');
      } finally {
        ctx.close();
      }
    } finally {
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('worker history keeps the first brief and only delivered coordinator mail across tool windows', () => {
  const { dir, dbPath, tracesDir, rw: db } = createFullStoreFixture();
  try {
    db.exec(`INSERT INTO actors (id,kind,name,parent_id) VALUES
      ('chief','root','Chief',NULL), ('p','project','Project','chief'), ('w','worker','Worker','p')`);
    const insert = db.prepare(`INSERT INTO inbox (target_actor_id,sender_id,kind,ref_id,payload,created_at,deliver_at)
      VALUES (?, ?, ?, 'I1', ?, 10, ?)`);
    const send = (from: string, kind: string, payload: unknown, to = 'w', due = 10) =>
      insert.run(to, from, kind, JSON.stringify(payload), due);
    send('p', 'delegate', { goal: 'original goal', text: 'fallback', workDir: 'private' });
    send('p', 'message', { body: 'follow-up' });
    send('chief', 'issue_say', { text: 'handoff' });
    send('w', 'message', { body: 'submitted', end: true }, 'p');
    send('p', 'message', { body: 'future' }, 'w', Date.now() + 60_000);
    send('p', 'message', { body: 'cancelled', _schedule: { cancelled: true } });
    send('p', 'issue_say', { text: 'copy', cc: true });
    send('p', 'alarm', { text: 'alarm' });
    send('p', 'message', { workDir: 'no fallback to payload' });
    send('sibling', 'message', { body: 'unrelated' });
    send('w', 'message', { body: 'unrelated' }, 'sibling');
    send('chief', 'message', { body: 'project only' }, 'p');
    const ro = new AgentRoundsReadOnlyQueries(new ReadOnlyStoreContext({ db, dbPath, tracesDir }));
    const mail = (limit: number) => ro.listAgentRounds('w', limit).workerMessages?.map(m => m.text);
    assert.deepEqual(mail(10)?.sort(), ['follow-up', 'handoff', 'original goal', 'submitted']);
    assert.deepEqual(mail(1), ['original goal', 'handoff', 'submitted']);
    assert.equal(ro.listAgentRounds('p').workerMessages, undefined);
    assert.equal(ro.listAgentRounds('chief').workerMessages, undefined);
    db.exec(`UPDATE inbox SET drained_at=11 WHERE seq=1;
      INSERT INTO messages_meta(id,actor_id,turn_id,role,kind,summary,created_at,meta)
      VALUES ('u','w','t','user','user','internal envelope',15,'{"inboxSeq":1}'),
        ('a','w','t','assistant','delegate','internal answer',16,'{"steps":[{"kind":"thinking","text":"private"},{"kind":"tool","toolName":"ls","ts":12,"output":"private"}]}')`);
    const history = ro.listAgentRounds('w');
    const brief = { ref: 'inbox:1', from: 'p', at: 10, text: 'original goal', inboxKind: 'delegate' };
    assert.deepEqual(history.rounds[1].trigger, { kind: 'user', refs: ['u'], messages: [brief] });
    assert.deepEqual(history.rounds[0].actions, [{ kind: 'call', ref: 'a:tool:1', at: 12, gist: 'ls', ok: true, turnId: 't' }]);
    assert.equal(history.rounds[0].reply, undefined);
    assert.doesNotMatch(JSON.stringify(history), /internal|private/);
    assert.deepEqual(mail(1), ['original goal', 'handoff', 'submitted']);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('listAgentRounds assigns unique IDs for runner-inline-1 turns and restores real calls, durationMs, and tokens', () => {
  const { dir, dbPath, tracesDir, rw: db } = createFullStoreFixture('leaf-i4981-rounds-');
  try {
    db.prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', 1000)`).run();
    const ins = db.prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
       VALUES (?, 'root', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const baseTs = 1_700_000_000_000;
    // Turn 1: inline agy turn with 3 tool calls, same-ms commitTurn timestamps, and real LLM usage (18,854 vs char/4 estimate 43)
    ins.run('inbox:root:1', 'turn:inline:1', 'user', 'user', 'Check repo', null, 12, 0, baseTs, JSON.stringify({ inboxSeq: 1 }));
    ins.run(
      'msg:runner-inline-1:1000-aaaa:s1:a1',
      'turn:inline:1',
      'assistant',
      'assistant',
      'Checked repo and created I1',
      null,
      43,
      9,
      baseTs,
      JSON.stringify({
        runtimeMode: 'agy-cli',
        durationMs: 16_200,
        timing: { turnWallMs: 16_200, toolCallCount: 3 },
        usage: {
          inputTokens: 12_000,
          cacheReadTokens: 6_000,
          cacheWriteTokens: 0,
          outputTokens: 854,
          totalTokens: 18_854,
          inputTokensIncludesCache: false,
        },
        steps: [
          { kind: 'thinking', text: 'private-chain-of-thought' },
          { kind: 'tool', toolName: 'read_file', summary: 'Read SKILL.md', ts: baseTs - 8_000, status: 'ok', output: 'private-raw-output' },
          { kind: 'tool', toolName: 'bash', summary: 'Run checks', ts: baseTs - 4_000, status: 'ok' },
          { kind: 'tool', toolName: 'ctx_issue', summary: 'Create I1', ts: baseTs - 1_000, status: 'ok' },
        ],
      }),
    );

    // Turn 2: spilled reply trace_id with 0 tool calls and cache-inclusive usage (must not double-count cache or inflate calls)
    ins.run('inbox:root:2', 'turn:inline:2', 'user', 'user', 'Summarize', null, 10, 0, baseTs + 10_000, JSON.stringify({ inboxSeq: 2 }));
    ins.run(
      'msg:runner-inline-1:1000-aaaa:s2:a1',
      'turn:inline:2',
      'assistant',
      'assistant',
      'Long summary reply',
      'agycli-spilled-reply-2',
      20,
      4,
      baseTs + 10_000,
      JSON.stringify({
        runtimeMode: 'codex-cli',
        durationMs: 4_500,
        timing: { turnWallMs: 4_500, toolCallCount: 0 },
        usage: {
          inputTokens: 9_000,
          cacheReadTokens: 4_000,
          cacheWriteTokens: 0,
          outputTokens: 200,
          totalTokens: 9_200,
          inputTokensIncludesCache: true,
        },
      }),
    );

    // Turn 3: after inline restart where turnCounter resets to s1 again — must NOT collide with Turn 1!
    ins.run('inbox:root:3', 'turn:inline:3', 'user', 'user', 'Follow up', null, 8, 0, baseTs + 20_000, JSON.stringify({ inboxSeq: 3 }));
    ins.run(
      'msg:runner-inline-1:2000-bbbb:s1:a1',
      'turn:inline:3',
      'assistant',
      'assistant',
      'Done follow-up',
      null,
      15,
      3,
      baseTs + 20_000,
      JSON.stringify({
        runtimeMode: 'agy-cli',
        durationMs: 7_800,
        timing: { turnWallMs: 7_800, toolCallCount: 1 },
        usage: {
          inputTokens: 5_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 300,
          totalTokens: 5_300,
          inputTokensIncludesCache: false,
        },
        steps: [
          { kind: 'tool', toolName: 'grep', summary: 'Search repo', ts: baseTs + 19_000, status: 'ok' },
        ],
      }),
    );

    const ro = new AgentRoundsReadOnlyQueries(new ReadOnlyStoreContext({ db, dbPath, tracesDir }));
    const listed = ro.listAgentRounds('root', 20);
    assert.equal(listed.rounds.length, 6);

    const ids = listed.rounds.map((r) => r.id);
    assert.equal(new Set(ids).size, 6, `all inline round IDs must be unique, got ${JSON.stringify(ids)}`);
    for (const r of listed.rounds) {
      assert.equal('steps' in r, false, 'listAgentRounds must never attach raw steps');
    }
    assert.doesNotMatch(JSON.stringify(listed), /private-chain-of-thought|private-raw-output/);

    const r1 = listed.rounds.find((r) => r.roundId === 'msg:runner-inline-1:1000-aaaa:s1:a1')!;
    const r2 = listed.rounds.find((r) => r.roundId === 'msg:runner-inline-1:1000-aaaa:s2:a1')!;
    const r3 = listed.rounds.find((r) => r.roundId === 'msg:runner-inline-1:2000-bbbb:s1:a1')!;
    assert.ok(r1 && r2 && r3);
    assert.notEqual(r1.id, r2.id);
    assert.notEqual(r1.id, r3.id);
    assert.notEqual(r2.id, r3.id);

    assert.equal(r1.calls, 3);
    assert.equal(r1.durationMs, 16_200);
    assert.equal((r1.end as number) - (r1.at as number), 16_200);
    assert.equal(r1.tokens, 18_854);
    assert.equal((r1.actions as unknown[]).length, 3);

    assert.equal(r2.calls, 0);
    assert.equal(r2.durationMs, 4_500);
    assert.equal(r2.tokens, 9_200);

    assert.equal(r3.calls, 1);
    assert.equal(r3.durationMs, 7_800);
    assert.equal(r3.tokens, 5_300);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('listTimers preserves distinct recipients and cadence for same-time same-body timers and ignores blank to/missing everyMs', () => {
  const { dir, dbPath, tracesDir, rw } = makeFixture();
  try {
    const now = 1_790_000_000_000;
    const due = now + 60_000;
    const ins = rw.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
       VALUES (?, ?, 'message', ?, ?, ?)`,
    );
    ins.run('user', 'agent1', JSON.stringify({ body: '检查每日数据', _schedule: { kind: 'periodic', everyMs: 3_600_000, raw: '13:00 every 1h' } }), due, now);
    ins.run('agent1', 'agent1', JSON.stringify({ body: '检查每日数据', _schedule: { kind: 'periodic', everyMs: 86_400_000, raw: '13:00 every 1d' } }), due, now);
    ins.run('user', 'agent1', JSON.stringify({ body: '空白收件人回退', to: ['  '], every: 1_800_000, _schedule: { kind: 'periodic' } }), due + 1_000, now);

    const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir, buildId: 'test-build' });
    try {
      const overviewRo = new OverviewReadOnlyQueries(ctx);
      const timers = overviewRo.listTimers(now).timers;
      assert.equal(timers.length, 3);
      assert.deepEqual(timers[0]?.to, ['user']);
      assert.equal(timers[0]?.every, 3_600_000);
      assert.deepEqual(timers[1]?.to, ['agent1']);
      assert.equal(timers[1]?.every, 86_400_000);
      assert.deepEqual(timers[2]?.to, ['user']);
      assert.equal(timers[2]?.every, 1_800_000);
    } finally {
      ctx.close();
    }
  } finally {
    rw.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
