import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import { DEFAULT_SQL_ROW_LIMIT } from '../src/ctx/commands/sql.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';

describe('ctx sql (safe read-only SQL query CLI)', () => {
  const tempDirs: string[] = [];

  function makeFixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-ctx-sql-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    const now = Date.now();

    const insertActor = db.raw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertActor.run('root', 'root', 'Master', null, null, 'running', 'mock/leaf', dir, -1, 0, now);
    insertActor.run('w1', 'worker', 'Worker One', 'root', null, 'idle', 'mock/leaf', dir, 500, 12, now);
    insertActor.run('w2', 'worker', 'Worker Two', 'root', null, 'running', 'mock/leaf', dir, 500, 34, now);

    const insertIssue = db.raw.prepare(
      `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertIssue.run('I1', 1, 'Drop stale cache', 'Check DROP wording in literal', 'todo', 1, 'w1', null, now, now, '{}');
    insertIssue.run('I2', 2, 'Ship ctx sql', 'Safe read-only SQLite CLI', 'done', 2, 'w2', null, now, now, '{}');

    db.close();
    return {
      dir,
      dbPath,
      env: cleanCtxTestEnv({
        LEAF_STATE_DB: dbPath,
        LEAF_ACTOR_ID: 'root',
      }),
    };
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('registers sql in ctx --help and prints dedicated ctx sql --help', async () => {
    const rootHelp = await runCtxMain(['--help'], { env: cleanCtxTestEnv() });
    assert.equal(rootHelp.exitCode, 0, rootHelp.stderr);
    assert.match(rootHelp.stdout, /sql "<SELECT \.\.\.>" \[--limit N\] \[--full\]/);
    assert.match(rootHelp.stdout, /sql --tables \| --schema \[TABLE\]/);

    const sqlHelp = await runCtxMain(['sql', '--help'], { env: cleanCtxTestEnv() });
    assert.equal(sqlHelp.exitCode, 0, sqlHelp.stderr);
    assert.match(sqlHelp.stdout, /PRAGMA query_only = ON/);
    assert.match(sqlHelp.stdout, /--tables/);
    assert.match(sqlHelp.stdout, /--schema/);
  });

  it('executes valid SELECT, WITH, EXPLAIN, and read-only PRAGMA queries in table and --json formats', async () => {
    const fx = makeFixture();

    // Basic SELECT (compact table)
    const selectRes = await runCtxMain(
      ['sql', 'SELECT id, kind, status FROM actors ORDER BY id ASC;'],
      { env: fx.env, cwd: fx.dir },
    );
    assert.equal(selectRes.exitCode, 0, selectRes.stderr);
    assert.match(selectRes.stdout, /id\s+\|\s+kind\s+\|\s+status/);
    assert.match(selectRes.stdout, /root\s+\|\s+root\s+\|\s+running/);
    assert.match(selectRes.stdout, /w1\s+\|\s+worker\s+\|\s+idle/);
    assert.match(selectRes.stdout, /w2\s+\|\s+worker\s+\|\s+running/);

    // SELECT with --json, leading comments, string literals containing write keywords & semicolons, and scalar replace()
    const jsonRes = await runCtxMain(
      [
        'sql',
        '--json',
        `/* inspect issues */
         -- safe string literal with write keywords and semicolon
         SELECT id, replace(title, 'Drop', 'Prune') AS updated_title, 'DELETE FROM actors; DROP TABLE issues' AS note
         FROM issues
         WHERE title LIKE '%Drop%'`,
      ],
      { env: fx.env, cwd: fx.dir },
    );
    assert.equal(jsonRes.exitCode, 0, jsonRes.stderr);
    const parsed = JSON.parse(jsonRes.stdout) as {
      columns: string[];
      rows: Array<Record<string, unknown>>;
      rowCount: number;
      limit: number;
      truncated: boolean;
    };
    assert.deepEqual(parsed.columns, ['id', 'updated_title', 'note']);
    assert.equal(parsed.rowCount, 1);
    assert.equal(parsed.limit, DEFAULT_SQL_ROW_LIMIT);
    assert.equal(parsed.truncated, false);
    assert.equal(parsed.rows[0].id, 'I1');
    assert.equal(parsed.rows[0].updated_title, 'Prune stale cache');
    assert.equal(parsed.rows[0].note, 'DELETE FROM actors; DROP TABLE issues');

    // WITH CTE + WITH RECURSIVE
    const cteRes = await runCtxMain(
      [
        'sql',
        '--json',
        `WITH active_workers AS (SELECT id, spent_cents FROM actors WHERE kind = 'worker')
         SELECT COUNT(*) AS cnt, SUM(spent_cents) AS total_spent FROM active_workers`,
      ],
      { env: fx.env, cwd: fx.dir },
    );
    assert.equal(cteRes.exitCode, 0, cteRes.stderr);
    const cteParsed = JSON.parse(cteRes.stdout) as { rows: Array<{ cnt: number; total_spent: number }> };
    assert.equal(cteParsed.rows[0].cnt, 2);
    assert.equal(cteParsed.rows[0].total_spent, 46);

    const recRes = await runCtxMain(
      [
        'sql',
        '--json',
        'WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 4) SELECT n FROM seq',
      ],
      { env: fx.env, cwd: fx.dir },
    );
    assert.equal(recRes.exitCode, 0, recRes.stderr);
    const recParsed = JSON.parse(recRes.stdout) as { rows: Array<{ n: number }> };
    assert.deepEqual(
      recParsed.rows.map((r) => r.n),
      [1, 2, 3, 4],
    );

    // EXPLAIN QUERY PLAN
    const explainRes = await runCtxMain(
      ['sql', '--json', 'EXPLAIN QUERY PLAN SELECT id FROM actors WHERE status = \'idle\''],
      { env: fx.env, cwd: fx.dir },
    );
    assert.equal(explainRes.exitCode, 0, explainRes.stderr);
    const explainParsed = JSON.parse(explainRes.stdout) as { rowCount: number };
    assert.ok(explainParsed.rowCount >= 1);

    // Read-only PRAGMA table_info & table_list
    const tiRes = await runCtxMain(['sql', '--json', 'PRAGMA table_info(actors)'], {
      env: fx.env,
      cwd: fx.dir,
    });
    assert.equal(tiRes.exitCode, 0, tiRes.stderr);
    const tiParsed = JSON.parse(tiRes.stdout) as { rows: Array<{ name: string }> };
    assert.ok(tiParsed.rows.some((r) => r.name === 'id'));
    assert.ok(tiParsed.rows.some((r) => r.name === 'status'));

    const tlRes = await runCtxMain(['sql', '--json', 'PRAGMA table_list'], {
      env: fx.env,
      cwd: fx.dir,
    });
    assert.equal(tlRes.exitCode, 0, tlRes.stderr);
    const tlParsed = JSON.parse(tlRes.stdout) as { rows: Array<{ name: string }> };
    assert.ok(tlParsed.rows.some((r) => r.name === 'actors'));

    // Empty result set
    const emptyRes = await runCtxMain(
      ['sql', "SELECT id FROM actors WHERE id = 'does-not-exist'"],
      { env: fx.env, cwd: fx.dir },
    );
    assert.equal(emptyRes.exitCode, 0, emptyRes.stderr);
    assert.equal(emptyRes.stdout.trim(), '(0 rows)');

    // Stdin query (`ctx sql -`)
    const stdinRes = await runCtxMain(['sql', '-', '--json'], {
      env: fx.env,
      cwd: fx.dir,
      stdin: 'SELECT COUNT(*) AS n FROM issues\n',
    });
    assert.equal(stdinRes.exitCode, 0, stdinRes.stderr);
    assert.equal((JSON.parse(stdinRes.stdout) as { rows: Array<{ n: number }> }).rows[0].n, 2);
  });

  it('supports --tables and --schema [TABLE] in both human and --json formats', async () => {
    const fx = makeFixture();

    const tablesHuman = await runCtxMain(['sql', '--tables'], { env: fx.env, cwd: fx.dir });
    assert.equal(tablesHuman.exitCode, 0, tablesHuman.stderr);
    assert.match(tablesHuman.stdout, /type\s+\|\s+name/);
    assert.match(tablesHuman.stdout, /table\s+\|\s+actors/);
    assert.match(tablesHuman.stdout, /table\s+\|\s+issues/);

    const tablesJson = await runCtxMain(['sql', '--tables', '--json'], { env: fx.env, cwd: fx.dir });
    assert.equal(tablesJson.exitCode, 0, tablesJson.stderr);
    const tData = JSON.parse(tablesJson.stdout) as { tables: Array<{ type: string; name: string }>; count: number };
    assert.equal(tData.count, tData.tables.length);
    assert.ok(tData.tables.some((t) => t.name === 'actors'));
    assert.ok(tData.tables.some((t) => t.name === 'messages_meta'));
    assert.equal(tData.tables.some((t) => t.name === 'memories'), false);

    const schemaAll = await runCtxMain(['sql', '--schema'], { env: fx.env, cwd: fx.dir });
    assert.equal(schemaAll.exitCode, 0, schemaAll.stderr);
    assert.match(schemaAll.stdout, /CREATE TABLE actors/i);
    assert.match(schemaAll.stdout, /CREATE TABLE issues/i);

    const schemaActors = await runCtxMain(['sql', '--schema', 'actors', '--json'], {
      env: fx.env,
      cwd: fx.dir,
    });
    assert.equal(schemaActors.exitCode, 0, schemaActors.stderr);
    const sData = JSON.parse(schemaActors.stdout) as {
      table: string;
      schema: Array<{ type: string; tbl_name: string; sql: string }>;
      count: number;
    };
    assert.equal(sData.table, 'actors');
    assert.ok(sData.count >= 1);
    assert.ok(sData.schema.every((row) => row.tbl_name === 'actors'));
    assert.ok(sData.schema.some((row) => row.type === 'table' && /CREATE TABLE actors/i.test(row.sql)));

    const schemaMissing = await runCtxMain(['sql', '--schema', 'no_such_table'], {
      env: fx.env,
      cwd: fx.dir,
    });
    assert.equal(schemaMissing.exitCode, 0, schemaMissing.stderr);
    assert.match(schemaMissing.stdout, /no schema found for table "no_such_table"/);
  });

  it('enforces default row limit (200) truncation and custom --limit overrides', async () => {
    const fx = makeFixture();
    // Seed 215 pinned notes in messages_meta to exceed default 200 row cap
    const db = openKernelDb(fx.dbPath);
    const ins = db.raw.prepare(
      `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
       VALUES (?, 'root', 'system', 'note', ?, ?, ?)`,
    );
    const now = Date.now();
    for (let i = 1; i <= 215; i += 1) {
      ins.run(
        `note-${String(i).padStart(3, '0')}`,
        `topic-${i}`,
        now + i,
        JSON.stringify({ systemPin: true, scope: 'global', topic: `topic-${i}`, content: `body-${i}` }),
      );
    }
    db.close();

    // Default limit = 200 -> truncated: true
    const defJson = await runCtxMain(
      ['sql', '--json', "SELECT id, summary FROM messages_meta WHERE kind = 'note' ORDER BY id ASC"],
      { env: fx.env, cwd: fx.dir },
    );
    assert.equal(defJson.exitCode, 0, defJson.stderr);
    const dParsed = JSON.parse(defJson.stdout) as {
      rowCount: number;
      limit: number;
      truncated: boolean;
    };
    assert.equal(dParsed.rowCount, 200);
    assert.equal(dParsed.limit, 200);
    assert.equal(dParsed.truncated, true);

    // Human table shows truncation footer
    const smallTable = await runCtxMain(
      ['sql', '--limit', '5', "SELECT id, summary FROM messages_meta WHERE kind = 'note' ORDER BY id ASC"],
      { env: fx.env, cwd: fx.dir },
    );
    assert.equal(smallTable.exitCode, 0, smallTable.stderr);
    assert.match(smallTable.stdout, /note-001/);
    assert.match(smallTable.stdout, /note-005/);
    assert.doesNotMatch(smallTable.stdout, /note-006/);
    assert.match(smallTable.stdout, /\.\.\. truncated at 5 rows \(pass --limit N to raise cap\)/);

    // Higher explicit --limit 250 -> returns all 215 rows with truncated: false
    const fullJson = await runCtxMain(
      ['sql', '--limit', '250', '--json', "SELECT id FROM messages_meta WHERE kind = 'note' ORDER BY id ASC"],
      { env: fx.env, cwd: fx.dir },
    );
    assert.equal(fullJson.exitCode, 0, fullJson.stderr);
    const fParsed = JSON.parse(fullJson.stdout) as {
      rowCount: number;
      limit: number;
      truncated: boolean;
    };
    assert.equal(fParsed.rowCount, 215);
    assert.equal(fParsed.limit, 250);
    assert.equal(fParsed.truncated, false);
  });

  it('strictly rejects INSERT/UPDATE/DELETE/DROP/ATTACH/PRAGMA writes and multi-statement SQL without mutating DB', async () => {
    const fx = makeFixture();
    const evilQueries = [
      "INSERT INTO actors (id, kind, name, updated_at) VALUES ('evil', 'worker', 'Evil', 0)",
      "UPDATE actors SET status = 'killed' WHERE id = 'w1'",
      "DELETE FROM actors WHERE id = 'w2'",
      "REPLACE INTO actors (id, kind, name, updated_at) VALUES ('w1', 'worker', 'Pwn', 0)",
      'DROP TABLE actors',
      'ALTER TABLE actors ADD COLUMN evil TEXT',
      'CREATE TABLE evil (id INT)',
      'CREATE TEMP TABLE evil (id INT)',
      "ATTACH DATABASE ':memory:' AS evil",
      'DETACH DATABASE main',
      'VACUUM',
      'REINDEX',
      'ANALYZE',
      'BEGIN TRANSACTION',
      'COMMIT',
      'ROLLBACK',
      'SAVEPOINT sp1',
      'RELEASE sp1',
      'SELECT 1; DROP TABLE actors',
      'SELECT 1; SELECT 2',
      '/* bypass */ DELETE FROM actors',
      '-- bypass\nINSERT INTO actors (id, kind, name, updated_at) VALUES (\'x\', \'worker\', \'x\', 0)',
      'WITH x AS (SELECT 1) DELETE FROM actors',
      "WITH x AS (SELECT 1) UPDATE actors SET status = 'killed'",
      "WITH x AS (SELECT 1) INSERT INTO actors (id, kind, name, updated_at) VALUES ('x', 'worker', 'x', 0)",
      "WITH x AS (SELECT 1) REPLACE INTO actors (id, kind, name, updated_at) VALUES ('w1', 'worker', 'x', 0)",
      'EXPLAIN DELETE FROM actors',
      "EXPLAIN QUERY PLAN UPDATE actors SET status = 'killed'",
      'PRAGMA query_only = OFF',
      'PRAGMA writable_schema = ON',
      'PRAGMA journal_mode = DELETE',
      'PRAGMA wal_checkpoint(TRUNCATE)',
      'PRAGMA user_version = 42',
      'PRAGMA foreign_keys = OFF',
      'PRAGMA table_info(actors) = 1',
      'PRAGMA table_info(actors); DROP TABLE actors',
      "SELECT load_extension('/tmp/evil.so')",
      '',
      '   ',
      ';',
      '/* comment only */',
      "SELECT 'unterminated",
      'SELECT /* unterminated',
    ];

    for (const q of evilQueries) {
      const res = await runCtxMain(['sql', q], { env: fx.env, cwd: fx.dir });
      assert.equal(res.exitCode, 1, `CLI must exit 1 for: ${JSON.stringify(q)}`);
      assert.match(res.stderr, /ctx error:/);
    }

    // Verify DB contents are completely untouched
    const verify = await runCtxMain(
      ['sql', '--json', 'SELECT id, status FROM actors ORDER BY id ASC'],
      { env: fx.env, cwd: fx.dir },
    );
    assert.equal(verify.exitCode, 0, verify.stderr);
    const rows = (JSON.parse(verify.stdout) as { rows: Array<{ id: string; status: string }> }).rows;
    assert.deepEqual(rows, [
      { id: 'root', status: 'running' },
      { id: 'w1', status: 'idle' },
      { id: 'w2', status: 'running' },
    ]);
  });

  it('respects default OS local dataDir (~/.leaf/state.db) resolution and rejects invalid CLI flag combinations', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-ctx-sql-default-'));
    tempDirs.push(dir);
    const fakeHome = path.join(dir, 'home');
    const defaultDbPath = path.join(fakeHome, '.leaf', 'state.db');
    const db = openKernelDb(defaultDbPath);
    db.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('a-default', 'root', 'DefaultRoot', 'idle', ?)`,
      )
      .run(Date.now());
    db.close();

    // Without LEAF_STATE_DB/LEAF_DATA_DIR, resolves OS default local data dir (<HOME>/.leaf/state.db)
    const homeEnv = cleanCtxTestEnv({ HOME: fakeHome });
    delete homeEnv.XDG_DATA_HOME;
    const res = await runCtxMain(['sql', '--json', 'SELECT id FROM actors'], {
      env: homeEnv,
      cwd: dir,
    });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.deepEqual(
      (JSON.parse(res.stdout) as { rows: Array<{ id: string }> }).rows,
      [{ id: 'a-default' }],
    );

    // Invalid flag combinations & bad limits
    const badCombo = await runCtxMain(['sql', '--tables', '--schema'], {
      env: cleanCtxTestEnv(),
      cwd: dir,
    });
    assert.equal(badCombo.exitCode, 1);
    assert.match(badCombo.stderr, /Cannot combine --tables, --schema, and a SQL query/);

    const unknownFlag = await runCtxMain(['sql', '--bogus', 'SELECT 1'], {
      env: cleanCtxTestEnv(),
      cwd: dir,
    });
    assert.equal(unknownFlag.exitCode, 2);
    assert.match(unknownFlag.stderr, /Unknown flag --bogus/);

    const badLimit = await runCtxMain(['sql', '--limit=0', 'SELECT 1'], {
      env: cleanCtxTestEnv(),
      cwd: dir,
    });
    assert.equal(badLimit.exitCode, 1);
    assert.match(badLimit.stderr, /Invalid --limit value/);

    const missingLimitVal = await runCtxMain(['sql', '--limit'], {
      env: cleanCtxTestEnv(),
      cwd: dir,
    });
    assert.equal(missingLimitVal.exitCode, 1);
    assert.match(missingLimitVal.stderr, /Missing value for --limit/);

    const missingDb = await runCtxMain(['sql', 'SELECT 1'], {
      env: cleanCtxTestEnv({ LEAF_STATE_DB: path.join(dir, 'missing.db') }),
      cwd: dir,
    });
    assert.equal(missingDb.exitCode, 1);
    assert.match(missingDb.stderr, /State database not found/);
  });
});
