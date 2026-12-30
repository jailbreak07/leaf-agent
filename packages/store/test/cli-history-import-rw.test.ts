import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { indexMessageMetaInTx, openKernelDb } from '../../kernel/src/index.ts';
import { normalizeSearchIndexText } from '../../platform/src/index.ts';
import {
  createCliHistoryImportStore,
  deleteImportedMessages,
  insertImportedFtsFallback,
  insertImportedMessageIfAbsent,
  isCliHistoryImportStore,
} from '../src/index.ts';

function makeMeta(fields: {
  source: 'claude' | 'codex';
  projectPath: string;
  projectName: string;
  content: string;
  sessionId?: string | null;
  importedAt?: number;
}): string {
  return JSON.stringify({
    source: fields.source,
    projectPath: fields.projectPath,
    projectName: fields.projectName,
    sessionId: fields.sessionId ?? null,
    content: fields.content,
    importedAt: fields.importedAt ?? 1_700_000_000_000,
  });
}

describe('cli-history-import-rw Store write adapter', () => {
  it('deduplicates imported messages idempotently and integrates with indexMessageMetaInTx', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-store-cli-hist-idemp-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = openKernelDb(path.join(dir, 'state.db'));
    t.after(() => db.close());

    let canonicalCalls = 0;
    const store = createCliHistoryImportStore(db.raw, {
      indexMessageMeta: (raw, row) => {
        canonicalCalls += 1;
        indexMessageMetaInTx(raw, row);
      },
    });
    assert.equal(isCliHistoryImportStore(store), true);
    assert.equal(store.raw, db.raw);

    const record = {
      id: 'cli-history-dedup-001',
      summary: 'demo: 限流器重试修复',
      createdAt: 1_700_000_001_000,
      meta: makeMeta({
        source: 'claude',
        projectPath: '/work/demo',
        projectName: 'demo',
        content: '请继续完善限流器重试逻辑',
      }),
    };

    const first = store.insertImportedMessageIfAbsent(record, {
      fallbackText: `${record.summary}\n请继续完善限流器重试逻辑`,
    });
    assert.equal(first.inserted, true);
    assert.ok(first.rowid > 0);
    assert.equal(first.indexedVia, 'canonical');
    assert.equal(canonicalCalls, 1);

    // Duplicate ID must conflict-skip without updating row or re-invoking FTS indexer.
    const second = store.insertImportedMessageIfAbsent(
      {
        ...record,
        summary: 'demo: mutated summary must be ignored',
      },
      { fallbackText: 'should not run' },
    );
    assert.equal(second.inserted, false);
    assert.equal(second.rowid, 0);
    assert.equal(second.indexedVia, 'none');
    assert.equal(canonicalCalls, 1);

    const stored = db.raw
      .prepare(`SELECT id, actor_id, turn_id, role, kind, summary FROM messages_meta WHERE id = ?`)
      .get(record.id) as {
      id: string;
      actor_id: string;
      turn_id: string | null;
      role: string;
      kind: string;
      summary: string;
    };
    assert.deepEqual({ ...stored }, {
      id: record.id,
      actor_id: 'root',
      turn_id: null,
      role: 'system',
      kind: 'cli_history',
      summary: record.summary,
    });

    const ftsHits = db.raw
      .prepare(`SELECT COUNT(*) AS count FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?`)
      .get(normalizeSearchIndexText('限流器')) as { count: number };
    assert.equal(Number(ftsHits.count), 1);
  });

  it('preserves caller transaction semantics on rollback and commit', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-store-cli-hist-tx-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = openKernelDb(path.join(dir, 'state.db'));
    t.after(() => db.close());

    const store = createCliHistoryImportStore(db.raw, {
      indexMessageMeta: indexMessageMetaInTx,
    });

    // Rollback must atomically undo both messages_meta and messages_meta_fts_v2 writes.
    db.raw.exec('BEGIN IMMEDIATE');
    const rolledBack = store.insertImportedMessageIfAbsent({
      id: 'cli-history-tx-rollback',
      summary: 'tx: rollbacktoken',
      createdAt: 1_700_000_010_000,
      meta: makeMeta({
        source: 'codex',
        projectPath: '/work/tx',
        projectName: 'tx',
        content: 'unique rollbacktoken content',
      }),
    });
    assert.equal(rolledBack.inserted, true);
    assert.equal(rolledBack.indexedVia, 'canonical');
    db.raw.exec('ROLLBACK');

    const afterRollbackRow = db.raw
      .prepare(`SELECT COUNT(*) AS count FROM messages_meta WHERE id = ?`)
      .get('cli-history-tx-rollback') as { count: number };
    const afterRollbackFts = db.raw
      .prepare(`SELECT COUNT(*) AS count FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?`)
      .get('rollbacktoken') as { count: number };
    assert.equal(Number(afterRollbackRow.count), 0);
    assert.equal(Number(afterRollbackFts.count), 0);

    // Commit persists both insert and delete inside caller's explicit transaction.
    db.raw.exec('BEGIN IMMEDIATE');
    store.insertImportedMessageIfAbsent({
      id: 'cli-history-tx-keep',
      summary: 'tx: keeptoken',
      createdAt: 1_700_000_011_000,
      meta: makeMeta({
        source: 'claude',
        projectPath: '/work/keep',
        projectName: 'keep',
        content: 'unique keeptoken content',
      }),
    });
    store.insertImportedMessageIfAbsent({
      id: 'cli-history-tx-drop',
      summary: 'tx: droptoken',
      createdAt: 1_700_000_012_000,
      meta: makeMeta({
        source: 'codex',
        projectPath: '/work/drop',
        projectName: 'drop',
        content: 'unique droptoken content',
      }),
    });
    assert.equal(store.deleteImportedMessages({ projectPath: '/work/drop' }), 1);
    db.raw.exec('COMMIT');

    assert.equal(
      Number((db.raw.prepare(`SELECT COUNT(*) AS count FROM messages_meta WHERE kind = 'cli_history'`).get() as { count: number }).count),
      1,
    );
    assert.equal(
      Number((db.raw.prepare(`SELECT COUNT(*) AS count FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?`).get('keeptoken') as { count: number }).count),
      1,
    );
    assert.equal(
      Number((db.raw.prepare(`SELECT COUNT(*) AS count FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?`).get('droptoken') as { count: number }).count),
      0,
    );
  });

  it('supports per-project, per-source, combined, and full deletion without touching non-cli_history rows', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-store-cli-hist-del-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = openKernelDb(path.join(dir, 'state.db'));
    t.after(() => db.close());

    // Seed an unrelated assistant message to verify deleteImportedMessages never touches it.
    db.raw.prepare(
      `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
       VALUES ('msg-regular-1', 'root', NULL, 'assistant', 'assistant', 'keep regular assistant', 1700000000000, '{}')`,
    ).run();

    const store = createCliHistoryImportStore(db.raw, {
      indexMessageMeta: indexMessageMetaInTx,
    });
    const seed: Array<{ id: string; source: 'claude' | 'codex'; projectPath: string; token: string }> = [
      { id: 'cli-history-a-claude', source: 'claude', projectPath: '/work/alpha', token: 'alphaclaudetoken' },
      { id: 'cli-history-a-codex', source: 'codex', projectPath: '/work/alpha', token: 'alphacodextoken' },
      { id: 'cli-history-b-claude', source: 'claude', projectPath: '/work/beta', token: 'betaclaudetoken' },
      { id: 'cli-history-b-codex', source: 'codex', projectPath: '/work/beta', token: 'betacodextoken' },
    ];
    for (const item of seed) {
      const res = store.insertImportedMessageIfAbsent({
        id: item.id,
        summary: `proj: ${item.token}`,
        createdAt: 1_700_000_020_000,
        meta: makeMeta({
          source: item.source,
          projectPath: item.projectPath,
          projectName: path.basename(item.projectPath),
          content: `work on ${item.token}`,
        }),
      });
      assert.equal(res.inserted, true);
    }

    const ftsCount = (token: string) =>
      Number((db.raw.prepare(`SELECT COUNT(*) AS count FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?`).get(token) as { count: number }).count);

    // 1. Delete by combined source + projectPath.
    assert.equal(deleteImportedMessages(db.raw, { source: 'claude', projectPath: '/work/alpha' }), 1);
    assert.equal(ftsCount('alphaclaudetoken'), 0);
    assert.equal(ftsCount('alphacodextoken'), 1);
    assert.equal(ftsCount('betaclaudetoken'), 1);

    // 2. Delete by projectPath only.
    assert.equal(deleteImportedMessages(store, { projectPath: '/work/beta' }), 2);
    assert.equal(ftsCount('betaclaudetoken'), 0);
    assert.equal(ftsCount('betacodextoken'), 0);
    assert.equal(ftsCount('alphacodextoken'), 1);

    // 3. Delete by source only.
    assert.equal(deleteImportedMessages(db.raw, { source: 'codex' }), 1);
    assert.equal(ftsCount('alphacodextoken'), 0);

    // 4. Subsequent full delete is idempotent (0) and preserves regular messages.
    assert.equal(deleteImportedMessages(db.raw), 0);
    const regularCount = db.raw
      .prepare(`SELECT COUNT(*) AS count FROM messages_meta WHERE id = 'msg-regular-1'`)
      .get() as { count: number };
    assert.equal(Number(regularCount.count), 1);
  });

  it('uses compatibility FTS fallback when tables or triggers vary and cleans up FTS without delete trigger', () => {
    const db = new DatabaseSync(':memory:');
    try {
      // Partial schema: messages_meta + messages_meta_fts_v2 ONLY (no issues/deliverables, no delete trigger).
      db.exec(`
        CREATE TABLE messages_meta (
          id TEXT PRIMARY KEY,
          actor_id TEXT NOT NULL,
          turn_id TEXT,
          role TEXT NOT NULL,
          kind TEXT NOT NULL,
          summary TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          meta TEXT NOT NULL DEFAULT '{}'
        );
        CREATE VIRTUAL TABLE messages_meta_fts_v2 USING fts5(
          id,
          kind,
          actor_id,
          text,
          content='',
          contentless_delete=1,
          tokenize='porter unicode61'
        );
      `);

      const fakeSecret = ['sk', 'live', 'FallbackSecret9876543210'].join('_');
      const store = createCliHistoryImportStore(db, {
        // Real Kernel indexer fails on this partial schema (no `issues` table), triggering compatibility fallback.
        indexMessageMeta: indexMessageMetaInTx,
      });

      const res = store.insertImportedMessageIfAbsent(
        {
          id: 'cli-history-partial-1',
          summary: 'partial: 分布式锁排查',
          createdAt: 1_700_000_030_000,
          meta: makeMeta({
            source: 'claude',
            projectPath: '/work/partial',
            projectName: 'partial',
            content: '排查分布式锁过期问题',
          }),
        },
        {
          fallbackText: `partial: 分布式锁排查\n排查分布式锁过期问题 ${fakeSecret}`,
        },
      );
      assert.equal(res.inserted, true);
      assert.ok(res.rowid > 0);
      assert.equal(res.indexedVia, 'fallback');

      // CJK query matches via canonical normalization applied inside insertImportedFtsFallback.
      const cjkCount = db
        .prepare(`SELECT COUNT(*) AS count FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?`)
        .get(normalizeSearchIndexText('分布式锁')) as { count: number };
      assert.equal(Number(cjkCount.count), 1);

      // Secret redaction defense-in-depth inside insertImportedFtsFallback prevents secret indexing.
      const secretCount = db
        .prepare(`SELECT COUNT(*) AS count FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?`)
        .get('FallbackSecret9876543210') as { count: number };
      assert.equal(Number(secretCount.count), 0);

      // Deleting without trg_messages_meta_fts_v2_ad still cleans up messages_meta_fts_v2.
      assert.equal(store.deleteImportedMessages({ projectPath: '/work/partial' }), 1);
      const afterDeleteCount = db
        .prepare(`SELECT COUNT(*) AS count FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?`)
        .get(normalizeSearchIndexText('分布式锁')) as { count: number };
      assert.equal(Number(afterDeleteCount.count), 0);
    } finally {
      db.close();
    }
  });

  it('tolerates legacy contentless FTS5 without contentless_delete=1 when deleting rows', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE messages_meta (
          id TEXT PRIMARY KEY,
          actor_id TEXT NOT NULL,
          turn_id TEXT,
          role TEXT NOT NULL,
          kind TEXT NOT NULL,
          summary TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          meta TEXT NOT NULL DEFAULT '{}'
        );
        CREATE VIRTUAL TABLE messages_meta_fts_v2 USING fts5(
          id,
          kind,
          actor_id,
          text,
          content='',
          tokenize='porter unicode61'
        );
      `);
      const ins = insertImportedMessageIfAbsent(db, {
        id: 'cli-history-legacy-fts',
        summary: 'legacy: fts row',
        createdAt: 1_700_000_035_000,
        meta: makeMeta({
          source: 'codex',
          projectPath: '/work/legacy-fts',
          projectName: 'legacy-fts',
          content: 'legacy fts content',
        }),
      });
      assert.equal(ins.inserted, true);
      assert.equal(ins.indexedVia, 'none');
      assert.equal(
        insertImportedFtsFallback(db, {
          rowid: ins.rowid,
          id: 'cli-history-legacy-fts',
          text: 'legacy: fts row\nlegacy fts content',
        }),
        true,
      );
      // Row deletion must still succeed cleanly even though legacy contentless FTS5 rejects row deletes.
      assert.equal(deleteImportedMessages(db, { projectPath: '/work/legacy-fts' }), 1);
      const remaining = db
        .prepare(`SELECT COUNT(*) AS count FROM messages_meta WHERE kind = 'cli_history'`)
        .get() as { count: number };
      assert.equal(Number(remaining.count), 0);
    } finally {
      db.close();
    }
  });

  it('handles missing FTS table gracefully, recovers after DDL, and backfills on Kernel startup', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-store-cli-hist-backfill-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, 'state.db');

    // Initialize a real Kernel DB, then drop messages_meta_fts_v2 + its delete trigger to simulate an older store.
    const initial = openKernelDb(dbPath);
    try {
      initial.raw.exec(`
        DROP TRIGGER IF EXISTS trg_messages_meta_fts_v2_ad;
        DROP TABLE IF EXISTS messages_meta_fts_v2;
      `);

      const store = createCliHistoryImportStore(initial.raw, {
        indexMessageMeta: indexMessageMetaInTx,
      });
      const deferred = store.insertImportedMessageIfAbsent(
        {
          id: 'cli-history-missing-fts-1',
          summary: 'backfill: 熔断器恢复方案',
          createdAt: 1_700_000_040_000,
          meta: makeMeta({
            source: 'claude',
            projectPath: '/work/backfill',
            projectName: 'backfill',
            content: '检查熔断器半开状态与指标上报',
          }),
        },
        {
          fallbackText: 'backfill: 熔断器恢复方案\n检查熔断器半开状态与指标上报',
        },
      );
      assert.equal(deferred.inserted, true);
      assert.ok(deferred.rowid > 0);
      assert.equal(deferred.indexedVia, 'deferred');

      // Direct fallback call also returns false cleanly while table is missing.
      assert.equal(
        store.insertImportedFtsFallback({
          rowid: deferred.rowid,
          id: 'cli-history-missing-fts-1',
          text: '熔断器恢复方案',
        }),
        false,
      );

      // Creating messages_meta_fts_v2 later on the same connection immediately unblocks fallback without reopen.
      initial.raw.exec(`
        CREATE VIRTUAL TABLE messages_meta_fts_v2 USING fts5(
          id,
          kind,
          actor_id,
          text,
          content='',
          contentless_delete=1,
          tokenize='porter unicode61'
        );
      `);
      assert.equal(
        store.insertImportedFtsFallback({
          rowid: deferred.rowid,
          id: 'cli-history-missing-fts-1',
          text: '熔断器恢复方案',
        }),
        true,
      );

      // Drop it again and insert a second unindexed row so Kernel startup backfill must recreate and repair both.
      initial.raw.exec(`DROP TABLE messages_meta_fts_v2;`);
      const secondDeferred = store.insertImportedMessageIfAbsent(
        {
          id: 'cli-history-missing-fts-2',
          summary: 'backfill: 熔断器二次回填',
          createdAt: 1_700_000_041_000,
          meta: makeMeta({
            source: 'codex',
            projectPath: '/work/backfill',
            projectName: 'backfill',
            content: '验证熔断器启动回填流程',
          }),
        },
        {
          fallbackText: 'backfill: 熔断器二次回填\n验证熔断器启动回填流程',
        },
      );
      assert.equal(secondDeferred.inserted, true);
      assert.equal(secondDeferred.indexedVia, 'deferred');
    } finally {
      initial.close();
    }

    // Reopen through openKernelDb: schema upgrade recreates messages_meta_fts_v2 and backfills both rows.
    const repaired = openKernelDb(dbPath);
    t.after(() => repaired.close());
    const hits = repaired.raw
      .prepare(`SELECT COUNT(*) AS count FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?`)
      .get(normalizeSearchIndexText('熔断器')) as { count: number };
    assert.equal(Number(hits.count), 2);
  });

  it('supports lightweight { prepare } test contracts without issuing PRAGMA queries', () => {
    const executedSql: string[] = [];
    const seenIds = new Set<string>();
    const ftsRows: unknown[][] = [];

    const stubDb = {
      prepare(sql: string) {
        executedSql.push(sql);
        return {
          run(...args: unknown[]) {
            if (sql.includes('INSERT INTO messages_meta_fts_v2')) {
              ftsRows.push(args);
              return { changes: 1 };
            }
            if (sql.includes('INSERT INTO messages_meta')) {
              const id = String(args[0]);
              if (seenIds.has(id)) return { changes: 0 };
              seenIds.add(id);
              return { changes: 1, lastInsertRowid: seenIds.size };
            }
            if (sql.includes('DELETE FROM messages_meta')) {
              const count = seenIds.size;
              seenIds.clear();
              return { changes: count };
            }
            return { changes: 0 };
          },
        };
      },
    };

    const store = createCliHistoryImportStore(stubDb, {
      indexMessageMeta: indexMessageMetaInTx,
    });
    assert.equal(store.raw, undefined);

    const first = store.insertImportedMessageIfAbsent(
      {
        id: 'cli-history-stub-1',
        summary: 'stub: 索引测试',
        createdAt: 1_700_000_050_000,
        meta: makeMeta({
          source: 'claude',
          projectPath: '/work/stub',
          projectName: 'stub',
          content: '索引测试内容',
        }),
      },
      { fallbackText: 'stub: 索引测试\n索引测试内容' },
    );
    assert.deepEqual(first, { inserted: true, rowid: 1, indexedVia: 'fallback' });
    assert.equal(ftsRows.length, 1);
    assert.equal(ftsRows[0]?.[4], normalizeSearchIndexText('stub: 索引测试\n索引测试内容'));

    const dup = store.insertImportedMessageIfAbsent(
      {
        id: 'cli-history-stub-1',
        summary: 'stub: 索引测试',
        createdAt: 1_700_000_050_000,
        meta: '{}',
      },
      { fallbackText: 'duplicate' },
    );
    assert.deepEqual(dup, { inserted: false, rowid: 0, indexedVia: 'none' });
    assert.equal(ftsRows.length, 1);

    assert.equal(store.deleteImportedMessages({ projectPath: '/work/stub' }), 1);
    assert.equal(
      executedSql.some((sql) => sql.toUpperCase().includes('PRAGMA') || sql.includes('sqlite_master')),
      false,
      'lightweight stub must not receive PRAGMA or sqlite_master probes',
    );
  });
});
