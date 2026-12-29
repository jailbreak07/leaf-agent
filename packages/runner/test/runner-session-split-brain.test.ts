import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import {
  createHarnessDriverRegistry,
  type DriverInstallation,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessOpenOptions,
  type HarnessSessionSpi,
  type RawRecord as RuntimeRecord,
} from '../../harness/src/index.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { BoundaryClient, LiveEventPublisher } from '../src/boundary-client.ts';
import { runAgyCliTurn, runDelegateTurn } from '../src/harness-turn-runner.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import {
  readPersistedSessionWatermark,
  verifyActiveTurnAttemptOwnership,
} from '../src/session-watermark.ts';
import { ReadOnlyLocalStore } from '../src/store-ro.ts';
import { PersistentWorkerLifecycleManager } from '../src/worker-lifecycle.ts';
import { evaluateHandleCompatibility } from '../src/worker-lifecycle-state.ts';
import type { DelegateExecutionRequest, DelegateExecutionResult, DelegateExecutor } from '../src/harness-turn-helpers.ts';

import { makeMockHandle as makeMockHandleBase } from './helpers/drivers.ts';

function createDualRunnerDiskDriver(sharedSessionId: string): {
  driver: HarnessDriver;
  diskHistoryBySid: Map<string, string[]>;
  handleEvents: Array<{
    turnLabel: string;
    openIndex: number;
    resumedFromSid: string | undefined;
    reusedWarmProcess: boolean;
    sawHistoryBeforeTurn: string[];
    historyAfterTurn: string[];
  }>;
  disposedOpenIndices: Set<number>;
  getOpenCount: () => number;
} {
  const diskHistoryBySid = new Map<string, string[]>();
  const handleEvents: Array<{
    turnLabel: string;
    openIndex: number;
    resumedFromSid: string | undefined;
    reusedWarmProcess: boolean;
    sawHistoryBeforeTurn: string[];
    historyAfterTurn: string[];
  }> = [];
  const disposedOpenIndices = new Set<number>();
  let openCount = 0;

  const caps: HarnessCapabilities = {
    transport: 'in-process',
    supportsPersistentSession: true,
    supportsResume: true,
    supportsSteer: 'none',
    supportsFork: false,
    supportsInteractiveApprovals: false,
    supportsUserQuestions: false,
    supportsArtifacts: false,
    attribution: 'none',
    queue: { durable: false },
    refusedOptions: {},
    supportsNativeSandbox: false,
    resumeSemantics: { model: 'next_turn', cwdEnforced: true },
  };

  const driver: HarnessDriver = {
    id: 'agy-stream-json',
    transport: 'stdio',
    continuationKey: 'agy',
    matchesModel: () => true,
    normalizeModel: (m) => m.replace(/^[a-z0-9_-]+\//i, ''),
    async probe(): Promise<DriverInstallation> {
      return { driverId: 'agy-stream-json', transport: 'stdio', available: true, binPath: '/mock/agy' };
    },
    capabilities: () => caps,
    async open(openOpts: HarnessOpenOptions): Promise<HarnessSessionSpi> {
      openCount += 1;
      const myOpenIndex = openCount;
      const resumedFromSid = openOpts.sessionId;
      // Each OS child process loads its in-memory history ONCE at `open()` from shared disk.
      // If a stale child process is ever reused after another runner advanced disk, its in-memory
      // history will be stale and would overwrite `diskHistoryBySid` (reproducing multi-runner split-brain).
      const inMemoryHistory: string[] = resumedFromSid
        ? [...(diskHistoryBySid.get(resumedFromSid) ?? [])]
        : [];
      let turnsOnThisProcess = 0;
      let seq = 0;
      let disposed = false;
      const listeners = new Set<(rec: RuntimeRecord) => void>();
      const emit = (rec: RuntimeRecord) => {
        for (const fn of listeners) fn(rec);
      };
      const nextSeq = () => ++seq;

      return {
        driverId: 'agy-stream-json',
        capabilities: caps,
        get externalSessionId() {
          return sharedSessionId;
        },
        get pid() {
          return 50_000 + myOpenIndex;
        },
        setInteractionHandler() {},
        setTurnEnv() {},
        records: () => [],
        subscribeRaw(fn: (rec: RuntimeRecord) => void) {
          listeners.add(fn);
          return () => {
            listeners.delete(fn);
          };
        },
        queue: async ({ inputId }) => ({ ok: false, requestId: inputId }),
        async prompt(input) {
          turnsOnThisProcess += 1;
          const labelMatch = input.text.match(/TURN_MARKER:([A-Z0-9_-]+)/);
          const turnLabel = labelMatch?.[1] ?? `TURN_${myOpenIndex}_${turnsOnThisProcess}`;
          const sawBefore = [...inMemoryHistory];
          inMemoryHistory.push(turnLabel);
          // Flush child process's in-memory timeline to shared disk session store.
          diskHistoryBySid.set(sharedSessionId, [...inMemoryHistory]);
          handleEvents.push({
            turnLabel,
            openIndex: myOpenIndex,
            resumedFromSid,
            reusedWarmProcess: turnsOnThisProcess > 1,
            sawHistoryBeforeTurn: sawBefore,
            historyAfterTurn: [...inMemoryHistory],
          });
          setImmediate(() => {
            emit({
              kind: 'frame',
              sessionId: 'agent1',
              agentPath: [],
              seq: nextSeq(),
              receivedAt: Date.now(),
              frameType: 'agy/init',
              native: {},
              events: [
                {
                  type: 'session_opened',
                  externalSessionId: sharedSessionId,
                  resumed: Boolean(resumedFromSid),
                },
              ],
            });
            emit({
              kind: 'frame',
              sessionId: 'agent1',
              agentPath: [],
              seq: nextSeq(),
              receivedAt: Date.now(),
              frameType: 'agy/result',
              native: {},
              events: [
                {
                  type: 'turn_ended',
                  outcome: 'completed',
                  finalText: `ack:${turnLabel}|hist=${inMemoryHistory.join(',')}`,
                },
              ],
            });
          });
          return { ok: true, requestId: input.inputId };
        },
        async abort() {
          return { ok: true, requestId: 'control' };
        },
        async dispose() {
          if (!disposed) {
            disposed = true;
            disposedOpenIndices.add(myOpenIndex);
          }
        },
      };
    },
  };

  return {
    driver,
    diskHistoryBySid,
    handleEvents,
    disposedOpenIndices,
    getOpenCount: () => openCount,
  };
}

describe('Multi-Runner resident warm-session split-brain guard', () => {
  it('evaluateHandleCompatibility and beginTurn recycle stale warm handle while preserving resumeSessionId', async () => {
    const mock = makeMockHandleBase({
      driverId: 'agy-stream-json',
      continuationKey: 'agy',
      runtimeId: null,
      worktreeRoot: '/tmp/wt',
      sessionId: 'sid-shared',
      model: 'gemini-3-pro',
      effort: 'medium',
      compactBoundary: 'genesis',
      compactSeq: 0,
      pid: 1001,
      session: {},
    });
    const mockHandle = { ...mock.handle, supportsPerTurnEnv: true };

    // Direct compatibility checks
    assert.equal(
      evaluateHandleCompatibility(
        mockHandle,
        'sid-shared',
        {
          turnId: 't2',
          driverId: 'agy-stream-json',
          continuationKey: 'agy',
          runtimeId: null,
          worktreeRoot: '/tmp/wt',
          resumeSessionId: 'sid-shared',
          model: 'gemini-3-pro',
          effort: 'medium',
          compactBoundary: 'genesis',
          compactSeq: 0,
          persistedSessionWatermark: 'v1|e=10|m=1:msg1:t1',
        },
        1000,
        60_000,
        'v1|e=10|m=1:msg1:t1',
      ),
      'compatible',
    );
    assert.equal(
      evaluateHandleCompatibility(
        mock.handle,
        'sid-shared',
        {
          turnId: 't3',
          driverId: 'agy-stream-json',
          continuationKey: 'agy',
          runtimeId: null,
          worktreeRoot: '/tmp/wt',
          resumeSessionId: 'sid-shared',
          model: 'gemini-3-pro',
          effort: 'medium',
          compactBoundary: 'genesis',
          compactSeq: 0,
          persistedSessionWatermark: 'v1|e=11|m=2:msg2:t2',
        },
        1000,
        60_000,
        'v1|e=10|m=1:msg1:t1',
      ),
      'session_watermark_stale',
    );
    // Incompatible config still takes precedence over session_watermark_stale
    assert.equal(
      evaluateHandleCompatibility(
        mock.handle,
        'sid-shared',
        {
          turnId: 't3',
          driverId: 'agy-stream-json',
          continuationKey: 'agy',
          runtimeId: null,
          worktreeRoot: '/tmp/wt',
          resumeSessionId: 'sid-shared',
          model: 'gemini-3-pro',
          effort: 'high',
          compactBoundary: 'genesis',
          compactSeq: 0,
          persistedSessionWatermark: 'v1|e=11|m=2:msg2:t2',
        },
        1000,
        60_000,
        'v1|e=10|m=1:msg1:t1',
      ),
      'incompatible',
    );

    // Lifecycle manager end-to-end state transitions
    const wl = new PersistentWorkerLifecycleManager();
    wl.beginTurn('agent1', {
      turnId: 't1',
      leaseEpoch: 10,
      driverId: 'agy-stream-json',
      continuationKey: 'agy',
      runtimeId: null,
      worktreeRoot: '/tmp/wt',
      resumeSessionId: 'sid-shared',
      model: 'gemini-3-pro',
      effort: 'medium',
      compactBoundary: 'genesis',
      compactSeq: 0,
      persistedSessionWatermark: 'v1|e=9|m=0',
    });
    await wl.onTurnEnd('agent1', {
      turnId: 't1',
      leaseEpoch: 10,
      sessionId: 'sid-shared',
      sessionHandle: mockHandle,
      processExited: false,
      persistedSessionWatermark: 'v1|e=9|m=0',
    });
    // Stale turn cannot clobber watermark
    assert.equal(
      wl.recordCommittedSessionWatermark('agent1', {
        turnId: 't0-stale',
        leaseEpoch: 9,
        watermark: 'v1|e=9|m=stale',
      }),
      false,
    );
    // Matching turn records post-commit watermark
    assert.equal(
      wl.recordCommittedSessionWatermark('agent1', {
        turnId: 't1',
        leaseEpoch: 10,
        watermark: 'v1|e=10|m=1:msg1:t1',
      }),
      true,
    );

    // Same watermark -> warm reuse succeeds
    const bSame = wl.beginTurn('agent1', {
      turnId: 't2',
      leaseEpoch: 11,
      driverId: 'agy-stream-json',
      continuationKey: 'agy',
      runtimeId: null,
      worktreeRoot: '/tmp/wt',
      resumeSessionId: 'sid-shared',
      model: 'gemini-3-pro',
      effort: 'medium',
      compactBoundary: 'genesis',
      compactSeq: 0,
      persistedSessionWatermark: 'v1|e=10|m=1:msg1:t1',
    });
    assert.equal(bSame.reusedWarmSession, true);
    assert.equal(bSame.reusedLiveProcess, true);
    assert.equal(bSame.recycledReason, null);
    assert.equal(mock.getCloseCalls(), 0);
    await wl.onTurnEnd('agent1', {
      turnId: 't2',
      leaseEpoch: 11,
      sessionId: 'sid-shared',
      sessionHandle: mockHandle,
      processExited: false,
      persistedSessionWatermark: 'v1|e=10|m=1:msg1:t1',
    });
    assert.equal(
      wl.recordCommittedSessionWatermark('agent1', {
        turnId: 't2',
        leaseEpoch: 11,
        watermark: 'v1|e=11|m=2:msg2:t2',
      }),
      true,
    );

    // Another runner advanced SQLite to e=12 / msg3 -> MUST discard stale handle & preserve resumeSessionId
    const bStale = wl.beginTurn('agent1', {
      turnId: 't4',
      leaseEpoch: 13,
      driverId: 'agy-stream-json',
      continuationKey: 'agy',
      runtimeId: null,
      worktreeRoot: '/tmp/wt',
      resumeSessionId: 'sid-shared',
      model: 'gemini-3-pro',
      effort: 'medium',
      compactBoundary: 'genesis',
      compactSeq: 0,
      persistedSessionWatermark: 'v1|e=12|m=3:msg3:t3',
    });
    assert.equal(bStale.reusedWarmSession, false);
    assert.equal(bStale.reusedLiveProcess, false);
    assert.equal(bStale.resumedContextSession, true);
    assert.equal(bStale.sessionHandle, null);
    assert.equal(bStale.resumeSessionId, 'sid-shared');
    assert.equal(bStale.recycledReason, 'session_watermark_stale');
    assert.equal(mock.getCloseCalls(), 1);
  });

  it('dual Runners alternating turns on the same agySessionId never reuse stale warm handles and never lose history', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r81-dual-runner-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const tracesDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    await kClient.connect();
    const client = new BoundaryClient(sockPath);
    await client.connect();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    // Two independent runner process memory pools competing for the same actorId & agySessionId
    const runner1Lifecycle = new PersistentWorkerLifecycleManager();
    const runner2Lifecycle = new PersistentWorkerLifecycleManager();

    const sharedSessionId = 'agy-sess-r81-shared';
    const scripted = createDualRunnerDiskDriver(sharedSessionId);
    const registry = createHarnessDriverRegistry({
      includeBuiltins: false,
      defaultDriverId: 'agy-stream-json',
      drivers: [{ driver: scripted.driver, aliases: ['agy', 'agy-cli'] }],
    });

    let committedSeq = 0;
    const runTurnOn = async (
      runnerLifecycle: PersistentWorkerLifecycleManager,
      turnId: string,
      marker: string,
    ) => {
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user',
          payload: { text: `TURN_MARKER:${marker}` },
        },
      });
      const acq = await client.acquireTurn('agent1', turnId);
      assert.equal(acq.ok, true, `acquireTurn failed for ${turnId}`);
      const leaseEpoch = acq.ok ? acq.leaseEpoch : undefined;
      try {
        const res = await runAgyCliTurn({
          actor: store.actors.get('agent1')!,
          peekedInbox: store.inbox.peek('agent1'),
          store,
          client,
          tracesDir,
          sessionId: `sess-${turnId}`,
          turnId,
          leaseEpoch,
          reserveCents: 10,
          committedSeq,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: new LiveEventPublisher(client, 'agent1', turnId),
          harnessRegistry: registry,
          workerLifecycle: runnerLifecycle,
          env: { LEAF_AGY_EFFORT: 'medium' },
        });
        committedSeq = res.committedSeq;
        assert.equal(res.status, 'completed', `turn ${turnId} status=${res.status} reason=${res.reason}`);
        assert.equal(res.externalSessionId, sharedSessionId);
        return { res, leaseEpoch };
      } finally {
        await client.releaseTurn('agent1', turnId, leaseEpoch);
      }
    };

    try {
      await client.upsertActor({
        id: 'agent1',
        kind: 'root',
        name: 'Master',
        parentId: null,
        projectId: null,
        model: 'agy/gemini-3-pro',
        status: 'idle',
        budgetCents: 1000,
        workDir: tmpDir,
      });

      // Turn 1 on Runner 1 -> spawns handle #1 (cold start)
      await runTurnOn(runner1Lifecycle, 't-r81-1', 'T1');
      assert.equal(scripted.getOpenCount(), 1);
      assert.deepEqual(scripted.handleEvents[0]!.historyAfterTurn, ['T1']);
      assert.equal(scripted.handleEvents[0]!.reusedWarmProcess, false);

      // Turn 2 on Runner 1 (consecutive on SAME runner) -> MUST reuse warm handle #1 (zero false positive!)
      await runTurnOn(runner1Lifecycle, 't-r81-2', 'T2');
      assert.equal(scripted.getOpenCount(), 1, 'consecutive turn on same runner must reuse warm handle');
      assert.equal(scripted.handleEvents[1]!.openIndex, 1);
      assert.equal(scripted.handleEvents[1]!.reusedWarmProcess, true);
      assert.deepEqual(scripted.handleEvents[1]!.historyAfterTurn, ['T1', 'T2']);

      // Turn 3 on Runner 2 (cross-runner takeover) -> cold-resumes sharedSessionId into handle #2
      await runTurnOn(runner2Lifecycle, 't-r81-3', 'T3');
      assert.equal(scripted.getOpenCount(), 2);
      assert.equal(scripted.handleEvents[2]!.openIndex, 2);
      assert.equal(scripted.handleEvents[2]!.resumedFromSid, sharedSessionId);
      assert.equal(scripted.handleEvents[2]!.reusedWarmProcess, false);
      assert.deepEqual(scripted.handleEvents[2]!.sawHistoryBeforeTurn, ['T1', 'T2']);
      assert.deepEqual(scripted.handleEvents[2]!.historyAfterTurn, ['T1', 'T2', 'T3']);

      // Turn 4 BACK on Runner 1 (multi-runner split-brain scenario!):
      // Runner 1 still had handle #1 frozen at ['T1', 'T2'] in memory.
      // It MUST detect stale persisted watermark, close handle #1, and cold-resume into handle #3!
      await runTurnOn(runner1Lifecycle, 't-r81-4', 'T4');
      assert.equal(scripted.disposedOpenIndices.has(1), true, 'stale handle #1 on Runner 1 must be closed');
      assert.equal(scripted.getOpenCount(), 3, 'Runner 1 must cold-resume a fresh process instead of reusing stale handle #1');
      assert.equal(scripted.handleEvents[3]!.openIndex, 3);
      assert.equal(scripted.handleEvents[3]!.resumedFromSid, sharedSessionId);
      assert.equal(scripted.handleEvents[3]!.reusedWarmProcess, false);
      assert.deepEqual(scripted.handleEvents[3]!.sawHistoryBeforeTurn, ['T1', 'T2', 'T3']);
      assert.deepEqual(scripted.handleEvents[3]!.historyAfterTurn, ['T1', 'T2', 'T3', 'T4']);

      // Turn 5 BACK on Runner 2 -> Runner 2's stale handle #2 MUST be evicted and cold-resumed into handle #4!
      await runTurnOn(runner2Lifecycle, 't-r81-5', 'T5');
      assert.equal(scripted.disposedOpenIndices.has(2), true, 'stale handle #2 on Runner 2 must be closed');
      assert.equal(scripted.getOpenCount(), 4);
      assert.equal(scripted.handleEvents[4]!.openIndex, 4);
      assert.equal(scripted.handleEvents[4]!.resumedFromSid, sharedSessionId);
      assert.equal(scripted.handleEvents[4]!.reusedWarmProcess, false);
      assert.deepEqual(scripted.handleEvents[4]!.sawHistoryBeforeTurn, ['T1', 'T2', 'T3', 'T4']);
      assert.deepEqual(scripted.handleEvents[4]!.historyAfterTurn, ['T1', 'T2', 'T3', 'T4', 'T5']);

      // Turn 6 consecutive on Runner 2 -> MUST reuse warm handle #4!
      await runTurnOn(runner2Lifecycle, 't-r81-6', 'T6');
      assert.equal(scripted.getOpenCount(), 4, 'consecutive turn on Runner 2 must reuse warm handle #4');
      assert.equal(scripted.handleEvents[5]!.openIndex, 4);
      assert.equal(scripted.handleEvents[5]!.reusedWarmProcess, true);
      assert.deepEqual(scripted.handleEvents[5]!.historyAfterTurn, ['T1', 'T2', 'T3', 'T4', 'T5', 'T6']);
      assert.deepEqual(scripted.diskHistoryBySid.get(sharedSessionId), ['T1', 'T2', 'T3', 'T4', 'T5', 'T6']);

      // Turn 7: simulate an intervening CRASHED turn on Runner 1 (acquired in turn_attempts & mutated
      // disk session, then died before boundary.commit so messages_meta never changed).
      // Runner 2's next turn MUST still detect the intervening lease_epoch and cold-resume!
      const crashedAcq = await client.acquireTurn('agent1', 't-r81-crashed');
      assert.equal(crashedAcq.ok, true);
      scripted.diskHistoryBySid.set(sharedSessionId, ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T_CRASHED_DISK']);
      await client.releaseTurn('agent1', 't-r81-crashed', crashedAcq.ok ? crashedAcq.leaseEpoch : undefined);

      // Verify watermark advanced purely via turn_attempts.lease_epoch
      const wmAfterCrash = readPersistedSessionWatermark(store, 'agent1', {
        beforeLeaseEpochExclusive: (crashedAcq.ok ? crashedAcq.leaseEpoch : 0) + 1,
      }).watermark;
      assert.ok(wmAfterCrash && wmAfterCrash.includes(`e=${crashedAcq.ok ? crashedAcq.leaseEpoch : 0}|`));

      await runTurnOn(runner2Lifecycle, 't-r81-7', 'T7');
      assert.equal(scripted.disposedOpenIndices.has(4), true, 'handle #4 must be evicted after crashed cross-runner attempt');
      assert.equal(scripted.getOpenCount(), 5);
      assert.equal(scripted.handleEvents[6]!.openIndex, 5);
      assert.equal(scripted.handleEvents[6]!.resumedFromSid, sharedSessionId);
      assert.deepEqual(scripted.handleEvents[6]!.sawHistoryBeforeTurn, [
        'T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T_CRASHED_DISK',
      ]);
      assert.deepEqual(scripted.handleEvents[6]!.historyAfterTurn, [
        'T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T_CRASHED_DISK', 'T7',
      ]);
    } finally {
      await runner1Lifecycle.shutdown().catch(() => {});
      await runner2Lifecycle.shutdown().catch(() => {});
      store.close();
      await client.close().catch(() => {});
      await kClient.close().catch(() => {});
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('readPersistedSessionWatermark ignores out-of-band note rows and tracks turn_attempts + messages_meta', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r81-wm-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const rawDb = new DatabaseSync(dbPath);
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
    try {
      const w0 = readPersistedSessionWatermark(store, 'agent1', { beforeLeaseEpochExclusive: 1 }).watermark;
      assert.equal(w0, 'v1|e=0|m=0');

      // Out-of-band note row must not disturb the turn watermark
      rawDb.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
         VALUES (?, ?, NULL, 'system', 'note', 'out-of-band', ?, '{}')`,
      ).run('note1', 'agent1', 100);
      assert.equal(readPersistedSessionWatermark(store, 'agent1', { beforeLeaseEpochExclusive: 1 }).watermark, 'v1|e=0|m=0');

      // Committed assistant message + turn_attempt epoch=10
      rawDb.prepare(
        `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, status, started_at, updated_at)
         VALUES ('att1', 'agent1', 't1', 10, 'completed', 100, 100)`,
      ).run();
      rawDb.prepare(
        `INSERT INTO messages_meta (id, actor_id, turn_id, role, kind, summary, created_at, meta)
         VALUES ('msg1', 'agent1', 't1', 'assistant', 'assistant', 'ok', 200, '{}')`,
      ).run();

      const committed10 = readPersistedSessionWatermark(store, 'agent1', { maxLeaseEpochInclusive: 10 }).watermark;
      // Next turn on same runner acquires epoch=11 (and suppose it later crashed/failed)
      rawDb.prepare(
        `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, status, started_at, updated_at)
         VALUES ('att2', 'agent1', 't2', 11, 'failed', 300, 300)`,
      ).run();
      const preTurn11 = readPersistedSessionWatermark(store, 'agent1', { beforeLeaseEpochExclusive: 11 }).watermark;
      assert.equal(preTurn11, committed10, 'consecutive turn on same runner must observe identical watermark');

      // Another turn acquires epoch=12 -> preTurn12 sees epoch=11 !== committed10
      rawDb.prepare(
        `INSERT INTO turn_attempts (attempt_id, actor_id, turn_id, lease_epoch, status, started_at, updated_at)
         VALUES ('att3', 'agent1', 't3', 12, 'running', 400, 400)`,
      ).run();
      const preTurn12 = readPersistedSessionWatermark(store, 'agent1', { beforeLeaseEpochExclusive: 12 }).watermark;
      assert.notEqual(preTurn12, committed10, 'intervening turn attempt must invalidate previous watermark');
    } finally {
      store.close();
      rawDb.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Defect #2: watermark read distinguishes empty vs unverifiable, never caches failed prepare(), and fails closed while preserving SID', () => {
    // 1) Transient prepare() failure must NOT be cached permanently and must return 'unverifiable' (never 'e=0')
    let failEpochPrepare = true;
    let epochPrepareCalls = 0;
    const flakyDb = {
      prepare(sql: string) {
        if (sql.includes('turn_attempts')) {
          epochPrepareCalls += 1;
          if (failEpochPrepare) throw new Error('SQLITE_BUSY: transient prepare failure');
          return { get: () => ({ max_epoch: 7 }) };
        }
        return { get: () => ({ rowid: 3, id: 'msg-3', turn_id: 't-3' }) };
      },
    };
    const flakyStore = { db: flakyDb, messages: { listRecentByActor: () => [] } } as unknown as ReadOnlyLocalStore;

    const firstRead = readPersistedSessionWatermark(flakyStore, 'agent1', { beforeLeaseEpochExclusive: 8 });
    assert.equal(firstRead.status, 'unverifiable');
    assert.equal(firstRead.watermark, null);

    // Once DB recovers, prepare() MUST be retried (not poisoned by cached null)
    failEpochPrepare = false;
    const recoveredRead = readPersistedSessionWatermark(flakyStore, 'agent1', { beforeLeaseEpochExclusive: 8 });
    assert.equal(recoveredRead.status, 'ok');
    assert.equal(recoveredRead.watermark, 'v1|e=7|m=3:msg-3:t-3');
    assert.ok(epochPrepareCalls >= 2, 'failed prepare() must not be cached');

    // 2) Clean empty DB returns status='empty' with deterministic v1|e=0|m=0
    const emptyDb = {
      prepare(sql: string) {
        if (sql.includes('turn_attempts')) return { get: () => ({ max_epoch: 0 }) };
        return { get: () => undefined };
      },
    };
    const emptyRes = readPersistedSessionWatermark({ db: emptyDb, messages: {} } as unknown as ReadOnlyLocalStore, 'agent1', {
      beforeLeaseEpochExclusive: 1,
    });
    assert.equal(emptyRes.status, 'empty');
    assert.equal(emptyRes.watermark, 'v1|e=0|m=0');

    // 3) Fail-closed in evaluateHandleCompatibility & beginTurn: null / unverifiable watermark destroys warm handle & preserves SID
    const mock = makeMockHandleBase({
      driverId: 'agy-stream-json',
      continuationKey: 'agy',
      runtimeId: null,
      worktreeRoot: '/tmp/wt',
      sessionId: 'sid-fail-closed',
      supportsPerTurnEnv: true,
    });
    const h = mock.handle;
    assert.equal(
      evaluateHandleCompatibility(
        h,
        'sid-fail-closed',
        {
          turnId: 't-fail-closed',
          resumeSessionId: 'sid-fail-closed',
          persistedSessionWatermark: null,
          persistedSessionWatermarkStatus: 'unverifiable',
        },
        Date.now(),
        60_000,
        'v1|e=7|m=3:msg-3:t-3',
      ),
      'session_watermark_stale',
    );

    const lifecycle = new PersistentWorkerLifecycleManager();
    lifecycle.beginTurn('agent1', {
      turnId: 't1',
      leaseEpoch: 1,
      driverId: 'agy-stream-json',
      continuationKey: 'agy',
      runtimeId: null,
      worktreeRoot: '/tmp/wt',
      persistedSessionWatermark: 'v1|e=0|m=0',
    });
    lifecycle.attachSessionHandle('agent1', h, { turnId: 't1', leaseEpoch: 1 });
    // Commit watermark at e=7
    void lifecycle.onTurnEnd('agent1', {
      turnId: 't1',
      leaseEpoch: 1,
      sessionId: 'sid-fail-closed',
      sessionHandle: h,
      persistedSessionWatermark: 'v1|e=7|m=3:msg-3:t-3',
    });

    const bUnverifiable = lifecycle.beginTurn('agent1', {
      turnId: 't2',
      leaseEpoch: 8,
      driverId: 'agy-stream-json',
      continuationKey: 'agy',
      runtimeId: null,
      worktreeRoot: '/tmp/wt',
      resumeSessionId: 'sid-fail-closed',
      persistedSessionWatermark: null,
      persistedSessionWatermarkStatus: 'unverifiable',
    });
    assert.equal(bUnverifiable.reusedWarmSession, false);
    assert.equal(bUnverifiable.recycledReason, 'session_watermark_stale');
    assert.equal(bUnverifiable.resumeSessionId, 'sid-fail-closed', 'must preserve confirmed SID for cold resume');
    assert.equal(mock.getCloseCalls(), 1, 'old warm handle must be destroyed on unverifiable watermark');
  });

  it('Defect #3: superseded lease cannot dispatch prompt to warm handle or cold-resume', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r81-superseded-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const workDir = path.join(tmpDir, 'work');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    await kClient.connect();
    const client = new BoundaryClient(sockPath);
    await client.connect();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    const sharedSessionId = 'agy-sid-superseded';
    const scripted = createDualRunnerDiskDriver(sharedSessionId);
    const registry = createHarnessDriverRegistry({
      includeBuiltins: false,
      defaultDriverId: 'agy-stream-json',
      drivers: [{ driver: scripted.driver, aliases: ['agy', 'agy-cli'] }],
    });
    const runnerALifecycle = new PersistentWorkerLifecycleManager();
    const runnerBLifecycle = new PersistentWorkerLifecycleManager();

    try {
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'A1', status: 'idle', model: 'agy/pro', workDir, budgetCents: 10_000 },
      });

      // Turn 1 on Runner A (e1) -> establishes warm handle on Runner A
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'input', payload: { text: 'TURN_MARKER:T1' } },
      });
      const acq1 = await client.acquireTurn('agent1', 'turn-1', 60_000);
      assert.equal(acq1.ok, true);
      const t1 = await runAgyCliTurn({
        actor: store.actors.get('agent1')!,
        peekedInbox: store.inbox.getBySeqs('agent1', acq1.claimedInboxSeqs!),
        store,
        client,
        tracesDir,
        dbPath,
        sessionId: 's1',
        turnId: 'turn-1',
        leaseEpoch: acq1.leaseEpoch,
        reserveCents: 100,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: 0,
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'agent1', 'turn-1'),
        harnessRegistry: registry,
        harnessDriverId: 'agy-stream-json',
        workerLifecycle: runnerALifecycle,
        env: {},
      });
      assert.equal(t1.status, 'completed');
      await client.releaseTurn('agent1', 'turn-1', acq1.leaseEpoch);
      assert.equal(scripted.handleEvents.length, 1);

      // Turn 2: Runner A acquires e2 on its own connection and pauses/disconnects BEFORE dispatching
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'input', payload: { text: 'TURN_MARKER:T2' } },
      });
      const clientA2 = new BoundaryClient(sockPath);
      await clientA2.connect();
      const acqA2 = await clientA2.acquireTurn('agent1', 'turn-a2', 60_000);
      assert.equal(acqA2.ok, true);
      const a2Inbox = store.inbox.getBySeqs('agent1', acqA2.claimedInboxSeqs!);

      // Runner A's connection drops while paused -> Kernel reclaims the lease so Runner B steals e3
      await clientA2.close();
      await new Promise((r) => setTimeout(r, 40));

      // Runner B steals lease e3 and completes T2
      const clientB = new BoundaryClient(sockPath);
      await clientB.connect();
      const acqB3 = await clientB.acquireTurn('agent1', 'turn-b3', 60_000);
      assert.equal(acqB3.ok, true);
      assert.ok((acqB3.leaseEpoch ?? 0) > (acqA2.leaseEpoch ?? 0));
      // Also verify explicit 'superseded' status in turn_attempts is fenced identically
      kdb.raw
        .prepare(`UPDATE turn_attempts SET status = 'superseded' WHERE actor_id = ? AND turn_id = ? AND lease_epoch = ?`)
        .run('agent1', 'turn-a2', acqA2.leaseEpoch!);
      const tB3 = await runAgyCliTurn({
        actor: store.actors.get('agent1')!,
        peekedInbox: store.inbox.getBySeqs('agent1', acqB3.claimedInboxSeqs!),
        store,
        client: clientB,
        tracesDir,
        dbPath,
        sessionId: 's-b3',
        turnId: 'turn-b3',
        leaseEpoch: acqB3.leaseEpoch,
        reserveCents: 100,
        committedSeq: t1.committedSeq,
        sealedCalls: 0,
        readTraceBodies: 0,
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(clientB, 'agent1', 'turn-b3'),
        harnessRegistry: registry,
        harnessDriverId: 'agy-stream-json',
        workerLifecycle: runnerBLifecycle,
        env: {},
      });
      assert.equal(tB3.status, 'completed');
      await clientB.releaseTurn('agent1', 'turn-b3', acqB3.leaseEpoch);
      await clientB.close();
      assert.equal(scripted.handleEvents.length, 2);

      // Direct verification of ownership check helper
      const ownCheck = verifyActiveTurnAttemptOwnership(store, 'agent1', 'turn-a2', acqA2.leaseEpoch);
      assert.equal(ownCheck.owned, false);

      // Now paused Runner A resumes with stale (turn-a2, e2) -> MUST abort with turn_not_owned and ZERO CLI dispatch!
      const opensBefore = scripted.getOpenCount();
      const eventsBefore = scripted.handleEvents.length;
      const tA2 = await runAgyCliTurn({
        actor: store.actors.get('agent1')!,
        peekedInbox: a2Inbox,
        store,
        client,
        tracesDir,
        dbPath,
        sessionId: 's-a2',
        turnId: 'turn-a2',
        leaseEpoch: acqA2.leaseEpoch,
        reserveCents: 100,
        committedSeq: t1.committedSeq,
        sealedCalls: 0,
        readTraceBodies: 0,
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'agent1', 'turn-a2'),
        harnessRegistry: registry,
        harnessDriverId: 'agy-stream-json',
        workerLifecycle: runnerALifecycle,
        env: {},
      });
      assert.equal(tA2.status, 'interrupted');
      assert.equal(tA2.reason, 'turn_not_owned');
      assert.equal(scripted.handleEvents.length, eventsBefore, 'superseded Runner A must NEVER dispatch a prompt');
      assert.equal(scripted.getOpenCount(), opensBefore, 'superseded Runner A must NEVER cold-resume');
      assert.deepEqual(scripted.diskHistoryBySid.get(sharedSessionId), ['T1', 'T2']);
    } finally {
      await runnerALifecycle.shutdown().catch(() => {});
      await runnerBLifecycle.shutdown().catch(() => {});
      store.close();
      await client.close().catch(() => {});
      await kClient.close().catch(() => {});
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Defect #4: external compact during pre-dispatch async gap stops dispatch and never resumes pre-compact SID', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r81-compact-race-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const workDir = path.join(tmpDir, 'work');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    await kClient.connect();
    const client = new BoundaryClient(sockPath);
    await client.connect();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    const preCompactSid = 'agy-sid-pre-compact';
    const scripted = createDualRunnerDiskDriver(preCompactSid);
    const registry = createHarnessDriverRegistry({
      includeBuiltins: false,
      defaultDriverId: 'agy-stream-json',
      drivers: [{ driver: scripted.driver, aliases: ['agy', 'agy-cli'] }],
    });
    const lifecycle = new PersistentWorkerLifecycleManager();

    try {
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'A1', status: 'idle', model: 'agy/pro', workDir, budgetCents: 10_000 },
      });

      // Turn 1 establishes pre-compact SID and warm handle
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'input', payload: { text: 'TURN_MARKER:T1' } },
      });
      const acq1 = await client.acquireTurn('agent1', 'turn-c1', 60_000);
      assert.equal(acq1.ok, true);
      const t1 = await runAgyCliTurn({
        actor: store.actors.get('agent1')!,
        peekedInbox: store.inbox.getBySeqs('agent1', acq1.claimedInboxSeqs!),
        store,
        client,
        tracesDir,
        dbPath,
        sessionId: 'sc1',
        turnId: 'turn-c1',
        leaseEpoch: acq1.leaseEpoch,
        reserveCents: 100,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: 0,
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'agent1', 'turn-c1'),
        harnessRegistry: registry,
        harnessDriverId: 'agy-stream-json',
        workerLifecycle: lifecycle,
        env: {},
      });
      assert.equal(t1.status, 'completed');
      await client.releaseTurn('agent1', 'turn-c1', acq1.leaseEpoch);
      assert.equal(lifecycle.get('agent1')?.sessionId, preCompactSid);

      // Turn 2: wrap client.reserveBudget to trigger an external compact.commit AFTER snapshot hydration
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'input', payload: { text: 'TURN_MARKER:T2_POST_COMPACT' } },
      });
      const acq2 = await client.acquireTurn('agent1', 'turn-c2', 60_000);
      assert.equal(acq2.ok, true);

      const wrappedClient = Object.create(client) as BoundaryClient;
      let compactInjected = false;
      wrappedClient.reserveBudget = async (actorId, reservationId, cents) => {
        const res = await client.reserveBudget(actorId, reservationId, cents);
        if (!compactInjected) {
          compactInjected = true;
          const activeViewSources = store.view.entries('agent1', true).map((ve) => ve.entryId);
          await kClient.request({
            op: 'compact.commit',
            compact: {
              actorId: 'agent1',
              notes: [{ content: 'External compact handoff during pre-dispatch await', sources: activeViewSources }],
              idempotencyKey: 'cmp-race-1',
              skipDream: true,
            },
          });
        }
        return res;
      };

      const opensBefore = scripted.getOpenCount();
      const eventsBefore = scripted.handleEvents.length;
      const t2 = await runAgyCliTurn({
        actor: store.actors.get('agent1')!,
        peekedInbox: store.inbox.getBySeqs('agent1', acq2.claimedInboxSeqs!),
        store,
        client: wrappedClient,
        tracesDir,
        dbPath,
        sessionId: 'sc2',
        turnId: 'turn-c2',
        leaseEpoch: acq2.leaseEpoch,
        reserveCents: 100,
        committedSeq: t1.committedSeq,
        sealedCalls: 0,
        readTraceBodies: 0,
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'agent1', 'turn-c2'),
        harnessRegistry: registry,
        harnessDriverId: 'agy-stream-json',
        workerLifecycle: lifecycle,
        env: {},
      });
      await client.releaseTurn('agent1', 'turn-c2', acq2.leaseEpoch);

      assert.equal(compactInjected, true);
      assert.equal(t2.status, 'interrupted');
      assert.equal(t2.reason, 'context_compacted_conflict');
      assert.equal(scripted.handleEvents.length, eventsBefore, 'must NOT dispatch prompt with stale pre-compact snapshot');
      assert.equal(scripted.getOpenCount(), opensBefore, 'must NOT cold-resume pre-compact SID');
      assert.equal(lifecycle.get('agent1')?.hasLiveProcess, false, 'stale pre-compact warm handle must be evicted');
      assert.equal(lifecycle.get('agent1')?.sessionId, null, 'pre-compact SID must be cleared on compact conflict');
    } finally {
      await lifecycle.shutdown().catch(() => {});
      store.close();
      await client.close().catch(() => {});
      await kClient.close().catch(() => {});
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Defect #5: same-Runner empty claim/release preserves warm handle while cross-process uncommitted release still evicts', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r81-empty-claim-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const workDir = path.join(tmpDir, 'work');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    await kClient.connect();
    const client = new BoundaryClient(sockPath);
    await client.connect();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    const sharedSessionId = 'agy-sid-empty-claim';
    const scripted = createDualRunnerDiskDriver(sharedSessionId);
    const registry = createHarnessDriverRegistry({
      includeBuiltins: false,
      defaultDriverId: 'agy-stream-json',
      drivers: [{ driver: scripted.driver, aliases: ['agy', 'agy-cli'] }],
    });
    const runnerALifecycle = new PersistentWorkerLifecycleManager();

    try {
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'A1', status: 'idle', model: 'agy/pro', workDir, budgetCents: 10_000 },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-ec-src', kind: 'worker', name: 'w-ec-src', parentId: 'agent1', status: 'idle', model: 'agy/pro', workDir },
      });

      // Turn 1 via runTurnLoop on Runner A -> spawns Process #1, commits (use worker report so Owner delivery_hint does not refill inbox)
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'w-ec-src', kind: 'message', payload: { text: 'TURN_MARKER:T1' } },
      });
      const r1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent1',
        sessionId: 'ec-s1',
        turnId: 'ec-t1',
        existingStore: store,
        existingClient: client,
        harnessRegistry: registry,
        harnessDriverId: 'agy-stream-json',
        workerLifecycle: runnerALifecycle,
        env: {},
      });
      assert.equal(r1.status, 'completed');
      assert.equal(scripted.getOpenCount(), 1);
      assert.equal(scripted.handleEvents[0]!.openIndex, 1);

      // Empty claim/release on SAME Runner A (inbox is empty -> acquires e2, exits idle with zero CLI touch, releases e2)
      const rEmpty = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent1',
        sessionId: 'ec-s-empty',
        turnId: 'ec-t-empty',
        existingStore: store,
        existingClient: client,
        harnessRegistry: registry,
        harnessDriverId: 'agy-stream-json',
        workerLifecycle: runnerALifecycle,
        env: {},
      });
      assert.equal(rEmpty.status, 'idle');
      assert.equal(rEmpty.reason, 'inbox_empty');
      assert.equal(scripted.getOpenCount(), 1, 'empty claim must not touch CLI');

      // Turn 2 on SAME Runner A -> MUST REUSE Process #1 (no false kill!)
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'input', payload: { text: 'TURN_MARKER:T2_AFTER_EMPTY' } },
      });
      const r2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent1',
        sessionId: 'ec-s2',
        turnId: 'ec-t2',
        existingStore: store,
        existingClient: client,
        harnessRegistry: registry,
        harnessDriverId: 'agy-stream-json',
        workerLifecycle: runnerALifecycle,
        env: {},
      });
      assert.equal(r2.status, 'completed');
      assert.equal(scripted.getOpenCount(), 1, 'same-Runner empty claim/release must NOT falsely kill warm handle');
      assert.equal(scripted.handleEvents[1]!.openIndex, 1);
      assert.equal(scripted.handleEvents[1]!.reusedWarmProcess, true);

      // Now simulate CROSS-PROCESS uncommitted release (Runner B acquires e4, writes disk, crashes & releases as 'released')
      const acqCrash = await client.acquireTurn('agent1', 'ec-t-other-crash', 60_000);
      assert.equal(acqCrash.ok, true);
      scripted.diskHistoryBySid.set(sharedSessionId, [
        ...(scripted.diskHistoryBySid.get(sharedSessionId) ?? []),
        'T_OTHER_UNCOMMITTED',
      ]);
      await client.releaseTurn('agent1', 'ec-t-other-crash', acqCrash.leaseEpoch);

      // Turn 3 on Runner A -> MUST EVICT Process #1 and cold-resume from disk (100% caught!)
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'input', payload: { text: 'TURN_MARKER:T3_AFTER_CRASH' } },
      });
      const r3 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'agent1',
        sessionId: 'ec-s3',
        turnId: 'ec-t3',
        existingStore: store,
        existingClient: client,
        harnessRegistry: registry,
        harnessDriverId: 'agy-stream-json',
        workerLifecycle: runnerALifecycle,
        env: {},
      });
      assert.equal(r3.status, 'completed');
      assert.equal(scripted.getOpenCount(), 2, 'cross-process uncommitted release MUST still evict warm handle');
      assert.equal(scripted.disposedOpenIndices.has(1), true);
      assert.equal(scripted.handleEvents[2]!.openIndex, 2);
      assert.equal(scripted.handleEvents[2]!.resumedFromSid, sharedSessionId);
      assert.deepEqual(scripted.handleEvents[2]!.sawHistoryBeforeTurn, [
        'T1',
        'T2_AFTER_EMPTY',
        'T_OTHER_UNCOMMITTED',
      ]);
    } finally {
      await runnerALifecycle.shutdown().catch(() => {});
      store.close();
      await client.close().catch(() => {});
      await kClient.close().catch(() => {});
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Defect #1 (Runner -> Delegate RPC wire): executeDelegateMode forwards persistedSessionWatermark and commits post-commit watermark', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r81-del-rpc-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const workDir = path.join(tmpDir, 'work');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    await kClient.connect();
    const client = new BoundaryClient(sockPath);
    await client.connect();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    const seenRunWatermarks: Array<string | null | undefined> = [];
    const committedWatermarks: Array<{ actorId: string; retentionKey?: string; runId?: string; watermark: string | null }> = [];
    let runSeq = 0;

    const mockRpcDelegate: DelegateExecutor = {
      async runDelegate(req: DelegateExecutionRequest): Promise<DelegateExecutionResult> {
        runSeq += 1;
        seenRunWatermarks.push(req.persistedSessionWatermark);
        return {
          exitCode: 0,
          text: `rpc-ok-${runSeq}`,
          externalSessionId: 'del-sid-1',
          conversationId: 'del-sid-1',
          sessionRetained: true,
          retainedSessionKey: 'ret-key-1',
          runId: `run-${runSeq}`,
          events: [{ type: 'session', conversationId: 'del-sid-1' }],
        };
      },
      async commitDelegateSessionWatermark(params) {
        committedWatermarks.push(params);
        return { updated: true };
      },
    };

    try {
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-del-rpc',
          kind: 'worker',
          name: 'WDelRpc',
          status: 'idle',
          model: 'delegate:codex',
          workDir,
          budgetCents: 10_000,
        },
      });

      // Turn 1
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-del-rpc', senderId: 'user', kind: 'input', payload: { text: 'hello 1' } },
      });
      const acq1 = await client.acquireTurn('w-del-rpc', 'del-t1', 60_000);
      assert.equal(acq1.ok, true);
      const t1 = await runDelegateTurn({
        actor: store.actors.get('w-del-rpc')!,
        peekedInbox: store.inbox.getBySeqs('w-del-rpc', acq1.claimedInboxSeqs!),
        store,
        client,
        tracesDir,
        dbPath,
        sessionId: 'ds1',
        turnId: 'del-t1',
        leaseEpoch: acq1.leaseEpoch,
        reserveCents: 100,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: 0,
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'w-del-rpc', 'del-t1'),
        delegateExecutor: mockRpcDelegate,
        requireSandboxedDelegate: true,
        env: {},
      });
      assert.equal(t1.status, 'completed');
      await client.releaseTurn('w-del-rpc', 'del-t1', acq1.leaseEpoch);

      assert.equal(seenRunWatermarks[0], 'v1|e=0|m=0');
      assert.equal(committedWatermarks.length, 1);
      assert.equal(committedWatermarks[0]!.actorId, 'w-del-rpc');
      assert.equal(committedWatermarks[0]!.retentionKey, 'ret-key-1');
      assert.equal(committedWatermarks[0]!.runId, 'run-1');
      assert.ok(committedWatermarks[0]!.watermark?.startsWith(`v1|e=${acq1.leaseEpoch}|m=`));

      // Turn 2 must pass Turn 1's committed watermark to delegate.run
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-del-rpc', senderId: 'user', kind: 'input', payload: { text: 'hello 2' } },
      });
      const acq2 = await client.acquireTurn('w-del-rpc', 'del-t2', 60_000);
      assert.equal(acq2.ok, true);
      const t2 = await runDelegateTurn({
        actor: store.actors.get('w-del-rpc')!,
        peekedInbox: store.inbox.getBySeqs('w-del-rpc', acq2.claimedInboxSeqs!),
        store,
        client,
        tracesDir,
        dbPath,
        sessionId: 'ds2',
        turnId: 'del-t2',
        leaseEpoch: acq2.leaseEpoch,
        reserveCents: 100,
        committedSeq: t1.committedSeq,
        sealedCalls: 0,
        readTraceBodies: 0,
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'w-del-rpc', 'del-t2'),
        delegateExecutor: mockRpcDelegate,
        requireSandboxedDelegate: true,
        env: {},
      });
      assert.equal(t2.status, 'completed');
      await client.releaseTurn('w-del-rpc', 'del-t2', acq2.leaseEpoch);

      assert.equal(seenRunWatermarks[1], committedWatermarks[0]!.watermark);
      assert.equal(committedWatermarks.length, 2);
      assert.notEqual(committedWatermarks[1]!.watermark, committedWatermarks[0]!.watermark);
    } finally {
      store.close();
      await client.close().catch(() => {});
      await kClient.close().catch(() => {});
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('lease loss during session.open() aborts before prompt() and never enters Stage 2 recovery', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r81-r2-gap2-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const workDir = path.join(tmpDir, 'work');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    await kClient.connect();
    const client = new BoundaryClient(sockPath);
    await client.connect();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    let openCalls = 0;
    let promptCalls = 0;
    let acqEpochToSupersede = 0;
    const raceDriver: HarnessDriver = {
      id: 'agy-stream-json',
      transport: 'stdio',
      continuationKey: 'agy',
      probe: async () => ({ driverId: 'agy-stream-json', transport: 'stdio', available: true }),
      capabilities: () => ({
        transport: 'stdio',
        supportsResume: true,
        supportsFork: false,
        supportsSteer: 'none',
        supportsInteractiveApprovals: false,
        supportsUserQuestions: false,
        supportsArtifacts: false,
        supportsLiveModelSwitch: false,
        supportsLiveEffortSwitch: false,
        supportsLivePermissionSwitch: false,
        supportsNativeSandbox: false,
        supportsPersistentSession: true,
        supportsPostEndEarlyCutoff: false,
        attribution: 'attributed',
        queue: { durable: false },
        refusedOptions: {},
        resumeSemantics: { systemPrompt: 'immediate', model: 'immediate', cwdEnforced: false },
      }),
      async open() {
        openCalls += 1;
        // Simulate lease takeover occurring DURING async session.open()!
        if (acqEpochToSupersede > 0) {
          kdb.raw
            .prepare(`UPDATE turn_attempts SET status = 'superseded' WHERE actor_id = 'agent-gap2' AND lease_epoch = ?`)
            .run(acqEpochToSupersede);
        }
        return {
          driverId: 'agy-stream-json',
          rootSessionId: 'root-gap2',
          capabilities: raceDriver.capabilities(),
          externalSessionId: 'sid-gap2',
          setInteractionHandler() {},
          records: () => [],
          subscribeRaw: () => () => {},
          queue: async () => ({ ok: false, code: 'unsupported', message: 'unsupported', requestId: 'q1' }),
          abort: async () => ({ ok: true, requestId: 'a1' }),
          dispose: async () => {},
          deliver: async () => {
            promptCalls += 1;
            return { ok: true, requestId: 'd1' };
          },
        } as unknown as HarnessSessionSpi;
      },
    };
    const registry = createHarnessDriverRegistry({
      includeBuiltins: false,
      defaultDriverId: 'agy-stream-json',
      drivers: [{ driver: raceDriver, aliases: ['agy', 'agy-cli'] }],
    });
    const lifecycle = new PersistentWorkerLifecycleManager();

    try {
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent-gap2', kind: 'root', name: 'G2', status: 'idle', model: 'agy/pro', workDir, budgetCents: 10_000 },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-gap2', senderId: 'user', kind: 'input', payload: { text: 'race open' } },
      });
      const acq = await client.acquireTurn('agent-gap2', 'turn-gap2', 60_000);
      assert.equal(acq.ok, true);
      acqEpochToSupersede = acq.leaseEpoch!;

      const res = await runAgyCliTurn({
        actor: store.actors.get('agent-gap2')!,
        peekedInbox: store.inbox.getBySeqs('agent-gap2', acq.claimedInboxSeqs!),
        store,
        client,
        tracesDir,
        dbPath,
        sessionId: 's-gap2',
        turnId: 'turn-gap2',
        leaseEpoch: acq.leaseEpoch,
        reserveCents: 100,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: 0,
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'agent-gap2', 'turn-gap2'),
        harnessRegistry: registry,
        harnessDriverId: 'agy-stream-json',
        workerLifecycle: lifecycle,
        env: {},
      });
      assert.equal(res.status, 'interrupted');
      assert.equal(res.reason, 'turn_not_owned');
      assert.equal(openCalls, 1, 'must open once and NEVER retry or enter Stage 2 fresh recovery');
      assert.equal(promptCalls, 0, 'prompt() MUST NOT be dispatched after lease loss during open()');
    } finally {
      await lifecycle.shutdown().catch(() => {});
      store.close();
      await client.close().catch(() => {});
      await kClient.close().catch(() => {});
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('external compact during retaining delegate turn evicts remote execd pool, and non-retaining delegate turn skips commitDelegateSessionWatermark', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r81-r2-gap34-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const workDir = path.join(tmpDir, 'work');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    await kClient.connect();
    const client = new BoundaryClient(sockPath);
    await client.connect();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    try {
      // --- Part A (Gap 3): external compact between Segment 1 and Segment 2 aborts Segment 2 and evicts remote execd pool ---
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-gap3', kind: 'worker', name: 'G3', status: 'idle', model: 'delegate:codex', workDir, budgetCents: 10_000 },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-gap3', senderId: 'user', kind: 'input', payload: { text: 'gap3 multi-segment' } },
      });
      const acq3 = await client.acquireTurn('w-gap3', 't-gap3', 60_000);
      assert.equal(acq3.ok, true);

      let gap3RunCalls = 0;
      const evictCalls: Array<Record<string, unknown>> = [];
      const gap3Commits: Array<Record<string, unknown>> = [];
      const mockGap3Delegate: DelegateExecutor = {
        async runDelegate(req, onEvent, signal) {
          gap3RunCalls += 1;
          onEvent?.({ type: 'session_opened', externalSessionId: 'conv-gap3' });
          onEvent?.({ type: 'tool_started', toolName: 'read', callId: 'c-gap3' });
          onEvent?.({ type: 'usage', inputTokens: 85_000, outputTokens: 100, contextTokens: 85_000 });
          onEvent?.({ type: 'tool_ended', toolName: 'read', callId: 'c-gap3' });
          await new Promise((r) => setTimeout(r, 20));
          // Simulate an external compact advancing context_generation while the delegate turn runs.
          kdb.raw.prepare(`UPDATE actors SET context_generation = context_generation + 1 WHERE id = 'w-gap3'`).run();
          return {
            exitCode: signal?.aborted ? null : 0,
            aborted: Boolean(signal?.aborted),
            text: 'seg1 partial',
            conversationId: 'conv-gap3',
            externalSessionId: 'conv-gap3',
            retainedSessionKey: 'ret-gap3-seg1',
            sessionRetained: true,
            runId: 'run-gap3-seg1',
            usage: { inputTokens: 85_000, outputTokens: 100, contextTokens: 85_000 },
          };
        },
        async evictStaleDelegateSession(p) {
          evictCalls.push(p as unknown as Record<string, unknown>);
          return { evicted: 1 };
        },
        async commitDelegateSessionWatermark(p) {
          gap3Commits.push(p as unknown as Record<string, unknown>);
          return { updated: true };
        },
      };

      const res3 = await runDelegateTurn({
        actor: store.actors.get('w-gap3')!,
        peekedInbox: store.inbox.getBySeqs('w-gap3', acq3.claimedInboxSeqs!),
        store,
        client,
        tracesDir,
        dbPath,
        sessionId: 's-gap3',
        turnId: 't-gap3',
        leaseEpoch: acq3.leaseEpoch,
        reserveCents: 100,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: 0,
        compactAtTokens: 100_000,
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'w-gap3', 't-gap3'),
        delegateExecutor: mockGap3Delegate,
        requireSandboxedDelegate: true,
        env: {},
      });
      await client.releaseTurn('w-gap3', 't-gap3', acq3.leaseEpoch);
      assert.equal(res3.status, 'interrupted');
      assert.equal(res3.reason, 'context_compacted_conflict');
      assert.equal(gap3RunCalls, 1, 'Segment 2 MUST NOT be dispatched after external compact');
      assert.equal(evictCalls.length, 1, 'context_compacted_conflict MUST invoke remote evictStaleDelegateSession');
      assert.equal(evictCalls[0]!.retentionKey, 'ret-gap3-seg1');
      assert.equal(evictCalls[0]!.runId, 'run-gap3-seg1');
      assert.equal(gap3Commits.length, 0, 'context_compacted_conflict MUST NOT commit delegate session watermark');

      // --- Part B (Gap 4): Non-retaining delegate turn skips commitDelegateSessionWatermark ---
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-gap4', kind: 'worker', name: 'G4', status: 'idle', model: 'delegate:codex', workDir, budgetCents: 10_000 },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-gap4', senderId: 'user', kind: 'input', payload: { text: 'gap4 non-retaining' } },
      });
      const acq4 = await client.acquireTurn('w-gap4', 't-gap4', 60_000);
      assert.equal(acq4.ok, true);

      let gap4Calls = 0;
      const gap4Commits: Array<Record<string, unknown>> = [];
      const mockGap4Delegate: DelegateExecutor = {
        async runDelegate(_req, onEvent) {
          gap4Calls += 1;
          onEvent?.({ type: 'session_opened', externalSessionId: 'conv-gap4' });
          return {
            exitCode: 0,
            text: 'final non-retained',
            conversationId: 'conv-gap4',
            externalSessionId: 'conv-gap4',
            retainedSessionKey: 'ret-gap4-ignored',
            runId: 'run-gap4-ignored',
            sessionRetained: false,
            usage: { inputTokens: 200, outputTokens: 50, contextTokens: 86_000 },
          };
        },
        async commitDelegateSessionWatermark(p) {
          gap4Commits.push(p as unknown as Record<string, unknown>);
          return { updated: true };
        },
      };

      const res4 = await runDelegateTurn({
        actor: store.actors.get('w-gap4')!,
        peekedInbox: store.inbox.getBySeqs('w-gap4', acq4.claimedInboxSeqs!),
        store,
        client,
        tracesDir,
        dbPath,
        sessionId: 's-gap4',
        turnId: 't-gap4',
        leaseEpoch: acq4.leaseEpoch,
        reserveCents: 100,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: 0,
        compactAtTokens: 100_000,
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'w-gap4', 't-gap4'),
        delegateExecutor: mockGap4Delegate,
        requireSandboxedDelegate: true,
        env: {},
      });
      await client.releaseTurn('w-gap4', 't-gap4', acq4.leaseEpoch);
      assert.equal(res4.status, 'completed', `unexpected res4: status=${res4.status} reason=${res4.reason} gap4Calls=${gap4Calls}`);
      assert.equal(gap4Calls, 1);
      assert.equal(gap4Commits.length, 0, 'must NOT call commitDelegateSessionWatermark when sessionRetained is false');
    } finally {
      store.close();
      await client.close().catch(() => {});
      await kClient.close().catch(() => {});
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('evicts dead prepared statement on .get() throw, refuses store.messages fallback under requirePersistedDb, and gates idle CAS on released===true', () => {
    // 1. Prepared statement .get() throws once -> evicts dead cached statement and recovers on next call
    let prepareCalls = 0;
    let firstGetThrew = false;
    const flakyDb = {
      prepare(sql: string) {
        prepareCalls += 1;
        const callNum = prepareCalls;
        return {
          get() {
            if (sql.includes('turn_attempts') && !firstGetThrew) {
              firstGetThrew = true;
              throw new Error('SQLITE_MISUSE: statement handle closed');
            }
            if (sql.includes('turn_attempts')) return { max_epoch: 5 };
            return { rowid: 9, id: 'm9', turn_id: 't5' };
          },
        };
      },
    };
    const flakyStore = { db: flakyDb, messages: { recent: () => [] } } as unknown as ReadOnlyLocalStore;
    const firstRead = readPersistedSessionWatermark(flakyStore, 'a-flaky');
    assert.equal(firstRead.status, 'unverifiable', 'first .get() throw must fail closed');
    const secondRead = readPersistedSessionWatermark(flakyStore, 'a-flaky');
    assert.equal(secondRead.status, 'ok', 'dead statement must be evicted so next read recovers cleanly');
    assert.equal(secondRead.watermark, 'v1|e=5|m=9:m9:t5');

    // 2. requirePersistedDb: true refuses store.messages fallback when db is absent
    const dbLessStore = {
      db: undefined,
      messages: {
        listRecentByActor: () => [{ id: 'm1', kind: 'assistant', turnId: 't1', createdAt: 100 }],
      },
    } as unknown as ReadOnlyLocalStore;
    const fallbackAllowed = readPersistedSessionWatermark(dbLessStore, 'a-nodb');
    assert.equal(fallbackAllowed.status, 'ok');
    const fallbackBlocked = readPersistedSessionWatermark(dbLessStore, 'a-nodb', { requirePersistedDb: true });
    assert.equal(fallbackBlocked.status, 'unverifiable');
    assert.equal(fallbackBlocked.watermark, null);
    assert.equal(fallbackBlocked.reason, 'missing_db_for_lease_epoch');
  });
});
