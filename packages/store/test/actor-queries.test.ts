import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  InvalidCursorError,
  buildGatewayResourcesPayload,
  classifyModelProvider,
  encodeActorCursor,
  normalizeResourcesRange,
  parseActorCursor,
  queryActorAggregateSummary,
  queryActorPage,
} from '../src/index.ts';

function createActorQueryDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE actors (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      parent_id TEXT,
      project_id TEXT,
      status TEXT NOT NULL,
      model TEXT,
      work_dir TEXT,
      budget_cents REAL NOT NULL DEFAULT -1,
      spent_cents REAL NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE actor_spend_tombstones (
      actor_id TEXT PRIMARY KEY,
      spent_cents REAL NOT NULL DEFAULT 0,
      deleted_at INTEGER NOT NULL DEFAULT 0
    );
  `);
  return db;
}

describe('@leaf/store actor-queries', () => {
  it('encodes/parses actor cursors, classifies model providers, and normalizes resource ranges', () => {
    assert.equal(encodeActorCursor(1700000000.9, 42.7), '1700000000:42');
    assert.deepEqual(parseActorCursor('1700000000:42'), { ok: true, value: { updatedAt: 1700000000, rowid: 42 } });
    assert.deepEqual(parseActorCursor('99'), { ok: true, value: { rowid: 99 } });
    assert.deepEqual(parseActorCursor('   '), { ok: true, value: null });
    assert.deepEqual(parseActorCursor('not-a-cursor'), { ok: false, error: 'invalid_cursor' });
    assert.deepEqual(parseActorCursor('10:0'), { ok: false, error: 'invalid_cursor' });

    assert.equal(classifyModelProvider('anthropic/claude-sonnet-4'), 'anthropic');
    assert.equal(classifyModelProvider('claude-opus-4'), 'anthropic');
    assert.equal(classifyModelProvider('gpt-5'), 'openai');
    assert.equal(classifyModelProvider('gemini-2.5-pro'), 'google');
    assert.equal(classifyModelProvider('codex'), 'codex');
    assert.equal(classifyModelProvider(''), 'default');

    assert.equal(normalizeResourcesRange('7D'), '7d');
    assert.equal(normalizeResourcesRange('all'), 'all');
    assert.equal(normalizeResourcesRange('bogus'), '24h');
  });

  it('aggregates actors, paginates deterministically with keyset cursors, and builds resources payload', () => {
    const db = createActorQueryDb();
    try {
      const now = 1_700_000_000_000;
      const insert = db.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insert.run('root-1', 'root', 'Root', null, null, 'idle', 'openai/gpt-5', null, -1, 12.5, now - 1000);
      insert.run('w-1', 'worker', 'W1', 'root-1', 'p1', 'running', 'anthropic/claude-sonnet-4', null, -1, 5.25, now - 500);
      insert.run('w-2', 'worker', 'W2', 'root-1', 'p1', 'exited', 'anthropic/claude-sonnet-4', null, -1, 3.0, now - 2000);
      db.prepare(`INSERT INTO actor_spend_tombstones (actor_id, spent_cents, deleted_at) VALUES (?, ?, ?)`)
        .run('w-reaped', 2.25, now - 1500);

      const summary = queryActorAggregateSummary(db);
      assert.equal(summary.total, 3);
      assert.equal(summary.running, 1);
      assert.equal(summary.idle, 1);
      assert.equal(summary.exited, 1);
      assert.equal(summary.byRole.root, 1);
      assert.equal(summary.byRole.worker, 2);
      assert.equal(summary.byEngine.openai, 1);
      assert.equal(summary.byEngine.anthropic, 2);

      const page1 = queryActorPage(db, { limit: 2 });
      assert.equal(page1.total, 3);
      assert.equal(page1.more, true);
      assert.deepEqual(page1.items.map((a) => a.id), ['w-1', 'root-1']);
      assert.ok(page1.nextCursor);

      const page2 = queryActorPage(db, { limit: 2, cursor: page1.nextCursor });
      assert.equal(page2.total, 3);
      assert.equal(page2.more, false);
      assert.equal(page2.nextCursor, null);
      assert.deepEqual(page2.items.map((a) => a.id), ['w-2']);

      assert.throws(() => queryActorPage(db, { cursor: 'bad' }), InvalidCursorError);

      const payload = buildGatewayResourcesPayload(db, {
        now,
        range: '24h',
        openIssuesCount: 4,
        availableModels: ['openai/gpt-5'],
        defaultModel: 'openai/gpt-5',
      });
      const spend = payload.spend as { billedCostCents: number; lifetimeSpentCents: number; tombstoneSpentCents: number };
      assert.equal(spend.billedCostCents, 23);
      assert.equal(spend.lifetimeSpentCents, 23);
      assert.equal(spend.tombstoneSpentCents, 2.25);
    } finally {
      db.close();
    }
  });
});
