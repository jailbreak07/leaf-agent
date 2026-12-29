import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe, it, test, type TestContext } from 'node:test';
import {
  queryActorContextWatermark,
  queryActorPostCompactMetricsLight,
} from '../../store/src/index.ts';
import { snapshotWorkerTelemetry } from '../src/harness-inbox-format.ts';
import { findPriorAgySession, findPriorDelegateSession } from '../src/harness-session-continuity.ts';
import { runTurnLoop } from '../src/index.ts';
import {
  clearLiveActorContextTelemetry,
  flushLiveActorContextTelemetry,
  readLiveActorContextTelemetry,
  recordLiveActorContextTelemetry,
  resetLiveActorContextTelemetryMemoryForTests,
  resolveLiveTelemetrySidecarDir,
  resolveLiveTelemetrySidecarFilename,
} from '../src/live-context-telemetry.ts';
import {
  MAX_EMITTED_COMPACT_HINT_ENTRIES,
  clearEmittedCompactHints,
  consumeOneShotCompactHint,
  getEmittedCompactHintEntryCount,
  hasEmittedCompactHint,
} from '../src/pi-core/compact.ts';
import { waitFor } from './helpers/async.ts';
import { createKernelWithClient, createTestKernel, createTestStore } from './helpers/kernel.ts';
import { makeIsolatedEnv, withTmpDir } from './helpers/tmp.ts';

const actorId = 'agent1';
const opts = { compactAtTokens: 200_000, env: {} };

function emitCompactHint65(scopeKey: string): void {
  consumeOneShotCompactHint({
    scopeKey,
    compactBoundary: 'genesis',
    currentTokens: 70_000,
    compactAtTokens: 100_000,
  });
}

function postCompact(t: TestContext) {
  const { db, store, cleanup } = createTestStore('leaf-watermark-cli-');
  t.after(() => {
    resetLiveActorContextTelemetryMemoryForTests();
    cleanup();
  });
  db.raw.exec(`
    INSERT INTO actors (id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', 1);
    INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta)
      VALUES ('cmp', 'agent1', 'system', 'compact', 1, '{}');
    INSERT INTO view_entries (actor_id, entry_id, entry_kind, position, active, token_count, created_at, updated_at)
      VALUES ('agent1', 'cmp', 'compact', 1, 1, 20, 1, 1);
  `);
  // Confirmed preemption persists the assistant message without an active assistant view entry.
  const insert = db.raw.prepare(`INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, created_at, meta)
    VALUES (?, 'agent1', ?, 'assistant', ?, ?, ?)`);
  let seq = 1;
  function append(turn: string, meta: Record<string, unknown>, kind = 'delegate') {
    insert.run(
      'msg-' + turn,
      turn,
      kind,
      ++seq,
      JSON.stringify({
        sessionCompactBoundary: 'cmp',
        sessionCompactSeq: 1,
        contextWindowTokens: 200_000,
        ...meta,
      }),
    );
  }
  return { store, append };
}

test('delegate resumes at 172k after a follow-up interrupts the second turn at 18k → 172k', (t) => {
  const { store, append } = postCompact(t);
  const session = { delegateProvider: 'claude', externalSessionId: 'claude-sess-post-compact-1' };
  append('first', { ...session, contextTokens: 18_000 });
  append('second', { ...session, aborted: true, errorCode: 'user_input_interrupt', contextTokens: 172_000 });

  const prior = findPriorDelegateSession(store, actorId, 'claude');
  assert.equal(prior?.sessionId, session.externalSessionId);
  assert.equal(prior.lastInputTokens, 172_000);
  const wm = queryActorContextWatermark(store.db, actorId, 200_000);
  assert.equal(wm.contextWindowTokens, prior.lastInputTokens);
  assert.equal(wm.latestPostCompactSessionId, prior.sessionId);
  assert.equal(wm.compactAtTokens, 157_232);
  assert.equal(queryActorPostCompactMetricsLight(store.db, actorId).latestCommittedTurnId, 'second');
  // A delayed live sample from the very same turn cannot overwrite its final reading.
  recordLiveActorContextTelemetry({
    actorId,
    dbPath: store.dbPath,
    compactBoundary: 'cmp',
    turnId: 'second',
    contextTokens: 120_000,
  });
  assert.equal(snapshotWorkerTelemetry(actorId, store, opts).ctx, '172k/157k');
});

test('interrupted first agy turn is resumable at 168k immediately after compact', (t) => {
  const { store, append } = postCompact(t);
  const sid = 'agy-sess-heavy-168k';
  append(
    'first',
    {
      agySessionId: sid,
      aborted: true,
      errorCode: 'user_input_interrupt',
      contextTokens: 168_000,
    },
    'assistant',
  );
  const prior = findPriorAgySession(store, actorId, 'agy');
  assert.equal(prior?.sessionId, sid);
  assert.equal(prior.lastInputTokens, 168_000);
  const wm = queryActorContextWatermark(store.db, actorId, 200_000);
  assert.equal(wm.contextWindowTokens, prior.lastInputTokens);
  assert.equal(wm.isFreshPostCompactSession, false);
  assert.equal(wm.latestPostCompactSessionId, sid);
  assert.equal(snapshotWorkerTelemetry(actorId, store, opts).ctx, '168k/157k');
});

test('a kernel follow-up interrupts turn two and turn three resumes the measured CLI session', async (t) => {
  const { client, store, dbPath, tracesDir, sockPath, workDir, dir, cleanup } =
    await createTestKernel('leaf-watermark-turns-');
  t.after(async () => {
    resetLiveActorContextTelemetryMemoryForTests();
    await cleanup();
  });
  const sid = 'agy-follow-up-sess-1';
  await client.upsertActor({
    id: actorId,
    kind: 'root',
    name: 'Master',
    status: 'idle',
    workDir,
    budgetCents: 100_000,
    model: 'agy/gemini-4-neon',
  });
  await client.commitCompact({ actorId, notes: [{ id: 'cmp', content: 'handoff', sources: [] }] });
  const post = (text: string) =>
    client.postInbox({
      targetActorId: actorId,
      senderId: 'user',
      kind: 'user_message',
      payload: { text },
    });
  const resumed: boolean[] = [];
  for (const turn of [1, 2, 3]) {
    if (turn < 3) await post('turn ' + turn);
    const contextTokens = turn === 1 ? 18_000 : 172_000;
    const result = await runTurnLoop({
      dbPath,
      tracesDir,
      socketPath: sockPath,
      actorId,
      sessionId: 'turn-' + turn,
      runtimeMode: 'agy-cli',
      env: makeIsolatedEnv(dir),
      agyCliExecutor: async (req) => {
        resumed.push(req.args.includes(sid));
        req.onEvent({ type: 'session', sessionId: sid, ts: Date.now() });
        req.onEvent({
          type: 'usage',
          scope: 'step',
          ts: Date.now(),
          usage: { inputTokens: contextTokens, outputTokens: 100, contextTokens, usageKind: 'step' },
        });
        if (turn === 2) {
          req.onEvent({ type: 'text_delta', text: 'in progress', ts: Date.now() });
          await post('follow-up');
          await waitFor(() => req.signal?.aborted === true, 5_000, 'user input interrupt');
          return { exitCode: null, signal: 'SIGTERM', aborted: true, timedOut: false, stderr: '', durationMs: 20 };
        }
        req.onEvent({ type: 'result', sessionId: sid, text: 'done', ts: Date.now() });
        return { exitCode: 0, signal: null, aborted: false, timedOut: false, stderr: '', durationMs: 20 };
      },
    });
    if (turn === 2) {
      assert.equal(result.reason, 'user_input_interrupt');
      const message = store.messages.listByActor(actorId).findLast((m) => m.role === 'assistant');
      assert.equal(message?.meta?.errorCode, 'user_abort');
      assert.equal(snapshotWorkerTelemetry(actorId, store, opts).ctx, '172k/200k');
    } else {
      assert.equal(result.status, 'completed');
    }
    assert.equal(findPriorAgySession(store, actorId, 'agy')?.lastInputTokens, contextTokens);
    assert.equal(queryActorContextWatermark(store.db, actorId, opts).contextWindowTokens, contextTokens);
  }
  assert.deepEqual(resumed, [false, true, true]);
});

test('user_abort accepts measured usage only for a valid CLI session and ignores failed noise', (t) => {
  const { store, append } = postCompact(t);
  const session = { conversationId: 's', delegateProvider: 'codex', aborted: true, errorCode: 'user_abort' };
  append('measured', { ...session, usage: { contextTokens: 81_000 }, preemptedUnaddressedSeqs: [12] });
  assert.equal(findPriorDelegateSession(store, actorId, 'codex')?.lastInputTokens, 81_000);
  append('missing', session);
  append('zero', { ...session, contextTokens: 0 });
  append('crash', { failed: true, contextTokens: 123_000 });
  append('no-cli', { aborted: true, sessionId: 'api-only', contextTokens: 124_000 });
  append('blank', { aborted: true, externalSessionId: ' \t\n ', contextTokens: 124_100 });
  append('failed', { ...session, failed: true, contextTokens: 124_200 });
  append('timeout', { ...session, timedOut: true, contextTokens: 124_300 });
  append('retry', { ...session, turnRetry: { attempt: 1 }, contextTokens: 124_400 });
  append('fatal', { ...session, accountFatal: { reason: 'fatal' }, contextTokens: 124_500 });
  assert.equal(findPriorDelegateSession(store, actorId, 'codex')?.lastInputTokens, 81_000);
  append('stale-seq', { ...session, sessionCompactSeq: 0, contextTokens: 125_000 });
  append('stale-id', { ...session, sessionCompactBoundary: 'old', contextTokens: 126_000 });
  append('conflict', { ...session, staleContextConflict: true, contextTokens: 127_000 });
  const light = queryActorPostCompactMetricsLight(store.db, actorId);
  assert.equal(light.contextWindowTokens, 81_000);
  assert.equal(light.latestCommittedTurnId, 'measured');
  assert.equal(light.latestPostCompactSessionId, 's');
});

test('a new session without a measurement cannot inherit tokens from another session', (t) => {
  const { store, append } = postCompact(t);
  append('old', { delegateProvider: 'claude', externalSessionId: 'old', contextTokens: 168_000 });
  append('new', { delegateProvider: 'claude', externalSessionId: 'new' });
  const prior = findPriorDelegateSession(store, actorId, 'claude');
  assert.equal(prior?.sessionId, 'new');
  assert.equal(prior.lastInputTokens, 0);
  const light = queryActorPostCompactMetricsLight(store.db, actorId);
  assert.equal(light.latestPostCompactSessionId, 'new');
  assert.equal(light.contextWindowTokens, null);
  assert.equal(snapshotWorkerTelemetry(actorId, store, opts).ctx, 'unknown/157k');
});

test('history.reset invalidates the old genesis sidecar, memory and legacy unscoped telemetry', async (t) => {
  const { db, dbPath, dir, store, workDir, kClient, cleanup } = await createKernelWithClient('leaf-watermark-reset-', {
    disableTimers: true,
  });
  t.after(async () => {
    resetLiveActorContextTelemetryMemoryForTests();
    await cleanup();
  });
  db.raw
    .prepare(`INSERT INTO actors (id, kind, name, status, work_dir, updated_at)
    VALUES ('agent1', 'root', 'Master', 'idle', ?, 1)`)
    .run(workDir);
  db.raw.exec(`INSERT INTO messages_meta (id, actor_id, role, kind, created_at, meta)
    VALUES ('old', 'agent1', 'user', 'user', 1, '{}')`);
  const epoch = () => store.db.prepare("SELECT val FROM kernel_meta WHERE key = 'db_epoch'").get()!.val;
  const before = epoch();
  assert.ok(before);
  const file = path.join(resolveLiveTelemetrySidecarDir(dbPath)!, resolveLiveTelemetrySidecarFilename(actorId));
  recordLiveActorContextTelemetry({
    actorId,
    dbPath,
    compactBoundary: 'genesis',
    turnId: 'before',
    contextTokens: 178_500,
    contextWindowTokens: 200_000,
  });
  await flushLiveActorContextTelemetry();
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  resetLiveActorContextTelemetryMemoryForTests();
  assert.equal(snapshotWorkerTelemetry(actorId, store, opts).ctx, '179k/157k');
  await kClient.request({
    op: 'history.reset',
    target: { workspace: dbPath, confirm: true, uploadsDir: path.join(dir, 'uploads'), attachmentsDir: path.join(dir, 'attachments') },
  });
  assert.notEqual(epoch(), before);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS c FROM messages_meta').get()!.c, 0);
  assert.equal(readLiveActorContextTelemetry(actorId, dbPath, { readDisk: false }), null);
  resetLiveActorContextTelemetryMemoryForTests();
  assert.equal(queryActorContextWatermark(store.db, actorId).contextWindowTokens, null);
  assert.equal(snapshotWorkerTelemetry(actorId, store, opts).ctx, 'unknown/200k');
  await flushLiveActorContextTelemetry();
  assert.equal(fs.existsSync(file), false);
  assert.equal(old.dbEpoch, before);

  delete old.dbEpoch;
  fs.writeFileSync(file, JSON.stringify(old));
  assert.equal(snapshotWorkerTelemetry(actorId, store, opts).ctx, 'unknown/200k');
  await flushLiveActorContextTelemetry();
  assert.equal(fs.existsSync(file), false);

  // A reader can still see the old file while the new turn's write is in flight.
  fs.writeFileSync(file, JSON.stringify({ ...old, dbEpoch: before }));
  recordLiveActorContextTelemetry({ actorId, dbPath, turnId: 'after', contextTokens: 12_000 });
  const writing = flushLiveActorContextTelemetry();
  assert.equal(snapshotWorkerTelemetry(actorId, store, opts).ctx, '12k/200k');
  await writing;
  resetLiveActorContextTelemetryMemoryForTests();
  assert.equal(snapshotWorkerTelemetry(actorId, store, opts).ctx, '12k/200k');
});

test('deferred eviction leaves a replacement sidecar from the new epoch intact', async (t) => {
  const { db, dbPath, cleanup } = createTestStore('leaf-watermark-replace-');
  t.after(() => {
    resetLiveActorContextTelemetryMemoryForTests();
    cleanup();
  });
  const sample = { actorId, dbPath, turnId: 't', contextTokens: 178_500 };
  recordLiveActorContextTelemetry(sample);
  recordLiveActorContextTelemetry(sample);
  await flushLiveActorContextTelemetry();
  const file = path.join(resolveLiveTelemetrySidecarDir(dbPath)!, resolveLiveTelemetrySidecarFilename(actorId));
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  db.raw.exec("UPDATE kernel_meta SET val = 'new-epoch' WHERE key = 'db_epoch'");
  assert.equal(readLiveActorContextTelemetry(actorId, dbPath), null);
  // Simulate a second writer publishing before the queued unlink runs. Even
  // identical turn IDs and timestamps cannot justify deleting the new sample.
  fs.writeFileSync(file, JSON.stringify({ ...old, dbEpoch: 'new-epoch', contextTokens: 7_000 }));
  await flushLiveActorContextTelemetry();
  resetLiveActorContextTelemetryMemoryForTests();
  assert.equal(readLiveActorContextTelemetry(actorId, dbPath)?.contextTokens, 7_000);
});

describe('live-context-telemetry async coalescing and compact hint LRU bounds', () => {
  it('coalesces high-frequency live-context-telemetry updates in memory with zero sync disk writes/reads and flushes asynchronously', async () => {
    resetLiveActorContextTelemetryMemoryForTests();
    await withTmpDir('leaf-telemetry-coalesce-', async (tmp) => {
      const dbPath = path.join(tmp, 'state.db');
      await fsp.writeFile(dbPath, '', 'utf8');

      let syncWrites = 0;
      let syncRenames = 0;
      let syncReads = 0;
      let syncUnlinks = 0;
      const origWriteSync = fs.writeFileSync;
      const origRenameSync = fs.renameSync;
      const origReadSync = fs.readFileSync;
      const origUnlinkSync = fs.unlinkSync;

      fs.writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
        if (String(args[0]).includes('live-context-telemetry')) syncWrites += 1;
        return origWriteSync(...args);
      }) as typeof fs.writeFileSync;
      fs.renameSync = ((...args: Parameters<typeof fs.renameSync>) => {
        if (String(args[0]).includes('live-context-telemetry')) syncRenames += 1;
        return origRenameSync(...args);
      }) as typeof fs.renameSync;
      fs.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
        if (String(args[0]).includes('live-context-telemetry')) syncReads += 1;
        return origReadSync(...args);
      }) as typeof fs.readFileSync;
      fs.unlinkSync = ((...args: Parameters<typeof fs.unlinkSync>) => {
        if (String(args[0]).includes('live-context-telemetry')) syncUnlinks += 1;
        return origUnlinkSync(...args);
      }) as typeof fs.unlinkSync;

      try {
        const now = Date.now();
        for (let w = 0; w < 20; w += 1) {
          const workerActorId = `del-worker-${w}`;
          for (let step = 1; step <= 15; step += 1) {
            recordLiveActorContextTelemetry({
              actorId: workerActorId,
              dbPath,
              contextTokens: step * 10_000,
              contextWindowTokens: 400_000,
              compactBoundary: 'genesis',
              turnId: `turn-${w}-1`,
              nowMs: now + step,
              env: {},
            });
          }
          const latest = readLiveActorContextTelemetry(workerActorId, dbPath, { nowMs: now + 20, env: {} });
          assert.equal(latest?.contextTokens, 150_000);
        }

        // Stale-turn clear must be ignored purely via monotonic in-memory state (0 readFileSync)
        clearLiveActorContextTelemetry({ actorId: 'del-worker-0', dbPath, turnId: 'stale-turn-id', env: {} });
        assert.equal(
          readLiveActorContextTelemetry('del-worker-0', dbPath, { nowMs: now + 25, env: {} })?.contextTokens,
          150_000,
        );

        assert.equal(syncWrites, 0, 'recordLiveActorContextTelemetry must perform 0 sync writeFileSync calls');
        assert.equal(syncRenames, 0, 'recordLiveActorContextTelemetry must perform 0 sync renameSync calls');
        assert.equal(syncReads, 0, 'same-process read/clear must perform 0 sync readFileSync calls');
        assert.equal(syncUnlinks, 0, 'clearLiveActorContextTelemetry must perform 0 sync unlinkSync calls');

        // Flush coalesced sidecars asynchronously to disk
        await flushLiveActorContextTelemetry();
        assert.equal(syncWrites, 0);
        assert.equal(syncRenames, 0);

        // Clearing active turn immediately hides on-disk sidecar before async unlink completes, and unlinks on flush
        clearLiveActorContextTelemetry({ actorId: 'del-worker-0', dbPath, turnId: 'turn-0-1', env: {} });
        assert.equal(syncReads, 0, 'clear must use monotonic generation instead of readFileSync');
        assert.equal(syncUnlinks, 0, 'clear must queue async unlink instead of unlinkSync');
        assert.equal(
          readLiveActorContextTelemetry('del-worker-0', dbPath, { nowMs: now + 30, env: {} }),
          null,
          'pending async unlink must mask stale disk sidecar immediately',
        );

        await flushLiveActorContextTelemetry();
        resetLiveActorContextTelemetryMemoryForTests();
        assert.equal(readLiveActorContextTelemetry('del-worker-0', dbPath, { nowMs: now + 35, env: {} }), null);
        assert.equal(
          readLiveActorContextTelemetry('del-worker-1', dbPath, { nowMs: now + 35, env: {} })?.contextTokens,
          150_000,
        );
      } finally {
        fs.writeFileSync = origWriteSync;
        fs.renameSync = origRenameSync;
        fs.readFileSync = origReadSync;
        fs.unlinkSync = origUnlinkSync;
        resetLiveActorContextTelemetryMemoryForTests();
      }
    });
  });

  it('emittedCompactHintsByActor enforces MAX_ENTRIES = 4096 LRU cap and clears scoped keys by actorId', () => {
    clearEmittedCompactHints();
    assert.equal(MAX_EMITTED_COMPACT_HINT_ENTRIES, 4096);
    for (let i = 0; i < MAX_EMITTED_COMPACT_HINT_ENTRIES; i += 1) {
      emitCompactHint65(`/tmp/db::actor-${i}`);
    }
    assert.equal(getEmittedCompactHintEntryCount(), 4096);

    // Touch actor-0 via hasEmittedCompactHint so LRU refreshes it ahead of actor-1..actor-64
    assert.equal(hasEmittedCompactHint('/tmp/db::actor-0', 'genesis', 'hint_65'), true);

    for (let extra = 0; extra < 64; extra += 1) {
      emitCompactHint65(`/tmp/db::actor-overflow-${extra}`);
    }
    assert.equal(getEmittedCompactHintEntryCount(), 4096);
    assert.equal(hasEmittedCompactHint('/tmp/db::actor-0', 'genesis', 'hint_65'), true, 'LRU-refreshed actor-0 must survive eviction');
    assert.equal(hasEmittedCompactHint('/tmp/db::actor-1', 'genesis', 'hint_65'), false, 'oldest untouched actor-1 must be evicted');
    assert.equal(hasEmittedCompactHint('/tmp/db::actor-64', 'genesis', 'hint_65'), false, 'actor-64 must be evicted');
    assert.equal(hasEmittedCompactHint('/tmp/db::actor-65', 'genesis', 'hint_65'), true, 'actor-65 must remain');

    // Scoped cleanup by bare actorId clears both exact and `${dbPath}::${actorId}` entries
    emitCompactHint65('del-cleanup-target');
    emitCompactHint65('/tmp/isolated-a/state.db::del-cleanup-target');
    emitCompactHint65('/tmp/isolated-b/state.db::del-cleanup-target');
    clearEmittedCompactHints('del-cleanup-target');
    assert.equal(hasEmittedCompactHint('del-cleanup-target', 'genesis', 'hint_65'), false);
    assert.equal(hasEmittedCompactHint('/tmp/isolated-a/state.db::del-cleanup-target', 'genesis', 'hint_65'), false);
    assert.equal(hasEmittedCompactHint('/tmp/isolated-b/state.db::del-cleanup-target', 'genesis', 'hint_65'), false);
    clearEmittedCompactHints();
  });
});
