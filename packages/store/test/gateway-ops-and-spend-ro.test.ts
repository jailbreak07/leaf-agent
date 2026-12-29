import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { openKernelDb } from '../../kernel/src/index.ts';
import {
  RUNNING_ACTORS_SQL,
  batchLoadSyncActorsByIds,
  batchLoadSyncInboxFeedExtras,
  batchLoadSyncInboxRowsBySeqs,
  batchLoadSyncIssueDepsByIds,
  batchLoadSyncIssuesByIds,
  batchLoadSyncMessageMetaByIds,
  getMonitorSpendQueries,
  hasActiveActorNameCollisionInDb,
  hasActiveDiscoveryWorkInDb,
  hasDiscoveryReplyInDb,
  hasReroutedIssueSayInflight,
  hasUnresolvedPendingOwnerRequest,
  isSqliteExclusivelyLocked,
  isTerminalActorInDb,
  openReadOnlyDb,
  queryActionableQueueDepth,
  queryActiveActorHierarchyRows,
  queryActiveIssueWorkerRows,
  queryActiveResourceWorkers,
  queryActiveRootActorRows,
  queryActiveRootWorkspaceJsons,
  queryActiveWorktreeLeases,
  queryActorByNamePriority,
  queryAllSyncIssueDeps,
  queryDiagnosticsAssistantTurnTelemetry,
  queryDiagnosticsEngineHealthErrors,
  queryDiagnosticsFailedTurnAttempts,
  queryDiagnosticsRecentFailures,
  queryDiagnosticsRunnerCount,
  queryDiagnosticsSystemAlerts,
  queryDiscardWorktreeActorRows,
  queryHeldOrActiveActorRows,
  queryIssueDiffTestMessages,
  queryIssueWorktreeCandidateRows,
  queryLatestDiscoveryInput,
  queryLiveDbEpoch,
  queryLiveHistoryCounts,
  queryReroutedIssueSayTargetActorIds,
  queryRunningActorIds,
  querySyncMinSeq,
  queryUnpinnedNoteIds,
} from '../src/index.ts';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('@leaf/store gateway ops & monitor-spend read-only queries', () => {
  it('serves ops, resources, workspace-history, diagnostics, and monitor-spend queries over a read-only handle', (t) => {
    const dir = makeTmpDir('leaf-store-gw-ops-');
    const dbPath = path.join(dir, 'state.db');
    const kdb = openKernelDb(dbPath);
    t.after(() => {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const now = 1_750_000_000_000;
    kdb.raw
      .prepare(`INSERT OR REPLACE INTO kernel_meta (key, val, updated_at) VALUES ('db_epoch', 'epoch-test-1', ?)`)
      .run(now);
    kdb.raw
      .prepare(
        `INSERT OR REPLACE INTO kernel_meta (key, val, updated_at) VALUES ('runner_capacity', '{"runnerCount":3}', ?)`,
      )
      .run(now);
    kdb.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, status, model, budget_cents, spent_cents, updated_at)
         VALUES ('root', 'root', 'Master', 'running', 'openai/gpt-5', -1, 15, ?),
                ('worker-done', 'worker', 'DoneWorker', 'exited', 'openai/gpt-5', -1, 5, ?)`,
      )
      .run(now, now - 10_000);
    kdb.raw
      .prepare(`INSERT INTO issues (id, num, title, status, created_at, updated_at) VALUES ('I1', 1, 'Sample', 'todo', ?, ?)`)
      .run(now, now);
    kdb.raw
      .prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, created_at)
         VALUES ('root', 'user', 'message', '{"body":"hello"}', 'now', ?, ?),
                ('root', 'system', 'alert', '{"code":"RATE_LIMIT","reason":"429"}', 'now', ?, ?)`,
      )
      .run(now - 500, now - 500, now - 200, now - 200);
    kdb.raw
      .prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, meta, token_count, cost_cents, created_at)
         VALUES ('m1', 'root', 't1', 'assistant', 'assistant', 'hi', '{"runtimeMode":"api","driverId":"http-api","usage":{"inputTokens":120,"outputTokens":30}}', 150, 4, ?)`,
      )
      .run(now - 100);
    kdb.raw
      .prepare(
        `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, attempt_num, status, started_at, updated_at, settled_at, steps_completed, failure_reason)
         VALUES ('att-1', 'root', 't1', 1, 1, 'failed', ?, ?, ?, 2, 'rate limit 429')`,
      )
      .run(now - 1_000, now - 100, now - 100);

    const roDb = openReadOnlyDb(dbPath);
    t.after(() => roDb.close());

    assert.equal(isTerminalActorInDb(roDb, 'root'), false);
    assert.equal(isTerminalActorInDb(roDb, 'worker-done'), true);
    assert.equal(isTerminalActorInDb(roDb, 'missing-actor'), true);

    assert.equal(queryLiveDbEpoch(roDb), 'epoch-test-1');
    assert.deepEqual(queryLiveHistoryCounts(roDb), { issues: 1, messages: 3 });

    assert.equal(queryActionableQueueDepth(roDb, now), 2);
    const workers = queryActiveResourceWorkers(roDb, now - 60_000, 10);
    assert.ok(workers);
    assert.equal(workers.activeRows.length, 1);
    assert.equal(workers.activeRows[0]?.id, 'root');
    assert.deepEqual(workers.tokenMap.get('root'), { tokens: 150, rows: 1 });

    assert.equal(queryDiagnosticsRunnerCount(roDb), 3);
    const failures = queryDiagnosticsRecentFailures(roDb, 10);
    assert.equal(failures.length, 1);
    assert.equal(failures[0]?.turn_id, 't1');
    const telemetry = queryDiagnosticsAssistantTurnTelemetry(roDb, 'root', 't1');
    assert.equal(telemetry?.mode, 'api');
    assert.equal(telemetry?.driver, 'http-api');
    assert.equal(queryDiagnosticsSystemAlerts(roDb, 5).length, 1);
    assert.equal(queryDiagnosticsFailedTurnAttempts(roDb, 10).length, 1);
    assert.ok(Array.isArray(queryDiagnosticsEngineHealthErrors(roDb, 4)));

    const spendQueries = getMonitorSpendQueries(roDb);
    assert.equal(spendQueries.readActorsWatermark().cnt, 2);
    assert.equal(spendQueries.readActorsBase().length, 2);
    assert.equal(spendQueries.readMaxMessageCreatedAt(), now - 100);
    const msgs = spendQueries.readMessagesAllChunk(0, 100, 10);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0]?.actor_id, 'root');

    // Real meta.usage takes precedence over short summary token_count, mirrored apiSpend is never double-counted,
    // and in-flight api_spend / provider_spend_accounting rows contribute tokens before reply finalization.
    kdb.raw
      .prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, meta, token_count, cost_cents, created_at)
         VALUES ('m2', 'root', 't2', 'assistant', 'assistant', 'brief', '{"usage":{"inputTokens":140000,"outputTokens":10000}}', 142, 10, ?),
                ('m3-mirrored', 'root', 't3', 'assistant', 'assistant', 'brief', '{"apiSpend":true,"usage":{"inputTokens":90000,"outputTokens":5000}}', 100, 5, ?)`,
      )
      .run(now - 50, now - 40);
    kdb.raw
      .prepare(
        `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
         VALUES ('acc-t3', 'root', 5000000, 5, 0, ?, '{"inputTokens":90000,"outputTokens":5000}')`,
      )
      .run(now - 40);
    const updatedWorkers = queryActiveResourceWorkers(roDb, now - 60_000, 10);
    assert.ok(updatedWorkers);
    assert.deepEqual(updatedWorkers.tokenMap.get('root'), { tokens: 150 + 150_000 + 95_000, rows: 3 });
  });

  it('isSqliteExclusivelyLocked detects exclusive SQLite lock files and returns false when absent or unlocked', (t) => {
    const dir = makeTmpDir('leaf-store-lock-probe-');
    const lockPath = path.join(dir, 'node.cli.lock');
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    assert.equal(isSqliteExclusivelyLocked(lockPath), false);

    const holder = new DatabaseSync(lockPath);
    t.after(() => holder.close());
    holder.exec('PRAGMA user_version = 1;');
    assert.equal(isSqliteExclusivelyLocked(lockPath), false);

    holder.exec('BEGIN EXCLUSIVE;');
    try {
      assert.equal(isSqliteExclusivelyLocked(lockPath), true);
    } finally {
      holder.exec('ROLLBACK;');
    }
    assert.equal(isSqliteExclusivelyLocked(lockPath), false);
  });

  it('serves agent hierarchy, issue-worker, rerouted issue_say, name-lookup, collision, and running-actor queries', (t) => {
    const dir = makeTmpDir('leaf-store-gw-agents-ops-');
    const dbPath = path.join(dir, 'state.db');
    const kdb = openKernelDb(dbPath);
    t.after(() => {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const now = 1_750_000_000_000;
    kdb.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, issue_id, status, model, budget_cents, spent_cents, updated_at)
         VALUES ('root', 'root', 'Primary', NULL, NULL, 'running', 'openai/gpt-5', -1, 0, ?),
                ('w-run', 'worker', 'SharedName', 'root', 'I7', 'running', 'openai/gpt-5', -1, 0, ?),
                ('w-idle', 'worker', 'SharedName', 'root', 'I7', 'idle', 'openai/gpt-5', -1, 0, ?),
                ('w-other', 'worker', 'OtherWorker', 'root', 'I8', 'running', 'openai/gpt-5', -1, 0, ?),
                ('w-done', 'worker', 'DoneWorker', 'root', 'I7', 'exited', 'openai/gpt-5', -1, 0, ?)`,
      )
      .run(now, now - 100, now, now - 50, now - 200);
    kdb.raw
      .prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, dedup_key, payload, read_urgency, deliver_at, created_at)
         VALUES ('w-run', 'user', 'issue_say', 'I7', 'cmid:m-1', '{"body":"stop"}', 'now', ?, ?),
                ('root', 'user', 'issue_say', 'I7', 'cmid:m-2', '{"body":"stay"}', 'now', ?, ?)`,
      )
      .run(now, now, now, now);

    const roDb = openReadOnlyDb(dbPath);
    t.after(() => roDb.close());

    assert.match(RUNNING_ACTORS_SQL, /SELECT id FROM actors/i);
    const running = queryRunningActorIds(roDb);
    assert.ok(running);
    assert.deepEqual([...running].sort(), ['root', 'w-other', 'w-run']);

    const hierarchy = queryActiveActorHierarchyRows(roDb);
    assert.ok(hierarchy);
    assert.deepEqual(
      hierarchy.map((r) => r.id).sort(),
      ['root', 'w-idle', 'w-other', 'w-run'],
    );

    const issueWorkers = queryActiveIssueWorkerRows(roDb, 'i7', 'root');
    assert.deepEqual(
      issueWorkers.map((r) => r.id).sort(),
      ['w-idle', 'w-run'],
    );
    assert.deepEqual(
      queryActiveIssueWorkerRows(roDb, 'I7', 'w-run').map((r) => r.id),
      ['w-idle'],
    );

    assert.deepEqual(queryReroutedIssueSayTargetActorIds(roDb, 'i7', 'root', ['m-1', 'm-2']), ['w-run']);
    assert.equal(hasReroutedIssueSayInflight(roDb, 'i7', 'root', ['m-1']), true);
    assert.equal(hasReroutedIssueSayInflight(roDb, 'i7', 'root', ['m-2']), false);
    assert.equal(hasReroutedIssueSayInflight(roDb, 'i7', 'root', []), false);

    // Running actor wins priority lookup over newer idle actor with the same name
    const byName = queryActorByNamePriority(roDb, 'SharedName');
    assert.equal(byName?.id, 'w-run');
    assert.equal(queryActorByNamePriority(roDb, 'DoesNotExist'), null);

    // Collision matches active actor IDs and active root name, ignores self and terminal actors
    assert.equal(hasActiveActorNameCollisionInDb(roDb, 'w-run', 'primary'), true);
    assert.equal(hasActiveActorNameCollisionInDb(roDb, 'root', 'primary'), false);
    assert.equal(hasActiveActorNameCollisionInDb(roDb, 'w-run', 'w-idle'), true);
    assert.equal(hasActiveActorNameCollisionInDb(roDb, 'w-run', 'w-done'), false);

    // Minimal mock/null DB safety
    assert.equal(queryRunningActorIds(null), null);
    assert.equal(queryActiveActorHierarchyRows(undefined), null);
    assert.deepEqual(queryActiveIssueWorkerRows(null, 'I7', 'root'), []);
    assert.deepEqual(queryReroutedIssueSayTargetActorIds(null, 'I7', 'root', ['m-1']), []);
    assert.equal(hasReroutedIssueSayInflight(null, 'I7', 'root', ['m-1']), false);
    assert.equal(queryActorByNamePriority(null, 'Primary'), null);
    assert.equal(hasActiveActorNameCollisionInDb(null, 'root', 'primary'), null);
  });

  it('serves route ops, issue-diff, discovery, and sync-compat read-only queries with null-db guards', (t) => {
    const dir = makeTmpDir('leaf-store-gw-routes-ro-');
    const dbPath = path.join(dir, 'state.db');
    const kdb = openKernelDb(dbPath);
    t.after(() => {
      kdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const now = 1_750_000_000_000;
    const wsRoot = JSON.stringify({ kind: 'dir', root: '/tmp/repo-root' });
    const wsWorker = JSON.stringify({ kind: 'worktree', root: '/tmp/repo-wt', repo: '/tmp/repo-root', branch: 'leaf/w1' });

    kdb.raw
      .prepare(`INSERT OR REPLACE INTO kernel_meta (key, val, updated_at) VALUES ('min_retained_sync_seq', '5', ?)`)
      .run(now);
    kdb.raw
      .prepare(
        `INSERT INTO actors (id, kind, name, parent_id, issue_id, status, work_dir, workspace_json, model, budget_cents, spent_cents, updated_at)
         VALUES ('root', 'root', 'Primary', NULL, NULL, 'idle', '/tmp/repo-root', ?, 'openai/gpt-5', -1, 0, ?),
                ('w-held', 'worker', 'HeldWorker', 'root', 'I10', 'held', '/tmp/repo-wt', ?, 'openai/gpt-5', -1, 0, ?),
                ('w-wait', 'worker', 'WaitWorker', 'root', 'I11', 'waiting', NULL, NULL, 'openai/gpt-5', -1, 0, ?),
                ('w-done', 'worker', 'DoneWorker', 'root', 'I10', 'exited', NULL, NULL, 'openai/gpt-5', -1, 0, ?)`,
      )
      .run(wsRoot, now, wsWorker, now - 10, now - 20, now - 30);

    kdb.raw
      .prepare(
        `INSERT INTO issues (id, num, title, status, created_at, updated_at)
         VALUES ('I10', 10, 'Primary issue', 'doing', ?, ?),
                ('I11', 11, 'Blocker issue', 'todo', ?, ?)`,
      )
      .run(now, now, now, now);
    kdb.raw
      .prepare(`INSERT INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES ('I10', 'I11', ?)`)
      .run(now);
    kdb.raw
      .prepare(
        `INSERT INTO sync_actions (seq, entity_type, entity_id, op, payload, ts)
         VALUES (3, 'issue', 'I10', 'upsert', '{}', ?),
                (7, 'issue', 'I11', 'upsert', '{}', ?)`,
      )
      .run(now, now);

    const discSeq = Number(
      kdb.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
           VALUES ('root', 'user', 'user_message', NULL, '{"discovery":{"id":"disc-1"},"clientMutationId":"cm-disc"}', 'now', ?, ?)`,
        )
        .run(now, now).lastInsertRowid,
    );
    kdb.raw
      .prepare(
        `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, attempt_num, status, started_at, updated_at, settled_at)
         VALUES ('att-d1', 'root', 'turn-d1', 2, 1, 'running', ?, ?, NULL)`,
      )
      .run(now, now);
    kdb.raw
      .prepare(
        `INSERT INTO turn_attempt_inbox (actor_id, attempt_id, inbox_seq, attempt_num, status, updated_at)
         VALUES ('root', 'att-d1', ?, 1, 'running', ?)`,
      )
      .run(discSeq, now);
    kdb.raw
      .prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
         VALUES ('user', 'root', 'reply', NULL, '{"turnId":"turn-d1","body":"done"}', 'now', ?, ?)`,
      )
      .run(now + 10, now + 10);

    const reqSeq = Number(
      kdb.raw
        .prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
           VALUES ('user', 'root', 'issue_request', 'I10', '{"body":"confirm?"}', 'now', ?, ?)`,
        )
        .run(now + 60_000, now).lastInsertRowid,
    );
    kdb.raw
      .prepare(
        `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at)
         VALUES (?, 'I10', 1, 'root', 'confirm?', ?)`,
      )
      .run(reqSeq, now);

    kdb.raw
      .prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, meta, created_at)
         VALUES ('note-pinned', 'root', 't0', 'assistant', 'note', 'pinned', '{"systemPin":1}', ?),
                ('note-unpinned', 'root', 't0', 'assistant', 'note', 'unpinned', '{"systemPin":0,"unpinnedAt":1750000000005}', ?),
                ('msg-ok', 'w-held', 't1', 'assistant', 'assistant', 'test ok', '{}', ?),
                ('msg-retry', 'w-held', 't2', 'assistant', 'assistant', 'retry', '{"turnRetry":1}', ?),
                ('msg-int', 'w-held', 't3', 'assistant', 'turn_interrupted', 'interrupted', '{}', ?)`,
      )
      .run(now, now + 1, now + 2, now + 3, now + 4);

    kdb.raw
      .prepare(
        `INSERT INTO worktree_leases (lease_id, node_id, actor_id, turn_id, worktree_path, branch, lease_epoch, status, acquired_at, heartbeat_at, expires_at)
         VALUES ('lease-1', 'node-1', 'w-held', NULL, '/tmp/repo-wt', 'leaf/w1', 1, 'active', ?, ?, ?)`,
      )
      .run(now, now, now + 60_000);

    const roDb = openReadOnlyDb(dbPath);
    t.after(() => roDb.close());

    assert.equal(hasUnresolvedPendingOwnerRequest(roDb, 'I10', now), true);
    assert.equal(hasUnresolvedPendingOwnerRequest(roDb, 'I11', now), false);

    assert.deepEqual(queryUnpinnedNoteIds(roDb, 10), ['note-unpinned']);

    const roots = queryActiveRootActorRows<{ id: string }>(roDb, 'id');
    assert.deepEqual(roots?.map((r) => r.id), ['root']);
    const heldOnly = queryHeldOrActiveActorRows<{ id: string }>(roDb, false, 'id');
    assert.deepEqual(heldOnly?.map((r) => r.id), ['w-held']);
    const activeAll = queryHeldOrActiveActorRows<{ id: string }>(roDb, true, 'id');
    assert.deepEqual(activeAll?.map((r) => r.id).sort(), ['root', 'w-held', 'w-wait']);

    const diffMsgs = queryIssueDiffTestMessages(roDb, 'w-held', 20);
    assert.deepEqual(diffMsgs?.map((m) => m.id), ['msg-ok']);

    const discardActors = queryDiscardWorktreeActorRows(roDb, 'w-held');
    assert.ok(discardActors.some((a) => a.id === 'w-held' && a.workspace_json === wsWorker));
    const leases = queryActiveWorktreeLeases(roDb, now);
    assert.equal(leases.length, 1);
    assert.equal(leases[0]?.lease_id, 'lease-1');
    assert.deepEqual(queryActiveRootWorkspaceJsons(roDb, 16), [wsRoot]);
    const worktreeCandidates = queryIssueWorktreeCandidateRows(roDb, 'I10', 'w-held');
    assert.deepEqual(worktreeCandidates.map((r) => r.id), ['w-held', 'w-done']);

    const discInput = queryLatestDiscoveryInput(roDb, discSeq, 'root', 'disc-1');
    assert.ok(discInput);
    assert.equal(discInput.turn_id, 'turn-d1');
    assert.equal(hasDiscoveryReplyInDb(roDb, discSeq, 'root', discInput), true);
    assert.equal(hasActiveDiscoveryWorkInDb(roDb, 'root', 'canary-actor'), true);

    assert.equal(querySyncMinSeq(roDb), 5);
    assert.equal(queryAllSyncIssueDeps(roDb).length, 1);
    assert.equal(batchLoadSyncInboxFeedExtras(roDb, [discSeq], 'console_seen_at').length, 1);
    assert.equal(batchLoadSyncIssuesByIds<{ id: string }>(roDb, ['I10']).length, 1);
    assert.equal(batchLoadSyncIssueDepsByIds(roDb, ['I10']).length, 1);
    assert.equal(batchLoadSyncInboxRowsBySeqs<{ seq: number }>(roDb, [discSeq, reqSeq], 'console_seen_at').length, 2);
    assert.equal(batchLoadSyncMessageMetaByIds<{ id: string }>(roDb, ['msg-ok']).length, 1);
    assert.equal(batchLoadSyncActorsByIds<{ id: string }>(roDb, ['root', 'w-held'], 'id').length, 2);

    // Mock/null DB safety
    assert.equal(queryLiveDbEpoch(null), null);
    assert.equal(hasUnresolvedPendingOwnerRequest(null, 'I10', now), false);
    assert.deepEqual(queryUnpinnedNoteIds(null, 10), []);
    assert.equal(queryActiveRootActorRows(null), null);
    assert.equal(queryHeldOrActiveActorRows(null, false), null);
    assert.equal(queryIssueDiffTestMessages(null, 'w-held'), null);
    assert.deepEqual(queryDiscardWorktreeActorRows(null, 'w-held'), []);
    assert.deepEqual(queryActiveWorktreeLeases(null, now), []);
    assert.deepEqual(queryActiveRootWorkspaceJsons(null), []);
    assert.deepEqual(queryIssueWorktreeCandidateRows(null, 'I10', 'w-held'), []);
    assert.equal(queryLatestDiscoveryInput(null, 1, 'root', 'disc-1'), undefined);
    assert.equal(hasDiscoveryReplyInDb(null, 1, 'root', discInput), false);
    assert.equal(hasActiveDiscoveryWorkInDb(null, 'root', 'canary-actor'), false);
    assert.equal(querySyncMinSeq(null), 0);
    assert.deepEqual(queryAllSyncIssueDeps(null), []);
    assert.deepEqual(batchLoadSyncInboxFeedExtras(null, [1], 'console_seen_at'), []);
    assert.deepEqual(batchLoadSyncIssuesByIds(null, ['I10']), []);
    assert.deepEqual(batchLoadSyncIssueDepsByIds(null, ['I10']), []);
    assert.deepEqual(batchLoadSyncInboxRowsBySeqs(null, [1], 'console_seen_at'), []);
    assert.deepEqual(batchLoadSyncMessageMetaByIds(null, ['msg-ok']), []);
    assert.deepEqual(batchLoadSyncActorsByIds(null, ['root']), []);
  });
});
