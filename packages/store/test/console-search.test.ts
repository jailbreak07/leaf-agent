import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { StatementSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';
import {
  indexDeliverableInTx,
  indexInboxInTx,
  indexIssueInTx,
  indexMessageMetaInTx,
  openKernelDb,
  preExtractDeliverableBodyFromDisk,
} from '../../kernel/src/index.ts';
import {
  ReadOnlyStoreContext,
  SearchReadOnlyQueries,
  type SearchExecutionDiagnostics,
} from '../src/index.ts';
import { cleanupTempDir, makeTempDirSync, useTempDirs } from './helpers/tmp.ts';

const scope = 'issues,messages,inbox,deliverables';
const filePath = 'deliverables/I202/done-audit.html';

describe('console search', () => {
  const { makeStoreEnv } = useTempDirs('leaf-console-search-');

  function fixture(t: TestContext) {
    const { dbPath, tracesDir } = makeStoreEnv();
    const db = openKernelDb(dbPath);
    const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir, db: db.raw });
    const queries = new SearchReadOnlyQueries(ctx);
    t.after(() => {
      ctx.close();
      db.close();
    });

    const addIssue = (num: number, title: string, status = 'done', body = '') => {
      const id = `I${num}`;
      const { lastInsertRowid } = db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, ?, 2, ?, ?, '{}')`,
      ).run(id, num, title, body, status, num, 1_700_000_000_000 + num);
      indexIssueInTx(db.raw, { rowid: Number(lastInsertRowid), id, title, body });
    };
    const addMessage = (text: string, refId: string | null = null) => {
      const kind = refId ? 'issue_say' : 'user_message';
      const { lastInsertRowid } = db.raw.prepare(
        `INSERT INTO inbox (sender_id, target_actor_id, kind, ref_id, payload, created_at, deliver_at)
         VALUES ('user', 'root', ?, ?, ?, 100, 100)`,
      ).run(kind, refId, JSON.stringify({ text }));
      const seq = Number(lastInsertRowid);
      indexInboxInTx(db.raw, { seq, senderId: 'user', targetActorId: 'root', kind, refId, payload: { text } });
      return `inbox:${seq}`;
    };
    const addReport = (title: string, body: ReturnType<typeof preExtractDeliverableBodyFromDisk> = null) => {
      const { lastInsertRowid } = db.raw.prepare(
        `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format,
         file_role, message_id, from_actor, at, from_feed, title)
         VALUES ('issue', 'I202', 0, ?, 'done-audit.html', 'html', 'embed', 'body:I202', 'root', 100, 0, ?)`,
      ).run(filePath, title);
      indexDeliverableInTx(db.raw, {
        rowid: Number(lastInsertRowid), sourceKind: 'issue', sourceId: 'I202', fileN: 0,
        filePath, fileName: 'done-audit.html', fromActor: 'root', title, preExtractedBody: body,
      });
    };
    const search = async (q: string, limit = 20) =>
      (await queries.searchAsync(q, limit, scope, { consoleFeed: true })).hits;
    return { addIssue, addMessage, addReport, search, queries };
  }

  it('omits script, style and quoted event code from HTML matches and snippets, including graph neighbors', async t => {
    const { addReport, addIssue, queries } = fixture(t);
    const dir = makeTempDirSync('leaf-report-');
    t.after(() => cleanupTempDir(dir));
    const file = path.join(dir, filePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `<style>.hiddenStyleKey{color:red}</style>
      <script>const s = "hiddenScriptKey"</script>
      <button onclick="Promise.resolve().then(x =>
        this.textContent=JSON.stringify(x))">Visible</button>
      <p onload='if (x > 0) hiddenHandler()'>search<strong>needle</strong></p>`);
    const body = preExtractDeliverableBodyFromDisk(file, { workspaceRoots: [dir] });
    assert.ok(body?.excerpt.includes('hiddenScriptKey')); // CLI can still find literals
    assert.doesNotMatch(body.excerpt, /hiddenHandler|textContent|hiddenStyleKey/);
    addIssue(202, 'Daily audit');
    addReport('Daily report', body);
    const opts = { consoleFeed: true, extraRoots: [dir], paths: [dir] };
    for (const query of ['hiddenScriptKey', 'hiddenStyleKey', 'hiddenHandler', 'textContent']) {
      assert.deepEqual((await queries.searchAsync(query, 20, scope + ',files', opts)).hits, [], query);
      assert.deepEqual(queries.search(query, 20, scope, opts).hits, [], query);
    }
    const hits = (await queries.searchAsync('searchneedle', 20, scope + ',files', opts)).hits;
    assert.ok(hits.some(h => h.kind === 'deliverable' && h.snippet?.includes('searchneedle')));
    assert.doesNotMatch(JSON.stringify(hits), /hiddenScriptKey|hiddenStyleKey|hiddenHandler|textContent/);
  });

  it('puts exact issue numbers ahead of mentions for active, archived and cancelled issues', async (t) => {
    const { addIssue, search, queries } = fixture(t);
    addIssue(201, 'Payment review', 'doing');
    addIssue(1001, 'Archive');
    addIssue(1002, 'Retired', 'cancelled');
    for (let n = 1003; n <= 1214; n++) addIssue(n, 'Review #201 #1001 #1002', 'done', 'I1002');
    addIssue(1215, '#1002', 'doing', 'I1002');
    addIssue(1216, 'Follow-up', 'doing', '[[I1215]] #1002');
    for (const n of [201, 1001, 1002]) {
      for (const q of [
        `I${n}`, `#I${n}`, `#${n}`, String(n), `＃${n}`, `＃I${n}`, `[[I${n}]]`, `[[I${n}|Review]]`,
      ]) {
        assert.equal((await search(q, 1))[0]?.id, `I${n}`, q);
      }
    }
    assert.ok(!(await queries.searchAsync('#1002', 20, 'issues', { fixed: true })).hits.some(h => h.id === 'I1002'));
    assert.ok(!(await queries.searchAsync('1002', 20, 'issues', { excludeCancelledIssues: true })).hits.some(h => h.id === 'I1002'));
  });

  it('keeps a main chat match ahead of referenced issues and reports, even when the report protects its parent', async (t) => {
    const { addIssue, addMessage, addReport, search } = fixture(t);
    addIssue(202, 'Daily audit', 'doing');
    addReport('海豚延迟 ledgercheck');
    const id = addMessage(`海豚延迟抖动 [[I202]] ![[${filePath}|Audit report]]`);
    const hits = await search('海豚延迟抖动');
    assert.equal(hits[0]?.id, id);
    assert.ok(hits[0]?.feed_seq);
    assert.ok(hits.some(h => h.id === 'I202'));
    assert.ok(hits.every(h => h.id === id || h.score! < hits[0]!.score!));

    const reports = await search('ledgercheck');
    assert.equal(reports[0]?.file_path, filePath);
    assert.ok(reports.find(h => h.id === 'I202')!.score! < reports[0]!.score!);
  });

  it('returns issue titles for comment-only pages and preserves the matching reply', async (t) => {
    const { addIssue, addMessage, search, queries } = fixture(t);
    for (const [num, status] of [[501, 'done'], [502, 'cancelled']] as const) {
      const title = `Gateway ${num}`;
      addIssue(num, title, status);
      const text = `archivecheck${num} complete`;
      const id = addMessage(text, `I${num}`);
      const [comment] = await search(text, 1);
      assert.equal(comment?.id, id);
      assert.equal(comment?.issue_title, title);
      assert.equal(comment?.snippet, text);
      assert.equal((await queries.searchAsync(text, 1, scope)).hits[0]?.title, text);
    }
  });

  it('cleans issue snippets clipped through a report card', async (t) => {
    const { addIssue, search } = fixture(t);
    const alias = 'I202 巡检报告';
    const card = `![[${filePath}|${alias}]]`;
    const padding = ' '.repeat(40 - card.indexOf('巡检报告') + 2);
    addIssue(202, 'Daily audit', 'done', `Details ${card.replace('|', '|' + padding)}`);
    const [issue] = await search('巡检报告');
    assert.equal(issue?.id, 'I202');
    assert.equal(issue?.snippet, `…${alias}`);
  });
});

describe('bounded search and cache consistency', () => {
  function fixture(t: TestContext) {
    const dir = makeTempDirSync('leaf-search-');
    const dbPath = path.join(dir, 'state.db');
    const workspace = path.join(dir, 'workspace');
    fs.mkdirSync(workspace);
    const db = openKernelDb(dbPath);
    const ctx = new ReadOnlyStoreContext({ db: db.raw, dbPath, tracesDir: path.join(dir, 'traces') });
    t.after(() => {
      ctx.close();
      db.close();
      cleanupTempDir(dir);
    });
    const search = new SearchReadOnlyQueries(ctx);
    const insert = db.raw.prepare(`
      INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
      VALUES (?, ?, ?, ?, 'todo', 2, 1700000000000, 1700000000000, '{}')
    `);
    const addIssue = (num: number, title: string, body = '') => {
      const id = `I${num}`;
      const rowid = Number(insert.run(id, num, title, body).lastInsertRowid);
      indexIssueInTx(db.raw, { rowid, id, title, body });
    };
    const insertNote = db.raw.prepare(`
      INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
      VALUES (?, 'root', 'assistant', 'note', ?, 1700000000000, '{}')
    `);
    const addNote = (num: number, summary: string) => {
      const id = `note${String(num).padStart(4, '0')}`;
      const rowid = Number(insertNote.run(id, summary).lastInsertRowid);
      indexMessageMetaInTx(db.raw, { rowid, id, actorId: 'root', role: 'assistant', kind: 'note', summary, meta: '{}' });
    };
    return { db, search, workspace, addIssue, addNote };
  }

  it('ranks middle-of-history matches before limiting common CJK queries', async (t) => {
    const { db, addIssue, search } = fixture(t);
    db.inTransaction(() => {
      for (let i = 1; i <= 5_600; i++) {
        addIssue(i, i === 1_300 ? '看板' : '工作记录', i >= 1_000 && i < 1_600 ? '整理看板任务' : '日常工作');
      }
      db.raw.exec(`
        WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i < 100000)
        INSERT INTO messages_meta(id, actor_id, role, kind, summary, created_at, meta)
        SELECT 'msg-' || i, 'root', 'assistant', 'assistant',
          CASE WHEN i = 30000 THEN '部署部署部署部署部署部署部署部署'
               WHEN i BETWEEN 20001 AND 40000 THEN '更新部署记录'
               ELSE '工作日志' END, 1700000000000, '{}'
        FROM n;
        INSERT INTO messages_meta_fts_v2(rowid, id, kind, actor_id, text)
        SELECT rowid, id, kind, actor_id,
          CASE WHEN id = 'msg-30000' THEN '部 署 部 署 部 署 部 署 部 署 部 署 部 署 部 署'
               WHEN summary = '更新部署记录' THEN '更 新 部 署 记 录'
               ELSE '工 作 日 志' END
        FROM messages_meta;
      `);
    });
    for (const [query, scope, id] of [
      ['看板', 'issues', 'I1300'], ['部署', 'messages', 'msg-30000'],
      ['看板', 'all', 'I1300'], ['部署', 'all', 'msg-30000'],
    ] as const) {
      const start = performance.now();
      const result = await search.searchAsync(query, 60, scope);
      t.diagnostic(`${scope} ${query} ${(performance.now() - start).toFixed(2)}ms`);
      assert.equal(result.hits[0]?.id, id);
      assert.equal(result.hits.length, 60);
    }
  });

  it('executes a sparse MATCH once without scanning from the oldest row', async (t) => {
    const { addIssue, search } = fixture(t);
    addIssue(1, 'rare phrase');
    const all = t.mock.method(StatementSync.prototype, 'all');
    const result = await search.searchAsync('"rare phrase"', 10, 'issues', { disableGraph: true });
    assert.deepEqual(result.hits.map((h) => h.id), ['I1']);
    const scans = all.mock.calls.filter(
      (c) => c.this instanceof StatementSync && c.this.sourceSQL.includes('issues_fts_v2 MATCH'),
    );
    assert.equal(scans.length, 1);
    assert.match((scans[0]!.this as StatementSync).sourceSQL, /rowid DESC/);
  });

  it('keeps the oldest high-scoring note in the messages scope', async (t) => {
    const { db, addNote, search } = fixture(t);
    db.inTransaction(() => {
      addNote(1, 'landmark landmark landmark');
      for (let i = 2; i <= 600; i++) addNote(i, 'a much longer note with a single landmark mention');
    });
    const result = await search.searchAsync('landmark', 5, 'messages', { disableGraph: true });
    assert.equal(result.hits[0]?.id, 'note0001');
    assert.equal(result.hits.length, 5);
  });

  it('uses implicit title prefixes only as a fallback for an unquoted word', async (t) => {
    const { addIssue, addNote, search } = fixture(t);
    addIssue(1, 'cat', 'cat');
    addIssue(2, 'catalog');
    addIssue(3, 'service', 'auth');
    addIssue(4, 'authentication service');
    addIssue(5, 'collector');
    addNote(1, 'collect');
    const ids = async (q: string, s = 'issues') =>
      (await search.searchAsync(q, 10, s, { disableGraph: true })).hits.map((h) => h.id);
    assert.deepEqual(await ids('cat'), ['I1']);
    assert.deepEqual(await ids('auth'), ['I3']);
    assert.deepEqual(await ids('collect', 'issues,messages'), ['note0001']);
    assert.deepEqual(await ids('catal'), ['I2']);
    assert.deepEqual(await ids('"catal"'), []);
    assert.deepEqual((await search.searchAsync('catal', 10, 'issues', { word: true })).hits, []);
    assert.deepEqual(new Set(await ids('cat*')), new Set(['I1', 'I2']));
  });

  it('returns full, disjoint cursor pages past 1024 and stops at the 20k offset cap', async (t) => {
    const { db, addIssue, search } = fixture(t);
    db.inTransaction(() => {
      for (let i = 1; i <= 20100; i++) addIssue(i, 'report', i <= 1500 ? 'archive journal' : 'journal');
    });
    const page = (cursor: string) => search.searchAsync('archive', 50, 'issues', { cursor, disableGraph: true });
    const first = await page('f1000t0');
    assert.equal(first.hits.length, 50);
    assert.match(first.next!, /^f1050t/);
    const second = await page(first.next!);
    assert.equal(second.hits.length, 50);
    assert.equal(new Set([...first.hits, ...second.hits].map((h) => h.id)).size, 100);
    const last = await page('f1450t0');
    assert.equal(last.hits.length, 50);
    assert.equal(last.next, null);
    const capped = await search.searchAsync('journal', 50, 'issues', { cursor: 'f19950t0', disableGraph: true });
    assert.equal(capped.hits.length, 50);
    assert.equal(capped.next, null);
    assert.equal(capped.truncated, true);
  });

  it('isolates console file results from DB-only results in both call orders', async (t) => {
    const { search, workspace } = fixture(t);
    fs.writeFileSync(path.join(workspace, 'manual.md'), 'workspacealpha workspacebeta');
    const opts = { consoleFeed: true, paths: [workspace] };
    const sync = (q: string) => search.search(q, 10, 'docs', opts);
    const asyncFiles = async (q: string) =>
      (await search.searchAsync(q, 10, 'docs', opts)).hits.map((h) => h.file_name);
    assert.deepEqual(sync('workspacealpha').hits, []);
    assert.deepEqual(await asyncFiles('workspacealpha'), ['manual.md']);
    assert.deepEqual(await asyncFiles('workspacebeta'), ['manual.md']);
    assert.deepEqual(sync('workspacebeta').hits, []);
  });

  it('replays actual diagnostics once per coalesced and cached caller', async (t) => {
    const { db, addIssue, search } = fixture(t);
    addIssue(1, 'retired');
    db.raw.exec("UPDATE issues SET status = 'cancelled' WHERE id = 'I1'");
    const counts: number[] = [];
    const record = (diag: SearchExecutionDiagnostics) => {
      counts.push(diag.filteredInvalidatedCount);
    };
    const query = (callback?: typeof record) =>
      search.searchAsync('retired', 10, 'issues', { excludeCancelledIssues: true }, callback);
    const [first, second, third] = await Promise.all([query(), query(record), query(record)]);
    assert.equal(first, second);
    assert.equal(second, third);
    assert.equal(await query(record), first);
    assert.deepEqual(counts, [1, 1, 1]);
  });

  it('isolates a failing diagnostics callback from other callers of the same search', async (t) => {
    const { addIssue, search } = fixture(t);
    addIssue(1, 'shared');
    const failing = search.searchAsync('shared', 10, 'issues', {}, () => {
      throw new Error('observer failed');
    });
    const joining = search.searchAsync('shared', 10, 'issues');
    await assert.rejects(failing, /observer failed/);
    assert.deepEqual((await joining).hits.map((h) => h.id), ['I1']);
  });

  it('invalidates on writes to the shared SQLite handle and never caches rolled-back rows', async (t) => {
    const { db, addIssue, search } = fixture(t);
    const sync = () => search.search('localwrite', 10, 'issues').hits.map((h) => h.id);
    const asyncIds = async () => (await search.searchAsync('localwrite', 10, 'issues')).hits.map((h) => h.id);
    assert.deepEqual(sync(), []);
    assert.deepEqual(await asyncIds(), []);
    addIssue(1, 'localwrite');
    assert.deepEqual(sync(), ['I1']);
    assert.deepEqual(await asyncIds(), ['I1']);
    db.raw.exec('BEGIN');
    db.raw.exec('DELETE FROM issues');
    assert.deepEqual(sync(), []);
    db.raw.exec('ROLLBACK');
    assert.deepEqual(sync(), ['I1']);
  });
});
