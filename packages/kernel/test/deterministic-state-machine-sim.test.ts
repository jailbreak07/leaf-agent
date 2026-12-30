// Run directly with node --test. LEAF_SIM_SEEDS is a comma-separated
// list of uint32s (decimal or hex). LEAF_SIM_STEPS is the prefix length per seed.
// One virtual clock and one ordered Runner socket. Turns overlap, but RPC
// order comes from the seed. No model, subprocess, or production endpoint.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { BoundaryClient } from '../../runner/src/boundary-client.ts';
import { ReadOnlyLocalStore, type ActorRecord, type InboxRecord } from '../../runner/src/store-ro.ts';
import { priorRetryFromKernelAcquire, resolveTurnRetryPolicy } from '../../runner/src/turn-retry-policy.ts';
import { computeTurnRetryAndDrainDisposition } from '../../runner/src/turn-settlement-core.ts';
import {
  KernelServer, openKernelDb, type AcquireTurnResult, type InboxPostInput, type KernelNotify, type WaitRegisterInput,
} from '../src/index.ts';
import { createTempEnv } from './helpers.ts';

const SOON_MS = 120;

function mulberry32(seed: number) {
  let state = seed;
  return (bound: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let z = Math.imul(state ^ (state >>> 15), state | 1);
    z ^= z + Math.imul(z ^ (z >>> 7), z | 61);
    return Math.floor((((z ^ (z >>> 14)) >>> 0) / 2 ** 32) * bound);
  };
}

type Grant = Extract<AcquireTurnResult, { ok: true }>;
type Post = { inboxSeq: number; syncSeq: number; deduplicated?: boolean };
type Turn = {
  lock: Grant;
  actor: ActorRecord;
  inbox: InboxRecord[];
  interrupt?: string;
  reported?: boolean;
  outcome?: 'released' | 'failed' | 'interrupted';
};

function identity({ lock: { actorId, turnId, leaseEpoch } }: Turn) {
  return { actorId, turnId, leaseEpoch };
}

function observations(server: KernelServer) {
  const db = server.db.raw;
  return {
    actors: db.prepare('SELECT id, status FROM actors ORDER BY id'),
    running: db.prepare("SELECT actor_id, attempt_id FROM turn_attempts WHERE status = 'running' ORDER BY actor_id"),
    attempt: db.prepare('SELECT status FROM turn_attempts WHERE actor_id = ? AND attempt_id = ?'),
    orphan: db.prepare(`SELECT i.inbox_seq FROM turn_attempt_inbox i
      LEFT JOIN turn_attempts t USING (actor_id, attempt_id)
      WHERE i.status = 'running' AND t.status IS NOT 'running' LIMIT 1`),
    waiting: db.prepare(`SELECT id, actor_id, wait_kind, target_id, until_at FROM actor_waits
      WHERE status = 'waiting' ORDER BY id`),
    issues: db.prepare(`SELECT id, status, (SELECT count(*) FROM owner_requests r
      WHERE r.issue_id = issues.id AND r.resolved_at IS NULL) AS pending FROM issues ORDER BY num`),
    owner: db.prepare(`SELECT seq, dedup_key, target_actor_id, drained_at, json_extract(payload, '$.body') AS body
      FROM inbox WHERE sender_id = 'user' ORDER BY seq`),
    // A retry can claim a seq repeatedly. Only one attempt may finally
    // consume it, and that attempt must agree with the inbox receipt.
    consumed: db.prepare(`SELECT inbox_seq, status, count(*) AS n FROM turn_attempt_inbox
      WHERE status IN ('completed', 'exhausted') GROUP BY inbox_seq`),
    arrivals: db.prepare('SELECT target_actor_id, kind, payload FROM inbox WHERE seq > ? ORDER BY seq'),
    pending: db.prepare(`SELECT read_urgency, created_at, json_extract(payload, '$._soonFlushedAt') AS flushed
      FROM inbox WHERE target_actor_id = 'root' AND drained_at IS NULL`),
    sync: db.prepare("SELECT entity_id, payload FROM sync_actions WHERE seq = ? AND entity_type = 'inbox' AND op = 'upsert'"),
    post: db.prepare('SELECT read_urgency FROM inbox WHERE seq = ?'),
    wait: db.prepare('SELECT status FROM actor_waits WHERE id = ?'),
    counts: db.prepare('SELECT (SELECT count(*) FROM inbox) AS inbox, (SELECT count(*) FROM sync_actions) AS sync'),
  };
}

async function simulate(t: TestContext, seed: number, steps: number, coverage: Set<string>) {
  const rng = mulberry32(seed);
  const pick = <T>(values: readonly T[]): T => {
    assert.ok(values.length, 'empty choice');
    return values[rng(values.length)]!;
  };
  const clock = t.mock.timers;
  clock.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_800_000_000_000 });
  const env = createTempEnv('leaf-sim-');
  t.after(() => fs.rmSync(env.dir, { recursive: true, force: true }));
  const retryPolicy = resolveTurnRetryPolicy({ env: {}, maxAttempts: 3 });
  const turns = new Map<string, Turn>();
  const workers = new Set<string>();
  const held = new Set<string>();
  const terminal = new Map<string, string>();
  const issues = new Map<string, { status: string; pending: number }>();
  const owner: Array<Post & { message: InboxPostInput; key: string; body: string }> = [];
  const drained = new Map<number, 'completed' | 'exhausted'>();
  const waits = new Map<string, WaitRegisterInput>();
  const cascades = new Set<string>();
  const interrupts: KernelNotify[] = [];
  const history: string[] = [];
  let server: KernelServer;
  let store: ReadOnlyLocalStore;
  let client: BoundaryClient;
  let obs: ReturnType<typeof observations>;
  let inboxSeq = 0;
  let syncSeq = 0;
  let replaced = 0;
  let step = 0;

  function trace(op: string, ...args: unknown[]) {
    coverage.add(op);
    history.push(`${step} ${[op, ...args].join(' ').trimEnd()}`);
    if (history.length > 14) history.shift();
  }

  async function connect() {
    client = new BoundaryClient(env.sockPath);
    client.onNotify(n => { if (n.event === 'interrupt') interrupts.push(n); });
    await client.connect();
  }

  async function boot() {
    server = new KernelServer(openKernelDb(env.dbPath), {
      socketPath: env.sockPath, tracesDir: env.tracesDir, dataDir: env.dir, execdSockPath: null,
      // Flush via setImmediate, independent of the simulated timer queue.
      groupCommitMaxBatch: 1, idleSweepIntervalMs: 0, walCheckpointIntervalMs: 0,
      casGcIntervalMs: 0, nodeReapIntervalMs: 0, embeddingIndexer: { intervalMs: 0 },
      logStream: { write() {} },
      env: { LEAF_MODE: 'local', LEAF_SOON_WAKEUP_MS: String(SOON_MS) },
    });
    await server.start();
    store = new ReadOnlyLocalStore(env);
    obs = observations(server);
    await connect();
    server.queue.flushNow();
  }

  async function stop() {
    if (!server?.db.raw.isOpen) return;
    // Close the Kernel first. Closing the client first would settle the
    // attempts as a Runner disconnect, bypassing startup recovery entirely.
    try {
      await server.close();
      const metrics = server.getMetrics();
      assert.equal(metrics.activeConnections, 0);
      assert.deepEqual(metrics.backgroundErrorCounts, {});
      assert.deepEqual(metrics.timers.backgroundErrorCounts, {});
    } finally {
      await client?.close();
      store?.close();
      server.db.close();
    }
  }

  async function restart() {
    trace('restart', ...turns.keys());
    const running = obs.actors.all().filter(row => row.status === 'running');
    if (running.length) coverage.add('restart-running');
    await stop();
    turns.clear();
    await boot();
    for (const row of running) assert.equal(store.actors.get(String(row.id))?.status, 'idle');
  }

  async function crash() {
    trace('disconnect', ...turns.keys());
    const root = turns.get('root');
    if (root && !root.outcome) {
      for (const { seq } of root.inbox) {
        if ((root.lock.seqPriorAttempts?.[seq] ?? 0) + 1 >= retryPolicy.maxAttempts) drained.set(seq, 'exhausted');
      }
    }
    await client.close();
    // Wait for the server half of the socket to close before reconnecting.
    for (let i = 0; i < 100 && server.getMetrics().activeConnections; ++i) await setImmediate();
    assert.equal(server.getMetrics().activeConnections, 0, 'Runner disconnect did not finish');
    server.queue.flushNow();
    turns.clear();
    await connect();
  }

  function checkPost({ inboxSeq: seq, syncSeq: sync }: Post) {
    assert.ok(seq > inboxSeq && sync > syncSeq, `post (${seq},${sync}) after (${inboxSeq},${syncSeq})`);
    assert.equal(obs.sync.get(sync)?.entity_id, String(seq));
    inboxSeq = seq;
    syncSeq = sync;
  }

  // A nonempty next hint must reach the right actor exactly once, either
  // on wait.satisfied or attached to an Owner input / completion report.
  function checkWaits(previousInboxSeq: number) {
    for (const row of obs.arrivals.all(previousInboxSeq)) {
      const payload = JSON.parse(String(row.payload));
      const hints = row.kind === 'wait.satisfied'
        ? [{ id: payload.waitId, next: payload.next }] : payload.satisfiedWaits ?? [];
      for (const { id, next } of hints) {
        const wait = waits.get(id);
        assert.ok(wait, `duplicate or unknown wakeup ${id}`);
        assert.equal(row.target_actor_id, wait.actorId);
        assert.equal(next, wait.nextHint);
        assert.equal(obs.wait.get(id)?.status, 'fired');
        if (wait.waitKind === 'until') assert.ok(Date.now() >= wait.untilAt!);
        coverage.add(`fired-${wait.waitKind}`);
        if (cascades.delete(id)) coverage.add('cascade');
        if (wait.waitKind === 'agent') {
          for (const [other, parent] of waits) {
            if (parent.waitKind === 'agent' && parent.targetId === wait.actorId) cascades.add(other);
          }
        }
        waits.delete(id);
      }
    }
    for (const [id, wait] of waits) {
      if (!terminal.has(wait.actorId)) continue;
      assert.equal(obs.wait.get(id)?.status, 'cancelled', `dead waiter ${id}`);
      coverage.add('cancel-terminal');
      waits.delete(id);
      cascades.delete(id);
    }
    const active = obs.waiting.all();
    assert.deepEqual(active.map(row => row.id), [...waits.keys()].sort(), 'wait disappeared without delivering its hint');
    for (const w of active) {
      const target = String(w.target_id);
      const expected = waits.get(String(w.id))!;
      assert.equal(w.actor_id, expected.actorId);
      assert.equal(w.wait_kind, expected.waitKind);
      assert.equal(w.target_id, expected.waitKind === 'owner' ? 'user' : expected.targetId ?? null);
      if (w.wait_kind === 'agent') assert.ok(workers.has(target) && !held.has(target), `dead wait target ${w.id}`);
      if (w.wait_kind === 'issue') assert.ok(isOpen(target), `closed issue wait ${w.id}`);
      if (w.wait_kind === 'until') assert.ok(Number(w.until_at) > Date.now(), `overdue wait ${w.id}`);
    }
  }

  function check(previousInboxSeq: number) {
    server.queue.flushNow();
    const latest = store.inbox.latestSeq();
    const sync = server.db.getLatestSyncSeq();
    assert.ok(latest >= inboxSeq && sync >= syncSeq, 'sequence regressed');
    // No GC in this simulation. Only explicit pending replacements delete
    // rows. Check the whole append stream, including implicit wakeup posts.
    const counts = obs.counts.get()!;
    assert.equal(counts.inbox, latest - replaced);
    assert.equal(counts.sync, sync);
    inboxSeq = latest;
    syncSeq = sync;

    checkWaits(previousInboxSeq);
    // All generated posts are due immediately. Only soon has a grace
    // period (unless flushed), and next cannot wake root by itself.
    const ready = obs.pending.all().some(row => row.read_urgency !== 'next' &&
      (row.read_urgency !== 'soon' || row.flushed !== null || Number(row.created_at) + SOON_MS <= Date.now()));
    assert.equal(server.scheduler.hasPendingInbox('root'), ready, 'root wakeup eligibility');
    const receipts = new Map<number, string>();
    for (const row of obs.consumed.all()) {
      assert.equal(row.n, 1, `duplicate consumption of inbox:${row.inbox_seq}`);
      receipts.set(Number(row.inbox_seq), String(row.status));
    }
    const rows = obs.owner.all();
    assert.equal(rows.length, owner.length, 'missing or duplicated Owner input');
    for (const [i, expected] of owner.entries()) {
      const row = rows[i]!;
      assert.equal(row.seq, expected.inboxSeq);
      assert.equal(row.target_actor_id, 'root');
      assert.equal(row.dedup_key, expected.key);
      assert.equal(row.body, expected.body);
      const consumed = drained.has(expected.inboxSeq);
      assert.equal(row.drained_at !== null, consumed, `unexpected drain state for ${expected.key}`);
      assert.equal(receipts.get(expected.inboxSeq), drained.get(expected.inboxSeq), `attempt receipt for ${expected.key}`);
    }

    const attempts = obs.running.all();
    const running = new Map(attempts.map(r => [r.actor_id, r.attempt_id]));
    assert.equal(attempts.length, running.size, 'multiple running attempts for one actor');
    assert.equal(obs.orphan.get(), undefined, 'running claim without running attempt');
    const actors = obs.actors.all();
    assert.equal(actors.length, 1 + workers.size + terminal.size);
    for (const row of actors) {
      const id = String(row.id);
      assert.ok(id === 'root' || workers.has(id) || terminal.has(id), `unknown actor ${id}`);
      const turn = turns.get(id);
      const active = server.scheduler.getActiveTurn(id);
      assert.equal(active?.attemptId, turn?.lock.attemptId, `lease of ${id}`);
      assert.equal(running.get(id), turn?.outcome ? undefined : turn?.lock.attemptId, `attempt of ${id}`);
      if (row.status === 'running') assert.ok(active && running.has(id), `orphan running actor ${id}`);
      if (terminal.has(id)) assert.equal(row.status, terminal.get(id));
      if (held.has(id)) assert.equal(row.status, 'held');
    }
    assert.equal(running.size, [...turns.values()].filter(turn => !turn.outcome).length);
    const issueRows = obs.issues.all();
    assert.equal(issueRows.length, issues.size);
    for (const row of issueRows) {
      const expected = issues.get(String(row.id))!;
      assert.equal(row.status, expected.status, String(row.id));
      assert.equal(row.pending, expected.pending, `open requests for ${row.id}`);
    }
  }

  async function ownerPost(refId?: string) {
    const readUrgency = pick(['now', 'interrupt']);
    const body = `owner-${step}`;
    const cmid = !!refId || rng(2) === 0;
    const key = `${cmid ? 'cmid' : 'im'}:${body}`;
    const message: InboxPostInput = {
      targetActorId: 'root', senderId: 'user', kind: refId ? 'issue_say' : 'user_message',
      refId, readUrgency, payload: { body }, ...(cmid ? { clientMutationId: body } : { dedupKey: key }),
    };
    trace(refId ? 'issue.reply' : 'owner', readUrgency, key, refId);
    const turn = turns.get('root');
    const before = interrupts.length;
    const post = await client.postInbox(message);
    checkPost(post);
    owner.push({ ...post, message, key, body });
    if (refId) issues.get(refId)!.pending = 0;
    if (turn) {
      const sameRoute = turn.inbox.some(item =>
        refId
          ? item.refId?.trim().toUpperCase() === refId.trim().toUpperCase()
          : item.refId == null &&
            (item.senderId === 'user' || item.senderId === 'owner' || item.senderId.startsWith('im:')) &&
            (item.kind === 'user_message' || item.kind === 'user' || item.kind === 'issue_say') &&
            item.readUrgency !== 'next',
      );
      if (readUrgency === 'interrupt' || sameRoute) {
        const mode = readUrgency === 'interrupt' ? 'immediate' : 'step_boundary';
        assert.equal(interrupts.length, before + 1);
        const n = interrupts.at(-1)!;
        assert.equal(n.actorId, 'root');
        assert.equal(n.reason, readUrgency === 'interrupt' ? 'inbox_interrupt' : 'user_input_interrupt');
        assert.equal(n.mode, mode);
        assert.equal(n.inboxSeq, post.inboxSeq);
        assert.equal(n.turnId, turn.lock.turnId);
        assert.equal(n.leaseEpoch, turn.lock.leaseEpoch);
        if (!turn.outcome) {
          coverage.add(mode);
          turn.interrupt = n.reason;
        }
      } else {
        assert.equal(interrupts.length, before);
      }
    }
  }

  async function acquire(actorId: string) {
    trace('acquire', actorId);
    const lock = await client.acquireTurn(actorId, `t${step}`, { maxInboxBatch: 8, maxAttempts: retryPolicy.maxAttempts });
    assert.ok(lock.ok, JSON.stringify(lock));
    const actor = store.actors.get(actorId)!;
    const claim = lock.claimedInboxSeqs!;
    assert.ok(claim.length);
    const inbox = store.inbox.getBySeqs(actorId, claim);
    assert.deepEqual(inbox.map(item => item.seq), claim);
    for (const seq of claim) assert.ok(!drained.has(seq), `reclaimed inbox:${seq}`);
    turns.set(actorId, { lock, actor, inbox });
    if (turns.size > 1) coverage.add('concurrent');
  }

  async function settle(turn: Turn) {
    const { actor, inbox, lock, interrupt } = turn;
    const result = interrupt ? 'preempt' : pick(['success', 'success', 'success', 'timeout', 'failure']);
    const success = result === 'success';
    trace(result, actor.id, lock.turnId, lock.claimedInboxSeqs);
    // Use the same retry partition, escalation and drain policy as the
    // harness. Only the model's outcome is simulated.
    const decision = computeTurnRetryAndDrainDisposition({
      store, actor, peekedInbox: inbox, pendingDrainSeqs: lock.claimedInboxSeqs!,
      retryPolicy, currentAttempt: lock.attemptNum!, seqPriorAttempts: lock.seqPriorAttempts,
      priorRetry: priorRetryFromKernelAcquire(lock.priorRetry), recoverySource: 'harness_turn',
      effectiveInterrupted: !!interrupt, interruptReason: interrupt, effectiveTimedOut: result === 'timeout',
      exitCode: success ? 0 : 1, turnSucceeded: success, hadProgress: success, isQuotaOrRateLimit: false,
      reason: interrupt ?? (success ? null : result === 'timeout' ? 'turn_timeout' : 'runtime_exited'),
    });
    const seqs = decision.effectiveDrainInboxSeqs ?? [];
    if (success) assert.deepEqual(seqs, lock.claimedInboxSeqs);
    else if (interrupt) assert.equal(seqs.length, 0, 'unconfirmed preemption drained old inputs');
    else assert.deepEqual(seqs, decision.exhaustedSeqs);
    const id = `msg-${step}`;
    const boundary = {
      ...identity(turn), idempotencyKey: `final-${step}`, actorStatus: 'idle',
      turnAttemptSettlement: decision.turnAttemptSettlement, drainInboxSeqs: seqs,
      outboundInbox: decision.retryExhaustedAlerts,
      messages: [{ id, role: 'assistant', kind: 'text', summary: result }],
      viewEntries: [{ entryId: id, entryKind: 'message' }],
    };
    const reply = await client.commitBoundary(boundary);
    assert.equal(reply.drained, seqs.length);
    const status = obs.attempt.get(actor.id, lock.attemptId)?.status;
    assert.equal(status, decision.turnAttemptSettlement.status);
    if (actor.kind === 'worker' && status === 'failed') coverage.add('worker-failed');
    for (const seq of seqs) {
      assert.ok(!drained.has(seq), `second drain of inbox:${seq}`);
      drained.set(seq, success ? 'completed' : 'exhausted');
    }
    turn.outcome = interrupt ? 'interrupted' : success ? 'released' : 'failed';
    if (rng(4) === 0) {
      const before = server.db.getLatestSyncSeq();
      const replay = await client.commitBoundary(boundary);
      assert.ok(replay.idempotent);
      assert.equal(replay.seq, reply.seq);
      assert.equal(server.db.getLatestSyncSeq(), before);
    }
  }

  async function compact(turn: Turn) {
    const { actorId } = turn.lock;
    const snapshot = store.readActorContextSnapshot(actorId);
    trace('compact', actorId, snapshot.contextGeneration);
    const compact = {
      ...identity(turn), notes: [{ id: `note-${step}`, content: `summary-${step}` }],
      watermarkPos: snapshot.viewWatermarkPos, expectedContextGeneration: snapshot.contextGeneration,
      idempotencyKey: `compact-${step}`,
    };
    const result = await client.commitCompact(compact);
    assert.equal(result.contextGeneration, snapshot.contextGeneration + 1);
    assert.equal((await client.commitCompact(compact)).seq, result.seq);
    // A late result computed before compaction cannot acknowledge this turn.
    await assert.rejects(client.commitBoundary({
      ...identity(turn), expectedContextGeneration: snapshot.contextGeneration,
      drainInboxSeqs: turn.lock.claimedInboxSeqs,
    }), { code: 'STALE', conflictClass: 'context_generation_changed' });
    assert.equal(store.readActorContextSnapshot(actorId).contextGeneration, result.contextGeneration);
  }

  function isOpen(id: string) {
    const status = issues.get(id)?.status;
    return status === 'doing' || status === 'todo';
  }

  async function act() {
    const live = ['root', ...workers];
    const ready = live.filter(id => !held.has(id) && !turns.has(id) && server.scheduler.hasPendingInbox(id));
    const available = [...workers].filter(id => !held.has(id));
    const running = [...turns.values()].filter(turn => !turn.outcome && !terminal.has(turn.actor.id));
    const finishing = [...turns.values()].filter(turn => turn.outcome || terminal.has(turn.actor.id));
    const reporters = running.filter(turn => turn.actor.kind === 'worker' && !turn.reported && !held.has(turn.actor.id));
    const waiting = obs.waiting.all();
    const open = [...issues.keys()].filter(isOpen);
    const closed = [...issues.keys()].filter(id => !isOpen(id));

    // Weight only enabled transitions. Each choice is made from ordered
    // state and consumes exactly the same random stream on a prefix replay.
    const choices: Array<() => Promise<void>> = [];
    const offer = (weight: number, run: () => Promise<void>) => {
      for (let i = 0; i < weight; ++i) choices.push(run);
    };
    offer(7, () => ownerPost());
    if (owner.length) offer(4, async () => {
      const prior = pick(owner);
      trace('duplicate', prior.key);
      const count = interrupts.length;
      const before = server.db.getLatestSyncSeq();
      const replay: Post = await client.postInbox(prior.message);
      assert.ok(replay.deduplicated);
      assert.equal(replay.inboxSeq, prior.inboxSeq);
      // A terminal retry failure emits an extra receipt-only upsert.
      // Dedup returns the latest upsert for the same permanent inbox row.
      assert.ok(replay.syncSeq >= prior.syncSeq && replay.syncSeq <= before);
      const action = obs.sync.get(replay.syncSeq)!;
      assert.equal(action.entity_id, String(prior.inboxSeq));
      if (replay.syncSeq > prior.syncSeq) assert.ok(JSON.parse(String(action.payload)).receiptOnly);
      assert.equal(server.db.getLatestSyncSeq(), before);
      assert.equal(interrupts.length, count);
      if (drained.has(prior.inboxSeq)) coverage.add('replay-drained');
    });
    if (open.length && workers.size < 6) offer(workers.size < 3 ? 12 : 4, async () => {
      const id = `w${step}`;
      const issueId = pick(open);
      trace('delegate', id, issueId);
      checkPost(await client.request<Post>({
        op: 'actor.upsert',
        actor: { id, name: id, kind: 'worker', parentId: 'root', issueId, requireOpenIssue: true },
        delegation: { targetActorId: id, senderId: 'root', refId: issueId, kind: 'delegate',
          payload: { goal: `task-${step}`, issueId, returnRead: 'next' } },
      }));
      workers.add(id);
      const issue = issues.get(issueId)!;
      if (!issue.pending) issue.status = 'doing';
    });
    if (available.length) offer(2, async () => {
      const targetActorId = pick(available);
      trace('replace', targetActorId);
      // Ordinary keys coalesce pending updates, unlike im: and cmid:.
      const msg = { targetActorId, senderId: 'root', kind: 'message', dedupKey: `progress-${step}` };
      const old = await client.postInbox({ ...msg, payload: { body: 'old' } });
      checkPost(old);
      checkPost(await client.postInbox({ ...msg, payload: { body: 'new' } }));
      replaced++;
      assert.equal(obs.post.get(old.inboxSeq), undefined);
    });
    if (ready.length) offer(17, () => acquire(pick(ready)));
    if (running.length) {
      offer(13, () => settle(pick(running)));
      offer(3, () => compact(pick(running)));
      offer(2, crash);
      offer(2, async () => {
        const turn = pick(running);
        const id = turn.actor.id;
        trace('interrupt', id);
        const result = await client.interruptActor(id, 'inbox_interrupt');
        assert.ok(result.interrupted);
        assert.equal(result.turnId, turn.lock.turnId);
        turn.interrupt = 'inbox_interrupt';
      });
      offer(2, async () => {
        const turn = pick(running);
        trace('contend', turn.actor.id);
        const other = await client.acquireTurn(turn.actor.id, `rival-${step}`);
        assert.ok(!other.ok && other.reason === (held.has(turn.actor.id) ? 'actor_held' : 'actor_busy'));
      });
    }
    if (reporters.length) offer(10, async () => {
      const turn = pick(reporters);
      const { actorId, turnId, leaseEpoch } = identity(turn);
      const readUrgency = pick(['now', 'soon', 'next']);
      trace(`report-${readUrgency}`, actorId);
      const post = await client.postInbox({
        senderId: actorId, targetActorId: 'root', kind: 'message', readUrgency, turnId, leaseEpoch,
        payload: { body: `report-${step}`, end: true },
      });
      checkPost(post);
      assert.equal(obs.post.get(post.inboxSeq)?.read_urgency, readUrgency);
      turn.reported = true;
    });
    if (finishing.length) offer(14, async () => {
      const turn = pick(finishing);
      const { actorId, turnId, leaseEpoch } = identity(turn);
      trace('release', actorId, turnId);
      assert.ok((await client.releaseTurn(actorId, turnId, leaseEpoch, { outcome: turn.outcome ?? 'interrupted' })).released);
      turns.delete(actorId);
    });

    if (workers.size) offer(5, async () => {
      const actorId = pick([...workers]);
      const status = pick(['killed', 'exited', 'closed']);
      trace(status, actorId);
      if (status === 'killed') await client.request({ op: 'actor.kill', actorId });
      else await client.request({ op: 'actor.patch', actorId, patch: { status } });
      workers.delete(actorId);
      held.delete(actorId);
      terminal.set(actorId, status);
    });
    if (available.length) offer(3, async () => {
      const actorId = pick(available);
      trace('hold', actorId);
      await client.request({ op: 'actor.hold', actorId });
      held.add(actorId);
    });
    if (held.size) offer(5, async () => {
      const actorId = pick([...held]);
      trace('resume', actorId);
      await client.request({ op: 'actor.resume', actorId });
      held.delete(actorId);
    });
    offer(9, async () => {
      const waitKind = pick(['owner', 'until', ...(available.length ? ['agent', 'agent', 'agent'] : []),
        ...(open.length ? ['issue'] : [])] as const);
      const targetId = waitKind === 'agent' ? pick(available) : waitKind === 'issue' ? pick(open) : undefined;
      // Edges only point forward, allowing root -> worker -> worker chains.
      const actorId = waitKind === 'agent' ? pick(live.slice(0, live.indexOf(targetId!))) : pick(live);
      trace(`wait-${waitKind}`, actorId, targetId);
      const wait: WaitRegisterInput = { id: `wait-${step}`, actorId, waitKind, targetId, nextHint: `after-${step}`,
        untilAt: waitKind === 'until' ? Date.now() + 100 + rng(400) : undefined };
      const reg = await client.request<{ id: string; status: string }>({ op: 'wait.register', wait });
      assert.equal(obs.wait.get(reg.id)?.status, reg.status);
      waits.set(reg.id, wait);
    });
    if (waiting.length) offer(3, async () => {
      const waitId = String(pick(waiting).id);
      trace('cancel', waitId);
      assert.ok((await client.request<{ cancelled: boolean }>({ op: 'wait.cancel', waitId })).cancelled);
      assert.equal(obs.wait.get(waitId)?.status, 'cancelled');
      assert.ok(waits.delete(waitId));
      cascades.delete(waitId);
    });

    if (issues.size < 10) offer(open.length ? 3 : 18, async () => {
      trace('issue.create');
      const { id } = await client.createIssue({ title: `Issue ${step}`, createdBy: 'root', status: 'doing' });
      issues.set(id, { status: 'doing', pending: 0 });
    });
    if (open.length) {
      offer(3, async () => {
        const id = pick(open);
        const issue = issues.get(id)!;
        const status = issue.status === 'doing' ? 'todo' : 'doing';
        trace('issue.update', id, status);
        await client.updateIssue({ id, status, body: `revision-${step}` });
        issue.status = status;
      });
      offer(4, async () => {
        const refId = pick(open);
        trace('needs-reply', refId);
        checkPost(await client.postInbox({ senderId: 'root', targetActorId: 'user', kind: 'issue_say',
          refId, needsReply: true, payload: { body: `question-${step}` } }));
        issues.get(refId)!.pending++;
      });
      offer(4, () => ownerPost(pick(open)));
      offer(3, async () => {
        const issueId = pick(open);
        const status = pick(['done', 'cancelled']);
        trace('issue.close', issueId, status);
        await client.request({ op: 'issue.close', close: { issueId, status, closedBy: 'root', summary: 'done' } });
        issues.set(issueId, { status, pending: 0 });
      });
    }
    if (closed.length) offer(4, async () => {
      const id = pick(closed);
      trace('reopen', id);
      await client.updateIssue({ id, status: 'doing', assigneeId: 'root' });
      issues.set(id, { status: 'doing', pending: 0 });
    });
    offer(2, restart);
    await pick(choices)();
  }

  async function run() {
    await boot();
    await client.upsertActor({ id: 'root', kind: 'root', name: 'Master' });
    check(0);
    while (step < steps) {
      step++;
      const previousInboxSeq = inboxSeq;
      interrupts.length = 0;
      clock.tick(1 + rng(48));
      server.queue.flushNow();
      await act();
      check(previousInboxSeq);
    }
  }

  try {
    await run().finally(stop);
  } catch (cause) {
    throw new Error([
      `seed=${seed} step=${step}`, ...history,
      `LEAF_SIM_SEEDS=${seed} LEAF_SIM_STEPS=${Math.max(1, step)} node --test packages/kernel/test/deterministic-state-machine-sim.test.ts`,
    ].join('\n'), { cause });
  }
}

// 3 delivers a two-hop wait chain (cascade) under route-scoped owner interrupts.
// Both hex seeds previously let an old report steal a newer wait on hydration (steps 500 and 57).
const seeds = (process.env.LEAF_SIM_SEEDS ?? '4995,42,3,0x12345678,0xdecafbad').split(',').map(input => {
  const seed = Number(input);
  assert.ok(input.trim() && Number.isInteger(seed) && seed >= 0 && seed < 2 ** 32, 'Expected uint32 LEAF_SIM_SEEDS');
  return seed;
});
const steps = Number(process.env.LEAF_SIM_STEPS ?? 512);
assert.ok(Number.isSafeInteger(steps) && steps > 0, 'Expected positive LEAF_SIM_STEPS');

describe('deterministic Kernel + Runner simulation', () => {
  const coverage = new Set<string>();
  for (const seed of seeds) {
    test(`seed=${seed}, steps=${steps}`, async t => simulate(t, seed, steps, coverage));
  }
  if (!process.env.LEAF_SIM_SEEDS && !process.env.LEAF_SIM_STEPS) {
    test('default seeds cover all simulation ops', () => {
      for (const op of [
        'concurrent', 'restart-running', 'disconnect', 'timeout', 'failure', 'preempt', 'immediate', 'step_boundary',
        'delegate', 'report-now', 'report-soon', 'report-next', 'hold', 'resume', 'killed', 'closed', 'exited',
        'worker-failed', 'cancel-terminal', 'contend', 'replace', 'success',
        'compact', 'fired-agent', 'fired-issue', 'fired-until', 'fired-owner', 'cascade', 'cancel', 'replay-drained',
        'issue.create', 'issue.update', 'needs-reply', 'issue.reply', 'issue.close', 'reopen',
      ]) assert.ok(coverage.has(op), `default seeds missed ${op}`);
    });
  }
});
