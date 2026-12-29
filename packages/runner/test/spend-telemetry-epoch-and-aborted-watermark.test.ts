import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  queryActorContextWatermark,
  queryActorPostCompactMetricsLight,
} from '../../store/src/index.ts';
import { ProtocolError } from '../src/boundary-client.ts';
import {
  readLiveActorContextTelemetry,
  recordLiveActorContextTelemetry,
  resetLiveActorContextTelemetryMemoryForTests,
} from '../src/live-context-telemetry.ts';
import {
  recordUnconfirmedSpendLedger,
  replayUnconfirmedSpendLedger,
  resolveUnconfirmedSpendLedgerPath,
} from '../src/unconfirmed-spend-ledger.ts';

function makeSpendEntry(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    source: 'harness',
    actorId: 'worker-i5611',
    sessionId: 'session-i5611',
    turnId: 'turn-i5611',
    totalCostCents: 1,
    spendItems: [{ accountingId: 'acct:i5611:1', kind: 'main', costCents: 1 }],
    error: 'test',
    ...extra,
  };
}

test('Kernel epoch verdict evicts a ledger record when replay target is only a ledger directory', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5611-ledger-'));
  try {
    const ledgerDir = path.join(dir, 'unconfirmed-spend-ledger');
    const written = recordUnconfirmedSpendLedger(ledgerDir, makeSpendEntry({ dbEpoch: 'epoch-old' }));
    assert.equal(written.persisted, true);

    let commits = 0;
    const client = {
      isConnected: () => true,
      commitBoundary: async () => {
        commits += 1;
        throw new ProtocolError('DB_EPOCH_MISMATCH', 'workspace changed', {
          expectedDbEpoch: 'epoch-old',
          currentDbEpoch: 'epoch-new',
        });
      },
    };
    const replay = await replayUnconfirmedSpendLedger(client, ledgerDir);
    assert.equal(commits, 1);
    assert.equal(replay.settled, 0);
    assert.equal(replay.remaining, 0);
    assert.deepEqual(replay.errors, []);
    assert.deepEqual(fs.readdirSync(resolveUnconfirmedSpendLedgerPath(ledgerDir)), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy epoch-less ledger records created before db_epoch rotation are retired before RPC', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5611-legacy-ledger-'));
  const dbPath = path.join(dir, 'state.db');
  const db = new DatabaseSync(dbPath);
  try {
    const resetAt = Date.now() + 10_000;
    db.exec('CREATE TABLE kernel_meta (key TEXT PRIMARY KEY, val TEXT NOT NULL, updated_at INTEGER NOT NULL)');
    db.prepare('INSERT INTO kernel_meta(key, val, updated_at) VALUES (?, ?, ?)').run('db_epoch', 'epoch-new', resetAt);
    const ledgerDir = resolveUnconfirmedSpendLedgerPath({ dbPath });
    fs.mkdirSync(ledgerDir, { recursive: true });
    fs.writeFileSync(
      path.join(ledgerDir, 'legacy.json'),
      JSON.stringify({ version: 1, recordedAt: resetAt - 1, ...makeSpendEntry() }),
      'utf8',
    );

    let commits = 0;
    const client = {
      isConnected: () => true,
      commitBoundary: async () => {
        commits += 1;
        return { seq: 1, committedAt: Date.now(), spentCents: 1, drained: 0 };
      },
    };
    const replay = await replayUnconfirmedSpendLedger(client, { dbPath });
    assert.equal(commits, 0);
    assert.equal(replay.remaining, 0);
    assert.deepEqual(replay.errors, []);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a late pre-reset telemetry sample cannot be restamped under the replacement epoch', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i5611-telemetry-'));
  const dbPath = path.join(dir, 'state.db');
  const db = new DatabaseSync(dbPath);
  resetLiveActorContextTelemetryMemoryForTests();
  try {
    db.exec('CREATE TABLE kernel_meta (key TEXT PRIMARY KEY, val TEXT NOT NULL, updated_at INTEGER NOT NULL)');
    db.prepare('INSERT INTO kernel_meta(key, val, updated_at) VALUES (?, ?, ?)').run('db_epoch', 'epoch-old', Date.now());
    const first = recordLiveActorContextTelemetry({
      actorId: 'worker-i5611',
      dbPath,
      dbEpoch: 'epoch-old',
      turnId: 'turn-old',
      contextTokens: 155_000,
      nowMs: Date.now(),
    });
    assert.ok(first);
    db.prepare('UPDATE kernel_meta SET val = ?, updated_at = ? WHERE key = ?').run('epoch-new', Date.now() + 1, 'db_epoch');
    assert.equal(readLiveActorContextTelemetry('worker-i5611', dbPath), null);
    assert.equal(
      recordLiveActorContextTelemetry({
        actorId: 'worker-i5611',
        dbPath,
        dbEpoch: 'epoch-old',
        turnId: 'turn-old',
        contextTokens: 155_001,
      }),
      null,
    );
    assert.equal(readLiveActorContextTelemetry('worker-i5611', dbPath), null);
  } finally {
    resetLiveActorContextTelemetryMemoryForTests();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('aborted first turn of a fresh CLI session owns the session watermark without inheriting old context', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE actors (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL,
        parent_id TEXT, project_id TEXT, status TEXT NOT NULL DEFAULT 'idle',
        model TEXT, work_dir TEXT, budget_cents INTEGER NOT NULL DEFAULT -1,
        spent_cents INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
      );
      CREATE TABLE messages_meta (
        id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, turn_id TEXT,
        role TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
        trace_id TEXT, token_count INTEGER NOT NULL DEFAULT 0,
        cost_cents INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
        meta TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE view_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id TEXT NOT NULL,
        entry_id TEXT NOT NULL, entry_kind TEXT NOT NULL, position INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 1, token_count INTEGER NOT NULL DEFAULT 0,
        trace_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
    `);
    db.prepare('INSERT INTO actors(id, kind, name, status, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('worker-i5611', 'worker', 'Worker', 'running', Date.now());
    db.prepare(`INSERT INTO messages_meta(id, actor_id, role, kind, created_at, meta)
      VALUES (?, ?, 'system', 'compact', ?, '{}')`).run('compact-i5611', 'worker-i5611', 1);
    const insert = db.prepare(`INSERT INTO messages_meta(id, actor_id, turn_id, role, kind, created_at, meta)
      VALUES (?, ?, ?, 'assistant', 'delegate', ?, ?)`);
    insert.run(
      'old-turn-i5611', 'worker-i5611', 'old-turn-i5611', 2,
      JSON.stringify({ externalSessionId: 'session-old', contextTokens: 168_000, contextWindowTokens: 200_000 }),
    );
    insert.run(
      'new-turn-i5611', 'worker-i5611', 'new-turn-i5611', 3,
      JSON.stringify({ externalSessionId: 'session-new', aborted: true }),
    );
    const view = db.prepare(`INSERT INTO view_entries(actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at)
      VALUES (?, ?, 'assistant', ?, 1, 1, ?, ?)`);
    view.run('worker-i5611', 'old-turn-i5611', 1, 2, 2);
    view.run('worker-i5611', 'new-turn-i5611', 2, 3, 3);

    const light = queryActorPostCompactMetricsLight(db, 'worker-i5611');
    assert.equal(light.latestPostCompactSessionId, 'session-new');
    assert.equal(light.contextWindowTokens, null);
    assert.equal(queryActorContextWatermark(db, 'worker-i5611').contextWindowTokens, null);
  } finally {
    db.close();
  }
});
