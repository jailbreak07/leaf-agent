import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { openKernelDb } from '../../kernel/src/index.ts';
import { WORKER_TOKEN_WINDOW_SQL } from '../src/gateway-ops-ro.ts';
import {
  AgentsReadOnlyQueries,
  ReadOnlyStoreContext,
  SearchReadOnlyQueries,
  TURN_TELEMETRY_QUERY_SQL,
  queryHumanEmbeddedArtifacts,
  queryTurnTelemetryDiagnostics,
  hasReroutedIssueSayInflight,
  openReadOnlyDb,
  queryActorObservation,
  queryActorObservationsBatch,
  queryBootstrapRawSnapshot,
  queryIssueList,
  queryOwnerLeftRail,
  queryPsActorsSnapshot,
  queryReroutedIssueSayTargetActorIds,
} from '../src/index.ts';

function instrumentSqlCalls(db: DatabaseSync) {
  const executedSql: string[] = [];
  const origPrepare = db.prepare.bind(db);
  const wrapped = new WeakSet<object>();
  db.prepare = function (sql: string) {
    const stmt = origPrepare(sql);
    if (!wrapped.has(stmt)) {
      wrapped.add(stmt);
      for (const method of ['get', 'all', 'run', 'iterate'] as const) {
        const fn = stmt[method];
        if (typeof fn === 'function') {
          (stmt as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
            executedSql.push(sql);
            return (fn as (...a: unknown[]) => unknown).apply(stmt, args);
          };
        }
      }
    }
    return stmt;
  };
  return {
    executedSql,
    restore: () => {
      db.prepare = origPrepare;
    },
  };
}

describe('store query-plan & batching regressions', () => {
  it('batches issue_close_events and pins schema version in queryOwnerLeftRail', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-rail-batch-'));
    const dbPath = path.join(dir, 'state.db');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    t.after(() => {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    kdb.raw.exec('BEGIN');
    const insIssue = kdb.raw.prepare(
      `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, owner_exposed_at, created_at, updated_at, meta)
       VALUES (?, ?, ?, '', 'done', 2, 'agent1', 'user', ?, ?, ?, '{}')`,
    );
    const insClose = kdb.raw.prepare(
      `INSERT INTO issue_close_events (issue_id, status, summary, closed_by, created_at)
       VALUES (?, 'done', ?, 'agent1', ?)`,
    );
    const insReadState = kdb.raw.prepare(
      `INSERT INTO owner_issue_state (issue_id, last_read_seq, last_read_at, manual_unread, starred, updated_at)
       VALUES (?, 0, ?, 0, 0, ?)`,
    );
    for (let i = 1; i <= 50; i += 1) {
      const id = `T${i}`;
      insIssue.run(id, i, `Closed item ${i}`, now - i * 1000, now - i * 1000, now - i * 500);
      insClose.run(id, `Older summary ${i}`, now - i * 500 - 10);
      insClose.run(id, `Latest summary ${i}`, now - i * 500);
      insReadState.run(id, now, now);
    }
    kdb.raw.exec('COMMIT');

    const ro = openReadOnlyDb(dbPath);
    t.after(() => ro.close());
    const spy = instrumentSqlCalls(ro);
    const rail = queryOwnerLeftRail(ro, { nowMs: now, includeAllClosed: true });
    spy.restore();

    const perIssueCloseSelects = spy.executedSql.filter((s) =>
      /FROM issue_close_events\s+WHERE issue_id = \?/i.test(s),
    );
    const batchCloseSelects = spy.executedSql.filter((s) =>
      /FROM issue_close_events\s+WHERE issue_id IN \(/i.test(s),
    );
    const schemaVersionProbes = spy.executedSql.filter((s) => /PRAGMA schema_version/i.test(s));

    assert.equal(perIssueCloseSelects.length, 0, 'must not run N+1 per-issue close_events queries');
    assert.equal(batchCloseSelects.length, 1, 'should batch-load close events in one query');
    assert.ok(schemaVersionProbes.length <= 4, `expected <= 4 schema_version probes, got ${schemaVersionProbes.length}`);
    assert.equal(rail.recent.length, 50);
    assert.equal(rail.recent[0]?.result, 'Latest summary 1');
    assert.equal(rail.recent[49]?.result, 'Latest summary 50');
  });

  it('batches post-compact metrics & view_entries in queryActorObservationsBatch and pins schema in listAgents with 100% parity', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-agents-batch-'));
    const dbPath = path.join(dir, 'state.db');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    t.after(() => {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    kdb.raw.exec('BEGIN');
    const insActor = kdb.raw.prepare(
      `INSERT INTO actors (id, kind, name, project_id, issue_id, status, updated_at)
       VALUES (?, ?, ?, 'p1', 'T1', ?, ?)`,
    );
    const insMsg = kdb.raw.prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, cost_cents, created_at, meta)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    );
    const insView = kdb.raw.prepare(
      `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, created_at, updated_at)
       VALUES (?, ?, 'message', ?, ?, ?, ?)`,
    );

    // 1. Uncompacted actors with active view_entries & model window
    for (let i = 1; i <= 15; i += 1) {
      const id = `w-${i}`;
      insActor.run(id, i === 1 ? 'root' : 'worker', `Worker ${i}`, 'running', now - i * 100);
      insMsg.run(
        `m-${i}-old`,
        id,
        `turn-${i}-1`,
        'assistant',
        'assistant',
        now - 10_000,
        JSON.stringify({ contextTokens: 12_000 + i, contextWindowTokens: 200_000, sessionId: `sid-${i}` }),
      );
      insMsg.run(
        `m-${i}-new`,
        id,
        `turn-${i}-2`,
        'assistant',
        'assistant',
        now - 1_000,
        JSON.stringify({ contextTokens: 24_000 + i, sessionId: `sid-${i}` }),
      );
      insView.run(id, `m-${i}-old`, 1, 1, now - 10_000, now - 10_000);
      insView.run(id, `m-${i}-new`, 2, 1, now - 1_000, now - 1_000);
    }

    // 2. Compacted actor with pre-compact session reuse guard and inactive view entry
    insActor.run('w-compacted', 'worker', 'Compacted Worker', 'running', now - 50);
    insMsg.run(
      'mc-pre',
      'w-compacted',
      'tc-0',
      'assistant',
      'assistant',
      now - 20_000,
      JSON.stringify({ contextTokens: 90_000, sessionId: 'stale-sid' }),
    );
    insMsg.run('mc-boundary', 'w-compacted', 'tc-1', 'system', 'compact', now - 15_000, '{}');
    insView.run('w-compacted', 'mc-boundary', 5, 1, now - 15_000, now - 15_000);
    insMsg.run(
      'mc-reused',
      'w-compacted',
      'tc-2',
      'assistant',
      'assistant',
      now - 10_000,
      JSON.stringify({ contextTokens: 88_000, sessionId: 'stale-sid' }),
    );
    insView.run('w-compacted', 'mc-reused', 6, 1, now - 10_000, now - 10_000);
    insMsg.run(
      'mc-inactive',
      'w-compacted',
      'tc-3',
      'assistant',
      'assistant',
      now - 5_000,
      JSON.stringify({ contextTokens: 77_000, sessionId: 'fresh-sid' }),
    );
    insView.run('w-compacted', 'mc-inactive', 7, 0, now - 5_000, now - 5_000);
    insMsg.run(
      'mc-valid',
      'w-compacted',
      'tc-4',
      'assistant',
      'assistant',
      now - 6_000,
      JSON.stringify({ contextTokens: 33_000, contextWindowTokens: 128_000, sessionId: 'fresh-sid' }),
    );
    insView.run('w-compacted', 'mc-valid', 8, 1, now - 6_000, now - 6_000);
    kdb.raw.exec('COMMIT');

    const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir: dir });
    t.after(() => ctx.close());
    const agentsRo = new AgentsReadOnlyQueries(ctx);

    const listSpy = instrumentSqlCalls(ctx.db);
    const listRes = agentsRo.listAgents({ limit: 100 });
    listSpy.restore();

    const listSchemaProbes = listSpy.executedSql.filter((s) => /PRAGMA schema_version/i.test(s));
    const listDataProbes = listSpy.executedSql.filter((s) => /PRAGMA data_version/i.test(s));
    assert.equal(listRes.agents.length, 16);
    assert.ok(listSchemaProbes.length <= 5, `expected <= 5 schema_version probes in listAgents, got ${listSchemaProbes.length}`);
    assert.ok(listDataProbes.length <= 3, `expected <= 3 data_version probes in listAgents, got ${listDataProbes.length}`);
    assert.ok(listSpy.executedSql.length <= 40, `expected <= 40 SQL execs in listAgents(16), got ${listSpy.executedSql.length}`);

    const rows = ctx.db.prepare('SELECT * FROM actors').all() as Array<Record<string, unknown>>;
    const batchSpy = instrumentSqlCalls(ctx.db);
    const batch = queryActorObservationsBatch(ctx.db, rows, { nowMs: now, probeGitStatus: false });
    batchSpy.restore();

    const batchDataProbes = batchSpy.executedSql.filter((s) => /PRAGMA data_version/i.test(s));
    assert.equal(batchDataProbes.length, 0, 'batched observation must not trigger per-actor PRAGMA data_version');
    assert.ok(batchSpy.executedSql.length <= 16, `expected <= 16 SQL execs in obsBatch, got ${batchSpy.executedSql.length}`);

    for (const row of rows) {
      const single = queryActorObservation(ctx.db, row, { nowMs: now, probeGitStatus: false });
      const got = batch.get(String(row.id));
      assert.deepStrictEqual(got, single, `exact parity mismatch for actor ${String(row.id)}`);
    }
    const compacted = batch.get('w-compacted')!;
    assert.equal(compacted.context.used, 33_000);
    assert.equal(compacted.liveness.sessionId, 'fresh-sid');
  });

  it('uses idx_inbox_ref_id seek for rerouted issue_say lookups across case variants', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-ops-eqp-'));
    const dbPath = path.join(dir, 'state.db');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    t.after(() => {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    kdb.raw.exec('BEGIN');
    const ins = kdb.raw.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, dedup_key, created_at, deliver_at)
       VALUES (?, 'user', ?, ?, '{}', ?, ?, ?)`,
    );
    for (let i = 1; i <= 2000; i += 1) {
      ins.run('root', 'say', null, null, now - i, now - i);
    }
    ins.run('w-upper', 'issue_say', 'T42', 'cmid:mut-1', now, now);
    ins.run('w-lower', 'issue_say', 't99', 'cmid:mut-2', now, now);
    kdb.raw.exec('ANALYZE');
    kdb.raw.exec('COMMIT');

    const ro = openReadOnlyDb(dbPath);
    t.after(() => ro.close());
    const spy = instrumentSqlCalls(ro);
    assert.deepEqual(queryReroutedIssueSayTargetActorIds(ro, 't42', 'root', ['mut-1']), ['w-upper']);
    assert.equal(hasReroutedIssueSayInflight(ro, 'T99', 'root', ['mut-2']), true);
    assert.equal(hasReroutedIssueSayInflight(ro, 'T42', 'w-upper', ['mut-1']), false);
    spy.restore();

    const rerouteSqls = spy.executedSql.filter((s) => s.includes("kind = 'issue_say'"));
    assert.ok(rerouteSqls.length >= 2);
    for (const sql of rerouteSqls) {
      assert.ok(!/COLLATE NOCASE/i.test(sql), `must not use COLLATE NOCASE on inbox.ref_id: ${sql}`);
      const plan = ro
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all('T42', 't42', 't42', 'root', JSON.stringify(['mut-1'])) as Array<{ detail: string }>;
      assert.ok(
        plan.some((p) => p.detail.includes('SEARCH inbox USING INDEX idx_inbox_ref_id (ref_id=?)')),
        `expected idx_inbox_ref_id seek, got: ${plan.map((p) => p.detail).join(' | ')}`,
      );
    }
  });

  it('avoids scanning issues on open-status grep and preserves canonical closed-result search semantics', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-issues-grep-'));
    const dbPath = path.join(dir, 'state.db');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    t.after(() => {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    kdb.raw.exec('BEGIN');
    const ins = kdb.raw.prepare(
      `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
       VALUES (?, ?, ?, ?, ?, 2, ?, ?, ?)`,
    );
    const insFts = kdb.raw.prepare(`INSERT INTO issues_fts_v2(rowid, id, title, body) VALUES (?, ?, ?, ?)`);
    const insClose = kdb.raw.prepare(
      `INSERT INTO issue_close_events (issue_id, status, summary, closed_by, created_at)
       VALUES (?, 'done', ?, 'root', ?)`,
    );

    const r1 = ins.run('T1', 1, 'Open FTS target', 'Alpha beta', 'doing', now, now, '{}');
    insFts.run(r1.lastInsertRowid, 't1', 'open fts target', 'alpha beta');
    const r2 = ins.run('T2', 2, 'Closed close event', 'Plain', 'done', now, now, '{"result":"stalelegacy"}');
    insFts.run(r2.lastInsertRowid, 't2', 'closed close event', 'plain');
    insClose.run('T2', 'shipped rocketfix', now + 1);
    const r3 = ins.run('T3', 3, 'Closed legacy meta', 'Plain', 'done', now, now, '{"result":"onlyinmeta"}');
    insFts.run(r3.lastInsertRowid, 't3', 'closed legacy meta', 'plain');
    const r4 = ins.run('T4', 4, 'Closed cleared summary', 'Plain', 'done', now, now, '{"result":"superseded"}');
    insFts.run(r4.lastInsertRowid, 't4', 'closed cleared summary', 'plain');
    insClose.run('T4', '', now + 1);
    kdb.raw.exec('COMMIT');

    const ro = openReadOnlyDb(dbPath);
    t.after(() => ro.close());

    const openSpy = instrumentSqlCalls(ro);
    assert.deepEqual(
      queryIssueList(ro, { status: 'active', grep: 'alpha' }).map((r) => r.id),
      ['T1'],
    );
    openSpy.restore();
    const openSql = openSpy.executedSql.find((s) => s.includes('issues_fts_v2 MATCH ?'))!;
    assert.ok(openSql);
    assert.ok(!openSql.includes('issue_close_events'), 'active-only grep should not query issue_close_events');
    const openPlan = ro.prepare(`EXPLAIN QUERY PLAN ${openSql}`).all('alpha', 50, 0) as Array<{ detail: string }>;
    assert.ok(
      !openPlan.some((p) => /\bSCAN\s+i\b/i.test(p.detail) || /\bSCAN\s+issues\b/i.test(p.detail)),
      `active-only grep must not SCAN issues: ${openPlan.map((p) => p.detail).join(' | ')}`,
    );

    assert.deepEqual(queryIssueList(ro, { status: 'all', grep: 'rocketfix' }).map((r) => r.id), ['T2']);
    assert.deepEqual(queryIssueList(ro, { status: 'all', grep: 'onlyinmeta' }).map((r) => r.id), ['T3']);
    assert.deepEqual(queryIssueList(ro, { status: 'all', grep: 'stalelegacy' }).map((r) => r.id), []);
    assert.deepEqual(queryIssueList(ro, { status: 'all', grep: 'superseded' }).map((r) => r.id), []);
  });
});

describe('read-only page hydration', () => {
  it('bounds the cold gallery without dropping old open aliases, late closures, or the tail', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gallery-'));
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    const ro = new ReadOnlyStoreContext({ dbPath, tracesDir: dir });
    const { executedSql, restore } = instrumentSqlCalls(ro.db);
    t.after(() => {
      restore();
      ro.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    db.raw.exec(`
      WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<600)
      INSERT INTO issues(id,num,title,body,status,created_at,updated_at,owner_exposed_at)
      SELECT 'T'||x,x,'Issue '||x,'![[deliverables/doc-'||x||'.html|Report '||x||']]','done',x,x,x FROM n;
      UPDATE issues SET status='doing', body='![[deliverables/doc-600.html|Still live]]' WHERE num=1;
      INSERT INTO issue_close_events(issue_id,status,summary,closed_by,created_at)
      VALUES ('T2','done','![[deliverables/late.html]]','root',700);
      INSERT INTO deliverables(source_kind,source_id,file_n,file_path,file_name,file_format,file_role,
        message_id,from_actor,at,removed_from_source)
      VALUES ('issue','T3',0,'deliverables/doc-3.html','doc-3.html','html','embed','body:T3','root',650,0),
             ('issue','T599',0,'deliverables/doc-599.html','doc-599.html','html','embed','body:T599','root',599,1);
    `);
    const page = queryHumanEmbeddedArtifacts(ro, { limit: 10, lookahead: true });
    assert.equal(page.length, 11);
    assert.deepEqual(page.slice(0, 4).map(it => it.name), ['late.html', 'doc-3.html', 'doc-600.html', 'doc-598.html']);
    assert.equal(page[1]!.label, 'Report 3');
    assert.equal(page[2]!.label, 'Still live');
    assert.ok(executedSql.filter(sql => /PRAGMA schema_version/i.test(sql)).length <= 2);
    assert.equal(executedSql.filter(sql => /idx_inbox_sender_created_seq_desc/.test(sql)).length, 2);
    assert.equal(executedSql.filter(sql => /SELECT i.id, i.num, i.title, i.body/.test(sql) && /json_each/.test(sql)).length, 1);
    const firstCount = executedSql.length;
    assert.deepEqual(queryHumanEmbeddedArtifacts(ro, { limit: 11 }), page);
    assert.ok(executedSql.length - firstCount <= 3);
    assert.equal(queryHumanEmbeddedArtifacts(ro, { path: 'deliverables/doc-9.html' })[0]?.issueId, 'T9');
    assert.equal(queryHumanEmbeddedArtifacts(ro, { offset: 580, limit: 10 }).length, 10);
    assert.deepEqual(queryHumanEmbeddedArtifacts(ro, { limit: 11 }), page);

    // A tie across the boundary cannot be resolved by picking an arbitrary subset.
    db.raw.exec("UPDATE issues SET updated_at=800 WHERE status='done'");
    assert.deepEqual(queryHumanEmbeddedArtifacts(ro, { limit: 3 }).map(it => it.issueId), ['T1', 'T598', 'T597']);
  });

  it('hydrates an entire search page in one query with active revision priority', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-excerpts-'));
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    const ro = new ReadOnlyStoreContext({ dbPath, tracesDir: dir });
    const { executedSql, restore } = instrumentSqlCalls(ro.db);
    t.after(() => {
      restore();
      ro.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    db.raw.exec(`
      WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<32)
      INSERT INTO deliverables(source_kind,source_id,file_n,file_path,file_name,file_format,file_role,
        message_id,from_actor,at,title,content_excerpt,removed_from_source)
      SELECT 'issue','T'||x,k,'deliverables/doc-'||x||'.html','doc-'||x||'.html','html','embed',
             'body:T'||x,'root',x,'ZebraGallery',CASE k WHEN 0 THEN 'ZebraGallery retired'
             WHEN 2 THEN 'ZebraGallery active T'||x END,k=0
      FROM n CROSS JOIN (SELECT 0 k UNION ALL SELECT 1 UNION ALL SELECT 2);
      INSERT INTO deliverables_fts_v3(rowid,title,ref_or_path,issue_id,body)
      SELECT rowid,title,file_path,source_id,content_excerpt FROM deliverables WHERE file_n=1;
    `);
    for (const asyncMode of [false, true]) {
      const queries = new SearchReadOnlyQueries(ro);
      executedSql.length = 0;
      const result = asyncMode
        ? await queries.searchAsync('ZebraGallery', 20, 'deliverables')
        : queries.search('ZebraGallery', 20, 'deliverables');
      assert.equal(result.hits.length, 20);
      for (const hit of result.hits) assert.ok(hit.snippet?.includes(`active ${hit.source_id}`), hit.snippet);
      assert.equal(executedSql.filter(q => /SELECT (?:d\.)?content_excerpt FROM deliverables/i.test(q)).length, 1);
      if (!asyncMode) assert.ok(executedSql.filter(q => /PRAGMA schema_version/i.test(q)).length <= 2);
    }
  });

  it('merges the four telemetry ranges before the sample cap and keeps the extra truncation probe', (t) => {
    const db = openKernelDb(':memory:');
    t.after(() => db.close());
    db.raw.exec(`
      INSERT INTO messages_meta(id,actor_id,role,kind,created_at) VALUES
      ('a','root','assistant','assistant',10),('b','root','assistant','delegate',30),
      ('c','root','assistant','turn_interrupted',20),('d','root','assistant','error',40),
      ('e','root','assistant','note',50);
    `);
    const sample = db.raw.prepare(TURN_TELEMETRY_QUERY_SQL).all(0, 3);
    assert.deepEqual(sample.map(r => r.kind), ['error', 'delegate', 'turn_interrupted']);
    const diag = queryTurnTelemetryDiagnostics(db.raw, { nowMs: 100, maxRows: 3 });
    assert.equal(diag.sampledRows, 3);
    assert.equal(diag.truncatedSample, true);
    assert.equal(queryTurnTelemetryDiagnostics(db.raw, { nowMs: 100, maxRows: 4 }).truncatedSample, false);
  });

  it('uses covering index idx_messages_created_at for windowed token aggregation and reports bootstrap hasOlderIssues + ps pagination', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-scale-plans-'));
    const dbPath = path.join(dir, 'state.db');
    const kdb = openKernelDb(dbPath);
    const now = 1_780_000_000_000;
    t.after(() => {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    kdb.raw.exec(`
      WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<5000)
      INSERT INTO messages_meta(id, actor_id, role, kind, token_count, created_at)
      SELECT 'm'||x, 'w'||(x % 250), 'assistant', 'assistant', 100, ${now} - (5000 - x) * 1000 FROM n;
      WITH RECURSIVE i(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM i WHERE x<15)
      INSERT INTO issues(id, num, title, body, status, priority, created_at, updated_at, meta)
      SELECT 'T'||x, x, 'Issue '||x, 'body', 'done', 2, ${now} + x, ${now} + x, '{}' FROM i;
      WITH RECURSIVE a(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM a WHERE x<25)
      INSERT INTO actors(id, kind, name, status, updated_at)
      SELECT 'w-pg-'||x, 'worker', 'Worker '||x, 'closed', ${now} + x FROM a;
      ANALYZE;
    `);

    const ro = openReadOnlyDb(dbPath);
    t.after(() => ro.close());

    const plan = ro.prepare(`EXPLAIN QUERY PLAN ${WORKER_TOKEN_WINDOW_SQL}`).all(now - 60_000) as Array<{ detail: string }>;
    assert.ok(
      plan.some((p) => /SEARCH messages_meta USING COVERING INDEX idx_messages_created_at/i.test(p.detail)),
      `expected idx_messages_created_at covering index seek after ANALYZE, got: ${plan.map((p) => p.detail).join(' | ')}`,
    );
    assert.ok(
      !plan.some((p) => /\bSCAN messages_meta\b/i.test(p.detail)),
      `must not full-scan messages_meta: ${plan.map((p) => p.detail).join(' | ')}`,
    );

    const trimmed = queryBootstrapRawSnapshot(ro, { includeClosed: true, limit: 10 });
    assert.equal(trimmed.issueRows.length, 10);
    assert.equal(trimmed.hasOlderIssues, true);
    const full = queryBootstrapRawSnapshot(ro, { includeClosed: true, limit: 20 });
    assert.equal(full.issueRows.length, 15);
    assert.equal(full.hasOlderIssues, false);

    const page1 = queryPsActorsSnapshot(ro, { showAll: true, kinds: ['worker'], limit: 10, offset: 0 });
    assert.equal(page1.actors.length, 10);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.total, 25);
    const page3 = queryPsActorsSnapshot(ro, { showAll: true, kinds: ['worker'], limit: 10, offset: 20 });
    assert.equal(page3.actors.length, 5);
    assert.equal(page3.hasMore, false);
    assert.equal(page3.total, 25);
  });
});
