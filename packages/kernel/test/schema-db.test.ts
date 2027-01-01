import { searchHits } from './search-hits.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  FTS5_LEXICAL_V2_SENTINEL,
  INBOX_FTS_V2_DELEGATE_GOAL_BACKFILL_SENTINEL,
  ISSUE_CORE_COLUMNS,
  SCHEMA_VERSION,
  indexIssueInTx,
  indexMessageMetaInTx,
  loadKernelConfig,
  openKernelDb,
  openReadOnlyDb,
} from '../src/index.ts';
import {
  KERNEL_SCHEMA_FINGERPRINT,
  SCHEMA_FINGERPRINT_META_KEY,
  canTakeSchemaFastPath,
} from '../src/store/migrations.ts';
import { makeTmpDir } from './helpers.ts';

describe('state.db STRICT schema & WAL configuration', () => {
  it('measures a blocked BEGIN IMMEDIATE even when SQLite times out before the transaction runs', () => {
    const dbPath = path.join(makeTmpDir(), 'state.db');
    const db = openKernelDb(dbPath, { busyTimeoutMs: 20 });
    const other = new DatabaseSync(dbPath);
    try {
      db.inTransaction(() => {});
      const before = db.writeLockMetrics();
      other.exec('BEGIN IMMEDIATE');
      assert.throws(() => db.inTransaction(() => assert.fail('busy writer executed')), /locked/);
      const after = db.writeLockMetrics();
      assert.equal(after.count, before.count + 1);
      assert.equal(after.busyErrors, before.busyErrors + 1);
      assert.ok(after.maxMs >= 10);
    } finally {
      other.close();
      db.close();
    }
  });

  it('initializes WAL, synchronous=NORMAL, busy_timeout, and all 11 core STRICT tables', () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const prevFastSqlite = process.env.LEAF_TEST_FAST_SQLITE;
    delete process.env.LEAF_TEST_FAST_SQLITE;
    let db: ReturnType<typeof openKernelDb>;
    try {
      db = openKernelDb(dbPath, { busyTimeoutMs: 4321 });
    } finally {
      if (prevFastSqlite !== undefined) process.env.LEAF_TEST_FAST_SQLITE = prevFastSqlite;
    }

    try {
      const jm = db.raw.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
      assert.equal(jm.journal_mode.toLowerCase(), 'wal');

      const sync = db.raw.prepare('PRAGMA synchronous').get() as { synchronous: number };
      assert.equal(sync.synchronous, 1); // NORMAL = 1

      const bt = db.raw.prepare('PRAGMA busy_timeout').get() as { timeout: number };
      assert.equal(bt.timeout, 4321);

      const tables = (
        db.raw
          .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
          .all() as Array<{ name: string }>
      ).map((r) => r.name);

      const requiredTables = [
        'actors',
        'issues',
        'issue_deps',
        'owner_issue_state',
        'inbox',
        'messages_meta',
        'view_entries',
        'trace_index',
        'sync_actions',
        'issues_fts_v2',
        'inbox_fts_v2',
        'messages_meta_fts_v2',
        'deliverables_fts_v3',
      ];
      for (const name of requiredTables) {
        assert.ok(tables.includes(name), `Expected table ${name} to exist`);
      }
      for (const retired of ['deliverables_fts_v2', 'memories', 'memories_fts', 'memories_fts_v2', 'overview_blocks', 'slot_health', 'slot_affinities']) {
        assert.ok(!tables.includes(retired), `Retired table ${retired} must not exist on fresh DB`);
      }
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('issues table has the core columns plus lead/session state and strictly forbids `sources`', () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    try {
      const cols = (
        db.raw.prepare(`PRAGMA table_info(issues)`).all() as Array<{ name: string }>
      ).map((c) => c.name);

      assert.ok(!cols.includes('sources'), 'issues table must NOT contain sources column');
      for (const coreCol of ISSUE_CORE_COLUMNS) {
        assert.ok(cols.includes(coreCol), `issues table missing core column: ${coreCol}`);
      }
      assert.deepEqual(cols, [
        ...ISSUE_CORE_COLUMNS.slice(0, 7),
        'lead_actor_id',
        'lead_epoch',
        ...ISSUE_CORE_COLUMNS.slice(7),
        'meta',
        'owner_signal',
        'notify_at',
        'owner_exposed_at',
      ]);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces STRICT column types on hot tables', () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    try {
      assert.throws(
        () => {
          db.raw
            .prepare(
              `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at)
               VALUES ('I1', 'not-an-int', 't', '', 'todo', 2, 1, 1)`,
            )
            .run();
        },
        /cannot store TEXT value in INTEGER column/,
      );
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports CJK FTS5 lexical v2 search for 1-2 char and multi-char queries on issues and pinned notes', () => {
    const dir = makeTmpDir();
    const db = openKernelDb(path.join(dir, 'state.db'));
    try {
      const now = Date.now();
      db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'todo', 1, ?, ?)`,
        )
        .run('I100', 100, '工单流转引擎优化', '支持 WAL 并发读写压测与零卡顿', now, now);
      indexIssueInTx(db.raw, {
        id: 'I100',
        title: '工单流转引擎优化',
        body: '支持 WAL 并发读写压测与零卡顿',
      });

      const pinnedMeta = JSON.stringify({
        systemPin: true,
        scope: 'global',
        topic: '并发架构约束',
        content: '所有只读查询走本地只读 SQLite 连接',
      });
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES (?, 'root', NULL, 'system', 'note', ?, NULL, 10, 0, ?, ?)`,
        )
        .run('note100', '并发架构约束', now, pinnedMeta);
      indexMessageMetaInTx(db.raw, {
        id: 'note100',
        role: 'system',
        kind: 'note',
        actorId: 'root',
        summary: '并发架构约束',
        meta: pinnedMeta,
      });

      // Multi-char CJK -> FTS5 v2 MATCH
      const ftsIssues = searchHits(db, 'issues', '并发读写');
      assert.equal(ftsIssues.length, 1);
      assert.equal(ftsIssues[0].id, 'I100');

      // 2 CJK chars -> FTS5 v2 MATCH (no LIKE fallback needed)
      const shortIssues = searchHits(db, 'issues', '压测');
      assert.equal(shortIssues.length, 1);
      assert.equal(shortIssues[0].id, 'I100');

      // Single-writer index update keeps FTS5 v2 in sync
      db.raw
        .prepare(`UPDATE issues SET title = '全新调度器设计' WHERE id = 'I100'`)
        .run();
      indexIssueInTx(db.raw, {
        id: 'I100',
        title: '全新调度器设计',
        body: '支持 WAL 并发读写压测与零卡顿',
      });
      assert.equal(searchHits(db, 'issues', '工单流转').length, 0);
      assert.equal(searchHits(db, 'issues', '调度器设计').length, 1);

      // Pinned-note messages_meta FTS5 v2
      assert.deepEqual(searchHits(db, 'messages', '本地只读').map((r) => r.id), ['note100']);
      assert.deepEqual(searchHits(db, 'messages', '只读').map((r) => r.id), ['note100']);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports concurrent read-only handle via openReadOnlyDb and blocks writes on read-only handle', () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const writer = openKernelDb(dbPath);
    const reader = openReadOnlyDb(dbPath);

    try {
      const now = Date.now();
      writer.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, status, budget_cents, spent_cents, updated_at)
           VALUES ('a1', 'worker', 'w1', 'idle', 500, 0, ?)`,
        )
        .run(now);

      const row = reader.prepare(`SELECT id, name, budget_cents FROM actors WHERE id = 'a1'`).get() as {
        id: string;
        name: string;
        budget_cents: number;
      };
      assert.equal(row.id, 'a1');
      assert.equal(row.budget_cents, 500);

      assert.throws(() => {
        reader
          .prepare(
            `INSERT INTO actors (id, kind, name, status, budget_cents, spent_cents, updated_at)
             VALUES ('a2', 'worker', 'w2', 'idle', 500, 0, ?)`,
          )
          .run(now);
      });
    } finally {
      reader.close();
      writer.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loads Twelve-Factor config purely from environment variables', () => {
    const dir = makeTmpDir();
    try {
      const cfg = loadKernelConfig({}, {
        LEAF_STATE_DB: path.join(dir, 'custom.db'),
        LEAF_TRACES_DIR: path.join(dir, 'cold'),
        LEAF_KERNEL_SOCK: path.join(dir, 'k.sock'),
        LEAF_TOOL_RETENTION_DAYS: '30',
        LEAF_GROUP_COMMIT_MS: '4',
        LEAF_SQLITE_BUSY_TIMEOUT_MS: '8000',
      });
      assert.equal(cfg.stateDbPath, path.join(dir, 'custom.db'));
      assert.equal(cfg.tracesDir, path.join(dir, 'cold'));
      assert.equal(cfg.socketPath, path.join(dir, 'k.sock'));
      assert.equal(cfg.toolRetentionDays, 30);
      assert.equal(cfg.groupCommitMs, 4);
      assert.equal(cfg.busyTimeoutMs, 8000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('removes retired approvals and expression/write-amplification indexes on fresh and upgraded state.db files', () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    let db = openKernelDb(dbPath);
    try {
      const retiredObjects = [
        'idx_issues_meta_note',
        'idx_inbox_console_unseen_live',
        'idx_inbox_user_replies',
        'idx_approvals_status',
        'idx_approvals_issue_status',
        'idx_approvals_actor_status',
      ];
      const objectNames = () =>
        (db.raw
          .prepare(
            `SELECT name FROM sqlite_master WHERE name IN (${retiredObjects.map(() => '?').join(', ')})`,
          )
          .all(...retiredObjects) as Array<{ name: string }>).map((row) => row.name);
      assert.deepEqual(objectNames(), [], 'fresh state.db must not install retired schema objects');

      // Simulate a pre-retirement state.db carrying the old table and indexes.
      db.raw.exec(`
        CREATE TABLE approvals (id TEXT PRIMARY KEY, status TEXT);
        CREATE INDEX idx_approvals_status ON approvals(status);
        CREATE INDEX idx_approvals_issue_status ON approvals(status);
        CREATE INDEX idx_approvals_actor_status ON approvals(status);
        CREATE INDEX idx_inbox_console_unseen_live ON inbox(seq);
        CREATE INDEX idx_inbox_user_replies ON inbox(seq);
        CREATE INDEX idx_issues_meta_note ON issues(id);
      `);
      db.close();

      db = openKernelDb(dbPath);
      assert.deepEqual(objectNames(), [], 'upgrade must drop retired approvals table indexes');
      const approvals = db.raw
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'approvals'`)
        .all() as Array<{ name: string }>;
      assert.deepEqual(approvals, [], 'upgrade must drop the retired approvals table');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists schema_fingerprint, hits steady-state fast path, and runs bounded PRAGMA optimize on close without bumping schema_version', () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    let db = openKernelDb(dbPath);
    try {
      assert.equal(canTakeSchemaFastPath(db.raw), true);

      const fpRow = db.raw
        .prepare(`SELECT val FROM kernel_meta WHERE key = ?`)
        .get(SCHEMA_FINGERPRINT_META_KEY) as { val: string } | undefined;
      assert.ok(fpRow?.val, 'schema_fingerprint must be persisted in kernel_meta');
      const parsed = JSON.parse(fpRow.val) as {
        fp: string;
        sv: number;
        uv: number;
        mc: number;
        sb: number;
      };
      assert.equal(parsed.fp, KERNEL_SCHEMA_FINGERPRINT);
      assert.equal(parsed.uv, SCHEMA_VERSION);

      // sqlite_stat1 exists in sqlite_master with 0 rows before queries / close()
      const stat1Before = db.raw.prepare(`SELECT COUNT(*) AS n FROM sqlite_stat1`).get() as {
        n: number;
      };
      assert.equal(Number(stat1Before.n), 0, 'fresh open must keep sqlite_stat1 empty pre-ANALYZE');

      const sv1 = Number(
        (db.raw.prepare('PRAGMA schema_version').get() as { schema_version: number }).schema_version,
      );
      const epoch1 = (
        db.raw.prepare(`SELECT val FROM kernel_meta WHERE key = 'db_epoch'`).get() as { val: string }
      ).val;

      // Insert and query issues using an indexed predicate so PRAGMA optimize on close() records stats
      const now = Date.now();
      const ins = db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at)
         VALUES (?, ?, ?, '', 'doing', 1, 'agent1', ?, ?)`,
      );
      for (let i = 1; i <= 40; i += 1) {
        ins.run(`I${i}`, i, `Issue ${i}`, now, now);
      }
      db.raw
        .prepare(`SELECT id FROM issues WHERE assignee_id = 'agent1' AND status = 'doing'`)
        .all();
      db.close();

      // Steady-state reopen must hit fast path, preserve schema_version & db_epoch, and retain close() stats
      const reopenSamplesMs: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        const t0 = performance.now();
        const next = openKernelDb(dbPath);
        const elapsed = performance.now() - t0;
        reopenSamplesMs.push(elapsed);
        try {
          assert.equal(canTakeSchemaFastPath(next.raw), true);
          const svNext = Number(
            (next.raw.prepare('PRAGMA schema_version').get() as { schema_version: number })
              .schema_version,
          );
          const epochNext = (
            next.raw.prepare(`SELECT val FROM kernel_meta WHERE key = 'db_epoch'`).get() as {
              val: string;
            }
          ).val;
          assert.equal(svNext, sv1, 'PRAGMA optimize on close and steady-state reopen must not bump schema_version');
          assert.equal(epochNext, epoch1, 'steady-state reopen must preserve db_epoch');
          if (i === 0) {
            const issueStat = next.raw
              .prepare(`SELECT stat FROM sqlite_stat1 WHERE tbl = 'issues' LIMIT 1`)
              .get() as { stat?: string } | undefined;
            assert.ok(issueStat?.stat, 'close() PRAGMA optimize must populate sqlite_stat1 for queried tables');
          }
        } finally {
          next.close();
        }
      }
      const sorted = [...reopenSamplesMs].sort((a, b) => a - b);
      const medianMs = sorted[Math.floor(sorted.length / 2)]!;
      assert.ok(
        medianMs < 15,
        `Expected steady-state openKernelDb fast path median < 15ms (target < 5ms), got ${medianMs.toFixed(2)}ms`,
      );
      db = openKernelDb(dbPath);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('automatically falls back to full migration on external DDL drift, drifted partial index, sentinel loss, or fingerprint change while keeping the search graph current', () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    let db = openKernelDb(dbPath);
    try {
      const canonicalSenderIdx = (
        db.raw
          .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_inbox_sender_created_seq_desc'`)
          .get() as { sql: string }
      ).sql;

      // 1. drifted partial index replacement -> PRAGMA schema_version changes -> fast path falls back and repairs
      db.raw.exec(`
        DROP INDEX idx_inbox_sender_created_seq_desc;
        CREATE INDEX idx_inbox_sender_created_seq_desc ON inbox(sender_id, created_at DESC, seq DESC) WHERE kind = 'legacy_only';
      `);
      assert.equal(canTakeSchemaFastPath(db.raw), false, 'DDL drift must invalidate schema_fingerprint fast path');
      db.close();

      db = openKernelDb(dbPath);
      const repairedSenderIdx = (
        db.raw
          .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_inbox_sender_created_seq_desc'`)
          .get() as { sql: string }
      ).sql;
      assert.equal(repairedSenderIdx, canonicalSenderIdx, 'drifted partial index must be repaired on fallback');
      assert.equal(canTakeSchemaFastPath(db.raw), true, 'repaired DB must re-latch schema_fingerprint');

      // 2. Code fingerprint upgrade simulation (tampered fp) + dropped/retired indexes -> falls back and heals
      assert.ok(
        db.raw.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_inbox_feed_main'`).get(),
        'fresh DB must install idx_inbox_feed_main',
      );
      assert.equal(
        db.raw.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_deliverables_source'`).get(),
        undefined,
        'fresh DB must not install redundant idx_deliverables_source',
      );
      db.raw.exec(`
        DROP INDEX idx_inbox_feed;
        DROP INDEX idx_inbox_feed_main;
        CREATE INDEX idx_deliverables_source ON deliverables(source_kind, source_id);
      `);
      db.raw
        .prepare(`UPDATE kernel_meta SET val = json_set(val, '$.fp', '0000-old-code-fp') WHERE key = ?`)
        .run(SCHEMA_FINGERPRINT_META_KEY);
      db.close();

      db = openKernelDb(dbPath);
      assert.ok(
        db.raw.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_inbox_feed'`).get(),
        'missing idx_inbox_feed must be restored when fingerprint mismatches',
      );
      assert.ok(
        db.raw.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_inbox_feed_main'`).get(),
        'missing idx_inbox_feed_main must be restored when fingerprint mismatches',
      );
      assert.equal(
        db.raw.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_deliverables_source'`).get(),
        undefined,
        'redundant idx_deliverables_source must be dropped on upgrade',
      );
      assert.equal(canTakeSchemaFastPath(db.raw), true);

      // 3. Deleted migration sentinels (deliverables_meta or kernel_meta) -> falls back and restores sentinels
      db.raw.prepare(`DELETE FROM deliverables_meta WHERE key = ?`).run(FTS5_LEXICAL_V2_SENTINEL);
      db.raw.prepare(`DELETE FROM kernel_meta WHERE key = ?`).run(INBOX_FTS_V2_DELEGATE_GOAL_BACKFILL_SENTINEL);
      assert.equal(canTakeSchemaFastPath(db.raw), false, 'missing sentinel must invalidate fast path');
      db.close();

      db = openKernelDb(dbPath);
      assert.ok(
        db.raw.prepare(`SELECT 1 FROM deliverables_meta WHERE key = ?`).get(FTS5_LEXICAL_V2_SENTINEL),
      );
      assert.ok(
        db.raw.prepare(`SELECT 1 FROM kernel_meta WHERE key = ?`).get(INBOX_FTS_V2_DELEGATE_GOAL_BACKFILL_SENTINEL),
      );
      assert.equal(canTakeSchemaFastPath(db.raw), true);

      // 4. Raw DML without schema_version change keeps the canonical fast path.
      // Search graph rows are maintained by the live index writer, so direct SQL
      // inserts are intentionally not backfilled during startup.
      const now = Date.now();
      db.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_by, owner_exposed_at, created_at, updated_at, meta)
           VALUES ('I900', 900, 'Unexposed issue', 'Refs I900', 'todo', 2, 'agent1', NULL, ?, ?, '{}')`,
        )
        .run(now, now);
      assert.equal(
        canTakeSchemaFastPath(db.raw),
        true,
        'pure DML does not alter schema_version, so reopen exercises fast-path DML reconciliation',
      );
      db.close();

      db = openKernelDb(dbPath);
      assert.equal(canTakeSchemaFastPath(db.raw), true);
      assert.equal(
        db.raw
          .prepare(`SELECT 1 FROM search_temporal WHERE entity_kind = 'issue' AND entity_id = 'I900'`)
          .get(),
        undefined,
        'direct SQL DML does not invoke the live search index writer',
      );
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('additively adds deliverables.version_hash during reconcileCanonicalSchema without losing existing rows', () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const preUpgrade = new DatabaseSync(dbPath);
    try {
      preUpgrade.exec(`
        CREATE TABLE deliverables (
          source_kind TEXT NOT NULL,
          source_id TEXT NOT NULL,
          file_n INTEGER NOT NULL,
          file_path TEXT NOT NULL,
          file_name TEXT NOT NULL,
          file_format TEXT NOT NULL,
          file_role TEXT NOT NULL,
          message_id TEXT,
          from_actor TEXT,
          at INTEGER NOT NULL,
          from_feed INTEGER NOT NULL DEFAULT 0,
          title TEXT NOT NULL DEFAULT '',
          human_exposed_at INTEGER,
          removed_from_source INTEGER NOT NULL DEFAULT 0,
          content_mtime INTEGER,
          content_hash TEXT,
          content_excerpt TEXT,
          PRIMARY KEY (source_kind, source_id, file_n, file_path)
        ) STRICT;
      `);
      preUpgrade
        .prepare(
          `INSERT INTO deliverables (
             source_kind, source_id, file_n, file_path, file_name, file_format, file_role,
             message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source,
             content_mtime, content_hash, content_excerpt
           ) VALUES ('issue', 'I42', 1, 'deliverables/I42/report.html', 'report.html', 'html', 'report',
                     'm-1', 'agent1', 1700000000000, 1, 'Pre-upgrade report', 1700000000000, 0,
                     1700000000000, 'abc123', 'Preserved summary')`,
        )
        .run();
      const beforeCols = (
        preUpgrade.prepare('PRAGMA table_info(deliverables)').all() as Array<{ name: string }>
      ).map((r) => r.name);
      assert.ok(!beforeCols.includes('version_hash'));
    } finally {
      preUpgrade.close();
    }

    const db = openKernelDb(dbPath);
    try {
      const afterCols = (
        db.raw.prepare('PRAGMA table_info(deliverables)').all() as Array<{ name: string }>
      ).map((r) => r.name);
      assert.ok(afterCols.includes('version_hash'), 'reconcileCanonicalSchema must add deliverables.version_hash');

      const row = db.raw
        .prepare(
          `SELECT source_kind, source_id, file_path, title, content_excerpt, version_hash
             FROM deliverables
            WHERE source_kind = 'issue' AND source_id = 'I42' AND file_n = 1`,
        )
        .get() as
        | {
            source_kind: string;
            source_id: string;
            file_path: string;
            title: string;
            content_excerpt: string | null;
            version_hash: string | null;
          }
        | undefined;
      assert.ok(row, 'pre-upgrade deliverable row must survive additive upgrade');
      assert.deepEqual({ ...row }, {
        source_kind: 'issue',
        source_id: 'I42',
        file_path: 'deliverables/I42/report.html',
        title: 'Pre-upgrade report',
        content_excerpt: 'Preserved summary',
        version_hash: null,
      });

      const cutoverRow = db.raw
        .prepare(`SELECT val FROM kernel_meta WHERE key = 'i3573_unread_cutover_at' LIMIT 1`)
        .get() as { val?: string } | undefined;
      assert.ok(Number.isFinite(Number(cutoverRow?.val)) && Number(cutoverRow?.val) > 0, 'unread cutover must be a numeric epoch ms string');

      db.raw
        .prepare(
          `UPDATE deliverables SET version_hash = 'sha256-test' WHERE source_kind = 'issue' AND source_id = 'I42'`,
        )
        .run();
      assert.equal(canTakeSchemaFastPath(db.raw), true);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('upgrades pre-history_issue messages_meta via VIRTUAL generated column, backfills message_issue_refs, and fires insert/update triggers', () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, 'state.db');
    const preUpgrade = new DatabaseSync(dbPath);
    try {
      preUpgrade.exec(`
        CREATE TABLE messages_meta (
          id TEXT PRIMARY KEY,
          actor_id TEXT NOT NULL,
          turn_id TEXT,
          role TEXT NOT NULL,
          kind TEXT NOT NULL,
          summary TEXT NOT NULL DEFAULT '',
          trace_id TEXT,
          token_count INTEGER NOT NULL DEFAULT 0,
          cost_cents INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          meta TEXT NOT NULL DEFAULT '{}'
        ) STRICT;
      `);
      const ins = preUpgrade.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, 'agent1', 'assistant', 'assistant', ?, ?, ?)`,
      );
      ins.run('m-issue', 'via $.issue', 1001, JSON.stringify({ issue: 'I1' }));
      ins.run('m-issue-id', 'via $.issueId', 1002, JSON.stringify({ issueId: 'I2' }));
      ins.run('m-ref-id', 'via $.refId', 1003, JSON.stringify({ refId: 'I3' }));
      ins.run('m-about', 'via $.about', 1004, JSON.stringify({ about: 'I4' }));
      ins.run('m-none', 'no issue ref', 1005, JSON.stringify({ note: 'unrelated' }));
      ins.run('m-malformed', 'broken json', 1006, '{broken');
      const beforeCols = (
        preUpgrade.prepare('PRAGMA table_xinfo(messages_meta)').all() as Array<{ name: string }>
      ).map((r) => r.name);
      assert.ok(!beforeCols.includes('history_issue'));
    } finally {
      preUpgrade.close();
    }

    const db = openKernelDb(dbPath);
    try {
      const colInfo = (
        db.raw.prepare('PRAGMA table_xinfo(messages_meta)').all() as Array<{ name: string; hidden: number }>
      ).find((r) => r.name === 'history_issue');
      assert.ok(colInfo, 'reconcileCanonicalSchema must add messages_meta.history_issue');
      assert.equal(colInfo.hidden, 2, 'history_issue must be a VIRTUAL generated column (hidden=2)');

      const selected = (
        db.raw
          .prepare('SELECT id, history_issue FROM messages_meta ORDER BY created_at ASC')
          .all() as Array<{ id: string; history_issue: string | null }>
      ).map((r) => ({ id: r.id, history_issue: r.history_issue }));
      assert.deepEqual(selected, [
        { id: 'm-issue', history_issue: 'I1' },
        { id: 'm-issue-id', history_issue: 'I2' },
        { id: 'm-ref-id', history_issue: 'I3' },
        { id: 'm-about', history_issue: 'I4' },
        { id: 'm-none', history_issue: null },
        { id: 'm-malformed', history_issue: null },
      ]);

      const readRefs = () =>
        (
          db.raw
            .prepare('SELECT message_id, issue_id FROM message_issue_refs ORDER BY message_id ASC')
            .all() as Array<{ message_id: string; issue_id: string }>
        ).map((r) => ({ message_id: r.message_id, issue_id: r.issue_id }));

      assert.deepEqual(readRefs(), [
        { message_id: 'm-about', issue_id: 'I4' },
        { message_id: 'm-issue', issue_id: 'I1' },
        { message_id: 'm-issue-id', issue_id: 'I2' },
        { message_id: 'm-ref-id', issue_id: 'I3' },
      ]);

      // Subsequent INSERT trigger populates message_issue_refs via VIRTUAL NEW.history_issue
      db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('m-live', 'agent1', 'assistant', 'assistant', 'live insert', 1007, ?)`,
        )
        .run(JSON.stringify({ issueId: 'I5' }));
      assert.equal(
        (
          db.raw
            .prepare(`SELECT issue_id FROM message_issue_refs WHERE message_id = 'm-live'`)
            .get() as { issue_id: string } | undefined
        )?.issue_id,
        'I5',
      );

      // Subsequent UPDATE trigger rewrites and clears message_issue_refs via OLD/NEW.history_issue
      db.raw
        .prepare(`UPDATE messages_meta SET meta = ? WHERE id = 'm-live'`)
        .run(JSON.stringify({ refId: 'I6' }));
      assert.equal(
        (
          db.raw
            .prepare(`SELECT issue_id FROM message_issue_refs WHERE message_id = 'm-live'`)
            .get() as { issue_id: string } | undefined
        )?.issue_id,
        'I6',
      );

      db.raw.prepare(`UPDATE messages_meta SET meta = '{}' WHERE id = 'm-live'`).run();
      assert.equal(
        db.raw.prepare(`SELECT issue_id FROM message_issue_refs WHERE message_id = 'm-live'`).get(),
        undefined,
      );

      assert.equal(canTakeSchemaFastPath(db.raw), true);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
