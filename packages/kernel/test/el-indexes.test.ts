import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { openKernelDb, SCHEMA_VERSION } from '../src/index.ts';
import { ensureIndexes } from '../src/store/schema.ts';
import { makeTmpDir } from './helpers.ts';

const EXPECTED_INDEXES = [
  'idx_actors_updated',
  'idx_issues_open_sort',
  'idx_inbox_scheduled',
] as const;

function getIndexNames(db: ReturnType<typeof openKernelDb>): Set<string> {
  const rows = db.raw
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (?, ?, ?)`)
    .all(...EXPECTED_INDEXES) as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function explainPlan(
  db: ReturnType<typeof openKernelDb>,
  sql: string,
  params: Array<string | number | null> = [],
): string {
  const rows = db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{
    detail: string;
  }>;
  return rows.map((r) => r.detail).join('\n');
}

describe('EL-Idx covering/partial SQLite indexes for Gateway hot queries', () => {
  it('ignores formatting, preserves literal case, and rolls back failed index replacements', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE items(id INTEGER, kind TEXT);
        INSERT INTO items VALUES (1, 'Message'), (1, 'Message');
        CREATE INDEX idx_items ON items(id) WHERE kind = 'message';
      `);
      const version = () => Number(db.prepare('PRAGMA schema_version').get()?.schema_version);
      const before = version();
      ensureIndexes(db, "CREATE INDEX IF NOT EXISTS idx_items on items ( id ) where kind='message';");
      assert.equal(version(), before);
      const ddl = "CREATE INDEX idx_items ON items(id) WHERE kind = 'Message';";
      ensureIndexes(db, ddl);
      assert.equal(version(), before + 2);
      assert.throws(() => ensureIndexes(db, ddl.replace('INDEX', 'UNIQUE INDEX')), /UNIQUE constraint failed/);
      assert.equal(version(), before + 2);
      assert.equal(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_items'").get()?.sql, ddl.slice(0, -1));
    } finally {
      db.close();
    }
  });

  it('creates all 3 indexes on a fresh DB and backfills them when migrating a pre-existing DB', () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    let db = openKernelDb(dbPath);
    try {
      const fresh = getIndexNames(db);
      for (const name of EXPECTED_INDEXES) {
        assert.ok(fresh.has(name), `Expected fresh DB to contain index ${name}`);
      }

      // Simulate a pre-existing DB created before EL-Idx existed
      for (const name of EXPECTED_INDEXES) {
        db.raw.exec(`DROP INDEX ${name};`);
      }
      assert.equal(getIndexNames(db).size, 0);
      db.close();

      db = openKernelDb(dbPath);
      const migrated = getIndexNames(db);
      for (const name of EXPECTED_INDEXES) {
        assert.ok(migrated.has(name), `Expected migrated DB to backfill index ${name}`);
      }
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses the 3 new indexes without TEMP B-TREE sorts in EXPLAIN QUERY PLAN', () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const db = openKernelDb(dbPath);
    try {
      const now = Date.now();
      db.inTransaction(() => {
        const insActor = db.raw.prepare(
          `INSERT INTO actors (id, kind, name, status, budget_cents, spent_cents, updated_at)
           VALUES (?, 'worker', ?, 'idle', 500, 0, ?)`,
        );
        for (let i = 1; i <= 50; i += 1) {
          insActor.run(`actor-${i}`, `w-${i}`, now - i * 1000);
        }

        const insIssue = db.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at)
           VALUES (?, ?, ?, '', ?, ?, ?, ?)`,
        );
        for (let i = 1; i <= 200; i += 1) {
          const status = i % 3 === 0 ? 'done' : 'todo';
          insIssue.run(`iss-${i}`, i, `Issue ${i}`, status, i % 4, now - i * 1000, now - i * 500);
        }

        const insInbox = db.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, drained_at, created_at)
           VALUES (?, 'root', 'message', '{}', ?, ?, ?)`,
        );
        for (let i = 1; i <= 200; i += 1) {
          const drained = i <= 150 ? now - 1000 : null;
          const deliverAt = i > 180 ? now + i * 1000 : now - i * 1000;
          insInbox.run(`actor-${(i % 10) + 1}`, deliverAt, drained, now - i * 1000);
        }
      });

      const queries: Array<{
        label: string;
        sql: string;
        params: Array<string | number | null>;
        expectedIndex: (typeof EXPECTED_INDEXES)[number];
      }> = [
        {
          label: 'actors ORDER BY updated_at DESC',
          sql: `SELECT id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at
                FROM actors
                ORDER BY updated_at DESC`,
          params: [],
          expectedIndex: 'idx_actors_updated',
        },
        {
          label: 'open issues sorted by priority/updated_at/num',
          sql: `SELECT id, num, title, status, priority, updated_at
                FROM issues
                WHERE status NOT IN ('done', 'cancelled')
                ORDER BY priority ASC, updated_at DESC, num DESC`,
          params: [],
          expectedIndex: 'idx_issues_open_sort',
        },
        {
          label: 'scheduled inbox pending timers',
          sql: `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at
                FROM inbox
                WHERE drained_at IS NULL AND deliver_at > ?
                ORDER BY deliver_at ASC
                LIMIT 200`,
          params: [now],
          expectedIndex: 'idx_inbox_scheduled',
        },
      ];

      const verifyAll = (phase: string) => {
        for (const q of queries) {
          const plan = explainPlan(db, q.sql, q.params);
          assert.match(
            plan,
            new RegExp(`USING (COVERING )?INDEX ${q.expectedIndex}`),
            `[${phase}] ${q.label} must use ${q.expectedIndex}, got:\n${plan}`,
          );
          assert.doesNotMatch(
            plan,
            /TEMP B-TREE/i,
            `[${phase}] ${q.label} must not use TEMP B-TREE, got:\n${plan}`,
          );
        }
      };

      verifyAll('pre-ANALYZE');
      db.raw.exec('ANALYZE;');
      verifyAll('post-ANALYZE');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates and backfills partial index idx_inbox_ref_id at SCHEMA_VERSION >= 4', () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    let db = openKernelDb(dbPath);
    try {
      assert.ok(SCHEMA_VERSION >= 4);
      const hasIdx = (d: ReturnType<typeof openKernelDb>) =>
        Boolean(
          d.raw
            .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_inbox_ref_id'`)
            .get(),
        );
      assert.equal(hasIdx(db), true, 'fresh DB must include idx_inbox_ref_id');
      const uv = Number(
        (db.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      );
      assert.equal(uv, SCHEMA_VERSION, 'PRAGMA user_version must match SCHEMA_VERSION');

      db.raw.exec('DROP INDEX idx_inbox_ref_id;');
      assert.equal(hasIdx(db), false);
      db.close();

      db = openKernelDb(dbPath);
      assert.equal(hasIdx(db), true, 'reopening existing DB must backfill idx_inbox_ref_id');
      const plan = explainPlan(
        db,
        `SELECT 1 FROM inbox ib WHERE ib.ref_id = ? AND (ib.sender_id = 'user' OR ib.sender_id LIKE 'im:%')`,
        ['I1'],
      );
      assert.match(plan, /SEARCH ib USING INDEX idx_inbox_ref_id/);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
