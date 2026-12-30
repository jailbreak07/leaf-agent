import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  createHarnessDriverRegistry,
  parseCodexStreamLine,
  type DriverInstallation,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessOpenOptions,
  type HarnessSessionSpi,
  type RawRecord as RuntimeRecord,
  type RuntimeEventBody,
} from '../../harness/src/index.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { BoundaryClient, LiveEventPublisher } from '../src/boundary-client.ts';
import { executeDelegateMode } from '../src/harness-delegate-executor.ts';
import { executeNativeMode, runDirectHarnessAttempt } from '../src/harness-turn-executors.ts';
import {
  createTurnStepCollector,
  isResumeSessionNotFoundFailure,
  type DelegateExecutionRequest,
} from '../src/harness-turn-helpers.ts';
import { runAgyCliTurn, runDelegateTurn } from '../src/harness-turn-runner.ts';
import { ReadOnlyLocalStore } from '../src/store-ro.ts';
import {
  createActiveToolKeyTracker,
  createStepBoundaryInterruptController,
  createTurnWatchdog,
  resolveTurnTimeoutPolicy,
} from '../src/turn-watchdog.ts';
import {
  PersistentWorkerLifecycleManager,
  type PersistentCliSessionHandle,
} from '../src/worker-lifecycle.ts';

import { makeMockHandle as makeMockHandleBase } from './helpers/drivers.ts';
import { createTestStore } from './helpers/kernel.ts';

function makeMockHandle(opts: {
  sessionId: string;
  worktreeRoot: string;
  driverId?: string;
  continuationKey?: string;
  runtimeId?: string | null;
  model?: string | null;
  effort?: string | null;
  compactBoundary?: string | null;
  compactSeq?: number | null;
}): { handle: PersistentCliSessionHandle; getCloseCalls: () => number } {
  return makeMockHandleBase({
    driverId: 'agy-stream-json',
    continuationKey: 'agy',
    runtimeId: null,
    model: null,
    effort: null,
    compactBoundary: 'genesis',
    compactSeq: 0,
    pid: 42424,
    session: {},
    ...opts,
  });
}

interface RecordedPromptCall {
  openIndex: number;
  requestedSessionId: string | undefined;
  model: string | undefined;
  effort: string | undefined;
  text: string;
}

function createScriptedHarnessDriver(opts: {
  id: string;
  continuationKey: string;
  persistent?: boolean;
  onPrompt: (req: {
    openIndex: number;
    turnIndex: number;
    requestedSessionId: string | undefined;
    text: string;
    emit: (rec: RuntimeRecord) => void;
    nextSeq: () => number;
  }) => Promise<void> | void;
}): { driver: HarnessDriver; calls: RecordedPromptCall[]; getOpenCount: () => number } {
  const calls: RecordedPromptCall[] = [];
  let openCount = 0;
  let globalTurnIndex = 0;

  const caps: HarnessCapabilities = {
    transport: 'in-process',
    supportsPersistentSession: Boolean(opts.persistent),
    supportsResume: true,
    supportsSteer: 'none', supportsFork: false,
    supportsInteractiveApprovals: false, supportsUserQuestions: false, supportsArtifacts: false,
    attribution: 'none', queue: { durable: false }, refusedOptions: {},
    supportsNativeSandbox: false,
    resumeSemantics: { model: 'next_turn', cwdEnforced: true },
  };

  const driver: HarnessDriver = {
    id: opts.id,
    transport: 'stdio',
    continuationKey: opts.continuationKey,
    matchesModel: () => true,
    normalizeModel: (m) => m.replace(/^[a-z0-9_-]+\//i, ''),
    async probe(): Promise<DriverInstallation> {
      return { driverId: opts.id, transport: 'stdio', available: true, binPath: '/mock/agy' };
    },
    capabilities: () => caps,
    async open(openOpts: HarnessOpenOptions): Promise<HarnessSessionSpi> {
      openCount += 1;
      const myOpenIndex = openCount;
      let seq = 0;
      let disposed = false;
      let extSid: string | null = openOpts.sessionId ?? null;
      const listeners = new Set<(rec: RuntimeRecord) => void>();
      const nextSeq = () => ++seq;
      const emit = (rec: RuntimeRecord) => {
        if (rec.kind === 'frame') {
          for (const ev of rec.events) {
            if (ev.type === 'session_opened') extSid = ev.externalSessionId;
          }
        }
        for (const fn of listeners) fn(rec);
      };

      const spi: HarnessSessionSpi = {
        driverId: opts.id,
        capabilities: caps,
        get pid() { return 50000 + myOpenIndex; },
        get externalSessionId() { return extSid; },
        setInteractionHandler() {}, records: () => [],
        subscribeRaw(fn) {
          listeners.add(fn);
          return () => { listeners.delete(fn); };
        },
        queue: async ({ inputId }) => ({ ok: false, requestId: inputId }),
        async prompt(input) {
          globalTurnIndex += 1;
          const myTurn = globalTurnIndex;
          calls.push({
            openIndex: myOpenIndex,
            requestedSessionId: openOpts.sessionId ?? undefined,
            model: openOpts.model,
            effort: openOpts.effort,
            text: input.text,
          });
          setImmediate(() => {
            void Promise.resolve(
              opts.onPrompt({
                openIndex: myOpenIndex,
                turnIndex: myTurn,
                requestedSessionId: openOpts.sessionId ?? undefined,
                text: input.text,
                emit,
                nextSeq,
              }),
            );
          });
          return { ok: true, requestId: input.inputId };
        },
        async abort() { return { ok: true, requestId: 'control' }; },
        async dispose() {
          if (disposed) return;
          disposed = true;
          emit({
            kind: 'response',
            sessionId: 'root',
            agentPath: [],
            seq: nextSeq(),
            receivedAt: Date.now(),
            requestId: 'dispose',
            body: { status: 'exited', exitCode: 0, signal: null },
          });
        },
      };
      return spi;
    },
  };

  return { driver, calls, getOpenCount: () => openCount };
}

describe('Bug 1 regression: fresh CLI sessions MUST NEVER drop <leaf-system-context>', () => {
  it('cross-runner beginTurn adopts a newer authoritative DB resumeSessionId instead of wiping it on stale entry/liveHandle, while still clearing same-session incompatibilities', async () => {
    // Case A: Hibernated/exited stale entry on runner-2 (compactSeq=10, slot-A, old-model) receives authoritative sid-new (compactSeq=11, slot-B, new-model) from runner-1
    const mgrHib = new PersistentWorkerLifecycleManager();
    mgrHib.beginTurn('agent1', {
      turnId: 't-old',
      driverId: 'agy-stream-json',
      continuationKey: 'agy',
      runtimeId: 'slot-A',
      model: 'gemini-old',
      worktreeRoot: '/work/repo',
      compactBoundary: 'cmp-10',
      compactSeq: 10,
    });
    await mgrHib.onTurnEnd('agent1', { turnId: 't-old', sessionId: 'sid-old', processExited: true });

    const crossHib = mgrHib.beginTurn('agent1', {
      turnId: 't-cross-1',
      driverId: 'agy-stream-json',
      continuationKey: 'agy',
      runtimeId: 'slot-B',
      model: 'gemini-new',
      worktreeRoot: '/work/repo',
      compactBoundary: 'cmp-11',
      compactSeq: 11,
      resumeSessionId: 'sid-new-from-runner1',
    });
    assert.equal(crossHib.resumeSessionId, 'sid-new-from-runner1', 'must adopt newer authoritative DB sessionId from runner-1');
    assert.equal(mgrHib.get('agent1')?.sessionId, 'sid-new-from-runner1');
    assert.equal(mgrHib.get('agent1')?.runtimeId, 'slot-B');

    // Case B: Stale LIVE warm handle on runner-2 (sid-old, compactSeq=10, slot-A) receives authoritative sid-new (compactSeq=11, slot-B) -> closes old handle & adopts sid-new
    const mgrLive = new PersistentWorkerLifecycleManager();
    const staleHandle = makeMockHandle({
      sessionId: 'sid-old',
      worktreeRoot: '/work/repo',
      runtimeId: 'slot-A',
      model: 'gemini-old',
      compactBoundary: 'cmp-10',
      compactSeq: 10,
    });
    mgrLive.beginTurn('agent1', {
      turnId: 't-old',
      driverId: 'agy-stream-json',
      continuationKey: 'agy',
      runtimeId: 'slot-A',
      model: 'gemini-old',
      worktreeRoot: '/work/repo',
      compactBoundary: 'cmp-10',
      compactSeq: 10,
    });
    await mgrLive.onTurnEnd('agent1', { turnId: 't-old', sessionId: 'sid-old', sessionHandle: staleHandle.handle });

    const crossLive = mgrLive.beginTurn('agent1', {
      turnId: 't-cross-2',
      driverId: 'agy-stream-json',
      continuationKey: 'agy',
      runtimeId: 'slot-B',
      model: 'gemini-new',
      worktreeRoot: '/work/repo',
      compactBoundary: 'cmp-11',
      compactSeq: 11,
      resumeSessionId: 'sid-new-from-runner1',
    });
    assert.equal(crossLive.reusedWarmSession, false);
    assert.equal(crossLive.recycledReason, 'session_switched');
    assert.equal(crossLive.resumeSessionId, 'sid-new-from-runner1', 'must adopt sid-new instead of clearing');
    assert.equal(staleHandle.getCloseCalls(), 1, 'stale warm handle must be closed');

    // Case C: Same-session incompatibility (resumeSessionId === 'sid-old' with changed compactSeq/model) MUST STILL clear sessionId to null
    const mgrSame = new PersistentWorkerLifecycleManager();
    const sameHandle = makeMockHandle({
      sessionId: 'sid-old',
      worktreeRoot: '/work/repo',
      runtimeId: 'slot-A',
      model: 'gemini-old',
      effort: 'medium',
      compactBoundary: 'cmp-10',
      compactSeq: 10,
    });
    mgrSame.beginTurn('agent1', {
      turnId: 't-old',
      driverId: 'agy-stream-json',
      continuationKey: 'agy',
      runtimeId: 'slot-A',
      model: 'gemini-old',
      effort: 'medium',
      worktreeRoot: '/work/repo',
      compactBoundary: 'cmp-10',
      compactSeq: 10,
    });
    await mgrSame.onTurnEnd('agent1', { turnId: 't-old', sessionId: 'sid-old', sessionHandle: sameHandle.handle });

    const incompatSame = mgrSame.beginTurn('agent1', {
      turnId: 't-incompat-effort',
      driverId: 'agy-stream-json',
      continuationKey: 'agy',
      runtimeId: 'slot-A',
      model: 'gemini-old',
      effort: 'high',
      worktreeRoot: '/work/repo',
      compactBoundary: 'cmp-10',
      compactSeq: 10,
      resumeSessionId: 'sid-old',
    });
    assert.equal(incompatSame.recycledReason, 'incompatible');
    assert.equal(incompatSame.resumeSessionId, null, 'same-session incompatible effort change must clear resumeSessionId');
    assert.equal(sameHandle.getCloseCalls(), 1);
  });

  it('native mode (runAgyCliTurn E2E): when workerLifecycle.beginTurn clears effectiveResumeSessionId (e.g. effort change), MUST inject <leaf-system-context> + <compact-handoff> + <session-continuity-recovery>', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-bug1-native-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    await kClient.connect();
    const client = new BoundaryClient(sockPath);
    await client.connect();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    const wl = new PersistentWorkerLifecycleManager();
    const scripted = createScriptedHarnessDriver({
      id: 'agy-stream-json',
      continuationKey: 'agy',
      persistent: true,
      onPrompt: ({ openIndex, emit, nextSeq }) => {
        const sid = `agy-sess-${openIndex}`;
        emit({
          kind: 'frame',
          sessionId: 'root',
          agentPath: [],
          seq: nextSeq(),
          receivedAt: Date.now(),
          frameType: 'agy/init',
          native: {},
          events: [{ type: 'session_opened', externalSessionId: sid, resumed: false }],
        });
        emit({
          kind: 'frame',
          sessionId: 'root',
          agentPath: [],
          seq: nextSeq(),
          receivedAt: Date.now(),
          frameType: 'agy/result',
          native: {},
          events: [{ type: 'turn_ended', outcome: 'completed', finalText: `reply-${openIndex}` }],
        });
      },
    });
    const registry = createHarnessDriverRegistry({
      includeBuiltins: false,
      defaultDriverId: 'agy-stream-json',
      drivers: [{ driver: scripted.driver, aliases: ['agy', 'agy-cli'] }],
    });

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

      // Seed a compact handoff so fresh fallback must restore <compact-handoff> too
      await kClient.request({
        op: 'compact.commit',
        compact: {
          actorId: 'agent1',
          notes: [{ content: 'Pinned compact handoff context for Master' }],
        },
      });

      const image = path.join(tmpDir, 'attachments', 'shot.webp');
      fs.mkdirSync(path.dirname(image));
      fs.writeFileSync(image, 'image');
      // Turn 1 (fresh after compact, effort=medium) -> establishes agy-sess-1 warm handle
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text: 'first turn', attachments: [{ localPath: image }] } },
      });
      const acqNat1 = await client.acquireTurn('agent1', 't-nat-1');
      const r1 = await runAgyCliTurn({
        actor: store.actors.get('agent1')!,
        peekedInbox: store.inbox.peek('agent1'),
        store,
        client,
        tracesDir,
        sessionId: 's-nat-1',
        turnId: 't-nat-1',
        leaseEpoch: acqNat1.ok ? acqNat1.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'agent1', 't-nat-1'),
        harnessRegistry: registry,
        workerLifecycle: wl,
        env: { LEAF_AGY_EFFORT: 'medium' },
      });
      await client.releaseTurn('agent1', 't-nat-1', acqNat1.ok ? acqNat1.leaseEpoch : undefined);
      assert.equal(r1.status, 'completed');
      assert.equal(r1.externalSessionId, 'agy-sess-1');
      assert.ok(scripted.calls[0]!.text.includes('<leaf-system-context>'), 'Turn 1 must have <leaf-system-context>');

      // Turn 2: effort changes medium -> high!
      // prepareAttemptPrompt sees priorNative.sessionId='agy-sess-1' (non-null) -> builds BARE prompt without <leaf-system-context>.
      // workerLifecycle.beginTurn sees handle.effort='medium' !== 'high' -> returns recycledReason='incompatible', resumeSessionId=null!
      // executeNativeMode MUST switch to buildFreshNativePrompt(false) so fresh agy-sess-2 gets full <leaf-system-context> + <compact-handoff> + <session-continuity-recovery>!
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'user', payload: { text: '哈喽？' } },
      });
      const acqNat2 = await client.acquireTurn('agent1', 't-nat-2');
      const r2 = await runAgyCliTurn({
        actor: store.actors.get('agent1')!,
        peekedInbox: store.inbox.peek('agent1'),
        store,
        client,
        tracesDir,
        sessionId: 's-nat-2',
        turnId: 't-nat-2',
        leaseEpoch: acqNat2.ok ? acqNat2.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: r1.committedSeq,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'agent1', 't-nat-2'),
        harnessRegistry: registry,
        workerLifecycle: wl,
        env: { LEAF_AGY_EFFORT: 'high' },
      });
      await client.releaseTurn('agent1', 't-nat-2', acqNat2.ok ? acqNat2.leaseEpoch : undefined);

      assert.equal(r2.status, 'completed');
      assert.equal(scripted.calls.length, 2);
      assert.equal(scripted.calls[1]!.requestedSessionId, undefined, 'Turn 2 must start fresh (no --resume)');
      assert.ok(scripted.calls[1]!.text.includes('<leaf-system-context>'), 'Turn 2 fresh session MUST inject <leaf-system-context>');
      assert.ok(scripted.calls[1]!.text.includes('<compact-handoff>'), 'Turn 2 fresh session MUST restore <compact-handoff>');
      assert.ok(scripted.calls[1]!.text.includes('<session-continuity-recovery>'), 'Turn 2 fresh session MUST restore <session-continuity-recovery>');
      assert.equal(scripted.calls[1]!.text.split(fs.realpathSync(image)).length, 2, 'cold recovery restores attachment path once');
      assert.ok(scripted.calls[1]!.text.includes('哈喽？'), 'Turn 2 fresh session MUST preserve user message');
    } finally {
      await wl.shutdown();
      store.close();
      await client.close();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('delegate mode (runDelegateTurn E2E + read-only native redirect): when workerLifecycle.beginTurn clears effectiveResumeSessionId, MUST inject <leaf-system-context> + continuity recovery', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-bug1-del-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    await kClient.connect();
    const client = new BoundaryClient(sockPath);
    await client.connect();
    const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

    const wl = new PersistentWorkerLifecycleManager();
    const seenReqs: DelegateExecutionRequest[] = [];
    let callIdx = 0;

    try {
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I3613', num: 3613, title: 'Fresh session invariant test', status: 'doing' },
      });
      await client.upsertActor({
        id: 'w-del',
        kind: 'worker',
        name: 'w-del',
        parentId: null,
        projectId: null,
        model: 'delegate:agy/gemini-3-pro',
        status: 'idle',
        budgetCents: 1000,
        workDir: tmpDir,
        issueId: 'I3613',
      });

      const delegateExec = {
        async runDelegate(req: DelegateExecutionRequest) {
          callIdx += 1;
          seenReqs.push(req);
          return {
            exitCode: 0,
            text: `delegate-reply-${callIdx}`,
            stderr: '',
            externalSessionId: `del-sess-${callIdx}`,
            durationMs: 10,
          };
        },
      };

      // Turn 1 establishes del-sess-1
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-del', senderId: 'root', kind: 'delegate', refId: 'I3613', payload: { text: 'task 1' } },
      });
      const acqDel1 = await client.acquireTurn('w-del', 't-del-1');
      const d1 = await runDelegateTurn({
        actor: store.actors.get('w-del')!,
        peekedInbox: store.inbox.peek('w-del'),
        store,
        client,
        tracesDir,
        sessionId: 's-del-1',
        turnId: 't-del-1',
        leaseEpoch: acqDel1.ok ? acqDel1.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: 0,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'w-del', 't-del-1'),
        delegateExecutor: delegateExec,
        workerLifecycle: wl,
        env: {},
      });
      await client.releaseTurn('w-del', 't-del-1', acqDel1.ok ? acqDel1.leaseEpoch : undefined);
      assert.equal(d1.status, 'completed');
      assert.equal(d1.externalSessionId, 'del-sess-1');
      assert.ok(seenReqs[0]!.prompt.includes('<leaf-system-context>'));

      // Change model on the same worker (continuationKey stays 'agy', so prepareAttemptPrompt still wants to resume del-sess-1)
      // workerLifecycle.beginTurn sees entry.model='gemini-3-pro' !== 'gemini-3-flash' with same sessionId -> clears effectiveResumeSessionId to null!
      await client.upsertActor({
        id: 'w-del',
        kind: 'worker',
        name: 'w-del',
        parentId: null,
        projectId: null,
        model: 'delegate:agy/gemini-3-flash',
        status: 'idle',
        budgetCents: 1000,
        workDir: tmpDir,
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-del', senderId: 'root', kind: 'delegate', refId: 'I3613', payload: { text: 'task 2 follow-up' } },
      });
      const acqDel2 = await client.acquireTurn('w-del', 't-del-2');
      const d2 = await runDelegateTurn({
        actor: store.actors.get('w-del')!,
        peekedInbox: store.inbox.peek('w-del'),
        store,
        client,
        tracesDir,
        sessionId: 's-del-2',
        turnId: 't-del-2',
        leaseEpoch: acqDel2.ok ? acqDel2.leaseEpoch : undefined,
        reserveCents: 10,
        committedSeq: d1.committedSeq,
        sealedCalls: 0,
        readTraceBodies: {},
        turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: new LiveEventPublisher(client, 'w-del', 't-del-2'),
        delegateExecutor: delegateExec,
        workerLifecycle: wl,
        env: {},
      });
      await client.releaseTurn('w-del', 't-del-2', acqDel2.ok ? acqDel2.leaseEpoch : undefined);

      assert.equal(d2.status, 'completed');
      assert.equal(seenReqs.length, 2);
      assert.equal(seenReqs[1]!.externalSessionId, null, 'Turn 2 must start fresh (no stale resume)');
      assert.ok(seenReqs[1]!.prompt.includes('<leaf-system-context>'), 'Delegate fresh session MUST inject <leaf-system-context>');
      assert.ok(seenReqs[1]!.prompt.includes('<session-continuity-recovery>'), 'Delegate fresh session MUST inject <session-continuity-recovery>');
      assert.deepEqual(seenReqs[1]!.prompt.match(/task 1|delegate-reply-1|task 2 follow-up/g),
        ['task 1', 'delegate-reply-1', 'task 2 follow-up'], 'I3887: both sides of history precede the new instruction exactly once');
    } finally {
      await wl.shutdown();
      store.close();
      await client.close();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('silent resume session mismatch guard (native & delegate) retries fresh with <leaf-system-context> on 0-side-effect mismatch, drops sessionId when tools ran, and isResumeSessionNotFoundFailure checks res.error', async () => {
    // 1. Enhanced isResumeSessionNotFoundFailure patterns including res.error & cascade/does not exist
    assert.equal(isResumeSessionNotFoundFailure({ exitCode: 1, error: 'Conversation abc-123 does not exist' }), true);
    assert.equal(isResumeSessionNotFoundFailure({ exitCode: 1, stderr: 'could not find conversation 97f88b34' }), true);
    assert.equal(isResumeSessionNotFoundFailure({ exitCode: 1, stderr: 'cascade 97f88b34 not found' }), true);
    assert.equal(isResumeSessionNotFoundFailure({ exitCode: 1, events: [{ type: 'turn_ended', failure: { message: 'failed to resume session xyz' } }] }), true);
    assert.equal(isResumeSessionNotFoundFailure({ exitCode: 0, stderr: 'conversation not found' }), false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-bug1-mismatch-'));
    try {
      // 2. Native silent mismatch with 0 tool calls -> retries cleanly with fresh prompt containing <leaf-system-context>
      const nativeDriver = createScriptedHarnessDriver({
        id: 'agy-stream-json',
        continuationKey: 'agy',
        persistent: false,
        onPrompt: ({ openIndex, emit, nextSeq }) => {
          // Attempt 1 was asked to resume 'sid-expected' but silently created 'sid-unexpected-1'
          const sid = openIndex === 1 ? 'sid-unexpected-1' : 'sid-clean-fresh-2';
          emit({
            kind: 'frame', sessionId: 'root', agentPath: [], seq: nextSeq(), receivedAt: Date.now(),
            frameType: 'agy/init', native: {},
            events: [{ type: 'session_opened', externalSessionId: sid, resumed: false }],
          });
          emit({
            kind: 'frame', sessionId: 'root', agentPath: [], seq: nextSeq(), receivedAt: Date.now(),
            frameType: 'agy/result', native: {},
            events: [{ type: 'turn_ended', outcome: 'completed', finalText: openIndex === 1 ? 'confused reply' : 'proper reply' }],
          });
        },
      });
      const nativeRegistry = createHarnessDriverRegistry({
        includeBuiltins: false,
        defaultDriverId: 'agy-stream-json',
        drivers: [{ driver: nativeDriver.driver, aliases: ['agy'] }],
      });
      const fakeStore = {
        dbPath: path.join(tmpDir, 'state.db'),
        actors: { get: () => null },
        inbox: { sentSince: () => [] },
        messages: { listByActor: () => [] },
        stats: () => ({ queries: 0, reads: 0 }),
      } as never;
      const fakeClient = { socketPath: '', sent: new Map() } as never;
      const fakeLive = { emit: () => {}, emitDelta: () => {}, flush: () => {}, getIssueId: () => null, setIssueId: () => {} } as never;

      const mmWatchdog1 = createTurnWatchdog(resolveTurnTimeoutPolicy({}), () => {});
      const mmStepInt1 = createStepBoundaryInterruptController(50, () => {});
      const outNative = await executeNativeMode({
        params: {
          actor: { workDir: null,
            id: 'agent1', kind: 'root', name: 'Master', parentId: null, projectId: null,
            model: 'agy/gemini-3-pro', status: 'idle', budgetCents: -1, spentCents: 0, updatedAt: Date.now(),
          },
          peekedInbox: [],
          store: fakeStore,
          client: fakeClient,
          tracesDir: tmpDir,
          sessionId: 's-mm-1',
          turnId: 't-mm-1',
          reserveCents: 0,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: fakeLive,
          harnessRegistry: nativeRegistry,
        },
        rawCli: 'agy',
        engine: 'pool:agy',
        cwd: tmpDir,
        env: {},
        localRuntime: null,
        resolvedModelRaw: 'agy/gemini-3-pro',
        resumeSessionId: 'sid-expected',
        prompt: '<ch:owner>哈喽？</ch:owner>',
        buildFreshNativePrompt: () => '<leaf-system-context>\nFULL-SYS\n</leaf-system-context>\n\n<ch:owner>哈喽？</ch:owner>',
        timeoutMs: 5_000,
        watchdog: mmWatchdog1,
        stepInterrupt: mmStepInt1,
        toolKeys: createActiveToolKeyTracker(),
        stepCollector: createTurnStepCollector(),
        toolNameByCallId: new Map(),
        watchdogTimedOutReason: () => null,
      });
      mmWatchdog1.dispose();
      mmStepInt1.dispose();

      assert.equal(nativeDriver.calls.length, 2, 'must retry once on 0-side-effect silent resume session mismatch');
      assert.equal(nativeDriver.calls[0]!.requestedSessionId, 'sid-expected');
      assert.equal(nativeDriver.calls[1]!.requestedSessionId, undefined);
      assert.ok(nativeDriver.calls[1]!.text.includes('<leaf-system-context>\nFULL-SYS\n</leaf-system-context>'));
      assert.equal(outNative.capturedSessionId, 'sid-clean-fresh-2');
      assert.equal(outNative.primaryText, 'proper reply');

      // 3. Delegate silent mismatch WITH tool side effects -> MUST NOT replay, MUST clear capturedSessionId to null
      let delCalls = 0;
      const mmWatchdog2 = createTurnWatchdog(resolveTurnTimeoutPolicy({}), () => {});
      const mmStepInt2 = createStepBoundaryInterruptController(50, () => {});
      const outDelTool = await executeDelegateMode({
        params: {
          actor: { workDir: null,
            id: 'w-mm', kind: 'worker', name: 'w-mm', parentId: 'agent1', projectId: null,
            model: 'delegate:agy', status: 'idle', budgetCents: -1, spentCents: 0, updatedAt: Date.now(),
          },
          peekedInbox: [],
          store: fakeStore,
          client: fakeClient,
          tracesDir: tmpDir,
          sessionId: 's-mm-del',
          turnId: 't-mm-del',
          reserveCents: 0,
          committedSeq: 0,
          sealedCalls: 0,
          readTraceBodies: {},
          turnAbort: new AbortController(),
          getInterrupted: () => ({ interrupted: false }),
          live: fakeLive,
        },
        rawCli: 'agy',
        engine: 'delegate:agy',
        wtInfo: { worktreeRoot: tmpDir, delegateCwd: tmpDir },
        env: {},
        localRuntime: null,
        delegateExec: {
          async runDelegate(_req, onEvent) {
            delCalls += 1;
            onEvent?.({ type: 'tool_started', callId: 'c1', toolName: 'bash', input: { command: 'echo hi' } });
            onEvent?.({ type: 'tool_ended', callId: 'c1', toolName: 'bash', output: { stdout: 'hi', isError: false } });
            return {
              exitCode: 0,
              text: 'ran tool without sysprompt',
              stderr: '',
              externalSessionId: 'del-silent-poison-sid',
              durationMs: 10,
            };
          },
        },
        resumeSessionId: 'del-expected-sid',
        prompt: '<ch:parent>do work</ch:parent>',
        buildFreshPrompt: () => '<leaf-system-context>\nDEL-SYS\n</leaf-system-context>\n\n<ch:parent>do work</ch:parent>',
        timeoutMs: 5_000,
        watchdog: mmWatchdog2,
        stepInterrupt: mmStepInt2,
        toolKeys: createActiveToolKeyTracker(),
        stepCollector: createTurnStepCollector(),
        toolNameByCallId: new Map(),
        watchdogTimedOutReason: () => null,
      });
      mmWatchdog2.dispose();
      mmStepInt2.dispose();

      assert.equal(delCalls, 1, 'must NOT replay when tool side effects already occurred');
      assert.equal(outDelTool.capturedSessionId, null, 'must NOT persist context-less mismatched sessionId');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

async function runUsageFrames(frames: Array<{ frameType: string; native: unknown; events: RuntimeEventBody[] }>) {
  const readings: Array<[number, string | undefined]> = [];
  const windows: Array<number | undefined> = [];
  const live: Array<{ text?: string; meta?: Record<string, unknown> }> = [];
  const { driver } = createScriptedHarnessDriver({
    id: 'oar-codex', continuationKey: 'codex',
    onPrompt: ({ emit, nextSeq }) => {
      for (const frame of frames) {
        emit({ kind: 'frame', sessionId: 'oar-codex', agentPath: [], seq: nextSeq(), receivedAt: Date.now(), ...frame });
      }
    },
  });
  const { store, cleanup } = createTestStore('leaf-usage-frames-');
  const watchdog = createTurnWatchdog(resolveTurnTimeoutPolicy({}), () => {});
  try {
    const result = await runDirectHarnessAttempt({
      mode: 'native', driver, rawCli: 'codex', cwd: process.cwd(), worktreeRoot: process.cwd(),
      env: {}, childEnv: {}, kernelSockPath: '', forceStripKernelSocket: true, requireProxyWhenKernelSock: false,
      security: { sandboxMode: 'read_only', permissionMode: 'supervised' },
      retainedDriverId: driver.id, retainedContinuationKey: driver.continuationKey, hasRootToken: false,
      rootTokenExpiresAtMs: null, localRuntime: null, reusableWarmHandle: null, resumeSid: null,
      attemptPrompt: 'test', watchdog, watchdogTimedOutReason: () => null, timeoutMs: 5000,
      params: { actor: { id: 'root', kind: 'root' }, store, peekedInbox: [], turnId: 't', turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }), live: { emit: (ev: typeof live[number]) => live.push(ev), emitDelta() {} } } as never,
      onStepContextTokens: (n, id, window) => { readings.push([n, id]); windows.push(window); },
    });
    assert.equal(result.exitCode, 0, result.error);
    return { readings, result, windows, live };
  } finally {
    watchdog.dispose();
    cleanup();
  }
}

it('Codex turn totals remain billable but only explicit context reaches the guard and settlement', async () => {
  for (const explicit of [false, true]) {
    const parsed = parseCodexStreamLine(JSON.stringify({
      type: 'turn.completed', final_response: 'ok',
      usage: { input_tokens: 220000, cached_input_tokens: 180000, output_tokens: 400, ...(explicit ? { context_tokens: 50000 } : {}) },
    }));
    const { readings, result } = await runUsageFrames([{
      frameType: parsed.frameType!, native: parsed.native, events: [...parsed.events],
    }]);
    assert.equal(result.usage?.inputTokens, 220000);
    assert.equal(result.usage?.cacheReadTokens, 180000);
    assert.equal(result.usage?.outputTokens, 400);
    assert.equal(result.usage?.contextTokens, explicit ? 50000 : undefined);
    assert.deepEqual(readings, explicit ? [[50000, undefined]] : []);
  }
});

it('ignore stale OAR context and forward assistant message identity on fresh streaming frames', async () => {
  const stale: RuntimeEventBody = { type: 'usage_updated', stale: true, contextWindow: 32_000, usageKind: 'cumulative_session',
    contextTokens: 220000, usage: { inputTokens: 0, outputTokens: 0, contextTokens: 220000 } };
  const end: RuntimeEventBody = { type: 'turn_ended', outcome: 'completed', finalText: 'ok' };
  const staleOnly = await runUsageFrames([{ frameType: 'oar/frame', native: {}, events: [stale, end] }]);
  assert.deepEqual(staleOnly.readings, []);
  assert.equal(staleOnly.result.usage?.contextTokens, undefined);
  assert.equal(staleOnly.result.contextWindowTokens, undefined);
  const step = (id: string, inputTokens: number) => ({
    frameType: 'oar/assistant', native: { type: 'assistant', message: { id } },
    events: [{ type: 'usage_updated', usageKind: 'step', contextTokens: 201000,
      usage: { inputTokens, outputTokens: 10, contextTokens: 201000 } } satisfies RuntimeEventBody],
  });
  const { readings, windows, result } = await runUsageFrames([
    { frameType: 'oar/frame', native: {}, events: [stale] },
    step('a', 201000), step('a', 0), step('b', 201000),
    { frameType: 'oar/frame', native: {}, events: [end] },
  ]);
  assert.deepEqual(windows, [undefined, undefined, undefined]);
  assert.equal(result.contextWindowTokens, undefined);
  assert.deepEqual(readings, [[201000, 'a'], [201000, 'a'], [201000, 'b']]);
});

it('direct root windows survive incomplete or stale frames and compaction only publishes metadata', async () => {
  const { result, windows, live } = await runUsageFrames([{
    frameType: 'oar/frame', native: {}, events: [
      { type: 'usage_updated', usageKind: 'turn_total', contextWindow: 258_400, usage: { inputTokens: 0, outputTokens: 0 } },
      { type: 'usage_updated', usageKind: 'step', contextTokens: 152_000, contextWindow: 0.5, usage: { inputTokens: 152_000, outputTokens: 20 } },
      { type: 'compaction_updated', phase: 'started' },
      { type: 'compaction_updated', phase: 'failed', reason: 'too short' },
      { type: 'usage_updated', usageKind: 'step', contextWindow: 32_000, contextTokens: 220_000, stale: true,
        usage: { inputTokens: 100, outputTokens: 10, costCents: 5, contextTokens: 220_000 } },
      { type: 'turn_ended', outcome: 'completed', finalText: 'ok' },
    ],
  }]);
  assert.deepEqual(windows, [258_400]);
  assert.equal(result.contextWindowTokens, 258_400);
  assert.equal(result.usage?.contextTokens, 152_000);
  assert.equal(result.usage?.costCents, 5);
  assert.deepEqual(live.map((ev) => (ev.meta?.nativeCompaction as { phase: string }).phase), ['started', 'failed']);
  assert.ok(live.every((ev) => ev.text === undefined));
});

it('a delegate retry drops the discarded window, keeps stale-frame spend and reports native compaction once', async () => {
  const { store, dir, cleanup } = createTestStore('leaf-context-retry-');
  const watchdog = createTurnWatchdog(resolveTurnTimeoutPolicy({}), () => {});
  const stepInterrupt = createStepBoundaryInterruptController(50, () => {});
  const live: Array<{ meta?: { nativeCompaction?: { phase: string } } }> = [];
  const readings: unknown[] = [];
  let calls = 0;
  try {
    const outcome = await executeDelegateMode({
      params: {
        actor: { id: 'w', kind: 'worker', workDir: dir, model: 'delegate:codex' }, peekedInbox: [], store,
        client: {}, tracesDir: dir, turnId: 't', sessionId: 's', turnAbort: new AbortController(),
        getInterrupted: () => ({ interrupted: false }),
        live: { emit: (ev: typeof live[number]) => live.push(ev), emitDelta() {} },
      } as never,
      rawCli: 'codex', engine: 'delegate:codex', wtInfo: { worktreeRoot: dir, delegateCwd: dir },
      env: {}, localRuntime: null, resumeSessionId: 'old', prompt: 'resume', buildFreshPrompt: () => 'fresh',
      timeoutMs: 5000, watchdog, stepInterrupt, toolKeys: createActiveToolKeyTracker(),
      stepCollector: createTurnStepCollector(), toolNameByCallId: new Map(), watchdogTimedOutReason: () => null,
      onStepContextTokens: (tokens, _id, window) => readings.push([tokens, window]),
      delegateExec: {
        async runDelegate(req, onEvent) {
          calls++;
          if (req.conversationId) {
            onEvent?.({ type: 'usage', contextWindow: 258_400, usage: { inputTokens: 50, contextTokens: 50 } });
            return { exitCode: 1, text: '', error: 'thread not found', usage: { inputTokens: 50, contextWindow: 258_400 } };
          }
          const start = { type: 'compaction_updated', phase: 'started', ts: 10 };
          const end = { type: 'compaction_updated', phase: 'completed', ts: 11 };
          const stale = { type: 'usage', stale: true, contextWindow: 32_000, usage: {
            inputTokens: 400, outputTokens: 20, contextTokens: 99_000, cacheReadTokens: 100, costUsd: 0.08, usageKind: 'step',
          } };
          onEvent?.(start);
          onEvent?.(stale);
          return { exitCode: 0, text: 'ok', externalSessionId: 'new', events: [start, end, stale] };
        },
      },
    });
    assert.equal(calls, 2);
    assert.deepEqual(readings, [[50, 258_400]]);
    assert.equal(outcome.contextWindowTokens, undefined);
    assert.equal(outcome.usage?.contextTokens, undefined);
    assert.equal(outcome.usage?.cacheReadTokens, 100);
    assert.equal(outcome.usage?.costCents, 8);
    assert.equal(outcome.capturedSessionId, 'new');
    assert.deepEqual(live.map((ev) => ev.meta?.nativeCompaction?.phase), ['started', 'completed']);
  } finally {
    stepInterrupt.dispose();
    watchdog.dispose();
    cleanup();
  }
});
