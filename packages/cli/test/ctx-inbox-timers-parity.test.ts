import { createWorkerCapabilityProxy } from '../../execd/src/index.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { KernelClient, KernelServer, openKernelDb, rebuildAllSearchIndexesInTx } from '../../kernel/src/index.ts';
import { runCtxMain } from '../src/ctx/index.ts';
import { KernelClient as CtxKernelClient } from '../src/ctx/kernel-client.ts';
import { InProcessKernelBridge } from '../src/in-process-bridge.ts';
import { runCtx } from './helpers/stdio.ts';

describe('ctx inbox and ctx timers parity', () => {
  const tempDirs: string[] = [];

  function makeDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-ctx-inbox-timers-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });


  async function createHarness() {
    const dir = makeDir();
    const dbPath = path.join(dir, 'state.db');
    const tracesDir = path.join(dir, 'traces');
    const socketPath = path.join(dir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const now = Date.now();
    const insertActor = db.raw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertActor.run('root', 'root', 'root', null, null, 'idle', null, dir, -1, 0, now);
    insertActor.run('worker-a', 'worker', 'worker-a', 'root', null, 'idle', null, dir, -1, 0, now);
    insertActor.run('worker-b', 'worker', 'worker-b', 'root', null, 'idle', null, dir, -1, 0, now);

    const server = new KernelServer(db, {
      socketPath,
      tracesDir,
      groupCommitMs: 1,
      idleSweepIntervalMs: 0,
      env: cleanCtxTestEnv(),
    });
    await server.start();

    const env: NodeJS.ProcessEnv = {
      LEAF_STATE_DB: dbPath,
      LEAF_TRACES_DIR: tracesDir,
      LEAF_KERNEL_SOCK: socketPath,
      LEAF_ACTOR_ID: 'root',
    };

    return { dir, db, server, env };
  }

  it('rejects a missing recipient before scheduling anyone and retries once per target', async () => {
    const { dir, db, server, env } = await createHarness();
    try {
      const post = (to: string) => runCtx(['post', '--to', to, '-m', 'batch', '--when', '2s every 1d'], env, dir);
      const targets = () => db.raw.prepare('SELECT target_actor_id FROM inbox ORDER BY seq').all()
        .map(row => row.target_actor_id);
      const failed = await post('worker-a,missing');
      assert.equal(failed.exitCode, 1);
      assert.match(failed.stderr, /missing/);
      assert.deepEqual(targets(), []);
      const retry = await post('worker-a,worker-b');
      assert.equal(retry.exitCode, 0, retry.stderr);
      assert.deepEqual(targets(), ['worker-a', 'worker-b']);
    } finally {
      await server.close();
      db.close();
    }
  });

  it('ctx cancel reports a conflict when a selected timer reaches its deadline', async (t) => {
    const { dir, db, server, env } = await createHarness();
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    try {
      const post = await runCtx(['post', '--to', 'user', '-m', 'race', '--when', '1h every 1h', '--json'], env, dir);
      assert.equal(post.exitCode, 0, post.stderr);
      const seq = JSON.parse(post.stdout).posted.inboxSeq;
      const request = CtxKernelClient.prototype.request;
      t.mock.method(CtxKernelClient.prototype, 'request', function (this: CtxKernelClient, req: Parameters<typeof request>[0]) {
        if (req.op === 'inbox.drain') now += 3_600_000;
        return request.call(this, req);
      });
      const result = await runCtx(['cancel', String(seq)], env, dir);
      assert.equal(result.exitCode, 1);
      assert.match(result.stderr, /already due or changed/);
      assert.equal(db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(seq)?.drained_at, null);
    } finally {
      await server.close();
      db.close();
    }
  });

  it('cancels the next ctx post occurrence through the local bridge and stays cancelled after restart', async (t) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const { dir, db, server, env } = await createHarness();
    const bridge = new InProcessKernelBridge(server);
    let kernel = server;
    try {
      const result = await runCtx(['post', '--to', 'user', '-m', 'repeat', '--when', '0s every 1h', '--json'], env, dir);
      assert.equal(result.exitCode, 0, result.stderr);
      const seq = JSON.parse(result.stdout).posted.inboxSeq;
      const rows = db.raw.prepare("SELECT seq, delivered_at, drained_at FROM inbox WHERE target_actor_id = 'user' ORDER BY seq");
      const [first, next] = rows.all();
      assert.equal(first.seq, seq);
      assert.ok(next);
      assert.equal((await bridge.cancelInboxTimer(seq)).cancelled, false);
      assert.equal((await bridge.cancelInboxTimer(Number(next.seq))).cancelled, true);
      assert.equal(kernel.timers.getMetrics().armedInboxTimers, 0);
      await bridge.close();
      await kernel.close();
      now += 7_200_000;
      kernel = new KernelServer(db, { socketPath: env.LEAF_KERNEL_SOCK!, groupCommitMs: 1, idleSweepIntervalMs: 0, env: cleanCtxTestEnv() });
      await kernel.start();
      await kernel.handleRequest({ id: 'flush', op: 'inbox.drain', seqs: [] });
      assert.deepEqual(rows.all().map(r => [r.delivered_at, r.drained_at]), [[first.delivered_at, null], [null, first.delivered_at]]);
      assert.equal(kernel.timers.getMetrics().armedInboxTimers, 0);
    } finally {
      await bridge.close();
      await kernel.close();
      db.close();
    }
  });

  it('uses the client time zone for both single and recurring first deliveries', async () => {
    const { dir, db, server, env } = await createHarness();
    try {
      const cli = fileURLToPath(new URL('../bin/ctx.mjs', import.meta.url));
      const start = '2099-12-22 09:00';
      const localIsShanghaiOffset = new Date(start).getTimezoneOffset() === -480;
      const TZ = localIsShanghaiOffset ? 'UTC' : 'Asia/Shanghai';
      for (const when of [start, start + ' every 1d']) {
        await promisify(execFile)(process.execPath, [cli, 'post', '--to', 'worker-a', '-m', 'tz', '--when', when], {
          cwd: dir, env: cleanCtxTestEnv({ ...env, TZ, LEAF_CTX_USE_SRC: '1' }),
        });
      }
      const expected = Date.parse('2099-12-22T09:00:00' + (localIsShanghaiOffset ? 'Z' : '+08:00'));
      assert.deepEqual(db.raw.prepare('SELECT deliver_at FROM inbox ORDER BY seq').all().map(row => row.deliver_at),
        [expected, expected]);
    } finally {
      await server.close();
      db.close();
    }
  });

  it('keeps Shanghai daily reminders at 09:00 through UTC kernel restarts', async (t) => {
    const previous = process.env.TZ;
    t.after(() => {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    });
    process.env.TZ = 'UTC';
    let now = Date.parse('2026-12-20T17:00:00+08:00');
    t.mock.method(Date, 'now', () => now);
    const { dir, db, server, env } = await createHarness();
    let kernel = server;
    try {
      const cli = fileURLToPath(new URL('../bin/ctx.mjs', import.meta.url));
      const clock = 'data:text/javascript,Date.now=()=>' + now;
      for (const [to, when] of [
        ['user', '09:00 every 1d'],
        ['worker-a', '09:00 every 1d'],
        ['worker-b', '2026-12-21 09:00 every 1d'],
      ]) {
        await promisify(execFile)(process.execPath, [
          '--import', clock, cli, 'post', '--to', to, '-m', 'daily', '--when', when,
        ], { cwd: dir, env: cleanCtxTestEnv({ ...env, TZ: 'Asia/Shanghai', LEAF_CTX_USE_SRC: '1' }) });
      }
      const query = db.raw.prepare('SELECT deliver_at FROM inbox WHERE target_actor_id = ? ORDER BY seq');
      const expected: number[] = [];
      for (const day of [21, 22, 23]) {
        const due = Date.parse(`2026-12-${day}T09:00:00+08:00`);
        expected.push(due);
        for (const target of ['user', 'worker-a', 'worker-b']) {
          for (let i = 0; i < 200 && query.all(target).length < expected.length; i++) await sleep(10);
          assert.deepEqual(query.all(target).map(row => row.deliver_at), expected, target);
        }
        if (day === 23) break;
        await kernel.close();
        now = due;
        kernel = new KernelServer(db, { socketPath: env.LEAF_KERNEL_SOCK!, groupCommitMs: 1, idleSweepIntervalMs: 0, env: cleanCtxTestEnv() });
        await kernel.start();
      }
    } finally {
      await kernel.close();
      db.close();
    }
  });

  it('prints help for ctx inbox, ctx timers, and includes them in ctx --help', async () => {
    const dir = makeDir();
    const env: NodeJS.ProcessEnv = { LEAF_ACTOR_ID: 'root', LEAF_DATA_DIR: dir };

    const inboxHelp = await runCtx(['inbox', '--help'], env, dir);
    assert.equal(inboxHelp.exitCode, 0, inboxHelp.stderr);
    assert.match(inboxHelp.stdout, /Usage: ctx inbox/);
    assert.match(inboxHelp.stdout, /--take/);

    const timersHelp = await runCtx(['ps', '--help'], env, dir);
    assert.equal(timersHelp.exitCode, 0, timersHelp.stderr);
    assert.match(timersHelp.stdout, /--timers/);

    const rootHelp = await runCtx(['--help'], env, dir);
    assert.equal(rootHelp.exitCode, 0, rootHelp.stderr);
    assert.match(rootHelp.stdout, /\binbox\b/);
    assert.match(rootHelp.stdout, /--timers\b/);
  });

  it('lists queued unread inbox messages and pending timed posts for current actor (read-only)', async () => {
    const { dir, db, server, env } = await createHarness();
    try {
      const roEnv = { ...env, LEAF_ACTOR_ID: 'worker-a', LEAF_KERNEL_SOCK: path.join(dir, 'missing.sock') };

      // Empty inbox
      const emptyTxt = await runCtx(['inbox'], roEnv, dir);
      assert.equal(emptyTxt.exitCode, 0, emptyTxt.stderr);
      assert.match(emptyTxt.stdout, /queued: none/);
      assert.match(emptyTxt.stdout, /timed: none/);

      const emptyJson = await runCtx(['inbox', '--json'], roEnv, dir);
      assert.equal(emptyJson.exitCode, 0, emptyJson.stderr);
      assert.deepEqual(JSON.parse(emptyJson.stdout), { queued: [], timed: [] });

      // Post an immediate message from root -> worker-a
      const p1 = await runCtx(['post', '--to', 'worker-a', '--body', 'Please check PR #42\nSecond line', '--json'], env, dir);
      assert.equal(p1.exitCode, 0, p1.stderr);
      const seq1 = JSON.parse(p1.stdout).posted.inboxSeq as number;

      // Post an immediate message from root -> worker-b (should NOT appear in worker-a inbox)
      const pOther = await runCtx(['post', '--to', 'worker-b', '--body', 'Other worker task', '--json'], env, dir);
      assert.equal(pOther.exitCode, 0, pOther.stderr);

      // Post two future timed posts involving worker-a (later one posted first to verify soonest-first sorting)
      const tLate = await runCtx(
        ['post', '--to', 'worker-a', '--body', 'Later reminder', '--when', '2h', '--key', 'late-key', '--json'],
        env,
        dir,
      );
      assert.equal(tLate.exitCode, 0, tLate.stderr);
      const seqLate = JSON.parse(tLate.stdout).posted.inboxSeq as number;

      const workerAEnv = { ...env, LEAF_ACTOR_ID: 'worker-a' };
      const tSoon = await runCtx(
        ['post', '--to', 'root', '--body', 'Soon follow-up', '--when', '30m', '--key', 'soon-key', '--json'],
        workerAEnv,
        dir,
      );
      assert.equal(tSoon.exitCode, 0, tSoon.stderr);
      const seqSoon = JSON.parse(tSoon.stdout).posted.inboxSeq as number;

      // Post a future timed post from root -> worker-b (should NOT appear in worker-a inbox)
      const tUnrelated = await runCtx(
        ['post', '--to', 'worker-b', '--body', 'Unrelated timer', '--when', '15m', '--json'],
        env,
        dir,
      );
      assert.equal(tUnrelated.exitCode, 0, tUnrelated.stderr);

      // Verify worker-a ctx inbox --json works read-only without kernel socket
      const resJson = await runCtx(['inbox', '--json'], roEnv, dir);
      assert.equal(resJson.exitCode, 0, resJson.stderr);
      const parsed = JSON.parse(resJson.stdout) as {
        queued: Array<{ id: string; seq: number; from: string; first: string }>;
        timed: Array<{ id: string; seq: number; from: string; to: string[]; key?: string; first: string }>;
      };
      assert.equal(parsed.queued.length, 1);
      assert.equal(parsed.queued[0].seq, seq1);
      assert.equal(parsed.queued[0].from, 'root');
      assert.equal(parsed.queued[0].first, 'Please check PR #42');

      assert.equal(parsed.timed.length, 2);
      // Soonest first: 30m before 2h
      assert.equal(parsed.timed[0].seq, seqSoon);
      assert.equal(parsed.timed[0].from, 'worker-a');
      assert.deepEqual(parsed.timed[0].to, ['root']);
      assert.equal(parsed.timed[0].key, 'soon-key');
      assert.equal(parsed.timed[1].seq, seqLate);
      assert.equal(parsed.timed[1].from, 'root');
      assert.deepEqual(parsed.timed[1].to, ['worker-a']);

      // Verify human-readable text output
      const resTxt = await runCtx(['inbox'], roEnv, dir);
      assert.equal(resTxt.exitCode, 0, resTxt.stderr);
      assert.match(resTxt.stdout, /queued:/);
      assert.match(resTxt.stdout, /timed:/);
      assert.match(resTxt.stdout, /worker-a -> root/);
      assert.match(resTxt.stdout, /Soon follow-up/);
    } finally {
      await server.close();
      db.close();
    }
  });

  it('cancels pending timed posts by seq ID, dedup key, and CSV list via ctx inbox --cancel', async () => {
    const { dir, db, server, env } = await createHarness();
    try {
      const p1 = await runCtx(
        ['post', '--to', 'worker-a', '--body', 'Timer one', '--when', '1h', '--json'],
        env,
        dir,
      );
      const seq1 = JSON.parse(p1.stdout).posted.inboxSeq as number;

      const p2 = await runCtx(
        ['post', '--to', 'worker-a', '--body', 'Timer two', '--when', '2h', '--key', 'nightly-ping', '--json'],
        env,
        dir,
      );
      const seq2 = JSON.parse(p2.stdout).posted.inboxSeq as number;

      const p3 = await runCtx(
        ['post', '--to', 'worker-b', '--body', 'Timer three', '--when', '3h', '--key', 'keep-then-cancel', '--json'],
        env,
        dir,
      );
      const seq3 = JSON.parse(p3.stdout).posted.inboxSeq as number;

      // Non-sender worker cannot cancel root's timer
      const workerAEnv = { ...env, LEAF_ACTOR_ID: 'worker-a' };
      const denied = await runCtx(['cancel', String(seq1)], workerAEnv, dir);
      assert.equal(denied.exitCode, 1);
      assert.match(denied.stderr, /only the sender/i);

      // Cancel by numeric seq
      const c1 = await runCtx(['cancel', String(seq1), '--json'], env, dir);
      assert.equal(c1.exitCode, 0, c1.stderr);
      const c1Data = JSON.parse(c1.stdout) as { cancelled: string[]; results: Array<{ drained?: number }> };
      assert.deepEqual(c1Data.cancelled, [String(seq1)]);
      assert.equal(c1Data.results[0]?.drained, 1);

      // Cancel remaining two by CSV of key + seq
      const c23 = await runCtx(['cancel', `nightly-ping,${seq3}`], env, dir);
      assert.equal(c23.exitCode, 0, c23.stderr);
      assert.match(c23.stdout, new RegExp(`${seq2} cancelled`));
      assert.match(c23.stdout, new RegExp(`${seq3} cancelled`));

      // Verify all three are drained and ctx ps --timers --all is now empty
      const remaining = await runCtx(['ps', '--timers', '--all', '--json'], env, dir);
      assert.equal(remaining.exitCode, 0, remaining.stderr);
      assert.deepEqual(JSON.parse(remaining.stdout), { timers: [], waits: [] });

      // Cancelling an already-cancelled or unknown timer returns clear 1-line error hint
      const unknown = await runCtx(['cancel', 'nonexistent-timer'], env, dir);
      assert.equal(unknown.exitCode, 1);
      assert.match(unknown.stderr, /Timer not found/i);
      assert.equal(unknown.stderr.trim().split('\n').length, 1);
    } finally {
      await server.close();
      db.close();
    }
  });

  for (const viaProxy of [false, true]) {
    it(`inbox and --take skip active claims before limiting (${viaProxy ? 'proxy' : 'local'})`, async () => {
      const { dir, db, server, env } = await createHarness();
      const runner = new KernelClient(env.LEAF_KERNEL_SOCK!, { env: cleanCtxTestEnv() });
      const actorId = 'worker-a';
      const turnId = 'active';
      const socketPath = path.join(dir, 'proxy.sock');
      const proxy = createWorkerCapabilityProxy({
        upstreamSocketPath: env.LEAF_KERNEL_SOCK!, socketPath, actorId, actorKind: 'worker', parentId: 'root',
      });
      try {
        await runner.connect();
        const post = (text: string) => runner.request<{ inboxSeq: number }>({
          op: 'inbox.post', message: { senderId: 'root', targetActorId: actorId, kind: 'message', payload: { text } },
        });
        const initial = await post('initial');
        const { leaseEpoch, claimedInboxSeqs } = await runner.request<{ leaseEpoch: number; claimedInboxSeqs: number[] }>({
          op: 'turn.acquire', actorId, turnId,
        });
        assert.deepEqual(claimedInboxSeqs, [initial.inboxSeq]);
        if (viaProxy) {
          proxy.setExecutionLease({ turnId, leaseEpoch });
          await proxy.start();
        }
        const worker = {
          ...(viaProxy ? { LEAF_STATE_DB: path.join(dir, 'missing.db'), LEAF_CTX_PROXY_SOCK: socketPath } : env),
          LEAF_ACTOR_ID: actorId, LEAF_TURN_ID: turnId, LEAF_LEASE_EPOCH: String(leaseEpoch),
        };
        const inbox = async (...args: string[]) => {
          const res = await runCtx(['inbox', '--json', ...args], worker, dir);
          assert.equal(res.exitCode, 0, res.stderr);
          return JSON.parse(res.stdout);
        };
        assert.deepEqual((await inbox()).queued, []);
        assert.equal((await inbox('--take')).drained, 0);
        const extra = await post('correction');
        assert.equal((await inbox('--limit', '1')).queued[0].seq, extra.inboxSeq);
        const taken = await inbox('--take');
        assert.deepEqual(taken.items.map((item: { seq: number }) => item.seq), [extra.inboxSeq]);
        assert.equal(taken.drained, 1);
        assert.equal(db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(initial.inboxSeq)?.drained_at, null);
        assert.equal((await inbox('--history')).items.some((item: { seq: number }) => item.seq === initial.inboxSeq), true);
        await runner.request({ op: 'turn.release', actorId, turnId, leaseEpoch, outcome: 'released' });
        assert.deepEqual((await inbox()).queued.map((item: { seq: number }) => item.seq), [initial.inboxSeq]);
      } finally {
        if (viaProxy) await proxy.close();
        await runner.close();
        await server.close();
        db.close();
      }
    });
  }

  it('worker kill distinguishes unread corrections from explicit --take in history and show', async () => {
    const { dir, db, server, env } = await createHarness();
    try {
      const post = async (body: string) => {
        const posted = await runCtx(['post', '--to', 'worker-a', '-m', body, '--read', 'soon', '--json'], env, dir);
        assert.equal(posted.exitCode, 0, posted.stderr);
        return JSON.parse(posted.stdout).posted.inboxSeq;
      };
      const taken = await post('first');
      const result = await runCtx(['inbox', '--take', '--json'], { ...env, LEAF_ACTOR_ID: 'worker-a' }, dir);
      assert.equal(JSON.parse(result.stdout).drained, 1);
      const unread = await post('local only');
      const killed = await runCtx(['actor', 'kill', 'worker-a'], env, dir);
      assert.equal(killed.exitCode, 0, killed.stderr);
      const history = await runCtx(['inbox', '--history', '--actor', 'worker-a', '--json'], env, dir);
      assert.deepEqual(JSON.parse(history.stdout).items.map((i: {seq: number; status: string}) => [i.seq, i.status]),
        [[unread, 'unread'], [taken, 'drained']]);
      const show = await runCtx(['show', `inbox:${unread}`], env, dir);
      assert.match(show.stdout, /status=unread.*cancelled=.*\nlocal only/);
      const receipts = await runCtx(['inbox', '--json'], env, dir);
      assert.deepEqual(JSON.parse(receipts.stdout).queued.map((i: {kind: string}) => i.kind), ['inbox.undelivered']);
    } finally {
      await server.close();
      db.close();
    }
  });

  it('ctx inbox --take forwards the execution lease on a direct kernel socket', async () => {
    const { dir, db, server, env } = await createHarness();
    const runner = new KernelClient(env.LEAF_KERNEL_SOCK!);
    try {
      await runner.connect();
      const { leaseEpoch } = await runner.request<{ leaseEpoch: number }>({
        op: 'turn.acquire', actorId: 'worker-a', turnId: 'current',
      });
      const posted = await runCtx(['post', '--to', 'worker-a', '--body', 'mid-turn', '--json'], env, dir);
      assert.equal(posted.exitCode, 0, posted.stderr);
      const worker = { ...env, LEAF_ACTOR_ID: 'worker-a', LEAF_LEASE_EPOCH: String(leaseEpoch) };
      const take = (turnId: string) =>
        runCtx(['inbox', '--take', '--json'], { ...worker, LEAF_TURN_ID: turnId }, dir);
      const stale = await take('old');
      assert.notEqual(stale.exitCode, 0);
      assert.match(stale.stderr, /not the active lease/);
      const current = await take('current');
      assert.equal(current.exitCode, 0, current.stderr);
      assert.equal(JSON.parse(current.stdout).drained, 1);
    } finally {
      await runner.close();
      await server.close();
      db.close();
    }
  });

  it('drains and prints unread inbox messages via ctx inbox --take without draining future timers', async () => {
    const { dir, db, server, env } = await createHarness();
    try {
      const workerAEnv = { ...env, LEAF_ACTOR_ID: 'worker-a' };

      // Immediate message to worker-a (without ref)
      const p1 = await runCtx(
        ['post', '--to', 'worker-a', '--body', 'First message body', '--json'],
        env,
        dir,
      );
      assert.equal(p1.exitCode, 0, p1.stderr);
      const seq1 = JSON.parse(p1.stdout).posted.inboxSeq as number;

      // Second immediate message to worker-a (issue_say with ref)
      const nowMs = Date.now();
      const seq2 = Number(
        db.raw
          .prepare(
            `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
             VALUES ('worker-a', 'user', 'issue_say', 'I42', ?, 'now', ?, ?)`,
          )
          .run(JSON.stringify({ text: 'Second message body' }), nowMs, nowMs).lastInsertRowid,
      );

      // Future timed post to worker-a (must NOT be drained by --take)
      const pFuture = await runCtx(
        ['post', '--to', 'worker-a', '--body', 'Future ping', '--when', '1h', '--json'],
        env,
        dir,
      );
      assert.equal(pFuture.exitCode, 0, pFuture.stderr);
      const seqFuture = JSON.parse(pFuture.stdout).posted.inboxSeq as number;

      // Regular `ctx inbox` list prints kind and optional ref=<refId>
      const listTxt = await runCtx(['inbox'], workerAEnv, dir);
      assert.equal(listTxt.exitCode, 0, listTxt.stderr);
      assert.match(listTxt.stdout, new RegExp(`${seq1} · root · kind=message · `));
      assert.doesNotMatch(listTxt.stdout, new RegExp(`${seq1} · root · kind=message · ref=`));
      assert.match(listTxt.stdout, new RegExp(`${seq2} · user · kind=issue_say · ref=I42 · `));

      // Take unread messages
      const takeRes = await runCtx(['inbox', '--take', '--json'], workerAEnv, dir);
      assert.equal(takeRes.exitCode, 0, takeRes.stderr);
      const takeData = JSON.parse(takeRes.stdout) as {
        taken: string;
        items: Array<{ seq: number; from: string; kind: string; refId?: string; body: string }>;
        drained: number;
      };
      assert.equal(takeData.drained, 2);
      assert.deepEqual(
        takeData.items.map((i) => i.seq),
        [seq1, seq2],
      );
      assert.equal(takeData.items[0]!.kind, 'message');
      assert.equal(takeData.items[0]!.refId, undefined);
      assert.equal(takeData.items[1]!.kind, 'issue_say');
      assert.equal(takeData.items[1]!.refId, 'I42');
      assert.match(takeData.taken, new RegExp(`-- inbox:${seq1} · root -> worker-a · kind=message · \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}`));
      assert.doesNotMatch(takeData.taken, new RegExp(`-- inbox:${seq1}[^\\n]*ref=`));
      assert.match(takeData.taken, new RegExp(`-- inbox:${seq2} · user -> worker-a · kind=issue_say · ref=I42 · \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}`));
      assert.match(takeData.taken, /First message body/);
      assert.match(takeData.taken, /Second message body/);

      // Second --take shows nothing waiting
      const takeAgain = await runCtx(['inbox', '--take'], workerAEnv, dir);
      assert.equal(takeAgain.exitCode, 0, takeAgain.stderr);
      assert.match(takeAgain.stdout, /nothing waits for you/);

      // Future timed post is still pending!
      const inboxAfter = await runCtx(['inbox', '--json'], workerAEnv, dir);
      assert.equal(inboxAfter.exitCode, 0, inboxAfter.stderr);
      const afterData = JSON.parse(inboxAfter.stdout) as {
        queued: unknown[];
        timed: Array<{ seq: number }>;
      };
      assert.equal(afterData.queued.length, 0);
      assert.equal(afterData.timed.length, 1);
      assert.equal(afterData.timed[0].seq, seqFuture);
    } finally {
      await server.close();
      db.close();
    }
  });

  it('lists actor timers and all timers soonest-first via ctx timers [--all] [--json] (read-only)', async () => {
    const { dir, db, server, env } = await createHarness();
    try {
      const workerAEnv = { ...env, LEAF_ACTOR_ID: 'worker-a' };
      const workerBEnv = { ...env, LEAF_ACTOR_ID: 'worker-b' };

      // Schedule timers across multiple actors out of chronological order
      const t3 = await runCtx(
        ['post', '--to', 'worker-b', '--body', 'Periodic sweep', '--when', 'every 2h', '--json'],
        workerBEnv,
        dir,
      );
      assert.equal(t3.exitCode, 0, t3.stderr);
      const seq3 = JSON.parse(t3.stdout).posted.inboxSeq as number;

      const t1 = await runCtx(
        ['post', '--to', 'worker-a', '--body', 'Soonest check', '--when', '20m', '--key', 'k1', '--json'],
        env,
        dir,
      );
      assert.equal(t1.exitCode, 0, t1.stderr);
      const seq1 = JSON.parse(t1.stdout).posted.inboxSeq as number;

      const t2 = await runCtx(
        ['post', '--to', 'root', '--body', 'Mid check', '--when', '45m', '--json'],
        workerAEnv,
        dir,
      );
      assert.equal(t2.exitCode, 0, t2.stderr);
      const seq2 = JSON.parse(t2.stdout).posted.inboxSeq as number;

      // worker-a sees only t1 (to worker-a) and t2 (from worker-a), soonest first, read-only
      const roWorkerA = { ...workerAEnv, LEAF_KERNEL_SOCK: path.join(dir, 'missing.sock') };
      const aTimers = await runCtx(['ps', '--timers', '--json'], roWorkerA, dir);
      assert.equal(aTimers.exitCode, 0, aTimers.stderr);
      const aData = JSON.parse(aTimers.stdout) as {
        timers: Array<{ id: string; seq: number; owner: string; state: string; since: number; links: string[] }>;
      };
      assert.equal(aData.timers.length, 2);
      assert.deepEqual(
        aData.timers.map((t) => t.seq),
        [seq1, seq2],
      );
      assert.ok(aData.timers[0].since <= aData.timers[1].since);
      assert.equal(aData.timers[0].state, 'pending');
      assert.equal(aData.timers[0].owner, 'root');
      assert.deepEqual(aData.timers[0].links, ['worker-a']);

      // --all lists all 3 timers soonest first, including periodic `every` field
      const roRoot = { ...env, LEAF_KERNEL_SOCK: path.join(dir, 'missing.sock') };
      const allTimers = await runCtx(['ps', '--timers', '--all', '--json'], roRoot, dir);
      assert.equal(allTimers.exitCode, 0, allTimers.stderr);
      const allData = JSON.parse(allTimers.stdout) as {
        timers: Array<{ seq: number; every?: number }>;
      };
      assert.equal(allData.timers.length, 3);
      assert.deepEqual(
        allData.timers.map((t) => t.seq),
        [seq1, seq2, seq3],
      );
      assert.equal(allData.timers[2].every, 2 * 60 * 60 * 1000);

      // Human-readable text output
      const txt = await runCtx(['ps', '--timers', '--all'], roRoot, dir);
      assert.equal(txt.exitCode, 0, txt.stderr);
      assert.match(txt.stdout, /root -> worker-a/);
      assert.match(txt.stdout, /worker-b -> worker-b/);
      assert.match(txt.stdout, /every 2h/);
    } finally {
      await server.close();
      db.close();
    }
  });

  it('returns clear 1-line error hints on invalid flags, conflicting flags, or bad arguments', async () => {
    const dir = makeDir();
    const env: NodeJS.ProcessEnv = { LEAF_ACTOR_ID: 'root', LEAF_DATA_DIR: dir };

    const cases: Array<{ args: string[]; pattern: RegExp; exitCode: number }> = [
      { args: ['inbox', '--bogus'], pattern: /Unknown flag --bogus for "ctx inbox"/, exitCode: 2 },
      { args: ['inbox', 'extra-arg'], pattern: /Unexpected argument "extra-arg" for "ctx inbox"/, exitCode: 1 },
      { args: ['inbox', '--cancel', '1'], pattern: /Unknown flag --cancel for "ctx inbox"/, exitCode: 2 },
      { args: ['ps', '--timers', '--bogus'], pattern: /Unknown flag --bogus for "ctx timers"/, exitCode: 2 },
      { args: ['ps', '--timers', 'extra-arg'], pattern: /Unexpected argument "extra-arg" for "ctx timers"/, exitCode: 1 },
    ];

    for (const c of cases) {
      const res = await runCtx(c.args, env, dir);
      assert.equal(res.exitCode, c.exitCode, `Expected exit ${c.exitCode} for ctx ${c.args.join(' ')}`);
      assert.match(res.stderr, c.pattern);
      assert.equal(
        res.stderr.trim().split('\n').length,
        1,
        `Expected 1-line error for ctx ${c.args.join(' ')}, got: ${res.stderr}`,
      );
    }
  });

  it('concurrent ctx inbox --take delivers each pending message at most once across 10 parallel callers', async () => {
    const { dir, db, server, env } = await createHarness();
    try {
      const workerAEnv = { ...env, LEAF_ACTOR_ID: 'worker-a' };
      const postedSeqs: number[] = [];
      for (let i = 1; i <= 9; i += 1) {
        const res = await runCtx(
          ['post', '--to', 'worker-a', '--body', `Batch message #${i}`, '--json'],
          env,
          dir,
        );
        assert.equal(res.exitCode, 0, res.stderr);
        postedSeqs.push(Number((JSON.parse(res.stdout) as { posted: { inboxSeq: number } }).posted.inboxSeq));
      }

      // Fire 10 concurrent `ctx inbox --take --json` calls against the same 9 pending messages.
      const results = await Promise.all(
        Array.from({ length: 10 }, () => runCtx(['inbox', '--take', '--json'], workerAEnv, dir)),
      );
      const deliveredSeqs: number[] = [];
      let totalDrained = 0;
      let emptyCount = 0;
      for (const r of results) {
        assert.equal(r.exitCode, 0, r.stderr);
        const parsed = JSON.parse(r.stdout) as {
          taken: string;
          items: Array<{ seq: number; body: string }>;
          drained: number;
        };
        assert.equal(parsed.items.length, parsed.drained, 'items.length must strictly equal drained count');
        totalDrained += parsed.drained;
        for (const item of parsed.items) deliveredSeqs.push(item.seq);
        if (parsed.drained === 0) {
          emptyCount += 1;
          assert.equal(parsed.taken, '');
          assert.deepEqual(parsed.items, []);
        }
      }

      assert.equal(totalDrained, postedSeqs.length, 'exact total drained count across all concurrent callers');
      assert.equal(deliveredSeqs.length, postedSeqs.length, 'zero duplicate deliveries across concurrent callers');
      assert.deepEqual(
        [...deliveredSeqs].sort((a, b) => a - b),
        [...postedSeqs].sort((a, b) => a - b),
      );
      assert.equal(emptyCount, 9, 'all 9 losing concurrent callers must receive empty output');

      // Text-mode concurrent race: losing caller prints "nothing waits for you" instead of stale messages.
      const extraPost = await runCtx(
        ['post', '--to', 'worker-a', '--body', 'Single text-mode msg', '--json'],
        env,
        dir,
      );
      assert.equal(extraPost.exitCode, 0, extraPost.stderr);
      const textResults = await Promise.all(
        Array.from({ length: 5 }, () => runCtx(['inbox', '--take'], workerAEnv, dir)),
      );
      const winners = textResults.filter((r) => r.stdout.includes('Single text-mode msg'));
      const losers = textResults.filter((r) => r.stdout.includes('nothing waits for you'));
      assert.equal(winners.length, 1, 'exactly 1 text-mode caller may print the drained message');
      assert.equal(losers.length, 4, 'all 4 losing text-mode callers must print nothing waits for you');
    } finally {
      await server.close();
      db.close();
    }
  });

  it('rejects ghost LEAF_ACTOR_ID on issue/note-pin writes, rejects nonexistent actor kill/hold/resume without phantom sync_actions, and rejects dead actor set & wait --register-only', async () => {
    const { dir, db, server, env } = await createHarness();
    try {
      const ghostEnv = { ...env, LEAF_ACTOR_ID: 'ghost_actor' };
      const wrongRootAliasEnv = { ...env, LEAF_ACTOR_ID: 'agent1' }; // harness only registers 'root', 'worker-a', 'worker-b'

      // 1. Seed a real issue and a real note as root
      const seedIssue = await runCtx(['issue', 'create', '--title', 'Real issue', '--json'], env, dir);
      assert.equal(seedIssue.exitCode, 0, seedIssue.stderr);
      const realIssueId = (JSON.parse(seedIssue.stdout) as { id: string }).id;

      const seedNote = await runCtx(['note', '-m', 'Real note', '--json'], env, dir);
      assert.equal(seedNote.exitCode, 0, seedNote.stderr);
      const realNoteId = (JSON.parse(seedNote.stdout) as { id: string }).id;

      // 2. Ghost LEAF_ACTOR_ID (and wrong non-builtin ID 'agent1') must fail closed on issue create/set/close/reopen & note --pin / note pin
      for (const badEnv of [ghostEnv, wrongRootAliasEnv]) {
        const cRes = await runCtx(['issue', 'create', '--title', 'Ghost created'], badEnv, dir);
        assert.notEqual(cRes.exitCode, 0);
        assert.match(cRes.stderr, /ACTOR_NOT_FOUND/);

        const sRes = await runCtx(['issue', 'set', realIssueId, '--status', 'doing'], badEnv, dir);
        assert.notEqual(sRes.exitCode, 0);
        assert.match(sRes.stderr, /ACTOR_NOT_FOUND/);

        const clRes = await runCtx(['issue', 'close', realIssueId], badEnv, dir);
        assert.notEqual(clRes.exitCode, 0);
        assert.match(clRes.stderr, /ACTOR_NOT_FOUND/);

        const rRes = await runCtx(['issue', 'reopen', realIssueId], badEnv, dir);
        assert.notEqual(rRes.exitCode, 0);
        assert.match(rRes.stderr, /ACTOR_NOT_FOUND/);

        const npRes = await runCtx(['note', '-m', 'Ghost pinned note', '--pin'], badEnv, dir);
        assert.notEqual(npRes.exitCode, 0);
        assert.match(npRes.stderr, /ACTOR_NOT_FOUND/);

        const pinRes = await runCtx(['note', 'pin', realNoteId], badEnv, dir);
        assert.notEqual(pinRes.exitCode, 0);
        assert.match(pinRes.stderr, /ACTOR_NOT_FOUND/);
      }

      // Builtin principals ('system', 'harness', 'root') remain allowed on issue mutations;
      // builtin 'user' bypasses ghost-actor check and hits the Kernel's Owner-impersonation guard (not ACTOR_NOT_FOUND).
      for (const principal of ['system', 'harness', 'root']) {
        const res = await runCtx(
          ['issue', 'create', '--title', `Created by ${principal}`, '--json'],
          { ...env, LEAF_ACTOR_ID: principal },
          dir,
        );
        assert.equal(res.exitCode, 0, `builtin principal ${principal} must stay allowed: ${res.stderr}`);
      }
      const userCreate = await runCtx(
        ['issue', 'create', '--title', 'Created by user', '--json'],
        { ...env, LEAF_ACTOR_ID: 'user' },
        dir,
      );
      assert.doesNotMatch(userCreate.stderr, /ACTOR_NOT_FOUND/);

      // Verify zero orphan issues/pins were created by ghost actors
      const ghostIssues = db.raw
        .prepare(`SELECT COUNT(*) AS c FROM issues WHERE created_by IN ('ghost_actor', 'agent1')`)
        .get() as { c: number };
      assert.equal(Number(ghostIssues.c), 0);
      const ghostNotes = db.raw
        .prepare(`SELECT COUNT(*) AS c FROM messages_meta WHERE actor_id IN ('ghost_actor', 'agent1')`)
        .get() as { c: number };
      assert.equal(Number(ghostNotes.c), 0);

      // 3. ctx actor kill/hold/resume on nonexistent actor fail non-zero with clear "Actor not found" and ZERO sync_actions written
      const maxSyncBefore = Number(
        (db.raw.prepare(`SELECT COALESCE(MAX(seq), 0) AS m FROM sync_actions`).get() as { m: number }).m,
      );
      const killMissing = await runCtx(['actor', 'kill', 'nonexistent-w99'], env, dir);
      assert.equal(killMissing.exitCode, 1);
      assert.match(killMissing.stderr, /Actor not found: nonexistent-w99/);
      const maxSyncAfterKill = Number(
        (db.raw.prepare(`SELECT COALESCE(MAX(seq), 0) AS m FROM sync_actions`).get() as { m: number }).m,
      );
      assert.equal(maxSyncAfterKill, maxSyncBefore, 'actor kill on nonexistent target must not append sync_actions');

      const holdMissing = await runCtx(['actor', 'hold', 'nonexistent-w99'], env, dir);
      assert.equal(holdMissing.exitCode, 1);
      assert.match(holdMissing.stderr, /Actor not found: nonexistent-w99/);
      assert.doesNotMatch(holdMissing.stderr, /inbox target actor not found/i);

      const resumeMissing = await runCtx(['actor', 'resume', 'nonexistent-w99'], env, dir);
      assert.equal(resumeMissing.exitCode, 1);
      assert.match(resumeMissing.stderr, /Actor not found: nonexistent-w99/);
      assert.doesNotMatch(resumeMissing.stderr, /inbox target actor not found/i);

      // 4. Terminal killed actor rejects `ctx actor set` and `ctx wait --register-only` with zero actor_waits rows
      const killReal = await runCtx(['actor', 'kill', 'worker-b', '--reason', 'done'], env, dir);
      assert.equal(killReal.exitCode, 0, killReal.stderr);

      const setDead = await runCtx(['actor', 'set', 'worker-b', '--description', 'Dead desc'], env, dir);
      assert.notEqual(setDead.exitCode, 0);
      assert.match(setDead.stderr, /terminal actor.*worker-b.*killed/i);
      const deadRow = db.raw.prepare(`SELECT description FROM actors WHERE id = 'worker-b'`).get() as { description: string | null };
      assert.notEqual(deadRow.description, 'Dead desc');

      const waitDeadReg = await runCtx(['wait', 'worker-b', '--register-only'], env, dir);
      assert.notEqual(waitDeadReg.exitCode, 0);
      assert.match(waitDeadReg.stderr, /terminal actor.*worker-b.*killed/i);
      const deadWaits = db.raw
        .prepare(`SELECT COUNT(*) AS c FROM actor_waits WHERE target_id = 'worker-b'`)
        .get() as { c: number };
      assert.equal(Number(deadWaits.c), 0, 'rejected wait --register-only on killed actor must write zero actor_waits');

      // 5. Waiting on a worker that finishes normally (exited) still succeeds per spec
      db.raw
        .prepare(`INSERT INTO actors (id, kind, name, parent_id, status, updated_at) VALUES ('worker-exited', 'worker', 'Exited', 'root', 'exited', ?)`)
        .run(Date.now());
      const waitExited = await runCtx(['wait', 'worker-exited', '--register-only', '--json'], env, dir);
      assert.equal(waitExited.exitCode, 0, waitExited.stderr);
      assert.equal((JSON.parse(waitExited.stdout) as { status: string }).status, 'fired');

      // Blocking wait on a killed actor still resolves with status='killed'
      const waitDeadBlocking = await runCtx(['wait', 'worker-b', '--timeout', '2000', '--json'], env, dir);
      assert.equal(waitDeadBlocking.exitCode, 0, waitDeadBlocking.stderr);
      assert.equal((JSON.parse(waitDeadBlocking.stdout) as { status: string }).status, 'killed');
    } finally {
      await server.close();
      db.close();
    }
  });

  it('cancelled queued chat inputs and timers are removed from inbox FTS, stay excluded after rebuild, and render as cancelled in history and show', async () => {
    const { dir, db, server, env } = await createHarness();
    const client = new KernelClient(env.LEAF_KERNEL_SOCK!, { env: cleanCtxTestEnv() });
    try {
      await client.connect();
      await client.request({
        op: 'issue.create',
        issue: { id: 'I50', num: 50, title: 'Queue cancellation thread', body: 'body', status: 'doing', assigneeId: 'root' },
      });

      const postUser = (opts: {
        kind: 'user_message' | 'issue_say';
        text: string;
        refId?: string | null;
        dedupKey?: string;
        deliverAt?: number;
      }) =>
        client.request<{ inboxSeq: number }>({
          op: 'inbox.post',
          message: {
            targetActorId: 'root',
            senderId: 'user',
            kind: opts.kind,
            ...(opts.refId ? { refId: opts.refId } : {}),
            ...(opts.dedupKey ? { dedupKey: opts.dedupKey } : {}),
            ...(opts.deliverAt !== undefined ? { deliverAt: opts.deliverAt } : {}),
            readUrgency: 'now',
            payload: { text: opts.text },
          },
        });

      const searchInboxIds = async (query: string, fixed = false): Promise<string[]> => {
        const args = ['search', query, '--scope', 'inbox', ...(fixed ? ['-F'] : []), '--json'];
        const res = await runCtx(args, env, dir);
        assert.equal(res.exitCode, 0, res.stderr);
        const parsed = JSON.parse(res.stdout) as { hits: Array<{ id: string }> };
        return parsed.hits.map((h) => h.id);
      };

      const ftsRowids = (seqs: number[]): number[] => {
        const ph = seqs.map(() => '?').join(', ');
        return (
          db.raw
            .prepare(`SELECT rowid FROM inbox_fts_v2 WHERE rowid IN (${ph}) ORDER BY rowid ASC`)
            .all(...seqs) as Array<{ rowid: number }>
        ).map((r) => Number(r.rowid));
      };

      // 1. Enqueue a recalled/edited main-chat draft, a jump-cancelled issue draft, and an idle-stopped queued message
      const draftRecalled = await postUser({
        kind: 'user_message',
        text: 'two STD error typoalpha',
        dedupKey: 'cmid:draft-typo-1',
      });
      const issueJumpOld = await postUser({
        kind: 'issue_say',
        refId: 'I50',
        text: 'jumpqueue obsoletebeta',
        dedupKey: 'cmid:issue-jump-1',
      });
      const idleStopped = await postUser({
        kind: 'user_message',
        text: 'idlestop phantomgamma',
      });
      const scheduledCancel = await postUser({
        kind: 'user_message',
        text: 'timercancel scheddelta',
        deliverAt: Date.now() + 3_600_000,
      });

      assert.deepEqual(await searchInboxIds('two STD error typoalpha'), [`inbox:${draftRecalled.inboxSeq}`]);
      assert.deepEqual(await searchInboxIds('jumpqueue obsoletebeta'), [`inbox:${issueJumpOld.inboxSeq}`]);
      assert.deepEqual(
        ftsRowids([draftRecalled.inboxSeq, issueJumpOld.inboxSeq, idleStopped.inboxSeq, scheduledCancel.inboxSeq]),
        [draftRecalled.inboxSeq, issueJumpOld.inboxSeq, idleStopped.inboxSeq, scheduledCancel.inboxSeq],
      );

      // 2. Cancel queued messages through real kernel cancellation paths
      await client.request({
        op: 'actor.interrupt',
        actorId: 'root',
        reason: 'owner_stop',
        cancelPending: { issueId: null, clientMutationIds: ['draft-typo-1'], onlyInflight: true },
      });
      await client.request({
        op: 'actor.interrupt',
        actorId: 'root',
        reason: 'owner_stop',
        cancelPending: { issueId: 'I50', clientMutationIds: ['issue-jump-1'], onlyInflight: true },
      });
      await client.request({
        op: 'actor.interrupt',
        actorId: 'root',
        reason: 'owner_stop',
        cancelPending: { issueId: null },
      });
      const cancelTimerRes = await client.request<{ drained: number; cancelled?: boolean }>({
        op: 'inbox.drain',
        seqs: [scheduledCancel.inboxSeq],
        cancelTimers: true,
      });
      assert.equal(cancelTimerRes.cancelled, true);

      // 3. Send replacement authoritative messages and drain them normally
      const draftReplacement = await postUser({
        kind: 'user_message',
        text: 'to STD error finalomega',
        dedupKey: 'cmid:draft-fixed-2',
      });
      const issueReplacement = await postUser({
        kind: 'issue_say',
        refId: 'I50',
        text: 'jumpqueue freshsigma',
        dedupKey: 'cmid:issue-jump-2',
      });
      await client.request({
        op: 'inbox.drain',
        seqs: [draftReplacement.inboxSeq, issueReplacement.inboxSeq],
      });

      // 4. Live FTS5 table & ctx search (lexical + fixed-string) must return zero hits for cancelled rows and hit replacements
      assert.deepEqual(
        ftsRowids([draftRecalled.inboxSeq, issueJumpOld.inboxSeq, idleStopped.inboxSeq, scheduledCancel.inboxSeq]),
        [],
      );
      assert.deepEqual(await searchInboxIds('typoalpha'), []);
      assert.deepEqual(await searchInboxIds('two STD error', true), []);
      assert.equal((await searchInboxIds('two STD error')).includes(`inbox:${draftRecalled.inboxSeq}`), false);
      assert.deepEqual(await searchInboxIds('obsoletebeta'), []);
      assert.deepEqual(await searchInboxIds('jumpqueue obsoletebeta', true), []);
      assert.deepEqual(await searchInboxIds('idlestop phantomgamma'), []);
      assert.deepEqual(await searchInboxIds('timercancel scheddelta'), []);
      assert.deepEqual(await searchInboxIds('finalomega'), [`inbox:${draftReplacement.inboxSeq}`]);
      assert.deepEqual(await searchInboxIds('to STD error', true), [`inbox:${draftReplacement.inboxSeq}`]);
      assert.deepEqual(await searchInboxIds('freshsigma'), [`inbox:${issueReplacement.inboxSeq}`]);
      assert.deepEqual(await searchInboxIds('jumpqueue freshsigma', true), [`inbox:${issueReplacement.inboxSeq}`]);

      // 5. ctx inbox --history and ctx show distinguish cancelled vs drained in both JSON and text output
      const histJson = await runCtx(['inbox', '--history', '--actor', 'root', '--from', 'user', '--json'], env, dir);
      assert.equal(histJson.exitCode, 0, histJson.stderr);
      const histItems = (
        JSON.parse(histJson.stdout) as { items: Array<{ seq: number; status: string; cancelled?: boolean }> }
      ).items;
      const bySeq = new Map(histItems.map((item) => [item.seq, item]));
      for (const cancelledSeq of [
        draftRecalled.inboxSeq,
        issueJumpOld.inboxSeq,
        idleStopped.inboxSeq,
        scheduledCancel.inboxSeq,
      ]) {
        assert.equal(bySeq.get(cancelledSeq)?.status, 'cancelled', `seq ${cancelledSeq} must be status=cancelled`);
        assert.equal(bySeq.get(cancelledSeq)?.cancelled, true, `seq ${cancelledSeq} must expose cancelled:true`);
      }
      for (const deliveredSeq of [draftReplacement.inboxSeq, issueReplacement.inboxSeq]) {
        assert.equal(bySeq.get(deliveredSeq)?.status, 'drained', `seq ${deliveredSeq} must be status=drained`);
        assert.equal(bySeq.get(deliveredSeq)?.cancelled, undefined, `seq ${deliveredSeq} must not expose cancelled`);
      }

      const histText = await runCtx(['inbox', '--history', '--actor', 'root', '--from', 'user'], env, dir);
      assert.equal(histText.exitCode, 0, histText.stderr);
      assert.match(histText.stdout, new RegExp(`inbox:${draftRecalled.inboxSeq} · \\[cancelled\\]`));
      assert.match(histText.stdout, new RegExp(`inbox:${issueJumpOld.inboxSeq} · \\[cancelled\\]`));
      assert.match(histText.stdout, new RegExp(`inbox:${draftReplacement.inboxSeq} · \\[drained\\]`));

      const showCancelledJson = await runCtx(['show', `inbox:root:${draftRecalled.inboxSeq}`, '--json'], env, dir);
      assert.equal(showCancelledJson.exitCode, 0, showCancelledJson.stderr);
      const showCancelledObj = JSON.parse(showCancelledJson.stdout) as { status: string; cancelled?: boolean };
      assert.equal(showCancelledObj.status, 'cancelled');
      assert.equal(showCancelledObj.cancelled, true);

      const showCancelledText = await runCtx(['show', `inbox:root:${draftRecalled.inboxSeq}`], env, dir);
      assert.equal(showCancelledText.exitCode, 0, showCancelledText.stderr);
      assert.match(showCancelledText.stdout, /status=cancelled.*cancelled=/);
      assert.doesNotMatch(showCancelledText.stdout, /status=drained|\bdrained=/);

      const showDeliveredJson = await runCtx(['show', `inbox:root:${draftReplacement.inboxSeq}`, '--json'], env, dir);
      assert.equal(showDeliveredJson.exitCode, 0, showDeliveredJson.stderr);
      const showDeliveredObj = JSON.parse(showDeliveredJson.stdout) as { status: string; cancelled?: boolean };
      assert.equal(showDeliveredObj.status, 'drained');
      assert.equal(showDeliveredObj.cancelled, undefined);

      // 6. Full FTS5 rebuild must NEVER re-index cancelled rows
      db.inTransaction(() => {
        rebuildAllSearchIndexesInTx(db.raw);
      });
      assert.deepEqual(
        ftsRowids([draftRecalled.inboxSeq, issueJumpOld.inboxSeq, idleStopped.inboxSeq, scheduledCancel.inboxSeq]),
        [],
      );
      assert.deepEqual(await searchInboxIds('typoalpha'), []);
      assert.deepEqual(await searchInboxIds('two STD error', true), []);
      assert.deepEqual(await searchInboxIds('obsoletebeta'), []);
      assert.deepEqual(await searchInboxIds('idlestop phantomgamma'), []);
      assert.deepEqual(await searchInboxIds('timercancel scheddelta'), []);
      assert.deepEqual(await searchInboxIds('finalomega'), [`inbox:${draftReplacement.inboxSeq}`]);
      assert.deepEqual(await searchInboxIds('freshsigma'), [`inbox:${issueReplacement.inboxSeq}`]);
    } finally {
      await client.close();
      await server.close();
      db.close();
    }
  });

  it('ctx inbox --history uses target partial indexes without temp B-tree sorting for both non-user and user actors', async () => {
    const { dir, db, server, env } = await createHarness();
    const client = new KernelClient(env.LEAF_KERNEL_SOCK!, { env: cleanCtxTestEnv() });
    try {
      await client.connect();
      const now = Date.now();
      db.inTransaction(() => {
        const ins = db.raw.prepare(
          `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, deliver_at, drained_at, created_at)
           VALUES (?, ?, 'message', NULL, ?, ?, ?, ?)`,
        );
        for (let i = 1; i <= 500; i++) {
          const target = i % 3 === 0 ? 'user' : 'root';
          const sender = target === 'user' ? 'root' : 'user';
          ins.run(target, sender, JSON.stringify({ text: `history entry ${i}` }), now - i, now - i, now - i);
        }
      });

      const explain = (sql: string, params: Array<string | number>) =>
        (db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
          .map((r) => r.detail)
          .join(' | ');

      const verifyPlans = (phase: string) => {
        const rootPlan = explain(
          `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at
           FROM inbox WHERE target_actor_id = ? AND target_actor_id != 'user' ORDER BY seq DESC LIMIT ?`,
          ['root', 20],
        );
        assert.match(rootPlan, /idx_inbox_worker_target_seq_desc/i, `[${phase}] root plan: ${rootPlan}`);
        assert.doesNotMatch(rootPlan, /USE TEMP B-TREE FOR ORDER BY/i, `[${phase}] root plan: ${rootPlan}`);

        const userPlan = explain(
          `SELECT seq, target_actor_id, sender_id, kind, ref_id, payload, deliver_at, dedup_key, drained_at, created_at
           FROM inbox WHERE target_actor_id = 'user' ORDER BY seq DESC LIMIT ?`,
          [20],
        );
        assert.match(userPlan, /idx_inbox_target_seq_user/i, `[${phase}] user plan: ${userPlan}`);
        assert.doesNotMatch(userPlan, /USE TEMP B-TREE FOR ORDER BY/i, `[${phase}] user plan: ${userPlan}`);
      };

      verifyPlans('pre-ANALYZE');
      db.raw.exec('ANALYZE;');
      verifyPlans('post-ANALYZE');

      // End-to-end CLI history for default non-user actor and explicit --actor user
      const rootHist = await runCtx(['inbox', '--history', '--limit', '5', '--json'], env, dir);
      assert.equal(rootHist.exitCode, 0, rootHist.stderr);
      const rootItems = (JSON.parse(rootHist.stdout) as { items: Array<{ seq: number; to: string }> }).items;
      assert.equal(rootItems.length, 5);
      assert.ok(rootItems.every((item) => item.to === 'root'));
      assert.ok(rootItems[0]!.seq > rootItems[4]!.seq);

      const userHist = await runCtx(['inbox', '--history', '--actor', 'user', '--limit', '5', '--json'], env, dir);
      assert.equal(userHist.exitCode, 0, userHist.stderr);
      const userItems = (JSON.parse(userHist.stdout) as { items: Array<{ seq: number; to: string }> }).items;
      assert.equal(userItems.length, 5);
      assert.ok(userItems.every((item) => item.to === 'user'));
      assert.ok(userItems[0]!.seq > userItems[4]!.seq);

      // Kernel RPC inbox.list(mode='history') parity for both non-user and user targets
      const rpcRoot = await client.request<Array<{ seq: number; target_actor_id: string }>>({
        op: 'inbox.list',
        callerActorId: 'root',
        mode: 'history',
        targetActorId: 'root',
        limit: 5,
      });
      assert.deepEqual(rpcRoot.map((r) => Number(r.seq)), rootItems.map((i) => i.seq));
      const rpcUser = await client.request<Array<{ seq: number; target_actor_id: string }>>({
        op: 'inbox.list',
        callerActorId: 'root',
        mode: 'history',
        targetActorId: 'user',
        limit: 5,
      });
      assert.deepEqual(rpcUser.map((r) => Number(r.seq)), userItems.map((i) => i.seq));
    } finally {
      await client.close();
      await server.close();
      db.close();
    }
  });
});
