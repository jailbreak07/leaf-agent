import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { GatewayRoStore } from '../../gateway/src/ro-store.ts';
import { openKernelDb, RetentionGc } from '../../kernel/src/index.ts';
import {
  listConsoleConsumedSeqs,
  queryLatestIssueReceipts,
  ReadOnlyLocalStore,
  ReadOnlyStoreContext,
} from '../src/index.ts';
import { FEED_INBOX_AT_WHERE } from '../src/watermarks.ts';
import { useTempDirs } from './helpers/tmp.ts';

function indexes(db: DatabaseSync) {
  return db.prepare(
    "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
  ).all() as Array<{ name: string; sql: string }>;
}

function seedLegacyDb(dbPath: string) {
  const k = openKernelDb(dbPath);
  try {
    const expected = indexes(k.raw);
    const now = Date.now();
    k.raw.exec(`
      INSERT INTO inbox(target_actor_id, sender_id, kind, ref_id, created_at, deliver_at, console_seen_at)
      VALUES ('user', 'agent1', 'message', 'I1', ${now}, ${now}, NULL),
             ('user', 'agent1', 'message', 'I2', ${now}, ${now}, ${now});
    `);
    // Preserve the key columns so name- or column-only migration checks miss
    // the drift. Include every partial index, even those outside inbox.
    for (const { name, sql } of expected) {
      // Before 10483aef6, ownerInboxSqlPredicate omitted inbox.undelivered.
      const legacy = sql.includes("'inbox.undelivered', ")
        ? sql.replaceAll("'inbox.undelivered', ", '')
        : sql.replace(/\bWHERE\b[\s\S]*$/i, 'WHERE 0');
      if (legacy !== sql) k.raw.exec(`DROP INDEX ${name}; ${legacy};`);
    }
    // Sender queries force an index that is now unconditional.
    k.raw.exec(`
      DROP INDEX idx_inbox_sender_created_seq_desc;
      CREATE INDEX idx_inbox_sender_created_seq_desc ON inbox(sender_id, created_at DESC, seq DESC) WHERE kind = 'legacy';
    `);
    assert.throws(
      () => k.raw.prepare(`SELECT seq FROM inbox INDEXED BY idx_inbox_feed WHERE ${FEED_INBOX_AT_WHERE}`),
      /no query solution/,
    );
    return expected;
  } finally {
    k.close();
  }
}

describe('stale partial indexes', () => {
  const { makeStoreEnv } = useTempDirs();
  function checkReaders(env: ReturnType<typeof makeStoreEnv>) {
    const ro = new ReadOnlyStoreContext(env);
    const local = new ReadOnlyLocalStore(env);
    const gw = new GatewayRoStore(env);
    try {
      assert.equal(ro.queryUnreadInfoByIssue(['I1']).latestUnreadSeqs.has('I1'), true);
      assert.equal(gw.queryUnreadInfoByIssue(['I1']).latestUnreadSeqs.has('I1'), true);
      assert.equal(queryLatestIssueReceipts(ro.db, ['I1']).hasLiveInbox.has('I1'), true);
      assert.equal(listConsoleConsumedSeqs(ro.db, Date.now(), 10).length, 1);
      assert.deepEqual([...local.iterateCandidateActors(Date.now(), new Set(), 0)], []);
      assert.deepEqual(local.findCandidateActors(Date.now(), new Set(['agent1'])), []);
      assert.equal(gw.getLatestInboundConversation('test'), null);
      gw.getFeed({ limit: 10 });
      gw.getFeed({ after: 1, limit: 10 });
      gw.getFeed({ before: 1_000_000_010, limit: 10 });
    } finally {
      gw.close();
      local.close();
      ro.close();
    }
  }

  it('reads before the kernel migrates without forcing incompatible indexes', () => {
    const env = makeStoreEnv();
    seedLegacyDb(env.dbPath);
    checkReaders(env);
  });

  it('repairs definitions on startup and leaves schema_version unchanged on the next startup', () => {
    const env = makeStoreEnv();
    const expected = seedLegacyDb(env.dbPath);
    const k = openKernelDb(env.dbPath);
    let version;
    try {
      assert.equal(new RetentionGc(k).pruneConsumedInboxInTx(Date.now()).pruned, 0);
      assert.deepEqual(indexes(k.raw), expected);
      checkReaders(env);
      version = k.raw.prepare('PRAGMA schema_version').get();
    } finally {
      k.close();
    }
    const again = openKernelDb(env.dbPath);
    try {
      assert.deepEqual(again.raw.prepare('PRAGMA schema_version').get(), version);
    } finally {
      again.close();
    }
  });
});
