import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { waitForCondition as waitFor } from './helpers/async.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  EXPIRED_TOOL_PLACEHOLDER,
  KernelServer,
  openKernelDb,
  putTrace,
  startKernel,
  type WakeupEvent,
} from '../../kernel/src/index.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { makeTmpDir } from './helpers/tmp.ts';
import { runCtx } from './helpers/stdio.ts';



describe('ctx CLI full E2E subprocess suite against live leaf-kernel', () => {
  it('covers delegate, actor kill, wait, ps, issue, note, compact, show, log, memory, overview, status', async () => {
    const dir = makeTmpDir('leaf-ctx-cli-e2e-');
    const stateDbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    const workRoot = path.join(dir, 'workspace');
    fs.mkdirSync(workRoot, { recursive: true });

    const prevSandboxMode = process.env.LEAF_SANDBOX_MODE;
    process.env.LEAF_SANDBOX_MODE = 'local';
    const kernel = await startKernel({
      stateDbPath,
      tracesDir,
      socketPath,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      commandWorktreeRoot: workRoot,
    });
    if (prevSandboxMode === undefined) delete process.env.LEAF_SANDBOX_MODE;
    else process.env.LEAF_SANDBOX_MODE = prevSandboxMode;

    const env = {
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_STATE_DB: stateDbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_ACTOR_ID: 'root',
      LEAF_SANDBOX_ROOT: workRoot,
    };

    try {
      // Seed root actor so command completion & issue notifications can deliver to root
      kernel.db.raw
        .prepare(
          `INSERT OR IGNORE INTO actors (id, kind, name, status, updated_at) VALUES (?, ?, ?, 'idle', ?)`,
        )
        .run('root', 'root', 'root', Date.now());

      // 1. issue create / list / show / set / close / reopen + delegate worker
      const ic1 = await runCtx(['issue', 'create', '--title', '实现定时器模块', '--body', '支持持久化闹钟与巡检', '--priority', '1', '--json'], env);
      assert.equal(ic1.code, 0, ic1.stderr);
      const issue1 = JSON.parse(ic1.stdout);
      assert.equal(issue1.id, 'I1');

      const sp = await runCtx(['delegate', 'agy', 'Implement feature X', '--issue', 'I1', '--id', 'w-alpha', '--name', 'alpha', '--json'], env, { cwd: workRoot });
      assert.equal(sp.code, 0, sp.stderr);
      const spData = JSON.parse(sp.stdout);
      assert.equal(spData.id, 'w-alpha');

      // 2. note + compact + log + show (on w-alpha)
      const wEnv = { ...env, LEAF_ACTOR_ID: 'w-alpha' };
      const note1 = await runCtx(['note', '-m', 'line1\nline2\nline3\nline4\nline5', '--sources', 'input1', '--id', 'note101', '--json'], wEnv);
      assert.equal(note1.code, 0, note1.stderr);
      assert.equal(JSON.parse(note1.stdout).id, 'note101');

      // show with #L2-L4 and -n (strict read-only: test with invalid socket path to prove read-only isolation!)
      const roOnlyEnv = { ...wEnv, LEAF_KERNEL_SOCK: path.join(dir, 'nonexistent.sock') };
      const catRange = await runCtx(['show', '-n', 'note101#L2-L4'], roOnlyEnv);
      assert.equal(catRange.code, 0, catRange.stderr);
      assert.equal(catRange.stdout.trim(), '2: line2\n3: line3\n4: line4');

      // Put an expired tool trace + test missing toolN -> both return silent [output expired] with exit 0
      putTrace(kernel.db, tracesDir, 'tool42', 'old tool output', {
        expiresAt: Date.now() - 1000,
        pinned: false,
      });
      const catExpired = await runCtx(['show', 'tool42'], roOnlyEnv);
      assert.equal(catExpired.code, 0);
      assert.equal(catExpired.stderr, '');
      assert.equal(catExpired.stdout.trim(), EXPIRED_TOOL_PLACEHOLDER);

      const catMissing = await runCtx(['show', 'tool9999'], roOnlyEnv);
      assert.equal(catMissing.code, 0);
      assert.equal(catMissing.stderr, '');
      assert.equal(catMissing.stdout.trim(), EXPIRED_TOOL_PLACEHOLDER);

      // 4. compact via stdin (-f -) deactivates old active view_entries and keeps compact note active
      const cmp = await runCtx(
        ['compact', '-f', '-', '--sources', 'note101', '--json'],
        wEnv,
        { stdin: 'Detail summary note\n---\nFinal compact handoff note' },
      );
      assert.equal(cmp.code, 0, cmp.stderr);
      const cmpData = JSON.parse(cmp.stdout);
      assert.equal(cmpData.deactivated, 1);
      assert.equal(cmpData.noteIds.length, 2);

      // log --grep (read-only)
      const logRes = await runCtx(['log', '--grep', 'Final compact', '--json'], roOnlyEnv);
      assert.equal(logRes.code, 0, logRes.stderr);
      const logRows = JSON.parse(logRes.stdout);
      assert.equal(logRows.length, 1);
      assert.equal(logRows[0].id, cmpData.compactNoteId);

      // 5. downstream issue create / list / show / set / close / reopen
      const ic2 = await runCtx(['issue', 'create', '--title', '下游验收单', '--blocked-by', 'I1', '--json'], env);
      assert.equal(ic2.code, 0, ic2.stderr);
      assert.equal(JSON.parse(ic2.stdout).id, 'I2');

      const iList = await runCtx(['issue', 'list', '--grep', '持久化闹钟', '--json'], roOnlyEnv);
      assert.equal(iList.code, 0, iList.stderr);
      assert.equal(JSON.parse(iList.stdout).length, 1);

      const iShow = await runCtx(['issue', 'show', 'I2', '--json'], roOnlyEnv);
      assert.equal(iShow.code, 0, iShow.stderr);
      assert.equal(JSON.parse(iShow.stdout).blockers[0].id, 'I1');

      const iSet = await runCtx(['issue', 'set', 'I1', '--assignee', 'w-alpha', '--priority', '0', '--json'], env);
      assert.equal(iSet.code, 0, iSet.stderr);

      const iClose = await runCtx(['issue', 'close', 'I1', '--reason', 'completed', '--result', 'all green', '--json'], env);
      assert.equal(iClose.code, 0, iClose.stderr);
      assert.equal(JSON.parse(iClose.stdout).status, 'done');

      const iReopen = await runCtx(['issue', 'reopen', 'I1', '--json'], env);
      assert.equal(iReopen.code, 0, iReopen.stderr);
      assert.equal(JSON.parse(iReopen.stdout).status, 'todo');

      // 6. delegate (requires explicit open --issue)
      const del = await runCtx(['delegate', 'claude', 'Fix unit tests', '--issue', 'I1', '--id', 'w-del1', '--json'], env, { cwd: workRoot });
      assert.equal(del.code, 0, del.stderr);
      assert.equal(JSON.parse(del.stdout).cli, 'claude');

      // 7. ps (read-only)
      const psRes = await runCtx(['ps', '--json'], roOnlyEnv);
      assert.equal(psRes.code, 0, psRes.stderr);
      const psData = JSON.parse(psRes.stdout);
      const actorIds = psData.actors.map((a: { id: string }) => a.id);
      assert.ok(actorIds.includes('w-alpha'));
      assert.ok(actorIds.includes('w-del1'));

      // 8. actor kill + wait
      const killRes = await runCtx(['actor', 'kill', 'w-del1', '--reason', 'no_longer_needed', '--json'], env);
      assert.equal(killRes.code, 0, killRes.stderr);

      const waitKilled = await runCtx(['wait', 'w-del1', '--timeout', '2000', '--json'], env);
      assert.equal(waitKilled.code, 0, waitKilled.stderr);
      assert.equal(JSON.parse(waitKilled.stdout).status, 'killed');

      // 9. dead CLI commands `memory` and `overview` fail fast as unknown commands
      const mRemoved = await runCtx(['memory', 'list'], roOnlyEnv);
      assert.equal(mRemoved.code, 2);
      assert.match(mRemoved.stderr, /Unknown ctx command: memory/);

      const oRemoved = await runCtx(['overview', 'get'], roOnlyEnv);
      assert.equal(oRemoved.code, 2);
      assert.match(oRemoved.stderr, /Unknown ctx command: overview/);

      // 11. status (read-only)
      const st = await runCtx(['status', '--json'], roOnlyEnv);
      assert.equal(st.code, 0, st.stderr);
      const stData = JSON.parse(st.stdout);
      assert.equal(stData.actorId, 'w-alpha');
      assert.equal(stData.activeEntries, 1);
      assert.equal(stData.openIssues, 2);

      // 12. D11: sandbox can-write removed — rejected as unknown command
      const sbRemoved = await runCtx(['sandbox', 'can-write', path.join(workRoot, 'src/app.ts'), '--json'], roOnlyEnv, { cwd: workRoot });
      assert.notEqual(sbRemoved.code, 0);
      assert.match(sbRemoved.stderr, /Unknown ctx command: sandbox/);
    } finally {
      await kernel.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('E2E: persistent when alarm scheduled via ctx CLI survives kernel restart and wakes on time', async () => {
    const dir = makeTmpDir('leaf-ctx-cli-e2e-');
    const stateDbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');

    const env = {
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_STATE_DB: stateDbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_ACTOR_ID: 'alarm-actor',
    };

    const k1 = await startKernel({ stateDbPath, tracesDir, socketPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const startTs = Date.now();
    let alarmSeq = 0;
    try {
      k1.db.raw
        .prepare(
          `INSERT OR IGNORE INTO actors (id, kind, name, status, updated_at) VALUES (?, 'worker', ?, 'idle', ?)`,
        )
        .run('alarm-actor', 'alarm-actor', Date.now());

      // Schedule a persistent when alarm 220ms in the future via CLI
      const p1 = await runCtx(
        ['post', '--to', 'alarm-actor', '--body', 'wake up!', '--when', '220ms', '--key', 'k-restart', '--json'],
        env,
      );
      assert.equal(p1.code, 0, p1.stderr);
      alarmSeq = Number(JSON.parse(p1.stdout).posted?.inboxSeq);
      assert.ok(alarmSeq > 0, `Expected positive alarm seq, got ${p1.stdout}`);
    } finally {
      await k1.stop();
    }

    // Restart kernel #2 on same state.db, registering onWakeup BEFORE server2.start()
    // so an immediate wakeup under CPU contention is never missed.
    const db2 = openKernelDb(stateDbPath);
    const server2 = new KernelServer(db2, {
      socketPath,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
    });
    const wakeups: WakeupEvent[] = [];
    server2.scheduler.onWakeup((ev) => wakeups.push(ev));
    await server2.start();

    try {
      await waitFor(
        () => wakeups.some((w) => w.actorId === 'alarm-actor' && w.reason === 'timer' && w.inboxSeq === alarmSeq),
        2500,
      );
      assert.ok(Date.now() - startTs >= 180, 'Persistent alarm should fire on schedule after restart');
    } finally {
      await server2.close();
      db2.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
