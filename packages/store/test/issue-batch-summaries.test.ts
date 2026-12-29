import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import {
  IssuesReadOnlyQueries,
  MAX_BATCH_ISSUE_SUMMARY_IDS,
  ReadOnlyStoreContext,
} from '../src/index.ts';
import { useTempDirs } from './helpers/tmp.ts';

const { makeTempDir } = useTempDirs('leaf-issue-batch-summaries-');

function countPreparedExecutions(db: ReadOnlyStoreContext['db'], fn: () => void): number {
  let executions = 0;
  const origPrepare = db.prepare.bind(db);
  const origExec = db.exec.bind(db);
  db.prepare = ((sql: string) => {
    const stmt = origPrepare(sql);
    const origGet = stmt.get.bind(stmt);
    const origAll = stmt.all.bind(stmt);
    stmt.get = ((...args: unknown[]) => {
      executions += 1;
      return origGet(...(args as never[]));
    }) as typeof stmt.get;
    stmt.all = ((...args: unknown[]) => {
      executions += 1;
      return origAll(...(args as never[]));
    }) as typeof stmt.all;
    return stmt;
  }) as typeof db.prepare;
  db.exec = ((sql: string) => {
    executions += 1;
    return origExec(sql);
  }) as typeof db.exec;
  try {
    fn();
  } finally {
    db.prepare = origPrepare;
    db.exec = origExec;
  }
  return executions;
}

describe('IssuesReadOnlyQueries.listIssuesByIds batch lightweight summaries', () => {
  it('fetches 20 starred closed summaries in one batched projection without full body duplication', (t: TestContext) => {
    const dir = makeTempDir('batch-20-');
    const dbPath = path.join(dir, 'state.db');
    const writer = openKernelDb(dbPath);
    t.after(() => writer.close());

    const now = Date.now() - 10_000;
    const largeBody = `# Summary\n\n${'Detailed engineering analysis paragraph. '.repeat(100)}\n![[deliverables/I1/report.html]]`;
    assert.ok(largeBody.length > 3_500);

    writer.inTransaction(() => {
      writer.raw.prepare(
        `INSERT INTO actors (id, kind, name, status, budget_cents, spent_cents, updated_at)
         VALUES ('root', 'root', 'Master', 'idle', -1, 0, ?),
                ('w1', 'worker', 'WorkerOne', 'idle', -1, 0, ?)`,
      ).run(now, now);

      const insIssue = writer.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_by, created_at, updated_at, owner_exposed_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insState = writer.raw.prepare(
        `INSERT INTO owner_issue_state (issue_id, last_read_seq, last_read_at, manual_unread, starred, tab_seen_json, updated_at)
         VALUES (?, ?, ?, 0, ?, '{}', ?)`,
      );

      for (let i = 1; i <= 20; i += 1) {
        const id = `I${i}`;
        const ts = now + i * 100;
        insIssue.run(
          id,
          i,
          `Starred closed issue ${i}`,
          largeBody.replace('deliverables/I1/', `deliverables/${id}/`),
          'done',
          i % 4,
          i % 2 === 0 ? 'w1' : 'root',
          i > 10 ? 'I1' : null,
          'user',
          ts,
          ts + 50,
          ts,
          JSON.stringify({ result: `Finished item ${i}` }),
        );
        insState.run(id, i * 10, ts + 40, 1, ts + 40);
      }

      // Internal unexposed open & closed issues for visibility checks
      insIssue.run('I21', 21, 'Internal unexposed open', 'secret internal body', 'doing', 1, 'w1', null, 'root', now + 3000, now + 3050, null, '{}');
      insIssue.run('I22', 22, 'Internal unexposed done', 'secret internal done', 'done', 2, 'w1', null, 'root', now + 3100, now + 3150, null, '{}');
      insIssue.run('I23', 23, 'Owner open request issue', 'needs owner call', 'doing', 1, 'root', null, 'user', now + 3200, now + 3250, now + 3200, '{}');

      writer.raw.prepare(
        `INSERT INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES ('I2', 'I21', ?)`,
      ).run(now);
      writer.raw.prepare(
        `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at)
         VALUES (1, 'I23', 1, 'root', 'Choose path A or B', ?)`,
      ).run(now + 3210);
      writer.raw.exec(
        `INSERT OR REPLACE INTO issues_fts_v2 (rowid, id, title, body)
         SELECT rowid, id, title, body FROM issues`,
      );
    });

    const ctx = new ReadOnlyStoreContext({ dbPath, tracesDir: dir, excludeClosedFromUnread: true });
    t.after(() => ctx.close());
    const queries = new IssuesReadOnlyQueries(ctx);

    const requestedIds = Array.from({ length: 20 }, (_, i) => `I${20 - i}`);
    let batchResult!: ReturnType<IssuesReadOnlyQueries['listIssuesByIds']>;
    const batchSqlCount = countPreparedExecutions(ctx.db, () => {
      batchResult = queries.listIssuesByIds({ ids: requestedIds });
    });

    assert.equal(batchResult.issues.length, 20);
    assert.equal(batchResult.total, 20);
    assert.equal(batchResult.more, false);
    assert.equal(batchResult.next, null);
    assert.equal(batchResult.cursor, null);
    assert.deepEqual(batchResult.counts, { open: 2, closed: 21 });
    // Preserves requested ID order when no explicit sort is given
    assert.deepEqual(
      batchResult.issues.map((it) => it.id),
      requestedIds,
    );
    // Zero full body returned by default
    for (const item of batchResult.issues) {
      assert.equal(item.body, undefined);
      assert.equal(item.starred, true);
      assert.equal(item.state, 'closed');
    }
    const i2 = batchResult.issues.find((it) => it.id === 'I2')!;
    assert.deepEqual(i2.blockedBy, ['I21']);

    // Compare against 20 individual getIssueDetail calls
    const detailSqlCount = countPreparedExecutions(ctx.db, () => {
      for (const id of requestedIds) {
        const d = queries.getIssueDetail(id, { repliesMode: 'none' });
        assert.ok(d);
      }
    });

    assert.ok(
      batchSqlCount <= 16,
      `Expected <= 16 SQLite statements for 20-issue batch summary, got ${batchSqlCount}`,
    );
    assert.ok(
      detailSqlCount >= batchSqlCount * 5,
      `Expected batch SQL count (${batchSqlCount}) to be >5x lower than 20 individual details (${detailSqlCount})`,
    );

    // Payload size check: batch lightweight summaries must be dramatically smaller than 20 details
    const batchJsonBytes = Buffer.byteLength(JSON.stringify(batchResult));
    assert.ok(batchJsonBytes < 25_000, `Expected lightweight 20-item batch < 25 KB, got ${batchJsonBytes} bytes`);

    // Parity with listIssues visibility/scope filters
    const handledBatch = queries.listIssuesByIds({
      ids: ['I1', 'I21', 'I22', 'I23'],
      state: 'handled',
    });
    const handledList = queries.listIssues({ state: 'handled', limit: 100 });
    const handledListIds = new Set(handledList.issues.map((it) => it.id));
    assert.deepEqual(
      handledBatch.issues.map((it) => it.id),
      ['I1', 'I21', 'I22', 'I23'].filter((id) => handledListIds.has(id)),
    );
    assert.deepEqual(handledBatch.issues.map((it) => it.id), ['I1']);

    // Open vs closed vs status vs assignee vs parent vs q vs sort vs numeric fallback
    assert.deepEqual(
      queries.listIssuesByIds({ ids: ['I1', 'I21', 'I23'], state: 'open' }).issues.map((it) => it.id),
      ['I21', 'I23'],
    );
    assert.deepEqual(
      queries.listIssuesByIds({ ids: ['I1', 'I21', 'I23'], status: 'doing' }).issues.map((it) => it.id),
      ['I21', 'I23'],
    );
    assert.deepEqual(
      queries.listIssuesByIds({ ids: ['I1', 'I2', 'I3'], status: 'bogus' }).issues,
      [],
    );
    assert.deepEqual(
      queries.listIssuesByIds({ ids: ['I1', 'I2', 'I3', 'I4'], assignee: 'w1' }).issues.map((it) => it.id),
      ['I2', 'I4'],
    );
    assert.deepEqual(
      queries.listIssuesByIds({ ids: ['I1', 'I11', 'I12'], parent: 'I1' }).issues.map((it) => it.id),
      ['I11', 'I12'],
    );
    assert.deepEqual(
      queries.listIssuesByIds({ ids: ['I1', 'I2', 'I23'], q: 'owner call' }).issues.map((it) => it.id),
      ['I23'],
    );
    assert.deepEqual(
      queries.listIssuesByIds({ ids: ['I1', 'I5', 'I3'], sort: 'updated' }).issues.map((it) => it.id),
      ['I5', 'I3', 'I1'],
    );
    assert.deepEqual(
      queries.listIssuesByIds({ ids: ['2', 'i1', 'I9999'] }).issues.map((it) => it.id),
      ['I2', 'I1'],
    );
    const withBody = queries.listIssuesByIds({ ids: ['I1'], includeBody: true });
    assert.equal(typeof withBody.issues[0]?.body, 'string');
    assert.ok((withBody.issues[0]?.body?.length ?? 0) > 3_500);

    // Caps at MAX_BATCH_ISSUE_SUMMARY_IDS even if caller passes more directly to store
    const oversized = Array.from({ length: MAX_BATCH_ISSUE_SUMMARY_IDS + 20 }, (_, i) => `I${i + 1}`);
    const capped = queries.listIssuesByIds({ ids: oversized });
    assert.ok(capped.issues.length <= MAX_BATCH_ISSUE_SUMMARY_IDS);
  });
});
