import assert from 'node:assert/strict';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import {
  clearHumanArtifactsProjectionCache,
  getHumanArtifactsFreshnessToken,
  queryHumanEmbeddedArtifacts,
} from '../src/gateway-human-artifacts-ro.ts';
import { ReadOnlyStoreContext } from '../src/index.ts';
import { useTempDirs } from './helpers/tmp.ts';

const { makeTempDir } = useTempDirs('leaf-artifacts-page-cache-');

describe('queryHumanEmbeddedArtifacts resumable pagination cache & corpus parity', () => {
  it('matches cold uncached results across 2,000 issues (10 pages), speeds up paging dramatically, and invalidates instantly on writes', (t) => {
    const dir = makeTempDir('corpus-2k-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const writer = openKernelDb(dbPath);
    const ro = new ReadOnlyStoreContext({ dbPath, tracesDir });

    t.after(() => {
      ro.close();
      writer.close();
    });

    const now = 1_750_000_000_000;
    const filler = 'Detailed executive rollout summary and review notes for stakeholders. '.repeat(55);
    const totalIssues = 2_000;
    const openCount = 40;

    writer.inTransaction(() => {
      writer.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Coordinator', 'idle', ?)`)
        .run(now);
      const insertIssue = writer.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, owner_exposed_at, meta)
         VALUES (?, ?, ?, ?, ?, 2, 'root', ?, ?, ?, '{}')`,
      );
      const insertDeliv = writer.raw.prepare(
        `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
         VALUES ('issue', ?, 0, ?, ?, 'html', 'embed', ?, 'root', ?, 0, ?, ?, 0)`,
      );

      for (let i = 1; i <= totalIssues; i += 1) {
        const id = `I${i}`;
        const isOpen = i <= openCount;
        const status = isOpen ? 'doing' : 'done';
        const ts = now + i * 100;
        const filePath = `deliverables/batch/report-${i}.html`;
        const alias = `Report #${i}`;
        // Embed both explicit alias and body filler (~3.8 KB each)
        const body = `${filler}\n\n![[${filePath}|${alias}]]\n`;
        insertIssue.run(id, i, `Issue ${i}`, body, status, ts, ts, ts);
        insertDeliv.run(id, filePath, `report-${i}.html`, `body:${id}`, ts, `Issue ${i}`, ts);
      }

      // Cross-page closed-slot replacement edge case:
      // I2000 (closed, newest) and I5 (open, older) both reference deliverables/batch/shared-slot.html
      const sharedPath = 'deliverables/batch/shared-slot.html';
      writer.raw
        .prepare(`UPDATE issues SET body = body || '\n![[${sharedPath}|Closed Shared]]\n' WHERE id = 'I2000'`)
        .run();
      writer.raw
        .prepare(`UPDATE issues SET body = body || '\n![[${sharedPath}|Open Shared Winner]]\n' WHERE id = 'I5'`)
        .run();

      // Open request spanning multiple artifacts owned by the same active issue (I5) across pages
      writer.raw
        .prepare(
          `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at)
           VALUES (1001, 'I5', 1, 'root', 'Pick option', ?)`,
        )
        .run(now + 10);
    });

    const pageSize = 200;
    const totalPages = 10;

    // 1. Cold uncached reference pass (clearing cache before each page to reproduce uncached full scans)
    const coldPages: ReturnType<typeof queryHumanEmbeddedArtifacts>[] = [];
    const coldTimesMs: number[] = [];
    for (let page = 0; page < totalPages; page += 1) {
      clearHumanArtifactsProjectionCache(ro.db);
      const t0 = performance.now();
      const items = queryHumanEmbeddedArtifacts(ro, {
        offset: page * pageSize,
        limit: pageSize,
        lookahead: true,
        nowMs: now + 500_000,
      });
      coldTimesMs.push(performance.now() - t0);
      coldPages.push(items);
    }

    // 2. Warm resumable pagination pass (cold page 1, resumable pages 2..10)
    clearHumanArtifactsProjectionCache(ro.db);
    const warmPages: ReturnType<typeof queryHumanEmbeddedArtifacts>[] = [];
    const warmTimesMs: number[] = [];
    for (let page = 0; page < totalPages; page += 1) {
      const t0 = performance.now();
      const items = queryHumanEmbeddedArtifacts(ro, {
        offset: page * pageSize,
        limit: pageSize,
        lookahead: true,
        nowMs: now + 500_000,
      });
      warmTimesMs.push(performance.now() - t0);
      warmPages.push(items);
    }

    // Exact item-for-item parity across all 10 pages
    for (let page = 0; page < totalPages; page += 1) {
      assert.deepEqual(warmPages[page], coldPages[page], `page ${page + 1} must match uncached reference exactly`);
    }

    // Verify closed-slot replacement by older open issue I5 on Page 1 AND openRequestCount preserved on BOTH Page 1 (shared-slot) and Page 10 (report-5)
    const page1Shared = warmPages[0]!.find((it) => it.path.endsWith('shared-slot.html'));
    assert.ok(page1Shared, 'shared-slot.html must appear on page 1');
    assert.equal(page1Shared.issueId, 'I5', 'older open issue must replace closed issue in page 1 slot');
    assert.equal(page1Shared.label, 'Open Shared Winner');
    assert.equal(page1Shared.openRequestCount, 1);

    const allWarmItems = warmPages.flatMap((p) => p.slice(0, pageSize));
    const report5 = allWarmItems.find((it) => it.path.endsWith('report-5.html'));
    assert.ok(report5, 'report-5.html must appear on later page');
    assert.equal(report5.issueId, 'I5');
    assert.equal(report5.openRequestCount, 1, 'openRequestCount must also hydrate on later pages for the same active issue');

    // Verify significant speedup on pages 2..10
    const coldTailMs = coldTimesMs.slice(1).reduce((a, b) => a + b, 0);
    const warmTailMs = warmTimesMs.slice(1).reduce((a, b) => a + b, 0);
    t.diagnostic(
      `2k corpus 10 pages: cold total=${coldTimesMs.reduce((a, b) => a + b, 0).toFixed(1)}ms (p2..10=${coldTailMs.toFixed(1)}ms) vs resumable total=${warmTimesMs.reduce((a, b) => a + b, 0).toFixed(1)}ms (p1=${warmTimesMs[0]!.toFixed(1)}ms, p2..10=${warmTailMs.toFixed(1)}ms)`,
    );
    assert.ok(
      warmTailMs < coldTailMs * 0.35,
      `expected pages 2..10 to be at least ~3x faster (warm=${warmTailMs.toFixed(1)}ms vs cold=${coldTailMs.toFixed(1)}ms)`,
    );

    // 3. Caller mutation isolation: mutating a returned item must not corrupt cached pages
    warmPages[0]![0]!.label = 'MUTATED_BY_CALLER';
    const reReadPage1 = queryHumanEmbeddedArtifacts(ro, {
      offset: 0,
      limit: pageSize,
      lookahead: true,
      nowMs: now + 500_000,
    });
    assert.notEqual(reReadPage1[0]!.label, 'MUTATED_BY_CALLER');

    // 4. Instant invalidation when a deliverable is retired or a new issue/comment/scheduled reply arrives
    writer.inTransaction(() => {
      writer.raw
        .prepare(`UPDATE deliverables SET removed_from_source = 1 WHERE source_kind = 'issue' AND source_id = 'I2000'`)
        .run();
      writer.raw
        .prepare(`UPDATE issues SET body = 'retired body without embeds', updated_at = ? WHERE id = 'I2000'`)
        .run(now + 600_000);
    });
    const afterRetire = queryHumanEmbeddedArtifacts(ro, {
      offset: 0,
      limit: 10,
      nowMs: now + 600_000,
    });
    assert.equal(
      afterRetire.some((it) => it.path.endsWith('report-2000.html')),
      false,
      'retired deliverable must disappear immediately on next read',
    );

    // Scheduled inbox reply with future deliver_at must become visible as soon as nowMs crosses deliver_at
    const futureDeliverAt = now + 900_000;
    writer.inTransaction(() => {
      writer.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, created_at, deliver_at)
           VALUES ('user', 'root', 'issue_say', 'I1', ?, ?, ?)`,
        )
        .run(JSON.stringify({ text: '![[deliverables/batch/scheduled-reply.html|Scheduled Digest]]' }), now + 700_000, futureDeliverAt);
    });
    const beforeDue = queryHumanEmbeddedArtifacts(ro, { offset: 0, limit: 20, nowMs: futureDeliverAt - 1 });
    assert.equal(beforeDue.some((it) => it.path.endsWith('scheduled-reply.html')), false);
    const atDue = queryHumanEmbeddedArtifacts(ro, { offset: 0, limit: 20, nowMs: futureDeliverAt });
    assert.equal(atDue.some((it) => it.path.endsWith('scheduled-reply.html')), true);
  });

  it('keeps the newest body hits and reuses the exposed corpus across unrelated message appends', t => {
    const dir = makeTempDir('artifact-freshness-');
    const dbPath = path.join(dir, 'state.db');
    const writer = openKernelDb(dbPath);
    const ro = new ReadOnlyStoreContext({ dbPath, tracesDir: dir });
    t.after(() => {
      ro.close();
      writer.close();
    });

    const now = 1_760_000_000_000;
    const issue = writer.raw.prepare(`INSERT INTO issues
      (id, num, title, body, status, priority, created_at, updated_at, owner_exposed_at)
      VALUES (?, ?, ?, ?, 'doing', 1, ?, ?, ?)`);
    const report = writer.raw.prepare(`INSERT INTO deliverables
      (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at)
      VALUES ('issue', ?, 0, ?, ?, 'html', 'embed', ?, 'root', ?)`);
    const fts = writer.raw.prepare(`INSERT INTO deliverables_fts_v3(rowid, title, ref_or_path, issue_id, body)
      VALUES (?, '', ?, ?, 'release drill')`);
    const seed = (first: number, last: number) => writer.inTransaction(() => {
      for (let i = first; i <= last; i++) {
        const id = `I${i}`;
        const file = `report-${i}.html`;
        const link = `deliverables/reports/${file}`;
        issue.run(id, i, `Audit ${i}`, `![[${link}]]`, now + i, now + i, now + i);
        const row = report.run(id, link, file, `body:${id}`, now + i);
        fts.run(row.lastInsertRowid, link, id);
      }
    });
    seed(1, 1_500);
    const read = (offset = 0) => queryHumanEmbeddedArtifacts(ro, {
      q: 'release drill', nowMs: now + 10_000, limit: 500, offset,
    });
    const start = performance.now();
    const first = read();
    const cold = performance.now() - start;
    assert.equal(first[0]?.issueId, 'I1500');
    assert.equal(new Set([...first, ...read(500), ...read(1_000)].map(row => row.issueId)).size, 1_500);

    const token = getHumanArtifactsFreshnessToken(ro.db);
    const append = writer.raw.prepare(`INSERT INTO messages_meta (id, actor_id, kind, role, created_at)
      VALUES (?, 'worker', 'assistant', 'assistant', ?)`);
    const samples: number[] = [];
    for (let i = 0; i < 7; i++) {
      append.run(`message-${i}`, now + i);
      const before = performance.now();
      const hot = read();
      samples.push(performance.now() - before);
      assert.equal(getHumanArtifactsFreshnessToken(ro.db), token);
      assert.deepStrictEqual(hot, first);
    }
    const median = samples.sort((a, b) => a - b)[3]!;
    t.diagnostic(`1500 artifacts cold ${cold.toFixed(2)}ms, after message median ${median.toFixed(2)}ms`);
    assert.ok(median < 1, `cached projection took ${median}ms`);

    // Even below the maximum timestamps and without changing title length.
    writer.inTransaction(() => {
      writer.raw.exec("UPDATE issues SET title = 'Final 1499' WHERE id = 'I1499'");
      writer.appendSyncAction('issue', 'I1499', 'upsert', {}, now + 2_000);
      append.run('concurrent', now);
    });
    assert.equal(read()[1]?.issueTitle, 'Final 1499');
    writer.raw.exec("UPDATE issues SET owner_exposed_at = NULL WHERE id = 'I1499'");
    assert.ok(!read().some(r => r.issueId === 'I1499'));
    writer.raw.exec("UPDATE issues SET owner_exposed_at = 1 WHERE id = 'I1499'");
    assert.equal(read()[1]?.issueId, 'I1499');
    writer.raw.exec("UPDATE deliverables SET removed_from_source = 1 WHERE source_id = 'I1499'");
    assert.ok(!read().some(r => r.issueId === 'I1499'));

    // Cross the larger FTS cap as well. Ascending order would still fail.
    seed(1_501, 2_100);
    assert.equal(read()[0]?.issueId, 'I2100');
  });

  it('queries deliverables_fts_v3 for full-body & multi-word recall while enforcing Owner exposure boundaries', (t) => {
    const dir = makeTempDir('fts-artifacts-q-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const writer = openKernelDb(dbPath);
    const ro = new ReadOnlyStoreContext({ dbPath, tracesDir });

    t.after(() => {
      ro.close();
      writer.close();
    });

    const now = 1_760_000_000_000;
    writer.inTransaction(() => {
      writer.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Coordinator', 'idle', ?)`)
        .run(now);
      const insIssue = writer.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, owner_exposed_at, meta)
         VALUES (?, ?, ?, ?, 'doing', 1, 'root', ?, ?, ?, '{}')`,
      );
      const insDeliv = writer.raw.prepare(
        `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, from_actor, message_id, at, title, removed_from_source, human_exposed_at)
         VALUES ('issue', ?, 0, ?, ?, 'html', 'embed', 'root', ?, ?, ?, 0, ?)`,
      );
      const insFts = writer.raw.prepare(
        `INSERT INTO deliverables_fts_v3 (rowid, title, ref_or_path, issue_id, body)
         VALUES (?, ?, ?, ?, ?)`,
      );

      // Exposed issue with body-only English & CJK keywords in deliverables_fts_v3
      insIssue.run('I501', 501, 'Performance Audit', '![[deliverables/I501/report.html]]', now, now + 10, now);
      const r1 = insDeliv.run('I501', 'deliverables/I501/report.html', 'report.html', 'I501', now + 10, 'Performance Audit', now);
      insFts.run(
        Number(r1.lastInsertRowid),
        'Performance Audit',
        'report.html deliverables/I501/report.html root',
        'I501',
        'quantum_recall_token verifyActorWorktree owner_exposed_at 端 到 端 检 索 结 论\nverify Actor Worktree',
      );

      // Unexposed internal issue with a secret body keyword (MUST NOT leak!)
      insIssue.run('I502', 502, 'Internal Scratch', '![[deliverables/I502/internal.html]]', now, now + 20, null);
      const r2 = insDeliv.run('I502', 'deliverables/I502/internal.html', 'internal.html', 'I502', now + 20, 'Internal Scratch', null);
      insFts.run(
        Number(r2.lastInsertRowid),
        'Internal Scratch',
        'internal.html deliverables/I502/internal.html root',
        'I502',
        'internal_unexposed_secret_keyword quantum_recall_token',
      );

      // Exposed issue with metadata only (no FTS row) to verify multi-word metadata fallback
      insIssue.run('I503', 503, 'Alpha Telemetry Rollout Checklist', '![[deliverables/I503/checklist.md]]', now, now + 30, now);
    });

    // 1. Body-only keyword hit via deliverables_fts_v3 (and unexposed I502 excluded!)
    const bodyHits = queryHumanEmbeddedArtifacts(ro, { q: 'quantum_recall_token', nowMs: now + 100 });
    assert.deepEqual(bodyHits.map((it) => it.issueId), ['I501']);

    // 2. Symmetric camelCase query hitting snake_case body token
    const camelHits = queryHumanEmbeddedArtifacts(ro, { q: 'ownerExposedAt', nowMs: now + 100 });
    assert.deepEqual(camelHits.map((it) => it.issueId), ['I501']);

    // 3. Multi-word cross-field (issueId + body keyword) hit
    const multiCross = queryHumanEmbeddedArtifacts(ro, { q: 'I501 检索结论', nowMs: now + 100 });
    assert.deepEqual(multiCross.map((it) => it.issueId), ['I501']);

    // 4. Unexposed internal deliverable MUST return 0 hits even when FTS matches
    const leaked = queryHumanEmbeddedArtifacts(ro, { q: 'internal_unexposed_secret_keyword', nowMs: now + 100 });
    assert.equal(leaked.length, 0);

    // 5. Non-adjacent multi-word metadata fallback when no FTS entry exists
    const metaFallback = queryHumanEmbeddedArtifacts(ro, { q: 'Alpha Checklist', nowMs: now + 100 });
    assert.deepEqual(metaFallback.map((it) => it.issueId), ['I503']);
  });

  it('decouples base corpus cache from ?q=/format/kind/status keystrokes (<5ms warm reuse), matches cold results 100%, and invalidates immediately on mutations', (t) => {
    const dir = makeTempDir('base-corpus-decoupled-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const writer = openKernelDb(dbPath);
    const ro = new ReadOnlyStoreContext({ dbPath, tracesDir });

    t.after(() => {
      ro.close();
      writer.close();
    });

    const now = 1_765_000_000_000;
    const filler = 'Cross-team launch readiness checklist and technical metrics analysis. '.repeat(40);
    const totalIssues = 2_000;

    writer.inTransaction(() => {
      writer.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Coordinator', 'idle', ?)`)
        .run(now);
      const insIssue = writer.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, owner_exposed_at, meta)
         VALUES (?, ?, ?, ?, ?, 2, 'root', ?, ?, ?, '{}')`,
      );
      const insDeliv = writer.raw.prepare(
        `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
         VALUES ('issue', ?, 0, ?, ?, ?, 'embed', ?, 'root', ?, 0, ?, ?, 0)`,
      );
      const insFts = writer.raw.prepare(
        `INSERT INTO deliverables_fts_v3 (rowid, title, ref_or_path, issue_id, body)
         VALUES (?, ?, ?, ?, ?)`,
      );

      for (let i = 1; i <= totalIssues; i += 1) {
        const id = `I${i}`;
        const isHtml = i % 3 !== 0;
        const ext = isHtml ? 'html' : 'md';
        const fmt = isHtml ? 'html' : 'md';
        const status = i <= 30 ? 'doing' : 'done';
        const ts = now + i * 100;
        const filePath = `deliverables/lib/doc-${i}.${ext}`;
        const labelPrefix = i % 50 === 0 ? 'abc_launch_brief' : i % 25 === 0 ? 'ab_review_notes' : 'alpha_digest';
        const body = `${filler}\n\n![[${filePath}|${labelPrefix}-${i}]]\n`;
        insIssue.run(id, i, `${labelPrefix} Issue ${i}`, body, status, ts, ts, ts);
        const r = insDeliv.run(id, filePath, `doc-${i}.${ext}`, fmt, `body:${id}`, ts, `${labelPrefix} Issue ${i}`, ts);
        if (i === 1777) {
          insFts.run(
            Number(r.lastInsertRowid),
            `${labelPrefix} Issue ${i}`,
            `doc-${i}.${ext} ${filePath} root`,
            id,
            'deep_body_fts_recall_marker latency_p99_verified',
          );
        }
      }

      // Unexposed internal issue with matching keyword (must stay hidden until exposed)
      insIssue.run(
        'I9999',
        9999,
        'abc_launch_brief Hidden Draft',
        '![[deliverables/lib/hidden-draft.html|abc_hidden_draft]]',
        'doing',
        now + 900_000,
        now + 900_000,
        null,
      );
      insDeliv.run(
        'I9999',
        'deliverables/lib/hidden-draft.html',
        'hidden-draft.html',
        'html',
        'body:I9999',
        now + 900_000,
        'abc_launch_brief Hidden Draft',
        null,
      );

      // Pending owner request on an active issue
      writer.raw
        .prepare(
          `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at)
           VALUES (2001, 'I10', 1, 'root', 'Confirm rollout', ?)`,
        )
        .run(now + 10);
    });

    const queryNow = now + 1_000_000;
    const queries = [
      { q: 'a', limit: 50, nowMs: queryNow },
      { q: 'ab', limit: 50, nowMs: queryNow },
      { q: 'abc', limit: 50, nowMs: queryNow },
      { format: 'html', limit: 50, nowMs: queryNow },
      { kind: 'md', limit: 50, nowMs: queryNow },
      { q: 'abc', format: 'html', limit: 50, nowMs: queryNow },
      { q: 'deep_body_fts_recall_marker', limit: 50, nowMs: queryNow },
      { status: 'pending', limit: 50, nowMs: queryNow },
      { status: 'closed', format: 'html', limit: 50, nowMs: queryNow },
    ] as const;

    // 1. Cold uncached reference for every query
    const coldResults: ReturnType<typeof queryHumanEmbeddedArtifacts>[] = [];
    const coldTimesMs: number[] = [];
    for (const q of queries) {
      clearHumanArtifactsProjectionCache(ro.db);
      const t0 = performance.now();
      coldResults.push(queryHumanEmbeddedArtifacts(ro, q));
      coldTimesMs.push(performance.now() - t0);
    }

    // 2. Warm base corpus once via full initial scan, then execute sequential keystrokes & format toggles
    clearHumanArtifactsProjectionCache(ro.db);
    // Prime base corpus with first search keystroke (`?q=a`)
    const primeStart = performance.now();
    const firstWarm = queryHumanEmbeddedArtifacts(ro, queries[0]!);
    const primeMs = performance.now() - primeStart;
    assert.deepEqual(firstWarm, coldResults[0]);

    // Exhaust base extraction via a selective query, then measure steady-state keystrokes + format toggles
    const steadyWarmTimesMs: number[] = [];
    for (let i = 1; i < queries.length; i += 1) {
      const t0 = performance.now();
      const warm = queryHumanEmbeddedArtifacts(ro, queries[i]!);
      const elapsed = performance.now() - t0;
      steadyWarmTimesMs.push(elapsed);
      assert.deepEqual(warm, coldResults[i], `warm query #${i} (${JSON.stringify(queries[i])}) must match cold reference 100%`);
    }

    // Re-measure sequential typing (?q=a -> ?q=ab -> ?q=abc -> ?format=html) with fresh unique needles hitting cached base corpus
    const keystrokeQueries = [
      { q: 'ab_review', limit: 50, nowMs: queryNow },
      { q: 'abc_launch', limit: 50, nowMs: queryNow },
      { q: 'abc_launch_brief', limit: 50, nowMs: queryNow },
      { q: 'abc_launch_brief', format: 'html', limit: 50, nowMs: queryNow },
    ] as const;
    const keystrokeTimesMs: number[] = [];
    for (const kq of keystrokeQueries) {
      const cpuSamples: number[] = [];
      let lastWall = 0;
      let warm: ReturnType<typeof queryHumanEmbeddedArtifacts> = [];
      for (let sample = 0; sample < 3; sample += 1) {
        const t0 = performance.now();
        const c0 = process.cpuUsage();
        warm = queryHumanEmbeddedArtifacts(ro, kq);
        const cpu = process.cpuUsage(c0);
        cpuSamples.push((cpu.user + cpu.system) / 1000);
        lastWall = performance.now() - t0;
      }
      cpuSamples.sort((a, b) => a - b);
      const medianCpuMs = cpuSamples[1]!;
      keystrokeTimesMs.push(lastWall);
      assert.ok(warm.length > 0, `expected hits for ${JSON.stringify(kq)}`);
      assert.ok(
        medianCpuMs < 5,
        `expected warm base-corpus reuse < 5ms for ${JSON.stringify(kq)}, got medianCpu=${medianCpuMs.toFixed(2)}ms samples=[${cpuSamples.map((n) => n.toFixed(2)).join(', ')}]ms`,
      );
    }

    const avgColdMs = coldTimesMs.reduce((a, b) => a + b, 0) / coldTimesMs.length;
    const maxKeystrokeMs = Math.max(...keystrokeTimesMs);
    t.diagnostic(
      `2k corpus decoupled cache: avg cold=${avgColdMs.toFixed(2)}ms, prime=${primeMs.toFixed(2)}ms, warm keystrokes=[${keystrokeTimesMs.map((n) => n.toFixed(2)).join(', ')}]ms (max=${maxKeystrokeMs.toFixed(2)}ms)`,
    );

    // 3. Immediate invalidation on Owner exposure change
    assert.equal(
      queryHumanEmbeddedArtifacts(ro, { q: 'abc_hidden_draft', nowMs: queryNow }).length,
      0,
      'unexposed issue must remain hidden',
    );
    writer.inTransaction(() => {
      writer.raw
        .prepare(`UPDATE issues SET owner_exposed_at = ? WHERE id = 'I9999'`)
        .run(queryNow + 10);
    });
    const afterExpose = queryHumanEmbeddedArtifacts(ro, { q: 'abc_hidden_draft', format: 'html', nowMs: queryNow + 20 });
    assert.deepEqual(afterExpose.map((it) => it.issueId), ['I9999']);

    // 4. Immediate invalidation on new issue_say reply with deliverable embed
    writer.inTransaction(() => {
      writer.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, created_at, deliver_at)
           VALUES ('user', 'root', 'issue_say', 'I1', ?, ?, ?)`,
        )
        .run(
          JSON.stringify({ text: 'Fresh reply: ![[deliverables/lib/reply-hotfix.html|abc_reply_hotfix]]' }),
          queryNow + 30,
          queryNow + 30,
        );
    });
    const afterReply = queryHumanEmbeddedArtifacts(ro, { q: 'abc_reply_hotfix', format: 'html', nowMs: queryNow + 40 });
    assert.deepEqual(afterReply.map((it) => it.name), ['reply-hotfix.html']);

    // 5. Immediate invalidation on new issue + deliverable write
    writer.inTransaction(() => {
      writer.raw
        .prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, owner_exposed_at, meta)
           VALUES ('I10000', 10000, 'Brand New Report', '![[deliverables/lib/fresh-new.md|abc_fresh_new]]', 'doing', 1, 'root', ?, ?, ?, '{}')`,
        )
        .run(queryNow + 50, queryNow + 50, queryNow + 50);
    });
    const afterNewIssue = queryHumanEmbeddedArtifacts(ro, { q: 'abc_fresh_new', format: 'md', nowMs: queryNow + 60 });
    assert.deepEqual(afterNewIssue.map((it) => it.issueId), ['I10000']);
  });

  it('serves single-path lookups from warm projection/base-corpus cache with exact parity and instant write invalidation', (t) => {
    const dir = makeTempDir('single-path-cache-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const writer = openKernelDb(dbPath);
    const ro = new ReadOnlyStoreContext({ dbPath, tracesDir });

    t.after(() => {
      ro.close();
      writer.close();
    });

    const now = 1_770_000_000_000;
    writer.inTransaction(() => {
      writer.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Coordinator', 'idle', ?)`)
        .run(now);
      const insIssue = writer.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, created_at, updated_at, owner_exposed_at, meta)
         VALUES (?, ?, ?, ?, ?, 2, 'root', ?, ?, ?, '{}')`,
      );
      const insDeliv = writer.raw.prepare(
        `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title, human_exposed_at, removed_from_source)
         VALUES ('issue', ?, 0, ?, ?, 'html', 'embed', ?, 'root', ?, 0, ?, ?, 0)`,
      );

      for (let i = 1; i <= 1_000; i += 1) {
        const id = `I${i}`;
        const status = i <= 25 ? 'doing' : 'done';
        const ts = now + i * 100;
        const p = `deliverables/reports/doc-${i}.html`;
        insIssue.run(id, i, `Topic ${i}`, `![[${p}|Brief #${i}]]`, status, ts, ts, ts);
        insDeliv.run(id, p, `doc-${i}.html`, `body:${id}`, ts, `Topic ${i}`, ts);
      }
      // Shared path referenced by both newer closed issue and older open issue
      writer.raw
        .prepare(`UPDATE issues SET body = body || '\n![[deliverables/reports/shared.html|Closed Alias]]\n' WHERE id = 'I1000'`)
        .run();
      writer.raw
        .prepare(`UPDATE issues SET body = body || '\n![[deliverables/reports/shared.html|Open Winner Alias]]\n' WHERE id = 'I10'`)
        .run();
      writer.raw
        .prepare(
          `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at)
           VALUES (2001, 'I10', 1, 'root', 'Approve', ?)`,
        )
        .run(now + 10);
    });

    const queryNow = now + 200_000;

    // 1. Cold single-path baseline
    clearHumanArtifactsProjectionCache(ro.db);
    const coldDoc = queryHumanEmbeddedArtifacts(ro, {
      path: 'deliverables/reports/doc-500.html',
      limit: 1,
      lookahead: true,
      nowMs: queryNow,
    });
    const coldShared = queryHumanEmbeddedArtifacts(ro, {
      path: 'deliverables/reports/shared.html',
      limit: 1,
      lookahead: true,
      nowMs: queryNow,
    });
    const coldScoped = queryHumanEmbeddedArtifacts(ro, {
      path: 'deliverables/reports/shared.html',
      issueId: 'I1000',
      limit: 1,
      lookahead: true,
      nowMs: queryNow,
    });
    assert.equal(coldDoc[0]?.label, 'Brief #500');
    assert.equal(coldShared[0]?.issueId, 'I10');
    assert.equal(coldShared[0]?.label, 'Open Winner Alias');
    assert.equal(coldShared[0]?.openRequestCount, 1);
    assert.equal(coldScoped[0]?.issueId, 'I1000');
    assert.equal(coldScoped[0]?.label, 'Closed Alias');

    // 2. Warm library base corpus -> single-path lookups hit in-memory corpus with exact parity and sub-ms speed
    clearHumanArtifactsProjectionCache(ro.db);
    queryHumanEmbeddedArtifacts(ro, { q: 'Brief #1', limit: 50, nowMs: queryNow }); // finalizes base corpus
    const t0 = performance.now();
    const c0 = process.cpuUsage();
    const warmDoc = queryHumanEmbeddedArtifacts(ro, {
      path: 'deliverables/reports/doc-500.html',
      limit: 1,
      lookahead: true,
      nowMs: queryNow,
    });
    const warmShared = queryHumanEmbeddedArtifacts(ro, {
      path: 'deliverables/reports/shared.html',
      limit: 1,
      lookahead: true,
      nowMs: queryNow,
    });
    const warmScoped = queryHumanEmbeddedArtifacts(ro, {
      path: 'deliverables/reports/shared.html',
      issueId: 'I1000',
      limit: 1,
      lookahead: true,
      nowMs: queryNow,
    });
    const warmCpu = process.cpuUsage(c0);
    const warmCpuMs = (warmCpu.user + warmCpu.system) / 1000;
    const warmElapsedMs = performance.now() - t0;
    assert.deepEqual(warmDoc, coldDoc);
    assert.deepEqual(warmShared, coldShared);
    assert.deepEqual(warmScoped, coldScoped);
    assert.ok(warmCpuMs < 25, `expected warm base-corpus single-path lookups < 25ms, got cpu=${warmCpuMs.toFixed(2)}ms wall=${warmElapsedMs.toFixed(2)}ms`);

    // 2b. Repeat single-path lookups hit O(1) pathEntries cache (< 1ms)
    const tHit = performance.now();
    const cHit = process.cpuUsage();
    for (let k = 0; k < 5; k += 1) {
      assert.deepEqual(
        queryHumanEmbeddedArtifacts(ro, {
          path: 'deliverables/reports/doc-500.html',
          limit: 1,
          lookahead: true,
          nowMs: queryNow,
        }),
        coldDoc,
      );
    }
    const repeatHitCpu = process.cpuUsage(cHit);
    const repeatHitAvgCpuMs = (repeatHitCpu.user + repeatHitCpu.system) / 1000 / 5;
    const repeatHitAvgMs = (performance.now() - tHit) / 5;
    assert.ok(repeatHitAvgCpuMs < 2, `expected cached single-path hit < 2ms, got cpu=${repeatHitAvgCpuMs.toFixed(3)}ms wall=${repeatHitAvgMs.toFixed(3)}ms`);

    // 3. Offset > 0 and caller mutation isolation
    assert.deepEqual(
      queryHumanEmbeddedArtifacts(ro, { path: 'deliverables/reports/doc-500.html', offset: 1, limit: 1, nowMs: queryNow }),
      [],
    );
    warmDoc[0]!.label = 'MUTATED';
    const reRead = queryHumanEmbeddedArtifacts(ro, {
      path: 'deliverables/reports/doc-500.html',
      limit: 1,
      nowMs: queryNow,
    });
    assert.equal(reRead[0]?.label, 'Brief #500');

    // 4. Instant invalidation when alias/title changes in DB
    writer.inTransaction(() => {
      writer.raw
        .prepare(`UPDATE issues SET body = '![[deliverables/reports/doc-500.html|Updated Brief #500]]', updated_at = ? WHERE id = 'I500'`)
        .run(queryNow + 100);
    });
    const afterUpdate = queryHumanEmbeddedArtifacts(ro, {
      path: 'deliverables/reports/doc-500.html',
      limit: 1,
      nowMs: queryNow + 100,
    });
    assert.equal(afterUpdate[0]?.label, 'Updated Brief #500');
  });

  it('keeps artifacts freshness token stable across internal worker inbox traffic and turn_attempts commits while invalidating on Owner-visible or deliverable changes', (t) => {
    const dir = makeTempDir('freshness-stability-');
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const writer = openKernelDb(dbPath);
    const ro = new ReadOnlyStoreContext({ dbPath, tracesDir });
    const now = Date.now();
    t.after(() => {
      ro.close();
      writer.close();
    });

    writer.inTransaction(() => {
      writer.raw
        .prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', ?), ('w1', 'worker', 'Worker', 'running', ?)`)
        .run(now, now);
      writer.raw
        .prepare(`INSERT INTO issues (id, num, title, body, status, owner_exposed_at, created_at, updated_at) VALUES ('I1', 1, 'Spec', '![[deliverables/I1/spec.html]]', 'doing', ?, ?, ?)`)
        .run(now, now, now);
    });

    const baselineToken = getHumanArtifactsFreshnessToken(ro.db);

    // 1. Internal worker -> parent inbox inserts and drains must NOT invalidate artifacts token.
    writer.inTransaction(() => {
      for (let i = 0; i < 40; i++) {
        writer.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
             VALUES ('root', 'w1', 'message', ?, ?, ?)`,
          )
          .run(JSON.stringify({ text: `internal report ${i}` }), now + i, now + i);
      }
    });
    assert.equal(getHumanArtifactsFreshnessToken(ro.db), baselineToken, 'internal worker->parent inbox inserts must not invalidate artifacts');

    writer.inTransaction(() => {
      writer.raw.prepare(`UPDATE inbox SET drained_at = ? WHERE sender_id = 'w1'`).run(now + 100);
    });
    assert.equal(getHumanArtifactsFreshnessToken(ro.db), baselineToken, 'internal inbox drains must not invalidate artifacts');

    // 2. turn_attempts and turn_attempt_takes commits must NOT invalidate artifacts token.
    const internalSeq = (writer.raw.prepare(`SELECT MAX(seq) AS seq FROM inbox WHERE sender_id = 'w1'`).get() as { seq: number }).seq;
    writer.inTransaction(() => {
      writer.raw
        .prepare(
          `INSERT INTO turn_attempts (actor_id, attempt_id, turn_id, lease_epoch, status, started_at, updated_at)
           VALUES ('w1', 'att-1', 'turn-1', 1, 'running', ?, ?)`,
        )
        .run(now + 110, now + 110);
      writer.raw
        .prepare(
          `INSERT INTO turn_attempt_takes (actor_id, attempt_id, inbox_seq) VALUES ('w1', 'att-1', ?)`,
        )
        .run(internalSeq);
    });
    assert.equal(getHumanArtifactsFreshnessToken(ro.db), baselineToken, 'turn_attempts / turn_attempt_takes inserts must not invalidate artifacts');

    writer.inTransaction(() => {
      writer.raw
        .prepare(
          `UPDATE turn_attempts SET status = 'completed', settled_at = ?, updated_at = ? WHERE actor_id = 'w1' AND attempt_id = 'att-1'`,
        )
        .run(now + 120, now + 120);
      writer.raw.prepare(`DELETE FROM inbox WHERE sender_id = 'w1'`).run();
    });
    assert.equal(getHumanArtifactsFreshnessToken(ro.db), baselineToken, 'turn settlement and internal inbox prune must not invalidate artifacts');

    // 3. Owner-visible inbox message MUST invalidate immediately.
    writer.inTransaction(() => {
      writer.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
           VALUES ('user', 'root', 'message', ?, ?, ?)`,
        )
        .run(JSON.stringify({ text: '![[deliverables/I1/new.html]]' }), now + 200, now + 200);
    });
    const afterOwnerMsg = getHumanArtifactsFreshnessToken(ro.db);
    assert.notEqual(afterOwnerMsg, baselineToken, 'Owner-visible inbox message must invalidate artifacts token');

    // 4. Deliverables table insert MUST invalidate immediately.
    writer.inTransaction(() => {
      writer.raw
        .prepare(
          `INSERT INTO deliverables (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, human_exposed_at)
           VALUES ('issue', 'I1', 1, 'deliverables/I1/new.html', 'new.html', 'html', 'report', 'msg-1', 'root', ?, ?)`,
        )
        .run(now + 300, now + 300);
    });
    const afterDeliv = getHumanArtifactsFreshnessToken(ro.db);
    assert.notEqual(afterDeliv, afterOwnerMsg, 'deliverables insert must invalidate artifacts token');
  });
});
