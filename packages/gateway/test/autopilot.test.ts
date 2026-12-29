import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { formatChannelEnvelope } from '../../runner/src/harness-inbox-format.ts';
import { BoundaryClient } from '../../runner/src/index.ts';
import { buildWorldSnapshotWithDigest } from '../../runner/src/world-snapshot.ts';
import { AUTOPILOT_KEY, AUTOPILOT_ROUND_KEY } from '../../store/src/index.ts';
import { waitFor } from './helpers/async.ts';
import { fetchJson, postJson, readSseEvents } from './helpers/http.ts';
import { startGatewayStack } from './helpers/stack.ts';

describe("Autopilot routes and lifecycle", () => {
  const owner = { Authorization: 'Bearer autopilot-owner' };
  const editor = { Authorization: 'Bearer autopilot-editor' };
  const daily = { ok: true, mode: 'daily', autopilotUntil: null, remainingMs: null, allowDiscovery: false };

  it('rejects starts without a configured model but still allows stop', async t => {
    const stack = await startGatewayStack({ gatewayOptions: { env: {}, availableModels: [], defaultModel: null } });
    t.after(stack.cleanup);
    const url = stack.baseUrl + '/api/autopilot';
    for (const action of ['once', '2h', '8h', '24h', 'continuous']) {
      const result = await postJson(url, { action });
      assert.equal(result.status, 409, result.raw);
      assert.match(result.raw, /MODEL_NOT_CONFIGURED/);
      assert.match(result.raw, /请先配置可用模型，再开启主动推进/);
    }
    assert.deepEqual((await fetchJson(url)).body, daily);
    assert.equal((await postJson(url, { action: 'stop' })).status, 200);
  });

  it('autopilot is owner-controlled, renews a single timer and switches atomically to a cancellable round', async t => {
    const stack = await startGatewayStack({
      seed(db) {
        db.raw.exec("INSERT INTO actors(id, kind, name, status, updated_at) VALUES ('agent1','root','Master','idle',1)");
      },
      gatewayOptions: { defaultModel: 'test-model', requireAuth: true, authPassphrase: 'autopilot-owner', editorToken: 'autopilot-editor' },
    });
    t.after(stack.cleanup);
    const { db, baseUrl, kernel } = stack;
    const url = baseUrl + '/api/autopilot';
    const get = async () => (await fetchJson(url, { headers: owner })).body;
    const change = async (action: string, allowDiscovery?: boolean) => {
      const r = await postJson(url, { action, allowDiscovery }, owner);
      assert.equal(r.status, 200, r.raw);
      return r.body;
    };
    const reminders = () => db.raw.prepare("SELECT * FROM inbox WHERE dedup_key='autopilot:wrapup' AND drained_at IS NULL").all();
    const actor = { id: 'agent1', kind: 'root', projectId: null, parentId: null } as const;
    const world = () => buildWorldSnapshotWithDigest({ db: db.raw }, actor).block;
    assert.deepEqual(await get(), daily);
    assert.equal(world(), null);
    assert.equal((await postJson(url, { action: 'continuous' }, editor)).status, 403);
    assert.equal((await postJson(url, { action: '48h' }, owner)).status, 400);
    assert.equal((await postJson(baseUrl + '/api/settings', { key: 'autopilotUntil', value: 1 }, owner)).status, 400);
    assert.deepEqual(await get(), daily);

    for (const hours of [2, 8, 24]) {
      const before = Date.now();
      const result = await change(hours + 'h');
      const duration = hours * 3_600_000;
      assert.equal(result.mode, 'timed');
      assert.equal(result.allowDiscovery, false);
      assert.match(world()!, /<autopilot mode="timed" discovery="off">Owner enabled timed autopilot.*Advance ready tasks.*warm workers/);
      assert.doesNotMatch(world()!, /discovery skill|authorized proactive work and Discovery/);
      assert.ok(Number(result.autopilotUntil) >= before + duration && Number(result.autopilotUntil) <= Date.now() + duration);
      assert.ok(Number(result.remainingMs) > 0 && Number(result.remainingMs) <= duration);
      assert.equal((await get()).autopilotUntil, result.autopilotUntil);
      assert.equal(reminders().length, 1);
      assert.equal(reminders()[0].target_actor_id, 'agent1');
      assert.equal(reminders()[0].deliver_at, result.autopilotUntil);
      assert.equal(kernel.timers.getMetrics().armedInboxTimers, 1);
    }
    const timers = await fetchJson<{ timers: unknown[] }>(baseUrl + '/api/timers', { headers: owner });
    assert.deepEqual(timers.body.timers, []);
    const hints = () => db.raw.prepare("SELECT seq FROM inbox WHERE kind='discovery_hint' AND drained_at IS NULL").all();
    await kernel.timers.flushDiscoveryShadowPersist();
    assert.deepEqual(hints(), []);
    const timer = reminders()[0];
    assert.equal((await postJson(url, { action: 'discovery', allowDiscovery: 'false' }, owner)).status, 400);
    assert.equal((await postJson(url, { action: 'discovery', allowDiscovery: true }, editor)).status, 403);
    assert.equal((await change('discovery', true)).allowDiscovery, true);
    assert.equal((await get()).allowDiscovery, true);
    await kernel.timers.flushDiscoveryShadowPersist();
    assert.equal(hints().length, 1);
    assert.equal(db.raw.prepare("SELECT val FROM kernel_meta WHERE key='autopilotDiscovery'").get()?.val, '1');
    assert.match(world()!, /discovery="on".*authorized.*Discovery.*discovery skill/);
    assert.equal((await change('discovery', false)).allowDiscovery, false);
    assert.deepEqual(hints(), []);
    assert.deepEqual(reminders(), [timer]);
    assert.equal((await change('discovery', true)).autopilotUntil, timer.deliver_at);
    await kernel.timers.flushDiscoveryShadowPersist();
    assert.equal(hints().length, 1);
    assert.deepEqual(await change('continuous', true), {
      ok: true, mode: 'continuous', autopilotUntil: Number.MAX_SAFE_INTEGER, remainingMs: null, allowDiscovery: true,
    });
    assert.equal(reminders().length, 0);
    assert.equal(kernel.timers.getMetrics().armedInboxTimers, 0);
    assert.match(world()!, /mode="continuous"/);
    assert.match(String(db.raw.prepare("SELECT payload FROM inbox WHERE kind='discovery_hint' AND drained_at IS NULL").get()?.payload),
      /Owner enabled continuous autopilot/);
    assert.equal((await postJson(url, { action: 'discovery', allowDiscovery: false, autopilotUntil: timer.deliver_at }, owner)).status, 409);
    assert.equal((await get()).allowDiscovery, true);
    const switched = await change('once');
    assert.equal(switched.allowDiscovery, false);
    assert.equal(switched.mode, 'once');
    assert.equal(switched.autopilotUntil, null);
    assert.match(world()!, /mode="once"/);
    await change('2h', true);
    assert.deepEqual(await change('stop'), daily);
    assert.equal((await postJson(url, { action: 'discovery', allowDiscovery: true }, owner)).status, 409);
    assert.equal(db.raw.prepare("SELECT val FROM kernel_meta WHERE key='autopilotDiscovery'").get(), undefined);
    assert.equal(reminders().length, 0);
    assert.equal(kernel.timers.getMetrics().armedInboxTimers, 0);
    const once = await change('once');
    assert.deepEqual(await get(), once);
    assert.equal(once.mode, 'once');
    const row = db.raw.prepare('SELECT * FROM inbox WHERE seq = ?').get(Number(once.inboxSeq))!;
    assert.equal(row.target_actor_id, 'agent1');
    assert.equal(row.sender_id, 'harness');
    assert.equal(row.kind, 'autopilot_once');
    const payload = JSON.parse(String(row.payload));
    const envelope = formatChannelEnvelope({ senderId: String(row.sender_id), kind: String(row.kind), payload }, payload.text, { actor });
    assert.match(envelope, /<sys kind="autopilot_once".*Owner enabled once autopilot.*Advance ready tasks.*discovery skill.*one round/s);
    assert.doesNotMatch(envelope, /worker-guide|只读|不自动派工|ch:owner/);
    assert.equal(db.raw.prepare("SELECT count(*) n FROM inbox WHERE kind='user_message'").get()?.n, 0);
    assert.deepEqual(await change('stop'), daily);
    assert.equal(world(), null);
    assert.equal(db.raw.prepare("SELECT seq FROM inbox WHERE drained_at IS NULL").get(), undefined);
  });

  it('GET follows kernel expiry while one-shot retries post only one event, even after completion', async t => {
    const stack = await startGatewayStack({
      gatewayOptions: { defaultModel: 'test-model' },
      seed({ raw }) {
        raw.exec("INSERT INTO actors(id, kind, name, status, updated_at) VALUES ('agent1','root','Master','idle',1)");
      },
    });
    t.after(stack.cleanup);
    const url = stack.baseUrl + '/api/autopilot';
    // Use a short real deadline through the same RPC, without widening the HTTP presets.
    const deadline = Date.now() + 500;
    await stack.kernel.handleRequest({ id: 'short', op: 'autopilot.set', autopilotUntil: deadline });
    const db = stack.db.raw;
    await waitFor(() => db.prepare("SELECT seq FROM inbox WHERE dedup_key='autopilot:wrapup' AND delivered_at IS NOT NULL").get());
    assert.deepEqual((await fetchJson(url)).body, daily);
    assert.equal(db.prepare("SELECT seq FROM inbox WHERE kind='discovery_hint' AND drained_at IS NULL").get(), undefined);
    const once = () => postJson(url, { action: 'once', clientMutationId: 'once-retry' });
    const first = await once();
    assert.equal(first.status, 200, first.raw);
    assert.equal(first.body.mode, 'once');
    assert.equal((await once()).body.inboxSeq, first.body.inboxSeq);
    await stack.kernel.handleRequest({ id: 'done', op: 'inbox.drain', seqs: [Number(first.body.inboxSeq)] });
    assert.deepEqual((await fetchJson(url)).body, daily);
    assert.equal((await once()).body.mode, 'daily');
    assert.equal(db.prepare("SELECT count(*) n FROM inbox WHERE kind='autopilot_once'").get()?.n, 1);
  });

  it('keeps a round through queued delegation, running worker and report handoff, then returns to daily', async t => {
    const stack = await startGatewayStack({
      gatewayOptions: { defaultModel: 'test-model' },
      seed({ raw }) {
        raw.exec("INSERT INTO actors(id, kind, name, status, updated_at) VALUES ('agent1','root','Master','idle',1)");
      },
    });
    t.after(stack.cleanup);
    const url = stack.baseUrl + '/api/autopilot';
    const get = async () => (await fetchJson(url)).body;
    const { kernel } = stack;
    const acquire = async (actorId: string, turnId: string, seq: number) => {
      const turn = await kernel.handleRequest({ id: turnId, op: 'turn.acquire', actorId, turnId }) as
        { leaseEpoch: number; claimedInboxSeqs: number[] };
      assert.deepEqual(turn.claimedInboxSeqs, [seq]);
      await kernel.handleRequest({ id: 'drain', op: 'inbox.drain', seqs: [seq] });
      return () => kernel.handleRequest({ id: 'release', op: 'turn.release', actorId, turnId, leaseEpoch: turn.leaseEpoch });
    };
    await kernel.handleRequest({ id: 'issue', op: 'issue.create', issue: { id: 'I1', num: 1, title: 'Ready' } });
    const once = (await postJson(url, { action: 'once' })).body;
    const releaseRoot = await acquire('agent1', 'start', Number(once.inboxSeq));
    const work = await kernel.handleRequest({ id: 'dispatch', op: 'actor.upsert',
      actor: { id: 'child', parentId: 'agent1', name: 'Worker', kind: 'worker', status: 'idle', issueId: 'I1', requireOpenIssue: true },
      delegation: { senderId: 'agent1', targetActorId: 'child', kind: 'delegate', refId: 'I1', payload: { text: 'advance' } },
    }) as { inboxSeq: number };
    await releaseRoot();
    assert.deepEqual(await get(), once);
    const releaseChild = await acquire('child', 'work', work.inboxSeq);
    assert.deepEqual(await get(), once);
    const report = await kernel.handleRequest({ id: 'report', op: 'inbox.post',
      message: { senderId: 'child', targetActorId: 'agent1', kind: 'message', readUrgency: 'now', payload: { text: 'done' } },
    }) as { inboxSeq: number };
    await releaseChild();
    assert.deepEqual(await get(), once);
    const finish = await acquire('agent1', 'finish', report.inboxSeq);
    assert.deepEqual(await get(), once);
    const followup = await kernel.handleRequest({ id: 'followup', op: 'inbox.post',
      message: { senderId: 'agent1', targetActorId: 'child', kind: 'message', refId: 'I1', payload: { text: 'separate follow-up' } },
    }) as { inboxSeq: number };
    await finish();
    assert.deepEqual(await get(), daily);
    await postJson(url, { action: 'stop' });
    assert.equal(stack.db.raw.prepare('SELECT drained_at FROM inbox WHERE seq=?').get(followup.inboxSeq)?.drained_at, null);
  });

  it('pushes unsequenced autopilot_updated SSE events on POST transitions without emitting on GET', async t => {
    const stack = await startGatewayStack({
      gatewayOptions: { defaultModel: 'test-model' },
      seed({ raw }) {
        raw.exec("INSERT INTO actors(id, kind, name, status, updated_at) VALUES ('agent1','root','Master','idle',1)");
      },
    });
    t.after(stack.cleanup);
    const boot = (await fetchJson<{ seq: number }>(stack.baseUrl + '/api/bootstrap')).body;
    const connected = Promise.withResolvers<void>();
    const stream = readSseEvents(stack.baseUrl + '/api/sync/stream?since=' + boot.seq, {
      count: 3,
      predicate: ev => ev.event === 'autopilot_updated',
      onConnected: connected.resolve,
    });
    await Promise.race([connected.promise, stream]);

    // GET must not push an SSE frame
    assert.deepEqual((await fetchJson(stack.baseUrl + '/api/autopilot')).body, daily);

    const timed = await postJson(stack.baseUrl + '/api/autopilot', { action: '2h' });
    assert.equal(timed.status, 200);
    assert.equal(timed.body.hasReadyTodo, false);
    stack.db.raw.exec(`INSERT INTO issues(id,num,title,status,created_at,updated_at,defer_until)
      VALUES ('ready-issue',1,'Paused','todo',1,1,-1), ('doing-issue',2,'Active','doing',1,1,NULL)`);
    const ready = async () => (await fetchJson(stack.baseUrl + '/api/autopilot')).body.hasReadyTodo;
    assert.equal(await ready(), false);
    stack.db.raw.exec("UPDATE issues SET defer_until = NULL WHERE id = 'ready-issue'");
    assert.equal(await ready(), true);
    const continuous = await postJson(stack.baseUrl + '/api/autopilot', { action: 'continuous' });
    assert.equal(continuous.status, 200);
    const stopped = await postJson(stack.baseUrl + '/api/autopilot', { action: 'stop' });
    assert.equal(stopped.status, 200);

    const frames = await stream;
    assert.equal(frames.length, 3);
    for (const frame of frames) {
      assert.equal(frame.event, 'autopilot_updated');
      assert.equal(frame.id, null);
      assert.equal(frame.data.ok, true);
    }
    assert.equal(frames[0]!.data.mode, 'timed');
    assert.equal(frames[0]!.data.autopilotUntil, timed.body.autopilotUntil);
    assert.ok(Number(frames[0]!.data.remainingMs) > 0);
    assert.equal(frames[1]!.data.mode, 'continuous');
    assert.equal(frames[0]!.data.hasReadyTodo, false);
    assert.equal(frames[1]!.data.hasReadyTodo, true);
    assert.equal(frames[1]!.data.autopilotUntil, Number.MAX_SAFE_INTEGER);
    assert.deepEqual(frames[2]!.data, daily);
  });
});

describe("Autopilot workspace reset and clean import fencing", () => {
  const daily = { ok: true, mode: 'daily', autopilotUntil: null, remainingMs: null, allowDiscovery: false };

  async function startWorkspace(t: TestContext) {
    const stack = await startGatewayStack({
      createWorkDir: true,
      gatewayOptions: { defaultModel: 'test-model' },
      seed({ raw }, { workDir }) {
        raw.prepare("INSERT INTO actors(id,kind,name,status,work_dir,updated_at) VALUES ('root','root','Root','idle',?,1)")
          .run(workDir);
      },
    });
    t.after(stack.cleanup);
    const post = async (route: string, body: unknown) => {
      const res = await postJson(stack.baseUrl + '/api/' + route, body);
      assert.equal(res.status, 200, res.raw);
      return res.body;
    };
    const status = async () => (await fetchJson(stack.baseUrl + '/api/autopilot')).body;
    const reset = () => post('workspace/reset?confirm=true', { confirm: true });
    const assertCleared = async () => {
      assert.deepEqual(await status(), daily);
      assert.deepEqual(stack.db.raw.prepare("SELECT key FROM kernel_meta WHERE key GLOB 'autopilot*'").all(), []);
    };
    return { ...stack, post, status, reset, assertCleared };
  }

  for (const previous of ['completed', 'queued']) {
    it(`Stop after reset cannot cancel chat reusing seq 1 from a ${previous} round`, async t => {
      const { db, socketPath, post, status, reset, assertCleared } = await startWorkspace(t);
      const runner = new BoundaryClient(socketPath);
      await runner.connect();
      t.after(() => runner.close());
      const acquire = async (turnId: string) => {
        const turn = await runner.acquireTurn('root', turnId);
        assert.ok(turn.ok);
        assert.deepEqual(turn.claimedInboxSeqs, [1]);
        return async () => {
          await runner.commitBoundary({
            actorId: 'root', turnId, leaseEpoch: turn.leaseEpoch, actorStatus: 'idle',
            drainInboxSeqs: [1], turnAttemptSettlement: { status: 'completed' },
          });
          await runner.releaseTurn('root', turnId, turn.leaseEpoch);
        };
      };
      const once = await post('autopilot', { action: 'once' });
      assert.equal(once.mode, 'once');
      assert.equal(once.inboxSeq, 1);
      if (previous === 'completed') {
        const finish = await acquire('advance');
        await finish();
        assert.deepEqual(await status(), daily);
      }

      await reset();
      assert.equal((await post('say', { text: 'new chat' })).inboxSeq, 1);
      // Exercise Stop both during a new turn and before the input has been claimed.
      const running = previous === 'completed' ? await acquire('chat') : undefined;
      await assertCleared();
      assert.deepEqual(await post('autopilot', { action: 'stop' }), daily);
      assert.equal(db.raw.prepare("SELECT drained_at FROM inbox WHERE seq=1 AND kind='user_message'").get()?.drained_at, null);
      const finish = running ?? await acquire('chat');
      await finish();
      assert.equal(db.raw.prepare("SELECT status FROM turn_attempts WHERE turn_id='chat'").get()?.status, 'completed');
    });
  }

  for (const action of ['2h', 'continuous']) {
    it(`resetting ${action} autopilot removes its deadline and any wrap-up timer`, async t => {
      const { db, kernel, post, assertCleared, reset } = await startWorkspace(t);
      const started = await post('autopilot', { action, allowDiscovery: true });
      assert.equal(started.mode, action === '2h' ? 'timed' : 'continuous');
      assert.equal(kernel.timers.getMetrics().armedInboxTimers, action === '2h' ? 1 : 0);
      await reset();
      await assertCleared();
      assert.equal(kernel.timers.getMetrics().armedInboxTimers, 0);
      assert.equal(db.raw.prepare("SELECT 1 FROM inbox WHERE dedup_key='autopilot:wrapup'").get(), undefined);
    });
  }

  it('a clean import drops orphaned rounds and deadlines left by an older reset', async t => {
    const { baseUrl, db, post, assertCleared } = await startWorkspace(t);
    const backup = await fetchJson(baseUrl + '/api/workspace/export?attachments=true');
    assert.equal(backup.status, 200, backup.raw);
    // The empty destination can still have kernel_meta entries from before the fix.
    const insert = db.raw.prepare('INSERT INTO kernel_meta(key,val,updated_at) VALUES (?,?,?)');
    insert.run(AUTOPILOT_ROUND_KEY, '[1,2]', 1);
    insert.run('autopilotDiscovery', '1', 1);
    insert.run(AUTOPILOT_KEY, String(Date.now() + 7_200_000), 1);
    await post('workspace/import', backup.body);
    assert.equal((await post('say', { text: 'first message after import' })).inboxSeq, 1);
    await assertCleared();
  });
});
