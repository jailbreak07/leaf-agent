import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  basenameCrossPlatform,
  canonicalizeDeliverablePath,
  checkDeliverablePageAssetPath,
  computeDeliverableCap,
  extractFileLinksFromText,
  hasParentTraversalSegment,
  isDeliverableFilePathCandidate,
  isWithinRoot,
  parseAndVerifyDeliverableCap,
  resolveSafeWorkFilePath,
} from '../../gateway/src/deliverables/paths.ts';
import { injectDeliverablePageBaseAndCss } from '../../gateway/src/deliverables/readers.ts';
import { bridgedPage, deliverableView } from '../../gateway/src/routes/deliverable-view.ts';
import {
  FTS5_LEXICAL_V2_SENTINEL,
  INBOX_FTS_V2_DELEGATE_GOAL_BACKFILL_SENTINEL,
  INBOX_FTS_V2_ISSUE_REVISIT_BACKFILL_SENTINEL,
  openKernelDb,
  RetentionGc,
  SCHEMA_VERSION,
} from '../../kernel/src/index.ts';
import { tryLockHostWriteback } from '../../kernel/src/store/db.ts';
import { ensureIndexes } from '../../kernel/src/store/schema.ts';
import { assertRuntimeResource, isPathWithinOrEqual } from '../../platform/src/index.ts';
import { getCachedPreparedStatement } from '../src/db.ts';
import {
  backupReportRenames,
  exportWorkspace,
  extractCleanHtmlText,
  prepareInboxQuery,
  ReadOnlyStoreContext,
  remapBackupReportPaths,
} from '../src/index.ts';
import { FEED_INBOX_AT_WHERE } from '../src/watermarks.ts';
import { useTempDirs } from './helpers/tmp.ts';

/**
 * Deterministic 32-bit Mulberry32 PRNG for reproducible zero-LLM property tests.
 */
function createSeededRng(seed: number) {
  let state = seed >>> 0;
  const nextUint32 = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  return {
    nextUint32,
    int(min: number, maxInclusive: number): number {
      return min + (nextUint32() % (maxInclusive - min + 1));
    },
    pick<T>(items: readonly T[]): T {
      return items[nextUint32() % items.length]!;
    },
    bool(): boolean {
      return (nextUint32() & 1) === 1;
    },
  };
}

function normalizeSqlForParity(sql: string): string {
  return sql
    .trim()
    .replace(/;+$/, '')
    .match(/'(?:''|[^'])*'|"(?:""|[^"])*"|\w+|\S/g)!
    .map((tok) => (tok.startsWith("'") || tok.startsWith('"') ? tok : tok.toLowerCase()))
    .join(' ');
}

function listManagedIndexes(db: DatabaseSync): Map<string, string> {
  const rows = db
    .prepare(
      `SELECT name, sql FROM sqlite_master
       WHERE type = 'index' AND sql IS NOT NULL
       ORDER BY lower(name) ASC`,
    )
    .all() as Array<{ name: string; sql: string }>;
  return new Map(rows.map((r) => [r.name.toLowerCase(), normalizeSqlForParity(r.sql)]));
}

function listTables(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC`)
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function listTriggers(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name ASC`)
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

describe('Canonical SQLite Schema Reconciliation & Cross-Platform Path/CSP Property Suite', () => {
  const { makeTempDir, makeStoreEnv } = useTempDirs('i5176-upgrade-matrix-');

  describe('1. Canonical Index Reconciliation & Prepared-Statement Invalidation', () => {
    it('reconciles-class stale partial/expression indexes and invalidates live getCachedPreparedStatement handles across DDL', () => {
      const env = makeStoreEnv('i5176-i4760-');
      const now = 1_773_000_000_000;

      const kSeed = openKernelDb(env.dbPath);
      let canonicalIndexes: Map<string, string>;
      try {
        canonicalIndexes = listManagedIndexes(kSeed.raw);
        kSeed.raw.exec(`
          INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ${now});
          INSERT INTO issues (id, num, title, body, status, priority, created_by, created_at, updated_at, owner_exposed_at)
          VALUES ('I1', 1, 'Index Drift Issue', '', 'doing', 1, 'user', ${now}, ${now}, ${now});
          INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, delivered_at, console_seen_at, created_at)
          VALUES ('user', 'agent1', 'issue_say', 'I1', '{"text":"hello"}', ${now}, ${now}, NULL, ${now});
        `);

        // Drift partial predicates, drop an INDEXED BY target completely, and flip JSON path case in expression index
        kSeed.raw.exec(`
          DROP INDEX idx_inbox_feed;
          CREATE INDEX idx_inbox_feed ON inbox(seq) WHERE kind = 'obsolete_only';
          DROP INDEX idx_inbox_console_consumed;
          DROP INDEX idx_messages_frozen_model;
          CREATE INDEX idx_messages_frozen_model ON messages_meta(json_extract(meta, '$.PrefixHash'))
            WHERE kind = 'assistant' AND instr(meta, '"frozenHead"') > 0 AND json_valid(meta);
        `);

        assert.throws(
          () => kSeed.raw.prepare(`SELECT seq FROM inbox INDEXED BY idx_inbox_feed WHERE ${FEED_INBOX_AT_WHERE}`),
          /no query solution/,
        );
        assert.throws(
          () => kSeed.raw.prepare(`SELECT seq FROM inbox INDEXED BY idx_inbox_console_consumed WHERE seq > 0`),
          /no such index: idx_inbox_console_consumed/,
        );
      } finally {
        kSeed.close();
      }

      // Open a long-lived RO handle BEFORE Kernel migration and verify prepareInboxQuery fallback + live cache refresh
      const liveRo = new ReadOnlyStoreContext(env);
      try {
        const unhintedFeed = prepareInboxQuery(
          liveRo.db,
          `SELECT seq FROM inbox INDEXED BY idx_inbox_feed WHERE ${FEED_INBOX_AT_WHERE}`,
        );
        assert.equal(unhintedFeed.all(now).length, 1);

        const unhintedMissing = prepareInboxQuery(
          liveRo.db,
          `SELECT seq FROM inbox INDEXED BY idx_inbox_console_consumed WHERE seq > 0`,
        );
        assert.equal(unhintedMissing.all().length, 1);

        // Non-inbox errors must never be swallowed by prepareInboxQuery
        assert.throws(
          () => prepareInboxQuery(liveRo.db, `SELECT nope_col FROM inbox INDEXED BY idx_inbox_feed`),
          /no such column: nope_col/,
        );

        // Warm scoped statement cache before external DDL change, and verify missing table returns null (never cached)
        assert.ok(getCachedPreparedStatement(liveRo.db, `SELECT id FROM issues WHERE id = ?`));
        assert.equal(getCachedPreparedStatement(liveRo.db, `SELECT val FROM ext_added_table WHERE k = ?`), null);

        // Now run openKernelDb in parallel WAL mode to repair drifted/missing indexes
        const kRepair = openKernelDb(env.dbPath);
        try {
          assert.deepEqual(listManagedIndexes(kRepair.raw), canonicalIndexes);
          assert.equal(new RetentionGc(kRepair).pruneConsumedInboxInTx(now).pruned, 0);
          kRepair.raw.exec(`CREATE TABLE ext_added_table (k TEXT PRIMARY KEY, val TEXT) STRICT;`);
          kRepair.raw.exec(`INSERT INTO ext_added_table VALUES ('k1', 'v1');`);
        } finally {
          kRepair.close();
        }

        // Pre-opened RO handle must observe PRAGMA schema_version change, evict stale statements, and compile against new table & repaired index!
        const postStmt = getCachedPreparedStatement(liveRo.db, `SELECT val FROM ext_added_table WHERE k = ?`);
        assert.ok(postStmt, 'getCachedPreparedStatement must pick up newly created tables after PRAGMA schema_version bump');
        assert.equal((postStmt.get('k1') as { val: string }).val, 'v1');

        const directHinted = liveRo.db.prepare(
          `SELECT seq FROM inbox INDEXED BY idx_inbox_feed WHERE ${FEED_INBOX_AT_WHERE}`,
        );
        assert.equal(directHinted.all(now).length, 1);
      } finally {
        liveRo.close();
      }
    });
  });
  describe('2. Atomic Index Sync Rollback', () => {
    it('rolls back ensureIndexes SAVEPOINT cleanly when unique replacement fails', () => {
      // (d) ensureIndexes SAVEPOINT rollback leaves pre-existing index intact when unique replacement fails
      const mem = new DatabaseSync(':memory:');
      try {
        mem.exec(`
          CREATE TABLE sample (k TEXT, v INTEGER);
          CREATE INDEX idx_sample_k ON sample(k);
          INSERT INTO sample VALUES ('dup', 1), ('dup', 2);
        `);
        assert.throws(
          () => ensureIndexes(mem, `CREATE UNIQUE INDEX idx_sample_k ON sample(k);`),
          /UNIQUE constraint failed/,
        );
        const preservedSql = (
          mem.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_sample_k'`).get() as {
            sql: string;
          }
        ).sql;
        assert.equal(preservedSql, 'CREATE INDEX idx_sample_k ON sample(k)');
      } finally {
        mem.close();
      }
    });
  });

  describe('3. WAL Recovery, Uncheckpointed Crash Copy, VACUUM INTO Epoch Rotation & Sidecar Self-Healing', () => {
    it('recovers uncheckpointed WAL frames, preserves db_epoch across normal WAL restarts, and rotates db_epoch on file copy or VACUUM INTO restore', () => {
      const env = makeStoreEnv('i5176-wal-');
      const copyDir = makeTempDir('i5176-wal-copy-');
      const copyDbPath = path.join(copyDir, 'state.db');
      const vacuumDir = makeTempDir('i5176-wal-vac-');
      const vacuumDbPath = path.join(vacuumDir, 'state.db');

      let originalEpoch = '';
      const k1 = openKernelDb(env.dbPath, { walAutoCheckpoint: 0 });
      try {
        originalEpoch = (
          k1.raw.prepare(`SELECT val FROM kernel_meta WHERE key = 'db_epoch'`).get() as { val: string }
        ).val;
        assert.ok(originalEpoch.length > 10);

        k1.inTransaction(() => {
          k1.raw
            .prepare(
              `INSERT INTO issues (id, num, title, body, status, priority, created_by, created_at, updated_at)
               VALUES ('I-WAL', 501, 'Uncheckpointed WAL Frame', 'wal_frame_payload', 'doing', 1, 'root', 1000, 1000)`,
            )
            .run();
          k1.appendSyncAction('issue', 'I-WAL', 'upsert', { status: 'doing' }, 1000);
        });

        const walPath = `${env.dbPath}-wal`;
        assert.equal(fs.existsSync(walPath), true, 'Expected live -wal file when autocheckpoint is disabled');
        assert.ok(fs.statSync(walPath).size > 0, 'Expected non-empty uncheckpointed frames in -wal');

        // Simulate abrupt crash snapshot by copying raw state.db + state.db-wal while uncheckpointed
        fs.copyFileSync(env.dbPath, copyDbPath);
        fs.copyFileSync(walPath, `${copyDbPath}-wal`);

        // Also create a rollback-journal snapshot via VACUUM INTO (simulating offline backup/restore)
        k1.raw.prepare('VACUUM INTO ?').run(vacuumDbPath);
      } finally {
        k1.close();
      }

      // 1. Ordinary restart on the same inode + WAL mode keeps db_epoch stable
      const kRestart = openKernelDb(env.dbPath);
      try {
        const restartEpoch = (
          kRestart.raw.prepare(`SELECT val FROM kernel_meta WHERE key = 'db_epoch'`).get() as { val: string }
        ).val;
        assert.equal(restartEpoch, originalEpoch, 'Ordinary WAL restart on same file must preserve db_epoch');
        assert.equal(
          kRestart.raw.prepare(`SELECT title FROM issues WHERE id = 'I-WAL'`).get()?.title,
          'Uncheckpointed WAL Frame',
        );
      } finally {
        kRestart.close();
      }

      // 2. Copied uncheckpointed state.db + state.db-wal recovers committed WAL frames AND rotates db_epoch (new inode)
      const kCopied = openKernelDb(copyDbPath);
      try {
        const copiedEpoch = (
          kCopied.raw.prepare(`SELECT val FROM kernel_meta WHERE key = 'db_epoch'`).get() as { val: string }
        ).val;
        assert.notEqual(copiedEpoch, originalEpoch, 'Copied WAL DB on new inode must rotate db_epoch');
        const recoveredRow = kCopied.raw
          .prepare(`SELECT title, status FROM issues WHERE id = 'I-WAL'`)
          .get() as { title: string; status: string } | undefined;
        assert.equal(recoveredRow?.title, 'Uncheckpointed WAL Frame');
        assert.equal(recoveredRow?.status, 'doing');
        assert.equal(
          (kCopied.raw.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check,
          'ok',
        );
      } finally {
        kCopied.close();
      }

      // 3. Overwriting original path with rollback-journal VACUUM INTO snapshot rotates db_epoch even if copied in place
      fs.rmSync(`${env.dbPath}-wal`, { force: true });
      fs.rmSync(`${env.dbPath}-shm`, { force: true });
      fs.copyFileSync(vacuumDbPath, env.dbPath);
      const kRestored = openKernelDb(env.dbPath);
      try {
        const restoredEpoch = (
          kRestored.raw.prepare(`SELECT val FROM kernel_meta WHERE key = 'db_epoch'`).get() as { val: string }
        ).val;
        assert.notEqual(restoredEpoch, originalEpoch, 'VACUUM INTO restore (non-WAL journal) must rotate db_epoch');
      } finally {
        kRestored.close();
      }
    });

    it('recovers from zero-byte -wal sidecars and self-heals corrupted -writeback.lock coordination sidecars', () => {
      const env = makeStoreEnv('i5176-sidecar-');
      const k1 = openKernelDb(env.dbPath);
      try {
        k1.raw
          .prepare(
            `INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('a1', 'worker', 'W1', 'idle', 100)`,
          )
          .run();
      } finally {
        k1.close();
      }

      // Leave a zero-byte -wal file and corrupt bytes in state.db-writeback.lock + legacy 0-byte bucket lock file
      fs.writeFileSync(`${env.dbPath}-wal`, Buffer.alloc(0));
      const realDbPath = fs.realpathSync(env.dbPath);
      fs.writeFileSync(`${realDbPath}-writeback.lock`, 'NOT_A_VALID_SQLITE_HEADER_CORRUPT_BYTES_1234567890');
      const legacyBucketLock = `${env.dbPath}-writeback-g0a1.lock`;
      fs.writeFileSync(legacyBucketLock, '');

      const k2 = openKernelDb(env.dbPath);
      try {
        assert.equal(fs.existsSync(legacyBucketLock), false, '0-byte legacy writeback bucket lock must be cleaned on open');
        assert.equal(k2.raw.prepare(`SELECT name FROM actors WHERE id = 'a1'`).get()?.name, 'W1');

        const wsPath = path.join(env.dir, 'wt-a1');
        fs.mkdirSync(wsPath, { recursive: true });
        const unlock = tryLockHostWriteback(k2.raw, 'a1', wsPath, 'I1', 'publish');
        assert.equal(typeof unlock, 'function', 'tryLockHostWriteback must unlink & recreate corrupted -writeback.lock');
        try {
          const conflicting = tryLockHostWriteback(k2.raw, 'a2', wsPath, 'I2', 'grant');
          assert.equal(conflicting, null, 'Overlapping workspace path must conflict while publish lock is held');
        } finally {
          unlock?.();
        }
      } finally {
        k2.close();
      }
    });
  });

  describe('4. Canonical Schema Integrity, Foreign-Key Cascades & Multi-Open Idempotency Fixpoint', () => {
    it('enforces canonical triggers, FK cascades, streaming export, and 3-run idempotency fixpoint', async () => {
      const envUpgraded = makeStoreEnv('i5176-parity-upg-');
      const kUpg = openKernelDb(envUpgraded.dbPath);
      try {
        const upgTriggers = listTriggers(kUpg.raw);
        assert.equal(upgTriggers.has('trg_inbox_fts_v2_ad'), true);
        assert.equal(upgTriggers.has('trg_inbox_search_graph_ad'), true);
        assert.equal(upgTriggers.has('trg_inbox_context_embeddings_ad'), true);
        assert.equal(upgTriggers.has('actors_capture_spend_tombstone'), true);

        // Enforce FK constraints & ON DELETE CASCADE across turn_attempts -> turn_attempt_inbox / turn_attempt_takes & inbox
        const fkEnabled = (kUpg.raw.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys;
        assert.equal(fkEnabled, 1);

        kUpg.raw.exec(`
          INSERT INTO inbox (seq, target_actor_id, sender_id, kind, ref_id, payload, deliver_at, delivered_at, created_at)
          VALUES (50, 'w1', 'agent1', 'message', 'I1', '{"body":"cascade check"}', 100, 100, 100),
                 (51, 'w1', 'agent1', 'message', 'I1', '{"body":"inbox cascade"}', 100, 100, 100);
          INSERT INTO inbox_fts_v2 (rowid, sender_id, target_actor_id, ref_id, kind, text)
          VALUES (51, 'agent1', 'w1', 'I1', 'message', 'inbox cascade');
          INSERT INTO search_temporal (entity_kind, entity_id, valid_at, updated_at)
          VALUES ('inbox', 'inbox:51', 100, 100);
          INSERT INTO context_embeddings (doc_id, model, dims, content_hash, vec_int8_blob, updated_at)
          VALUES ('inbox:51', 'test', 4, 'h', X'01020304', 100);

          INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, status, started_at, updated_at)
          VALUES ('att-fk', 'w1', 't-fk', 1, 'running', 100, 100);
          INSERT INTO turn_attempt_inbox (attempt_id, actor_id, inbox_seq, attempt_num, status, updated_at)
          VALUES ('att-fk', 'w1', 50, 1, 'running', 100);
          INSERT INTO turn_attempt_takes (actor_id, attempt_id, inbox_seq)
          VALUES ('w1', 'att-fk', 51);
        `);

        // Orphan FK insert into turn_attempt_inbox or turn_attempt_takes must fail
        assert.throws(
          () =>
            kUpg.raw.exec(`
              INSERT INTO turn_attempt_inbox (attempt_id, actor_id, inbox_seq, attempt_num, status, updated_at)
              VALUES ('no-such-attempt', 'w1', 50, 1, 'running', 100);
            `),
          /FOREIGN KEY constraint failed/,
        );
        assert.throws(
          () =>
            kUpg.raw.exec(`
              INSERT INTO turn_attempt_takes (actor_id, attempt_id, inbox_seq)
              VALUES ('w1', 'att-fk', 999999);
            `),
          /FOREIGN KEY constraint failed/,
        );

        // Deleting inbox row 51 cascades to turn_attempt_takes AND cleans FTS5/search_temporal/context_embeddings via AFTER DELETE triggers
        kUpg.raw.exec(`DELETE FROM inbox WHERE seq = 51;`);
        assert.equal(kUpg.raw.prepare(`SELECT COUNT(*) AS c FROM turn_attempt_takes`).get()?.c, 0);
        assert.equal(
          kUpg.raw.prepare(`SELECT COUNT(*) AS c FROM search_temporal WHERE entity_id = 'inbox:51'`).get()?.c,
          0,
        );
        assert.equal(
          kUpg.raw.prepare(`SELECT COUNT(*) AS c FROM context_embeddings WHERE doc_id = 'inbox:51'`).get()?.c,
          0,
        );

        // Deleting parent turn_attempts cascades to turn_attempt_inbox
        kUpg.raw.exec(`DELETE FROM turn_attempts WHERE actor_id = 'w1' AND attempt_id = 'att-fk';`);
        assert.equal(kUpg.raw.prepare(`SELECT COUNT(*) AS c FROM turn_attempt_inbox`).get()?.c, 0);
        assert.deepEqual(kUpg.raw.prepare('PRAGMA foreign_key_check').all(), []);
      } finally {
        kUpg.close();
      }

      // Streaming read-only exportWorkspace must succeed cleanly on the upgraded v1 database
      const chunks: Buffer[] = [];
      for await (const chunk of exportWorkspace(envUpgraded.dbPath)) {
        chunks.push(chunk);
      }
      const exported = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        version: number;
        inbox: unknown[];
      };
      assert.equal(exported.version, 1);
      assert.equal(exported.inbox.length, 1);

      // 3-run idempotency fixpoint: PRAGMA schema_version, user_version, db_epoch, and sentinels remain completely unchanged
      let baselineSchemaVer = 0;
      let baselineEpoch = '';
      let baselineSentinels: Array<{ key: string; val: string }> = [];

      for (let pass = 1; pass <= 3; pass += 1) {
        const kPass = openKernelDb(envUpgraded.dbPath);
        try {
          const sv = Number(
            (kPass.raw.prepare('PRAGMA schema_version').get() as { schema_version: number }).schema_version,
          );
          const uv = Number(
            (kPass.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
          );
          const epoch = (
            kPass.raw.prepare(`SELECT val FROM kernel_meta WHERE key = 'db_epoch'`).get() as { val: string }
          ).val;
          const sentinels = kPass.raw
            .prepare(
              `SELECT key, val FROM kernel_meta
               WHERE key IN (?, ?, ?)
               ORDER BY key ASC`,
            )
            .all(
              FTS5_LEXICAL_V2_SENTINEL,
              INBOX_FTS_V2_DELEGATE_GOAL_BACKFILL_SENTINEL,
              INBOX_FTS_V2_ISSUE_REVISIT_BACKFILL_SENTINEL,
            ) as Array<{ key: string; val: string }>;

          assert.equal(uv, SCHEMA_VERSION);
          if (pass === 1) {
            baselineSchemaVer = sv;
            baselineEpoch = epoch;
            baselineSentinels = sentinels;
          } else {
            assert.equal(sv, baselineSchemaVer, `Pass ${pass} must not mutate SQLite schema_version`);
            assert.equal(epoch, baselineEpoch, `Pass ${pass} must preserve db_epoch`);
            assert.deepEqual(sentinels, baselineSentinels, `Pass ${pass} must short-circuit migration sentinels`);
          }
        } finally {
          kPass.close();
        }
      }
    });
  });

  describe('5. Deterministic Property Suite: Cross-Platform Windows/POSIX Paths, Containment & Deliverable CSP/Sandbox', () => {
    it('property: Windows/POSIX path canonicalization, root containment, symlink escape rejection, and backup report collision remapping', () => {
      const rng = createSeededRng(0x5176_2026);

      // (a) Drive-letter vs host-prefix disambiguation & structural workspace normalization across 120 generated cases
      const drives = ['c', 'C', 'd', 'D', 'z', 'Z'] as const;
      const seps = ['/', '\\'] as const;
      const hosts = ['local', 'mac', 'dev-node.01', 'win_box-2'] as const;
      const subDirs = ['Master', 'proj-alpha', 'nested/sub'] as const;
      const fileNames = ['report.html', 'summary.md', 'matrix-v2.csv', 'diagram.svg', '..leading-dots.md'] as const;

      for (let i = 0; i < 120; i += 1) {
        const drive = rng.pick(drives);
        const sep = rng.pick(seps);
        const sub = rng.pick(subDirs).replaceAll('/', sep);
        const fname = rng.pick(fileNames);

        const custom = `${drive}:/teams/${sub}/deliverables/I${i + 1}/${fname}`;
        assert.equal(canonicalizeDeliverablePath(custom), custom.replaceAll('\\', '/').replace(drive, drive.toUpperCase()));

        // Windows drive inside LeafAgent/projects normalizes to local:~/LeafAgent/projects/...
        const winWorkPath = `${drive}:${sep}Users${sep}alice${sep}LeafAgent${sep}projects${sep}${sub}${sep}deliverables${sep}I${i + 1}${sep}${fname}`;
        const canonWork = canonicalizeDeliverablePath(winWorkPath);
        assert.equal(
          canonWork,
          `local:~/LeafAgent/projects/${sub.replaceAll('\\', '/')}/deliverables/I${i + 1}/${fname}`,
        );
        assert.equal(basenameCrossPlatform(winWorkPath), fname);
        assert.equal(isDeliverableFilePathCandidate(winWorkPath), true);
        assert.equal(hasParentTraversalSegment(winWorkPath), false);

        // Non-LeafAgent Windows drive paths must uppercase drive letter and NEVER treat single-letter drive as <host>:
        const winExternal = `${drive}:${sep}Projects${sep}${sub}${sep}${fname}`;
        const canonExt = canonicalizeDeliverablePath(winExternal);
        assert.equal(canonExt, `${drive.toUpperCase()}:/Projects/${sub.replaceAll('\\', '/')}/${fname}`);

        // Explicit host prefix: 'mac' legacy alias maps to 'local', >=2-char custom host is preserved
        const host = rng.pick(hosts);
        const hostPrefixed = `${host}:~${sep}LeafAgent${sep}deliver${sep}${fname}`;
        const expectedHost = host === 'mac' ? 'local' : host;
        assert.equal(canonicalizeDeliverablePath(hostPrefixed), `${expectedHost}:~/LeafAgent/deliver/${fname}`);

        // Alias mapping on case-insensitive Windows drive prefixes
        const aliased = canonicalizeDeliverablePath(`${drive}:${sep}MountedWork${sep}${fname}`, {
          aliases: { 'C:\\mountedwork': '~/LeafAgent/projects/aliased' },
        });
        if (drive.toUpperCase() === 'C') {
          assert.equal(aliased, `local:~/LeafAgent/projects/aliased/${fname}`);
        }
      }

      // (b) Cross-platform isWithinRoot & isPathWithinOrEqual prefix-collision and traversal properties
      const winRoots = ['C:\\Users\\alice\\Work', 'D:/Workspace/Repo/', '\\\\fileserver\\share\\team'] as const;
      for (const root of winRoots) {
        assert.equal(isWithinRoot(`${root}\\sub\\a.html`, root), true);
        assert.equal(isWithinRoot(`${root.toLowerCase()}/SUB/a.html`, root.toUpperCase()), true);
        assert.equal(isWithinRoot(`${root.replace(/[\\/]+$/, '')}-sibling\\a.html`, root), false);
        assert.equal(isWithinRoot(`${root}\\..\\outside\\a.html`, root), false);
      }
      assert.equal(isWithinRoot('/tmp/example-workspace/work/item.md', '/tmp/example-workspace/work'), true);
      assert.equal(isWithinRoot('/tmp/example-workspace/work-other/item.md', '/tmp/example-workspace/work'), false);
      assert.equal(isWithinRoot('/tmp/example-workspace/work/../etc/passwd', '/tmp/example-workspace/work'), false);
      assert.equal(isPathWithinOrEqual('/tmp/root/..valid-name.md', '/tmp/root'), true);
      assert.equal(isPathWithinOrEqual('/tmp/root-evil/file.md', '/tmp/root'), false);

      // (c) Adversarial traversal, null-byte, hidden/sensitive & subresource depth property matrix
      for (const badAsset of [
        '',
        '/',
        'assets/',
        '../secret.js',
        'assets/../../escape.css',
        'assets\\..\\escape.png',
        'assets/\0null.png',
        '.env',
        '.git/config',
        'assets/.hidden.png',
        'node_modules/pkg/index.js',
        'a/b/c/d/e/f/too-deep.png',
        'settings.json',
        'nested/package.json',
        'script.sh',
        'state.db',
      ]) {
        const verdict = checkDeliverablePageAssetPath(badAsset);
        assert.equal(verdict.ok, false, `Expected checkDeliverablePageAssetPath to reject ${JSON.stringify(badAsset)}`);
      }
      assert.deepEqual(checkDeliverablePageAssetPath('nested/page.html'), {
        ok: true,
        cleanedRel: 'nested/page.html',
      });
      const validWinAsset = checkDeliverablePageAssetPath('\\assets\\charts\\plot.svg');
      assert.deepEqual(validWinAsset, { ok: true, cleanedRel: 'assets/charts/plot.svg' });

      // (d) Real filesystem containment: home-root block, symlink escape & secret-named symlink blocking in resolveSafeWorkFilePath
      const fakeHome = makeTempDir('i5176-fake-home-');
      const workspaceRoot = path.join(fakeHome, 'workspace');
      const outsideRoot = makeTempDir('i5176-outside-root-');
      const delivDir = path.join(workspaceRoot, 'deliverables', 'I5176');
      fs.mkdirSync(delivDir, { recursive: true });
      const safeFile = path.join(delivDir, 'report#v1.html');
      const outsideSecret = path.join(outsideRoot, 'outside.html');
      fs.writeFileSync(safeFile, '<!doctype html><title>Safe</title>');
      fs.writeFileSync(outsideSecret, '<!doctype html><title>Outside</title>');
      fs.writeFileSync(path.join(delivDir, '.env'), 'API_KEY=secret');

      // Mounting homeDir itself as a readable root must be blocked fail-closed (403)
      const blockedHomeAsRoot = resolveSafeWorkFilePath('workspace/deliverables/I5176/report#v1.html', {
        roots: [fakeHome],
        home: fakeHome,
      });
      assert.equal(blockedHomeAsRoot.ok, false);
      if (!blockedHomeAsRoot.ok) assert.equal(blockedHomeAsRoot.status, 403);

      // '#' in disk filename is preserved at resolveSafeWorkFilePath layer (stripped only at markdown [[link#frag]] layer)
      const okResolved = resolveSafeWorkFilePath('deliverables/I5176/report#v1.html', {
        roots: [workspaceRoot],
        home: fakeHome,
      });
      assert.equal(okResolved.ok, true);

      const blockedEnv = resolveSafeWorkFilePath('deliverables/I5176/.env', {
        roots: [workspaceRoot],
        home: fakeHome,
      });
      assert.equal(blockedEnv.ok, false);
      if (!blockedEnv.ok) assert.equal(blockedEnv.status, 403);

      const blockedUri = resolveSafeWorkFilePath('file:///etc/passwd', {
        roots: [workspaceRoot],
        home: fakeHome,
      });
      assert.equal(blockedUri.ok, false);
      if (!blockedUri.ok) assert.equal(blockedUri.status, 400);

      let symlinksSupported = true;
      const escapeLink = path.join(delivDir, 'escape.html');
      const envNamedLink = path.join(delivDir, '.env.local');
      try {
        fs.symlinkSync(outsideSecret, escapeLink);
        fs.symlinkSync(safeFile, envNamedLink);
      } catch {
        symlinksSupported = false;
      }
      if (symlinksSupported) {
        const escaped = resolveSafeWorkFilePath(escapeLink, {
          roots: [workspaceRoot],
          home: fakeHome,
        });
        assert.equal(escaped.ok, false);
        if (!escaped.ok) assert.equal(escaped.status, 403);

        const secretAlias = resolveSafeWorkFilePath(envNamedLink, {
          roots: [workspaceRoot],
          home: fakeHome,
        });
        assert.equal(secretAlias.ok, false);
        if (!secretAlias.ok) assert.equal(secretAlias.status, 403);
      }

      // Markdown link extraction strips entity refs, traversal, and sensitive files while upgrading link -> embed
      const links = extractFileLinksFromText(
        [
          '[[I5176]] [[note42]]',
          '[[deliverables/I5176/report.html#section-2|Report Link]]',
          '![[deliverables/I5176/report.html|Embedded Upgrade]]',
          '![[deliverables/I5176/../.env]]',
          '![[deliverables/I5176/.ssh/id_rsa]]',
          '![[C:\\Users\\alice\\LeafAgent\\projects\\Master\\deliverables\\I27\\win.html]]',
        ].join('\n'),
        {},
      );
      assert.equal(links.length, 2);
      assert.equal(links[0]?.kind, 'embed');
      assert.equal(links[0]?.deliverable.path, 'deliverables/I5176/report.html');
      assert.equal(
        links[1]?.deliverable.path,
        'local:~/LeafAgent/projects/Master/deliverables/I27/win.html',
      );

      // Backup report file/directory collision renaming (including extensionless) & Windows backslash remapping
      const renames = backupReportRenames([
        'deliverables/I5176/topic.html',
        'deliverables/I5176/topic.html/child.html',
        'deliverables/I5176/topic-1.html',
        'deliverables/I5176/raw-topic',
        'deliverables/I5176/raw-topic/child.html',
      ]);
      assert.equal(renames.get('deliverables/I5176/topic.html'), 'deliverables/I5176/topic-2.html');
      assert.equal(renames.get('deliverables/I5176/raw-topic'), 'deliverables/I5176/raw-topic-1');
      const delivRow: Record<string, unknown> = {
        file_path: 'deliverables\\I5176\\topic.html',
        file_name: 'topic.html',
        body: 'See ![[deliverables\\I5176\\topic.html#top|Chart]] and ![[deliverables\\I5176\\raw-topic]]',
      };
      remapBackupReportPaths('deliverables', delivRow, renames);
      assert.equal(delivRow.file_path, 'deliverables/I5176/topic-2.html');
      assert.equal(delivRow.file_name, 'topic-2.html');
      assert.equal(delivRow.body, 'See ![[deliverables/I5176/topic-2.html#top|Chart]] and ![[deliverables/I5176/raw-topic-1]]');
    });

    it('property: deliverable HTML <base>/CSS injection, standalone CSP nonce/sandbox isolation, HMAC cap verification, and O(N) HTML scanner purification', () => {
      const rng = createSeededRng(0x4760_c590);
      const trustedBase = '/api/deliverables/local%3A~%2Freport.html/1/page/v2.abc.l.0123456789abcdef0123456789abcdef/';

      // (a) HTML base & artifact-base CSS injection never lands inside comments, <template>, <script>, <style>, or <textarea>
      const decoys = [
        '<!-- <head><base href="https://evil.invalid/"></head> -->',
        '<!--! <head><base href="https://evil.invalid/"> --!>',
        '<template><head><base href="https://evil.invalid/"></head></template>',
        '<script>const fake = "<head><base href=\\"https://evil.invalid/\\"></head>";</script>',
        '<style>/* <head><base href="https://evil.invalid/"> */</style>',
      ];

      for (let i = 0; i < 60; i += 1) {
        const prefixDecoy = rng.pick(decoys);
        const innerDecoy = rng.pick(decoys);
        const headTag = rng.bool() ? '<head>' : '<HeAd data-x="1>2">';
        const doc = `<!DOCTYPE html>\n${prefixDecoy}\n<html>${headTag}${innerDecoy}<title>T${i}</title></head><body><h1>正文${i}</h1></body></html>`;
        const injected = injectDeliverablePageBaseAndCss(doc, trustedBase);

        const headIdx = injected.toLowerCase().indexOf(headTag.toLowerCase());
        const baseIdx = injected.indexOf(`<base href="${trustedBase}">`);
        assert.ok(baseIdx > headIdx, 'Trusted <base> must be injected immediately after the real top-level <head>');
        assert.ok(injected.includes('data-leaf-artifact-base'));

        // Idempotency: re-injecting an already-injected page is a strict no-op
        const reinjected = injectDeliverablePageBaseAndCss(injected, 'https://ignored-second-base.invalid/');
        assert.equal(reinjected, injected);
      }

      // bridgedPage preserves <!doctype html> at byte 0 so browser never drops into quirks mode
      const bridged = bridgedPage('<!DOCTYPE html><html><head></head><body>ok</body></html>').toString('utf8');
      assert.match(bridged, /^<!DOCTYPE html><script>/);

      // (b) Standalone deliverableView CSP & XSS breakout properties
      const maliciousEpoch = '</script><script>window.__xss=1</script><img src=x onerror=alert(1)>';
      const viewMaliciousIssue = deliverableView(
        { issue: { id: 'I123"><script>alert(1)</script>', status: 'doing' } },
        { dbEpoch: maliciousEpoch, backup: true },
      );
      const html = viewMaliciousIssue.buffer.toString('utf8');

      // Extract CSP nonce and assert strict directives
      const nonceMatch = /script-src 'nonce-([A-Za-z0-9+/=]+)'/.exec(viewMaliciousIssue.csp);
      assert.ok(nonceMatch, `Expected cryptographic nonce in CSP: ${viewMaliciousIssue.csp}`);
      assert.match(viewMaliciousIssue.csp, /default-src 'none'/);
      assert.match(viewMaliciousIssue.csp, /frame-ancestors 'none'/);
      assert.match(viewMaliciousIssue.csp, /base-uri 'none'/);
      assert.match(viewMaliciousIssue.csp, /form-action 'none'/);
      assert.doesNotMatch(viewMaliciousIssue.csp, /unsafe-inline/);

      // Sandboxed iframe MUST NEVER grant allow-same-origin
      const iframeMatch = /<iframe\b[^>]*>/i.exec(html);
      assert.ok(iframeMatch);
      assert.match(iframeMatch[0], /sandbox="allow-scripts allow-downloads allow-modals"/);
      assert.doesNotMatch(iframeMatch[0], /allow-same-origin/i);

      // Raw '</script>' from dbEpoch or malformed issueId must NEVER appear inside document body
      assert.equal(html.includes('</script><script>'), false);
      assert.equal(html.includes('window.__xss=1</script>'), false);
      assert.match(html, /const issueId=null, canReply=false;/);

      // Only a verified issue can link the reader back to its composer, including closed issues.
      assert.doesNotMatch(html, /<a id="workbenchRelay"/);
      const viewValid = deliverableView(
        { issue: { id: 'I7', status: 'done' } },
        { dbEpoch: 'epoch-uuid-1', backup: false },
      );
      const validHtml = viewValid.buffer.toString('utf8');
      assert.match(validHtml, /const issueId="I7", canReply=true;/);
      assert.match(validHtml, /<a id="workbenchRelay" href="\/issue\/I7" hidden>/);

      // (c) HMAC deliverable capability token tamper-resistance matrix
      const secret = 'test-hmac-secret-i5176-key';
      const delivKey = 'local:~/LeafAgent/projects/Master/deliverables/I27/report.html';
      const tNow = 1_775_000_000_000;
      const scopes = [
        { kind: 'local' as const },
        { kind: 'session' as const, id: '0123456789abcdef01234567', role: 'owner' as const, issuedAtMs: tNow - 1000 },
        { kind: 'cred' as const, id: 'fedcba9876543210fedcba98' },
      ];

      for (const scope of scopes) {
        const cap = computeDeliverableCap(secret, delivKey, 3, { nowMs: tNow, ttlMs: 60_000, scope });
        const verified = parseAndVerifyDeliverableCap(secret, delivKey, 3, cap, tNow + 30_000);
        assert.ok(verified);
        assert.deepEqual(verified.scope, scope);

        // Wrong secret, wrong path, wrong version, expired clock, or flipped MAC character must all return null
        assert.equal(parseAndVerifyDeliverableCap('wrong-secret', delivKey, 3, cap, tNow), null);
        assert.equal(parseAndVerifyDeliverableCap(secret, `${delivKey}.other`, 3, cap, tNow), null);
        assert.equal(parseAndVerifyDeliverableCap(secret, delivKey, 4, cap, tNow), null);
        assert.equal(parseAndVerifyDeliverableCap(secret, delivKey, 3, cap, tNow + 60_001), null);
        const lastChar = cap.at(-1) === '0' ? '1' : '0';
        assert.equal(parseAndVerifyDeliverableCap(secret, delivKey, 3, `${cap.slice(0, -1)}${lastChar}`, tNow), null);
      }

      // (d) O(N) HTML lexical text scanner purification property across nested SVG, comments, styles & scripts
      const jsTokens = ['__SECRET_FETCH_TOKEN__', 'window.eval(payload)', 'document.cookie', 'BODY_CSS_SENTINEL'];
      for (let i = 0; i < 40; i += 1) {
        const cjkLiteral = `交付物核心结论第${i}条`;
        const visibleText = `Visible Heading ${i} &amp; Summary &rarr; Pass`;
        const noisyHtml = [
          `<!-- comment ${jsTokens[0]} <script> -->`,
          `<style>.cls { content: "${jsTokens[3]}"; color: red; }</style>`,
          `<svg viewBox="0 0 10 10"><text>${jsTokens[0]}</text><svg><desc>nested svg noise</desc></svg></svg>`,
          `<main><h2>${visibleText}</h2></main>`,
          `<script>// ${jsTokens[1]}\nconst asciiOnly = "${jsTokens[2]}";\nconst label = "${cjkLiteral}";</script>`,
          rng.bool() ? `<style>.unclosed_tail { display: none; ${jsTokens[3]}` : `<!-- unclosed comment ${jsTokens[0]}`,
        ].join('\n');

        const cleaned = extractCleanHtmlText(noisyHtml);
        assert.ok(cleaned.includes(`Visible Heading ${i} & Summary → Pass`));
        assert.ok(cleaned.includes(cjkLiteral));
        for (const forbidden of jsTokens) {
          assert.equal(
            cleaned.includes(forbidden),
            false,
            `extractCleanHtmlText leaked non-prose token ${forbidden}: ${cleaned}`,
          );
        }
        assert.equal(cleaned.includes('nested svg noise'), false);
      }
    });

    it('enforces runtime production-resource isolation guards inside the test suite', () => {
      const tmpRoot = fs.realpathSync(os.tmpdir());
      const env = makeStoreEnv('export-guard-check-');
      assert.equal(isPathWithinOrEqual(fs.realpathSync(env.dir), tmpRoot), true);

      for (const [forbiddenPath, kind] of [
        ['/var/lib/leaf/v4/state.db', 'db'],
        ['/var/lib/leaf/cutover/current/state.db', 'db'],
        ['/run/leaf/kernel.sock', 'socket'],
      ] as const) {
        assert.throws(
          () => assertRuntimeResource(forbiddenPath, kind, 'server'),
          /production|forbidden|LEAF_ALLOW_PROD_DB_IN_TEST|test/i,
          `assertRuntimeResource must block production ${kind} path ${forbiddenPath} in tests`,
        );
      }
    });
  });
});
