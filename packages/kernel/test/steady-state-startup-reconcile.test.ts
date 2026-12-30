import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { normalizeSearchIndexText } from '../../platform/src/index.ts';
import { openKernelDb } from '../src/index.ts';
import {
  backfillDeliverablesIfNeeded,
  syncInboxDeliverablesInTx,
  syncIssueDeliverablesInTx,
} from '../src/store/deliverables-backfill.ts';
import {
  canTakeSchemaFastPath,
  LONG_PROSE_FTS_BACKFILL_SENTINEL,
  SCHEMA_FINGERPRINT_META_KEY,
} from '../src/store/migrations.ts';
import {
  CLI_HISTORY_REINDEX_WATERMARK_KEY,
  backfillLongProseFtsIfNeeded,
  reindexCliHistoryInTx,
} from '../src/store/search-index-writer.ts';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readBackfillWatermark(raw: DatabaseSync): Record<string, unknown> | null {
  const row = raw
    .prepare(`SELECT val FROM deliverables_meta WHERE key = 'backfill_v1'`)
    .get() as { val: string } | undefined;
  return row ? (JSON.parse(row.val) as Record<string, unknown>) : null;
}

function readCliHistoryWatermark(raw: DatabaseSync): Record<string, unknown> | null {
  const row = raw
    .prepare(`SELECT val FROM kernel_meta WHERE key = ?`)
    .get(CLI_HISTORY_REINDEX_WATERMARK_KEY) as { val: string } | undefined;
  return row ? (JSON.parse(row.val) as Record<string, unknown>) : null;
}

function countCliFtsMatches(raw: DatabaseSync, term: string): number {
  const row = raw
    .prepare(`SELECT COUNT(*) AS cnt FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?`)
    .get(normalizeSearchIndexText(term)) as { cnt: number };
  return Number(row.cnt);
}

describe('Steady-state KernelDb startup reconciliation', () => {
  it('reindexes cli_history atomically once, skips steady-state restarts with zero writes, and indexes newly imported rows incrementally', () => {
    const dir = makeTmpDir('leaf-steady-cli-hist-');
    const dbPath = path.join(dir, 'state.db');
    try {
      const now = Date.now();
      const db1 = openKernelDb(dbPath);
      try {
        // Seed 2,000 raw cli_history rows without normalized FTS entries.
        db1.inTransaction(() => {
          const ins = db1.raw.prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
             VALUES (?, 'root', NULL, 'system', 'cli_history', ?, ?, ?)`,
          );
          for (let i = 1; i <= 2000; i += 1) {
            ins.run(
              `cli-hist-${i}`,
              `demo: 限流器会话 ${i}`,
              now - (2000 - i) * 1000,
              JSON.stringify({ content: `处理第 ${i} 条限流器日志` }),
            );
          }
        });
      } finally {
        db1.close();
      }

      // First reopen repairs all 2,000 rows in a single atomic transaction and persists watermark.
      const db2 = openKernelDb(dbPath);
      try {
        assert.equal(canTakeSchemaFastPath(db2.raw), true);
        assert.equal(countCliFtsMatches(db2.raw, '限流器'), 2000);
        const wm = readCliHistoryWatermark(db2.raw);
        assert.ok(wm, 'cli_history watermark must be persisted');
        assert.equal(wm.count, 2000);
        assert.equal(wm.maxId, 'cli-hist-2000');
        // Direct follow-up call is an O(1) no-op.
        assert.equal(reindexCliHistoryInTx(db2.raw), 0);
      } finally {
        db2.close();
      }

      // Steady-state cold reopen performs zero SQLite writes.
      const db3 = openKernelDb(dbPath);
      try {
        assert.equal(canTakeSchemaFastPath(db3.raw), true);
        const changesOnOpen = Number(
          (db3.raw.prepare(`SELECT total_changes() AS n`).get() as { n: number }).n,
        );
        assert.equal(changesOnOpen, 0, 'steady-state reopen must perform zero writes');
        assert.equal(reindexCliHistoryInTx(db3.raw), 0);

        // Append 25 new raw cli_history rows with distinct CJK search tokens.
        db3.inTransaction(() => {
          const ins = db3.raw.prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
             VALUES (?, 'root', NULL, 'system', 'cli_history', ?, ?, ?)`,
          );
          for (let i = 1; i <= 25; i += 1) {
            ins.run(
              `cli-hist-new-${i}`,
              `demo: 增量分片 ${i}`,
              now + i * 1000,
              JSON.stringify({ content: `新增熔断器策略 ${i}` }),
            );
          }
        });
        // Incremental reindex touches ONLY the 25 newly appended rows.
        assert.equal(reindexCliHistoryInTx(db3.raw), 25);
        assert.equal(countCliFtsMatches(db3.raw, '熔断器'), 25);
        assert.equal(countCliFtsMatches(db3.raw, '限流器'), 2000);
        const wmAfterInc = readCliHistoryWatermark(db3.raw);
        assert.equal(wmAfterInc?.count, 2025);
        assert.equal(wmAfterInc?.maxId, 'cli-hist-new-25');
      } finally {
        db3.close();
      }

      // Reopen after incremental sync is again write-free.
      const db4 = openKernelDb(dbPath);
      try {
        const changesOnOpen = Number(
          (db4.raw.prepare(`SELECT total_changes() AS n`).get() as { n: number }).n,
        );
        assert.equal(changesOnOpen, 0);
      } finally {
        db4.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('performs full cli_history reindex on FTS wipe, schema fallback, and post-delete VACUUM re-import', () => {
    const dir = makeTmpDir('leaf-steady-cli-rebuild-');
    const dbPath = path.join(dir, 'state.db');
    try {
      const now = Date.now();
      const db1 = openKernelDb(dbPath);
      try {
        db1.inTransaction(() => {
          const ins = db1.raw.prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
             VALUES (?, 'root', NULL, 'system', 'cli_history', ?, ?, ?)`,
          );
          for (let i = 1; i <= 30; i += 1) {
            ins.run(
              `cli-r-${i}`,
              `proj: 重建校验 ${i}`,
              now + i,
              JSON.stringify({ content: `检查重索引哨兵 ${i}` }),
            );
          }
        });
        assert.equal(reindexCliHistoryInTx(db1.raw), 30);
        assert.equal(countCliFtsMatches(db1.raw, '重索引哨兵'), 30);

        // 1. Simulate FTS table wipe (delete-all) while watermark still exists.
        db1.raw.exec(`INSERT INTO messages_meta_fts_v2(messages_meta_fts_v2) VALUES('delete-all')`);
        assert.equal(countCliFtsMatches(db1.raw, '重索引哨兵'), 0);
      } finally {
        db1.close();
      }

      // Reopen detects missing FTS probe and rebuilds all 30 rows atomically.
      const db2 = openKernelDb(dbPath);
      try {
        assert.equal(countCliFtsMatches(db2.raw, '重索引哨兵'), 30);

        // 2. Simulate schema upgrade fallback via schema_fingerprint invalidation + unnormalized FTS corruption.
        db2.raw.exec(`INSERT INTO messages_meta_fts_v2(messages_meta_fts_v2) VALUES('delete-all')`);
        const firstRow = db2.raw
          .prepare(`SELECT rowid FROM messages_meta WHERE id = 'cli-r-30'`)
          .get() as { rowid: number };
        // Reinsert only row 30 with raw unnormalized text so rowid probe alone would pass.
        db2.raw
          .prepare(`INSERT INTO messages_meta_fts_v2 (rowid, id, kind, actor_id, text) VALUES (?, 'cli-r-30', 'cli_history', 'root', 'raw')`)
          .run(Number(firstRow.rowid));
        db2.raw.prepare(`DELETE FROM kernel_meta WHERE key = ?`).run(SCHEMA_FINGERPRINT_META_KEY);
      } finally {
        db2.close();
      }

      const db3 = openKernelDb(dbPath);
      try {
        assert.equal(canTakeSchemaFastPath(db3.raw), true);
        assert.equal(countCliFtsMatches(db3.raw, '重索引哨兵'), 30);

        // 3. Delete all rows, VACUUM, then re-import fewer rows (lower rowid range than prior watermark).
        db3.raw.prepare(`DELETE FROM messages_meta WHERE kind = 'cli_history'`).run();
        db3.raw.exec('VACUUM');
        db3.raw
          .prepare(
            `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
             VALUES ('cli-after-vac-1', 'root', NULL, 'system', 'cli_history', '真空后导入', ?, ?)`,
          )
          .run(now + 9999, JSON.stringify({ content: '真空压缩后新增历史条目' }));
      } finally {
        db3.close();
      }

      const db4 = openKernelDb(dbPath);
      try {
        assert.equal(countCliFtsMatches(db4.raw, '真空压缩'), 1);
        const wm = readCliHistoryWatermark(db4.raw);
        assert.equal(wm?.count, 1);
        assert.equal(wm?.maxId, 'cli-after-vac-1');
      } finally {
        db4.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists backfill_v1 watermark across runtime writes and zero-candidate catch-up while still catching up direct SQL writes', () => {
    const dir = makeTmpDir('leaf-steady-deliv-wm-');
    const dbPath = path.join(dir, 'state.db');
    try {
      const now = Date.now();
      const db1 = openKernelDb(dbPath);
      try {
        // Fresh empty DB seeds backfill_v1 immediately so first restart never performs full backfill.
        const initialWm = readBackfillWatermark(db1.raw);
        assert.ok(initialWm, 'fresh KernelDb must seed initial backfill_v1 watermark');
        assert.equal(initialWm.lastIssueMaxTs, 0);
        assert.equal(initialWm.lastInboxSeq, 0);

        // Simulate 100 live runtime issue + deliverable writes and 20 inbox writes.
        for (let i = 1; i <= 100; i += 1) {
          const ts = now + i * 10;
          const id = `I${i}`;
          const body = `Summary with [[deliverables/${id}/report.md]]`;
          db1.inTransaction(() => {
            db1.raw
              .prepare(
                `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
                 VALUES (?, ?, ?, ?, 'todo', 2, ?, ?, '{}')`,
              )
              .run(id, i, `Runtime Issue ${i}`, body, ts, ts);
            syncIssueDeliverablesInTx(db1.raw, { id, title: `Runtime Issue ${i}`, body, updatedAt: ts, meta: {} });
            db1.appendSyncAction('issue', id, 'upsert', { id }, ts);
          });
        }
        for (let i = 1; i <= 20; i += 1) {
          const ts = now + 2000 + i * 10;
          const payload = JSON.stringify({ text: `Delivered [[deliverables/inbox-${i}/out.html]]` });
          db1.inTransaction(() => {
            const ins = db1.raw
              .prepare(
                `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
                 VALUES ('user', 'root', 'message', NULL, ?, ?, ?)`,
              )
              .run(payload, ts, ts);
            const seq = Number(ins.lastInsertRowid);
            syncInboxDeliverablesInTx(db1.raw, {
              seq,
              senderId: 'root',
              targetActorId: 'user',
              kind: 'message',
              refId: null,
              text: `Delivered [[deliverables/inbox-${i}/out.html]]`,
              createdAt: ts,
            });
            db1.appendSyncAction('inbox', String(seq), 'upsert', { seq }, ts);
          });
        }

        // Verify rollback leaves watermark untouched.
        const wmBeforeRollback = readBackfillWatermark(db1.raw);
        assert.throws(() => {
          db1.inTransaction(() => {
            const ts = now + 999_999;
            db1.raw
              .prepare(
                `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
                 VALUES ('I999', 999, 'Rolled back', '[[deliverables/I999/rb.md]]', 'todo', 2, ?, ?, '{}')`,
              )
              .run(ts, ts);
            db1.appendSyncAction('issue', 'I999', 'upsert', { id: 'I999' }, ts);
            throw new Error('force rollback');
          });
        }, /force rollback/);
        assert.deepEqual(readBackfillWatermark(db1.raw), wmBeforeRollback);
      } finally {
        db1.close();
      }

      // Cold reopen after 100 runtime issue + 20 inbox writes must perform ZERO writes and ZERO rescans.
      const db2 = openKernelDb(dbPath);
      try {
        const changesOnOpen = Number(
          (db2.raw.prepare(`SELECT total_changes() AS n`).get() as { n: number }).n,
        );
        assert.equal(changesOnOpen, 0, 'reopen after live runtime writes must perform zero writes');
        const delivCount = Number(
          (db2.raw.prepare(`SELECT COUNT(*) AS c FROM deliverables`).get() as { c: number }).c,
        );
        assert.equal(delivCount, 120);

        // Insert raw SQL non-deliverable issue & inbox rows (issues.length === 0 && inboxRows.length === 0 branch).
        const plainTs = now + 50_000;
        db2.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
             VALUES ('I201', 201, 'Plain issue', 'No deliverable brackets here', 'todo', 2, ?, ?, '{}')`,
          )
          .run(plainTs, plainTs);
        db2.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
             VALUES ('root', 'worker', 'message', NULL, '{"text":"plain note"}', ?, ?)`,
          )
          .run(plainTs, plainTs);
      } finally {
        db2.close();
      }

      // First reopen after plain raw inserts persists the advanced watermark.
      const db3 = openKernelDb(dbPath);
      try {
        const wm = readBackfillWatermark(db3.raw);
        assert.equal(wm?.lastIssueMaxTs, now + 50_000);
        assert.equal(wm?.lastInboxSeq, 21);
      } finally {
        db3.close();
      }

      // Second reopen after plain raw inserts hits O(1) fast skip with zero writes.
      const db4 = openKernelDb(dbPath);
      try {
        const changesOnOpen = Number(
          (db4.raw.prepare(`SELECT total_changes() AS n`).get() as { n: number }).n,
        );
        assert.equal(changesOnOpen, 0, 'watermark persisted on zero-candidate branch prevents repeated scans');

        // Direct SQL insert WITH deliverable links must still be caught up on reopen.
        const rawDelivTs = now + 60_000;
        db4.raw
          .prepare(
            `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
             VALUES ('I202', 202, 'Direct SQL deliverable', 'See [[deliverables/I202/direct.md]]', 'todo', 2, ?, ?, '{}')`,
          )
          .run(rawDelivTs, rawDelivTs);
        db4.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, created_at)
             VALUES ('user', 'root', 'message', NULL, '{"text":"See [[deliverables/inbox-raw/raw.html]]"}', ?, ?)`,
          )
          .run(rawDelivTs, rawDelivTs);
      } finally {
        db4.close();
      }

      const db5 = openKernelDb(dbPath);
      try {
        const caughtIssue = db5.raw
          .prepare(`SELECT file_path FROM deliverables WHERE source_kind = 'issue' AND source_id = 'I202'`)
          .get() as { file_path?: string } | undefined;
        assert.equal(caughtIssue?.file_path, 'deliverables/I202/direct.md');
        const caughtInbox = db5.raw
          .prepare(`SELECT file_path FROM deliverables WHERE source_kind = 'inbox' AND file_path = 'deliverables/inbox-raw/raw.html'`)
          .get() as { file_path?: string } | undefined;
        assert.equal(caughtInbox?.file_path, 'deliverables/inbox-raw/raw.html');
        // Calling backfillDeliverablesIfNeeded again is a no-op.
        const before = Number((db5.raw.prepare(`SELECT total_changes() AS n`).get() as { n: number }).n);
        backfillDeliverablesIfNeeded(db5.raw, { v3Verified: true });
        const after = Number((db5.raw.prepare(`SELECT total_changes() AS n`).get() as { n: number }).n);
        assert.equal(after, before);
      } finally {
        db5.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('backfills legacy >8K inbox and >4K/8K messages_meta FTS tails once on upgrade and stays O(1) write-free on steady-state restarts', () => {
    const dir = makeTmpDir('leaf-steady-long-prose-upgrade-');
    const dbPath = path.join(dir, 'state.db');
    try {
      const now = Date.now();
      const db1 = openKernelDb(dbPath);
      try {
        const longChatBody = `${'前置背景记录说明。'.repeat(1100)}最终决议：撤销南岸上线 LEGACY_INBOX_TAIL_TOKEN`;
        const longReplyBody = `${'工单上下文背景说明。'.repeat(1100)}最终评审：拒绝青藤试点 LEGACY_REPLY_TAIL_TOKEN`;
        const longNoteBody = `${'长篇架构笔记背景。'.repeat(1100)}归档锚点：冻结灰度开关 LEGACY_NOTE_TAIL_TOKEN`;
        const longSummaryBody = `${'摘要前缀描述信息。'.repeat(600)}摘要结论：启用双轨校验 LEGACY_SUMMARY_TAIL_TOKEN`;
        assert.ok(longChatBody.length > 9_500);
        assert.ok(longReplyBody.length > 9_500);
        assert.ok(longNoteBody.length > 9_500);
        assert.ok(longSummaryBody.length > 5_000);

        // Simulate a pre-upgrade workspace: rows stored in full, FTS5 entries truncated at legacy 8192/4096 caps,
        // legacy partial tail indexes at 8192/4096, and missing LONG_PROSE_FTS_BACKFILL_SENTINEL.
        db1.inTransaction(() => {
          const seq1 = Number(
            db1.raw
              .prepare(
                `INSERT INTO inbox (sender_id, target_actor_id, kind, ref_id, payload, created_at, deliver_at)
                 VALUES ('user', 'root', 'user_message', NULL, ?, ?, ?)`,
              )
              .run(JSON.stringify({ text: longChatBody }), now, now).lastInsertRowid,
          );
          const seq2 = Number(
            db1.raw
              .prepare(
                `INSERT INTO inbox (sender_id, target_actor_id, kind, ref_id, payload, created_at, deliver_at)
                 VALUES ('user', 'root', 'issue_say', 'I42', ?, ?, ?)`,
              )
              .run(JSON.stringify({ text: longReplyBody }), now + 1, now + 1).lastInsertRowid,
          );
          db1.raw
            .prepare(
              `INSERT INTO inbox_fts_v2 (rowid, sender_id, target_actor_id, ref_id, kind, text)
               VALUES (?, 'user', 'root', '', 'user_message', ?)`,
            )
            .run(seq1, normalizeSearchIndexText(longChatBody.slice(0, 8192)));
          db1.raw
            .prepare(
              `INSERT INTO inbox_fts_v2 (rowid, sender_id, target_actor_id, ref_id, kind, text)
               VALUES (?, 'user', 'root', 'I42', 'issue_say', ?)`,
            )
            .run(seq2, normalizeSearchIndexText(longReplyBody.slice(0, 8192)));

          const noteRowid = Number(
            db1.raw
              .prepare(
                `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
                 VALUES ('note-legacy-1', 'root', NULL, 'assistant', 'note', '长笔记', ?, ?)`,
              )
              .run(now + 2, JSON.stringify({ content: longNoteBody })).lastInsertRowid,
          );
          const sumRowid = Number(
            db1.raw
              .prepare(
                `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
                 VALUES ('msg-legacy-2', 'root', NULL, 'assistant', 'say', ?, ?, '{}')`,
              )
              .run(longSummaryBody, now + 3).lastInsertRowid,
          );
          db1.raw
            .prepare(
              `INSERT INTO messages_meta_fts_v2 (rowid, id, kind, actor_id, text)
               VALUES (?, 'note-legacy-1', 'note', 'root', ?)`,
            )
            .run(noteRowid, normalizeSearchIndexText(longNoteBody.slice(0, 8192)));
          db1.raw
            .prepare(
              `INSERT INTO messages_meta_fts_v2 (rowid, id, kind, actor_id, text)
               VALUES (?, 'msg-legacy-2', 'say', 'root', ?)`,
            )
            .run(sumRowid, normalizeSearchIndexText(longSummaryBody.slice(0, 4096)));

          // Replace partial tail indexes with legacy 8192/4096 predicates and clear sentinel + fingerprint
          db1.raw.exec(`
            DROP INDEX IF EXISTS idx_inbox_fts_tail;
            CREATE INDEX idx_inbox_fts_tail ON inbox(created_at DESC, seq DESC) WHERE octet_length(payload) > 8192;
            DROP INDEX IF EXISTS idx_messages_fts_tail;
            CREATE INDEX idx_messages_fts_tail ON messages_meta(created_at DESC) WHERE (octet_length(summary) > 4096 OR octet_length(meta) > 8192);
          `);
          db1.raw.prepare(`DELETE FROM kernel_meta WHERE key IN (?, ?)`).run(
            LONG_PROSE_FTS_BACKFILL_SENTINEL,
            SCHEMA_FINGERPRINT_META_KEY,
          );
        });

        // Pre-upgrade FTS5 cannot find any of the 4 tail tokens
        assert.equal(
          db1.raw.prepare(`SELECT rowid FROM inbox_fts_v2 WHERE inbox_fts_v2 MATCH ?`).all('"LEGACY_INBOX_TAIL_TOKEN"').length,
          0,
        );
        assert.equal(
          db1.raw.prepare(`SELECT rowid FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?`).all('"LEGACY_NOTE_TAIL_TOKEN"').length,
          0,
        );
      } finally {
        db1.close();
      }

      // First reopen upgrades once: backfills truncated >8K/4K tails, updates partial indexes, and latches sentinel + fingerprint
      const db2 = openKernelDb(dbPath);
      try {
        assert.equal(canTakeSchemaFastPath(db2.raw), true);
        for (const token of ['撤销南岸上线', 'LEGACY_INBOX_TAIL_TOKEN', '拒绝青藤试点', 'LEGACY_REPLY_TAIL_TOKEN']) {
          const hits = db2.raw
            .prepare(`SELECT rowid FROM inbox_fts_v2 WHERE inbox_fts_v2 MATCH ?`)
            .all(`"${normalizeSearchIndexText(token)}"`);
          assert.equal(hits.length, 1, `upgraded inbox_fts_v2 must match ${token}`);
        }
        for (const token of ['冻结灰度开关', 'LEGACY_NOTE_TAIL_TOKEN', '启用双轨校验', 'LEGACY_SUMMARY_TAIL_TOKEN']) {
          const hits = db2.raw
            .prepare(`SELECT rowid FROM messages_meta_fts_v2 WHERE messages_meta_fts_v2 MATCH ?`)
            .all(`"${normalizeSearchIndexText(token)}"`);
          assert.equal(hits.length, 1, `upgraded messages_meta_fts_v2 must match ${token}`);
        }
        const sentinelRow = db2.raw
          .prepare(`SELECT val FROM kernel_meta WHERE key = ?`)
          .get(LONG_PROSE_FTS_BACKFILL_SENTINEL) as { val?: string } | undefined;
        assert.ok(sentinelRow?.val, 'upgrade must latch long-prose FTS backfill sentinel');
        const parsed = JSON.parse(sentinelRow.val) as { inboxReindexed: number; messagesReindexed: number };
        assert.equal(parsed.inboxReindexed, 2);
        assert.equal(parsed.messagesReindexed, 2);
        // Re-invoking directly is an O(1) no-op
        assert.deepEqual(backfillLongProseFtsIfNeeded(db2.raw, LONG_PROSE_FTS_BACKFILL_SENTINEL), {
          inbox: 0,
          messages: 0,
        });
      } finally {
        db2.close();
      }

      // Steady-state cold reopen hits fast path with ZERO SQLite writes
      const db3 = openKernelDb(dbPath);
      try {
        assert.equal(canTakeSchemaFastPath(db3.raw), true);
        const changesOnOpen = Number(
          (db3.raw.prepare(`SELECT total_changes() AS n`).get() as { n: number }).n,
        );
        assert.equal(changesOnOpen, 0, 'steady-state reopen after upgrade must perform zero writes');
      } finally {
        db3.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
