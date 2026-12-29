import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { indexIssueInTx, openKernelDb, rebuildAllSearchIndexesInTx } from '../../kernel/src/index.ts';
import { enrichSqliteQueryError } from '../src/ctx/commands/sql-error-hints.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

describe('ctx log FTS & ctx sql schema/projection contracts', () => {
  const tmp = createTempDirTracker('leaf-ctx-query-log-');
  afterEach(() => tmp.cleanup());

  function makeDbFixture(prefix: string) {
    const dir = tmp.makeDir(prefix);
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const db = openKernelDb(dbPath);
    db.close();
    return {
      dir,
      dbPath,
      env: cleanCtxTestEnv({
        LEAF_STATE_DB: dbPath,
        LEAF_TRACES_DIR: tracesDir,
        LEAF_ACTOR_ID: 'root',
        LEAF_KERNEL_SOCK: path.join(dir, 'missing.sock'),
      }),
    };
  }

  it('uses messages_meta_fts for >=3 char CJK/Latin queries, falls back to LIKE for 1-2 chars and wildcard escaping, and survives missing FTS table', async () => {
    const fx = makeDbFixture('leaf-i3518-ctx-log-');
    const kdb = openKernelDb(fx.dbPath);
    try {
      const now = Date.now();
      const insert = kdb.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insert.run('m1', 'proj-1', 't1', 'assistant', 'note', '分布式队列重放验证 telemetry_alpha 100%_ok', null, 10, 0, now - 300, '{}');
      insert.run('m2', 'proj-1', 't2', 'assistant', 'note', 'unrelated 100X ok summary', null, 10, 0, now - 200, '{}');
      insert.run('m3', 'proj-2', 't3', 'assistant', 'note', '分布式队列重放验证 other actor telemetry_alpha', null, 10, 0, now - 100, '{}');
      insert.run('msg-123', 'proj-1', 't4', 'assistant', 'say', 'plain status update without id in summary', null, 10, 0, now - 90, '{}');
      insert.run('tool7', 'proj-2', 't5', 'tool', 'tool', 'shell output tool7 duplicated in summary', null, 10, 0, now - 80, '{}');
      insert.run('msg-1234', 'proj-2', 't6', 'assistant', 'say', 'newer id match on another actor', null, 10, 0, now - 70, '{}');
      rebuildAllSearchIndexesInTx(kdb.raw);

      const env = { ...fx.env, LEAF_ACTOR_ID: 'proj-1' };

      const cjkActor = await runCtxMain(['log', '--grep', '队列重放', '--json'], { env, cwd: fx.dir });
      assert.equal(cjkActor.exitCode, 0, cjkActor.stderr);
      assert.deepEqual((JSON.parse(cjkActor.stdout) as Array<{ id: string }>).map((r) => r.id), ['m1']);

      const latinAll = await runCtxMain(['log', '--all', '--grep', 'telemetry_alpha', '--json'], { env, cwd: fx.dir });
      assert.equal(latinAll.exitCode, 0, latinAll.stderr);
      assert.deepEqual((JSON.parse(latinAll.stdout) as Array<{ id: string }>).map((r) => r.id), ['m3', 'm1']);

      const byIdActor = await runCtxMain(['log', '--grep', 'msg-123', '--json'], { env, cwd: fx.dir });
      assert.equal(byIdActor.exitCode, 0, byIdActor.stderr);
      assert.deepEqual((JSON.parse(byIdActor.stdout) as Array<{ id: string }>).map((r) => r.id), ['msg-123']);

      const byIdOtherActor = await runCtxMain(['log', '--actor', 'proj-2', '--grep', 'msg-123', '--json'], { env, cwd: fx.dir });
      assert.equal(byIdOtherActor.exitCode, 0, byIdOtherActor.stderr);
      assert.deepEqual((JSON.parse(byIdOtherActor.stdout) as Array<{ id: string }>).map((r) => r.id), ['msg-1234']);

      const byIdAllLimited = await runCtxMain(['log', '--all', '--grep', 'msg-123', '--limit', '1', '--json'], { env, cwd: fx.dir });
      assert.equal(byIdAllLimited.exitCode, 0, byIdAllLimited.stderr);
      assert.deepEqual((JSON.parse(byIdAllLimited.stdout) as Array<{ id: string }>).map((r) => r.id), ['msg-1234']);

      const dedupTool = await runCtxMain(['log', '--actor', 'proj-2', '--grep', 'tool7', '--json'], { env, cwd: fx.dir });
      assert.equal(dedupTool.exitCode, 0, dedupTool.stderr);
      assert.deepEqual((JSON.parse(dedupTool.stdout) as Array<{ id: string }>).map((r) => r.id), ['tool7']);

      const shortCjk = await runCtxMain(['log', '--grep', '重放', '--json'], { env, cwd: fx.dir });
      assert.equal(shortCjk.exitCode, 0, shortCjk.stderr);
      assert.deepEqual((JSON.parse(shortCjk.stdout) as Array<{ id: string }>).map((r) => r.id), ['m1']);

      const wild = await runCtxMain(['log', '--grep', '%_', '--json'], { env, cwd: fx.dir });
      assert.equal(wild.exitCode, 0, wild.stderr);
      assert.deepEqual((JSON.parse(wild.stdout) as Array<{ id: string }>).map((r) => r.id), ['m1']);

      const nulGrep = await runCtxMain(['log', '--all', '--grep', 'telemetry\0alpha', '--json'], { env, cwd: fx.dir });
      assert.equal(nulGrep.exitCode, 0, nulGrep.stderr);
      const manyTokens = Array.from({ length: 1200 }, (_, i) => (i % 2 === 0 ? 'a' : 'b')).join(' ');
      const manyRes = await runCtxMain(['log', '--all', '--grep', manyTokens, '--json'], { env, cwd: fx.dir });
      assert.equal(manyRes.exitCode, 0, manyRes.stderr);

      kdb.raw.prepare(`UPDATE messages_meta SET summary = 'rewritten_base_summary' WHERE id = 'm1'`).run();
      const ftsProof = await runCtxMain(['log', '--grep', 'telemetry_alpha', '--json'], { env, cwd: fx.dir });
      assert.equal(ftsProof.exitCode, 0, ftsProof.stderr);
      assert.deepEqual(
        (JSON.parse(ftsProof.stdout) as Array<{ id: string }>).map((r) => r.id),
        ['m1'],
        'm1 must be returned from messages_meta_fts_v2 even after base summary was rewritten without index update',
      );

      kdb.raw.exec(`
        DROP TRIGGER IF EXISTS trg_messages_meta_fts_v2_ad;
        DROP TABLE IF EXISTS messages_meta_fts_v2;
      `);
      const fallbackRes = await runCtxMain(['log', '--all', '--grep', 'telemetry_alpha', '--json'], { env, cwd: fx.dir });
      assert.equal(fallbackRes.exitCode, 0, fallbackRes.stderr);
      assert.deepEqual((JSON.parse(fallbackRes.stdout) as Array<{ id: string }>).map((r) => r.id), ['m3']);
    } finally {
      kdb.close();
    }
  });

  it('appends available tables hint on no such table while preserving original error and non-zero exit', async () => {
    const fx = makeDbFixture('leaf-i3598-');
    const res = await runCtxMain(['sql', 'SELECT * FROM nonexistent_table'], { env: fx.env, cwd: fx.dir });
    assert.equal(res.exitCode, 1);
    assert.match(res.stderr, /^ctx error: no such table: nonexistent_table\nHint: available tables: /);
    assert.match(res.stderr, /\bactors\b/);
    assert.match(res.stderr, /\bissues\b/);
    assert.match(res.stderr, /\bmessages_meta\b/);
  });

  it('appends columns + JSON meta hint when querying missing token/usage column on messages_meta', async () => {
    const fx = makeDbFixture('leaf-i3598-');
    const res = await runCtxMain(['sql', 'SELECT input_tokens FROM messages_meta LIMIT 5'], { env: fx.env, cwd: fx.dir });
    assert.equal(res.exitCode, 1);
    assert.match(res.stderr, /^ctx error: no such column: input_tokens\n/);
    assert.match(res.stderr, /Hint: columns on messages_meta: .*id.*actor_id.*meta/);
    assert.match(
      res.stderr,
      /\(JSON fields live in meta, e\.g\. json_extract\(meta, '\$\.usage\.inputTokens'\), '\$\.contextTokens'\)/,
    );
  });

  it('prioritizes qualified table/alias on JOIN queries and caps column hints to at most 3 tables', async () => {
    const fx = makeDbFixture('leaf-i3598-');
    const aliasRes = await runCtxMain(
      [
        'sql',
        `SELECT a.bogus_col
         FROM messages_meta m
         JOIN actors a ON a.id = m.actor_id
         JOIN issues i ON i.assignee_id = a.id
         JOIN inbox x ON x.target_actor_id = a.id`,
      ],
      { env: fx.env, cwd: fx.dir },
    );
    assert.equal(aliasRes.exitCode, 1);
    assert.match(aliasRes.stderr, /^ctx error: no such column: a\.bogus_col\n/);
    const hintLines = aliasRes.stderr.split('\n').filter((line) => line.startsWith('Hint: columns on '));
    assert.equal(hintLines.length, 3, `must cap column hints to 3 tables, got: ${hintLines.join(' | ')}`);
    assert.match(hintLines[0]!, /^Hint: columns on actors: /, 'qualified alias table must be listed first');
    assert.match(hintLines[1]!, /^Hint: columns on messages_meta: /);

    const directRes = await runCtxMain(
      ['sql', 'SELECT issues.nope FROM actors JOIN issues ON issues.assignee_id = actors.id'],
      { env: fx.env, cwd: fx.dir },
    );
    assert.equal(directRes.exitCode, 1);
    const directHints = directRes.stderr.split('\n').filter((line) => line.startsWith('Hint: columns on '));
    assert.equal(directHints.length, 2);
    assert.match(directHints[0]!, /^Hint: columns on issues: /);
  });

  it('ignores FROM/JOIN inside SQL string literals and comments, and appends JSON meta hint for token/cost column names', async () => {
    const fx = makeDbFixture('leaf-i3598-');
    const res = await runCtxMain(
      [
        'sql',
        `/* FROM fake_comment_table */
         SELECT 'FROM inbox JOIN messages_meta', cost_usd FROM issues LIMIT 1`,
      ],
      { env: fx.env, cwd: fx.dir },
    );
    assert.equal(res.exitCode, 1);
    assert.match(res.stderr, /^ctx error: no such column: cost_usd\n/);
    assert.match(res.stderr, /Hint: columns on issues: /);
    assert.doesNotMatch(res.stderr, /Hint: columns on inbox:/);
    assert.match(res.stderr, /JSON fields live in meta/);
  });

  it('leaves non-schema SQL errors untouched and degrades fail-safe if DB hint query fails', async () => {
    const fx = makeDbFixture('leaf-i3598-');
    const syntaxRes = await runCtxMain(['sql', 'SELECT FROM WHERE'], { env: fx.env, cwd: fx.dir });
    assert.equal(syntaxRes.exitCode, 1);
    assert.doesNotMatch(syntaxRes.stderr, /Hint:/);

    const db = openKernelDb(fx.dbPath);
    db.close();
    const orig = new Error('no such column: input_tokens');
    assert.equal(enrichSqliteQueryError(db.raw, 'SELECT input_tokens FROM messages_meta', orig), orig);
  });

  it('preserves child and parent IDs in SQL projection order on duplicate column names', async () => {
    const fx = makeDbFixture('leaf-i3964-');
    const db = openKernelDb(fx.dbPath);
    try {
      const start = 1_700_000_000_000;
      const ins = db.raw.prepare(
        `INSERT INTO issues (id,num,title,body,status,priority,created_at,updated_at,meta,parent_id)
         VALUES (?,?,'orchid','','todo',1,?,?,'{}',?)`,
      );
      for (let n = 1; n <= 2; n++) {
        const id = 'I' + n;
        const rowid = Number(ins.run(id, n, start + n, start + n, n === 2 ? 'I1' : null).lastInsertRowid);
        indexIssueInTx(db.raw, { rowid, id, title: 'orchid', body: '' });
      }
    } finally {
      db.close();
    }

    const join = ' FROM issues c JOIN issues p ON c.parent_id=p.id';
    const query = 'SELECT c.id,p.id' + join;
    const textRes = await runCtxMain(['sql', query], { env: fx.env, cwd: fx.dir });
    assert.equal(textRes.exitCode, 0, textRes.stderr);
    assert.match(textRes.stdout, /I2\s*\|\s*I1/);

    const jsonRes = await runCtxMain(['sql', query, '--json'], { env: fx.env, cwd: fx.dir });
    assert.equal(jsonRes.exitCode, 0, jsonRes.stderr);
    const json = JSON.parse(jsonRes.stdout);
    assert.deepEqual(json.columns, ['id', 'id_2']);
    assert.deepEqual(json.rows, [{ id: 'I2', id_2: 'I1' }]);

    const aliasRes = await runCtxMain(['sql', 'SELECT c.id,p.id,c.num AS id_2' + join, '--json'], { env: fx.env, cwd: fx.dir });
    assert.equal(aliasRes.exitCode, 0, aliasRes.stderr);
    assert.deepEqual(JSON.parse(aliasRes.stdout).rows, [{ id: 'I2', id_3: 'I1', id_2: 2 }]);
  });
});
