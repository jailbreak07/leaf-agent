import { queryActiveDeliverables } from '../../store/src/index.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import {
  HIST_FEED_AFTER_SQL,
  HIST_FEED_BEFORE_SQL,
  INBOX_SEQ_BASE,
  batchLoadIssueDeliverableUpdatedAt,
  batchLoadOpenOwnerRequests,
  buildAgentMessagesFingerprintSql,
  buildCountShadowedDelayedInboxSql,
  buildDueScheduledIssueInboxDrainedSql,
  buildDueScheduledIssueInboxUndrainedSql,
  buildLatestInboundByPrefixParams,
  buildLatestInboundByPrefixSql,
  buildLatestIssueInboxDeltaSql,
  buildLatestIssueInboxForIssueSql,
  buildNextScheduledIssueInboxDrainedSql,
  buildNextScheduledIssueInboxUndrainedSql,
  buildNextScheduledOwnerInboxSql,
  buildOwnerRailInboxDeltaSql,
  buildOwnerRailOwnerAuthoredInboxSql,
  buildOwnerRailUserInboxSql,
  buildShadowedDelayedInboxSql,
  openReadOnlyDb,
  queryBootstrapRawSnapshot,
  queryLatestIssueReceipts,
  queryOwnerLeftRail,
} from '../../store/src/index.ts';
import { canonicalizeDeliverablePath } from '../src/deliverables.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import { buildCompatBootstrap } from '../src/routes/sync-vnext-compat.ts';
import {
  MONITOR_SPEND_MSG_ALL_ROWID_CHUNK_SQL,
  MONITOR_SPEND_MSG_ALL_SQL,
  MONITOR_SPEND_MSG_WINDOW_CHUNK_SQL,
  MONITOR_SPEND_MSG_WINDOW_SQL,
  SPEND_WINDOWS,
  buildMonitorSpendAsync,
  clearMonitorSpendCache,
  getMonitorSpendFreshnessToken,
} from '../src/routes/monitor-spend.ts';

/**
 * Large tables whose unindexed full-table `SCAN <table>` on any hot read/post-write path
 * causes O(N) latency regressions and event-loop stalls.
 */
const LARGE_TABLES = new Set([
  'messages_meta',
  'issues',
  'inbox',
  'sync_actions',
  'view_entries',
  'trace_index',
  'boundary_batches',
  'deliverables',
]);

/**
 * Tiny / bounded tables where a table scan is intentionally allowed in SQLite query plans.
 * Each entry has an explicit justification.
 */
const WHITELISTED_TINY_TABLES: Readonly<Record<string, string>> = {
  actors: 'Bounded workspace actor roster (<1k rows); scanned by subqueries like root/project actor_id lookup',
  issue_deps: 'Small DAG edge table',
  owner_requests: 'Small bounded owner request table',
  owner_issue_state: 'Bounded per-issue owner read-state table',
  kernel_meta: 'Tiny key-value metadata table (<50 rows)',
  deliverables_meta: 'Tiny key-value metadata table (<50 rows)',
  search_edges: 'Graph index table checked via EXISTS (... LIMIT 1)',
  sqlite_master: 'SQLite schema catalog',
  issues_fts_v2: 'FTS5 virtual table (SQLite reports virtual table lookups as SCAN ... VIRTUAL TABLE INDEX ...)',
  inbox_fts_v2: 'FTS5 virtual table (SQLite reports virtual table lookups as SCAN ... VIRTUAL TABLE INDEX ...)',
  deliverables_fts_v3: 'FTS5 virtual table (SQLite reports virtual table lookups as SCAN ... VIRTUAL TABLE INDEX ...)',
  messages_meta_fts_v2: 'FTS5 virtual table (SQLite reports virtual table lookups as SCAN ... VIRTUAL TABLE INDEX ...)',
};

/**
 * Explicit allowlist for intentional covering-index or bounded full-table watermark/aggregate
 * queries executed by production code (matched by normalized SQL substring).
 * Every entry MUST have a concrete reason; hot per-request row scans MUST NOT be added here.
 */
const ALLOWED_SCAN_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /^SELECT COALESCE\(MAX\(updated_at\), 0\) AS max_ts, COALESCE\(SUM\(updated_at % 1000000007\), 0\) % 1000000007 AS sum_ts, COUNT\(\*\) AS cnt FROM issues$/i,
    reason: 'Covering-index issue watermark fingerprint (`idx_issues_updated`)',
  },
  {
    pattern: /^SELECT COALESCE\(SUM\(CASE WHEN status NOT IN .* FROM issues$/i,
    reason: 'Covering-index issue state counter (`idx_issues_status`)',
  },
  {
    pattern: /^SELECT COUNT\(\*\) AS cnt FROM issues WHERE status NOT IN /i,
    reason: 'Covering-index open issue count (`idx_issues_status`)',
  },
  {
    pattern: /^SELECT COALESCE\(MAX\(at\), 0\) AS max_at, COUNT\(\*\) AS cnt.* FROM deliverables$/i,
    reason: 'Search cache watermark fingerprint on deliverables',
  },
  {
    pattern: /^SELECT COUNT\(\*\) AS cnt FROM messages_meta$/i,
    reason: 'SQLite O(1)/covering-index row count on messages_meta',
  },
  {
    pattern: /^SELECT COALESCE\(MAX\(rowid\), 0\) AS max_rowid, COUNT\(\*\) AS cnt, COALESCE\(MAX\(created_at\), 0\) AS max_created_at FROM messages_meta$/i,
    reason: 'Covering-index messages_meta watermark (`idx_messages_created`)',
  },
  {
    pattern: /^SELECT i\.id, .* FROM issues i WHERE i\.status NOT IN .* ORDER BY i\.updated_at DESC/i,
    reason: 'Explicitly paginated issues list ordered by `idx_issues_updated`',
  },
  {
    pattern: /^SELECT i\.id, .* FROM issues i ORDER BY i\.updated_at DESC/i,
    reason: 'Explicitly paginated all-issues bootstrap/list walking `idx_issues_updated` with LIMIT',
  },
  {
    pattern: /^SELECT ref_id, MAX\(seq\) AS latest_unread_seq/i,
    reason: 'Scoped unread-by-issue scan bounded by `target_actor_id = user`',
  },
  {
    pattern: /FROM messages_meta mm NOT INDEXED\s+WHERE mm\.rowid > \?/i,
    reason: 'Chunked async rowid pagination in `buildMonitorSpendAsync` (I4099, yields between chunks)',
  },
  {
    pattern: /FROM inbox\s+WHERE seq (?:>|<) \?/i,
    reason: 'Primary-key cursor pagination on `inbox` with `LIMIT ?`',
  },
  {
    pattern: /FROM inbox\s+WHERE .* ORDER BY seq DESC LIMIT 1$/i,
    reason: 'Reverse PK walk with `LIMIT 1` for latest visible feed inbox row',
  },
  {
    pattern: /^SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, read_urgency, drained_at, created_at FROM inbox WHERE .* AND console_seen_at IS NULL ORDER BY seq DESC LIMIT \?$/i,
    reason: 'Unseen replies pagination backed by `idx_inbox_console_unseen`',
  },
  {
    pattern: /FROM issues\s+WHERE \(?status IN .* ORDER BY updated_at DESC/i,
    reason: 'Paginated closed-issues query walking `idx_issues_updated` with `LIMIT`',
  },
  {
    pattern: /FROM issues i WHERE \(?i\.status IN .* ORDER BY i\.(?:priority ASC, )?i\.updated_at DESC/i,
    reason: 'Paginated closed-issues query (after ANALYZE, SQLite chooses table scan when >80% of issues are closed)',
  },
  {
    pattern: /^SELECT .* FROM messages_meta WHERE \(?.* LIKE \? ESCAPE/i,
    reason: 'Explicit LIKE fallback query (only invoked when FTS5 query cannot match, e.g. punctuation)',
  },
  {
    pattern: /^SELECT .* FROM issues WHERE .* LIKE \? ESCAPE/i,
    reason: 'Explicit LIKE fallback query (only invoked when FTS5 query cannot match)',
  },
  {
    pattern: /^SELECT .* FROM inbox WHERE .* LIKE \? ESCAPE/i,
    reason: 'Explicit LIKE fallback query (only invoked when FTS5 query cannot match)',
  },
  {
    pattern: /^SELECT .* FROM deliverables WHERE .* LIKE \? ESCAPE/i,
    reason: 'Explicit LIKE fallback query (only invoked when FTS5 query cannot match)',
  },
  {
    pattern: /WHERE 1 = 0\b/i,
    reason: 'Contradictory empty-set filter (`WHERE 1 = 0`) short-circuits without scanning rows',
  },
];

interface PlanRow {
  id: number;
  parent: number;
  notused: number;
  detail: string;
}

interface CapturedQuery {
  label: string;
  sql: string;
  params: unknown[];
}

const SCAN_RE = /\bSCAN\s+(?:TABLE\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\b/i;
const COROUTINE_RE = /\bCO-ROUTINE\s+([a-zA-Z_][a-zA-Z0-9_]*)\b/i;

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

function explainPlan(
  db: DatabaseSync,
  sql: string,
  params: readonly unknown[],
): PlanRow[] {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as (string | number | null)[])) as unknown as PlanRow[];
}

function isAllowedScanSql(sql: string): boolean {
  const norm = normalizeSql(sql);
  return ALLOWED_SCAN_PATTERNS.some((entry) => entry.pattern.test(norm));
}

function findForbiddenScans(plan: PlanRow[], sql?: string): string[] {
  const coroutines = new Set<string>();
  for (const row of plan) {
    const cm = COROUTINE_RE.exec(String(row.detail ?? ''));
    if (cm) coroutines.add(cm[1]!);
  }
  const violations: string[] = [];
  for (const row of plan) {
    const detail = String(row.detail ?? '');
    if (/^SCAN CONSTANT ROW$/i.test(detail.trim())) continue;
    const m = SCAN_RE.exec(detail);
    if (!m) continue;
    const tableName = m[1]!;

    // Bounded SQLite subquery co-routines (e.g. FTS5 `LIMIT ?` subquery `f`)
    if (coroutines.has(tableName)) continue;

    // FTS5 virtual table lookups report as `SCAN <vtab> VIRTUAL TABLE INDEX ...`
    if (/VIRTUAL TABLE INDEX/i.test(detail)) continue;

    // Covering index scans & partial open-issues index scans
    if (/USING COVERING INDEX/i.test(detail)) continue;
    if (/USING INDEX idx_issues_open_sort\b/i.test(detail)) continue;

    // Sparse handled IDs only. Never exempt the outer list/count or inbox probes.
    if (/^SCAN issues USING INDEX idx_issues_handled$/.test(detail)) continue;

    // Sparse feed / main-chat partial index reverse walks bounded by `ORDER BY seq DESC LIMIT ?`
    if (
      /^SCAN inbox USING INDEX idx_inbox_feed(?:_main)?$/i.test(detail) &&
      /\bORDER BY seq DESC LIMIT \?$/i.test(normalizeSql(sql ?? ''))
    ) {
      continue;
    }

    // Tiny tables explicitly whitelisted with comments
    if (tableName in WHITELISTED_TINY_TABLES) continue;

    // Explicit per-query allowlist for paginated ORDER BY index walks / LIKE fallbacks
    if (sql && isAllowedScanSql(sql)) continue;

    // Any remaining SCAN on a large (or non-whitelisted) table is a violation
    if (LARGE_TABLES.has(tableName) || !(tableName in WHITELISTED_TINY_TABLES)) {
      violations.push(`SCAN ${tableName} (${detail})`);
    }
  }
  return violations;
}

/**
 * Wraps a real `DatabaseSync` handle so every `SELECT` prepared and executed by live
 * production code is automatically recorded with its exact SQL and runtime bound parameters.
 */
function createRecordingDbProxy(
  rawDb: DatabaseSync,
  sink: CapturedQuery[],
  getLabel: () => string,
): DatabaseSync {
  const seen = new Set<string>();
  return new Proxy(rawDb, {
    get(target, prop, receiver) {
      if (prop === 'prepare') {
        return (sql: string): StatementSync => {
          const stmt = target.prepare(sql);
          const trimmed = sql.trim();
          if (!/^SELECT\b/i.test(trimmed)) {
            return stmt;
          }
          return new Proxy(stmt, {
            get(stmtTarget, stmtProp) {
              if (stmtProp === 'all' || stmtProp === 'get' || stmtProp === 'iterate') {
                return (...params: unknown[]) => {
                  const norm = normalizeSql(stmtTarget.sourceSQL || sql);
                  const key = `${norm}::${params.length}`;
                  if (!seen.has(key)) {
                    seen.add(key);
                    sink.push({
                      label: getLabel(),
                      sql: stmtTarget.sourceSQL || sql,
                      params,
                    });
                  }
                  const fn = stmtTarget[stmtProp] as (...args: unknown[]) => unknown;
                  return fn.apply(stmtTarget, params);
                };
              }
              const val = Reflect.get(stmtTarget, stmtProp);
              return typeof val === 'function' ? val.bind(stmtTarget) : val;
            },
          });
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}

describe('EXPLAIN QUERY PLAN Anti-Full-Scan Automated Gate (Live Production SQL)', () => {
  let tmpDir: string;
  let dbPath: string;
  let tracesDir: string;
  let writer: KernelDb;
  let now: number;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-query-plan-gate-'));
    dbPath = path.join(tmpDir, 'state.db');
    tracesDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    writer = openKernelDb(dbPath);
    now = Date.now();

    writer.inTransaction(() => {
      const insActor = writer.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'gemini-4-neon', '.', -1, ?, ?)`,
      );
      insActor.run('root', 'root', 'root', null, null, 'idle', 0, now);
      for (let i = 1; i <= 10; i += 1) {
        insActor.run(`proj${i}`, 'worker', `Project ${i}`, 'root', null, 'idle', i * 10, now + i);
      }
      for (let i = 1; i <= 100; i += 1) {
        insActor.run(
          `agent${i}`,
          'worker',
          `Worker ${i}`,
          `proj${(i % 10) + 1}`,
          `proj${(i % 10) + 1}`,
          i <= 20 ? 'running' : 'exited',
          i,
          now + i,
        );
      }

      const insIssue = writer.raw.prepare(
        `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (let i = 1; i <= 1000; i += 1) {
        insIssue.run(
          `I${i}`,
          i,
          `Issue #${i}: Query plan gate task`,
          `Body for issue ${i} with keyword performance`,
          i <= 100 ? 'todo' : 'done',
          i % 4,
          i % 15 === 0 ? 'root' : `agent${(i % 20) + 1}`,
          i > 10 && i <= 20 ? 'I1' : null,
          now - 10_000 + i,
          now - 10_000 + i,
          JSON.stringify({ note: `note${i}` }),
        );
      }

      const insDep = writer.raw.prepare(
        `INSERT INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES (?, ?, ?)`,
      );
      for (let i = 2; i <= 30; i += 1) {
        insDep.run(`I${i}`, 'I1', now + i);
      }
      for (let i = 102; i <= 700; i += 1) {
        insDep.run(`I${i}`, `I${i - 1}`, now + i);
      }

      const insMsg = writer.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, 'assistant', ?, ?, 100, ?, ?, ?)`,
      );
      for (let i = 1; i <= 3000; i += 1) {
        const kind = i % 20 === 0 ? 'note' : i % 3 === 0 ? 'assistant' : 'message';
        const cost = kind === 'assistant' ? 5 : 1;
        const meta =
          kind === 'note'
            ? { issue: `I${(i % 100) + 1}` }
            : kind === 'assistant'
              ? { issueId: `I${(i % 100) + 1}`, model: 'gemini-4-neon', inputTokens: 120, outputTokens: 40 }
              : i % 10 === 1
                ? { to: 'user' }
                : { to: 'user', about: `I${(i % 100) + 1}` };
        insMsg.run(
          `msg${i}`,
          `agent${(i % 100) + 1}`,
          kind,
          `Message ${i} summary performance`,
          cost,
          now - 10_000 + i,
          JSON.stringify(meta),
        );
      }

      const insInbox = writer.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, console_seen_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'normal', ?, ?, ?, ?)`,
      );
      for (let i = 1; i <= 400; i += 1) {
        const isUserTarget = i % 2 === 0;
        const isIm = i % 25 === 0;
        const isScheduled = i % 20 === 0;
        const createdAt = now - 5_000 + i;
        const deliverAt = isScheduled ? now + 60_000 + i : createdAt;
        const drainedAt = i <= 300 && !isScheduled ? createdAt + 10 : null;
        const seenAt = isUserTarget && i <= 200 ? createdAt + 20 : null;
        insInbox.run(
          isUserTarget ? 'user' : 'root',
          isIm ? 'im:feishu:ou_test1' : isUserTarget ? 'agent1' : 'user',
          isUserTarget ? 'report' : 'issue_say',
          `I${(i % 50) + 1}`,
          JSON.stringify(
            isIm
              ? { text: `Feishu message ${i}`, conversationId: 'oc_conv_1' }
              : { text: `Inbox item ${i} performance` },
          ),
          deliverAt,
          drainedAt,
          seenAt,
          createdAt,
        );
      }
      for (let i = 401; i <= 440; i += 1) {
        const isUserTarget = i % 2 === 0;
        const createdAt = now - 5_000 + i;
        insInbox.run(
          isUserTarget ? 'user' : 'root',
          isUserTarget ? 'agent1' : 'user',
          isUserTarget ? 'report' : 'user_message',
          null,
          JSON.stringify({ text: `Main chat item ${i}` }),
          createdAt,
          createdAt + 5,
          createdAt + 10,
          createdAt,
        );
      }

      const insDeliv = writer.raw.prepare(
        `INSERT INTO deliverables
          (source_kind, source_id, file_n, file_path, file_name, file_format, file_role, message_id, from_actor, at, from_feed, title)
         VALUES ('issue', ?, 0, ?, ?, 'md', 'link', ?, ?, ?, 0, ?)`,
      );
      for (let i = 1; i <= 200; i += 1) {
        insDeliv.run(
          `I${i}`,
          `docs/reports/performance-report-${i}.md`,
          `performance-report-${i}.md`,
          `body:I${i}`,
          `agent${(i % 20) + 1}`,
          now - 1_000 + i,
          `Deliverable ${i} performance summary`,
        );
      }

      const insWait = writer.raw.prepare(
        `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at)
         VALUES (?, ?, 'until', NULL, ?, '', ?, ?)`,
      );
      for (let i = 1; i <= 220; i += 1) {
        insWait.run(
          `w${i}`,
          `agent${(i % 100) + 1}`,
          now + i * 1000,
          i <= 20 ? 'waiting' : 'fired',
          now,
        );
      }

      for (let i = 1; i <= 500; i += 1) {
        writer.appendSyncAction(
          i % 2 === 0 ? 'issue' : 'message',
          i % 2 === 0 ? `I${(i % 100) + 1}` : `msg${i}`,
          'upsert',
          { i },
          now - 1_000 + i,
        );
      }

      const insOwnerState = writer.raw.prepare(
        `INSERT INTO owner_issue_state (issue_id, last_read_seq, last_read_at, manual_unread, tab_seen_json, updated_at)
         VALUES (?, ?, ?, ?, '{}', ?)`,
      );
      for (let i = 1; i <= 50; i += 1) {
        insOwnerState.run(`I${i}`, i, now + i, i % 5 === 0 ? 1 : 0, now + i);
      }

      const insClose = writer.raw.prepare(
        `INSERT INTO issue_close_events (issue_id, status, summary, closed_by, created_at)
         VALUES (?, 'done', ?, 'agent1', ?)`,
      );
      for (let i = 21; i <= 70; i += 1) {
        const summary = i <= 25
          ? `Closed summary ![[deliverables/I${i}/close-report.html]]`
          : `Closed issue ${i} cleanly`;
        insClose.run(`I${i}`, summary, now + i);
      }
      for (let i = 101; i <= 700; i += 1) {
        insClose.run(`I${i}`, `Closed issue ${i} cleanly`, now + i);
      }
    });
  });

  after(() => {
    writer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('intercepts and audits LIVE SQL from real GatewayRoStore, Store, and MonitorSpend execution (pre- and post-ANALYZE)', async () => {
    const captured: CapturedQuery[] = [];
    let currentLabel = 'init';
    const rawRo = openReadOnlyDb(dbPath);
    const recordingDb = createRecordingDbProxy(rawRo, captured, () => currentLabel);
    const store = new GatewayRoStore({ db: recordingDb, dbPath, tracesDir });

    try {
      // Exercise all real production read paths through GatewayRoStore & @leaf/store
      currentLabel = 'queryBootstrapRawSnapshot(open)';
      queryBootstrapRawSnapshot(store.db, { includeClosed: false, limit: 100 });

      currentLabel = 'queryBootstrapRawSnapshot(includeClosed)';
      queryBootstrapRawSnapshot(store.db, { includeClosed: true, limit: 100 });

      currentLabel = 'GatewayRoStore.getSync';
      store.getSync(100, 200);

      currentLabel = 'GatewayRoStore.listIssues(open)';
      store.listIssues({ state: 'open', limit: 50 });

      currentLabel = 'GatewayRoStore.listIssues(closed)';
      store.listIssues({ state: 'closed', limit: 50 });

      currentLabel = 'GatewayRoStore.listIssues(handled)';
      store.listIssues({ state: 'handled', limit: 50 });

      currentLabel = 'GatewayRoStore.listIssues(doing)';
      store.listIssues({ state: 'doing', limit: 50 });

      currentLabel = 'GatewayRoStore.getIssueDetail';
      store.getIssueDetail('I1');
      store.getIssueDetail('I1', { repliesMode: 'none' });

      currentLabel = 'GatewayRoStore.getIssueById';
      store.getIssueById('I1');
      store.getIssueById('1');

      currentLabel = 'GatewayRoStore.listIssueOwnerRequests';
      store.listIssueOwnerRequests('I1', { openOnly: true, nowMs: now });

      currentLabel = 'GatewayRoStore.getNextScheduledOwnerInboxDeliverAt';
      store.getNextScheduledOwnerInboxDeliverAt(now);
      store.getNextScheduledOwnerInboxDeliverAt(now, 'I1');

      currentLabel = 'queryActiveDeliverables';
      queryActiveDeliverables(store.db, { limit: 50 });

      currentLabel = 'GatewayRoStore.getFeed(after)';
      store.getFeed({ after: 50, limit: 50 });

      currentLabel = 'GatewayRoStore.getFeed(before)';
      store.getFeed({ before: 200, limit: 50 });

      currentLabel = 'GatewayRoStore.getFeed(recent,main)';
      store.getFeed({ limit: 50, scope: 'main', includeIssues: false });

      currentLabel = 'GatewayRoStore.getFeed(after,main,hist)';
      store.getFeed({ after: 50, limit: 50, scope: 'main', includeIssues: false });

      currentLabel = 'GatewayRoStore.getFeed(after,main,inbox)';
      store.getFeed({ after: INBOX_SEQ_BASE + 50, limit: 50, scope: 'main', includeIssues: false });

      currentLabel = 'GatewayRoStore.getFeed(before,main,inbox)';
      store.getFeed({ before: INBOX_SEQ_BASE + 420, limit: 50, scope: 'main', includeIssues: false });

      currentLabel = 'GatewayRoStore.getFeed(before,main,hist)';
      store.getFeed({ before: 200, limit: 50, scope: 'main', includeIssues: false });

      currentLabel = 'syncVnextCompat.buildCompatBootstrap(open)';
      buildCompatBootstrap(store, { includeClosed: false, limit: 100 });

      currentLabel = 'GatewayRoStore.searchAsync(all)';
      await store.searchAsync('performance', 20, 'issues,inbox,deliverables,messages');

      currentLabel = 'GatewayRoStore.listAgents';
      store.listAgents({ status: 'running', limit: 50 });

      currentLabel = 'GatewayRoStore.getAgent';
      store.getAgent('agent1');

      currentLabel = 'GatewayRoStore.listAgentRounds';
      store.listAgentRounds('agent1', 20);

      currentLabel = 'GatewayRoStore.listPendingUserInbox';
      store.listPendingUserInbox(now + 60_000, 50, 0);

      currentLabel = 'GatewayRoStore.listPinnedNotes';
      store.listPinnedNotes();

      currentLabel = 'GatewayRoStore.getNoteById';
      store.getNoteById('msg20');

      currentLabel = 'GatewayRoStore.getDeliverableOrigin';
      store.getDeliverableOrigin('docs/reports/performance-report-1.md');
      store.getDeliverableOrigin('/tmp/example-workspace/new-root/src/non-deliverable-workspace-file.ts', {
        aliases: { '/tmp/example-workspace/old-root': '/tmp/example-workspace/new-root' },
      });

      currentLabel = 'GatewayRoStore.listHumanEmbeddedArtifacts';
      store.getHumanArtifactsFreshnessToken();
      store.listHumanEmbeddedArtifacts({ limit: 50 });
      store.listHumanEmbeddedArtifacts({ path: 'docs/reports/performance-report-1.md', limit: 50 });
      store.listHumanEmbeddedArtifacts({ q: 'performance', limit: 50 });
      for (const status of ['pending', 'open', 'closed']) {
        store.listHumanEmbeddedArtifacts({ status, limit: 50 });
      }

      currentLabel = 'GatewayRoStore.getOwnerLeftRail';
      store.getOwnerRailFreshnessToken();
      store.getOwnerLeftRail({ nowMs: now });

      currentLabel = 'GatewayRoStore.getUserInboxMetrics';
      store.getUserInboxMetrics();

      currentLabel = 'GatewayRoStore.getLatestInboundConversation';
      assert.equal(store.getLatestInboundConversation('feishu'), 'oc_conv_1');

      currentLabel = 'GatewayRoStore.getHealth';
      store.getHealth();

      currentLabel = 'GatewayRoStore.listTimers';
      store.listTimers(now);

      currentLabel = 'GatewayRoStore.batchLoadOwnerIssueState';
      store.batchLoadOwnerIssueState(['I1', 'I2']);

      currentLabel = 'GatewayRoStore.getOwnerIssueState';
      store.batchLoadOwnerIssueState(['I1']);

      currentLabel = 'GatewayRoStore.queryUnreadInfoByIssue';
      store.queryUnreadInfoByIssue(['I1', 'I2']);

      currentLabel = 'receiptsRo.queryLatestIssueReceipts';
      queryLatestIssueReceipts(recordingDb, ['I1', 'I2'], 'root');

      currentLabel = 'ownerRailRo.queryOwnerLeftRail';
      queryOwnerLeftRail(recordingDb, { nowMs: now });

      currentLabel = 'ownerRailRo.batchLoadOpenOwnerRequests';
      batchLoadOpenOwnerRequests(recordingDb, ['I1', 'I2']);

      currentLabel = 'ownerStateProjection.batchLoadIssueDeliverableUpdatedAt';
      batchLoadIssueDeliverableUpdatedAt(recordingDb, ['I1', 'I2'], (p) => canonicalizeDeliverablePath(p));

      // Non-empty sources exercise the real window, expansion, append and GC
      // reads. An empty table would skip every page after the watermark.
      const provider = writer.raw.prepare(`INSERT INTO provider_spend_accounting
        (accounting_id, actor_id, turn_id, lease_epoch, kind, cost_cents, created_at)
        VALUES (?, ?, ?, 0, 'main', 2, ?)`);
      const api = writer.raw.prepare(`INSERT INTO api_spend
        (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
        VALUES (?, ?, 1200000, 1, 200000, ?, '{}')`);
      const tombstone = writer.raw.prepare(`INSERT INTO actor_spend_tombstones
        (actor_id, project_id, spent_cents, deleted_at) VALUES (?, 'proj1', 1, ?)`);
      writer.inTransaction(() => {
        for (let i = 1; i <= 100; ++i) {
          const at = now - i * 3_600_000;
          provider.run(`provider${i}`, `agent${i}`, `turn${i}`, at);
          api.run(`api${i}`, `deleted${i}`, at);
          tombstone.run(`deleted${i}`, at);
        }
      });
      currentLabel = 'monitorSpend.getMonitorSpendFreshnessToken';
      getMonitorSpendFreshnessToken(store);

      currentLabel = 'monitorSpend.buildMonitorSpendAsync(24h)';
      const first = await buildMonitorSpendAsync(store, SPEND_WINDOWS.get('24h')!, now);
      provider.run('new-provider', 'agent1', 'new-turn', now);
      currentLabel = 'monitorSpend.buildMonitorSpendAsync(append)';
      const appended = await buildMonitorSpendAsync(store, SPEND_WINDOWS.get('24h')!, now);
      assert.equal(appended.billedCostCents, first.billedCostCents + 2);

      currentLabel = 'monitorSpend.buildMonitorSpendAsync(expand)';
      const expanded = await buildMonitorSpendAsync(store, SPEND_WINDOWS.get('all')!, now);
      clearMonitorSpendCache(recordingDb);
      currentLabel = 'monitorSpend.buildMonitorSpendAsync(all)';
      const cold = await buildMonitorSpendAsync(store, SPEND_WINDOWS.get('all')!, now);
      assert.equal(cold.billedCostCents, expanded.billedCostCents);

      assert.ok(
        captured.length >= 35,
        `Expected >= 35 distinct live production SELECT statements captured, got ${captured.length}`,
      );

      // The general gate allows covering index walks. Even those would
      // make a freshness check proportional to the full ledger.
      const watermark = captured.find(q => /FROM spend_revisions\b/.test(q.sql));
      assert.ok(watermark, 'expected the spend revision and rowid probes');
      const providerWindows = captured.filter(q => /FROM provider_spend_accounting p\s+WHERE \(p\.created_at/.test(q.sql));
      assert.equal(providerWindows.length, 2, 'expected both provider window and expansion queries');
      const apiWindows = captured.filter(q => /FROM api_spend mm\s+WHERE \(mm\.created_at/.test(q.sql));
      assert.equal(apiWindows.length, 2, 'expected both API window and expansion queries');
      const artifactSenders = captured.filter(q => q.sql.includes('FROM inbox ib INDEXED BY idx_inbox_sender_created_seq_desc'));
      assert.ok(artifactSenders.some(q => q.sql.includes('SELECT DISTINCT ib.ref_id')), 'missing owner exposure probe');
      assert.ok(artifactSenders.some(q => q.sql.includes('SELECT ib.seq')), 'missing artifact reply probe');
      const tombstonePage = captured.find(q => /FROM actor_spend_tombstones t\b/.test(q.sql));
      assert.ok(tombstonePage, 'expected GC spend attribution pages');

      const failures: string[] = [];
      const checkPhase = (phase: string) => {
        for (const q of captured) {
          const plan = explainPlan(writer.raw, q.sql, q.params);
          const violations = findForbiddenScans(plan, q.sql);
          if (q === watermark) {
            for (const table of ['messages_meta', 'api_spend', 'provider_spend_accounting', 'actor_spend_tombstones']) {
              if (!plan.some(p => p.detail.startsWith(`SEARCH ${table}`))) violations.push(`missing indexed seek on ${table}`);
            }
          }
          if (providerWindows.includes(q) && !plan.some(p => p.detail.includes('idx_provider_spend_accounting_created'))) {
            violations.push('missing provider created_at index seek');
          }
          if (apiWindows.includes(q) && (!plan.some(p => /SEARCH mm USING INDEX idx_api_spend_created\b/.test(p.detail)) ||
              plan.some(p => p.detail.includes('TEMP B-TREE')))) {
            violations.push('API pagination must seek in (created_at, rowid) order without sorting ties');
          }
          if (artifactSenders.includes(q) && !plan.some(p => p.detail.includes('SEARCH ib USING INDEX idx_inbox_sender_created_seq_desc'))) {
            violations.push('missing artifact sender range seek');
          }
          if (q === tombstonePage && !plan.some(p => p.detail.includes('idx_api_spend_actor'))) {
            violations.push('missing indexed latest remainder lookup');
          }
          if (violations.length > 0) {
            failures.push(
              `[${phase}] ${q.label}: ${violations.join('; ')}\n  SQL: ${normalizeSql(q.sql)}\n  Plan:\n${plan.map((p) => `    ${p.detail}`).join('\n')}`,
            );
          }
        }
      };

      checkPhase('pre-ANALYZE');
      writer.raw.exec('ANALYZE');
      checkPhase('post-ANALYZE');
      assert.equal(
        failures.length,
        0,
        `Forbidden full-table SCAN detected in live production queries:\n${failures.join('\n')}`,
      );

      // Also verify live open-issues sort & handled-issues inbox subquery invariants on captured SQL
      const openSortQueries = captured.filter(
        (q) =>
          (q.label === 'queryBootstrapRawSnapshot(open)' || q.label === 'GatewayRoStore.listIssues(open)') &&
          /ORDER BY i\.priority ASC, i\.updated_at DESC/i.test(normalizeSql(q.sql)),
      );
      assert.ok(openSortQueries.length >= 2, 'Expected live open-issues sort queries to be captured');
      for (const q of openSortQueries) {
        const plan = explainPlan(writer.raw, q.sql, q.params).map((r) => r.detail).join('\n');
        assert.match(plan, /USING (COVERING )?INDEX idx_issues_open_sort/, `${q.label} must use idx_issues_open_sort:\n${plan}`);
        assert.doesNotMatch(plan, /TEMP B-TREE/i, `${q.label} must not use TEMP B-TREE:\n${plan}`);
      }

      const handledQueries = captured.filter(
        (q) => q.label === 'GatewayRoStore.listIssues(handled)' && /FROM inbox ib/i.test(normalizeSql(q.sql)),
      );
      assert.ok(handledQueries.length >= 1, 'Expected live handled-issues queries to be captured');
      for (const q of handledQueries) {
        const plan = explainPlan(writer.raw, q.sql, q.params).map((r) => r.detail).join('\n');
        assert.match(plan, /SEARCH ib USING INDEX idx_inbox_ref_id/, `${q.label} must use idx_inbox_ref_id:\n${plan}`);
        assert.doesNotMatch(plan, /\bSCAN\s+(?:TABLE\s+)?(?:inbox|ib)\b/i, `${q.label} must never full-SCAN inbox:\n${plan}`);
      }

      const artifactIssueQueries = captured.filter(
        (q) =>
          q.label === 'GatewayRoStore.listHumanEmbeddedArtifacts' &&
          /^SELECT i\.id, i\.num, i\.title, i\.body, i\.status, i\.updated_at, i\.meta FROM issues i\b/i.test(
            normalizeSql(q.sql),
          ),
      );
      assert.ok(artifactIssueQueries.length >= 1, 'Expected live listHumanEmbeddedArtifacts issues query to be captured');
      for (const q of artifactIssueQueries) {
        const plan = explainPlan(writer.raw, q.sql, q.params).map((r) => r.detail).join('\n');
        assert.match(
          plan,
          /SEARCH i USING INDEX (?:idx_issues_owner_exposed|sqlite_autoindex_issues_1)/,
          `${q.label} must use indexed issues lookup (idx_issues_owner_exposed or PK):\n${plan}`,
        );
        if (/FROM issue_close_events ce/i.test(normalizeSql(q.sql))) {
          assert.match(
            plan,
            /SEARCH ce USING INDEX idx_issue_close_events_issue/,
            `${q.label} must use idx_issue_close_events_issue:\n${plan}`,
          );
        }
        assert.doesNotMatch(
          plan,
          /\bSCAN\s+(?:TABLE\s+)?(?:issues|i|issue_close_events|ce|inbox|ib)\b/i,
          `${q.label} must never full-SCAN issues, issue_close_events, or inbox:\n${plan}`,
        );
      }

      const artifactReplyQueries = captured.filter(
        (q) =>
          q.label === 'GatewayRoStore.listHumanEmbeddedArtifacts' &&
          /^SELECT ib\.seq, ib\.payload, ib\.created_at, i\.id, i\.num, i\.title, i\.status FROM inbox ib\b/i.test(
            normalizeSql(q.sql),
          ),
      );
      assert.ok(artifactReplyQueries.length >= 1, 'Expected live listHumanEmbeddedArtifacts inbox reply query to be captured');
      for (const q of artifactReplyQueries) {
        const plan = explainPlan(writer.raw, q.sql, q.params).map((r) => r.detail).join('\n');
        assert.match(
          plan,
          /SEARCH ib USING INDEX (?:idx_inbox_console_unseen|idx_inbox_sender_created_seq_desc|idx_inbox_ref_id)/,
          `${q.label} reply query must use indexed inbox lookup:\n${plan}`,
        );
        assert.doesNotMatch(
          plan,
          /\bSCAN\s+(?:TABLE\s+)?(?:inbox|ib|issues|i)\b/i,
          `${q.label} reply query must never full-SCAN inbox or issues:\n${plan}`,
        );
      }

      // main-chat feed queries must use idx_inbox_feed_main on inbox and push down $.about on messages_meta
      const mainFeedInboxQueries = captured.filter(
        (q) =>
          q.label.startsWith('GatewayRoStore.getFeed(') &&
          q.label.includes('main') &&
          /\bref_id IS NULL\b/i.test(normalizeSql(q.sql)) &&
          /\bORDER BY seq (?:ASC|DESC) LIMIT \?$/i.test(normalizeSql(q.sql)),
      );
      assert.ok(mainFeedInboxQueries.length >= 3, 'Expected live main-chat inbox feed queries to be captured');
      for (const q of mainFeedInboxQueries) {
        const plan = explainPlan(writer.raw, q.sql, q.params).map((r) => r.detail).join('\n');
        assert.match(plan, /USING INDEX idx_inbox_feed_main\b/, `${q.label} must use idx_inbox_feed_main:\n${plan}`);
        assert.doesNotMatch(plan, /\bSCAN\s+(?:TABLE\s+)?inbox\b(?! USING INDEX idx_inbox_feed_main\b)/i, `${q.label} must never table-SCAN inbox:\n${plan}`);
      }

      const mainFeedHistQueries = captured.filter(
        (q) =>
          q.label.startsWith('GatewayRoStore.getFeed(') &&
          q.label.includes('main') &&
          /^SELECT rowid, id, actor_id, kind, summary, cost_cents, created_at, (?:meta|CASE WHEN kind = 'message') FROM messages_meta\b/i.test(
            normalizeSql(q.sql),
          ),
      );
      assert.ok(mainFeedHistQueries.length >= 2, 'Expected live main-chat historical feed queries to be captured');
      for (const q of mainFeedHistQueries) {
        const norm = normalizeSql(q.sql);
        assert.match(norm, /json_type\(meta, '\$\.about'\)/, `${q.label} must push down $.about SQL predicate:\n${norm}`);
        const plan = explainPlan(writer.raw, q.sql, q.params).map((r) => r.detail).join('\n');
        assert.match(
          plan,
          /SEARCH messages_meta USING INDEX idx_messages_feed_rowid/,
          `${q.label} must seek idx_messages_feed_rowid:\n${plan}`,
        );
      }

      // dropping redundant idx_deliverables_source must keep PK-backed deliverables lookup in listHumanEmbeddedArtifacts
      const artifactDelivQueries = captured.filter(
        (q) =>
          q.label === 'GatewayRoStore.listHumanEmbeddedArtifacts' &&
          /CROSS JOIN deliverables d ON d\.source_kind = 'issue' AND d\.source_id = i\.id/i.test(normalizeSql(q.sql)),
      );
      assert.ok(artifactDelivQueries.length >= 1, 'Expected live listHumanEmbeddedArtifacts deliverables CROSS JOIN query');
      for (const q of artifactDelivQueries) {
        const plan = explainPlan(writer.raw, q.sql, q.params).map((r) => r.detail).join('\n');
        assert.match(
          plan,
          /SEARCH d USING INDEX sqlite_autoindex_deliverables_1/,
          `${q.label} deliverables join must use deliverables PRIMARY KEY:\n${plan}`,
        );
        assert.doesNotMatch(plan, /\bSCAN\s+(?:TABLE\s+)?(?:deliverables|d)\b/i);
      }

      // buildCompatBootstrap(!includeClosed) must chunk issue_deps by openIssues rather than full-table scanning issue_deps
      const bootIssueDepsQueries = captured.filter(
        (q) => q.label === 'syncVnextCompat.buildCompatBootstrap(open)' && /\bFROM issue_deps\b/i.test(normalizeSql(q.sql)),
      );
      assert.ok(bootIssueDepsQueries.length >= 2, 'Expected chunked issue_deps queries in buildCompatBootstrap(open)');
      for (const q of bootIssueDepsQueries) {
        const norm = normalizeSql(q.sql);
        assert.match(norm, /\bWHERE (?:issue_id|blocked_by_id) IN \(/i, `buildCompatBootstrap(open) must scope issue_deps by openIssues:\n${norm}`);
        const plan = explainPlan(writer.raw, q.sql, q.params).map((r) => r.detail).join('\n');
        assert.match(
          plan,
          /SEARCH issue_deps USING (?:COVERING )?INDEX (?:sqlite_autoindex_issue_deps_1|idx_issue_deps_blocked_by)/,
          `buildCompatBootstrap(open) issue_deps must use PK or idx_issue_deps_blocked_by:\n${plan}`,
        );
      }
    } finally {
      store.close();
      rawRo.close();
    }
  });

  it('enforces exact index plans on real exported production SQL builders', () => {
    const check = (phase: string) => {
      // 1. watermarks: countShadowedDelayedInbox & shadowedDelayedInbox
      for (const [label, sql, params] of [
        [
          'buildCountShadowedDelayedInboxSql',
          buildCountShadowedDelayedInboxSql({ lockScheduledIndex: true, lockDrainedIndex: true }),
          [200, now],
        ],
        [
          'buildShadowedDelayedInboxSql',
          buildShadowedDelayedInboxSql({ lockScheduledIndex: true, lockDrainedIndex: true }),
          [200, now],
        ],
      ] as const) {
        const plan = explainPlan(writer.raw, sql, params).map((r) => r.detail).join('\n');
        assert.match(plan, /idx_inbox_scheduled/, `[${phase}] ${label} must use idx_inbox_scheduled, got:\n${plan}`);
        assert.match(plan, /idx_inbox_drained_at/, `[${phase}] ${label} must use idx_inbox_drained_at, got:\n${plan}`);
        assert.doesNotMatch(plan, /\bSCAN\s+(?:TABLE\s+)?inbox\b/i, `[${phase}] ${label} must not SCAN inbox, got:\n${plan}`);
      }

      // 3. receipts-ro: indexed per-issue, delta, and scheduled inbox SQL
      const receiptsSpecs: Array<[string, string, unknown[], RegExp]> = [
        ['buildLatestIssueInboxForIssueSql', buildLatestIssueInboxForIssueSql(), ['I1'], /idx_inbox_ref_id/],
        ['buildLatestIssueInboxDeltaSql', buildLatestIssueInboxDeltaSql(), [100], /INTEGER PRIMARY KEY/],
        ['buildNextScheduledIssueInboxUndrainedSql', buildNextScheduledIssueInboxUndrainedSql(), [now], /idx_inbox_(?:scheduled|pending)/],
        ['buildNextScheduledIssueInboxDrainedSql', buildNextScheduledIssueInboxDrainedSql(), [now], /idx_inbox_drained_at/],
        ['buildDueScheduledIssueInboxUndrainedSql', buildDueScheduledIssueInboxUndrainedSql(true), [now - 1000, now], /idx_inbox_scheduled/],
        ['buildDueScheduledIssueInboxDrainedSql', buildDueScheduledIssueInboxDrainedSql(true), [now - 1000, now], /idx_inbox_drained_at/],
      ];
      for (const [label, sql, params, expectedIdx] of receiptsSpecs) {
        const plan = explainPlan(writer.raw, sql, params).map((r) => r.detail).join('\n');
        assert.match(plan, expectedIdx, `[${phase}] ${label} must match ${expectedIdx}, got:\n${plan}`);
        assert.doesNotMatch(plan, /\bSCAN\s+(?:TABLE\s+)?inbox\b/i, `[${phase}] ${label} must not SCAN inbox, got:\n${plan}`);
      }

      // 4. owner-rail-ro: user-targeted, owner-authored, delta, and next-scheduled SQL
      const ownerRailSpecs: Array<[string, string, unknown[], RegExp]> = [
        ['buildOwnerRailUserInboxSql', buildOwnerRailUserInboxSql(true), [], /idx_inbox_(?:target_seq|console_unseen)/],
        ['buildOwnerRailOwnerAuthoredInboxSql', buildOwnerRailOwnerAuthoredInboxSql(true, true), [], /idx_inbox_sender_created_seq_desc/],
        ['buildOwnerRailInboxDeltaSql', buildOwnerRailInboxDeltaSql(true), [100], /INTEGER PRIMARY KEY/],
        ['buildNextScheduledOwnerInboxSql(global)', buildNextScheduledOwnerInboxSql(false), [now], /idx_inbox_(?:scheduled|pending)/],
        ['buildNextScheduledOwnerInboxSql(byIssue)', buildNextScheduledOwnerInboxSql(true), [now, 'I1'], /idx_inbox_ref_id|idx_inbox_scheduled/],
      ];
      for (const [label, sql, params, expectedIdx] of ownerRailSpecs) {
        const plan = explainPlan(writer.raw, sql, params).map((r) => r.detail).join('\n');
        assert.match(plan, expectedIdx, `[${phase}] ${label} must match ${expectedIdx}, got:\n${plan}`);
        assert.doesNotMatch(plan, /\bSCAN\s+(?:TABLE\s+)?inbox\b/i, `[${phase}] ${label} must not SCAN inbox, got:\n${plan}`);
      }

      // 5. gateway-agents-ro: latest IM inbound conversation prefix seek (no reverse SCAN inbox)
      const latestInboundPlan = explainPlan(
        writer.raw,
        buildLatestInboundByPrefixSql(true),
        buildLatestInboundByPrefixParams('feishu'),
      )
        .map((r) => r.detail)
        .join('\n');
      assert.match(
        latestInboundPlan,
        /SEARCH inbox USING INDEX idx_inbox_sender_created_seq_desc/,
        `[${phase}] buildLatestInboundByPrefixSql must use idx_inbox_sender_created_seq_desc, got:\n${latestInboundPlan}`,
      );
      assert.doesNotMatch(
        latestInboundPlan,
        /\bSCAN\s+(?:TABLE\s+)?inbox\b/i,
        `[${phase}] buildLatestInboundByPrefixSql must not SCAN inbox, got:\n${latestInboundPlan}`,
      );

      // 6. monitor-spend: window, all, window-chunk, and rowid-chunk SQL
      for (const [label, sql, params, expectedIdx] of [
        ['MONITOR_SPEND_MSG_WINDOW_SQL', MONITOR_SPEND_MSG_WINDOW_SQL, [now - 86_400_000], /idx_messages_kind_created/],
        ['MONITOR_SPEND_MSG_ALL_SQL', MONITOR_SPEND_MSG_ALL_SQL, [], /idx_messages_kind_created/],
        ['MONITOR_SPEND_MSG_WINDOW_CHUNK_SQL', MONITOR_SPEND_MSG_WINDOW_CHUNK_SQL, ['assistant', now - 86_400_000, 0, 500], /idx_messages_kind_created/],
        ['MONITOR_SPEND_MSG_ALL_ROWID_CHUNK_SQL', MONITOR_SPEND_MSG_ALL_ROWID_CHUNK_SQL, [0, 9999, 500], /INTEGER PRIMARY KEY/],
      ] as const) {
        const plan = explainPlan(writer.raw, sql, params).map((r) => r.detail).join('\n');
        assert.match(plan, expectedIdx, `[${phase}] ${label} must match ${expectedIdx}, got:\n${plan}`);
        assert.doesNotMatch(plan, /\bSCAN\s+(?:TABLE\s+)?(?:messages_meta|mm)\b/i, `[${phase}] ${label} must not SCAN messages_meta, got:\n${plan}`);
      }

      // 7. Historical feed rowid pagination & agent messages fingerprint
      for (const [label, sql, params, expectedIdx] of [
        ['HIST_FEED_AFTER_SQL', HIST_FEED_AFTER_SQL, [2500, 100], /SEARCH messages_meta USING INDEX idx_messages_feed_rowid .*rowid>\?/],
        ['HIST_FEED_BEFORE_SQL', HIST_FEED_BEFORE_SQL, [2500, 100], /SEARCH messages_meta USING INDEX idx_messages_feed_rowid .*rowid<\?/],
        ['buildAgentMessagesFingerprintSql', buildAgentMessagesFingerprintSql('?, ?'), ['agent1', 'agent2'], /idx_messages_actor/],
      ] as const) {
        const plan = explainPlan(writer.raw, sql, params).map((r) => r.detail).join('\n');
        assert.match(plan, expectedIdx, `[${phase}] ${label} must match ${expectedIdx}, got:\n${plan}`);
      }
    };

    check('pre-ANALYZE');
    writer.raw.exec('ANALYZE');
    check('post-ANALYZE');
  });

  it('self-test: catches unindexed full-table SCAN on large tables (messages_meta and inbox)', () => {
    const badMsgPlan = explainPlan(
      writer.raw,
      `SELECT id FROM messages_meta WHERE json_extract(meta, '$.issue') = ?`,
      ['I1'],
    );
    const msgViolations = findForbiddenScans(badMsgPlan);
    assert.ok(
      msgViolations.some((v) => v.includes('SCAN messages_meta')),
      `Expected gate to flag SCAN messages_meta, got: ${JSON.stringify(badMsgPlan)}`,
    );

    const badInboxPlan = explainPlan(
      writer.raw,
      `SELECT payload FROM inbox WHERE sender_id LIKE ? ORDER BY seq DESC LIMIT 1`,
      ['im:feishu:%'],
    );
    const inboxViolations = findForbiddenScans(badInboxPlan);
    assert.ok(
      inboxViolations.some((v) => v.includes('SCAN inbox')),
      `Expected gate to flag SCAN inbox for unindexed LIKE prefix, got: ${JSON.stringify(badInboxPlan)}`,
    );
  });
});
