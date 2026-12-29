import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, type TestContext } from 'node:test';
import { runCtxMain } from '../../cli/src/ctx/index.ts';
import { cleanCtxTestEnv } from '../../cli/test/helpers/clean-ctx-env.ts';
import { SCHEMA_DDL, openKernelDb } from '../../kernel/src/index.ts';
import { normalizeSearchIndexText } from '../../platform/src/index.ts';
import {
  IssueNotesIndex,
  ReadOnlyStoreContext,
  queryBootstrapRawSnapshot,
  queryIssueList,
  queryIssueListPage,
} from '../src/index.ts';
import { createFullStoreFixture } from './helpers/db.ts';
import { useTempDirs } from './helpers/tmp.ts';

const { makeTempDir } = useTempDirs('leaf-issue-queries-');

function issueListFixture(t: TestContext) {
  const dir = makeTempDir('leaf-list-');
  const dbPath = path.join(dir, 'state.db');
  const writer = openKernelDb(dbPath);
  t.after(() => writer.close());
  const db = writer.raw;
  for (const [i, status] of ['todo', 'doing', 'doing', 'done', 'cancelled'].entries()) {
    db.prepare(
      `INSERT INTO issues (id,num,title,status,assignee_id,created_at,updated_at)
       VALUES (?,?,'orchid',?,'a1',1,?)`,
    ).run(`I${i + 1}`, i + 1, status, i + 1);
  }
  const env = cleanCtxTestEnv({
    LEAF_STATE_DB: dbPath,
    LEAF_TRACES_DIR: dir,
    LEAF_KERNEL_SOCK: path.join(dir, 'kernel.sock'),
    LEAF_ACTOR_ID: 'agent1',
  });
  const list = (...args: string[]) => runCtxMain(['issue', 'list', ...args], { env, cwd: dir });
  return { db, dir, dbPath, list };
}

describe('issue list, snapshot, bootstrap & delegatedAt RO queries', () => {
  it('only the latest delivered delegate from the current parent for this worker and issue counts', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(SCHEMA_DDL);
      db.exec(`
        INSERT INTO actors (id, kind, name, parent_id, issue_id, updated_at)
          VALUES ('w', 'worker', 'Worker', 'p', 'I1', 999);
        INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, created_at, deliver_at, drained_at, payload) VALUES
          ('w', 'p', 'delegate', 'I1', 10, 10, 11, '{}'),
          ('w', 'p', 'delegate', 'I1', 20, 20, 22, '{}'),
          ('w', 'p', 'message', 'I1', 30, 30, NULL, '{}'),
          ('w', 'other', 'delegate', 'I1', 40, 40, NULL, '{}'),
          ('w', 'p', 'delegate', 'I2', 50, 50, NULL, '{}'),
          ('other', 'p', 'delegate', 'I1', 60, 60, NULL, '{}'),
          ('w', 'p', 'delegate', 'I1', 70, 70, NULL, '{"cancelled":true}'),
          ('w', 'p', 'delegate', 'I1', 80, 9999999999999, NULL, '{}');
      `);
      const ctx = new ReadOnlyStoreContext({ dbPath: ':memory:', tracesDir: '', db });
      assert.equal(ctx.getActorRow('w')?.delegatedAt, 20);
      db.exec("UPDATE actors SET issue_id = 'I2'");
      assert.equal(ctx.getActorRow('w')?.delegatedAt, 50);
      db.exec("UPDATE actors SET issue_id = 'I3'");
      assert.equal(ctx.getActorRow('w')?.delegatedAt, null);
    } finally {
      db.close();
    }
  });

  it('keeps rows, total and status counts on one snapshot during a concurrent close', (t) => {
    const dir = makeTempDir('leaf-snapshot-');
    const dbPath = path.join(dir, 'state.db');
    const writer = openKernelDb(dbPath);
    t.after(() => writer.close());
    writer.raw.exec(`INSERT INTO issues (id,num,title,body,status,priority,created_at,updated_at,meta)
                     VALUES ('I1',1,'orchid','','todo',1,1,1,'{}')`);
    const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir: dir });
    t.after(() => ctx.close());

    const prepare = ctx.db.prepare.bind(ctx.db);
    let committed = false;
    ctx.db.prepare = (sql) => {
      if (!committed && sql.includes('COUNT(*) AS cnt FROM issues i')) {
        writer.raw.exec("UPDATE issues SET status='done' WHERE id='I1'");
        committed = true;
      }
      return prepare(sql);
    };
    const page = queryIssueListPage(ctx, { state: 'todo' });
    assert.ok(committed);
    assert.deepEqual(page.rows.map((r) => r.id), ['I1']);
    assert.equal(page.total, 1);
    assert.deepEqual(page.counts, { open: 1, closed: 0 });
    ctx.db.exec('BEGIN');
    const next = queryIssueListPage(ctx, { state: 'todo' });
    assert.ok(ctx.db.isTransaction, 'caller retains ownership of an existing transaction');
    ctx.db.exec('COMMIT');
    assert.equal(next.total, 0);
    assert.deepEqual(next.counts, { open: 0, closed: 1 });
    ctx.db.prepare = () => {
      throw new Error('query failed');
    };
    assert.throws(() => queryIssueListPage(ctx), /query failed/);
    assert.equal(ctx.db.isTransaction, false);
  });

  it('validates every status and unions groups on both list paths', async (t) => {
    const { db, dir, dbPath, list } = issueListFixture(t);
    const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir: dir });
    t.after(() => ctx.close());
    for (const [status, expected] of [
      ['active,done', '1234'], ['open,done', '1234'], ['closed,todo', '145'],
      ['doing,done', '234'], [' OPEN , doing ', '123'], ['active,closed', '12345'],
      ['all,todo', '12345'],
    ] as const) {
      const ids = [...expected].map((n) => 'I' + n);
      assert.deepEqual(queryIssueList(db, { status }).map((r) => r.id).sort(), ids);
      const page = queryIssueListPage(ctx, { status });
      assert.deepEqual(page.rows.map((r) => r.id).sort(), ids);
      assert.equal(page.total, ids.length);
    }
    for (const status of ['review', 'waiting', 'todo,doign', 'all,doign', 'doign', 'todo,', 'handled,done', 'bogus', '']) {
      assert.throws(() => queryIssueList(db, { status }), /Unknown --status/);
      const page = queryIssueListPage(ctx, { status });
      assert.deepEqual(page.rows, []);
      assert.equal(page.total, 0);
    }
    const bad = await list('--status', 'todo,doign');
    assert.equal(bad.exitCode, 1);
    assert.match(bad.stderr, /doign/);
  });

  for (const mode of ['v2', 'LIKE']) {
    it(`searches only current results with ${mode} and preserves filters`, async (t) => {
      const { db, list } = issueListFixture(t);
      const grep = '6e9a6c694';
      db.exec(`
        UPDATE issues SET meta='{"result":"obsolete"}' WHERE id='I4';
        UPDATE issues SET meta='{"result":"legacyword"}' WHERE id='I5';
        INSERT INTO issue_close_events(issue_id,status,summary,closed_by,created_at) VALUES
          ('I2','done','reopened','root',2),
          ('I4','done','previous','root',2),
          ('I4','done','merged ${grep} 修复','root',2);
      `);
      if (mode !== 'v2') db.exec('DROP TABLE issues_fts_v2');
      if (mode === 'v2') {
        db.exec(`INSERT OR REPLACE INTO issues_fts_v2(rowid,id,title,body)
                 SELECT rowid,id,'indexonly',CASE WHEN id='I4' THEN 'merged' ELSE '' END FROM issues`);
        assert.equal(queryIssueList(db, { grep: 'indexonly', status: 'all' }).length, 5);
      }
      const search = mode === 'LIKE' ? 'orchid' : 'indexonly';
      const ranked = queryIssueList(db, { status: 'all', grep: search }).map((r) => r.id);
      assert.equal(ranked.length, 5);
      for (const page of [1, 2, 999]) {
        const rows = queryIssueList(db, { status: 'all', grep: search, limit: 3, page });
        assert.deepEqual(rows.map((r) => r.id), ranked.slice((page - 1) * 3, page * 3));
      }
      const ids = (term: string) => queryIssueList(db, { grep: term, status: 'all' }).map((r) => r.id);
      assert.deepEqual(ids(grep), ['I4']);
      assert.deepEqual(ids('merged'), ['I4']);
      assert.deepEqual(ids('修复'), ['I4']);
      assert.deepEqual(ids('legacyword'), ['I5']);
      for (const term of ['obsolete', 'previous', 'reopened']) assert.deepEqual(ids(term), []);
      for (const filter of [{ status: 'active' }, { assigneeId: 'a2' }]) {
        assert.deepEqual(queryIssueList(db, { grep, status: 'closed', ...filter }), []);
      }
      for (const flags of [['--all'], ['--status', 'closed']]) {
        const args = [...flags, '--grep', grep, '--assignee', 'a1'];
        const text = await list(...args);
        assert.equal(text.exitCode, 0, text.stderr);
        assert.match(text.stdout, /^I4\t/);
        const json = await list(...args, '--json');
        assert.equal(json.exitCode, 0, json.stderr);
        assert.deepEqual(JSON.parse(json.stdout).map((r: { id: string }) => r.id), ['I4']);
      }
      db.exec("INSERT INTO issue_close_events(issue_id,status,summary,closed_by,created_at) VALUES ('I4','done','','root',3)");
      assert.deepEqual(ids(grep), []);
      assert.deepEqual(ids('obsolete'), []);
    });
  }

  it('reserves the open bootstrap limit for active issues and delivered requests before higher-priority todos', (t) => {
    const dir = makeTempDir('leaf-bootstrap-');
    const dbPath = path.join(dir, 'state.db');
    const writer = openKernelDb(dbPath);
    t.after(() => writer.close());
    writer.raw.exec(`
      INSERT INTO issues (id, num, title, status, priority, created_at, updated_at) VALUES
        ('I1', 1, 'Working', 'doing', 3, 1, 1),
        ('I2', 2, 'Review', 'doing', 2, 2, 2),
        ('I3', 3, 'Question', 'todo', 3, 3, 3),
        ('I4', 4, 'Scheduled', 'todo', 0, 4, 4),
        ('I5', 5, 'Answered', 'todo', 0, 5, 5),
        ('I6', 6, 'Closed', 'done', 0, 6, 6);
      INSERT INTO inbox (seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at) VALUES
        (3, 'user', 'agent1', 'message', 'I3', '{}', 'normal', 3, 3),
        (4, 'user', 'agent1', 'message', 'I4', '{}', 'normal', 4102444800000, 4),
        (5, 'user', 'agent1', 'message', 'I5', '{}', 'normal', 5, 5);
      INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, created_at, resolved_at) VALUES
        (3, 'I3', 1, 'agent1', 3, NULL),
        (4, 'I4', 1, 'agent1', 4, NULL),
        (5, 'I5', 1, 'agent1', 5, 6);
    `);
    const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir: dir });
    t.after(() => ctx.close());
    const ids = (limit: number) =>
      queryBootstrapRawSnapshot(ctx.db, { limit, actorSelectCols: ctx.actorSelectCols }).issueRows.map((issue) => issue.id);
    assert.deepEqual(ids(3), ['I2', 'I3', 'I1']);
    assert.deepEqual(ids(6), ['I2', 'I3', 'I1', 'I5', 'I4']);
    writer.raw.exec("UPDATE owner_requests SET resolved_at = 7 WHERE issue_id = 'I3'");
    assert.deepEqual(ids(3), ['I2', 'I1', 'I5']);
  });

  it('IssueNotesIndex indexed path returns the newest cap notes in ascending order matching fallback path', () => {
    const { dir, dbPath, tracesDir, rw } = createFullStoreFixture('leaf-issue-notes-p1-18-');
    try {
      const ins = rw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, 'w1', 'assistant', 'note', ?, ?, ?)`,
      );
      for (let i = 1; i <= 5; i += 1) {
        ins.run(`note${i}`, `Note ${i}`, i * 100, JSON.stringify({ issue: 'I1', content: `Body ${i}` }));
      }

      const ctx1 = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const indexed = new IssueNotesIndex(ctx1);
        const notes = indexed.getNotesForIssue('I1', 2);
        assert.deepEqual(notes.map((n) => n.note), ['note4', 'note5']);
        assert.deepEqual(notes.map((n) => n.at), [400, 500]);
      } finally {
        ctx1.close();
      }

      // Drop partial indexes to exercise fallback path and confirm 100% parity
      rw.exec(`DROP INDEX idx_messages_note_issue; DROP INDEX idx_messages_note_about;`);
      const ctx2 = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const fallback = new IssueNotesIndex(ctx2);
        const notes = fallback.getNotesForIssue('I1', 2);
        assert.deepEqual(notes.map((n) => n.note), ['note4', 'note5']);
        assert.deepEqual(notes.map((n) => n.at), [400, 500]);
      } finally {
        ctx2.close();
      }
    } finally {
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P2-8: queryIssueList uses exact SQLite JSON membership for participantId without false-positive truncation or malformed-JSON crash (Wave 20G)', () => {
    const { dir, rw: db } = createFullStoreFixture('leaf-w20g-p2-8-');
    try {
      const ins = db.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, participants, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'todo', ?, ?, ?, ?)`,
      );

      // 250 higher-priority/newer issues with participant "w10" (substring match for "w1", exceeds old 200-row heuristic cap!)
      for (let i = 1; i <= 250; i += 1) {
        ins.run(`I${i}`, i, `Distractor ${i}`, `body ${i}`, 0, '["w10","w11"]', 1000 + i, 2000 + i);
      }
      // Malformed JSON row must not crash json_each
      ins.run('I900', 900, 'Broken participants JSON', 'malformed', 0, 'not-valid-json', 5000, 5000);
      // Actual exact match for "w1" at lower priority & older timestamp
      ins.run('I901', 901, 'Exact w1 needle target', 'body target', 3, '["w1","w2"]', 500, 500);

      const res = queryIssueList(db, { participantId: 'w1', limit: 5 });
      assert.deepEqual(
        res.map((r) => r.id),
        ['I901'],
      );
      assert.deepEqual(res[0]!.participants, ['w1', 'w2']);

      // Combined with grep (LIKE path)
      const resGrep = queryIssueList(db, { participantId: 'w1', grep: 'needle', limit: 5 });
      assert.deepEqual(
        resGrep.map((r) => r.id),
        ['I901'],
      );

      // Exact match for "w10" respects limit directly
      const resW10 = queryIssueList(db, { participantId: 'w10', limit: 3 });
      assert.equal(resW10.length, 3);
      assert.ok(resW10.every((r) => r.participants.includes('w10')));
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const mode of ['v2', 'LIKE'] as const) {
    it(`supports | alternation terms in ctx issue list --grep across ${mode} index and closed results`, async (t) => {
      const dir = makeTempDir(`leaf-grep-alt-${mode}-`);
      const dbPath = path.join(dir, 'state.db');
      const writer = openKernelDb(dbPath);
      t.after(() => writer.close());
      const db = writer.raw;

      const ins = db.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, ?, 2, 10, ?, '{}')`,
      );
      ins.run('I1', 1, '上下文卫生审计', '清理多余注入', 'todo', 10);
      ins.run('I2', 2, 'Prompt budget clipping', 'Fix long prompt truncation', 'doing', 20);
      ins.run('I3', 3, 'Docker git identity', 'Default author env', 'todo', 30);
      ins.run('I4', 4, 'Closed summary target', 'Plain body', 'done', 40);
      db.prepare(
        `INSERT INTO issue_close_events (issue_id, status, summary, closed_by, created_at)
         VALUES ('I4', 'done', '已完成修复并合入', 'root', 41)`,
      ).run();

      if (mode === 'v2') {
        const rows = db.prepare(`SELECT rowid, id, title, body FROM issues`).all() as Array<{
          rowid: number; id: string; title: string; body: string;
        }>;
        const insFts = db.prepare(`INSERT INTO issues_fts_v2(rowid, id, title, body) VALUES (?, ?, ?, ?)`);
        for (const r of rows) {
          insFts.run(r.rowid, normalizeSearchIndexText(r.id), normalizeSearchIndexText(r.title), normalizeSearchIndexText(r.body));
        }
      } else {
        db.exec('DROP TABLE issues_fts_v2');
      }

      const ids = (grep: string) =>
        queryIssueList(db, { status: 'all', grep })
          .map((r) => r.id)
          .sort();

      // Alternation matches either branch (CJK | Latin, spaced |, multi-token branch, closed result)
      assert.deepEqual(ids('上下文|prompt'), ['I1', 'I2']);
      assert.deepEqual(ids('上下文 | prompt | docker'), ['I1', 'I2', 'I3']);
      assert.deepEqual(ids('Docker identity|Prompt clipping'), ['I2', 'I3']);
      // Short 2-char CJK token combined with Latin branch must not drop the short branch on legacy trigram
      assert.deepEqual(ids('修复|docker'), ['I3', 'I4']);
      // Leading/trailing/repeated pipes are ignored cleanly
      assert.deepEqual(ids('|上下文||prompt|'), ['I1', 'I2']);

      const env = cleanCtxTestEnv({
        LEAF_STATE_DB: dbPath,
        LEAF_TRACES_DIR: dir,
        LEAF_KERNEL_SOCK: path.join(dir, 'kernel.sock'),
        LEAF_ACTOR_ID: 'agent1',
      });
      const cli = await runCtxMain(['issue', 'list', '--all', '--grep', '上下文|prompt'], { env, cwd: dir });
      assert.equal(cli.exitCode, 0, cli.stderr);
      assert.match(cli.stdout, /^I1\t/m);
      assert.match(cli.stdout, /^I2\t/m);
      assert.doesNotMatch(cli.stdout, /^I3\t/m);
    });
  }

  it('displays open_requests and comment-truncation hints in ctx issue show and expands comments on --full', async (t) => {
    const dir = makeTempDir('leaf-issue-show-hints-');
    const dbPath = path.join(dir, 'state.db');
    const writer = openKernelDb(dbPath);
    t.after(() => writer.close());
    const db = writer.raw;

    db.prepare(
      `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_by, created_at, updated_at, meta)
       VALUES ('I77', 77, 'Telemetry & CLI polish', 'Overview text', 'doing', 1, 'agent1', 'agent1', 100, 100, '{}')`,
    ).run();

    const insInbox = db.prepare(
      `INSERT INTO inbox (seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
       VALUES (?, ?, ?, ?, 'I77', ?, 'now', 100, ?)`,
    );
    for (let i = 1; i <= 13; i += 1) {
      insInbox.run(
        i,
        'agent1',
        'w1',
        'issue_say',
        JSON.stringify({ text: `Comment #${i}` }),
        100 + i,
      );
    }
    db.prepare(
      `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at, resolved_at)
       VALUES
         (2, 'I77', 1, 'agent1', 'Approve rollout window?', 150, NULL),
         (13, 'I77', 2, 'agent1', 'Comment #13', 200, NULL)`,
    ).run();

    const env = cleanCtxTestEnv({
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: dir,
      LEAF_KERNEL_SOCK: path.join(dir, 'kernel.sock'),
      LEAF_ACTOR_ID: 'agent1',
    });

    // Default limit (10) prints truncation hint and open_requests (Q1 full summary since scrolled off, Q2 compact since visible below)
    const defShow = await runCtxMain(['issue', 'show', 'I77'], { env, cwd: dir });
    assert.equal(defShow.exitCode, 0, defShow.stderr);
    assert.match(defShow.stdout, /open_requests:\n  Q1 \[agent1\] \(inbox:2\): Approve rollout window\?\n  Q2 \[agent1\] \(inbox:13\) \(in comments below\)/);
    assert.match(defShow.stdout, /… showing latest 10 of 13 comments; pass --comments 13 or --full/);
    assert.match(defShow.stdout, /Comment #13/);
    assert.match(defShow.stdout, /Comment #4/);
    assert.doesNotMatch(defShow.stdout, /Comment #3\b/);

    // --full expands comments beyond default 10 and omits truncation hint
    const fullShow = await runCtxMain(['issue', 'show', 'I77', '--full'], { env, cwd: dir });
    assert.equal(fullShow.exitCode, 0, fullShow.stderr);
    assert.match(fullShow.stdout, /Comment #1\b/);
    assert.match(fullShow.stdout, /Comment #13\b/);
    assert.doesNotMatch(fullShow.stdout, /showing latest/);

    // --json exposes replies_total alongside replies and open_requests
    const jsonShow = await runCtxMain(['issue', 'show', 'I77', '--json'], { env, cwd: dir });
    assert.equal(jsonShow.exitCode, 0, jsonShow.stderr);
    const parsed = JSON.parse(jsonShow.stdout) as { replies: unknown[]; replies_total: number; open_requests: unknown[] };
    assert.equal(parsed.replies.length, 10);
    assert.equal(parsed.replies_total, 13);
    assert.equal(parsed.open_requests.length, 2);

    // --comments 0 keeps comments section suppressed while still surfacing open_requests summaries
    const zeroShow = await runCtxMain(['issue', 'show', 'I77', '--comments', '0'], { env, cwd: dir });
    assert.equal(zeroShow.exitCode, 0, zeroShow.stderr);
    assert.doesNotMatch(zeroShow.stdout, /^comments:/m);
    assert.match(zeroShow.stdout, /Q1 \[agent1\] \(inbox:2\): Approve rollout window\?/);
  });
});
