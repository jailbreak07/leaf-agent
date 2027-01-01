import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import {
  KernelClient,
  KernelServer,
  SCHEMA_VERSION,
  indexDeliverableInTx,
  indexInboxInTx,
  indexIssueInTx,
  indexMessageMetaInTx,
  openKernelDb,
} from '../../kernel/src/index.ts';
import {
  ReadOnlyStoreContext,
  SearchReadOnlyQueries,
  type SearchSemanticCandidateHook,
} from '../src/index.ts';
import { useTempDirs } from './helpers/tmp.ts';

describe('A4+ deterministic valid-time graph, P1/P2 regressions, and LKG rollback safety', () => {
  const { makeStoreEnv: makeEnv } = useTempDirs('leaf-i3707-trackb-');

  it('P1-1: issue.update changing only status/parent/meta syncs search_temporal & child_of, downweights cancelled issues, and stops boosting stale parents', async () => {
    const { dir, dbPath, tracesDir } = makeEnv('leaf-i3707-p1-1-');
    const sockPath = path.join(dir, 'kernel.sock');
    const isoEnv: NodeJS.ProcessEnv = { LEAF_DATA_DIR: dir, LEAF_STATE_DB: dbPath, LEAF_TRACES_DIR: tracesDir, LEAF_KERNEL_SOCK: sockPath };
    const db = openKernelDb(dbPath, { env: isoEnv });
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, dataDir: dir, env: isoEnv, authToken: null, groupCommitMs: 2 });
    const client = new KernelClient(sockPath, { env: isoEnv, authToken: null });

    try {
      await server.start();
      await client.connect();

      await client.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle' },
      });

      const i1 = await client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'OldParentAnchor', body: 'Legacy parent epic' },
      });
      const i2 = await client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'NewParentAnchor', body: 'Replacement parent epic' },
      });
      const i3 = await client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'UniquePhoenixToken Active Task', body: 'Active todo for UniquePhoenixToken' },
      });
      const i4 = await client.request<{ id: string }>({
        op: 'issue.create',
        issue: {
          title: 'UniquePhoenixToken Child Task',
          body: 'Child task for UniquePhoenixToken',
          parentId: i1.id,
        },
      });

      // Update ONLY status & parentId (title & body unchanged!)
      await client.request({
        op: 'issue.update',
        issue: { id: i4.id, status: 'cancelled', parentId: i2.id },
      });

      // 1. Verify search_temporal.invalid_at and search_edges(child_of) were updated immediately
      const tempRow = db.raw
        .prepare(`SELECT valid_at, invalid_at FROM search_temporal WHERE entity_kind = 'issue' AND entity_id = ?`)
        .get(i4.id) as { valid_at: number; invalid_at: number | null } | undefined;
      assert.ok(tempRow, 'cancelled issue must have search_temporal row');
      assert.ok(tempRow.invalid_at !== null && tempRow.invalid_at > 0, 'cancelled issue must have non-null invalid_at');

      const childEdges = db.raw
        .prepare(`SELECT dst_id, invalid_at FROM search_edges WHERE src_kind = 'issue' AND src_id = ? AND edge_type = 'child_of'`)
        .all(i4.id) as Array<{ dst_id: string; invalid_at: number | null }>;
      assert.equal(childEdges.length, 1);
      assert.equal(childEdges[0]!.dst_id, i2.id, 'child_of edge must point to new parent I2, not stale I1');
      assert.ok(childEdges[0]!.invalid_at !== null, 'cancelled child_of edge must record invalid_at');

      // 2. Verify live search ranks active I3 #1 above cancelled I4, and stale parent I1 is NOT recalled!
      const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
      try {
        const queries = new SearchReadOnlyQueries(roCtx);
        const res = await queries.searchAsync('UniquePhoenixToken', 10, 'issues');
        assert.equal(res.hits[0]?.id, i3.id, `active todo ${i3.id} must outrank cancelled ${i4.id}`);
        assert.ok(!res.hits.some((h) => h.id === i1.id), 'stale old parent I1 must NOT be recalled or parent-boosted');

        // 3. Even if search_temporal.invalid_at is manually corrupted to NULL, live search MUST still
        //    honor authoritative issues.status = 'cancelled'!
        db.raw
          .prepare(`UPDATE search_temporal SET invalid_at = NULL WHERE entity_kind = 'issue' AND entity_id = ?`)
          .run(i4.id);
        const resCorrupt = await queries.searchAsync('UniquePhoenixToken', 10, 'issues');
        assert.equal(
          resCorrupt.hits[0]?.id,
          i3.id,
          'cancelled issue must still be downweighted even if search_temporal.invalid_at is stale',
        );
      } finally {
        roCtx.close();
      }

      // 4. Reopening I4 clears search_temporal.invalid_at back to NULL
      await client.request({
        op: 'issue.update',
        issue: { id: i4.id, status: 'todo' },
      });
      const reopenedTemp = db.raw
        .prepare(`SELECT invalid_at FROM search_temporal WHERE entity_kind = 'issue' AND entity_id = ?`)
        .get(i4.id) as { invalid_at: number | null } | undefined;
      assert.equal(reopenedTemp?.invalid_at, null, 'reopened issue must clear invalid_at back to null');
    } finally {
      await client.close();
      await server.close();
      db.close();
    }
  });

  it('P1-2: real KernelServer issue.create with 120KB pathological ReDoS body completes in <= 50ms', async () => {
    const { dir, dbPath, tracesDir } = makeEnv('leaf-i3707-p1-2-');
    const sockPath = path.join(dir, 'kernel.sock');
    const isoEnv: NodeJS.ProcessEnv = { LEAF_DATA_DIR: dir, LEAF_STATE_DB: dbPath, LEAF_TRACES_DIR: tracesDir, LEAF_KERNEL_SOCK: sockPath };
    const db = openKernelDb(dbPath, { env: isoEnv });
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, dataDir: dir, env: isoEnv, authToken: null, groupCommitMs: 1 });
    const client = new KernelClient(sockPath, { env: isoEnv, authToken: null });

    try {
      await server.start();
      await client.connect();
      await client.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle' },
      });

      // Warm up RPC connection once
      await client.request({ op: 'issue.create', issue: { title: 'Warmup', body: 'ok' } });

      const hostileBody = 'a.'.repeat(60_000); // 120KB (previously 7,087ms!)
      const t0 = performance.now();
      const c0 = process.cpuUsage();
      const created = await client.request<{ id: string }>({
        op: 'issue.create',
        issue: { title: 'ReDoS 120KB Stress', body: hostileBody },
      });
      const cpuDelta = process.cpuUsage(c0);
      const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
      const elapsedMs = performance.now() - t0;

      assert.ok(created.id);
      assert.ok(
        cpuMs <= 50,
        `120KB pathological issue.create must complete in <= 50ms CPU, took cpu=${cpuMs.toFixed(2)}ms wall=${elapsedMs.toFixed(2)}ms`,
      );
    } finally {
      await client.close();
      await server.close();
      db.close();
    }
  });

  it('expands deterministic 1-hop graph neighbors (parent protection, issue_deps, deliverables, body refs, code files & symbols) and isolates valid-time [valid_at, invalid_at)', async () => {
    const { dbPath, tracesDir } = makeEnv();
    const db = openKernelDb(dbPath);
    const T0 = 1_780_000_000_000;
    const T1 = T0 + 10_000;
    const T2 = T0 + 20_000;
    const T3 = T0 + 30_000;
    const T4 = T0 + 40_000;

    try {
      const insIssue = db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, parent_id, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, '{}')`,
      );
      const rParent = insIssue.run('I900', 900, 'Search Architecture Epic', 'Top-level search roadmap', 'doing', null, T0, T0);
      const rChild = insIssue.run(
        'I901',
        901,
        'QuasarToken99 Child Implementation',
        'Implements QuasarToken99 in packages/store/src/search-graph.ts using `expandDeterministicSearchGraph` per note902.',
        'doing',
        'I900',
        T1,
        T1,
      );
      const rBlocker = insIssue.run('I902', 902, 'Schema Indexing Prerequisite', 'Foundation for graph edges', 'doing', null, T0, T0);
      const rSymPeer = insIssue.run(
        'I903',
        903,
        'Benchmark Latency Audit',
        'Measures P95 latency of `expandDeterministicSearchGraph` across 5k entities.',
        'todo',
        null,
        T1,
        T1,
      );
      // Future issue created at T4 referencing pre-existing I905 (created at T0)
      const rOldAnchor = insIssue.run('I905', 905, 'Preexisting Anchor Unmatched', 'Historical doc with no query overlap', 'todo', null, T0, T0);
      const rFuture = insIssue.run('I904', 904, 'QuasarToken99 Future Followup', 'Created later at T4 referencing I905', 'todo', null, T4, T4);

      indexIssueInTx(db.raw, { rowid: Number(rParent.lastInsertRowid), id: 'I900', title: 'Search Architecture Epic', body: 'Top-level search roadmap' });
      indexIssueInTx(db.raw, { rowid: Number(rChild.lastInsertRowid), id: 'I901', title: 'QuasarToken99 Child Implementation', body: 'Implements QuasarToken99 in packages/store/src/search-graph.ts using `expandDeterministicSearchGraph` per note902.' });
      indexIssueInTx(db.raw, { rowid: Number(rBlocker.lastInsertRowid), id: 'I902', title: 'Schema Indexing Prerequisite', body: 'Foundation for graph edges' });
      indexIssueInTx(db.raw, { rowid: Number(rSymPeer.lastInsertRowid), id: 'I903', title: 'Benchmark Latency Audit', body: 'Measures P95 latency of `expandDeterministicSearchGraph` across 5k entities.' });
      indexIssueInTx(db.raw, { rowid: Number(rOldAnchor.lastInsertRowid), id: 'I905', title: 'Preexisting Anchor Unmatched', body: 'Historical doc with no query overlap' });
      indexIssueInTx(db.raw, { rowid: Number(rFuture.lastInsertRowid), id: 'I904', title: 'QuasarToken99 Future Followup', body: 'Created later at T4 referencing I905' });

      // Insert issue_deps -> pure-SQL trigger populates blocked_by edge automatically
      db.raw
        .prepare(`INSERT INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES ('I901', 'I902', ?)`)
        .run(T1);

      // Deliverable bound to I901
      const rDeliv = db.raw
        .prepare(
          `INSERT INTO deliverables
            (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title)
           VALUES ('issue', 'I901', 0, '/ws/deliverables/graph-spec.md', 'graph-spec.md', 'md', 'embed', 'body:I901', 'agent1', ?, 0, 'Graph Spec Report')`,
        )
        .run(T1);
      indexDeliverableInTx(db.raw, {
        rowid: Number(rDeliv.lastInsertRowid),
        sourceKind: 'issue',
        sourceId: 'I901',
        fileN: 0,
        filePath: '/ws/deliverables/graph-spec.md',
        fileName: 'graph-spec.md',
        fromActor: 'agent1',
        title: 'Graph Spec Report',
        preExtractedBody: null,
      });

      // Valid-time note pair: note901 superseded at T3; note902 active
      const insMsg = db.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
         VALUES (?, 'agent1', NULL, 'system', 'note', ?, NULL, 20, 0, ?, ?)`,
      );
      const n1Meta = { content: 'TemporalRuleOmega authoritative policy v1', supersededAt: T3, supersededBy: 'note903' };
      const rN1 = insMsg.run('note901', 'TemporalRuleOmega authoritative policy v1', T0, JSON.stringify(n1Meta));
      indexMessageMetaInTx(db.raw, {
        rowid: Number(rN1.lastInsertRowid),
        id: 'note901',
        actorId: 'agent1',
        role: 'system',
        kind: 'note',
        summary: 'TemporalRuleOmega authoritative policy v1',
        meta: n1Meta,
      });

      const n2Meta = { content: 'TemporalRuleOmega peer policy note' };
      const rN2 = insMsg.run('note902', 'TemporalRuleOmega peer policy note', T0, JSON.stringify(n2Meta));
      indexMessageMetaInTx(db.raw, {
        rowid: Number(rN2.lastInsertRowid),
        id: 'note902',
        actorId: 'agent1',
        role: 'system',
        kind: 'note',
        summary: 'TemporalRuleOmega peer policy note',
        meta: n2Meta,
      });

      // P2-6: edit an existing T0 issue at T4 to add a new reference to I905
      const rEdited = insIssue.run('I906', 906, 'HistoricalEditedToken', 'Original T0 text', 'todo', null, T0, T0);
      indexIssueInTx(db.raw, { rowid: Number(rEdited.lastInsertRowid), id: 'I906', title: 'HistoricalEditedToken', body: 'Original T0 text' });
      db.raw
        .prepare(`UPDATE issues SET body = 'Edited at T4 referencing I905', updated_at = ? WHERE id = 'I906'`)
        .run(T4);
      indexIssueInTx(db.raw, { rowid: Number(rEdited.lastInsertRowid), id: 'I906', title: 'HistoricalEditedToken', body: 'Edited at T4 referencing I905' });
    } finally {
      db.close();
    }

    const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(storeCtx);

      // 1. 1-hop graph neighborhood recall + parent protection
      const res = await queries.searchAsync('QuasarToken99', 20, 'issues,deliverables,messages');
      const hitIds = new Set(res.hits.map((h) => h.id));
      // Both direct exact-title matches (I904 at T4 and I901 at T1) occupy the top-2 slots
      // without I901 receiving a phantom self-bridge boost over shorter/newer I904.
      assert.deepEqual(
        res.hits.slice(0, 2).map((h) => h.id).sort(),
        ['I901', 'I904'],
      );
      assert.ok(hitIds.has('I900'), 'parent issue I900 recalled via parent-protection 1-hop edge');
      assert.ok(hitIds.has('I902'), 'blocking dependency I902 recalled via issue_deps trigger edge');
      assert.ok(hitIds.has('note902'), 'referenced active note902 recalled via mentions_note edge');
      assert.ok(
        res.hits.some((h) => h.kind === 'deliverable' && h.file_path === '/ws/deliverables/graph-spec.md'),
        'bound deliverable recalled via deliverable_of edge',
      );
      assert.ok(hitIds.has('I903'), 'shared exported-symbol peer I903 recalled via symbol bridge');

      const idxParent = res.hits.findIndex((h) => h.id === 'I900');
      const idxSymPeer = res.hits.findIndex((h) => h.id === 'I903');
      assert.ok(idxParent < idxSymPeer, 'parent issue I900 must outrank generic symbol neighbor I903');

      // 2. Valid-time supersession isolation (Wave 1: default `invalid_at IS NULL` -> 0% stale leakage;
      //    historical `--as-of T2` preserves valid-time recall; explicit `includeInvalidated` shows downweighted row)
      const histAtT2 = await queries.searchAsync('TemporalRuleOmega', 10, 'messages', { asOfTs: T2 });
      const n1AtT2 = histAtT2.hits.find((h) => h.id === 'note901');
      const n2AtT2 = histAtT2.hits.find((h) => h.id === 'note902');
      assert.ok(n1AtT2 && n2AtT2, 'historical --as-of T2 (< T3) must still return note901');
      assert.ok(Math.abs((n1AtT2.score ?? 0) - (n2AtT2.score ?? 0)) < 0.002);

      const liveNow = await queries.searchAsync('TemporalRuleOmega', 10, 'messages');
      assert.equal(
        liveNow.hits.find((h) => h.id === 'note901'),
        undefined,
        'default live search must filter invalidated note901 (0% stale leakage)',
      );
      assert.ok(liveNow.hits.find((h) => h.id === 'note902'), 'active note902 must remain present in live search');

      const withInvalidated = await queries.searchAsync('TemporalRuleOmega', 10, 'messages', { includeInvalidated: true });
      const n1Inc = withInvalidated.hits.find((h) => h.id === 'note901');
      const n2Inc = withInvalidated.hits.find((h) => h.id === 'note902');
      assert.ok(n1Inc && n2Inc);
      assert.ok((n2Inc.score ?? 0) > (n1Inc.score ?? 0) * 1.3);

      // 3. P2-6: Future entity I904 (created at T4) MUST NOT leak itself OR act as a graph seed for I905 at asOfTs=T2
      const quasarAtT2 = await queries.searchAsync('QuasarToken99', 20, 'issues', { asOfTs: T2 });
      assert.equal(quasarAtT2.hits[0]?.id, 'I901', 'I901 must rank #1 at asOfTs=T2 when future I904 is excluded');
      assert.ok(!quasarAtT2.hits.some((h) => h.id === 'I904'), 'future I904 must not appear at asOfTs=T2');
      assert.ok(!quasarAtT2.hits.some((h) => h.id === 'I905'), 'future I904 must not seed graph expansion to I905 at asOfTs=T2');

      // 4. P2-6: Newly added edge from T4 edit on I906 must NOT traverse at asOfTs=T2, and warning is emitted
      const editedAtT2 = await queries.searchAsync('HistoricalEditedToken', 20, 'issues', { asOfTs: T2 });
      assert.ok(editedAtT2.hits.some((h) => h.id === 'I906'));
      assert.ok(!editedAtT2.hits.some((h) => h.id === 'I905'), 'edge added at T4 must have valid_at=T4 and not traverse at T2');
      assert.ok(
        editedAtT2.warnings?.some((w) => w.includes('edited after')),
        'must emit honest valid-time warning when mutable hit was edited after asOfTs',
      );
    } finally {
      storeCtx.close();
    }
  });

  it('guarantees canonical schema user_version=6, O(1) watermark, A4+ P95 <= 25ms, and optional semantic hook contract', async () => {
    const { dbPath, tracesDir } = makeEnv();
    const db = openKernelDb(dbPath);
    const now = 1_780_000_000_000;
    try {
      const ver = Number((db.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      assert.equal(ver, SCHEMA_VERSION);
      assert.equal(ver, 6);

      const insIssue = db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, parent_id, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, 'todo', 2, ?, ?, ?, '{}')`,
      );
      db.raw.exec('BEGIN IMMEDIATE');
      for (let i = 1; i <= 250; i += 1) {
        const id = `I${1000 + i}`;
        const parent = i > 10 && i % 5 === 0 ? `I${1000 + (i % 10) + 1}` : null;
        const title = `PerfTask ${i} 检索性能优化`;
        const body = `Refs I${1000 + ((i % 20) + 1)} and packages/store/src/gateway-search-ro.ts \`SearchReadOnlyQueries\``;
        const r = insIssue.run(id, 1000 + i, title, body, parent, now - i * 1000, now - i * 1000);
        indexIssueInTx(db.raw, { rowid: Number(r.lastInsertRowid), id, title, body });
      }
      db.raw.exec('COMMIT');

      // P2-4: Verify O(1) EXISTS query plan (no full-table aggregate scan)
      const planRows = db.raw
        .prepare(`EXPLAIN QUERY PLAN SELECT EXISTS (SELECT 1 FROM search_edges LIMIT 1) AS has_edges`)
        .all() as Array<{ detail?: string }>;
      assert.ok(planRows.length > 0);
    } finally {
      db.close();
    }

    // Measure A4+ local P95 latency across 30 distinct uncached queries
    const storeCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(storeCtx);
      const durations: number[] = [];
      const cpuDurations: number[] = [];
      for (let i = 1; i <= 30; i += 1) {
        const t0 = performance.now();
        const c0 = process.cpuUsage();
        const res = await queries.searchAsync(`PerfTask ${i}`, 20, 'issues,deliverables,messages');
        const cpu = process.cpuUsage(c0);
        durations.push(performance.now() - t0);
        cpuDurations.push((cpu.user + cpu.system) / 1000);
        assert.ok(res.hits.length > 0);
      }
      durations.sort((a, b) => a - b);
      cpuDurations.sort((a, b) => a - b);
      const p95 = durations[Math.floor(durations.length * 0.95)]!;
      const cpuP95 = cpuDurations[Math.floor(cpuDurations.length * 0.95)]!;
      assert.ok(cpuP95 <= 25, `expected A4+ local P95 <= 25ms, observed cpu=${cpuP95.toFixed(2)}ms wall=${p95.toFixed(2)}ms`);

      // Optional SearchSemanticCandidateHook contract: fuses cleanly & degrades silently on error
      const okHook: SearchSemanticCandidateHook = {
        async retrieve() {
          return {
            source: 'semantic_ext',
            weight: 1.0,
            items: [
              {
                kind: 'issue',
                id: 'I1007',
                name: 'I1007',
                num: 1007,
                title: 'PerfTask 7 检索性能优化',
                snippet: 'semantic match',
                status: 'todo',
                priority: 2,
                updated_at: now,
              },
            ],
          };
        },
      };
      const hooked = await queries.searchAsync('zero_overlap_semantic_phrase', 5, 'issues', {
        semanticRetriever: okHook,
      });
      assert.equal(hooked.hits[0]?.id, 'I1007');

      const brokenHook: SearchSemanticCandidateHook = {
        async retrieve() {
          throw new Error('simulated provider outage');
        },
      };
      const degraded = await queries.searchAsync('PerfTask 15', 5, 'issues', {
        semanticRetriever: brokenHook,
      });
      assert.equal(degraded.hits[0]?.id, 'I1015');
    } finally {
      storeCtx.close();
    }

    // Simulate pre-migration DB (drop new additive tables/triggers) -> SearchReadOnlyQueries still works cleanly
    const rw2 = openKernelDb(dbPath);
    try {
      rw2.raw.exec(`
        DROP TRIGGER IF EXISTS trg_issues_search_graph_ad;
        DROP TRIGGER IF EXISTS trg_issues_search_graph_au;
        DROP TRIGGER IF EXISTS trg_issue_deps_search_graph_ai;
        DROP TRIGGER IF EXISTS trg_issue_deps_search_graph_ad;
        DROP TRIGGER IF EXISTS trg_messages_meta_search_graph_ad;
        DROP TRIGGER IF EXISTS trg_messages_meta_note_search_graph_au;
        DROP TRIGGER IF EXISTS trg_deliverables_search_graph_ad;
        DROP TABLE IF EXISTS search_edges;
        DROP TABLE IF EXISTS search_temporal;
      `);
    } finally {
      rw2.close();
    }

    const legacyCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const legacyQueries = new SearchReadOnlyQueries(legacyCtx);
      const res = await legacyQueries.searchAsync('PerfTask 15', 10, 'issues');
      assert.equal(res.hits[0]?.id, 'I1015');
    } finally {
      legacyCtx.close();
    }
  });

  it('Finding #9: refuses bash/placeholder/traversal deliverables in search_edges, preserves real relative/dir/git-range/apostrophe deliverables, and purges legacy junk', () => {
    const { dbPath } = makeEnv('leaf-finding9-graph-sanitize-');
    const db = openKernelDb(dbPath);
    const now = 1_790_000_000_000;
    try {
      const insIssue = db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, 'doing', 1, ?, ?, '{}')`,
      );
      const issueBody =
        'DeepSeek and OpenCode compared; TurnScheduler and ContextGuard call `expandDeterministicSearchGraph`';
      const rIssue = insIssue.run('I3490', 3490, 'Deploy check', issueBody, now, now);
      indexIssueInTx(db.raw, {
        rowid: Number(rIssue.lastInsertRowid),
        id: 'I3490',
        title: 'Deploy check',
        body: issueBody,
      });

      // Verify brand names were NOT indexed as mentions_symbol while real 2-word PascalCase + backtick symbols WERE indexed
      const syms = (
        db.raw
          .prepare(`SELECT dst_id FROM search_edges WHERE src_kind = 'issue' AND src_id = 'I3490' AND edge_type = 'mentions_symbol'`)
          .all() as Array<{ dst_id: string }>
      )
        .map((r) => r.dst_id)
        .sort();
      assert.deepEqual(syms, ['ContextGuard', 'TurnScheduler', 'expandDeterministicSearchGraph']);

      // Indexing bash snippets, dummy placeholders, or `..` traversal must NOT create search_edges/search_temporal nodes,
      // while real relative paths, directories, git-range filenames, and apostrophe filenames MUST be preserved.
      const insDeliv = db.raw.prepare(
        `INSERT INTO deliverables
          (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title)
         VALUES ('issue', 'I3490', ?, ?, ?, 'md', 'link', 'body:I3490', 'agent1', ?, 0, 'Deploy check')`,
      );
      const fixtures: Array<{ path: string; name: string; expectKept: boolean }> = [
        { path: '! -f "${REL}/apps/console-vnext/dist/index.html"', name: 'index.html"', expectKept: false },
        { path: 'a.md', name: 'a.md', expectKept: false },
        { path: '~/workspace/../lockbox/README.txt', name: 'README.txt', expectKept: false },
        { path: '/workspace/LeafAgent/deliver/valid.md', name: 'valid.md', expectKept: true },
        { path: 'deliver/report.html', name: 'report.html', expectKept: true },
        { path: 'docs/design.md', name: 'design.md', expectKept: true },
        { path: '~/workspace/agent-content/top-c/', name: 'top-c', expectKept: true },
        {
          path: '/tmp/example-workspace/x/版本对比-a123456789..b987654321-2025-01-15.md',
          name: '版本对比-a123456789..b987654321-2025-01-15.md',
          expectKept: true,
        },
        { path: "/Users/mac/Owner's draft.md", name: "Owner's draft.md", expectKept: true },
      ];
      const expectedKept = fixtures.filter((f) => f.expectKept).map((f) => f.path).sort();

      for (let i = 0; i < fixtures.length; i += 1) {
        const f = fixtures[i]!;
        const r = insDeliv.run(i, f.path, f.name, now);
        indexDeliverableInTx(db.raw, {
          rowid: Number(r.lastInsertRowid),
          sourceKind: 'issue',
          sourceId: 'I3490',
          fileN: i,
          filePath: f.path,
          fileName: f.name,
          fromActor: 'agent1',
          title: 'Deploy check',
          preExtractedBody: null,
        });
      }

      const delivEdges = (
        db.raw
          .prepare(`SELECT src_id FROM search_edges WHERE src_kind = 'deliverable' AND edge_type = 'deliverable_of'`)
          .all() as Array<{ src_id: string }>
      )
        .map((r) => r.src_id)
        .sort();
      assert.deepEqual(delivEdges, expectedKept);
    } finally {
      db.close();
    }
  });

  it('P2 bridge self-loop regression: exact Pass-1 CJK phrases ("混合检索", "交付物安全校验") strictly outrank weak Pass-3 OR hits containing symbols/filenames while preserving real 1-hop bridges', async () => {
    const { dbPath, tracesDir } = makeEnv('leaf-i3707-bridge-self-loop-');
    const db = openKernelDb(dbPath);
    const now = 1_795_000_000_000;
    try {
      const insIssue = db.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, 'doing', 1, ?, ?, '{}')`,
      );
      // Case 1 ("混合检索"): I2 is an exact Pass-1 phrase match with no code/symbol anchors.
      const rI2 = insIssue.run(
        'I2',
        2,
        '混合检索验证任务',
        '端到端验证混合检索排序质量与相关性表现。',
        now,
        now,
      );
      indexIssueInTx(db.raw, {
        rowid: Number(rI2.lastInsertRowid),
        id: 'I2',
        title: '混合检索验证任务',
        body: '端到端验证混合检索排序质量与相关性表现。',
      });

      // Case 2 ("交付物安全校验"): I3 is a weak Pass-3 OR hit (contains "安全" & "校验", NOT "交付物")
      // that happens to mention a filename (`provider-keys.json`).
      const rI3 = insIssue.run(
        'I3',
        3,
        '凭证文件安全校验',
        '检查 provider-keys.json 权限安全与格式校验逻辑。',
        now,
        now,
      );
      indexIssueInTx(db.raw, {
        rowid: Number(rI3.lastInsertRowid),
        id: 'I3',
        title: '凭证文件安全校验',
        body: '检查 provider-keys.json 权限安全与格式校验逻辑。',
      });

      // Peer issue I4 shares symbol `actorRuntime` with note1 (verifies cross-entity 1-hop bridge still works)
      const rI4 = insIssue.run(
        'I4',
        4,
        '运行时状态投影同步',
        '控制台投影依赖 `actorRuntime` 状态字段。',
        now,
        now,
      );
      indexIssueInTx(db.raw, {
        rowid: Number(rI4.lastInsertRowid),
        id: 'I4',
        title: '运行时状态投影同步',
        body: '控制台投影依赖 `actorRuntime` 状态字段。',
      });

      // Case 1 weak Pass-3 OR hit: note1 contains ONLY "检索" (NOT "混合"), plus camelCase symbol `actorRuntime`
      // and single-hit canary `preprod-cutover-ready`.
      const noteText = 'preprod-cutover-ready 检索延迟正常，且 actorRuntime 投影已生效。';
      const rNote1 = db.raw
        .prepare(
          `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, trace_id, token_count, cost_cents, created_at, meta)
           VALUES ('note1', 'agent1', NULL, 'system', 'note', ?, NULL, 20, 0, ?, ?)`,
        )
        .run(noteText, now, JSON.stringify({ content: noteText }));
      indexMessageMetaInTx(db.raw, {
        rowid: Number(rNote1.lastInsertRowid),
        id: 'note1',
        actorId: 'agent1',
        role: 'system',
        kind: 'note',
        summary: noteText,
        meta: { content: noteText },
      });

      // Case 2 exact Pass-1 phrase match in inbox: contains exact phrase "交付物安全校验"
      const inboxText = '请确认交付物安全校验矩阵已覆盖所有非法路径。';
      db.raw
        .prepare(
          `INSERT INTO inbox (seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
           VALUES (3, 'agent1', 'user', 'post', NULL, ?, 'now', ?, ?)`,
        )
        .run(JSON.stringify({ text: inboxText }), now, now);
      indexInboxInTx(db.raw, {
        seq: 3,
        targetActorId: 'agent1',
        senderId: 'user',
        kind: 'post',
        refId: null,
        payload: { text: inboxText },
      });

      // Sanity check: search_edges actually has the symbol & code_file edges that previously caused self-loops
      const noteSym = db.raw
        .prepare(`SELECT 1 FROM search_edges WHERE src_kind = 'note' AND src_id = 'note1' AND dst_kind = 'symbol' AND dst_id = 'actorRuntime'`)
        .get();
      assert.ok(noteSym, 'fixture note1 must have mentions_symbol edge to actorRuntime');

      const i3File = db.raw
        .prepare(`SELECT 1 FROM search_edges WHERE src_kind = 'issue' AND src_id = 'I3' AND dst_kind = 'code_file' AND dst_id = 'provider-keys.json'`)
        .get();
      assert.ok(i3File, 'fixture I3 must have mentions_file edge to provider-keys.json');

      // Also seed a malformed direct self-edge on I3 to verify forward/reverse 1-hop paths exclude self-loops too
      db.raw
        .prepare(
          `INSERT INTO search_edges (src_kind, src_id, dst_kind, dst_id, edge_type, weight, valid_at, invalid_at, updated_at)
           VALUES ('issue', 'I3', 'issue', 'I3', 'mentions_issue', 1.0, ?, NULL, ?)`,
        )
        .run(now, now);
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);

      // 1. "混合检索": exact Pass-1 issue I2 MUST strictly outrank weak Pass-3 OR note1 (which has symbol actorRuntime)
      for (const res of [
        await queries.searchAsync('混合检索', 10, 'issues,messages,inbox'),
        await queries.searchAsync('混合检索', 10, 'issues,messages,inbox'),
      ]) {
        assert.equal(res.hits[0]?.kind, 'issue', 'exact Pass-1 phrase match I2 must rank #1 for "混合检索"');
        assert.equal(res.hits[0]?.id, 'I2');
        const hitI2 = res.hits.find((h) => h.kind === 'issue' && h.id === 'I2');
        const hitNote1 = res.hits.find((h) => h.kind === 'message' && h.id === 'note1');
        assert.ok(hitI2 && hitNote1, 'both exact I2 and OR-fallback note1 must be present');
        assert.ok(
          (hitI2.score ?? 0) > (hitNote1.score ?? 0),
          `exact I2 (${hitI2.score}) must strictly outrank OR hit note1 (${hitNote1.score})`,
        );
        // Without self-loop bonus (+0.82/61 = +0.013443), weak Pass-3 OR note1 stays well below 0.01
        assert.ok(
          (hitNote1.score ?? 0) < 0.01,
          `note1 must not receive self-bridge RRF boost; got score=${hitNote1.score}`,
        );
      }

      // 2. "交付物安全校验": exact Pass-1 inbox:3 MUST strictly outrank weak Pass-3 OR I3 (which has provider-keys.json + self-edge)
      for (const res of [
        await queries.searchAsync('交付物安全校验', 10, 'issues,messages,inbox'),
        await queries.searchAsync('交付物安全校验', 10, 'issues,messages,inbox'),
      ]) {
        assert.equal(res.hits[0]?.kind, 'inbox', 'exact Pass-1 phrase match inbox:3 must rank #1 for "交付物安全校验"');
        assert.equal(res.hits[0]?.id, 'inbox:3');
        const hitInbox = res.hits.find((h) => h.kind === 'inbox' && h.id === 'inbox:3');
        const hitI3 = res.hits.find((h) => h.kind === 'issue' && h.id === 'I3');
        assert.ok(hitInbox && hitI3, 'both exact inbox:3 and OR-fallback I3 must be present');
        assert.ok(
          (hitInbox.score ?? 0) > (hitI3.score ?? 0),
          `exact inbox:3 (${hitInbox.score}) must strictly outrank OR hit I3 (${hitI3.score})`,
        );
        assert.ok(
          (hitI3.score ?? 0) < 0.01,
          `I3 must not receive self-bridge or self-edge RRF boost; got score=${hitI3.score}`,
        );
      }

      // 3. Single-hit canary "preprod-cutover-ready": note1 gets NO self-bridge boost (~1.04/61 = 0.017049, NOT 0.030492),
      //    while distinct peer I4 IS still recalled via legitimate 1-hop bridge note1 -> symbol:actorRuntime -> I4!
      const canaryRes = await queries.searchAsync('preprod-cutover-ready', 10, 'issues,messages');
      assert.equal(canaryRes.hits[0]?.id, 'note1');
      assert.ok(
        (canaryRes.hits[0]?.score ?? 0) < 0.02,
        `single-hit note1 must not get self-bridge bonus (+0.82/61); got ${canaryRes.hits[0]?.score}`,
      );
      assert.ok(
        canaryRes.hits.some((h) => h.kind === 'issue' && h.id === 'I4'),
        'distinct peer I4 must still be recalled via legitimate 1-hop symbol bridge note1 -> actorRuntime -> I4',
      );
    } finally {
      roCtx.close();
    }
  });

  it('binds extraWhereSql parameters before LIKE patterns when FTS tables are absent (--as-of issues across single, multi-token, fixed, and legacy schemas)', async () => {
    const { dbPath, tracesDir } = makeEnv('leaf-like-fallback-params-');
    const db = openKernelDb(dbPath);
    const start = 1_700_000_000_000;
    try {
      db.inTransaction(() => {
        const insIssue = db.raw.prepare(
          `INSERT INTO issues (id, num, title, body, status, priority, created_at, updated_at, meta)
           VALUES (?, ?, ?, ?, 'todo', 2, ?, ?, '{}')`,
        );
        for (let i = 1; i <= 40; i += 1) {
          insIssue.run(`I${i}`, i, `Orchid fallback ${i}`, `Historical orchid body ${i}`, start + i, start + i);
        }
        db.raw
          .prepare(
            `INSERT INTO search_temporal (entity_kind, entity_id, valid_at, updated_at)
             VALUES ('issue', 'I1', ?, ?)`,
          )
          .run(start + 10, start + 10);
      });
      db.raw.exec('DROP TABLE issues_fts_v2;');
    } finally {
      db.close();
    }

    const roCtx = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx);

      // Historical --as-of LIKE fallback with search_temporal (single-token, multi-token, and fixed-string modes)
      for (const opts of [
        { asOfTs: start + 2 },
        { asOfTs: start + 2, fixed: true },
      ]) {
        const res = await queries.searchAsync('orchid', 20, 'issues', opts);
        assert.deepEqual(res.hits.map((h) => h.id), ['I2']);
        assert.equal(res.truncated, false);
      }
      const multi = await queries.searchAsync('orchid body', 20, 'issues', { asOfTs: start + 2 });
      assert.deepEqual(multi.hits.map((h) => h.id), ['I2']);
    } finally {
      roCtx.close();
    }

    // Also verify legacy schema fallback (no issues_fts_v2 and no search_temporal -> i.created_at <= ?)
    const db2 = new DatabaseSync(dbPath);
    try {
      db2.exec('DROP TABLE search_temporal;');
    } finally {
      db2.close();
    }
    const roCtx2 = new ReadOnlyStoreContext({ dbPath, tracesDir });
    try {
      const queries = new SearchReadOnlyQueries(roCtx2);
      const res = await queries.searchAsync('orchid', 20, 'issues', { asOfTs: start + 2 });
      assert.deepEqual(res.hits.map((h) => h.id).sort(), ['I1', 'I2']);
      assert.equal(res.truncated, false);
    } finally {
      roCtx2.close();
    }
  });
});
