import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  EXPIRED_TOOL_PLACEHOLDER,
  openKernelDb,
  putTrace,
  rebuildAllSearchIndexesInTx,
  type KernelDb,
} from '../../kernel/src/index.ts';
import { queryBootstrapRawSnapshot } from '../../store/src/index.ts';
import { GatewayRoStore } from '../src/ro-store.ts';

describe('GatewayRoStore (readOnly SQLite + CAS)', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let writer: KernelDb;
  let ro: GatewayRoStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-gw-ro-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    writer = openKernelDb(dbPath);
    ro = new GatewayRoStore({ dbPath, tracesDir, buildId: 'test-build' });
  });

  afterEach(() => {
    ro.close();
    writer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reads file-backed settings and observes external changes', () => {
    const settings = path.join(tmpDir, 'settings.json');
    assert.deepEqual(ro.getSettings(), {});
    fs.writeFileSync(settings, JSON.stringify({ maxConcurrent: 2 }));
    assert.equal(ro.getSettings().maxConcurrent, 2);
    fs.writeFileSync(settings, JSON.stringify({ maxConcurrent: 12 }));
    assert.equal(ro.getSettings().maxConcurrent, 12);
    fs.unlinkSync(settings);
    assert.deepEqual(ro.getSettings(), {});
  });

  it('enforces strict read-only mode on its SQLite handle', () => {
    assert.throws(() => {
      ro.db.exec(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('x', 'worker', 't', 'idle', 1)`);
    }, /readonly|read-only|attempt to write/i);
  });

  it('returns bootstrap, thin graph, and sync pagination accurately', () => {
    const now = Date.now();
    writer.inTransaction(() => {
      writer.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('root', 'root', 'root', null, null, 'idle', 'gemini-4-neon', '.', -1, 0, now);
      writer.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('proj-gw', 'worker', 'gateway', 'root', 'proj-gw', 'running', 'gemini-4-neon', '.', 5000, 120, now);

      writer.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('I1', 1, 'Open issue', 'Body 1', 'todo', 1, 'proj-gw', null, now, now, '{}');
      writer.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('I2', 2, 'Closed issue', 'Body 2', 'done', 2, null, null, now, now, '{}');

      for (let i = 1; i <= 5; i += 1) {
        writer.appendSyncAction('issue', `I${i}`, 'upsert', { n: i }, now + i);
      }
    });

    assert.equal(ro.getLatestSyncSeq(), 5);
    const boot = queryBootstrapRawSnapshot(ro.db);
    assert.equal(boot.activeActors.length, 2);
    assert.equal(boot.issueRows.length, 1);
    assert.equal(boot.issueRows[0].id, 'I1');

    const bootAll = queryBootstrapRawSnapshot(ro.db, { includeClosed: true });
    assert.equal(bootAll.issueRows.length, 2);

    // Paginated sync
    const page1 = ro.getSync(0, 2);
    assert.equal(page1.actions.length, 2);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.seq, 2);

    const page2 = ro.getSync(page1.seq, 2);
    assert.equal(page2.actions.length, 2);
    assert.equal(page2.hasMore, true);
    assert.equal(page2.seq, 4);

    const page3 = ro.getSync(page2.seq, 2);
    assert.equal(page3.actions.length, 1);
    assert.equal(page3.hasMore, false);
    assert.equal(page3.seq, 5);
  });

  it('supports CJK search for both 1-2 chars (LIKE) and >=3 chars (FTS5 trigram)', async () => {
    const now = Date.now();
    writer.inTransaction(() => {
      const ins = writer.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, 'todo', 1, NULL, NULL, ?, ?, '{}')`,
      );
      ins.run('I10', 10, '读写分离网关压测', '核验三千五百张工单热库冷加载延迟', now, now);
      ins.run('I11', 11, '飞书适配器契约', '模型透明路由与回执标准化', now, now);
      ins.run('I12', 12, 'WAL checkpoint tuning', 'SQLite busy timeout and cache size', now, now);

      writer.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES (?, 'root', 'system', 'note', ?, ?, ?)`,
        )
        .run(
          'note100',
          '网关设计原则',
          now,
          JSON.stringify({
            systemPin: true,
            scope: 'global',
            topic: '网关设计原则',
            content: '所有读接口直连只读热库，不抢占内核事件循环',
          }),
        );
      rebuildAllSearchIndexesInTx(writer.raw);
    });

    // >=3 CJK chars -> FTS5
    const ftsRes = await ro.searchAsync('读写分离', 20);
    assert.ok(ftsRes.hits.some((h) => h.kind === 'issue' && h.id === 'I10'));

    const ftsMem = await ro.searchAsync('只读热库', 20);
    assert.ok(ftsMem.hits.some((h) => h.kind === 'message' && h.message_kind === 'note' && h.id === 'note100'));

    // 2 CJK chars -> LIKE fallback
    const likeRes = await ro.searchAsync('飞书', 20);
    assert.ok(likeRes.hits.some((h) => h.kind === 'issue' && h.id === 'I11'));

    // Multi-token short CJK -> AND LIKE fallback
    const multiTok = await ro.searchAsync('网关 压测', 20);
    assert.ok(multiTok.hits.some((h) => h.kind === 'issue' && h.id === 'I10'));

    // Issue list with q filter
    const listQ = ro.listIssues({ q: '读写分离', state: 'open' });
    assert.equal(listQ.issues.length, 1);
    assert.equal(listQ.issues[0].id, 'I10');
    assert.equal(listQ.issues[0].title, '读写分离网关压测');
    assert.equal('sources' in listQ.issues[0], false);
  });

  it('cold-reads live toolN from CAS and returns silent placeholder for expired/missing toolN', () => {
    const now = 1_700_000_000_000;
    putTrace(writer, tracesDir, 'tool101', 'line1\nline2\nline3\nline4', {
      retentionDays: 14,
      now,
    });
    putTrace(writer, tracesDir, 'tool102', 'expired output', {
      expiresAt: now - 1000,
      now: now - 10_000,
    });

    // Live full read
    const live = ro.readRecord('tool101', { now });
    assert.ok(live);
    assert.equal(live.expired, false);
    assert.equal(live.text, 'line1\nline2\nline3\nline4');

    // Line range read
    const sliced = ro.readRecord('tool101', { lines: '2-3', now });
    assert.ok(sliced);
    assert.equal(sliced.text, 'line2\nline3');
    assert.equal(sliced.from, 2);
    assert.equal(sliced.next, 4);

    // Expired toolN -> silent placeholder
    const expired = ro.readRecord('tool102', { now });
    assert.ok(expired);
    assert.equal(expired.expired, true);
    assert.equal(expired.text, EXPIRED_TOOL_PLACEHOLDER);

    // Purged / nonexistent toolN -> silent placeholder (never null)
    const purged = ro.readRecord('tool999999', { now });
    assert.ok(purged);
    assert.equal(purged.expired, true);
    assert.equal(purged.text, EXPIRED_TOOL_PLACEHOLDER);

    // Non-tool nonexistent record -> null
    const missing = ro.readRecord('note999999', { now });
    assert.equal(missing, null);
  });
});

describe('Wave 6 Linus Audit Fixes (P0-5, P0-6, P0-7, P1-1, P1-2, P1-3, P1-4)', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let writer: KernelDb;
  let ro: GatewayRoStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-wave6-linus-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    writer = openKernelDb(dbPath);
    ro = new GatewayRoStore({ dbPath, tracesDir, buildId: 'wave6-test' });
  });

  afterEach(() => {
    ro.close();
    writer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const seedRoot = (now: number) => {
    writer.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES ('root', 'root', 'root', NULL, NULL, 'idle', 'gemini-4-neon', '.', -1, 0, ?)`,
      )
      .run(now);
  };

  it('P0-6: getDeliverableOrigin promotes issue row to latest when its authoritative timestamp overtakes another source', () => {
    const t = 1_700_000_000_000;
    writer.inTransaction(() => {
      seedRoot(t);
      const insDeliv = writer.raw.prepare(
        `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, removed_from_source)
         VALUES (?, ?, 0, '~/deliver/shared.md', 'shared.md', 'md', 'link', ?, 'root', ?, ?, ?, 0)`,
      );
      insDeliv.run('issue', 'I1', 'note5', t + 900, 0, 'Spec');
      insDeliv.run('hist', 'msg1', 'msg1', t + 1000, 1, 'See');
    });

    const d1 = ro.getDeliverableOrigin('mac:~/deliver/shared.md');
    assert.equal(d1.message, 'msg1');
    assert.equal(d1.at, t + 1000);

    // Update I1 deliverable timestamp to t + 2000
    writer.inTransaction(() => {
      writer.raw
        .prepare(`UPDATE deliverables SET title = 'Spec v2', at = ? WHERE source_kind = 'issue' AND source_id = 'I1'`)
        .run(t + 2000);
    });

    const d2 = ro.getDeliverableOrigin('mac:~/deliver/shared.md');
    assert.equal(d2.message, 'note5', 'newer issue must be promoted to latest');
    assert.equal(d2.at, t + 2000);
  });

  it('P1-1: IssueNotesIndex caps per-issue notes cleanly', () => {
    const now = 1_700_000_000_000;
    writer.inTransaction(() => {
      seedRoot(now);
      const insMsg = writer.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, 'root', 't1', 'assistant', 'note', ?, NULL, 10, 0, ?, ?)`,
      );
      writer.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
           VALUES ('I1', 1, 'Issue 1', 'body', 'todo', 1, 'root', NULL, ?, ?, '{}')`,
        )
        .run(now, now);
      for (let i = 1; i <= 220; i += 1) {
        insMsg.run(`lnote${i}`, `Note ${i}`, now + i, JSON.stringify({ issue: 'I1', content: `Content ${i}` }));
      }
    });

    const detail = ro.getIssueDetail('I1') as { notes?: unknown[] };
    assert.ok(Array.isArray(detail.notes));
    assert.ok(detail.notes.length <= 200);
  });

  it('P1-2: idx_sync_actions_entity_seq indexes sync_actions(entity_type, seq) with no SCAN sync_actions', () => {
    const indexes = writer.raw
      .prepare(`PRAGMA index_list(sync_actions)`)
      .all() as Array<{ name: string }>;
    assert.ok(
      indexes.some((idx) => idx.name === 'idx_sync_actions_entity_seq'),
      'idx_sync_actions_entity_seq must exist on sync_actions',
    );

    const planMax = writer.raw
      .prepare(
        `EXPLAIN QUERY PLAN SELECT COALESCE(MAX(seq), 0) AS seq FROM sync_actions WHERE entity_type = 'message'`,
      )
      .all() as Array<{ detail: string }>;
    assert.ok(
      planMax.some((p) => p.detail.includes('idx_sync_actions_entity_seq')),
      `Expected idx_sync_actions_entity_seq in plan: ${JSON.stringify(planMax)}`,
    );

    const planSince = writer.raw
      .prepare(
        `EXPLAIN QUERY PLAN SELECT seq, entity_id FROM sync_actions WHERE entity_type = 'issue' AND seq > 10 ORDER BY seq ASC`,
      )
      .all() as Array<{ detail: string }>;
    assert.ok(
      planSince.some((p) => p.detail.includes('idx_sync_actions_entity_seq')),
      `Expected idx_sync_actions_entity_seq in plan: ${JSON.stringify(planSince)}`,
    );
  });

  it('P1-4a: FeedStore does not skip newest rows when >2000 messages_meta feed rows arrive between polls', () => {
    const now = 1_700_000_000_000;
    writer.inTransaction(() => {
      seedRoot(now);
      writer.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES ('m0', 'root', 't0', 'assistant', 'message', 'Initial report', NULL, 10, 0, ?, ?)`,
        )
        .run(now, JSON.stringify({ to: 'user', kind: 'report' }));
    });

    const f1 = ro.getFeed({ limit: 50 }) as { feed: Array<{ ref: string }> };
    assert.equal(f1.feed[f1.feed.length - 1]?.ref, 'm0');

    // Insert 2,050 matching feed rows in one batch (> LIMIT 2000)
    writer.inTransaction(() => {
      const ins = writer.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, 'root', 't1', 'assistant', 'message', ?, NULL, 10, 0, ?, ?)`,
      );
      const metaJson = JSON.stringify({ to: 'user', kind: 'report' });
      for (let i = 1; i <= 2050; i += 1) {
        ins.run(`m${i}`, `Report #${i}`, now + i, metaJson);
      }
    });

    const f2 = ro.getFeed({ limit: 50 }) as { feed: Array<{ ref: string }> };
    assert.equal(
      f2.feed[f2.feed.length - 1]?.ref,
      'm2050',
      'FeedStore must reload tail instead of skipping rows past LIMIT 2000',
    );
  });

  it('P1-4b: getDeliverableOrigin removes deleted/retired deliverables immediately without stale cache', () => {
    const now = 1_700_000_000_000;
    writer.inTransaction(() => {
      seedRoot(now);
      writer.raw
        .prepare(
          `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
           VALUES ('agent1', 'worker', 'W1', 'root', 'root', 'running', 'gemini-4-neon', '.', 1000, 0, ?)`,
        )
        .run(now);
      writer.raw
        .prepare(
          `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, removed_from_source)
           VALUES ('hist', 'msgA', 0, '~/deliver/old.md', 'old.md', 'md', 'link', 'msgA', 'agent1', ?, 0, 'Draft', 0)`,
        )
        .run(now + 100);
    });

    assert.ok(ro.getDeliverableOrigin('mac:~/deliver/old.md').origin);

    // P1-4b: Delete msgA and insert msgB (row count unchanged = 1!)
    writer.inTransaction(() => {
      writer.raw.prepare(`DELETE FROM deliverables WHERE source_kind = 'hist' AND source_id = 'msgA'`).run();
      writer.raw
        .prepare(
          `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, removed_from_source)
           VALUES ('hist', 'msgB', 0, '~/deliver/new.md', 'new.md', 'md', 'link', 'msgB', 'agent1', ?, 0, 'New', 0)`,
        )
        .run(now + 301);
    });

    assert.equal(ro.getDeliverableOrigin('mac:~/deliver/old.md').origin, undefined, 'deleted message deliverable must be removed');
    assert.ok(ro.getDeliverableOrigin('mac:~/deliver/new.md').origin, 'new message deliverable must be present');
  });
});
