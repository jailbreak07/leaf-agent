import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  classifyFailure,
  createHarnessSession,
  detectAccountFatal,
  StreamJsonSessionSpi,
  type ControlOutcome,
  type HarnessCapabilities,
  type RuntimeEventBody,
} from '../src/index.ts';
import {
  createDeferred,
  createFakeSessionSpi,
  createScriptedSpawner,
} from './_test-helpers.ts';

const STREAM_BASE_CAPS: HarnessCapabilities = {
  transport: 'stdio',
  supportsPersistentSession: false,
  supportsResume: true,
  supportsFork: false,
  supportsSteer: 'none',
  supportsInteractiveApprovals: false,
  supportsUserQuestions: false,
  supportsArtifacts: false,
  attribution: 'attributed',
  queue: { durable: false },
  refusedOptions: {},
};

const resultLineAdapter = () => ({
  parseLine(line: string) {
    const parsed = JSON.parse(line) as { type?: string; text?: string };
    if (parsed.type === 'result') {
      return {
        frameType: 'test/result',
        native: parsed,
        events: [{ type: 'turn_ended' as const, outcome: 'completed' as const, finalText: parsed.text ?? '' }],
      };
    }
    return { frameType: 'test/other', native: parsed, events: [] };
  },
});

describe('SessionKernel subagent exit isolation', () => {
  it('does not settle root steerState or resolve turnSettledWaiters on subagent response(exited)', async () => {
    const fake = createFakeSessionSpi({ driverId: 'fake-subagent-exit', rootSessionId: 'root-1', externalSessionId: 'ext-nb2' });
    const session = createHarnessSession(fake.spi, { rootSessionId: 'root-1' });

    const p1 = await session.prompt({ inputId: 'root-turn-1', text: 'do work' });
    assert.equal(p1.ok, true);
    assert.equal(session.status().value.state, 'running');

    let interruptSettled = false;
    const interruptPromise = session
      .deliver({ inputId: 'root-steer-2', text: 'pivot now', when: 'interrupt' })
      .then((res) => {
        interruptSettled = true;
        return res;
      });
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(fake.calls.abort, ['steer']);
    assert.equal(interruptSettled, false);

    fake.emitRecord({
      kind: 'response',
      sessionId: 'root-1',
      agentPath: ['sub-1'],
      seq: fake.nextSeq(),
      receivedAt: 2_000,
      requestId: 'sub-exit-1',
      body: { status: 'exited', exitCode: 0, signal: null },
    });
    fake.emitRecord({
      kind: 'response',
      sessionId: 'child-session-2',
      agentPath: ['sub-1', 'sub-2'],
      seq: fake.nextSeq(),
      receivedAt: 2_010,
      requestId: 'sub-exit-2',
      body: { status: 'exited', exitCode: 1, signal: null },
    });

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(interruptSettled, false, 'subagent exited must NOT prematurely resolve root turnSettledWaiters');
    assert.deepEqual(fake.calls.prompt, ['root-turn-1'], 'subagent exited must NOT dispatch buffered steer prompt');
    assert.equal(session.status().value.state, 'running', 'root session must remain running after subagent exit');

    fake.emitFrame([{ type: 'turn_ended', outcome: 'cancelled' }]);
    const interruptRes = await interruptPromise;
    assert.deepEqual(interruptRes, { landed: 'interrupted_and_prompted', inputId: 'root-steer-2' });
    assert.deepEqual(fake.calls.prompt, ['root-turn-1', 'root-steer-2']);

    await session.dispose();
  });

  it('does not prematurely resolve rootToolsIdleWaiters on subagent response(exited), but resolves on root response(exited)', async () => {
    const fake = createFakeSessionSpi({ driverId: 'fake-subagent-exit', rootSessionId: 'root-1', externalSessionId: 'ext-nb2' });
    const session = createHarnessSession(fake.spi, { rootSessionId: 'root-1' });

    await session.prompt({ inputId: 'root-tool-turn', text: 'run tool' });
    fake.emitFrame([{ type: 'tool_started', callId: 'call-root-1', toolName: 'bash', writing: true }]);

    let steerResolved = false;
    const steerPromise = session
      .deliver({ inputId: 'root-after-tool', text: 'next step', when: 'interrupt', maxWaitForToolsMs: 5_000 })
      .then((res) => {
        steerResolved = true;
        return res;
      });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(fake.calls.abort.length, 0, 'should wait for active root tool before aborting');

    fake.emitRecord({
      kind: 'response',
      sessionId: 'child-sess-9',
      agentPath: ['sub-worker'],
      seq: fake.nextSeq(),
      receivedAt: 3_000,
      requestId: 'sub-worker-exit',
      body: { status: 'exited', exitCode: 0, signal: null },
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fake.calls.abort.length, 0, 'subagent exited must NOT unblock rootToolsIdleWaiters');
    assert.equal(steerResolved, false);

    fake.emitRecord({
      kind: 'response',
      sessionId: 'ext-nb2',
      agentPath: [],
      seq: fake.nextSeq(),
      receivedAt: 3_050,
      requestId: 'root-proc-exit',
      body: { status: 'exited', exitCode: 1, signal: null },
    });
    await steerPromise;
    assert.equal(steerResolved, true, 'root exited (agentPath: []) must settle pending waiters');
    assert.equal(
      session.status().value.state,
      'exited',
      'NB4: root response(exited) carrying spi.externalSessionId must normalize to rootSessionId and transition fold-state lifecycle to exited',
    );
    assert.equal(session.summary().exitCode, 1);

    await session.dispose();
  });
});

describe('SessionKernel.deliver() abort deadline and turn generation guard', () => {
  it('returns unreachable within bounded deadline when spi.abort() hangs forever without turn_ended', async () => {
    const { spi, calls } = createFakeSessionSpi({
      driverId: 'fake-hung-abort',
      rootSessionId: 'root-abort',
      onAbort: () => new Promise<ControlOutcome>(() => {}),
    });
    const session = createHarnessSession(spi, { cancelGraceMs: 60 });

    await session.prompt({ inputId: 'turn-1', text: 'initial work' });

    const started = Date.now();
    const outcome = await session.deliver({
      inputId: 'steer-hung-1',
      text: 'new instruction',
      when: 'interrupt',
      maxWaitForSettleMs: 90,
    });
    const elapsedMs = Date.now() - started;

    assert.equal(outcome.landed, 'rejected');
    if (outcome.landed === 'rejected') assert.equal(outcome.code, 'unreachable');
    assert.ok(calls.abort.length >= 1, 'spi.abort must have been invoked');
    assert.ok(elapsedMs < 1_000, `deliver() must not hang on stuck spi.abort() (took ${elapsedMs}ms)`);
  });

  it('returns unreachable within bounded deadline even when turn_ended arrives if spi.abort() never resolves', async () => {
    const { spi, calls } = createFakeSessionSpi({
      driverId: 'fake-hung-abort',
      rootSessionId: 'root-abort',
      onAbort: (_reason, emitFrame) => {
        emitFrame([{ type: 'turn_ended', outcome: 'cancelled' }]);
        return new Promise<ControlOutcome>(() => {});
      },
    });
    const session = createHarnessSession(spi, { cancelGraceMs: 60 });

    await session.prompt({ inputId: 'turn-1', text: 'initial work' });

    const started = Date.now();
    const outcome = await session.deliver({
      inputId: 'steer-hung-2',
      text: 'new instruction',
      when: 'interrupt',
      maxWaitForSettleMs: 90,
    });
    const elapsedMs = Date.now() - started;

    assert.equal(outcome.landed, 'rejected');
    if (outcome.landed === 'rejected') assert.equal(outcome.code, 'unreachable');
    assert.deepEqual(calls.prompt, ['turn-1'], 'must not dispatch second prompt after hung abort timeout');
    assert.ok(elapsedMs < 1_000, `deliver() must respect absolute deadline even after turn_ended (took ${elapsedMs}ms)`);
  });

  it('rejects stale re-prompt grant when a newer turn starts before deliver() microtask resumes', async () => {
    let sessionRef: ReturnType<typeof createHarnessSession> | null = null;
    const { spi, calls } = createFakeSessionSpi({
      driverId: 'fake-hung-abort',
      rootSessionId: 'root-abort',
      onAbort: (_reason, emitFrame) => {
        emitFrame([{ type: 'turn_ended', outcome: 'cancelled' }]);
        void sessionRef?.prompt({ inputId: 'turn-2-racer', text: 'racer prompt' });
        return { ok: true, requestId: 'abort-1' };
      },
    });
    const session = createHarnessSession(spi, { cancelGraceMs: 60 });
    sessionRef = session;

    await session.prompt({ inputId: 'turn-1', text: 'initial work' });

    const outcome = await session.deliver({
      inputId: 'steer-stale',
      text: 'stale steer',
      when: 'interrupt',
      maxWaitForSettleMs: 200,
    });

    assert.equal(outcome.landed, 'rejected');
    if (outcome.landed === 'rejected') assert.equal(outcome.code, 'cancelled');
    assert.deepEqual(calls.prompt, ['turn-1', 'turn-2-racer'], 'stale steer grant MUST NOT call prompt() over turn-2-racer');
  });

  it('rejects stale re-prompt grant when abort("stop") supersedes right after turn_ended', async () => {
    let sessionRef: ReturnType<typeof createHarnessSession> | null = null;
    const { spi, calls } = createFakeSessionSpi({
      driverId: 'fake-hung-abort',
      rootSessionId: 'root-abort',
      onAbort: (_reason, emitFrame) => {
        emitFrame([{ type: 'turn_ended', outcome: 'cancelled' }]);
        void sessionRef?.abort('stop');
        return { ok: true, requestId: 'abort-1' };
      },
    });
    const session = createHarnessSession(spi, { cancelGraceMs: 60 });
    sessionRef = session;

    await session.prompt({ inputId: 'turn-1', text: 'initial work' });

    const outcome = await session.deliver({
      inputId: 'steer-stopped',
      text: 'should be rejected',
      when: 'interrupt',
      maxWaitForSettleMs: 200,
    });

    assert.equal(outcome.landed, 'rejected');
    if (outcome.landed === 'rejected') assert.equal(outcome.code, 'cancelled');
    assert.deepEqual(calls.prompt, ['turn-1'], 'stale steer grant MUST NOT re-prompt after stop');
  });
});

describe('SessionKernel sealing during async spi.dispose()', () => {
  it('rejects all concurrent control and deliver calls immediately during pending spi.dispose() without touching SPI, arming reclaim timers, or hanging waiters', async () => {
    const disposeGate = createDeferred<void>();
    const { spi, calls } = createFakeSessionSpi({ disposeDeferred: disposeGate });
    const session = createHarnessSession(spi, { cancelGraceMs: 50 });

    await session.prompt({ inputId: 'turn-1', text: 'working' });
    assert.equal(session.status().value.state, 'running');
    assert.equal(session.isSealed, false);

    const sealPromise = session.seal({ reason: 'dispose_window_test' });
    assert.equal(session.isSealed, true, 'isSealed must immediately report true while sealing');
    assert.equal(session.status().value.state, 'exited', 'status() must immediately report exited while sealing');

    const promptCountBefore = calls.prompt.length;
    const abortCountBefore = calls.abort.length;

    const [pRes, sRes, qRes, wRes, aRes, permRes, stopTaskRes, dNow, dAfter, dInterrupt] = await Promise.all([
      session.prompt({ inputId: 'p-during-dispose', text: 'late prompt' }),
      session.steer({ inputId: 's-during-dispose', text: 'late steer' }),
      session.queue({ inputId: 'q-during-dispose', text: 'late queue' }),
      session.withdraw('q-during-dispose'),
      session.abort('stop'),
      session.setPermissionMode('supervised'),
      session.stopTask('bg-1'),
      session.deliver({ inputId: 'd-now', text: 'now', when: 'now' }),
      session.deliver({ inputId: 'd-after', text: 'after', when: 'after_turn' }),
      session.deliver({ inputId: 'd-interrupt', text: 'interrupt during dispose', when: 'interrupt', maxWaitForSettleMs: 5_000 }),
    ]);

    for (const res of [pRes, sRes, qRes, wRes, aRes, permRes, stopTaskRes]) {
      assert.equal(res.ok, false);
      assert.equal(res.code, 'unreachable');
    }
    for (const d of [dNow, dAfter, dInterrupt]) {
      assert.equal(d.landed, 'rejected');
      if (d.landed === 'rejected') assert.equal(d.code, 'sealed');
    }

    assert.equal(calls.prompt.length, promptCountBefore, 'SPI prompt must not be invoked while sealing');
    assert.equal(calls.steer.length, 0, 'SPI steer must not be invoked while sealing');
    assert.equal(calls.queue.length, 0, 'SPI queue must not be invoked while sealing');
    assert.equal(calls.withdraw.length, 0, 'SPI withdraw must not be invoked while sealing');
    assert.equal(calls.abort.length, abortCountBefore, 'SPI abort must not be invoked while sealing');
    assert.equal(calls.setPermissionMode.length, 0, 'SPI setPermissionMode must not be invoked while sealing');
    assert.equal(calls.stopTask.length, 0, 'SPI stopTask must not be invoked while sealing');

    await new Promise((r) => setTimeout(r, 90));
    assert.equal(calls.abort.length, abortCountBefore, 'no orphan reclaimTimer may fire spi.abort() during sealing');

    disposeGate.resolve();
    const summary = await sealPromise;
    assert.equal(summary.sealed, true);
    assert.equal(calls.dispose, 1);
  });

  it('sealing wakes in-flight deliver({ when: "interrupt" }) immediately even if spi.abort() never resolves and rejects re-entrant calls during onSeal flush', async () => {
    const disposeGate = createDeferred<void>();
    const { spi, calls, emitFrame } = createFakeSessionSpi({
      disposeDeferred: disposeGate,
      onAbort: () => new Promise<ControlOutcome>(() => {}),
    });
    const session = createHarnessSession(spi, { cancelGraceMs: 60 });

    let reentrantPromptRes: ControlOutcome | null = null;
    let reentrantIsSealed = false;
    let reentrantSealPromise: Promise<unknown> | null = null;

    session.events(
      (ev) => {
        if (ev.type === 'text_delta' && ev.text === 'buffered-before-seal') {
          reentrantIsSealed = session.isSealed;
          reentrantSealPromise = session.seal({ reason: 'reentrant' });
          void session.prompt({ inputId: 'reentrant-prompt', text: 'must fail' }).then((r) => {
            reentrantPromptRes = r;
          });
        }
      },
      { coalesceTextMs: 500 },
    );

    await session.prompt({ inputId: 'turn-1', text: 'running turn' });
    emitFrame([{ type: 'text_delta', text: 'buffered-before-seal' }]);

    const started = Date.now();
    const deliverPromise = session.deliver({
      inputId: 'interrupt-1',
      text: 'new direction',
      when: 'interrupt',
      maxWaitForSettleMs: 5_000,
    });

    await new Promise((r) => setTimeout(r, 15));
    const sealPromise = session.seal({ reason: 'close_during_interrupt' });

    const deliverOutcome = await deliverPromise;
    const elapsedMs = Date.now() - started;

    assert.equal(deliverOutcome.landed, 'rejected');
    assert.ok(elapsedMs < 1_000, `deliver() must wake immediately on seal(), took ${elapsedMs}ms`);
    assert.equal(reentrantIsSealed, true, 'isSealed must already be true during synchronous onSeal() observer flush');
    assert.ok(reentrantSealPromise !== null);

    await new Promise((r) => setTimeout(r, 15));
    assert.ok(reentrantPromptRes !== null);
    assert.equal((reentrantPromptRes as ControlOutcome).ok, false);
    assert.deepEqual(calls.prompt, ['turn-1'], 're-entrant prompt during onSeal flush must not hit SPI');

    disposeGate.resolve();
    const [s1, s2] = await Promise.all([sealPromise, reentrantSealPromise]);
    assert.strictEqual(s1, s2, 're-entrant seal() during onSeal must resolve to the exact same summary');
    assert.equal(calls.dispose, 1, 'spi.dispose() must run exactly once even with re-entrant seal()');
  });
});

describe('SessionKernel spontaneous turn_started preservation', () => {
  it('deliver({ when: "interrupt" }) survives delayed anonymous turn_started and re-prompts pendingSteer on turn_ended', async () => {
    const { spi, calls, emitFrame } = createFakeSessionSpi({ emitTurnStartedOnPrompt: 'request_only' });
    const session = createHarnessSession(spi, { cancelGraceMs: 200 });

    await session.prompt({ inputId: 'p1', text: 'first prompt' });
    assert.equal(session.status().value.state, 'running');

    const deliverPromise = session.deliver({
      inputId: 'steer-2',
      text: 'override task',
      when: 'interrupt',
      maxWaitForSettleMs: 1_000,
    });

    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(calls.abort, ['steer']);

    emitFrame([{ type: 'turn_started', spontaneous: true }]);
    emitFrame([{ type: 'turn_ended', outcome: 'cancelled' }]);

    const outcome = await deliverPromise;
    assert.equal(outcome.landed, 'interrupted_and_prompted', `expected interrupted_and_prompted, got ${JSON.stringify(outcome)}`);
    assert.equal(outcome.inputId, 'steer-2');
    assert.deepEqual(calls.prompt, ['p1', 'steer-2'], 'pendingSteer must be dispatched after turn_ended');
  });

  it('preserves reclaimTimer escalation to stop when delayed anonymous turn_started arrives while cancelling', async () => {
    const escalated = createDeferred<void>();
    const { spi, calls, emitFrame } = createFakeSessionSpi({
      emitTurnStartedOnPrompt: 'request_only',
      onAbort: (reason) => {
        if (reason === 'stop') escalated.resolve();
      },
    });
    const session = createHarnessSession(spi, { cancelGraceMs: 60 });

    await session.prompt({ inputId: 'p1', text: 'stuck turn' });
    await session.abort('close');
    assert.deepEqual(calls.abort, ['close']);

    emitFrame([{ type: 'turn_started', spontaneous: true }]);

    await Promise.race([
      escalated.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('reclaimTimer did not escalate to stop')), 2_000)),
    ]);
    assert.deepEqual(calls.abort, ['close', 'stop'], 'reclaimTimer must still escalate to stop after delayed spontaneous turn_started');

    await session.dispose();
  });

  it('still starts and tracks a genuine spontaneous turn when session is idle/settled', async () => {
    const escalated = createDeferred<void>();
    const { spi, calls, emitFrame } = createFakeSessionSpi({
      onAbort: (reason) => {
        if (reason === 'stop') escalated.resolve();
      },
    });
    const session = createHarnessSession(spi, { cancelGraceMs: 60 });

    assert.equal(session.status().value.state, 'idle');
    emitFrame([{ type: 'turn_started', spontaneous: true }]);
    assert.equal(session.status().value.state, 'running');

    await session.abort('close');
    assert.deepEqual(calls.abort, ['close']);
    await Promise.race([
      escalated.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('reclaimTimer did not escalate to stop')), 2_000)),
    ]);
    assert.deepEqual(calls.abort, ['close', 'stop']);

    await session.dispose();
  });
});

describe('SPI memory bounds, account_fatal, post-result non-zero exit, and SessionKernel races (Wave 3)', () => {
  it('P0-4: detectAccountFatal and classifyFailure preserve code="account_fatal" and never downgrade to unknown', () => {
    const f1 = detectAccountFatal('Account suspended for policy violation');
    assert.ok(f1);
    assert.equal(f1.kind, 'account_fatal');
    assert.equal(f1.code, 'account_fatal');

    const f2 = classifyFailure({ code: 'ACCOUNT_FATAL_403', message: 'Upstream rejected request' });
    assert.equal(f2.kind, 'account_fatal');
    assert.equal(f2.code, 'ACCOUNT_FATAL_403');

    const f3 = classifyFailure({ code: 'account_fatal', message: 'opaque upstream error' });
    assert.equal(f3.kind, 'account_fatal');
    assert.equal(f3.code, 'account_fatal');

    const f4 = classifyFailure({ kind: 'account_fatal', message: 'generic provider denial' });
    assert.equal(f4.kind, 'account_fatal');
    assert.equal(f4.code, 'account_fatal');
  });

  it('P0-4: StreamJsonSessionSpi surfaces non-zero exit after optimistic result(completed) instead of swallowing it', async (t) => {
    const spawner = createScriptedSpawner((_req, ctrl) => {
      setImmediate(() => {
        ctrl.stdout.write(`${JSON.stringify({ type: 'result', text: 'optimistic ok' })}\n`);
        setTimeout(() => {
          ctrl.stderr.write('fatal crash during shutdown');
          ctrl.close(137, null);
        }, 15);
      });
    });

    const spi = new StreamJsonSessionSpi({
      driverId: 'test-stream',
      capabilities: STREAM_BASE_CAPS,
      spawner,
      buildTurnSpawn: () => ({ bin: 'fake', args: [], cwd: process.cwd(), env: {} }),
      createLineAdapter: resultLineAdapter,
    });
    const session = createHarnessSession(spi);
    const turnEnds: Array<{ outcome: string; failureKind?: string; postResultExit?: boolean; exitCode?: number | null }> = [];
    session.subscribeRaw((rec) => {
      if (rec.kind !== 'frame') return;
      for (const ev of rec.events) {
        if (ev.type === 'turn_ended') {
          const nat = rec.native as { postResultExit?: boolean; exitCode?: number | null } | null;
          turnEnds.push({
            outcome: ev.outcome,
            failureKind: ev.failure?.kind,
            postResultExit: nat?.postResultExit,
            exitCode: nat?.exitCode,
          });
        }
      }
    });

    const res = await session.prompt({ inputId: 'in-1', text: 'go' });
    assert.equal(res.ok, true);
    await t.waitFor(() => assert.equal(turnEnds.length, 2), { timeout: 5_000 });

    assert.equal(turnEnds.length, 2, 'must emit post-result failure turn_ended when subprocess exits non-zero');
    assert.equal(turnEnds[0]!.outcome, 'completed');
    assert.equal(turnEnds[1]!.outcome, 'failed');
    assert.equal(turnEnds[1]!.postResultExit, true);
    assert.equal(turnEnds[1]!.exitCode, 137);
    assert.equal(turnEnds[1]!.failureKind, 'runtime_exited');
    assert.equal(session.foldedState().value.lastFailure?.kind, 'runtime_exited');
    await session.dispose();
  });

  it('P0-2: StreamJsonSessionSpi and HarnessSessionKernel bound retained memory including events & bodies', async () => {
    const spawner = createScriptedSpawner((_req, ctrl) => {
      setImmediate(() => {
        for (let i = 0; i < 40; i += 1) {
          ctrl.stdout.write(`${JSON.stringify({ idx: i, text: 'A'.repeat(40), rawBlob: 'B'.repeat(500) })}\n`);
        }
        ctrl.close(0, null);
      });
    });

    const spi = new StreamJsonSessionSpi({
      driverId: 'test-mem',
      capabilities: STREAM_BASE_CAPS,
      spawner,
      retainedBytes: 2048,
      maxRetainedRecords: 20,
      buildTurnSpawn: () => ({ bin: 'fake', args: [], cwd: process.cwd(), env: {} }),
      createLineAdapter: () => ({
        parseLine(line: string) {
          const parsed = JSON.parse(line) as { idx: number; text: string; rawBlob: string };
          return { frameType: 'test/chunk', native: parsed, events: [{ type: 'text_delta', text: parsed.text }] };
        },
      }),
    });
    const kernel = createHarnessSession(spi, { retainedBytes: 2048 });
    await kernel.prompt({ inputId: 'mem-1', text: 'stream big' });
    await new Promise((r) => setTimeout(r, 40));

    const spiRecords = spi.records();
    const kernelRecords = kernel.records();
    assert.ok(spiRecords.length > 0 && spiRecords.length < 20, `expected bounded SPI records, got ${spiRecords.length}`);
    assert.ok(kernelRecords.length > 0 && kernelRecords.length < 20, `expected bounded Kernel records, got ${kernelRecords.length}`);

    const spiTotalBytes = spiRecords.reduce((sum, r) => sum + Buffer.byteLength(JSON.stringify(r), 'utf8'), 0);
    const kernelTotalBytes = kernelRecords.reduce((sum, r) => sum + Buffer.byteLength(JSON.stringify(r), 'utf8'), 0);
    assert.ok(spiTotalBytes < 6_000, `SPI retained bytes must stay bounded, got ${spiTotalBytes}`);
    assert.ok(kernelTotalBytes < 6_000, `Kernel retained bytes must stay bounded, got ${kernelTotalBytes}`);
    await kernel.dispose();
  });

  it('P0-4: HarnessSessionKernel uses this.now(), respects inputId in turn_settled, and guards generation across tool-idle & reclaim', async () => {
    let fakeNow = 10_000;
    const fake = createFakeSessionSpi({
      driverId: 'fake-gen',
      rootSessionId: 'sess-gen',
      externalSessionId: 'sess-gen',
      capabilities: STREAM_BASE_CAPS,
    });
    const kernel = createHarnessSession(fake.spi, {
      rootSessionId: 'sess-gen',
      now: () => fakeNow,
      cancelGraceMs: 50,
    });

    await kernel.prompt({ inputId: 'turn-1', text: 'first' });
    fake.emitFrame([{ type: 'tool_started', callId: 'c1', toolName: 'bash', input: { raw: {} } }]);

    const intPromise = kernel.deliver({
      inputId: 'turn-int',
      text: 'interrupt me',
      when: 'interrupt',
      maxWaitForToolsMs: 200,
    });
    await kernel.abort('stop');
    fake.emitFrame([{ type: 'tool_ended', callId: 'c1', toolName: 'bash', output: { raw: {} } }]);
    fake.emitFrame([{ type: 'turn_ended', outcome: 'cancelled' }]);

    const intRes = await intPromise;
    assert.equal(intRes.landed, 'rejected');
    assert.equal(intRes.code, 'cancelled');
    assert.deepEqual(fake.calls.prompt, ['turn-1'], 'superseded interrupt must NOT prompt after abort(stop) during tool idle');

    await kernel.prompt({ inputId: 'turn-2', text: 'second' });
    const abortsBefore = fake.calls.abort.length;
    fake.emitFrame([{ type: 'turn_ended', outcome: 'completed', inputId: 'turn-1' } as RuntimeEventBody]);
    await kernel.abort('stop');
    assert.equal(fake.calls.abort.length, abortsBefore + 1, 'stale turn_ended with old inputId must not settle active turn-2');
    fake.emitFrame([{ type: 'turn_ended', outcome: 'cancelled', inputId: 'turn-2' } as RuntimeEventBody]);

    await kernel.prompt({ inputId: 'turn-3', text: 'third' });
    const abortsBeforeT3 = fake.calls.abort.length;
    const d3 = kernel.deliver({
      inputId: 'turn-3-int',
      text: 'interrupt 3',
      when: 'interrupt',
      maxWaitForSettleMs: 60,
    });
    fake.emitFrame([{ type: 'turn_started', inputId: 'turn-4' }]);
    fakeNow += 1_000;
    const d3Res = await d3;
    assert.equal(d3Res.landed, 'rejected');
    assert.deepEqual(fake.calls.abort.slice(abortsBeforeT3), ['steer'], 'stale timeout reclaim must NOT abort newer turn-4');

    await kernel.dispose();
  });

  it('B1: suppresses postResultExit failure during prior-turn killTree teardown and stamps inputId on stream-json/turn_ended frames', async (t) => {
    let spawnCount = 0;
    const spawner = createScriptedSpawner((_req, ctrl) => {
      spawnCount += 1;
      const turnNum = spawnCount;
      if (turnNum === 1) {
        setImmediate(() => ctrl.stdout.write(`${JSON.stringify({ type: 'result', text: 'turn 1 done' })}\n`));
      } else {
        setImmediate(() => {
          ctrl.stdout.write(`${JSON.stringify({ type: 'result', text: 'turn 2 done' })}\n`);
          setTimeout(() => ctrl.close(0, null), 10);
        });
      }
    }, { basePid: 20_000 });

    const spi = new StreamJsonSessionSpi({
      driverId: 'test-b1',
      capabilities: STREAM_BASE_CAPS,
      spawner,
      cancelGraceMs: 50,
      buildTurnSpawn: () => ({ bin: 'fake', args: [], cwd: process.cwd(), env: {} }),
      createLineAdapter: resultLineAdapter,
    });
    const session = createHarnessSession(spi);
    const allTurnEnds: Array<{ frameType: string; outcome: string; postResultExit?: boolean; inputId?: string }> = [];
    session.subscribeRaw((rec) => {
      if (rec.kind !== 'frame') return;
      const nat = rec.native && typeof rec.native === 'object'
        ? (rec.native as { postResultExit?: boolean; inputId?: string })
        : null;
      for (const ev of rec.events) {
        if (ev.type === 'turn_ended') {
          allTurnEnds.push({ frameType: rec.frameType, outcome: ev.outcome, postResultExit: nat?.postResultExit, inputId: nat?.inputId });
        }
      }
    });

    const p1 = await session.prompt({ inputId: 'turn-b1-1', text: 'first' });
    assert.equal(p1.ok, true);
    await t.waitFor(() => assert.equal(allTurnEnds.length, 1), { timeout: 5_000 });

    const p2 = await session.prompt({ inputId: 'turn-b1-2', text: 'second' });
    assert.equal(p2.ok, true);
    await t.waitFor(() => assert.equal(allTurnEnds.length, 2), { timeout: 5_000 });

    assert.equal(spawnCount, 2, 'Turn 2 must spawn after Turn 1 killTree teardown');
    assert.equal(
      allTurnEnds.some((e) => e.postResultExit === true),
      false,
      'killTree teardown of completed Turn 1 must NOT emit spurious postResultExit failure frame',
    );
    assert.deepEqual(allTurnEnds.map((e) => e.outcome), ['completed', 'completed']);
    await session.dispose();

    const postSpawner = createScriptedSpawner((_req, ctrl) => {
      setImmediate(() => {
        ctrl.stdout.write(`${JSON.stringify({ type: 'result', text: 'ok' })}\n`);
        setTimeout(() => {
          ctrl.stderr.write('crash after result');
          ctrl.close(1, null);
        }, 10);
      });
    });
    const spi2 = new StreamJsonSessionSpi({
      driverId: 'test-b1-id',
      capabilities: STREAM_BASE_CAPS,
      spawner: postSpawner,
      buildTurnSpawn: () => ({ bin: 'fake', args: [], cwd: process.cwd(), env: {} }),
      createLineAdapter: resultLineAdapter,
    });
    const postFrames: Array<{ postResultExit?: boolean; inputId?: string }> = [];
    spi2.subscribeRaw((rec) => {
      if (rec.kind === 'frame' && rec.frameType === 'stream-json/turn_ended') {
        const nat = rec.native as { postResultExit?: boolean; inputId?: string } | null;
        postFrames.push({ postResultExit: nat?.postResultExit, inputId: nat?.inputId });
      }
    });
    await spi2.prompt({ inputId: 'stamped-turn-99', text: 'go' });
    await t.waitFor(() => assert.equal(postFrames.length, 1), { timeout: 5_000 });
    assert.equal(postFrames.length, 1);
    assert.equal(postFrames[0]!.postResultExit, true);
    assert.equal(postFrames[0]!.inputId, 'stamped-turn-99');
    await spi2.dispose();
  });
});
