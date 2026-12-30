import assert from 'node:assert/strict';
import fs from 'node:fs';
import { it } from 'node:test';
import { autopilotDirection, readAutopilotUntil } from '../../store/src/index.ts';
import { loadKernelConfig } from '../src/config.ts';
import { makeTmpDir, seedAutopilot, sleep, startTestKernel, waitFor } from './helpers.ts';

it('daily mode suppresses both automatic wakeups on the same live kernel, including worker releases', async t => {
  const { client, db, server, cleanup } = await startTestKernel();
  t.after(cleanup);
  const set = (autopilotUntil: number | null) => client.request({ op: 'autopilot.set', autopilotUntil });
  const pending = () => db.raw.prepare(`SELECT kind FROM inbox WHERE drained_at IS NULL
    AND kind IN ('idle_sweep', 'discovery_hint') ORDER BY seq`).all().map(row => row.kind);
  await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
  await client.request({ op: 'issue.create', issue: { id: 'I1', num: 1, title: 'Ready', status: 'todo' } });
  await server.timers.sweepIdleProjects();
  assert.deepEqual(pending(), []);
  await set(Number.MAX_SAFE_INTEGER);
  await server.timers.flushDiscoveryShadowPersist();
  assert.deepEqual(pending(), ['idle_sweep']);
  assert.match(String(db.raw.prepare("SELECT payload FROM inbox WHERE kind='idle_sweep'").get()?.payload),
    /Owner enabled continuous autopilot.*authorized.*Advance ready tasks/);
  await set(null);
  await server.timers.sweepIdleProjects();
  assert.deepEqual(pending(), []);

  db.raw.exec("UPDATE issues SET status='done' WHERE id='I1'");
  const start = async (actorId: string) => {
    await client.request({ op: 'actor.upsert', actor: { id: actorId, name: actorId, kind: 'worker', parentId: 'agent1', status: 'idle' } });
    const turnId = 'turn-' + actorId;
    const lease = await client.request<{ ok: boolean; leaseEpoch: number }>({ op: 'turn.acquire', actorId, turnId });
    assert.ok(lease.ok);
    return async () => {
      await client.request({ op: 'turn.release', actorId, turnId, leaseEpoch: lease.leaseEpoch });
      await server.timers.flushDiscoveryShadowPersist();
    };
  };
  const a = await start('wa');
  const b = await start('wb');
  await a();
  await b();
  assert.deepEqual(pending(), []);
  const c = await start('wc');
  const d = await start('wd');
  await set(Date.now() + 3_600_000);
  assert.deepEqual(await client.request({ op: 'inbox.list', mode: 'timed', callerActorId: 'agent1' }), []);
  await server.timers.flushDiscoveryShadowPersist();
  assert.deepEqual(pending(), []);
  await c();
  assert.deepEqual(pending(), []);
  await d();
  assert.deepEqual(pending(), []);
  for (const minutes of [15, 30, 45]) {
    await server.timers.sweepIdleProjects(Date.now() + minutes * 60_000);
    assert.deepEqual(pending(), []);
  }
  const e = await start('we');
  await set(null);
  await e();
  assert.deepEqual(pending(), []);
  assert.equal(server.timers.getMetrics().armedInboxTimers, 0);
});

it('checks ready tasks once after 15 minutes of silence and rearms when the board changes', async t => {
  const { client, server, db, cleanup } = await startTestKernel();
  t.after(cleanup);
  const interval = loadKernelConfig().idleSweepIntervalMs;
  assert.equal(interval, 900_000);
  assert.equal(loadKernelConfig({}, { LEAF_IDLE_SWEEP_INTERVAL_MS: '0' }).idleSweepIntervalMs, 0);
  await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
  await client.request({ op: 'issue.create', issue: { id: 'I1', num: 1, title: 'Ready', status: 'todo' } });
  await client.request({ op: 'autopilot.set', autopilotUntil: Number.MAX_SAFE_INTEGER });
  await server.timers.flushDiscoveryShadowPersist();
  const drain = async () => {
    const row = db.raw.prepare("SELECT * FROM inbox WHERE kind='idle_sweep' AND drained_at IS NULL").get();
    assert.ok(row);
    assert.doesNotMatch(String(row.payload), /discovery skill/);
    await client.request({ op: 'inbox.drain', seqs: [Number(row.seq)] });
    return Number(row.created_at);
  };
  const start = await drain();
  const sweep = async (after: number) => (await server.timers.sweepIdleProjects(start + after)).wokenProjects;
  assert.deepEqual(await sweep(interval - 1), []);
  assert.deepEqual(await sweep(interval), ['agent1']);
  await drain();
  assert.deepEqual(await sweep(2 * interval), []);
  assert.deepEqual(await sweep(4 * interval), []);
  await client.request({ op: 'issue.create', issue: { id: 'I2', num: 2, title: 'New work', status: 'todo' } });
  assert.deepEqual(await sweep(4 * interval + 1), ['agent1']);
});

it('retries an opted-in empty discovery board once after 15 minutes, then stays quiet', async t => {
  const { client, server, db, cleanup } = await startTestKernel();
  t.after(cleanup);
  await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
  await client.request({ op: 'autopilot.set', autopilotUntil: Number.MAX_SAFE_INTEGER, allowDiscovery: true });
  await server.timers.flushDiscoveryShadowPersist();

  const first = db.raw.prepare("SELECT seq, created_at FROM inbox WHERE kind='discovery_hint' AND drained_at IS NULL").get() as
    | { seq: number; created_at: number }
    | undefined;
  assert.ok(first, 'activation should establish the initial discovery silence window');
  await client.request({ op: 'inbox.drain', seqs: [first.seq] });

  const sweep = (after: number) => server.timers.sweepIdleProjects(first.created_at + after);
  assert.deepEqual((await sweep(900_000 - 1)).wokenProjects, []);
  assert.equal(db.raw.prepare("SELECT seq FROM inbox WHERE kind='discovery_hint' AND drained_at IS NULL").get(), undefined);
  assert.deepEqual((await sweep(900_000)).wokenProjects, ['agent1']);
  await server.timers.flushDiscoveryShadowPersist();
  const fallback = db.raw.prepare("SELECT payload FROM inbox WHERE kind='discovery_hint' AND drained_at IS NULL").get() as
    | { payload: string }
    | undefined;
  assert.ok(fallback);
  assert.equal(JSON.parse(fallback.payload).triggerReason, 'silence_fallback');
  assert.deepEqual((await sweep(1_800_000)).wokenProjects, []);
});

it('clears a soon timer when stopping a round drains its soon report', async t => {
  const { client, server, db, cleanup } = await startTestKernel();
  t.after(cleanup);
  await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
  const round = await client.request<{ inboxSeq: number }>({ op: 'autopilot.set', autopilotUntil: null, once: {} });
  db.raw.prepare('UPDATE inbox SET read_urgency = \'soon\', deliver_at = created_at WHERE seq = ?').run(round.inboxSeq);
  server.timers.syncSoonWakeup('agent1');
  assert.ok(server.timers['soonTimers'].get('agent1'));
  await client.request({ op: 'autopilot.set', autopilotUntil: null });
  assert.equal(db.raw.prepare('SELECT drained_at FROM inbox WHERE seq = ?').get(round.inboxSeq)?.drained_at > 0, true);
  assert.equal(server.timers['soonTimers'].get('agent1'), undefined);
});

it('a persisted deadline closes the gate and wakes root once for wrap-up', async t => {
  const dir = makeTmpDir('leaf-autopilot-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = await startTestKernel({ dir });
  const deadline = Date.now() + 400;
  try {
    await first.client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
    await first.client.request({ op: 'autopilot.set', autopilotUntil: deadline, allowDiscovery: true });
    await first.server.timers.flushDiscoveryShadowPersist();
    const hint = first.db.raw.prepare("SELECT seq FROM inbox WHERE kind='discovery_hint'").get();
    assert.ok(hint, 'the internal timer must not suppress an otherwise eligible short lease');
    await first.client.request({ op: 'inbox.drain', seqs: [Number(hint.seq)] });
    assert.equal(readAutopilotUntil(first.db.raw, deadline - 1), deadline);
    assert.equal(readAutopilotUntil(first.db.raw, deadline), null);
  } finally {
    await first.cleanup();
  }
  const k = await startTestKernel({ dir });
  t.after(k.cleanup);
  const db = k.db.raw;
  await waitFor(() => !db.prepare("SELECT val FROM kernel_meta WHERE key='autopilotUntil'").get());
  const rows = db.prepare("SELECT * FROM inbox WHERE drained_at IS NULL AND dedup_key='autopilot:wrapup'").all();
  assert.equal(rows.length, 1);
  assert.equal(db.prepare("SELECT val FROM kernel_meta WHERE key='autopilotDiscovery'").get(), undefined);
  assert.equal(rows[0].target_actor_id, 'agent1');
  assert.equal(rows[0].deliver_at, deadline);
  assert.ok(Number(rows[0].delivered_at) >= deadline);
  assert.match(String(rows[0].payload), /主聊.*总结/);
  assert.equal(k.server.timers.getMetrics().totalTimerWakeups, 1);
  await k.client.request({ op: 'inbox.drain', seqs: [Number(rows[0].seq)] });
  await k.client.request({ op: 'issue.create', issue: { id: 'I1', num: 1, title: 'Ready' } });
  await k.server.timers.sweepIdleProjects();
  assert.equal(db.prepare("SELECT seq FROM inbox WHERE drained_at IS NULL AND kind IN ('idle_sweep','discovery_hint')").get(), undefined);
});

it('stopping or replacing a timer preserves unrelated explicit deliveries with the same key', async t => {
  const k = await startTestKernel();
  t.after(k.cleanup);
  const { db, client, server } = k;
  await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
  const deadline = Date.now() + 250;
  await client.request({ op: 'inbox.post', message: {
    senderId: 'agent1', targetActorId: 'agent1', kind: 'message', payload: { text: 'explicit' },
    deliverAt: deadline, dedupKey: 'autopilot:wrapup',
  } });
  await client.request({ op: 'autopilot.set', autopilotUntil: deadline });
  await client.request({ op: 'autopilot.set', autopilotUntil: deadline + 80 });
  await client.request({ op: 'autopilot.set', autopilotUntil: null });
  assert.equal(server.timers.getMetrics().armedInboxTimers, 1);
  await waitFor(() => Boolean(db.raw.prepare("SELECT seq FROM inbox WHERE sender_id='agent1' AND delivered_at IS NOT NULL").get()));
  await sleep(120);
  assert.equal(server.timers.getMetrics().totalTimerWakeups, 1);
  assert.equal(db.raw.prepare("SELECT seq FROM inbox WHERE sender_id='harness' AND delivered_at IS NOT NULL").get(), undefined);
});

it('stop and sweep sharing a group commit never wake root, in either enqueue order', async t => {
  const k = await startTestKernel({ serverOptions: { groupCommitMs: 20 } });
  t.after(k.cleanup);
  const { db, server, client } = k;
  await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
  await client.request({ op: 'issue.create', issue: { id: 'I1', num: 1, title: 'Ready' } });
  const wakes: string[] = [];
  server.scheduler.onWakeup(event => wakes.push(event.reason));
  const stop = () => server.handleRequest({ id: 'stop', op: 'autopilot.set', autopilotUntil: null });
  const sweep = () => server.timers.sweepIdleProjects();
  const onceAndStop = Promise.all([
    server.handleRequest({ id: 'once', op: 'autopilot.set', autopilotUntil: null, once: {} }),
    stop(),
  ]);
  // Force a single unsplit group-commit transaction so CPU jitter cannot time-slice the pair.
  server.queue.flushNow();
  await onceAndStop;
  assert.equal(db.raw.prepare("SELECT seq FROM inbox WHERE drained_at IS NULL").get(), undefined);
  assert.deepEqual(wakes, []);
  for (const stopFirst of [true, false]) {
    seedAutopilot(db.raw);
    const pair = Promise.all(stopFirst ? [stop(), sweep()] : [sweep(), stop()]);
    server.queue.flushNow();
    await pair;
    assert.equal(readAutopilotUntil(db.raw), null);
    assert.equal(db.raw.prepare("SELECT seq FROM inbox WHERE drained_at IS NULL").get(), undefined);
    assert.deepEqual(wakes, []);
  }
});

it('daily startup drains old automatic nudges before timer recovery, retaining a worker report', async t => {
  const k = await startTestKernel({
    seed({ raw }) {
      raw.exec("INSERT INTO actors(id, kind, name, status, updated_at) VALUES ('agent1','root','Master','idle',1)");
      const insert = raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
        VALUES ('agent1', ?, ?, '{}', 1, 1)`);
      insert.run('harness', 'discovery_hint');
      insert.run('harness', 'idle_sweep');
      insert.run('worker', 'message');
    },
  });
  t.after(k.cleanup);
  assert.deepEqual(k.db.raw.prepare('SELECT kind FROM inbox WHERE drained_at IS NULL').all().map(row => row.kind), ['message']);
});

it('upgrades old leases without replaying discovery instructions or losing ready work', async t => {
  const deadline = Date.now() + 3_600_000;
  const k = await startTestKernel({
    seed({ raw }) {
      raw.exec("INSERT INTO actors(id, kind, name, status, updated_at) VALUES ('agent1','root','Master','idle',1)");
      raw.prepare("INSERT INTO kernel_meta(key, val, updated_at) VALUES ('autopilotUntil', ?, 1)").run(String(deadline));
      const insert = raw.prepare(`INSERT INTO inbox (target_actor_id, sender_id, kind, payload, deliver_at, created_at)
        VALUES ('agent1', ?, ?, ?, 1, 1)`);
      insert.run('harness', 'discovery_hint', '{}');
      insert.run('harness', 'idle_sweep', JSON.stringify({ text: autopilotDirection('timed', true) + ' Ready tasks', count: 2 }));
      insert.run('worker', 'message', '{"text":"report"}');
    },
  });
  t.after(k.cleanup);
  assert.equal(readAutopilotUntil(k.db.raw), deadline);
  const rows = k.db.raw.prepare('SELECT kind, payload FROM inbox WHERE drained_at IS NULL ORDER BY seq').all();
  assert.deepEqual(rows.map(row => row.kind), ['idle_sweep', 'message']);
  assert.deepEqual(JSON.parse(String(rows[0]!.payload)), { text: autopilotDirection('timed', false) + ' Ready tasks', count: 2 });
  assert.equal(rows[1]!.payload, '{"text":"report"}');
});

it('a rejected replacement rolls back both lease and timer without interrupting the running root', async t => {
  const k = await startTestKernel();
  t.after(k.cleanup);
  const { db, client, server } = k;
  await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
  await client.request({ op: 'turn.acquire', actorId: 'agent1', turnId: 'same-turn' });
  const turn = server.scheduler.getActiveTurn('agent1');
  assert.ok(turn);
  const deadline = Date.now() + 3_600_000;
  await client.request({ op: 'autopilot.set', autopilotUntil: deadline });
  db.raw.exec(`CREATE TRIGGER reject_replacement BEFORE INSERT ON inbox
    WHEN NEW.dedup_key = 'autopilot:wrapup' BEGIN SELECT RAISE(ABORT, 'reject replacement'); END`);
  await assert.rejects(client.request({ op: 'autopilot.set', autopilotUntil: deadline + 10 }), /reject replacement/);
  assert.equal(readAutopilotUntil(db.raw), deadline);
  assert.equal(server.timers.getMetrics().armedInboxTimers, 1);
  assert.equal(db.raw.prepare("SELECT deliver_at FROM inbox WHERE drained_at IS NULL").get()?.deliver_at, deadline);
  await client.request({ op: 'autopilot.set', autopilotUntil: null });
  assert.equal(server.scheduler.getActiveTurn('agent1')?.turnId, turn.turnId);
  assert.equal(server.scheduler.getActiveTurn('agent1')?.leaseEpoch, turn.leaseEpoch);
});

it('stops discovery after two empty worker rounds without counting idle polls or stopping the lease', async t => {
  const { client, server, db, cleanup } = await startTestKernel();
  t.after(cleanup);
  await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
  await client.request({ op: 'actor.upsert', actor: { id: 'one', parentId: 'agent1', kind: 'worker', name: 'One', status: 'idle' } });
  const hints = () => db.raw.prepare("SELECT seq, payload FROM inbox WHERE kind='discovery_hint' AND drained_at IS NULL").all();
  for (const mode of ['timed', 'continuous']) {
    await client.request({ op: 'autopilot.set', allowDiscovery: true, autopilotUntil: mode === 'timed' ? Date.now() + 3600_000 : Number.MAX_SAFE_INTEGER });
    for (const wave of [0, 1, 2]) {
      if (wave) {
        const turnId = mode + wave;
        const lease = await client.request<{ ok: boolean; leaseEpoch: number }>({ op: 'turn.acquire', actorId: 'one', turnId });
        assert.equal(lease.ok, true);
        await client.request({
          op: 'boundary.commit',
          boundary: { actorId: 'one', turnId, leaseEpoch: lease.leaseEpoch, actorStatus: 'idle', messages: [], turnAttemptSettlement: { status: 'completed', stepsCompleted: 1 } },
        });
        await client.request({ op: 'turn.release', actorId: 'one', turnId, leaseEpoch: lease.leaseEpoch });
      }
      await server.timers.flushDiscoveryShadowPersist();
      if (wave === 2) {
        assert.deepEqual(hints(), []);
        assert.ok(readAutopilotUntil(db.raw));
        assert.equal(db.raw.prepare("SELECT val FROM kernel_meta WHERE key='autopilotDiscovery'").get(), undefined);
        break;
      }
      const state = db.raw.prepare("SELECT val FROM kernel_meta WHERE key='discovery_hint_state'").get();
      const round = JSON.parse(String(state?.val)).roots.agent1;
      assert.equal(round.consecutiveEmptyDiscoveryRounds, wave);
      assert.equal(round.baselineMaxIssueNum, 0);
      assert.equal(hints().length, 1, mode + wave);
      const [hint] = hints();
      const payload = JSON.parse(String(hint.payload));
      assert.equal(payload.triggerReason, 'drained_to_zero');
      assert.equal(payload.peakWorkers30m, wave ? 1 : 0);
      assert.match(payload.text, new RegExp('Owner enabled ' + mode + ' autopilot.*authorized.*Discovery'));
      assert.doesNotMatch(payload.text, /if authorized|memory|skip silently/);
      await client.request({ op: 'inbox.drain', seqs: [Number(hint.seq)] });
      await server.timers.sweepIdleProjects();
      assert.deepEqual(hints(), []);
    }
    await client.request({ op: 'autopilot.set', autopilotUntil: null });
  }
});

it('once Stop interrupts only claimed round deliveries and fences late settlement without consuming other input', async t => {
  const { client, db, cleanup } = await startTestKernel();
  t.after(cleanup);
  const interrupts: string[] = [];
  client.onNotify(n => { if (n.event === 'interrupt') interrupts.push(String(n.turnId)); });
  await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
  const start = () => client.request<{ inboxSeq: number }>({ op: 'autopilot.set', autopilotUntil: null, once: {} });
  const stop = () => client.request({ op: 'autopilot.set', autopilotUntil: null });
  const acquire = (actorId: string, turnId: string) => client.request<{ leaseEpoch: number; claimedInboxSeqs: number[] }>({
    op: 'turn.acquire', actorId, turnId,
  });
  const unrelated = await acquire('agent1', 'ordinary');
  await start();
  await stop();
  assert.deepEqual(interrupts, []);
  await client.request({ op: 'turn.release', actorId: 'agent1', turnId: 'ordinary', leaseEpoch: unrelated.leaseEpoch });
  const once = await start();
  const root = await acquire('agent1', 'advancing');
  assert.deepEqual(root.claimedInboxSeqs, [once.inboxSeq]);
  await client.request({ op: 'issue.create', issue: { id: 'I1', num: 1, title: 'Ready', status: 'todo' } });
  const work = await client.request<{ inboxSeq: number }>({ op: 'actor.upsert',
    actor: { id: 'child', parentId: 'agent1', kind: 'worker', name: 'Child', status: 'idle', issueId: 'I1', requireOpenIssue: true },
    delegation: { senderId: 'agent1', targetActorId: 'child', kind: 'delegate', refId: 'I1', payload: { text: 'advance' } },
  });
  await client.request({ op: 'actor.upsert', actor: { id: 'other', parentId: 'agent1', kind: 'worker', name: 'Other', status: 'idle' } });
  await acquire('other', 'independent');
  const child = await acquire('child', 'working');
  assert.deepEqual(child.claimedInboxSeqs, [work.inboxSeq]);
  const input = await client.request<{ inboxSeq: number }>({ op: 'inbox.post',
    message: { senderId: 'user', targetActorId: 'agent1', kind: 'user_message', payload: { text: 'separate', noInterrupt: true } },
  });
  await stop();
  await waitFor(() => interrupts.length >= 2);
  assert.deepEqual(interrupts.sort(), ['advancing', 'working']);
  assert.deepEqual(db.raw.prepare('SELECT seq FROM inbox WHERE drained_at IS NULL').all().map(r => r.seq), [input.inboxSeq]);
  for (const [actorId, turnId, lease] of [['agent1', 'advancing', root], ['child', 'working', child]] as const) {
    const auth = await client.request<{ok: boolean}>({ op: 'turn.verify_authority', actorId, turnId, leaseEpoch: lease.leaseEpoch });
    assert.equal(auth.ok, false);
  }
  assert.equal(db.raw.prepare("SELECT status FROM turn_attempts WHERE actor_id='other'").get()?.status, 'running');
});

it('an empty workspace activated while root is busy receives its kickoff on release', async t => {
  const { client, server, db, cleanup } = await startTestKernel();
  t.after(cleanup);
  await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
  const turn = { actorId: 'agent1', turnId: 'ordinary' };
  const lease = await client.request<{ leaseEpoch: number }>({ op: 'turn.acquire', ...turn });
  await client.request({ op: 'autopilot.set', autopilotUntil: Number.MAX_SAFE_INTEGER, allowDiscovery: true });
  await server.timers.flushDiscoveryShadowPersist();
  const hints = () => db.raw.prepare("SELECT seq FROM inbox WHERE kind='discovery_hint'").all();
  assert.equal(hints().length, 0);
  await client.request({ op: 'turn.release', ...turn, leaseEpoch: lease.leaseEpoch });
  await server.timers.flushDiscoveryShadowPersist();
  assert.equal(hints().length, 1);
});

it('activation with an in-flight worker wakes spare root capacity for ready work', async t => {
  const { client, server, db, cleanup } = await startTestKernel();
  t.after(cleanup);
  await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
  await client.request({ op: 'issue.create', issue: { id: 'ready', num: 1, title: 'Ready', status: 'todo' } });
  await client.request({ op: 'actor.upsert', actor: { id: 'worker', parentId: 'agent1', kind: 'worker', name: 'Worker', status: 'idle' } });
  const lease = await client.request<{ leaseEpoch: number }>({ op: 'turn.acquire', actorId: 'worker', turnId: 'in-flight' });
  await client.request({ op: 'autopilot.set', autopilotUntil: Number.MAX_SAFE_INTEGER });
  await server.timers.flushDiscoveryShadowPersist();
  const row = db.raw.prepare("SELECT kind, payload FROM inbox WHERE target_actor_id='agent1' AND drained_at IS NULL AND kind='idle_sweep'").get() as { kind: string; payload: string } | undefined;
  assert.equal(row?.kind, 'idle_sweep');
  assert.match(row?.payload ?? '', /Autopilot activated/);
  await client.request({ op: 'turn.release', actorId: 'worker', turnId: 'in-flight', leaseEpoch: lease.leaseEpoch });
});

it('timed to continuous reactivation wakes again after the first nudge is consumed', async t => {
  const { client, server, db, cleanup } = await startTestKernel();
  t.after(cleanup);
  await client.request({ op: 'actor.upsert', actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle' } });
  await client.request({ op: 'issue.create', issue: { id: 'ready', num: 1, title: 'Ready', status: 'todo' } });
  await client.request({ op: 'autopilot.set', autopilotUntil: Date.now() + 3_600_000 });
  await server.timers.flushDiscoveryShadowPersist();
  let row = db.raw.prepare("SELECT seq FROM inbox WHERE target_actor_id='agent1' AND drained_at IS NULL AND kind='idle_sweep'").get() as { seq: number } | undefined;
  assert.ok(row);
  await client.request({ op: 'inbox.drain', seqs: [Number(row!.seq)] });
  await client.request({ op: 'autopilot.set', autopilotUntil: Number.MAX_SAFE_INTEGER });
  await server.timers.flushDiscoveryShadowPersist();
  row = db.raw.prepare("SELECT seq FROM inbox WHERE target_actor_id='agent1' AND drained_at IS NULL AND kind='idle_sweep'").get() as { seq: number } | undefined;
  assert.ok(row, 'upgrade should schedule a fresh activation nudge');
});
