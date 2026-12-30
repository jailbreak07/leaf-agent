import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createWorkerCapabilityProxy } from '../../execd/src/index.ts';
import { queryOwnerLeftRail } from '../../store/src/index.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { InProcessKernelBridge } from '../src/in-process-bridge.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { startCtxKernel } from './helpers/kernel.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

describe('ctx issue CLI workflow, owner signals, needs-reply, and body-guard contracts', () => {
  const tmp = createTempDirTracker('leaf-ctx-issue-');
  afterEach(() => tmp.cleanup());

  async function startIssueKernel(
    prefix: string,
    actors: Array<Record<string, unknown>> = [{ id: 'agent1', kind: 'root', name: 'Master', status: 'idle' }],
  ) {
    return startCtxKernel({
      dir: tmp.makeDir(prefix),
      serverOptions: { groupCommitMs: 2 },
      actors,
    });
  }

  it('shows set title/body/file flags and advertises ONLY --needs-reply in ctx issue help surfaces', async () => {
    const cleanHelpEnv = cleanCtxTestEnv();
    const topHelp = await runCtxMain(['issue', '--help'], { env: cleanHelpEnv, cwd: process.cwd() });
    assert.equal(topHelp.exitCode, 0, topHelp.stderr);
    assert.match(topHelp.stdout, /^\s*set\s+<id>\s+\[--title TEXT\]\s+\[--body TEXT \| --file <path\|->\]/m);
    assert.doesNotMatch(topHelp.stdout, /^\s*create\s+[^\n]*\[--needs-reply\]/m);
    assert.doesNotMatch(topHelp.stdout, /^\s*set\s+[^\n]*\[--needs-reply\]/m);

    for (const argv of [
      ['issue', '--help'],
      ['issue', 'create', '--help'],
      ['issue', 'set', '--help'],
      ['issue', 'say', '--help'],
    ]) {
      const res = await runCtxMain(argv, { env: cleanHelpEnv, cwd: process.cwd() });
      assert.equal(res.exitCode, 0, `${argv.join(' ')} failed: ${res.stderr}`);
      assert.match(res.stdout, /--needs-reply/);
      assert.doesNotMatch(res.stdout, /--quiet\b/);
      assert.doesNotMatch(res.stdout, /--notify\b/);
      assert.doesNotMatch(res.stdout, /--needs-decision\b/);
      assert.doesNotMatch(res.stdout, /--signal\b/);
      assert.doesNotMatch(res.stdout, /--assignee\s+[^\n]*user/);
      assert.doesNotMatch(res.stdout, /--handoff\s+[^\n]*user/);
      if (argv[1] === '--help' || argv[1] === 'say') {
        assert.match(res.stdout, /--to ID\|user/);
        assert.match(res.stdout, /--handoff ID\|none/);
      }
    }
  });

  it('accepts post-style relative times on issue create and set while preserving defer sentinels', async () => {
    const fx = await startIssueKernel('leaf-defer-');
    try {
      const run = (...args: string[]) => runCtxMain(['issue', ...args], { env: fx.envFor('agent1'), cwd: fx.dir });
      const read = () => fx.db.raw.prepare("SELECT defer_until FROM issues WHERE id='I1'").get()?.defer_until;
      for (const [expr, hours] of [['+5h', 5], ['in 5h', 5], ['IN 1.5h', 1.5], ['2d', 48]] as const) {
        const args = expr === '+5h' ? ['create', '--title', 'Follow up'] : ['set', 'I1'];
        const start = Date.now();
        const result = await run(...args, '--defer-until', expr);
        assert.equal(result.exitCode, 0, result.stderr);
        const base = Number(read()) - hours * 3_600_000;
        assert.ok(base >= start && base <= Date.now());
      }
      for (const [expr, expected] of [['forever', -1], ['none', null], ['2099-01-01T00:00:00Z', Date.UTC(2099, 0)], ['4070908800000', 4070908800000]] as const) {
        const result = await run('set', 'I1', '--defer', expr);
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(read(), expected);
      }
      assert.match((await run('set', 'I1', '--defer-until', 'in nonsense')).stderr, /Invalid --defer-until/);
    } finally {
      await fx.close();
    }
  });

  it('supports full 5-state workflow, --body-file, ctx issue say, --defer-until, and --participants', async () => {
    const fx = await startIssueKernel('leaf-i3500-cli-', [
      { id: 'root', kind: 'root', name: 'Master', status: 'idle', budgetCents: -1, spentCents: 0 },
      { id: 'w1', kind: 'worker', name: 'Worker1', parentId: 'root', status: 'idle', budgetCents: -1, spentCents: 0 },
      { id: 'w2', kind: 'worker', name: 'Worker2', parentId: 'root', status: 'idle', budgetCents: -1, spentCents: 0 },
      { id: 'w3', kind: 'worker', name: 'Worker3', parentId: 'root', status: 'idle', budgetCents: -1, spentCents: 0 },
    ]);
    const envW1 = fx.envFor('w1');
    const now = Date.now();
    try {
      const bodyFile = path.join(fx.dir, 'spec.md');
      fs.writeFileSync(bodyFile, '# Latest Conclusion\n\nAll gates verified.\n');

      const c1 = await runCtxMain(
        ['issue', 'create', '--title', 'Ship 5-state model', '--body-file', bodyFile, '--participants', 'w2,root', '--defer-until', '2h', '--json'],
        { env: envW1, cwd: fx.dir },
      );
      assert.equal(c1.exitCode, 0, c1.stderr);
      assert.equal((JSON.parse(c1.stdout) as { id: string }).id, 'I1');

      const d1 = JSON.parse((await runCtxMain(['issue', 'show', 'I1', '--json'], { env: envW1, cwd: fx.dir })).stdout) as Record<string, unknown>;
      assert.equal(d1.status, 'todo');
      assert.equal(d1.created_by, 'w1');
      assert.equal(d1.assignee_id, 'w1');
      assert.equal(d1.body, '# Latest Conclusion\n\nAll gates verified.\n');
      assert.deepEqual(d1.participants, ['w2', 'root']);
      assert.ok(typeof d1.defer_until === 'number' && (d1.defer_until as number) > now);

      const retiredFlag = await runCtxMain(['issue', 'set', 'I1', '--need-approval'], { env: envW1, cwd: fx.dir });
      assert.equal(retiredFlag.exitCode, 1);
      assert.match(retiredFlag.stderr, /retired/i);

      const setDoing = await runCtxMain(['issue', 'set', 'I1', '--status', 'doing', '--defer-until', 'none'], { env: envW1, cwd: fx.dir });
      assert.equal(setDoing.exitCode, 0, setDoing.stderr);

      const activeRows = JSON.parse((await runCtxMain(['issue', 'list', '--json'], { env: envW1, cwd: fx.dir })).stdout) as Array<{
        id: string;
        status: string;
      }>;
      assert.equal(activeRows.length, 1);
      assert.equal(activeRows[0]!.id, 'I1');
      assert.equal(activeRows[0]!.status, 'doing');

      const badBlocked = await runCtxMain(['issue', 'set', 'I1', '--status', 'blocked'], { env: envW1, cwd: fx.dir });
      assert.equal(badBlocked.exitCode, 1);
      assert.match(badBlocked.stderr, /--add-blocker/);

      const denied = await runCtxMain(['issue', 'say', 'I1', 'Peer message', '--to', 'w2'], { env: envW1, cwd: fx.dir });
      assert.equal(denied.exitCode, 1);
      assert.match(denied.stderr, /PERMISSION_DENIED.*w2/);

      const sayRes = await runCtxMain(['issue', 'say', 'I1', 'Ready for peer review', '--cc', 'w3', '--json'], { env: fx.envFor('root'), cwd: fx.dir });
      assert.equal(sayRes.exitCode, 0, sayRes.stderr);
      const sayOut = JSON.parse(sayRes.stdout) as { id: string; targets: string[] };
      assert.equal(sayOut.id, 'I1');
      assert.ok(sayOut.targets.includes('w2') && sayOut.targets.includes('w3'));

      const showWithComments = await runCtxMain(['issue', 'show', 'I1'], { env: envW1, cwd: fx.dir });
      assert.equal(showWithComments.exitCode, 0, showWithComments.stderr);
      assert.match(showWithComments.stdout, /Ready for peer review/);
      assert.match(showWithComments.stdout, /participants=w2,root,w3/);

      const cPool = await runCtxMain(['issue', 'create', '--title', 'Unassigned pool task', '--assignee', 'none', '--json'], { env: envW1, cwd: fx.dir });
      assert.equal(cPool.exitCode, 0, cPool.stderr);
      const badDoing = await runCtxMain(['issue', 'set', 'I2', '--status', 'doing'], { env: envW1, cwd: fx.dir });
      assert.equal(badDoing.exitCode, 1);
      assert.match(badDoing.stderr, /assignee_id is required/);

      const closeCancel = await runCtxMain(['issue', 'close', 'I2', '--cancel', '--result', 'Duplicate', '--json'], { env: envW1, cwd: fx.dir });
      assert.equal(closeCancel.exitCode, 0, closeCancel.stderr);
      assert.equal((JSON.parse(closeCancel.stdout) as { status: string }).status, 'cancelled');

      const closeDone = await runCtxMain(['issue', 'close', 'I1', '--result', 'All verified', '--json'], { env: envW1, cwd: fx.dir });
      assert.equal(closeDone.exitCode, 0, closeDone.stderr);
      assert.equal((JSON.parse(closeDone.stdout) as { status: string }).status, 'done');

      const reopenDoing = await runCtxMain(['issue', 'reopen', 'I1', '--to', 'doing', '--json'], { env: envW1, cwd: fx.dir });
      assert.equal(reopenDoing.exitCode, 0, reopenDoing.stderr);
      assert.equal((JSON.parse(reopenDoing.stdout) as { status: string }).status, 'doing');
    } finally {
      await fx.close();
    }
  });

  it('supports owner signal flags, backward-compatible defaults, rejects retired --open, and InProcessKernelBridge.updateIssueOwnerState', async () => {
    const fx = await startIssueKernel('leaf-i3573-cli-', [
      { id: 'root', kind: 'root', name: 'Master', status: 'idle', budgetCents: -1, spentCents: 0 },
      { id: 'w1', kind: 'worker', name: 'Worker1', parentId: 'root', status: 'idle', budgetCents: -1, spentCents: 0 },
      { id: 'w2', kind: 'worker', name: 'Worker2', parentId: 'root', status: 'idle', budgetCents: -1, spentCents: 0 },
    ]);
    const envRoot = fx.envFor('root');
    const envW1 = fx.envFor('w1');
    const now = Date.now();
    try {
      const cQuiet = await runCtxMain(['issue', 'create', '--title', 'Internal task', '--json'], { env: envW1, cwd: fx.dir });
      assert.equal(cQuiet.exitCode, 0, cQuiet.stderr);
      const rQuiet = JSON.parse(cQuiet.stdout) as { id: string; ownerSignal: string };
      assert.equal(rQuiet.ownerSignal, 'quiet');

      const cWorkerDenied = await runCtxMain(['issue', 'create', '--title', 'Worker forbidden', '--needs-reply', '--json'], { env: envW1, cwd: fx.dir });
      assert.notEqual(cWorkerDenied.exitCode, 0);
      assert.match(cWorkerDenied.stderr, /--needs-reply is not supported on \\?"ctx issue create\\?"/i);

      const cApprovalRetired = await runCtxMain(['issue', 'create', '--title', 'Need signoff', '--need-approval', '--json'], { env: envRoot, cwd: fx.dir });
      assert.notEqual(cApprovalRetired.exitCode, 0);
      assert.match(cApprovalRetired.stderr, /retired/i);

      const cUser = await runCtxMain(
        ['issue', 'create', '--title', 'User decision', '--body', 'Plan: ![[~/LeafAgent/deliver/plan.md]]', '--json'],
        { env: envRoot, cwd: fx.dir },
      );
      assert.equal(cUser.exitCode, 0, cUser.stderr);
      const rUser = JSON.parse(cUser.stdout) as { id: string; ownerSignal: string };
      assert.equal(rUser.ownerSignal, 'quiet');
      const cUserAsk = await runCtxMain(
        ['issue', 'say', rUser.id, 'Please review plan ![[~/LeafAgent/deliver/plan.md]]', '--to', 'user', '--needs-reply', '--json'],
        { env: envRoot, cwd: fx.dir },
      );
      assert.equal(cUserAsk.exitCode, 0, cUserAsk.stderr);
      const userRow = fx.db.raw.prepare(`SELECT owner_signal, notify_at, meta FROM issues WHERE id = ?`).get(rUser.id) as {
        owner_signal: string;
        notify_at: number;
        meta: string;
      };
      assert.equal(userRow.owner_signal, 'needs_decision');
      assert.ok(userRow.notify_at > 0);
      assert.equal(JSON.parse(userRow.meta).popOpen, undefined);

      const conflictCreate = await runCtxMain(['issue', 'create', '--title', 'Bad', '--quiet', '--notify'], { env: envW1, cwd: fx.dir });
      assert.notEqual(conflictCreate.exitCode, 0);
      assert.match(conflictCreate.stderr, /is not supported on "ctx issue create"/i);

      const unknownOpenCreate = await runCtxMain(['issue', 'create', '--title', 'Bad open', '--notify', '--open', '~/LeafAgent/deliver/a.md'], { env: envW1, cwd: fx.dir });
      assert.notEqual(unknownOpenCreate.exitCode, 0);
      assert.match(unknownOpenCreate.stderr, /Unknown flag --open/i);

      const setTitleOnly = await runCtxMain(['issue', 'set', rUser.id, '--title', 'User decision v2', '--json'], { env: envRoot, cwd: fx.dir });
      assert.equal(setTitleOnly.exitCode, 0, setTitleOnly.stderr);
      assert.equal((fx.db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = ?`).get(rUser.id) as { owner_signal: string }).owner_signal, 'needs_decision');

      const rejectedSetNotify = await runCtxMain(
        ['issue', 'set', rQuiet.id, '--body', 'Summary: ![[/workspace/LeafAgent/deliver/summary.md]]', '--notify', '--json'],
        { env: envRoot, cwd: fx.dir },
      );
      assert.notEqual(rejectedSetNotify.exitCode, 0);
      assert.match(rejectedSetNotify.stderr, /--notify is not supported on \\?"ctx issue set\\?"/);
      assert.match(rejectedSetNotify.stderr, new RegExp(`ctx issue say ${rQuiet.id} --to user`));

      const setBodyInternal = await runCtxMain(
        ['issue', 'set', rQuiet.id, '--body', 'Summary: ![[/workspace/LeafAgent/deliver/summary.md]]', '--json'],
        { env: envRoot, cwd: fx.dir },
      );
      assert.equal(setBodyInternal.exitCode, 0, setBodyInternal.stderr);
      const quietRowNow = fx.db.raw.prepare(`SELECT owner_signal, notify_at, owner_exposed_at, meta FROM issues WHERE id = ?`).get(rQuiet.id) as {
        owner_signal: string;
        notify_at: number;
        owner_exposed_at: number | null;
        meta: string;
      };
      assert.equal(quietRowNow.owner_signal, 'quiet');
      assert.equal(quietRowNow.notify_at, 0);
      assert.equal(quietRowNow.owner_exposed_at, null);
      assert.equal(JSON.parse(quietRowNow.meta).popOpen, undefined);

      const sayInternal = await runCtxMain(['issue', 'say', rQuiet.id, 'Checking worker handoff', '--to', 'w2', '--json'], { env: envRoot, cwd: fx.dir });
      assert.equal(sayInternal.exitCode, 0, sayInternal.stderr);
      const rSayInt = JSON.parse(sayInternal.stdout) as { targets: string[]; ownerSignal: string };
      assert.deepEqual(rSayInt.targets, ['w2']);
      assert.equal(rSayInt.ownerSignal, 'quiet');

      const sayToUser = await runCtxMain(['issue', 'say', rQuiet.id, 'Quick FYI', '--to', 'user', '--json'], { env: envRoot, cwd: fx.dir });
      assert.equal(sayToUser.exitCode, 0, sayToUser.stderr);
      const rSayNotif = JSON.parse(sayToUser.stdout) as { targets: string[]; ownerSignal: string; delivered: Array<{ targetActorId: string; inboxSeq: number }> };
      assert.equal(rSayNotif.ownerSignal, 'notify');
      assert.ok(rSayNotif.targets.includes('user'));

      const sayHandoff = await runCtxMain(
        ['issue', 'say', rQuiet.id, 'Please approve design ![[~/LeafAgent/deliver/final.html]]', '--needs-reply', '--json'],
        { env: envRoot, cwd: fx.dir },
      );
      assert.equal(sayHandoff.exitCode, 0, sayHandoff.stderr);
      const rSayHandoff = JSON.parse(sayHandoff.stdout) as { targets: string[]; ownerSignal: string };
      assert.equal(rSayHandoff.ownerSignal, 'needs_decision');
      assert.ok(rSayHandoff.targets.includes('user'));
      const afterHandoff = fx.db.raw.prepare(`SELECT owner_signal, assignee_id, meta FROM issues WHERE id = ?`).get(rQuiet.id) as {
        owner_signal: string;
        assignee_id: string;
        meta: string;
      };
      assert.equal(afterHandoff.owner_signal, 'needs_decision');
      assert.equal(afterHandoff.assignee_id, 'w1');
      assert.equal(JSON.parse(afterHandoff.meta).popOpen, undefined);

      const sayFollowNotify = await runCtxMain(
        ['issue', 'say', rQuiet.id, 'Progress update while waiting', '--to', 'user', '--json'],
        { env: envRoot, cwd: fx.dir },
      );
      assert.equal(sayFollowNotify.exitCode, 0, sayFollowNotify.stderr);
      const rFollowNotify = JSON.parse(sayFollowNotify.stdout) as { ownerSignal: string; delivered: Array<{ inboxSeq: number }> };
      assert.equal(rFollowNotify.ownerSignal, 'notify');
      assert.equal((fx.db.raw.prepare(`SELECT owner_signal FROM issues WHERE id = ?`).get(rQuiet.id) as { owner_signal: string }).owner_signal, 'needs_decision');
      const followInbox = fx.db.raw.prepare(`SELECT payload FROM inbox WHERE seq = ?`).get(rFollowNotify.delivered[0]!.inboxSeq) as { payload: string };
      assert.equal(JSON.parse(followInbox.payload).signal, 'notify');

      for (const [argv, errRe] of [
        [['issue', 'set', rQuiet.id, '--notify', '--open', '~/LeafAgent/deliver/a.md'], /Unknown flag --open/i],
        [['issue', 'say', rQuiet.id, 'No', '--open', '~/LeafAgent/deliver/a.md'], /Unknown flag --open/i],
        [['issue', 'create', '--title', 'Contradiction', '--need-approval', '--quiet', '--json'], /--need-approval/i],
        [['issue', 'set', rQuiet.id, '--need-approval', '--quiet'], /--need-approval/i],
        [['issue', 'create', '--title', 'Dup', '--signal', 'quiet', '--signal', 'notify'], /is not supported on "ctx issue create"/i],
        [['issue', 'say', rQuiet.id, 'Retired signal', '--signal', 'notify'], /Unknown flag --signal/i],
        [['issue', 'say', rQuiet.id, 'Retired notify', '--notify'], /Unknown flag --notify/i],
        [['issue', 'say', rQuiet.id, 'Retired quiet', '--quiet'], /Unknown flag --quiet/i],
        [['issue', 'say', rQuiet.id, 'Retired needs-decision', '--needs-decision'], /Unknown flag --needs-decision/i],
      ] as const) {
        const res = await runCtxMain([...argv], { env: envW1, cwd: fx.dir });
        assert.notEqual(res.exitCode, 0);
        assert.match(res.stderr, errRe);
      }

      const bridge = new InProcessKernelBridge(fx.server);
      try {
        const userDelivery = rSayNotif.delivered.find((d) => d.targetActorId === 'user');
        assert.ok(userDelivery);
        const ownerRes = await bridge.updateIssueOwnerState({
          issueId: rQuiet.id,
          lastReadSeq: userDelivery.inboxSeq,
          lastReadAt: now + 1000,
          manualUnread: false,
          tabSeen: { spec: 99 },
        });
        assert.equal(ownerRes.issueId, rQuiet.id);
        assert.equal(ownerRes.lastReadSeq, userDelivery.inboxSeq);
        assert.deepEqual(ownerRes.tabSeen, { spec: 99 });
      } finally {
        await bridge.close();
      }
    } finally {
      await fx.close();
    }
  });

  it('supports needs-reply, orthogonal reply-to, explicit resolve, and idempotent summary close end-to-end', async () => {
    const fx = await startIssueKernel('leaf-i3713-cli-');
    const env = fx.envFor('agent1');
    try {
      const createOut = await runCtxMain(['issue', 'create', '--title', 'CLI I3713 Test', '--json'], { env, cwd: fx.dir });
      assert.equal(createOut.exitCode, 0);
      const created = JSON.parse(createOut.stdout) as { id: string };

      const sayReq = await runCtxMain(['issue', 'say', created.id, 'Need confirmation on rollout?', '--needs-reply', '--json'], { env, cwd: fx.dir });
      assert.equal(sayReq.exitCode, 0);
      let rail = queryOwnerLeftRail(fx.db.raw);
      assert.equal(rail.pending.length, 1);
      assert.equal(rail.pending[0]!.openRequests[0]!.requestRef, 'Q1');

      const q1Seq = rail.pending[0]!.openRequests[0]!.inboxSeq;
      const sayQuote = await runCtxMain(['issue', 'say', created.id, 'Additional context on Q1', '--reply-to', `inbox:${q1Seq}`, '--json'], { env, cwd: fx.dir });
      assert.equal(sayQuote.exitCode, 0);
      rail = queryOwnerLeftRail(fx.db.raw);
      assert.equal(rail.pending.length, 1, '--reply-to alone MUST NOT resolve Q1');

      const resolveOut = await runCtxMain(['issue', 'resolve', created.id, 'Q1', '--reason', 'obsolete', '--json'], { env, cwd: fx.dir });
      assert.equal(resolveOut.exitCode, 0);
      const resolvedJson = JSON.parse(resolveOut.stdout) as { resolved: Array<{ requestRef: string; resolvedReason: string }> };
      assert.equal(resolvedJson.resolved[0]!.requestRef, 'Q1');
      assert.equal(resolvedJson.resolved[0]!.resolvedReason, 'obsolete');
      rail = queryOwnerLeftRail(fx.db.raw);
      assert.equal(rail.pending.length, 1);
      assert.equal(rail.pending[0]!.openRequestCount, 0);
      assert.equal(rail.pending[0]!.attentionKind, 'unread');

      await fx.client.request({ op: 'issue.owner_state', state: { issueId: created.id, lastReadSeq: rail.pending[0]!.latestVisibleSeq } });
      rail = queryOwnerLeftRail(fx.db.raw);
      assert.equal(rail.pending.length, 0);
      assert.equal(rail.recent.length, 1);

      const closeArgs = ['issue', 'close', created.id, '--summary', 'CLI summary conclusion', '--idempotency-key', 'cli-close-key-1', '--json'];
      const close1 = JSON.parse((await runCtxMain(closeArgs, { env, cwd: fx.dir })).stdout) as { closeEventId: number; deduplicated: boolean };
      assert.equal(close1.deduplicated, false);

      const close2 = JSON.parse((await runCtxMain(closeArgs, { env, cwd: fx.dir })).stdout) as { closeEventId: number; deduplicated: boolean };
      assert.equal(close2.deduplicated, true);
      assert.equal(close2.closeEventId, close1.closeEventId);

      const shown = JSON.parse((await runCtxMain(['issue', 'show', created.id, '--json'], { env, cwd: fx.dir })).stdout) as {
        result: string;
        meta: { result: string };
      };
      assert.equal(shown.result, 'CLI summary conclusion');
      assert.equal(shown.meta.result, 'CLI summary conclusion');
    } finally {
      await fx.close();
    }
  });

  it('enforces 2A explicit-say --needs-reply: rejects --needs-reply on ctx issue create/set and ctx post, opening requests only via ctx issue say --to user --needs-reply', async () => {
    const fx = await startIssueKernel('leaf-i4043-cli-');
    const env = fx.envFor('agent1', { LEAF_CTX_PROXY_SOCK: '' });
    try {
      const question = '请确认：今晚 22:00 还是明早 09:00 发布？ ![[deliverables/I4459/plan.html]]';
      const rejectedCreate = await runCtxMain(['issue', 'create', '--title', '发布窗口确认', '--body', question, '--needs-reply', '--json'], { env, cwd: fx.dir });
      assert.notEqual(rejectedCreate.exitCode, 0);
      assert.match(rejectedCreate.stderr, /--needs-reply is not supported on \\?"ctx issue create\\?"/);
      assert.match(rejectedCreate.stderr, /ctx issue say <id> --to user --needs-reply/);
      assert.equal((fx.db.raw.prepare(`SELECT COUNT(*) AS c FROM issues`).get() as { c: number }).c, 0);

      const createRes = await runCtxMain(['issue', 'create', '--title', '发布窗口确认', '--body', '先整理候选发布窗口。', '--json'], { env, cwd: fx.dir });
      assert.equal(createRes.exitCode, 0, createRes.stderr);
      const created = JSON.parse(createRes.stdout) as { id: string; ownerSignal: string; needsReply?: boolean; requestRef?: string };
      assert.equal(created.ownerSignal, 'quiet');
      assert.equal(created.needsReply, undefined);
      assert.equal(created.requestRef, undefined);

      const rejectedSet = await runCtxMain(['issue', 'set', created.id, '--body', question, '--replace-body', '--needs-reply', '--json'], { env, cwd: fx.dir });
      assert.notEqual(rejectedSet.exitCode, 0);
      assert.match(rejectedSet.stderr, /--needs-reply is not supported on \\?"ctx issue set\\?"/);
      assert.match(rejectedSet.stderr, new RegExp(`ctx issue say ${created.id} --to user --needs-reply`));
      assert.equal((fx.db.raw.prepare(`SELECT COUNT(*) AS c FROM owner_requests WHERE issue_id = ?`).get(created.id) as { c: number }).c, 0);

      const askRes = await runCtxMain(['issue', 'say', created.id, question, '--to', 'user', '--needs-reply', '--json'], { env, cwd: fx.dir });
      assert.equal(askRes.exitCode, 0, askRes.stderr);
      const asked = JSON.parse(askRes.stdout) as { ownerSignal: string; needsReply: boolean; delivered: Array<{ inboxSeq: number }> };
      assert.equal(asked.ownerSignal, 'needs_decision');
      assert.equal(asked.needsReply, true);
      assert.ok(asked.delivered[0]!.inboxSeq > 0);

      const createdRow = fx.db.raw.prepare(`SELECT assignee_id, owner_signal, owner_exposed_at FROM issues WHERE id = ?`).get(created.id) as {
        assignee_id: string | null;
        owner_signal: string | null;
        owner_exposed_at: number | null;
      };
      assert.equal(createdRow.assignee_id, 'agent1');
      assert.equal(createdRow.owner_signal, 'needs_decision');
      assert.ok(createdRow.owner_exposed_at && createdRow.owner_exposed_at > 0);

      let rail = queryOwnerLeftRail(fx.db.raw);
      const pendingCreated = rail.pending.find((i) => i.id === created.id);
      assert.ok(pendingCreated);
      assert.equal(pendingCreated.attentionKind, 'needs_reply');
      assert.equal(pendingCreated.openRequestCount, 1);
      assert.equal(pendingCreated.openRequests[0]!.requestRef, 'Q1');
      assert.equal(pendingCreated.openRequests[0]!.summary, question);

      const show = await runCtxMain(['show', created.id], { env, cwd: fx.dir });
      assert.equal(show.exitCode, 0, show.stderr);
      assert.equal(show.stdout.split(question).length - 1, 1);
      assert.match(show.stdout, /issue_say/);

      const resolveCreateQ1 = await runCtxMain(['issue', 'say', created.id, '已在例会确认，撤销提问', '--resolve', 'Q1', '--json'], { env, cwd: fx.dir });
      assert.equal(resolveCreateQ1.exitCode, 0, resolveCreateQ1.stderr);
      rail = queryOwnerLeftRail(fx.db.raw);
      assert.equal(rail.pending.find((i) => i.id === created.id)?.openRequestCount ?? 0, 0);
      const q1AfterResolve = fx.db.raw.prepare(`SELECT resolved_reason, resolved_by FROM owner_requests WHERE issue_id = ? AND request_num = 1`).get(created.id) as {
        resolved_reason: string | null;
        resolved_by: string | null;
      };
      assert.equal(q1AfterResolve.resolved_reason, 'obsolete');
      assert.equal(q1AfterResolve.resolved_by, 'agent1');

      const inboxCountBefore = (fx.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'user' AND kind = 'message'`).get() as { c: number }).c;
      const postRes = await runCtxMain(['post', '--to', 'user', '--needs-reply', '-m', 'Main chat should reject needs-reply'], { env, cwd: fx.dir });
      assert.notEqual(postRes.exitCode, 0);
      assert.match(postRes.stderr, /--needs-reply is not supported on "ctx post"/);
      assert.doesNotMatch(postRes.stderr, /ctx issue create --needs-reply|ctx issue set <id> --needs-reply/);
      assert.match(postRes.stderr, /ctx issue say <id> --to user --needs-reply/);
      const inboxCountAfter = (fx.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'user' AND kind = 'message'`).get() as { c: number }).c;
      assert.equal(inboxCountAfter, inboxCountBefore);
    } finally {
      await fx.close();
    }
  });

  it('rejects -m/--message on ctx issue set, guards non-empty body overwrites, and permits empty-body fill, idempotent writes, and --replace-body', async () => {
    const fx = await startCtxKernel({ dir: tmp.makeDir('leaf-i4283-') });
    const env = fx.envFor('root');
    const originalBody =
      '### Investigation Evidence\n- Repro at packages/cli/src/ctx/commands/issue-mutations.ts:232\n- Verified live impact across 18 issues.\n';
    try {
      const richId = (JSON.parse((await runCtxMain(['issue', 'create', '--title', 'Rich evidence issue', '--body', originalBody, '--json'], { env, cwd: fx.dir })).stdout) as { id: string }).id;
      const emptyId = (JSON.parse((await runCtxMain(['issue', 'create', '--title', 'Empty body issue', '--json'], { env, cwd: fx.dir })).stdout) as { id: string }).id;
      const getIssue = (issueId: string) =>
        fx.db.raw.prepare(`SELECT body, assignee_id, status FROM issues WHERE id = ?`).get(issueId) as {
          body: string;
          assignee_id: string | null;
          status: string;
        };

      for (const args of [
        ['issue', 'set', richId, '-m', 'dispatched with I4240 to worker-1'],
        ['issue', 'set', richId, '--assignee', 'worker-1', '-m', 'dispatched with I4240'],
        ['issue', 'set', richId, '--message', 'deferred to next batch'],
        ['issue', 'set', richId, '--message=deferred to next batch'],
        ['issue', 'set', richId, '-m', 'even with replace-body', '--replace-body'],
        ['issue', 'set', emptyId, '-m', 'note on empty issue'],
      ]) {
        const res = await runCtxMain(args, { env, cwd: fx.dir });
        assert.notEqual(res.exitCode, 0);
        assert.match(res.stderr, /is not supported on "ctx issue set"/i);
        assert.match(res.stderr, /ctx issue say/i);
      }
      assert.equal(getIssue(richId).body, originalBody);
      assert.equal(getIssue(richId).assignee_id, 'root');
      assert.equal(getIssue(emptyId).body, '');

      const noteFile = path.join(fx.dir, 'remark.txt');
      fs.writeFileSync(noteFile, 'deferred to next batch\n', 'utf8');
      for (const tc of [
        { args: ['issue', 'set', richId, '--body', 'dispatched to worker-1'] },
        { args: ['issue', 'set', richId, '--assignee', 'worker-2', '--body', 'dispatched to worker-2'] },
        { args: ['issue', 'set', richId, '-d', 'short remark'] },
        { args: ['issue', 'set', richId, '--description', 'short remark'] },
        { args: ['issue', 'set', richId, '--file', noteFile] },
        { args: ['issue', 'set', richId, '--body-file', '-'], stdin: 'dispatched via stdin\n' },
        { args: ['issue', 'set', richId, '-f', '-'], stdin: 'dispatched via -f\n' },
        { args: ['issue', 'set', richId, '--body', ''] },
        { args: ['issue', 'set', richId, '--body', 'blocked explicit false', '--replace-body=false'] },
      ]) {
        const res = await runCtxMain(tc.args, { env, cwd: fx.dir, stdin: tc.stdin });
        assert.notEqual(res.exitCode, 0);
        assert.match(res.stderr, /Refusing to overwrite existing issue body/i);
        assert.match(res.stderr, /--replace-body/);
        assert.match(res.stderr, /ctx issue say/);
      }
      assert.equal(getIssue(richId).body, originalBody);
      assert.equal(getIssue(richId).assignee_id, 'root');

      const replaceWithoutBody = await runCtxMain(['issue', 'set', richId, '--status', 'doing', '--replace-body'], { env, cwd: fx.dir });
      assert.notEqual(replaceWithoutBody.exitCode, 0);
      assert.match(replaceWithoutBody.stderr, /--replace-body.*requires body input/i);

      const badBoolSpace = await runCtxMain(['issue', 'set', richId, '--body', 'x', '--replace-body', 'false'], { env, cwd: fx.dir });
      assert.notEqual(badBoolSpace.exitCode, 0);
      assert.match(badBoolSpace.stderr, /Boolean flags require "=" syntax/i);

      const badBoolVal = await runCtxMain(['issue', 'set', richId, '--body', 'x', '--replace-body=yes'], { env, cwd: fx.dir });
      assert.notEqual(badBoolVal.exitCode, 0);
      assert.match(badBoolVal.stderr, /Invalid boolean value "yes" for --replace-body/i);

      const missingIssue = await runCtxMain(['issue', 'set', 'I999999', '--body', 'hello'], { env, cwd: fx.dir });
      assert.notEqual(missingIssue.exitCode, 0);
      assert.match(missingIssue.stderr, /Issue not found: I999999/);

      assert.equal((await runCtxMain(['issue', 'set', emptyId, '--body', 'Initial body text', '--json'], { env, cwd: fx.dir })).exitCode, 0);
      assert.equal(getIssue(emptyId).body, 'Initial body text');

      assert.equal((await runCtxMain(['issue', 'set', richId, '--body', originalBody, '--json'], { env, cwd: fx.dir })).exitCode, 0);
      assert.equal(getIssue(richId).body, originalBody);

      assert.equal((await runCtxMain(['issue', 'set', richId, '--body', 'Intentional rewrite v2', '--replace-body', '--json'], { env, cwd: fx.dir })).exitCode, 0);
      assert.equal(getIssue(richId).body, 'Intentional rewrite v2');

      assert.equal(
        (await runCtxMain(['issue', 'set', richId, '--file', '-', '--replace-body', '--json'], { env, cwd: fx.dir, stdin: 'Intentional rewrite v3 via stdin\n' })).exitCode,
        0,
      );
      assert.equal(getIssue(richId).body, 'Intentional rewrite v3 via stdin\n');

      const helpRes = await runCtxMain(['issue', 'set', '--help'], { env, cwd: fx.dir });
      assert.equal(helpRes.exitCode, 0, helpRes.stderr);
      assert.match(helpRes.stdout, /--replace-body/);
      assert.match(helpRes.stdout, /ctx issue say/);

      const createdMId = (JSON.parse((await runCtxMain(['issue', 'create', '--title', 'Create -m ok', '-m', 'Created body', '--json'], { env, cwd: fx.dir })).stdout) as { id: string }).id;
      assert.equal(getIssue(createdMId).body, 'Created body');
      assert.equal((await runCtxMain(['issue', 'say', createdMId, '-m', 'Progress note', '--json'], { env, cwd: fx.dir })).exitCode, 0);
      assert.equal(getIssue(createdMId).body, 'Created body');
      assert.equal((await runCtxMain(['issue', 'close', createdMId, '-m', 'All done', '--json'], { env, cwd: fx.dir })).exitCode, 0);
      assert.equal(getIssue(createdMId).body, 'Created body');
    } finally {
      await fx.close();
    }
  });

  it('enforces the same non-empty body overwrite guard over LEAF_CTX_PROXY_SOCK when local state.db is absent', async () => {
    const rootDir = tmp.makeDir('leaf-i4283-proxy-');
    const serverDir = path.join(rootDir, 'srv');
    const workDir = path.join(rootDir, 'work');
    fs.mkdirSync(serverDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const fx = await startCtxKernel({
      dir: serverDir,
      actors: [
        { id: 'boss', kind: 'root', name: 'Boss', status: 'idle', workDir: serverDir },
        { id: 'w-proxy', kind: 'worker', name: 'Worker', parentId: 'boss', status: 'idle', workDir },
      ],
    });
    const proxySock = path.join(rootDir, 'p.sock');
    const proxy = createWorkerCapabilityProxy({
      upstreamSocketPath: fx.sockPath,
      socketPath: proxySock,
      actorId: 'w-proxy',
      actorKind: 'worker',
      parentId: 'boss',
    });
    try {
      await proxy.start();
      await fx.client.request({
        op: 'issue.create',
        callerActorId: 'boss',
        issue: { id: 'I4283', title: 'Proxy guarded issue', body: 'Original worker-visible evidence body', assigneeId: 'w-proxy' },
      });

      const workerEnv = cleanCtxTestEnv({
        LEAF_CTX_PROXY_SOCK: proxySock,
        LEAF_STATE_DB: path.join(rootDir, 'missing-state.db'),
        LEAF_ACTOR_ID: 'w-proxy',
      });

      const blocked = await runCtxMain(['issue', 'set', 'I4283', '--body', 'accidental overwrite'], { env: workerEnv, cwd: workDir });
      assert.notEqual(blocked.exitCode, 0);
      assert.match(blocked.stderr, /Refusing to overwrite existing issue body on I4283/);
      assert.equal((fx.db.raw.prepare(`SELECT body FROM issues WHERE id = 'I4283'`).get() as { body: string }).body, 'Original worker-visible evidence body');

      const allowed = await runCtxMain(['issue', 'set', 'I4283', '--body', 'Intentional proxy update', '--replace-body', '--json'], { env: workerEnv, cwd: workDir });
      assert.equal(allowed.exitCode, 0, allowed.stderr);
      assert.equal((fx.db.raw.prepare(`SELECT body FROM issues WHERE id = 'I4283'`).get() as { body: string }).body, 'Intentional proxy update');
    } finally {
      await proxy.close().catch(() => {});
      await fx.close();
    }
  });

  it('implements atomic 3-intent semantics and full legacy alias compatibility across create, set, and say', async () => {
    const fx = await startIssueKernel('leaf-i4298-cli-', [
      { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      { id: 'worker1', kind: 'worker', name: 'Worker1', parentId: 'agent1', status: 'idle' },
    ]);
    const envRoot = fx.envFor('agent1');
    const envWorker = fx.envFor('worker1');
    const getIssueRow = (id: string) =>
      fx.db.raw.prepare(`SELECT assignee_id, owner_signal, owner_exposed_at FROM issues WHERE id = ?`).get(id) as {
        assignee_id: string | null;
        owner_signal: string | null;
        owner_exposed_at: number | null;
      };
    const countOpenRequests = (id: string) =>
      (fx.db.raw.prepare(`SELECT COUNT(*) AS c FROM owner_requests WHERE issue_id = ? AND resolved_at IS NULL`).get(id) as { c: number }).c;

    try {
      const qCreated = JSON.parse((await runCtxMain(['issue', 'create', '--title', 'Internal refactor', '--json'], { env: envRoot, cwd: fx.dir })).stdout) as {
        id: string;
        ownerSignal: string;
        needsReply?: boolean;
      };
      assert.equal(qCreated.ownerSignal, 'quiet');
      assert.equal(qCreated.needsReply, undefined);
      assert.equal(getIssueRow(qCreated.id).assignee_id, 'agent1');
      assert.equal(getIssueRow(qCreated.id).owner_exposed_at, null);
      assert.equal(countOpenRequests(qCreated.id), 0);

      const issueCountBeforeRej = (fx.db.raw.prepare(`SELECT COUNT(*) AS c FROM issues`).get() as { c: number }).c;
      for (const argv of [
        ['issue', 'create', '--title', 'Quiet flag create', '--quiet'],
        ['issue', 'create', '--title', 'Release notes FYI', '--notify'],
        ['issue', 'create', '--title', 'Signal notify create', '--signal', 'notify'],
        ['issue', 'create', '--title', 'Signal quiet create', '--signal', 'quiet'],
        ['issue', 'create', '--title', 'Pick rollout window', '--needs-reply'],
        ['issue', 'create', '--title', 'Legacy needs-decision create', '--needs-decision'],
        ['issue', 'create', '--title', 'Signal needs_decision create', '--signal', 'needs_decision'],
        ['issue', 'set', qCreated.id, '--quiet'],
        ['issue', 'set', qCreated.id, '--notify'],
        ['issue', 'set', qCreated.id, '--signal', 'notify'],
        ['issue', 'set', qCreated.id, '--signal', 'quiet'],
        ['issue', 'set', qCreated.id, '--needs-reply'],
        ['issue', 'set', qCreated.id, '--needs-decision'],
        ['issue', 'set', qCreated.id, '--signal', 'needs_decision'],
      ]) {
        const rej = await runCtxMain(argv, { env: envRoot, cwd: fx.dir });
        assert.notEqual(rej.exitCode, 0, `expected non-zero exit for ${argv.join(' ')}`);
        assert.match(rej.stderr, /is not supported on "ctx issue (?:create|set)"/);
        assert.match(rej.stderr, /ctx issue say (?:<id>|I\d+) --to user/);
      }
      assert.equal((fx.db.raw.prepare(`SELECT COUNT(*) AS c FROM issues`).get() as { c: number }).c, issueCountBeforeRej);
      assert.equal(getIssueRow(qCreated.id).owner_exposed_at, null);
      assert.equal(getIssueRow(qCreated.id).owner_signal, 'quiet');

      for (const args of [
        ['create', '--title', 'Invalid', '--assignee', 'user'],
        ['set', qCreated.id, '--assignee', 'owner'],
        ['say', qCreated.id, 'Invalid', '--handoff', 'user'],
      ]) {
        const rejected = await runCtxMain(['issue', ...args], { env: envRoot, cwd: fx.dir });
        assert.notEqual(rejected.exitCode, 0);
        assert.match(rejected.stderr, /cannot be assigned/);
      }

      const sayId = (JSON.parse((await runCtxMain(['issue', 'create', '--title', 'Say 3-intent check', '--json'], { env: envRoot, cwd: fx.dir })).stdout) as { id: string }).id;
      assert.equal((JSON.parse((await runCtxMain(['issue', 'say', sayId, 'Internal note', '--json'], { env: envRoot, cwd: fx.dir })).stdout) as { ownerSignal: string }).ownerSignal, 'quiet');
      assert.equal(countOpenRequests(sayId), 0);

      const snObj = JSON.parse((await runCtxMain(['issue', 'say', sayId, 'Progress FYI', '--to', 'user', '--json'], { env: envRoot, cwd: fx.dir })).stdout) as {
        targets: string[];
        ownerSignal: string;
        requestRef?: string;
      };
      assert.deepEqual(snObj.targets, ['user']);
      assert.equal(snObj.ownerSignal, 'notify');
      assert.equal(snObj.requestRef, undefined);
      assert.equal(countOpenRequests(sayId), 0);

      const sayNeedsReplyText = await runCtxMain(['issue', 'say', sayId, 'Approve cutover?', '--needs-reply'], { env: envRoot, cwd: fx.dir });
      assert.equal(sayNeedsReplyText.exitCode, 0, sayNeedsReplyText.stderr);
      assert.match(sayNeedsReplyText.stdout, /said on .* -> user/);
      assert.equal(countOpenRequests(sayId), 1);
      const pendingSay = queryOwnerLeftRail(fx.db.raw).pending.find((item) => item.id === sayId);
      assert.ok(pendingSay);
      assert.equal(pendingSay.attentionKind, 'needs_reply');
      assert.equal(pendingSay.openRequests[0]!.requestRef, 'Q1');

      for (const argv of [
        ['issue', 'say', sayId, 'Bad', '--quiet'],
        ['issue', 'say', sayId, 'Bad', '--notify'],
        ['issue', 'say', sayId, 'Bad', '--needs-decision'],
        ['issue', 'say', sayId, 'Bad', '--signal', 'quiet'],
        ['issue', 'say', sayId, 'Bad', '--signal', 'notify'],
      ]) {
        const res = await runCtxMain(argv, { env: envRoot, cwd: fx.dir });
        assert.notEqual(res.exitCode, 0);
        assert.match(res.stderr, /Unknown flag/i);
      }

      const closedDoneObj = JSON.parse((await runCtxMain(['issue', 'create', '--title', 'Already shipped', '--status', 'done', '--json'], { env: envRoot, cwd: fx.dir })).stdout) as {
        id: string;
        ownerSignal: string;
        needsReply?: boolean;
      };
      assert.equal(closedDoneObj.ownerSignal, 'quiet');
      assert.equal(closedDoneObj.needsReply, undefined);
      assert.equal(getIssueRow(closedDoneObj.id).owner_signal, 'quiet');
      assert.equal(countOpenRequests(closedDoneObj.id), 0);

      const closedCancelledObj = JSON.parse((await runCtxMain(['issue', 'create', '--title', 'Declined item', '--status', 'cancelled', '--json'], { env: envRoot, cwd: fx.dir })).stdout) as {
        id: string;
        ownerSignal: string;
      };
      assert.equal(closedCancelledObj.ownerSignal, 'quiet');
      assert.equal(getIssueRow(closedCancelledObj.id).owner_signal, 'quiet');

      const prId = (JSON.parse((await runCtxMain(['issue', 'create', '--title', 'Deploy tonight?', '--json'], { env: envRoot, cwd: fx.dir })).stdout) as { id: string }).id;
      assert.equal((await runCtxMain(['issue', 'say', prId, 'Go at 22:00?', '--to', 'user', '--needs-reply', '--json'], { env: envRoot, cwd: fx.dir })).exitCode, 0);
      const ownerReply = await fx.client.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'issue_say', refId: prId, payload: { issueId: prId, text: 'Yes, deploy at 22:00.' } },
      });
      await fx.client.request({ op: 'issue.owner_state', state: { issueId: prId, lastReadSeq: ownerReply.inboxSeq } });
      assert.equal(getIssueRow(prId).owner_signal, 'quiet');
      assert.equal(countOpenRequests(prId), 0);
      assert.equal(queryOwnerLeftRail(fx.db.raw).pending.some((item) => item.id === prId), false);

      const userInboxBefore = (fx.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE ref_id = ? AND target_actor_id = 'user'`).get(prId) as { c: number }).c;
      const iprObj = JSON.parse((await runCtxMain(['issue', 'say', prId, 'Started staging deploy build', '--json'], { env: envRoot, cwd: fx.dir })).stdout) as {
        targets: string[];
        ownerSignal: string;
      };
      assert.deepEqual(iprObj.targets, ['agent1']);
      assert.equal(iprObj.ownerSignal, 'quiet');
      assert.equal((fx.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE ref_id = ? AND target_actor_id = 'user'`).get(prId) as { c: number }).c, userInboxBefore);
      assert.equal(queryOwnerLeftRail(fx.db.raw).pending.some((item) => item.id === prId), false);

      const efObj = JSON.parse((await runCtxMain(['issue', 'say', prId, 'Staging live, monitoring metrics', '--to', 'user', '--json'], { env: envRoot, cwd: fx.dir })).stdout) as {
        targets: string[];
        ownerSignal: string;
        needsReply?: boolean;
      };
      assert.deepEqual(efObj.targets, ['user']);
      assert.equal(efObj.ownerSignal, 'notify');
      assert.equal(efObj.needsReply, undefined);
      assert.equal(countOpenRequests(prId), 0);

      {
        const res = await runCtxMain(['issue', 'say', sayId, 'Worker ask', '--needs-reply'], { env: envWorker, cwd: fx.dir });
        assert.notEqual(res.exitCode, 0);
        assert.match(res.stderr, /PERMISSION_DENIED/i);
      }
    } finally {
      await fx.close();
    }
  });

  it('exposes issues created from unbound host CLI (cold-start scan-work takeover) to owner-rail while keeping bound actor turns and --quiet internal', async () => {
    const fx = await startIssueKernel('leaf-i4823-cli-', [
      { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      { id: 'worker1', kind: 'worker', name: 'Worker1', parentId: 'agent1', status: 'idle' },
    ]);
    const unboundHostEnv = cleanCtxTestEnv({
      LEAF_DATA_DIR: fx.dir,
      LEAF_STATE_DB: fx.dbPath,
      LEAF_TRACES_DIR: fx.tracesDir,
      LEAF_KERNEL_SOCK: fx.sockPath,
    });
    const boundRootEnv = fx.envFor('agent1');
    const boundTurnOnlyEnv = cleanCtxTestEnv({
      ...unboundHostEnv,
      LEAF_TURN_ID: 'turn-internal-1',
    });
    const boundWorkerEnv = fx.envFor('worker1');

    try {
      // 1. Unbound external CLI (`leaf.mjs ctx issue create --status todo ...`) exposes to Owner rail
      // without forging `created_by = 'user'`.
      const handoverRes = await runCtxMain(
        ['issue', 'create', '--status', 'todo', '--title', '接手未完成重构', '--file', '-'],
        {
          env: unboundHostEnv,
          cwd: fx.dir,
          stdin: '项目：/tmp/demo（分支：main）\n依据：未提交改动\n下一步：补齐单测\n',
        },
      );
      assert.equal(handoverRes.exitCode, 0, handoverRes.stderr);
      assert.match(handoverRes.stdout, /^I1 接手未完成重构/);

      const i1Row = fx.db.raw
        .prepare(`SELECT status, created_by, assignee_id, owner_exposed_at FROM issues WHERE id = 'I1'`)
        .get() as {
        status: string;
        created_by: string | null;
        assignee_id: string | null;
        owner_exposed_at: number | null;
      };
      assert.equal(i1Row.status, 'todo');
      assert.notEqual(i1Row.created_by, 'user');
      assert.equal(i1Row.assignee_id, 'agent1');
      assert.ok(typeof i1Row.owner_exposed_at === 'number' && i1Row.owner_exposed_at > 0);

      // 2. Legacy signal flags (`--quiet` / `--notify`) from unbound host CLI are rejected outright.
      for (const legacyFlag of ['--quiet', '--notify'] as const) {
        const rejectedHostRes = await runCtxMain(
          ['issue', 'create', '--status', 'todo', legacyFlag, '--title', '旧信号开关任务'],
          { env: unboundHostEnv, cwd: fx.dir },
        );
        assert.notEqual(rejectedHostRes.exitCode, 0);
        assert.match(rejectedHostRes.stderr, /is not supported on "ctx issue create"/);
      }

      // 3. Bound internal actor sessions (LEAF_ACTOR_ID / LEAF_TURN_ID / worker) remain internal by default.
      for (const [label, env] of [
        ['root actor', boundRootEnv],
        ['turn-bound shell', boundTurnOnlyEnv],
        ['worker actor', boundWorkerEnv],
      ] as const) {
        const res = await runCtxMain(
          ['issue', 'create', '--status', 'todo', '--title', `Internal from ${label}`],
          { env, cwd: fx.dir },
        );
        assert.equal(res.exitCode, 0, `${label}: ${res.stderr}`);
      }

      const rail = queryOwnerLeftRail(fx.db.raw);
      assert.deepEqual(
        rail.pending.map((item) => item.id),
        ['I1'],
      );
      assert.equal(rail.recent.length, 0);
      assert.equal(rail.counts.totalExposed, 1);
      assert.equal(rail.pending[0]?.openRequestCount, 0);
      assert.equal(rail.pending[0]?.attentionKind, 'unread');
    } finally {
      await fx.close();
    }
  });

  it('ctx issue close --idempotency-key replays identical close summary with deduplicated: true and fails closed with CONFLICT on mismatched summary, omitted summary, closeReason, status, or target issue', async () => {
    const fx = await startIssueKernel('leaf-i5391-close-cli-', [
      { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      { id: 'w1', kind: 'worker', name: 'Worker1', parentId: 'agent1', status: 'idle' },
    ]);
    const env = fx.envFor('agent1');
    try {
      const i1 = (JSON.parse((await runCtxMain(['issue', 'create', '--title', 'Close summary idem 1', '--json'], { env, cwd: fx.dir })).stdout) as { id: string }).id;
      const i2 = (JSON.parse((await runCtxMain(['issue', 'create', '--title', 'Close empty summary 2', '--json'], { env, cwd: fx.dir })).stdout) as { id: string }).id;
      const i3 = (JSON.parse((await runCtxMain(['issue', 'create', '--title', 'Close cross issue 3', '--json'], { env, cwd: fx.dir })).stdout) as { id: string }).id;
      const i4 = (JSON.parse((await runCtxMain(['issue', 'create', '--title', 'Pre-closed issue 4', '--status', 'done', '--json'], { env, cwd: fx.dir })).stdout) as { id: string }).id;

      // 1. Non-empty summary: exact replay vs mismatched summary / omitted summary / closeReason / --cancel / cross-issue
      const close1 = await runCtxMain(
        ['issue', 'close', i1, '--idempotency-key', 'close-k1', '--summary', 'Done A', '--json'],
        { env, cwd: fx.dir },
      );
      assert.equal(close1.exitCode, 0, close1.stderr);
      const close1Out = JSON.parse(close1.stdout) as { id: string; closeEventId: number; deduplicated: boolean; status: string };
      assert.equal(close1Out.deduplicated, false);
      assert.equal(close1Out.status, 'done');

      const close1Replay = await runCtxMain(
        ['issue', 'close', i1, '--idempotency-key', 'close-k1', '--summary', 'Done A', '--json'],
        { env, cwd: fx.dir },
      );
      assert.equal(close1Replay.exitCode, 0, close1Replay.stderr);
      const close1ReplayOut = JSON.parse(close1Replay.stdout) as typeof close1Out;
      assert.equal(close1ReplayOut.deduplicated, true);
      assert.equal(close1ReplayOut.closeEventId, close1Out.closeEventId);

      for (const conflictArgs of [
        ['issue', 'close', i1, '--idempotency-key', 'close-k1', '--summary', 'Done B DIFFERENT', '--json'],
        ['issue', 'close', i1, '--idempotency-key', 'close-k1', '--json'],
        ['issue', 'close', i1, '--idempotency-key', 'close-k1', '--summary', 'Done A', '--reason', 'done', '--json'],
        ['issue', 'close', i1, '--idempotency-key', 'close-k1', '--summary', 'Done A', '--cancel', '--json'],
        ['issue', 'close', i3, '--idempotency-key', 'close-k1', '--summary', 'Done A', '--json'],
      ]) {
        const rej = await runCtxMain(conflictArgs, { env, cwd: fx.dir });
        assert.notEqual(rej.exitCode, 0, `expected CONFLICT for ${conflictArgs.join(' ')}`);
        assert.match(rej.stderr, /CONFLICT/i);
      }

      const shown1 = JSON.parse((await runCtxMain(['issue', 'show', i1, '--json'], { env, cwd: fx.dir })).stdout) as {
        status: string;
        result: string;
      };
      assert.equal(shown1.status, 'done');
      assert.equal(shown1.result, 'Done A');
      assert.equal((fx.db.raw.prepare(`SELECT status FROM issues WHERE id = ?`).get(i3) as { status: string }).status, 'todo');

      // 2. Empty summary initial close: exact empty replay succeeds, non-empty summary reuse rejects with CONFLICT
      const close2 = await runCtxMain(['issue', 'close', i2, '--idempotency-key', 'close-k2', '--json'], { env, cwd: fx.dir });
      assert.equal(close2.exitCode, 0, close2.stderr);
      const close2Replay = await runCtxMain(['issue', 'close', i2, '--idempotency-key', 'close-k2', '--json'], { env, cwd: fx.dir });
      assert.equal(close2Replay.exitCode, 0, close2Replay.stderr);
      assert.equal((JSON.parse(close2Replay.stdout) as { deduplicated: boolean }).deduplicated, true);

      const close2Diff = await runCtxMain(
        ['issue', 'close', i2, '--idempotency-key', 'close-k2', '--summary', 'Late summary', '--json'],
        { env, cwd: fx.dir },
      );
      assert.notEqual(close2Diff.exitCode, 0);
      assert.match(close2Diff.stderr, /CONFLICT/i);

      // 3. Pre-closed issue: idempotency key recorded in batch_idempotency still rejects mismatched summary reuse
      const close4 = await runCtxMain(
        ['issue', 'close', i4, '--idempotency-key', 'close-k4', '--summary', 'Preclosed A', '--json'],
        { env, cwd: fx.dir },
      );
      assert.equal(close4.exitCode, 0, close4.stderr);
      const close4Replay = await runCtxMain(
        ['issue', 'close', i4, '--idempotency-key', 'close-k4', '--summary', 'Preclosed A', '--json'],
        { env, cwd: fx.dir },
      );
      assert.equal(close4Replay.exitCode, 0, close4Replay.stderr);
      assert.equal((JSON.parse(close4Replay.stdout) as { deduplicated: boolean }).deduplicated, true);

      const close4Diff = await runCtxMain(
        ['issue', 'close', i4, '--idempotency-key', 'close-k4', '--summary', 'Preclosed B', '--json'],
        { env, cwd: fx.dir },
      );
      assert.notEqual(close4Diff.exitCode, 0);
      assert.match(close4Diff.stderr, /CONFLICT/i);
    } finally {
      await fx.close();
    }
  });

  it('rejects legacy signal flags on ctx issue create/set with zero ghost Owner-exposed rows and keeps assigned workers unblocked until ctx issue say --to user', async () => {
    const fx = await startIssueKernel('leaf-i5442-cli-', [
      { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      { id: 'worker-1', kind: 'worker', name: 'Worker1', parentId: 'agent1', status: 'idle' },
    ]);
    const rootEnv = fx.envFor('agent1');
    const workerEnv = fx.envFor('worker-1');
    try {
      for (const badCreate of [
        ['issue', 'create', '--status', 'todo', '--notify', '--title', 'Ghost notify issue', '-m', 'Body'],
        ['issue', 'create', '--status', 'todo', '--signal', 'notify', '--title', 'Ghost signal notify', '-m', 'Body'],
        ['issue', 'create', '--title', 'Ghost quiet', '--quiet'],
        ['issue', 'create', '--title', 'Ghost needs-decision', '--needs-decision'],
      ]) {
        const res = await runCtxMain(badCreate, { env: rootEnv, cwd: fx.dir });
        assert.notEqual(res.exitCode, 0, `expected failure for ${badCreate.join(' ')}`);
        assert.match(res.stderr, /is not supported on "ctx issue create"/);
        assert.match(res.stderr, /ctx issue say <id> --to user/);
      }
      assert.equal(
        (fx.db.raw.prepare(`SELECT COUNT(*) AS c FROM issues`).get() as { c: number }).c,
        0,
        'rejected ctx issue create calls must not insert ghost issues',
      );
      assert.equal(
        (fx.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'user'`).get() as { c: number }).c,
        0,
      );

      // Normal internal issue assigned to worker-1 stays internal; set --notify/--signal notify is rejected without latching owner_exposed_at
      const created = await runCtxMain(
        ['issue', 'create', '--status', 'doing', '--assignee', 'worker-1', '--title', 'Worker follow-up task', '-m', 'Initial scope', '--json'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(created.exitCode, 0, created.stderr);
      const { id } = JSON.parse(created.stdout) as { id: string };

      for (const badSet of [
        ['issue', 'set', id, '--notify'],
        ['issue', 'set', id, '--signal', 'notify'],
        ['issue', 'set', id, '--quiet'],
        ['issue', 'set', id, '--needs-decision'],
      ]) {
        const res = await runCtxMain(badSet, { env: rootEnv, cwd: fx.dir });
        assert.notEqual(res.exitCode, 0, `expected failure for ${badSet.join(' ')}`);
        assert.match(res.stderr, /is not supported on "ctx issue set"/);
        assert.match(res.stderr, new RegExp(`ctx issue say ${id} --to user`));
      }

      const beforeSayRow = fx.db.raw
        .prepare(`SELECT owner_signal, notify_at, owner_exposed_at FROM issues WHERE id = ?`)
        .get(id) as { owner_signal: string | null; notify_at: number; owner_exposed_at: number | null };
      assert.equal(beforeSayRow.owner_signal, 'quiet');
      assert.equal(beforeSayRow.notify_at, 0);
      assert.equal(beforeSayRow.owner_exposed_at, null);

      // Assigned worker can still mutate the internal issue without hitting Owner-exposed PERMISSION_DENIED
      const workerEdit = await runCtxMain(
        ['issue', 'set', id, '--body', 'Updated scope with verified findings', '--replace-body', '--json'],
        { env: workerEnv, cwd: fx.dir },
      );
      assert.equal(workerEdit.exitCode, 0, workerEdit.stderr);

      // Explicit ctx issue say --to user records a real inbox message and exposes the issue legitimately
      const sayUser = await runCtxMain(
        ['issue', 'say', id, 'Milestone ready for Owner review', '--to', 'user', '--json'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(sayUser.exitCode, 0, sayUser.stderr);
      const afterSayRow = fx.db.raw
        .prepare(`SELECT owner_signal, notify_at, owner_exposed_at FROM issues WHERE id = ?`)
        .get(id) as { owner_signal: string | null; notify_at: number; owner_exposed_at: number | null };
      assert.equal(afterSayRow.owner_signal, 'notify');
      assert.ok(afterSayRow.notify_at > 0);
      assert.ok(typeof afterSayRow.owner_exposed_at === 'number' && afterSayRow.owner_exposed_at > 0);
      assert.equal(
        (fx.db.raw.prepare(`SELECT COUNT(*) AS c FROM inbox WHERE target_actor_id = 'user' AND ref_id = ?`).get(id) as { c: number }).c,
        1,
      );
    } finally {
      await fx.close();
    }
  });

  it('keeps plain-text ctx issue say --to user closed issues in recent after read while excluding pure internal create+comment+close', async () => {
    const fx = await startIssueKernel('leaf-plain-say-recent-cli-', [
      { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' },
      { id: 'worker-1', kind: 'worker', name: 'Worker 1', parentId: 'agent1', status: 'idle' },
    ]);
    const rootEnv = fx.envFor('agent1');
    try {
      // 1. Plain-text delivery posted via `ctx issue say <id> --to user` and closed via `ctx issue close`
      const postedCreate = await runCtxMain(
        ['issue', 'create', '--title', 'Plain text user delivery', '--json'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(postedCreate.exitCode, 0, postedCreate.stderr);
      const { id: postedId } = JSON.parse(postedCreate.stdout) as { id: string };

      const postedSay = await runCtxMain(
        ['issue', 'say', postedId, '纯文字交付已完成，可以直接验收。', '--to', 'user', '--json'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(postedSay.exitCode, 0, postedSay.stderr);

      const postedClose = await runCtxMain(
        ['issue', 'close', postedId, '--json'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(postedClose.exitCode, 0, postedClose.stderr);

      // 2. Pure internal issue: create + internal worker comment + silent close
      const internalCreate = await runCtxMain(
        ['issue', 'create', '--title', 'Internal background cleanup', '--assignee', 'worker-1', '--json'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(internalCreate.exitCode, 0, internalCreate.stderr);
      const { id: internalId } = JSON.parse(internalCreate.stdout) as { id: string };

      const internalSay = await runCtxMain(
        ['issue', 'say', internalId, 'Internal progress note for worker', '--to', 'worker-1', '--json'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(internalSay.exitCode, 0, internalSay.stderr);

      const internalClose = await runCtxMain(
        ['issue', 'close', internalId, '--json'],
        { env: rootEnv, cwd: fx.dir },
      );
      assert.equal(internalClose.exitCode, 0, internalClose.stderr);

      // Before Owner reads: postedId is unread in pending; internalId is absent from both pending and recent
      let rail = queryOwnerLeftRail(fx.db.raw);
      assert.deepEqual(rail.pending.map((i) => i.id), [postedId]);
      assert.equal(rail.pending[0]!.attentionKind, 'unread');
      assert.equal(rail.pending[0]!.isUnread, true);
      assert.equal(rail.recent.some((i) => i.id === internalId), false);

      // Owner reads postedId -> must move into recent and stay visible; internalId remains excluded
      const latestSeq = rail.pending[0]!.latestVisibleSeq;
      const latestAt = rail.pending[0]!.lastActivityAt;
      await fx.client.request({
        op: 'issue.owner_state',
        state: { issueId: postedId, lastReadSeq: latestSeq, lastReadAt: latestAt },
      });

      rail = queryOwnerLeftRail(fx.db.raw);
      assert.equal(rail.pending.length, 0);
      assert.deepEqual(rail.recent.map((i) => i.id), [postedId]);
      assert.equal(rail.recent[0]!.isUnread, false);
      assert.equal(rail.recent[0]!.attentionKind, null);
      assert.ok(rail.recent[0]!.ownerExposedAt > 0);
      assert.equal(rail.recent.some((i) => i.id === internalId), false);
    } finally {
      await fx.close();
    }
  });
});
