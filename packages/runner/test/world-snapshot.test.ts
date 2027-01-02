import { collectHarnessTurnInboxBatch } from '../src/harness-turn-goal.ts';
import { hydrateTurnContext } from './helpers/mock-turn-context.ts';
import { renderWorldFrame } from '../src/world-delta.ts';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openKernelDb, RetentionGc, RUNNER_CAPACITY_META_KEY } from '../../kernel/src/index.ts';
import { findPriorDelegateSession, isPreCompactSessionId } from '../src/harness-session-continuity.ts';
import { budgetInboxBatch, formatChannelEnvelope } from '../src/harness-inbox-format.ts';
import { buildHarnessTurnPrompts } from '../src/harness-turn-settlement/prompt-assembly.ts';
import {
  buildWorldSnapshot,
  buildWorldSnapshotWithDigest,
  MAX_RUNTIMES_SECTION_TOKENS,
  MAX_WORLD_SNAPSHOT_TOKENS,
} from '../src/world-snapshot.ts';
import { estimateTokens } from '../../platform/src/index.ts';
import { queryIssueList } from '../../store/src/index.ts';
import { createTestStore } from './helpers/kernel.ts';

describe('<world> snapshot: W1 worker pruning, wait folding & GC-immune digest stability', () => {
  it('keeps dormant issue sessions in the root world past both pruning limits and scopes native resume keys', () => {
    const env = createTestStore();
    try {
      env.db.raw.exec(`
        INSERT INTO actors(id,kind,name,parent_id,status,issue_id,updated_at) VALUES
          ('boss','root','Coordinator',NULL,'idle',NULL,1),
          ('writer','worker','Writer','boss','idle','I1',1),
          ('artist','worker','Artist','boss','idle','I1',1),
          ('helper','worker','Tester','boss','idle','I1',1);
        INSERT INTO issues(id,num,title,status,assignee_id,lead_actor_id,lead_epoch,created_at,updated_at)
          VALUES ('I1',1,'Design','doing','boss','writer',1,1,1);
        INSERT INTO actor_issue_sessions(actor_id,issue_id,role,created_at) VALUES
          ('writer','I1','lead',1),('artist','I1','candidate',1),('helper','I1','ephemeral',1);
        INSERT INTO messages_meta(id,actor_id,role,kind,created_at,meta)
          VALUES ('turn','writer','assistant','delegate',1,'{"externalSessionId":"original","continuationKey":"codex"}');
      `);
      const nowMs = 2_000_000_000_000;
      const world = buildWorldSnapshot(env.store, env.store.actors.get('boss')!, { nowMs, maxWarmIdleWorkers: 0 })!;
      assert.match(world, /<doing id="I1"[^>]+responder="writer"/);
      assert.match(world, /<worker id="writer"/);
      assert.match(world, /<worker id="artist"/);
      assert.doesNotMatch(world, /\brole="lead"|\brole="candidate"|\bctx=/);
      assert.doesNotMatch(world, /id="helper"/);
      assert.equal(findPriorDelegateSession(env.store, 'writer', 'codex')?.sessionId, 'original');
      assert.equal(findPriorDelegateSession(env.store, 'writer', 'claude')?.sessionId, null);
    } finally {
      env.cleanup();
    }
  });

  it('adds only discrete retry state to running workers and clears it at settlement', () => {
    const env = createTestStore('leaf-world-retry-');
    try {
      env.db.raw.exec(`
        INSERT INTO actors(id,kind,name,parent_id,status,updated_at) VALUES
          ('agent1','root','Master',NULL,'idle',1), ('w','worker','test','agent1','running',1);
        INSERT INTO turn_attempts(attempt_id,actor_id,turn_id,lease_epoch,attempt_num,max_attempts,status,started_at,updated_at) VALUES
          ('a','w','t1',1,1,4,'failed',1,1), ('b','w','t2',2,2,4,'running',2,2);
        INSERT INTO turn_attempt_inbox(attempt_id,actor_id,inbox_seq,attempt_num,status,failure_reason,updated_at) VALUES
          ('a','w',1,1,'failed','turn_timeout:hard_limit [shell] <SECRET>',1),
          ('b','w',1,2,'running',NULL,2);
      `);
      const snapshot = (nowMs: number) => buildWorldSnapshotWithDigest(env.store, env.store.actors.get('agent1')!, { nowMs });
      const live = snapshot(1000);
      assert.match(live.block!, /<worker id="w".*retry="2\/4" last_err="turn_timeout:hard_limit"/);
      assert.doesNotMatch(live.block!, /SECRET|elapsed/);
      assert.equal(snapshot(60000).digest, live.digest);
      env.db.raw.exec("UPDATE turn_attempts SET status='completed' WHERE attempt_id='b'");
      assert.doesNotMatch(snapshot(60000).block!, /retry=|last_err=/);
      assert.notEqual(snapshot(60000).digest, live.digest);
    } finally {
      env.cleanup();
    }
  });

  it('keeps <world> block and digest byte-identical with thousands of resumable workers and during terminal deletion', () => {
    const env = createTestStore('leaf-world-digest-');
    try {
      const now = 2_000_000_000_000;
      const minMs = 60_000;
      const hourMs = 3_600_000;
      const dayMs = 86_400_000;

      const insActor = env.db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, project_id, status, issue_id, workspace_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insActor.run('agent1', 'root', 'Master', null, null, 'idle', null, null, now);
      env.db.raw
        .prepare(`INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at) VALUES ('I4300', 4300, 'Context noise', 'doing', 1, 'agent1', ?, ?)`)
        .run(now - 5 * dayMs, now - 5 * minMs);

      insActor.run('w-run-1', 'worker', 'Runner 1', 'agent1', 'agent1', 'running', 'I4300', null, now - 2 * minMs);
      insActor.run('w-warm-1', 'worker', 'Warm 1', 'agent1', 'agent1', 'idle', 'I4300', null, now - 10 * minMs);
      insActor.run('w-done-recent', 'worker', 'Recent Done', 'agent1', 'agent1', 'exited', 'I4300', null, now - 5 * minMs);
      const baseline = buildWorldSnapshotWithDigest(env.store, env.store.actors.get('agent1')!, { nowMs: now });
      const worldIssueId = ['I', '4300'].join('');
      for (let i = 0; i < 2000; i += 1) {
        insActor.run(`w-zombie-idle-${i}`, 'worker', `Zombie ${i}`, 'agent1', 'agent1', 'idle', worldIssueId, null, now - 3 * dayMs - i * 1_000);
      }
      for (let i = 0; i < 120; i += 1) {
        insActor.run(`w-hist-closed-${i}`, 'worker', `Hist ${i}`, 'agent1', 'agent1', i % 2 === 0 ? 'closed' : 'killed', 'I4300', null, now - 10 * dayMs - i * 1_000);
      }

      const actor = env.store.actors.get('agent1')!;
      const beforeGc = buildWorldSnapshotWithDigest(env.store, actor, { nowMs: now });
      assert.equal(beforeGc.block, baseline.block);
      assert.equal(beforeGc.digest, baseline.digest);
      assert.ok(beforeGc.block && beforeGc.digest);
      assert.ok(beforeGc.block.includes('id="w-run-1"') && beforeGc.block.includes('id="w-warm-1"') && beforeGc.block.includes('id="w-done-recent"'));
      assert.equal(beforeGc.block.includes('w-zombie-idle-'), false);
      assert.equal(beforeGc.block.includes('w-hist-closed-'), false);
      assert.equal(beforeGc.block.includes('truncated='), false);

      const gcRes = new RetentionGc(env.db).reapIdleWorkersInTx(now);
      assert.equal(gcRes.closedWorkerIds.length, 0);
      assert.equal(gcRes.deletedWorkerIds.length, 100);

      const afterGc = buildWorldSnapshotWithDigest(env.store, actor, { nowMs: now });
      assert.equal(afterGc.block, beforeGc.block);
      assert.equal(afterGc.digest, beforeGc.digest);
    } finally {
      env.cleanup();
    }
  });

  it('enforces W1 visibility windows, open-issue warm worktree preservation, hint-free agent wait folding & empty suppression', () => {
    const env = createTestStore('leaf-world-w1-');
    try {
      const now = 2_000_000_000_000;
      const minMs = 60_000;
      const hourMs = 3_600_000;
      const insActor = env.db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, issue_id, workspace_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insActor.run('agent1', 'root', 'Master', null, 'idle', null, null, now);
      env.db.raw
        .prepare(`INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at) VALUES ('I50', 50, 'Open task', 'doing', 1, 'agent1', ?, ?), ('I51', 51, 'Closed task', 'done', 1, 'agent1', ?, ?)`)
        .run(now - 12 * hourMs, now - hourMs, now - 12 * hourMs, now - 2 * hourMs);

      const wtJson = (branch: string) => JSON.stringify({ kind: 'worktree', id: branch, root: `/tmp/${branch}`, repo: '/tmp/repo', branch, writeScope: ['packages/'] });
      const mergedNoneJson = JSON.stringify({ kind: 'none', pendingCleanup: { id: 'old', root: '/tmp/old', repo: '/tmp/repo', branch: 'leaf/already-merged', writeScope: ['packages/'], origin: 'merge' } });
      const dirWsJson = JSON.stringify({ kind: 'dir', root: '/tmp/repo' });

      insActor.run('w-running', 'worker', 'Run', 'agent1', 'running', null, null, now - 5 * hourMs);
      insActor.run('w-waiting', 'worker', 'Wait', 'agent1', 'waiting', null, null, now - 5 * hourMs);
      insActor.run('w-held', 'worker', 'Held', 'agent1', 'held', null, null, now - 5 * hourMs);
      insActor.run('w-waited-hintfree', 'worker', 'WaitedNoHint', 'agent1', 'idle', null, null, now - 5 * hourMs);
      insActor.run('w-waited-withhint', 'worker', 'WaitedHint', 'agent1', 'idle', null, null, now - 5 * hourMs);
      insActor.run('w-wt-open-warm', 'worker', 'WTOpenWarm', 'agent1', 'idle', 'I50', wtJson('leaf/open-warm'), now - 2 * hourMs);
      insActor.run('w-wt-idle-stale', 'worker', 'WTIdleStale', 'agent1', 'idle', 'I50', wtJson('leaf/stale-epic'), now - 10 * hourMs);
      insActor.run('w-wt-closed-done', 'worker', 'WTClosedDone', 'agent1', 'idle', 'I51', wtJson('leaf/closed-done'), now - 10 * minMs);
      insActor.run('w-wt-exited-old', 'worker', 'WTExitedOld', 'agent1', 'exited', 'I50', wtJson('leaf/exited-old'), now - 10 * hourMs);

      insActor.run('w-merged-old', 'worker', 'MergedOld', 'agent1', 'idle', null, mergedNoneJson, now - 2 * hourMs);
      insActor.run('w-dir-old', 'worker', 'DirOld', 'agent1', 'idle', null, dirWsJson, now - 2 * hourMs);
      insActor.run('w-idle-31m', 'worker', 'Idle31m', 'agent1', 'idle', null, null, now - 31 * minMs);
      insActor.run('w-killed-wt-old', 'worker', 'KilledOld', 'agent1', 'killed', null, wtJson('leaf/killed-old'), now - 20 * minMs);
      insActor.run('w-closed-20m', 'worker', 'Closed20m', 'agent1', 'closed', null, null, now - 20 * minMs);

      for (let i = 0; i < 7; i += 1) insActor.run(`w-warm-${i}`, 'worker', `Warm ${i}`, 'agent1', 'idle', null, null, now - (20 - i) * minMs);
      for (let i = 0; i < 6; i += 1) insActor.run(`w-fin-${i}`, 'worker', `Fin ${i}`, 'agent1', 'exited', null, null, now - (12 - i) * minMs);

      const insWait = env.db.raw.prepare(
        `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at) VALUES (?, 'agent1', ?, ?, ?, ?, 'waiting', ?)`,
      );
      insWait.run('wt-1', 'agent', 'w-waited-hintfree', null, '', now - minMs);
      insWait.run('wt-2', 'agent', 'w-waited-withhint', null, 'review diff when done', now - minMs);
      insWait.run('wt-3', 'until', null, now + hourMs, 'check canary', now - minMs);

      const actor = env.store.actors.get('agent1')!;
      const snap = buildWorldSnapshotWithDigest(env.store, actor, { nowMs: now });
      assert.ok(snap.block && snap.digest);

      for (const id of ['w-running', 'w-waiting', 'w-held', 'w-waited-hintfree', 'w-waited-withhint']) {
        assert.ok(snap.block.includes(`id="${id}"`), `must-keep worker ${id} missing`);
      }
      // 7 recent warm-idle (now-14m..now-20m) + 1 2h open-issue warm worktree -> top 6 by updated_at DESC kept (w-warm-6..w-warm-1)
      for (const id of ['w-wt-idle-stale', 'w-wt-closed-done', 'w-wt-exited-old', 'w-merged-old', 'w-dir-old', 'w-idle-31m', 'w-killed-wt-old', 'w-closed-20m', 'w-warm-0', 'w-wt-open-warm', 'w-fin-0', 'w-fin-1']) {
        assert.equal(snap.block.includes(`id="${id}"`), false, `dropped worker ${id} leaked`);
      }
      assert.ok(snap.block.includes('id="w-warm-6"') && snap.block.includes('id="w-warm-1"'));
      assert.ok(snap.block.includes('id="w-fin-5"') && snap.block.includes('id="w-fin-2"'));
      assert.ok(snap.block.includes('<workers running="1" truncated="4">'));
      assert.ok(snap.block.includes('id="w-waited-hintfree" name="WaitedNoHint" status="idle" waiting="true"'));
      assert.equal(snap.block.includes('target="w-waited-hintfree"'), false);
      assert.ok(snap.block.includes('target="w-waited-withhint"') && snap.block.includes('kind="until"'));
      assert.equal(snap.activeWaitsCount, 3);

      env.db.raw.prepare(`UPDATE actors SET status = 'closed' WHERE id = 'w-fin-0'`).run();
      env.db.raw.prepare(`UPDATE actors SET issue_id = 'I9999' WHERE id = 'w-warm-0'`).run();
      const afterHidden = buildWorldSnapshotWithDigest(env.store, actor, { nowMs: now });
      assert.equal(afterHidden.block, snap.block);
      assert.equal(afterHidden.digest, snap.digest);

      env.db.raw.prepare(`DELETE FROM actor_waits`).run();
      env.db.raw.prepare(`DELETE FROM issues`).run();
      env.db.raw.prepare(`DELETE FROM actors WHERE id != 'agent1'`).run();
      insActor.run('w-stale-only', 'worker', 'StaleOnly', 'agent1', 'closed', null, null, now - 2 * hourMs);
      const emptySnap = buildWorldSnapshotWithDigest(env.store, actor, { nowMs: now });
      assert.equal(emptySnap.block, null);
      assert.equal(emptySnap.digest, null);
    } finally {
      env.cleanup();
    }
  });
});

describe('<world> snapshot: slot capacity, actionable worker ordering & <ready_todo> / backlog projection', () => {
  it('renders <workers running="X" capacity="24"> with actionable first, self-closes at 0/24, and executes 0 JS wall-clock calls', (t) => {
    const env = createTestStore('leaf-world-workers-');
    try {
      const now = 1_750_000_000_000;
      env.db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, status, updated_at) VALUES ('agent1', 'root', 'Master', NULL, 'idle', ?)`).run(now);
      env.db.raw
        .prepare(`INSERT INTO kernel_meta (key, val, updated_at) VALUES (?, ?, ?)`)
        .run(RUNNER_CAPACITY_META_KEY, JSON.stringify({ totalMaxConcurrency: 24, runnerCount: 3, runners: [] }), now);

      const insWorker = env.db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, issue_id, workspace_json, updated_at) VALUES (?, 'worker', ?, 'agent1', ?, ?, ?, ?)`,
      );
      const unmergedWt = JSON.stringify({ kind: 'worktree', root: '/tmp/wt-idle', repo: '/tmp/repo', branch: 'leaf/idle-unmerged/head', writeScope: ['.'] });

      insWorker.run('w-run-older', 'RunOlder', 'running', 'I100', null, now - 60_000);
      insWorker.run('w-queued-busy', 'QueuedBusy', 'idle', 'I101', null, now - 50_000);
      env.db.raw
        .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, read_urgency, deliver_at, drained_at, created_at) VALUES ('w-queued-busy', 'agent1', 'delegate', '{"goal":"run"}', 'now', ?, NULL, ?)`)
        .run(now - 50_000, now - 50_000);
      insWorker.run('w-wt-idle-newer', 'WtIdleNewer', 'idle', 'I102', unmergedWt, now - 5_000);
      insWorker.run('w-warm-idle', 'WarmIdle', 'idle', null, null, now - 2_000);
      insWorker.run('w-killed-recent', 'KilledRecent', 'killed', null, null, now - 1_000);

      const rootActor = env.store.actors.get('agent1')!;
      const dateSpy = t.mock.method(globalThis, 'Date');
      const nowSpy = t.mock.method(Date, 'now');
      const snap = buildWorldSnapshotWithDigest(env.store, rootActor, { nowMs: now });
      t.mock.restoreAll();
      assert.equal(dateSpy.mock.callCount() + nowSpy.mock.callCount(), 0);
      assert.ok(snap.block?.includes('<workers running="2" capacity="24">'));

      const idx = (id: string) => snap.block!.indexOf(`id="${id}"`);
      assert.ok(idx('w-queued-busy') > 0 && idx('w-run-older') > 0);
      // Active (running/queued-busy) MUST rank ahead of warm idle and recently killed workers
      assert.ok(idx('w-run-older') < idx('w-wt-idle-newer') && idx('w-queued-busy') < idx('w-wt-idle-newer'));
      assert.ok(idx('w-wt-idle-newer') < idx('w-killed-recent') && idx('w-warm-idle') < idx('w-killed-recent'));
      insWorker.run('w-held', 'Held', 'held', null, null, now);
      for (let i = 0; i < 83; i++) insWorker.run('busy-' + i, 'x'.repeat(100), 'running', null, null, now);
      const crowded = buildWorldSnapshotWithDigest(env.store, rootActor, { nowMs: now }).block!;
      assert.match(crowded, /truncated="\d+" hint="ctx ps"/);
      // Held + running workers stay prioritized under crowding; idle/killed never evict active workers
      assert.ok(crowded.includes('w-held'));
      assert.ok(crowded.includes('busy-0'));
      assert.equal(crowded.includes('w-wt-idle-newer'), false);
      assert.equal(crowded.includes('w-killed-recent'), false);

      env.db.raw.prepare(`DELETE FROM inbox`).run();
      env.db.raw.prepare(`DELETE FROM actors WHERE id != 'agent1'`).run();
      assert.ok(buildWorldSnapshotWithDigest(env.store, rootActor, { nowMs: now }).block?.includes('<workers running="0" capacity="24" />'));
    } finally {
      env.cleanup();
    }
  });

  it('projects at most 10 strictly dispatchable <ready_todo> items above <doing> and excludes non-dispatchable todos', () => {
    const env = createTestStore('leaf-world-ready-todo-');
    try {
      const now = 1_800_000_000_000;
      const insActor = env.db.raw.prepare(`INSERT INTO actors (id, kind, name, parent_id, status, issue_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
      insActor.run('agent1', 'root', 'Master', null, 'idle', null, now);
      insActor.run('w-busy', 'worker', 'BusyWorker', 'agent1', 'running', 'I206', now);

      const insIssue = env.db.raw.prepare(
        `INSERT INTO issues (id, num, title, status, priority, assignee_id, defer_until, owner_signal, meta, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insIssue.run('I100', 100, 'Umbrella doing parent', 'doing', 1, 'agent1', null, 'quiet', '{}', now, now);
      insIssue.run('I201', 201, 'Blocked by open I100', 'todo', 0, null, null, 'quiet', '{}', now, now);
      env.db.raw.prepare(`INSERT INTO issue_deps (issue_id, blocked_by_id, created_at) VALUES ('I201', 'I100', ?)`).run(now);
      insIssue.run('I202', 202, 'Future defer_until', 'todo', 0, null, now + 60_000, 'quiet', '{}', now, now);
      insIssue.run('I203', 203, 'Permanent defer -1', 'todo', 0, null, -1, 'quiet', '{}', now, now);
      insIssue.run('I204', 204, 'Parked meta stage', 'todo', 0, null, null, 'quiet', '{"stage":"parked"}', now, now);
      insIssue.run('I205', 205, 'Future wakeAt meta', 'todo', 0, null, null, 'quiet', JSON.stringify({ wakeAt: now + 120_000 }), now, now);
      insIssue.run('I206', 206, 'Already bound to running worker', 'todo', 0, 'agent1', null, 'quiet', '{}', now, now);
      insIssue.run('I208', 208, 'Owner signal needs_decision', 'todo', 0, null, null, 'needs_decision', '{}', now, now);
      insIssue.run('I210', 210, 'Open delivered owner_request', 'todo', 0, 'agent1', null, 'notify', '{}', now, now);
      const reqSeq = Number(
        env.db.raw
          .prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at) VALUES ('user', 'agent1', 'issue_say', 'I210', '{"text":"Approve?"}', 'now', ?, NULL, ?)`)
          .run(now, now).lastInsertRowid,
      );
      env.db.raw.prepare(`INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at, resolved_at) VALUES (?, 'I210', 1, 'agent1', 'Approve?', ?, NULL)`).run(reqSeq, now);
      insIssue.run('I211', 211, 'Archived todo', 'todo', 0, null, null, 'quiet', '{"archived":true}', now, now);

      for (let i = 1; i <= 12; i += 1) {
        insIssue.run(`I${300 + i}`, 300 + i, `Ready task ${i} <xml-safe>`, 'todo', i === 12 ? 0 : 2, i % 2 === 0 ? 'agent1' : null, null, 'quiet', '{}', now, now);
      }

      const { block } = buildWorldSnapshotWithDigest(env.store, env.store.actors.get('agent1')!, { nowMs: now });
      assert.ok(block);
      assert.match(block, /<active_issues doing="1" ready_todo="12" blocked_todo="4" deferred="4" truncated="2"/);
      const readyMatches = [...block.matchAll(/<ready_todo id="(I\d+)" priority="(\d+)">([^<]+)<\/ready_todo>/g)];
      assert.equal(readyMatches.length, 10);
      assert.equal(readyMatches[0]![1], 'I312');
      assert.equal(readyMatches[0]![2], '0');
      assert.match(readyMatches[0]![3]!, /&lt;xml-safe&gt;/);
      assert.deepEqual(readyMatches.map((m) => m[1]), ['I312', 'I301', 'I302', 'I303', 'I304', 'I305', 'I306', 'I307', 'I308', 'I309']);
      for (const excludedId of ['I201', 'I202', 'I203', 'I204', 'I205', 'I206', 'I207', 'I208', 'I210', 'I211', 'I310', 'I311']) {
        assert.equal(block.includes(`<ready_todo id="${excludedId}"`), false);
      }
      assert.ok(block.indexOf('<ready_todo ') < block.indexOf('<doing id="I100"'));
      const approxReadyTokens = Math.ceil(readyMatches.reduce((sum, m) => sum + m[0].length + 1, 0) / 4);
      assert.ok(approxReadyTokens <= 250);

      // `ctx issue list --backlog` (`queryIssueList` with `backlog: true`) must match the
      // exact `<ready_todo>` + `<doing>` set and section order advertised by `<world>` truncation.
      const backlogRows = queryIssueList(env.db.raw, { backlog: true, limit: 500, page: 1, nowMs: now });
      assert.deepEqual(
        backlogRows.map((r) => r.id),
        [
          'I312',
          'I301',
          'I302',
          'I303',
          'I304',
          'I305',
          'I306',
          'I307',
          'I308',
          'I309',
          'I310',
          'I311',
          'I100',
        ],
      );
      assert.deepEqual(
        queryIssueList(env.db.raw, { backlog: true, status: 'todo', limit: 500, page: 1, nowMs: now }).map(
          (r) => r.id,
        ),
        ['I312', 'I301', 'I302', 'I303', 'I304', 'I305', 'I306', 'I307', 'I308', 'I309', 'I310', 'I311'],
      );
      assert.deepEqual(
        queryIssueList(env.db.raw, { backlog: true, status: 'doing', limit: 500, page: 1, nowMs: now }).map(
          (r) => r.id,
        ),
        ['I100'],
      );
    } finally {
      env.cleanup();
    }
  });

  it('aligns <world> truncated/pages hint and backlog query when only ready_todo is truncated or blocked_todo/doing is large', () => {
    const env = createTestStore('leaf-world-i4826-backlog-parity-');
    try {
      const now = 1_850_000_000_000;
      env.db.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, updated_at) VALUES ('agent1', 'root', 'Master', NULL, 'idle', ?)`)
        .run(now);
      const insIssue = env.db.raw.prepare(
        `INSERT INTO issues (id, num, title, status, priority, assignee_id, defer_until, owner_signal, meta, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (let i = 1; i <= 14; i += 1) {
        insIssue.run(
          `I${400 + i}`,
          400 + i,
          `Ready todo ${i}`,
          'todo',
          i === 14 ? 0 : 2,
          i % 2 === 0 ? 'agent1' : null,
          null,
          'quiet',
          '{}',
          now,
          now,
        );
      }

      // 1. Zero `doing` + 14 `ready_todo` -> `<world>` truncates 4 and `--backlog` returns all 14.
      const rootActor = env.store.actors.get('agent1')!;
      const onlyReady = buildWorldSnapshotWithDigest(env.store, rootActor, { nowMs: now }).block!;
      assert.match(
        onlyReady,
        /<active_issues doing="0" ready_todo="14" blocked_todo="0" deferred="0" truncated="4" hint="ctx issue list --backlog --limit 500 --page 1" pages="1">/,
      );
      const expectedReadyIds = [
        'I414',
        ...Array.from({ length: 13 }, (_, idx) => `I${401 + idx}`),
      ];
      assert.deepEqual(
        queryIssueList(env.db.raw, { backlog: true, limit: 500, page: 1, nowMs: now }).map((r) => r.id),
        expectedReadyIds,
      );

      // 2. Adding 505 `blocked_todo` items must NOT inflate `pages` beyond actual `--backlog` pages.
      for (let i = 1; i <= 505; i += 1) {
        insIssue.run(`I${1000 + i}`, 1000 + i, `Blocked ${i}`, 'todo', 0, null, null, 'needs_decision', '{}', now, now);
      }
      const withManyBlocked = buildWorldSnapshotWithDigest(env.store, rootActor, { nowMs: now }).block!;
      assert.match(
        withManyBlocked,
        /<active_issues doing="0" ready_todo="14" blocked_todo="505" deferred="0" truncated="4" hint="ctx issue list --backlog --limit 500 --page 1" pages="1">/,
      );
      assert.deepEqual(
        queryIssueList(env.db.raw, { backlog: true, limit: 500, page: 1, nowMs: now }).map((r) => r.id),
        expectedReadyIds,
      );
      assert.deepEqual(queryIssueList(env.db.raw, { backlog: true, limit: 500, page: 2, nowMs: now }), []);

      // 3. Adding 503 P0 `doing` items -> `pages="2"`, and page 1 keeps all 14 `ready_todo`s upfront.
      for (let i = 1; i <= 503; i += 1) {
        insIssue.run(`I${2000 + i}`, 2000 + i, `Doing ${i}`, 'doing', 0, 'agent1', null, 'quiet', '{}', now, now);
      }
      const withManyDoing = buildWorldSnapshotWithDigest(env.store, rootActor, { nowMs: now }).block!;
      assert.match(
        withManyDoing,
        /<active_issues doing="503" ready_todo="14" blocked_todo="505" deferred="0" truncated="477" hint="ctx issue list --backlog --limit 500 --page 1" pages="2">/,
      );
      const page1 = queryIssueList(env.db.raw, { backlog: true, limit: 500, page: 1, nowMs: now }).map((r) => r.id);
      const page2 = queryIssueList(env.db.raw, { backlog: true, limit: 500, page: 2, nowMs: now }).map((r) => r.id);
      assert.equal(page1.length, 500);
      assert.equal(page2.length, 17);
      assert.deepEqual(page1.slice(0, 14), expectedReadyIds);
      assert.equal(page1[14], 'I2001');
      assert.equal(page2[16], 'I2503');
    } finally {
      env.cleanup();
    }
  });

  it('counts disjoint root backlog states, caps doing at 30 by priority, and tracks all active actor_issues bindings', () => {
    const db = openKernelDb(':memory:');
    try {
      const add = db.raw.prepare('INSERT INTO issues(id,num,title,status,priority,defer_until,created_at,updated_at,meta) VALUES(?,?,?,?,?,?,1,1,?)');
      for (let i = 1; i <= 31; i += 1) add.run(`I${i}`, i, '<title>', 'doing', i === 31 ? 0 : 1, null, '{}');
      add.run('I32', 32, 'due', 'todo', 1, 100, '{}');
      add.run('I33', 33, 'later', 'doing', 1, 101, '{}');
      add.run('I34', 34, 'hidden', 'todo', 1, -1, '{}');
      add.run('I35', 35, 'closed', 'done', 0, null, '{}');
      add.run('I36', 36, 'archived', 'doing', 0, null, '{"archived":true}');
      db.raw.exec(`
        INSERT INTO actors(id,kind,name,status,issue_id,updated_at) VALUES
          ('w2','worker','W2','running','I31',1), ('w1','worker','W1','running','I1',1), ('old','worker','Old','exited','I31',1);
        INSERT INTO actor_issues VALUES ('w1','I31',1),('w2','I31',1);
      `);
      const snapshot = (kind: 'root' | 'worker' = 'root') =>
        buildWorldSnapshotWithDigest({ db: db.raw }, { id: 'agent1', kind, issueId: null, projectId: null }, { nowMs: 100 });
      const { block, digest } = snapshot();
      assert.match(block!, /active_issues doing="31" ready_todo="1" blocked_todo="0" deferred="2" truncated="1"/);
      assert.match(block!, /<ready_todo id="I32" priority="1">due<\/ready_todo>/);
      assert.match(block!, /<doing id="I31" priority="0" responder="root" workers="w1,w2">&lt;title&gt;/);
      assert.equal(block!.includes('assignee=""'), false);
      assert.equal(block!.includes('workers=""'), false);
      assert.equal(block!.match(/<doing /g)?.length, 30);
      assert.doesNotMatch(block!, /id="I30"|archived/);
      assert.equal(snapshot().digest, digest);
      assert.doesNotMatch(snapshot('worker').block ?? '', /active_issues/);
      db.raw.exec("DELETE FROM actor_issues WHERE actor_id='w1'");
      assert.notEqual(snapshot().digest, digest);
    } finally {
      db.close();
    }
  });

  it('keeps <workers> order and worldDigest byte-identical when only updated_at, status_line, or spent_cents change', () => {
    const env = createTestStore('leaf-world-r68-worker-sort-');
    try {
      const now = 2_050_000_000_000;
      const insActor = env.db.raw.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, issue_id, status_line, spent_cents, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insActor.run('agent1', 'root', 'Master', null, 'idle', null, '', 0, now);
      // Deliberately insert workers with updated_at order opposite to id ASC within each status group
      insActor.run('w-run-b', 'worker', 'RunB', 'agent1', 'running', 'I4489', 'step 1', 10, now - 1_000);
      insActor.run('w-run-a', 'worker', 'RunA', 'agent1', 'running', 'I4489', 'step 1', 5, now - 5_000);
      insActor.run('w-run-c', 'worker', 'RunC', 'agent1', 'running', 'I4489', 'step 1', 2, now - 3_000);
      insActor.run('w-idle-b', 'worker', 'IdleB', 'agent1', 'idle', null, '', 20, now - 2_000);
      insActor.run('w-idle-a', 'worker', 'IdleA', 'agent1', 'idle', null, '', 15, now - 6_000);
      insActor.run('w-kill-b', 'worker', 'KillB', 'agent1', 'killed', null, '', 30, now - 1_500);
      insActor.run('w-kill-a', 'worker', 'KillA', 'agent1', 'killed', null, '', 25, now - 4_000);

      const rootActor = env.store.actors.get('agent1')!;
      const before = buildWorldSnapshotWithDigest(env.store, rootActor, { nowMs: now });
      assert.ok(before.block && before.digest);

      const workerIds = [...before.block.matchAll(/<worker id="([^"]+)"/g)].map((m) => m[1]);
      assert.deepEqual(
        workerIds,
        ['w-run-a', 'w-run-b', 'w-run-c', 'w-idle-a', 'w-idle-b', 'w-kill-a', 'w-kill-b'],
        'workers must render in deterministic status-group then id ASC order',
      );

      // Mutate only non-rendered metadata (updated_at, status_line, spent_cents) and invert recency
      env.db.raw
        .prepare(`UPDATE actors SET updated_at = ?, status_line = ?, spent_cents = ? WHERE id = ?`)
        .run(now, 'running tool 99', 999, 'w-run-a');
      env.db.raw
        .prepare(`UPDATE actors SET updated_at = ?, status_line = ?, spent_cents = ? WHERE id = ?`)
        .run(now - 500, 'idle refresh', 42, 'w-idle-a');
      env.db.raw
        .prepare(`UPDATE actors SET updated_at = ?, status_line = ?, spent_cents = ? WHERE id = ?`)
        .run(now - 200, 'reaped', 55, 'w-kill-a');

      const after = buildWorldSnapshotWithDigest(env.store, rootActor, { nowMs: now });
      assert.equal(after.block, before.block, '<world> XML must stay byte-identical on non-rendered worker updates');
      assert.equal(after.digest, before.digest, 'worldDigest must not churn when only updated_at/status_line/spent_cents change');
    } finally {
      env.cleanup();
    }
  });
});


it('worker changes, removals, and periodic absolute frames', () => {
  const world = (last: string) => ['<world>', '  <workers running="50">',
    ...Array.from({ length: 50 }, (_, i) => `    <worker id="w${i}" status="running" />`),
    `    <worker id="${last}" status="held" />`, '  </workers>', '</world>'].join('\n');
  const first = renderWorldFrame(world('old'));
  const next = renderWorldFrame(world('new'), first.frame);
  assert.match(next.text, /<world-delta /);
  assert.match(next.text, /<remove id="old"/);
  assert.match(next.text, /worker id="new"/);
  assert.ok(next.text.length < first.text.length / 5);
  let frame = next.frame;
  for (let i = 0; i < 10; i++) {
    const skipped = renderWorldFrame(world('new'), frame, true);
    assert.equal(skipped.text, '');
    frame = skipped.frame;
  }
  assert.equal(renderWorldFrame(world('new'), frame, true).text, world('new'));
});

it('native and API retain full history for 64 reports and exempt owner and urgent messages', (t) => {
  const { store, db, cleanup } = createTestStore();
  t.after(cleanup);
  db.raw.prepare("INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('root', 'root', 'Master', 'idle', 1)").run();
  const text = 'start' + 'x'.repeat(4500) + 'finish';
  const peekedInbox = Array.from({ length: 64 }, (_, seq) => ({
    seq, targetActorId: 'root', senderId: seq === 63 ? 'user' : 'w' + seq,
    kind: seq === 63 ? 'user_message' : 'message', refId: null, readUrgency: seq === 62 ? 'now' : 'normal',
    payload: { text, issueId: 'I4609' }, createdAt: 1, deliverAt: 1, drainedAt: null, dedupKey: null,
  }));
  const params = { store, peekedInbox, readTraceBodies: {}, env: {} };
  const native = collectHarnessTurnInboxBatch({ ...params, actor: store.actors.get('root')!,
    existingViewIds: new Set(), isDelegate: false });
  const api = hydrateTurnContext({ ...params, actorId: 'root' });
  for (const result of [native.inboxPromptParts, api.modelMessages.map(m => String(m.content))]) {
    assert.equal(result.length, 64);
    assert.ok(result.join('\n\n').length <= 24000);
    assert.ok(result.slice(-2).every(part => part.includes(text)));
    assert.match(result[61]!, /from="w61".*issue="I4609".*start.*finish.*ctx show inbox:root:61/);
  }
  assert.equal(api.pendingInboxPersist[61]!.renderedEnvelope, api.modelMessages[61]!.content);
  for (const batch of [api, native]) assert.equal(batch.pendingInboxPersist[61]!.text, text);
});

describe('SQLite hot-path scan elimination (isPreCompactSessionId & world-snapshot)', () => {
  it('isPreCompactSessionId: caches pre-compact sessionIds across turns, advances incrementally on new compact, and preserves 100% RYOW exactness', () => {
    const env = createTestStore('leaf-r79-precompact-');
    try {
      const db = env.db.raw;
      const baseTs = 1_800_000_000_000;
      db.prepare(
        `INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?), ('other', 'worker', 'Other', 'idle', ?)`,
      ).run(baseTs, baseTs);

      const insMsg = db.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const fillerPayload = 'x'.repeat(2048);

      db.exec('BEGIN');
      for (let i = 0; i < 1500; i += 1) {
        const ts = baseTs + i * 10;
        if (i === 100) {
          insMsg.run(`m-pre-${i}`, 'agent1', 'assistant', 'assistant', 'ok', ts, JSON.stringify({ agySessionId: 'sid-gen0-agy', pad: fillerPayload }));
        } else if (i === 500) {
          insMsg.run(`m-pre-${i}`, 'agent1', 'assistant', 'delegate', 'ok', ts, JSON.stringify({ externalSessionId: 'sid-gen0-ext', pad: fillerPayload }));
        } else if (i === 900) {
          insMsg.run(`m-pre-${i}`, 'agent1', 'assistant', 'error', 'err', ts, JSON.stringify({ conversationId: 'sid-gen0-conv', pad: fillerPayload }));
        } else {
          insMsg.run(`m-pre-${i}`, 'agent1', 'user', 'input', 'msg', ts, JSON.stringify({ pad: fillerPayload }));
        }
      }
      insMsg.run('m-other-1', 'other', 'assistant', 'assistant', 'ok', baseTs + 100, JSON.stringify({ agySessionId: 'sid-other-actor' }));
      const cmp1Ts = baseTs + 20_000;
      insMsg.run('cmp-1', 'agent1', 'system', 'compact', 'handoff 1', cmp1Ts, JSON.stringify({ content: 'handoff 1' }));
      insMsg.run('m-post-1', 'agent1', 'assistant', 'assistant', 'ok', cmp1Ts + 100, JSON.stringify({ agySessionId: 'sid-gen1-live' }));
      db.exec('COMMIT');

      const planRows = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT COUNT(*) AS cnt, COALESCE(MAX(rowid), 0) AS max_rowid
           FROM messages_meta
           WHERE actor_id = ?
             AND created_at <= ?
             AND (created_at < ? OR rowid < ?)`,
        )
        .all('agent1', cmp1Ts, cmp1Ts, 999999) as Array<{ detail?: string }>;
      const planText = planRows.map((r) => String(r.detail ?? '')).join(' | ');
      assert.match(planText, /COVERING INDEX idx_messages_actor_created/i, `Expected covering index plan, got: ${planText}`);

      const roDb = env.store.db;
      let jsonExtractQueries = 0;
      const origPrepare = roDb.prepare.bind(roDb);
      (roDb as unknown as { prepare: typeof roDb.prepare }).prepare = ((sql: string) => {
        if (sql.includes('messages_meta') && sql.includes('json_extract')) {
          jsonExtractQueries += 1;
        }
        return origPrepare(sql);
      }) as typeof roDb.prepare;

      try {
        assert.equal(isPreCompactSessionId(env.store, 'agent1', 'sid-gen1-live', 'cmp-1'), false);
        assert.equal(jsonExtractQueries, 1);

        assert.equal(isPreCompactSessionId(env.store, 'agent1', 'sid-gen1-live', 'cmp-1'), false);
        assert.equal(isPreCompactSessionId(env.store, 'agent1', 'sid-gen0-agy', 'cmp-1'), true);
        assert.equal(isPreCompactSessionId(env.store, 'agent1', 'sid-gen0-ext', 'cmp-1'), true);
        assert.equal(isPreCompactSessionId(env.store, 'agent1', 'sid-gen0-conv', 'cmp-1'), true);
        assert.equal(isPreCompactSessionId(env.store, 'agent1', 'sid-other-actor', 'cmp-1'), false);
        assert.equal(isPreCompactSessionId(env.store, 'agent1', 'sid-gen0-agy', 'genesis'), false);
        assert.equal(isPreCompactSessionId(env.store, 'agent1', null, 'cmp-1'), false);
        assert.equal(jsonExtractQueries, 1, 'Expected zero json_extract rescans on unchanged DB');

        for (let t = 2; t <= 10; t += 1) {
          db.prepare(
            `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
             VALUES (?, 'agent1', 'assistant', 'assistant', 'ok', ?, ?)`,
          ).run(`m-post-${t}`, cmp1Ts + t * 100, JSON.stringify({ agySessionId: 'sid-gen1-live' }));
          assert.equal(isPreCompactSessionId(env.store, 'agent1', 'sid-gen1-live', 'cmp-1'), false);
          assert.equal(isPreCompactSessionId(env.store, 'agent1', 'sid-gen0-agy', 'cmp-1'), true);
        }
        assert.equal(jsonExtractQueries, 1, 'Post-compact inserts must NOT trigger pre-compact json_extract rescans');

        const cmp2Ts = cmp1Ts + 5_000;
        db.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('cmp-2', 'agent1', 'system', 'compact', 'handoff 2', ?, '{}')`,
        ).run(cmp2Ts);
        db.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('m-gen2-1', 'agent1', 'assistant', 'assistant', 'ok', ?, ?)`,
        ).run(cmp2Ts + 100, JSON.stringify({ agySessionId: 'sid-gen2-live' }));

        assert.equal(isPreCompactSessionId(env.store, 'agent1', 'sid-gen2-live', 'cmp-2'), false);
        assert.equal(jsonExtractQueries, 2, 'Compact advance should run a single incremental delta scan');
        assert.equal(isPreCompactSessionId(env.store, 'agent1', 'sid-gen1-live', 'cmp-2'), true);
        assert.equal(isPreCompactSessionId(env.store, 'agent1', 'sid-gen0-agy', 'cmp-2'), true);
        assert.equal(jsonExtractQueries, 2);

        db.prepare(
          `INSERT INTO messages_meta (id, actor_id, role, kind, summary, created_at, meta)
           VALUES ('m-backdated', 'agent1', 'assistant', 'assistant', 'ok', ?, ?)`,
        ).run(baseTs + 5, JSON.stringify({ externalSessionId: 'sid-backdated' }));

        assert.equal(isPreCompactSessionId(env.store, 'agent1', 'sid-backdated', 'cmp-2'), true);
        assert.equal(jsonExtractQueries, 3, 'Backdated pre-compact insert must invalidate and rebuild cache');
      } finally {
        (roDb as unknown as { prepare: typeof roDb.prepare }).prepare = origPrepare;
      }
    } finally {
      env.cleanup();
    }
  });

  it('world-snapshot: excludes stale killed/closed workers with residual workspace_json in SQL while preserving byte-identical <world> XML and digest', (t) => {
    const env = createTestStore('leaf-r79-world-workers-');
    try {
      const db = env.db.raw;
      const now = 2_100_000_000_000;
      const minMs = 60_000;
      const hourMs = 3_600_000;

      const insActor = db.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, issue_id, workspace_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insActor.run('agent1', 'root', 'Master', null, 'idle', null, null, now);

      const wtJson = (branch: string) =>
        JSON.stringify({ kind: 'worktree', id: branch, root: `/tmp/${branch}`, repo: '/tmp/repo', branch, writeScope: ['packages/'] });
      const legacyBranchJson = (branch: string) => JSON.stringify({ branch, root: `/tmp/${branch}` });
      const dirWsJson = JSON.stringify({ kind: 'dir', root: '/tmp/repo' });
      const mergedNoneJson = JSON.stringify({ kind: 'none', pendingCleanup: { branch: 'leaf/merged-old' } });

      insActor.run('w-run', 'worker', 'Run', 'agent1', 'running', 'I4349', wtJson('leaf/run'), now - 2 * hourMs);
      insActor.run('w-wt-idle-warm', 'worker', 'WtIdleWarm', 'agent1', 'idle', 'I4349', wtJson('leaf/warm-idle'), now - 2 * hourMs);
      insActor.run('w-killed-recent', 'worker', 'KilledRecent', 'agent1', 'killed', 'I4349', wtJson('leaf/killed-recent'), now - 5 * minMs);
      insActor.run('w-killed-waited', 'worker', 'KilledWaited', 'agent1', 'killed', 'I4349', wtJson('leaf/killed-waited'), now - 5 * hourMs);
      insActor.run('w-warm-idle', 'worker', 'WarmIdle', 'agent1', 'idle', null, dirWsJson, now - 10 * minMs);

      db.prepare(
        `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at)
         VALUES ('wait-killed', 'agent1', 'agent', 'w-killed-waited', NULL, '', 'waiting', ?)`,
      ).run(now - minMs);

      const rootActor = env.store.actors.get('agent1')!;
      const baseline = buildWorldSnapshotWithDigest(env.store, rootActor, { nowMs: now });
      assert.ok(baseline.block && baseline.digest);

      db.exec('BEGIN');
      for (let i = 0; i < 2000; i += 1) {
        const status = i % 2 === 0 ? 'killed' : 'closed';
        const ws = i % 3 === 0 ? wtJson(`leaf/dead-${i}`) : i % 3 === 1 ? legacyBranchJson(`leaf/dead-leg-${i}`) : dirWsJson;
        insActor.run(`w-dead-${i}`, 'worker', `Dead ${i}`, 'agent1', status, 'I4349', ws, now - 2 * hourMs - i * 1_000);
      }
      for (let i = 0; i < 200; i += 1) {
        const status = i % 2 === 0 ? 'idle' : 'exited';
        const ws = i % 2 === 0 ? dirWsJson : mergedNoneJson;
        insActor.run(`w-stale-nonwt-${i}`, 'worker', `Stale ${i}`, 'agent1', status, null, ws, now - 3 * hourMs - i * 1_000);
      }
      // Also seed stale >6h idle/exited worktrees that must be excluded directly in SQL.
      insActor.run('w-wt-idle-ancient', 'worker', 'WtIdleAncient', 'agent1', 'idle', 'I4349', wtJson('leaf/ancient-idle'), now - 8 * hourMs);
      insActor.run('w-wt-legacy-ancient', 'worker', 'WtLegacyAncient', 'agent1', 'exited', 'I4349', legacyBranchJson('leaf/ancient-leg'), now - 8 * hourMs);
      db.exec('COMMIT');

      const roDb = env.store.db;
      let candidateRowCount = -1;
      const origPrepare = roDb.prepare.bind(roDb);
      (roDb as unknown as { prepare: typeof roDb.prepare }).prepare = ((sql: string) => {
        const stmt = origPrepare(sql);
        if (sql.includes('FROM actors') && sql.includes('workspace_json')) {
          const origAll = stmt.all.bind(stmt);
          stmt.all = ((...args: unknown[]) => {
            const rows = origAll(...(args as Parameters<typeof origAll>));
            candidateRowCount = rows.length;
            return rows;
          }) as typeof stmt.all;
        }
        return stmt;
      }) as typeof roDb.prepare;

      const dateSpy = t.mock.method(globalThis, 'Date');
      const nowSpy = t.mock.method(Date, 'now');
      let withDead: ReturnType<typeof buildWorldSnapshotWithDigest>;
      try {
        withDead = buildWorldSnapshotWithDigest(env.store, rootActor, { nowMs: now });
      } finally {
        t.mock.restoreAll();
        (roDb as unknown as { prepare: typeof roDb.prepare }).prepare = origPrepare;
      }

      assert.equal(dateSpy.mock.callCount() + nowSpy.mock.callCount(), 0, 'world-snapshot must remain zero-wall-clock');
      assert.equal(candidateRowCount, 5, `Expected SQL to return only the 5 relevant workers, got ${candidateRowCount}`);
      assert.equal(withDead.block, baseline.block, '<world> XML block must be byte-identical with 2,202 stale workers present');
      assert.equal(withDead.digest, baseline.digest, '<world> digest must be byte-identical with 2,202 stale workers present');

      for (const id of ['w-run', 'w-wt-idle-warm', 'w-killed-recent', 'w-killed-waited', 'w-warm-idle']) {
        assert.ok(withDead.block!.includes(`id="${id}"`), `Expected ${id} in <world>`);
      }
      assert.ok(withDead.block!.includes('branch="leaf/warm-idle"'));
      assert.ok(withDead.block!.includes('branch="leaf/killed-recent"'));
      assert.ok(withDead.block!.includes('branch="leaf/killed-waited"'));
      assert.equal(withDead.block!.includes('w-wt-idle-ancient'), false);
      assert.equal(withDead.block!.includes('w-wt-legacy-ancient'), false);
    } finally {
      env.cleanup();
    }
  });

  it('renders multi-issue bindings in <world> (worker <issue> + root <workers>) and return_read + multi-issue in <ch:parent>', () => {
    const env = createTestStore('leaf-i4609-world-');
    try {
      const db = env.db.raw;
      const now = 1_700_000_000_000;
      db.prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?)`).run(now);
      db.prepare(`INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at) VALUES ('I10', 10, 'Primary issue', 'doing', 1, 'agent1', ?, ?)`).run(now, now);
      db.prepare(`INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at) VALUES ('I11', 11, 'Related issue A', 'doing', 1, 'agent1', ?, ?)`).run(now, now);
      db.prepare(`INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at) VALUES ('I12', 12, 'Related issue B', 'doing', 2, 'agent1', ?, ?)`).run(now, now);
      db.prepare(`INSERT INTO actors (id, kind, name, parent_id, status, issue_id, updated_at) VALUES ('w-multi', 'worker', 'Multi', 'agent1', 'running', 'I10', ?)`).run(now);
      db.prepare(`INSERT INTO actors (id, kind, name, parent_id, status, issue_id, updated_at) VALUES ('w-single', 'worker', 'Single', 'agent1', 'running', 'I10', ?)`).run(now);
      db.prepare(`INSERT INTO actor_issues (actor_id, issue_id, created_at) VALUES ('w-multi', 'I10', ?), ('w-multi', 'I11', ?), ('w-multi', 'I12', ?)`).run(now, now + 1, now + 2);
      db.prepare(`INSERT INTO actor_issues (actor_id, issue_id, created_at) VALUES ('w-single', 'I10', ?)`).run(now);

      const rootSnap = buildWorldSnapshotWithDigest(
        env.store,
        { id: 'agent1', kind: 'root', projectId: null, issueId: null },
        { nowMs: now },
      );
      assert.ok(rootSnap.block!.includes('id="w-multi" name="Multi" status="running" issue="I10,I11,I12"'), rootSnap.block!);
      assert.ok(rootSnap.block!.includes('id="w-single" name="Single" status="running" issue="I10"'), rootSnap.block!);

      const workerSnap = buildWorldSnapshotWithDigest(
        env.store,
        { id: 'w-multi', kind: 'worker', projectId: null, issueId: 'I10' },
        { nowMs: now },
      );
      assert.ok(workerSnap.block!.includes('<issue id="I10" status="doing" responder="root" assignee="agent1">Primary issue</issue>'), workerSnap.block!);
      assert.ok(workerSnap.block!.includes('<issue id="I11" status="doing" responder="root" assignee="agent1">Related issue A</issue>'), workerSnap.block!);
      assert.ok(workerSnap.block!.includes('<issue id="I12" status="doing" responder="root" assignee="agent1">Related issue B</issue>'), workerSnap.block!);

      const parentEnvelope = formatChannelEnvelope(
        {
          seq: 42,
          targetActorId: 'w-multi',
          senderId: 'agent1',
          kind: 'delegate',
          refId: 'I10',
          createdAt: now,
          payload: { goal: 'Do all three', issueId: 'I10', issueIds: ['I10', 'I11', 'I12'], returnRead: 'soon' },
        },
        'Do all three',
        { actor: { id: 'w-multi', kind: 'worker', parentId: 'agent1', projectId: null } },
      );
      assert.match(parentEnvelope, /<ch:parent [^>]*issue="I10,I11,I12" return_read="soon">/);

      // 30 early-flushed soon worker reports (4.5K each) stay within 24,000-char budgetInboxBatch
      const items = Array.from({ length: 30 }, (_, idx) => ({
        seq: 100 + idx,
        targetActorId: 'agent1',
        senderId: `w-${idx}`,
        kind: 'message',
        refId: 'I10',
        readUrgency: 'soon',
        createdAt: now + idx,
        payload: { body: `Report ${idx}: ${'x'.repeat(4500)}`, _soonFlushedAt: now + 5000 },
      }));
      const parts = items.map((item) =>
        formatChannelEnvelope(item, String(item.payload.body), {
          actor: { id: 'agent1', kind: 'root', parentId: null, projectId: null },
        }),
      );
      const rawTotal = parts.reduce((sum, p) => sum + p.length, 0);
      assert.ok(rawTotal > 130_000, `expected unbudgeted 30 reports > 130K, got ${rawTotal}`);
      const budgeted = budgetInboxBatch(items, parts);
      const budgetedTotal = budgeted.reduce((sum, p) => sum + p.length, 0);
      assert.ok(budgetedTotal <= 24_000, `flushed soon reports must remain capped by 24k budget, got ${budgetedTotal}`);
    } finally {
      env.cleanup();
    }
  });

  it('includes open_owner_requests across all bound issues (primary + actor_issues + actor.issueIds) for reused workers', () => {
    const env = createTestStore('leaf-multi-bound-world-');
    try {
      const db = env.db.raw;
      const now = 1_700_000_000_000;
      db.prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', ?)`).run(now);
      db.prepare(`INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at) VALUES ('I11', 11, 'Primary issue', 'doing', 1, 'agent1', ?, ?)`).run(now, now);
      db.prepare(`INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at) VALUES ('I12', 12, 'Secondary bound issue', 'doing', 1, 'agent1', ?, ?)`).run(now, now);
      db.prepare(`INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at) VALUES ('I13', 13, 'Unrelated issue', 'doing', 1, 'agent1', ?, ?)`).run(now, now);
      db.prepare(`INSERT INTO actors (id, kind, name, parent_id, status, issue_id, updated_at) VALUES ('w1', 'worker', 'Worker1', 'agent1', 'idle', 'I11', ?)`).run(now);
      db.prepare(`INSERT INTO actor_issues (actor_id, issue_id, created_at) VALUES ('w1', 'I11', ?), ('w1', 'I12', ?)`).run(now, now + 1);

      // Open request ONLY on secondary bound issue I12 (and an unrelated request on I13)
      db.prepare(
        `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at)
         VALUES (101, 'I12', 1, 'agent1', 'Choose plan A or B for I12', ?),
                (102, 'I13', 1, 'agent1', 'Unrelated decision on I13', ?)`,
      ).run(now, now + 1);

      const secondaryOnlySnap = buildWorldSnapshotWithDigest(
        env.store,
        { id: 'w1', kind: 'worker', projectId: null, issueId: 'I11' },
        { nowMs: now + 10 },
      );
      assert.ok(secondaryOnlySnap.block!.includes('<issue id="I11" status="doing" responder="root" assignee="agent1">Primary issue</issue>'), secondaryOnlySnap.block!);
      assert.ok(secondaryOnlySnap.block!.includes('<issue id="I12" status="doing" responder="root" assignee="agent1">Secondary bound issue</issue>'), secondaryOnlySnap.block!);
      assert.ok(secondaryOnlySnap.block!.includes('<open_owner_requests>'), secondaryOnlySnap.block!);
      assert.ok(
        secondaryOnlySnap.block!.includes('<request issue="I12" ref="Q1" from="agent1">Choose plan A or B for I12</request>'),
        secondaryOnlySnap.block!,
      );
      assert.equal(secondaryOnlySnap.block!.includes('issue="I13"'), false, 'must exclude unbound issue requests');

      // Add an open request on primary I11 as well -> both I11 and I12 requests appear
      db.prepare(
        `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at)
         VALUES (103, 'I11', 1, 'agent1', 'Confirm primary direction on I11', ?)`,
      ).run(now + 2);

      const bothSnap = buildWorldSnapshotWithDigest(
        env.store,
        { id: 'w1', kind: 'worker', projectId: null, issueId: 'I11' },
        { nowMs: now + 10 },
      );
      assert.ok(
        bothSnap.block!.includes('<request issue="I11" ref="Q1" from="agent1">Confirm primary direction on I11</request>'),
        bothSnap.block!,
      );
      assert.ok(
        bothSnap.block!.includes('<request issue="I12" ref="Q1" from="agent1">Choose plan A or B for I12</request>'),
        bothSnap.block!,
      );
      assert.equal(bothSnap.block!.includes('issue="I13"'), false);

      // Explicit actor.issueIds also works when actor_issues has no rows for another worker
      const viaIssueIdsSnap = buildWorldSnapshot(
        env.store,
        { id: 'w-mem', kind: 'worker', projectId: null, issueId: 'I11', issueIds: ['I11', 'I12'] },
        { nowMs: now + 10 },
      );
      assert.ok(viaIssueIdsSnap!.includes('issue="I12" ref="Q1"'), viaIssueIdsSnap!);
      assert.equal(viaIssueIdsSnap!.includes('issue="I13"'), false);
    } finally {
      env.cleanup();
    }
  });

  it('keeps productive warm workers past 30m idle cliff with runtime/dir/recent_done, hides ctx%, enforces 2,000-tok caps, and injects worker <active_peers> + responder', () => {
    const env = createTestStore('leaf-v6-world-peers-');
    try {
      const db = env.db.raw;
      const now = 2_100_000_000_000;
      const hourMs = 3_600_000;
      db.prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Coordinator', 'idle', ?)`).run(now);
      db.prepare(
        `INSERT INTO issues (id, num, title, status, priority, assignee_id, lead_actor_id, created_at, updated_at)
         VALUES ('I50', 50, 'Active domain task', 'doing', 1, 'agent1', 'w-warm', ?, ?),
                ('I51', 51, 'Peer concurrent task', 'doing', 1, 'agent1', 'w-peer', ?, ?),
                ('I52', 52, 'Recently shipped task', 'done', 1, 'agent1', 'w-warm', ?, ?)`,
      ).run(now - 2 * hourMs, now - hourMs, now - hourMs, now - 10_000, now - 3 * hourMs, now - 2 * hourMs);

      const repoA = '/tmp/example-workspace/repo-alpha';
      const repoB = '/tmp/example-workspace/repo-beta';
      db.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, issue_id, workspace_json, updated_at)
         VALUES
           ('w-warm', 'worker', 'alpha-owner', 'agent1', 'idle', 'delegate:codex/gpt-5', ?, 'I50', ?, ?),
           ('w-peer', 'worker', 'alpha-peer', 'agent1', 'running', 'delegate:claude/sonnet', ?, 'I51', ?, ?),
           ('w-other-repo', 'worker', 'beta-worker', 'agent1', 'running', 'delegate:codex/gpt-5', ?, NULL, ?, ?),
           ('w-stale-zombie', 'worker', 'old-zombie', 'agent1', 'exited', 'delegate:codex/gpt-5', ?, NULL, NULL, ?)`,
      ).run(
        repoA, JSON.stringify({ kind: 'dir', root: repoA }), now - 2 * hourMs,
        `${repoA}-wt`, JSON.stringify({ kind: 'worktree', repo: repoA, root: `${repoA}-wt`, branch: 'leaf/peer-51' }), now - 5_000,
        repoB, JSON.stringify({ kind: 'dir', root: repoB }), now - 5_000,
        repoA, now - 4 * hourMs,
      );
      db.prepare(`INSERT INTO actor_issues (actor_id, issue_id, created_at) VALUES ('w-warm', 'I50', ?), ('w-warm', 'I52', ?)`).run(now - 2 * hourMs, now - 3 * hourMs);
      db.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
         VALUES ('m-warm-1', 'w-warm', 'assistant', 'delegate', 'shipped', 100, 0, ?, ?)`,
      ).run(now - 2 * hourMs, JSON.stringify({ contextTokens: 145_000 }));

      // 1. Root view: productive warm worker (2h idle, past old 30m cliff) stays visible with runtime/dir/recent_done and ZERO ctx%
      const rootWorld = buildWorldSnapshot(env.store, env.store.actors.get('agent1')!, { nowMs: now })!;
      assert.match(rootWorld, /<doing id="I50"[^>]*responder="w-warm"/);
      assert.match(rootWorld, /<worker id="w-warm" name="alpha-owner" status="idle" runtime="codex\/gpt-5" issue="I50" recent_done="I52" dir="\/tmp\/example-workspace\/repo-alpha"/);
      assert.doesNotMatch(rootWorld, /w-stale-zombie/);
      assert.doesNotMatch(rootWorld, /\bctx=|\bctx%|\b145k\b/);

      // 2. Worker view: responder="self" for owned I50, responder="w-peer" for peer-owned I51, plus same-repo <active_peers>
      db.prepare(`INSERT INTO actor_issues (actor_id, issue_id, created_at) VALUES ('w-warm', 'I51', ?)`).run(now - 1_000);
      const workerWorld = buildWorldSnapshot(env.store, env.store.actors.get('w-warm')!, { nowMs: now })!;
      assert.match(workerWorld, /<issue id="I50" status="doing" responder="self"[^>]*>Active domain task<\/issue>/);
      assert.match(workerWorld, /<issue id="I51" status="doing" responder="w-peer"[^>]*>Peer concurrent task<\/issue>/);
      assert.match(workerWorld, /<active_peers repo="\/tmp\/example-workspace\/repo-alpha">/);
      assert.match(workerWorld, /<peer worker="w-peer" name="alpha-peer" status="running" issue="I51" branch="leaf\/peer-51">Peer concurrent task<\/peer>/);
      assert.doesNotMatch(workerWorld, /w-other-repo|beta-worker/);
      assert.doesNotMatch(workerWorld, /<peer worker="w-warm"/);

      // 3. Hard <= 2,000 token budgets for both <runtimes> and overall <world>
      assert.equal(MAX_WORLD_SNAPSHOT_TOKENS, 2_000);
      assert.equal(MAX_RUNTIMES_SECTION_TOKENS, 2_000);
      for (let i = 100; i < 140; i += 1) {
        db.prepare(
          `INSERT INTO issues (id, num, title, status, priority, assignee_id, created_at, updated_at)
           VALUES (?, ?, ?, 'doing', 1, 'agent1', ?, ?)`,
        ).run(`I${i}`, i, `Verbose issue ${i} ${'context-budget-pressure '.repeat(8)}`, now - i, now - i);
      }
      for (let i = 0; i < 20; i += 1) {
        db.prepare(
          `INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, issue_id, updated_at)
           VALUES (?, 'worker', ?, 'agent1', 'running', 'delegate:codex/gpt-5', ?, ?, ?)`,
        ).run(`w-flood-${i}`, `flood-worker-${i}`, `/tmp/example-workspace/repo-flood-${i}`, `I${100 + i}`, now - i);
      }
      const cappedWorld = buildWorldSnapshot(env.store, env.store.actors.get('agent1')!, { nowMs: now })!;
      assert.ok(
        estimateTokens(cappedWorld) <= MAX_WORLD_SNAPSHOT_TOKENS,
        `expected <= ${MAX_WORLD_SNAPSHOT_TOKENS} tokens, got ${estimateTokens(cappedWorld)}`,
      );
      const tightWorld = buildWorldSnapshot(env.store, env.store.actors.get('agent1')!, {
        nowMs: now,
        maxWorldTokens: 300,
      })!;
      assert.ok(
        estimateTokens(tightWorld) <= 300,
        `expected tight <world> <= 300 tokens, got ${estimateTokens(tightWorld)}`,
      );

      // 4. Normal compact handoff does NOT emit <recovery-notice reason="compact_handoff" />, while retryRecoveryBanner emits turn_retry
      db.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
         VALUES ('note-cmp-1', 'agent1', 'assistant', 'compact', 'Clean handoff summary', 20, 0, ?, '{}')`,
      ).run(now);
      db.prepare(
        `INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at)
         VALUES ('agent1', 'note-cmp-1', 'compact', 1, 1, 20, ?, ?)`,
      ).run(now, now);
      const normalCompactPrompt = buildHarnessTurnPrompts({
        isDelegate: false,
        actor: env.store.actors.get('agent1')!,
        resolvedModelRaw: 'mock/v1',
        effectiveNativeRuntimeMode: 'agy-cli',
        targetContinuationKey: 'agy',
        store: env.store,
        env: {},
        compactBoundary: 'note-cmp-1',
        priorNative: null,
        priorDelegateRuntimeId: null,
        priorDelegateContinuationKey: null,
        priorHadSession: false,
        nativeRuntimeChanged: false,
        delegateRuntimeChanged: false,
        resumeSessionId: null,
        localRuntime: null,
        pendingInboxIds: new Set(),
        retryRecoveryBanner: null,
        userMessageBlock: '<ch:owner id="inbox:agent1:1" ts="01-02 12:00Z">\nHi\n</ch:owner>',
        suggestCompactHint: false,
        nativeOpts: {},
      }).prompt;
      assert.ok(normalCompactPrompt.includes('<compact-handoff>\nClean handoff summary\n</compact-handoff>'));
      assert.equal(normalCompactPrompt.includes('reason="compact_handoff"'), false, 'normal compact must NOT inject recovery-notice');

      const retryPrompt = buildHarnessTurnPrompts({
        isDelegate: false,
        actor: env.store.actors.get('agent1')!,
        resolvedModelRaw: 'mock/v1',
        effectiveNativeRuntimeMode: 'agy-cli',
        targetContinuationKey: 'agy',
        store: env.store,
        env: {},
        compactBoundary: 'note-cmp-1',
        priorNative: null,
        priorDelegateRuntimeId: null,
        priorDelegateContinuationKey: null,
        priorHadSession: false,
        nativeRuntimeChanged: false,
        delegateRuntimeChanged: false,
        resumeSessionId: null,
        localRuntime: null,
        pendingInboxIds: new Set(),
        retryRecoveryBanner: '<recovery-notice reason="turn_retry" ts="01-02 12:00Z" />',
        userMessageBlock: '<ch:owner id="inbox:agent1:1" ts="01-02 12:00Z">\nHi\n</ch:owner>',
        suggestCompactHint: false,
        nativeOpts: {},
      }).prompt;
      assert.ok(retryPrompt.includes('<recovery-notice reason="turn_retry"'));
    } finally {
      env.cleanup();
    }
  });

  it('prevents 500+ historical idle worktrees from evicting running workers, <waits>, <scheduled_messages>, or same-repo <active_peers>, and cleans <active_issues> / <open_owner_requests>', () => {
    const env = createTestStore('leaf-v6-live-scale-');
    try {
      const db = env.db.raw;
      const now = 2_200_000_000_000;
      const minMs = 60_000;
      const hourMs = 3_600_000;
      const dayMs = 24 * hourMs;
      const repoMain = '/tmp/example-workspace/repo-main';
      const repoOther = '/tmp/example-workspace/repo-other';

      db.prepare(`INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Coordinator', 'idle', ?)`).run(now);
      const insIssue = db.prepare(
        `INSERT INTO issues (id, num, title, status, priority, assignee_id, lead_actor_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insActor = db.prepare(
        `INSERT INTO actors (id, kind, name, parent_id, status, model, work_dir, issue_id, workspace_json, updated_at)
         VALUES (?, 'worker', ?, 'agent1', ?, ?, ?, ?, ?, ?)`,
      );
      const insActorIssue = db.prepare(`INSERT INTO actor_issues (actor_id, issue_id, created_at) VALUES (?, ?, ?)`);
      const wtJson = (repo: string, id: string) =>
        JSON.stringify({ kind: 'worktree', id, root: `${repo}-wt-${id}`, repo, branch: `leaf/${id}/head`, writeScope: ['.'] });

      // Seed 9 doing issues (with default assignee='agent1', some with no running workers) and 100 closed issues.
      insIssue.run('I900', 900, 'Long-lived epic', 'doing', 1, 'agent1', null, now - 10 * dayMs, now - hourMs);
      insIssue.run('I901', 901, 'Active runtime refactor', 'doing', 1, 'agent1', 'del-z-run-1', now - 2 * hourMs, now - minMs);
      insIssue.run('I902', 902, 'Active peer audit', 'doing', 1, 'agent1', null, now - 2 * hourMs, now - minMs);
      insIssue.run('I903', 903, 'Active peer fix', 'doing', 1, 'agent1', null, now - 2 * hourMs, now - minMs);
      insIssue.run('I904', 904, 'Other repo task', 'doing', 1, 'agent1', null, now - 2 * hourMs, now - minMs);
      insIssue.run('I905', 905, 'Responder idle task', 'doing', 1, 'agent1', 'del-z-responder', now - 4 * dayMs, now - 3 * dayMs);
      for (let i = 6; i <= 8; i += 1) {
        insIssue.run(`I${900 + i}`, 900 + i, `Quiet doing issue ${i}`, 'doing', 2, 'agent1', null, now - dayMs, now - hourMs);
      }

      db.exec('BEGIN');
      // 460 historical idle worktrees bound strictly to done/cancelled issues (even with lexicographically early IDs del-000..del-459)
      for (let i = 0; i < 460; i += 1) {
        const iid = `I${100 + (i % 100)}`;
        if (i < 100) {
          insIssue.run(iid, 100 + i, `Closed historical issue ${i}`, i % 5 === 0 ? 'cancelled' : 'done', 2, 'agent1', null, now - 5 * dayMs, now - dayMs);
        }
        const wid = `del-00-hist-${String(i).padStart(3, '0')}`;
        const ts = i < 10 ? now - 5 * minMs : now - (i + 1) * hourMs;
        insActor.run(wid, `hist-${i}`, 'idle', 'delegate:codex/gpt-5', `${repoMain}-wt-${wid}`, iid, wtJson(repoMain, wid), ts);
        insActorIssue.run(wid, iid, ts);
      }
      // 75 stale (>6h) idle worktree shards on long-lived doing epic I900
      for (let i = 0; i < 75; i += 1) {
        const wid = `del-01-epic-${String(i).padStart(3, '0')}`;
        const ts = now - (8 + i) * hourMs;
        insActor.run(wid, `epic-shard-${i}`, 'idle', 'delegate:agy/gemini-4', `${repoMain}-wt-${wid}`, 'I900', wtJson(repoMain, wid), ts);
        insActorIssue.run(wid, 'I900', ts);
      }
      // 3 genuinely warm idle workers on open doing epic I900 within 6h (including 1 newest warm worker)
      for (let i = 0; i < 3; i += 1) {
        const wid = `del-m-warm-${i}`;
        const ts = now - (i + 1) * hourMs;
        insActor.run(wid, `warm-epic-${i}`, 'idle', 'delegate:codex/gpt-5', `${repoMain}-wt-${wid}`, 'I900', wtJson(repoMain, wid), ts);
      }
      // 1 dormant idle responder holding lead_actor_id on open doing issue I905 (3 days old, must stay visible)
      insActor.run('del-z-responder', 'domain-lead', 'idle', 'delegate:codex/gpt-5', `${repoMain}-wt-lead`, 'I905', wtJson(repoMain, 'del-z-responder'), now - 3 * dayMs);

      // 4 currently running workers (lexicographically late IDs del-z-run-1..4; 3 in repoMain + 1 in repoOther)
      insActor.run('del-z-run-1', 'run-alpha', 'running', 'delegate:agy/gemini-4', `${repoMain}-wt-r1`, 'I901', wtJson(repoMain, 'del-z-run-1'), now - 30_000);
      insActor.run('del-z-run-2', 'run-beta', 'running', 'delegate:agy/gemini-4', `${repoMain}-wt-r2`, 'I902', wtJson(repoMain, 'del-z-run-2'), now - 20_000);
      insActor.run('del-z-run-3', 'run-gamma', 'running', 'delegate:codex/gpt-5', `${repoMain}-wt-r3`, 'I903', wtJson(repoMain, 'del-z-run-3'), now - 10_000);
      insActor.run('del-z-run-4', 'run-other', 'running', 'delegate:codex/gpt-5', `${repoOther}-wt-r4`, 'I904', wtJson(repoOther, 'del-z-run-4'), now - 5_000);

      // 4 hint-free agent waits for the 4 running workers (should all fold onto <worker waiting="true" />) + 1 timed wait
      const insWait = db.prepare(
        `INSERT INTO actor_waits (id, actor_id, wait_kind, target_id, until_at, next_hint, status, created_at)
         VALUES (?, 'agent1', ?, ?, ?, ?, 'waiting', ?)`,
      );
      for (let i = 1; i <= 4; i += 1) {
        insWait.run(`wait-r${i}`, 'agent', `del-z-run-${i}`, null, '', now - minMs);
      }
      insWait.run('wait-until-1', 'until', null, now + 2 * hourMs, 'check canary', now - minMs);

      // 1 future scheduled daily briefing message that must NEVER be evicted by ancient idle worktrees
      db.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, drained_at, created_at, dedup_key)
         VALUES ('agent1', 'agent1', 'message', NULL, ?, 'now', ?, NULL, ?, 'daily-briefing')`,
      ).run(
        JSON.stringify({ text: 'Evening briefing trigger', _schedule: { raw: 'daily 23:00' } }),
        now + 6 * hourMs,
        now - minMs,
      );

      // 1 open owner request with standalone + truncated ![[...]] embed directives before real prose
      db.prepare(
        `INSERT INTO owner_requests (inbox_seq, issue_id, request_num, sender_id, summary, created_at)
         VALUES (500, 'I901', 1, 'agent1', ?, ?)`,
      ).run(
        '![[deliverables/I901/preview.html]]\n\nShould we roll out the v6 world fix tonight? ![[deliverables/I901/extra.htm',
        now - minMs,
      );
      db.exec('COMMIT');

      // 1. Root snapshot verification
      const rootSnap = buildWorldSnapshotWithDigest(env.store, env.store.actors.get('agent1')!, { nowMs: now });
      const rootBlock = rootSnap.block!;
      assert.ok(rootBlock);
      assert.ok(
        estimateTokens(rootBlock) <= MAX_WORLD_SNAPSHOT_TOKENS,
        `Root <world> must stay <= ${MAX_WORLD_SNAPSHOT_TOKENS} tokens, got ${estimateTokens(rootBlock)}`,
      );
      assert.match(rootBlock, /<workers running="4"/);
      // All 4 running workers MUST appear with waiting="true" and ahead of all idle rows
      const firstIdleIdx = rootBlock.indexOf('status="idle"');
      for (const id of ['del-z-run-1', 'del-z-run-2', 'del-z-run-3', 'del-z-run-4']) {
        assert.ok(rootBlock.includes(`id="${id}"`), `running worker ${id} missing from root <world>`);
        assert.match(rootBlock, new RegExp(`<worker id="${id}"[^>]*status="running"[^>]*waiting="true"`));
        assert.ok(rootBlock.indexOf(`id="${id}"`) < firstIdleIdx, `running worker ${id} must rank ahead of idle rows`);
      }
      // Dormant responder + recent warm open-issue workers stay visible; ZERO 535 ancient dead worktrees appear
      assert.ok(rootBlock.includes('id="del-z-responder"'));
      assert.ok(rootBlock.includes('id="del-m-warm-0"'));
      assert.equal(rootBlock.includes('del-00-hist-'), false, 'closed-issue historical worktrees must never appear');
      assert.equal(rootBlock.includes('del-01-epic-'), false, 'stale >6h epic shards must never appear');
      // All 4 hint-free agent waits folded; timed wait + scheduled_messages intact with zero section eviction
      assert.equal(rootBlock.includes('target="del-z-run-'), false, 'hint-free waits on shown running workers must fold');
      assert.ok(rootBlock.includes('check canary'), 'timed wait must remain visible');
      assert.ok(rootBlock.includes('<scheduled_messages>'), '<scheduled_messages> must NOT be evicted');
      assert.ok(rootBlock.includes('Evening briefing trigger'));
      assert.equal(rootBlock.includes('<truncated sections='), false);
      // <active_issues> omits empty workers="" and redundant assignee="agent1"
      assert.equal(rootBlock.includes('workers=""'), false);
      assert.equal(rootBlock.includes('assignee="agent1"'), false);
      // <open_owner_requests> strips ![[...]] embeds and truncated ![[... tails cleanly
      assert.ok(rootBlock.includes('Should we roll out the v6 world fix tonight?'));
      assert.equal(rootBlock.includes('![['), false);

      // 2. Worker <active_peers> verification (from del-z-run-1 in repoMain)
      const workerBlock = buildWorldSnapshot(env.store, env.store.actors.get('del-z-run-1')!, { nowMs: now })!;
      assert.match(workerBlock, /<active_peers repo="\/tmp\/example-workspace\/repo-main">/);
      // Both concurrent running peers in repoMain + active doing responder appear; zero historical worktrees or other-repo workers
      assert.ok(workerBlock.includes('worker="del-z-run-2"'));
      assert.ok(workerBlock.includes('worker="del-z-run-3"'));
      assert.ok(workerBlock.includes('worker="del-z-responder"'));
      assert.equal(workerBlock.includes('del-z-run-4'), false, 'other-repo worker must not appear');
      assert.equal(workerBlock.includes('del-00-hist-'), false, 'historical idle worktrees must not flood <active_peers>');
      assert.equal(workerBlock.includes('del-01-epic-'), false, 'stale idle worktrees must not flood <active_peers>');
      assert.equal(workerBlock.includes('del-m-warm-'), false, 'non-responder idle worktrees must not flood <active_peers>');
      assert.equal(workerBlock.includes('truncated='), false, 'all active same-repo peers must fit without truncation');
      // Running peers rank ahead of idle responder
      assert.ok(workerBlock.indexOf('worker="del-z-run-2"') < workerBlock.indexOf('worker="del-z-responder"'));
      assert.ok(workerBlock.indexOf('worker="del-z-run-3"') < workerBlock.indexOf('worker="del-z-responder"'));
    } finally {
      env.cleanup();
    }
  });
});
