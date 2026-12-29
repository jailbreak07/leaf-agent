import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createExecdClient } from '../../execd/src/index.ts';
import { createTestExecdDaemon } from './helpers/execd.ts';
import { waitFor } from './helpers/async.ts';
import { createTestKernel } from './helpers/kernel.ts';
import { AgyStreamJsonDriver, createHarnessDriverRegistry } from '../../harness/src/index.ts';
import { KernelClient, KernelServer, openKernelDb, readTraceText } from '../../kernel/src/index.ts';
import { resolveIpcEndpoint } from '../../platform/src/index.ts';
import {
  BoundaryClient,
  createActiveToolKeyTracker,
  createHarnessContextGuard,
  createStepBoundaryInterruptController,
  createTurnWatchdog,
  DEFAULT_TURN_TIMEOUT_POLICY,
  DeterministicMockProvider,
  findPriorDelegateSession,
  findPriorTurnRetryFromStore,
  isNonRetryableInterruptReason,
  ProviderHttpError,
  ReadOnlyLocalStore,
  runTurnLoop,
  type DelegateExecutionRequest,
  type DelegateExecutor,
  type ModelProvider,
} from '../src/index.ts';
import {
  clearEmittedCompactHints,
  consumeOneShotCompactHint,
  compactHintMetadata,
  restoreCompactHints,
} from '../src/pi-core/compact.ts';
import {
  captureStepCollectorCheckpoint,
  getStepCollectorStepsSince,
  resetStepCollector,
} from '../src/harness-turn-executors.ts';
import { createTurnStepCollector } from '../src/harness-turn-helpers.ts';
import { assertRecord } from './helpers/records.ts';
import { makeTestHarnessEnv, makeTmpDir } from './helpers/tmp.ts';

function makeEnv(tmpDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return makeTestHarnessEnv(tmpDir, {
    LEAF_COMPACT_HARD_INTERRUPT_STEP_GRACE_MS: '200',
    ...extra,
  });
}

describe('Delegate mid-turn ctx compact disconnect fix & runner-loop maxLoopSteps non-retryable', () => {
  it('delegate:agy mid-turn compact clears stale externalSessionId, preserves cumulative delta, injects <compact-handoff> & compactAtTokens notice', async () => {
    const dir = makeTmpDir('leaf-i3542-b4-del-sim-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    const settingsPath = path.join(dir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ compactAtTokens: 60_000 }), 'utf8');

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    const seenReqs: DelegateExecutionRequest[] = [];
    let turnNum = 0;

    const fakeDelegate: DelegateExecutor = {
      async runDelegate(req) {
        turnNum += 1;
        seenReqs.push({ ...req });

        if (turnNum === 1) {
          return {
            exitCode: 0,
            text: 'turn 1 pre-compact work done',
            externalSessionId: 'del-sim-old-1',
            usage: { inputTokens: 20_000, outputTokens: 1_000, cacheReadTokens: 0, contextTokens: 20_000, costCents: 10 },
            endedByCtxPost: true,
          };
        }
        if (turnNum === 2) {
          // Cumulative session totals: delta = +45k input, +2k output, +10k cacheRead => 55k contextTokens >= 50k threshold
          return {
            exitCode: 0,
            text: 'turn 2 approached compactAtTokens',
            externalSessionId: 'del-sim-old-1',
            usage: { inputTokens: 65_000, outputTokens: 3_000, cacheReadTokens: 10_000, contextTokens: 55_000, costCents: 25 },
            endedByCtxPost: true,
          };
        }
        if (turnNum === 3) {
          // Mid-turn ctx compact committed by the delegate worker, then final result still carries old externalSessionId!
          await admin.request({
            op: 'compact.commit',
            compact: {
              actorId: 'w-del-agy',
              turnId: req.runtimeEnv?.LEAF_TURN_ID,
              leaseEpoch: Number(req.runtimeEnv?.LEAF_LEASE_EPOCH),
              notes: [{ content: 'Delegate handoff anchor: packages/runner/src/harness-turn-runner.ts:477 verified' }],
              skipDream: true,
            },
          });
          // Cumulative session totals: delta must be 145k-65k=80k input, 6k-3k=3k output, 30k-10k=20k cacheRead, 45-25=20 cents
          return {
            exitCode: 0,
            text: 'turn 3 compacted mid-turn',
            externalSessionId: 'del-sim-old-1',
            usage: { inputTokens: 145_000, outputTokens: 6_000, cacheReadTokens: 30_000, costCents: 45 },
            endedByCtxPost: true,
          };
        }
        if (turnNum === 4) {
          return {
            exitCode: 0,
            text: 'turn 4 fresh post-compact session completed',
            externalSessionId: 'del-sim-fresh-2',
            usage: { inputTokens: 12_000, outputTokens: 800, cacheReadTokens: 0, costCents: 6 },
            endedByCtxPost: true,
          };
        }
        return {
          exitCode: 0,
          text: 'turn 5 resumed fresh post-compact session',
          externalSessionId: 'del-sim-fresh-2',
          usage: { inputTokens: 20_000, outputTokens: 1_200, cacheReadTokens: 6_000, costCents: 9 },
          endedByCtxPost: true,
        };
      },
    };

    try {
      await admin.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle', budgetCents: 10_000 });
      await admin.upsertActor({
        id: 'w-del-agy',
        kind: 'worker',
        name: 'DelAgyProject',
        parentId: 'root',
        status: 'idle',
        model: 'delegate:agy',
        workDir: dir,
        budgetCents: 10_000,
      });

      const postAndRun = async (idx: number, text: string) => {
        await admin.postInbox({
          targetActorId: 'w-del-agy',
          senderId: 'root',
          kind: 'message',
          payload: { text },
        });
        return await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: 'w-del-agy',
          sessionId: `del-cmp-${idx}`,
          settingsPath,
          delegateExecutor: fakeDelegate,
          requireSandboxedDelegate: true,
        });
      };

      // Turn 1: fresh session, no compact hint
      const r1 = await postAndRun(1, 'Step 1 task');
      assert.equal(r1.status, 'completed');
      assert.equal(r1.externalSessionId, 'del-sim-old-1');
      assert.equal(seenReqs[0]!.externalSessionId, null);
      assert.equal(seenReqs[0]!.prompt.includes('<sys kind="compact_hint"'), false);

      // Turn 2: resumes del-sim-old-1, prior contextTokens=20k (< 65% of 60k) -> no compact hint yet
      const r2 = await postAndRun(2, 'Step 2 task');
      assert.equal(r2.status, 'completed');
      assert.equal(seenReqs[1]!.externalSessionId, 'del-sim-old-1');
      assert.equal(seenReqs[1]!.prompt.includes('<sys kind="compact_hint"'), false);

      // Turn 3: resumes del-sim-old-1, prior contextTokens=55k (>= 90% of 60k) -> 90% <sys kind="compact_hint"> injected; runs ctx compact mid-turn
      const r3 = await postAndRun(3, 'Step 3 task');
      assert.equal(r3.status, 'completed');
      assert.equal(seenReqs[2]!.externalSessionId, 'del-sim-old-1');
      assert.ok(seenReqs[2]!.prompt.includes('<sys kind="compact_hint" level="90%" used="55k" cap="60k"'), 'delegate at 90% compactAtTokens must receive 90% compact_hint');
      assert.equal(seenReqs[2]!.prompt.includes('<harness-context-threshold>'), false);
      assert.equal(r3.externalSessionId, undefined, 'compacted delegate turn must NOT return invalidated old externalSessionId');
      assert.equal(r3.usage?.inputTokens, 80_000, 'Wave 1-A1 delta inputTokens must subtract 65k watermark from 145k');
      assert.equal(r3.usage?.outputTokens, 3_000, 'Wave 1-A1 delta outputTokens must subtract 3k from 6k');
      assert.equal(r3.usage?.cacheReadTokens, 20_000, 'Wave 1-A1 delta cacheReadTokens must subtract 10k from 30k');
      assert.equal(r3.usage?.costCents, 20, 'Wave 1-A1 delta costCents must subtract 25 from 45');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const msgs = ro.messages.listByActor('w-del-agy');
        const t3Msg = msgs.find((m) => m.id === 'msg:del-cmp-3:delegate1');
        assert.ok(t3Msg, 'turn 3 delegate message row must exist');
        assert.equal(t3Msg.meta?.compactedInTurn, true, 'turn 3 delegate row must be marked compactedInTurn');
        assert.ok(typeof t3Msg.meta?.compactBoundaryId === 'string' && t3Msg.meta.compactBoundaryId !== 'genesis');
        assert.equal(t3Msg.meta?.externalSessionId, undefined, 'stale externalSessionId must be suppressed after mid-turn compact');
        assert.equal(t3Msg.meta?.conversationId, undefined, 'stale conversationId must be suppressed after mid-turn compact');
        assert.equal(t3Msg.meta?.usageOwnerSessionId, 'del-sim-old-1', 'compacted turn preserves usageOwnerSessionId for anti-double-billing watermark');
        assert.equal(assertRecord(t3Msg.meta?.sessionCumulativeUsage).inputTokens, 145_000);
        assert.equal(assertRecord(t3Msg.meta?.sessionCumulativeUsage).costCents, 45);
        assert.equal(t3Msg.meta?.inputTokens, 80_000);
        assert.equal(t3Msg.costCents, 20);

        const priorAfterCompact = findPriorDelegateSession(ro, 'w-del-agy', 'agy');
        assert.ok(priorAfterCompact);
        assert.equal(priorAfterCompact.sessionId, null, 'findPriorDelegateSession must return null sessionId after mid-turn compact');
        assert.equal(priorAfterCompact.compacted, true, 'findPriorDelegateSession must mark compacted=true');
      } finally {
        ro.close();
      }

      // Turn 4: even when user text literally mentions "<compact-handoff>", must start fresh session AND inject real <compact-handoff>
      const r4 = await postAndRun(4, 'Continue work and verify <compact-handoff> handling');
      assert.equal(r4.status, 'completed');
      assert.equal(seenReqs[3]!.externalSessionId, null, 'Turn N+1 after compact must start a fresh session (no stale resume)');
      assert.equal(seenReqs[3]!.conversationId, undefined);
      assert.ok(seenReqs[3]!.prompt.includes('<compact-handoff>\nDelegate handoff anchor: packages/runner/src/harness-turn-runner.ts:477 verified\n</compact-handoff>'));
      assert.equal(seenReqs[3]!.prompt.includes('<harness-context-threshold>'), false, 'fresh post-compact turn must not fire threshold notice');
      assert.equal(r4.externalSessionId, 'del-sim-fresh-2');

      // Turn 5: resumes the NEW post-compact session cleanly without repeating <compact-handoff>
      const r5 = await postAndRun(5, 'Follow-up after fresh session');
      assert.equal(r5.status, 'completed');
      assert.equal(seenReqs[4]!.externalSessionId, 'del-sim-fresh-2', 'Turn N+2 must resume new post-compact session');
      assert.equal(seenReqs[4]!.prompt.includes('<compact-handoff>'), false, 'resumed post-compact turn must not re-inject <compact-handoff>');
      assert.equal(r5.usage?.inputTokens, 8_000, 'new session watermark delta must subtract Turn 4 (12k) from Turn 5 (20k)');
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('delegate:claude mid-turn compact isolates pre-compact history and restores <compact-handoff> + post-compact continuity on engine switch', async () => {
    const dir = makeTmpDir('leaf-i3542-b4-del-claude-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    const seenReqs: DelegateExecutionRequest[] = [];
    let callIdx = 0;
    const fakeDelegate: DelegateExecutor = {
      async runDelegate(req) {
        callIdx += 1;
        seenReqs.push({ ...req });
        if (callIdx === 1) {
          await admin.request({
            op: 'compact.commit',
            compact: {
              actorId: 'w-del-cl',
              turnId: req.runtimeEnv?.LEAF_TURN_ID,
              leaseEpoch: Number(req.runtimeEnv?.LEAF_LEASE_EPOCH),
              notes: [{ content: 'Claude compact handoff: branch fix/b4 ready' }],
              skipDream: true,
            },
          });
          return {
            exitCode: 0,
            text: 'PRE_COMPACT_SECRET_SHOULD_NOT_LEAK',
            externalSessionId: 'cl-old-session',
            usage: { inputTokens: 30_000, outputTokens: 1_500 },
            endedByCtxPost: true,
          };
        }
        if (callIdx === 2) {
          return {
            exitCode: 0,
            text: 'POST_COMPACT_CLAUDE_PROGRESS_ANCHOR',
            externalSessionId: 'cl-fresh-session',
            usage: { inputTokens: 10_000, outputTokens: 600 },
            endedByCtxPost: true,
          };
        }
        return {
          exitCode: 0,
          text: 'codex continued after switch',
          externalSessionId: 'cx-new-session',
          usage: { inputTokens: 9_000, outputTokens: 500 },
          endedByCtxPost: true,
        };
      },
    };

    try {
      await admin.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle', budgetCents: 10_000 });
      await admin.upsertActor({
        id: 'w-del-cl',
        kind: 'worker',
        name: 'DelClaude',
        parentId: 'root',
        status: 'idle',
        model: 'delegate:claude',
        workDir: dir,
        budgetCents: 10_000,
      });

      const runOne = async (idx: number, text: string) => {
        await admin.postInbox({ targetActorId: 'w-del-cl', senderId: 'root', kind: 'message', payload: { text } });
        return await runTurnLoop({
          dbPath, tracesDir, socketPath: sockPath, actorId: 'w-del-cl', sessionId: `cl-${idx}`,
          delegateExecutor: fakeDelegate, requireSandboxedDelegate: true,
        });
      };

      const t1 = await runOne(1, 'Initial claude turn');
      assert.equal(t1.status, 'completed');
      assert.equal(t1.externalSessionId, undefined);

      // Turn 2: fresh session with <compact-handoff>
      const t2 = await runOne(2, 'Post-compact claude turn');
      assert.equal(t2.status, 'completed');
      assert.equal(seenReqs[1]!.externalSessionId, null);
      assert.ok(seenReqs[1]!.prompt.includes('<compact-handoff>\nClaude compact handoff: branch fix/b4 ready\n</compact-handoff>'));
      assert.equal(seenReqs[1]!.prompt.includes('PRE_COMPACT_SECRET_SHOULD_NOT_LEAK'), false);
      assert.equal(t2.externalSessionId, 'cl-fresh-session');

      // Switch worker engine delegate:claude -> delegate:codex: must include BOTH <compact-handoff> AND post-compact continuity (no pre-compact leak)
      await admin.upsertActor({
        id: 'w-del-cl',
        kind: 'worker',
        name: 'DelClaude',
        parentId: 'root',
        status: 'idle',
        model: 'delegate:codex',
        workDir: dir,
        budgetCents: 10_000,
      });
      const t3 = await runOne(3, 'Finish on codex');
      assert.equal(t3.status, 'completed');
      assert.equal(seenReqs[2]!.externalSessionId, null);
      assert.ok(seenReqs[2]!.prompt.includes('<compact-handoff>\nClaude compact handoff: branch fix/b4 ready\n</compact-handoff>'));
      assert.ok(seenReqs[2]!.prompt.includes('<session-continuity-recovery>'));
      assert.ok(seenReqs[2]!.prompt.includes('POST_COMPACT_CLAUDE_PROGRESS_ANCHOR'));
      assert.equal(seenReqs[2]!.prompt.includes('PRE_COMPACT_SECRET_SHOULD_NOT_LEAK'), false);
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runner-loop maxLoopSteps exhaustion is non-retryable (prevents 3x/infinite retry burn) while keeping transient & 429 retries intact', async () => {
    const dir = makeTmpDir('leaf-i3542-b4-maxsteps-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle', budgetCents: 10_000 });
      await admin.upsertActor({
        id: 'api-maxsteps',
        kind: 'worker',
        name: 'ApiMaxSteps',
        parentId: 'root',
        status: 'idle',
        model: 'mock',
        workDir: dir,
        budgetCents: 10_000,
      });
      const posted = await admin.postInbox({
        targetActorId: 'api-maxsteps',
        senderId: 'root',
        kind: 'message',
        payload: { text: 'Looping tool task' },
      });

      let providerCalls = 0;
      const loopingProvider: ModelProvider = {
        kind: 'mock',
        async generate() {
          providerCalls += 1;
          return {
            text: `loop step ${providerCalls}`,
            stopReason: 'tool_calls', toolCalls: [{ callId: `call-${providerCalls}`, tool: 'bash', args: { command: 'echo hi' } }],
            usage: { inputTokens: 100, outputTokens: 20, costCents: 1 },
          };
        },
      };

      // Turn 1 hits maxSteps (2): MUST be non-retryable, held against re-dispatch, with NO turnRetry record
      const r1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'api-maxsteps',
        sessionId: 'max-1',
        maxSteps: 2,
        provider: loopingProvider,
        retryMaxAttempts: 3,
        retryBackoffMs: [5, 10, 20],
      });
      assert.equal(r1.status, 'interrupted');
      assert.equal(r1.reason, 'max_steps_reached');
      assert.equal(r1.stepsCompleted, 2);
      assert.equal(providerCalls, 2);
      assert.deepEqual(r1.drainedInboxSeqs, []);
      assert.equal(r1.retryAttempt, undefined, 'max_steps_reached must NOT enter retry policy');
      assert.equal(r1.retryMaxAttempts, undefined);
      assert.equal(r1.retryAfterMs, undefined, 'max_steps_reached must NOT schedule retry backoff');
      assert.equal(r1.retryExhausted, undefined);

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        assert.equal(findPriorTurnRetryFromStore(ro, 'api-maxsteps', [posted.inboxSeq]), null, 'must NOT persist meta.turnRetry for max_steps_reached');
        const actorRow = ro.actors.get('api-maxsteps');
        assert.equal(actorRow?.status, 'held', 'actor hitting maxLoopSteps must be placed on hold so daemon never re-dispatches');
        assert.equal(ro.findCandidateActors(Date.now()).includes('api-maxsteps'), false, 'held actor must not be a wakeable candidate');
        const lastAsst = ro.messages.listByActor('api-maxsteps').find((m) => m.id === 'msg:max-1:a2');
        assert.equal(lastAsst?.meta?.maxStepsReached, true);
        assert.equal(lastAsst?.meta?.nonRetryable, true);

        const rootAlerts = ro.inbox.peek('root');
        assert.equal(rootAlerts.length, 1, 'parent must receive max_steps_reached escalation alert');
        assert.equal(rootAlerts[0]!.kind, 'alert');
        assert.equal(rootAlerts[0]!.payload.event, 'turn.max_steps_reached');
        assert.equal(rootAlerts[0]!.payload.nonRetryable, true);
        assert.equal(rootAlerts[0]!.payload.maxSteps, 2);
      } finally {
        ro.close();
      }

      // Attempting a 2nd runTurnLoop MUST NOT burn another maxSteps turn!
      const r2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'api-maxsteps',
        sessionId: 'max-2',
        maxSteps: 2,
        provider: loopingProvider,
        retryMaxAttempts: 3,
        retryBackoffMs: [5, 10, 20],
      });
      assert.equal(r2.status, 'idle');
      assert.equal(r2.reason, 'actor_held');
      assert.equal(r2.stepsCompleted, 0);
      assert.equal(providerCalls, 2, 'total model calls must remain 2 (no 3x = 6 call retry burn)');

      // Verify transient 503 retry & 429 backoff are completely unaffected
      await admin.upsertActor({
        id: 'api-transient',
        kind: 'worker',
        name: 'ApiTransient',
        parentId: 'root',
        status: 'idle',
        model: 'openai/gpt-5',
        workDir: dir,
        budgetCents: 10_000,
      });
      const tPosted = await admin.postInbox({
        targetActorId: 'api-transient',
        senderId: 'root',
        kind: 'message',
        payload: { text: 'Transient 503 then succeed' },
      });

      let flakyAttempt = 0;
      const flakyProvider: ModelProvider = {
        kind: 'openai',
        async generate() {
          flakyAttempt += 1;
          if (flakyAttempt === 1) {
            throw new ProviderHttpError({ provider: 'openai', status: 503, body: 'service_unavailable' });
          }
          return { text: 'recovered cleanly', stopReason: 'stop', toolCalls: [], usage: { inputTokens: 80, outputTokens: 15, costCents: 1 } };
        },
      };
      const t1 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'api-transient', sessionId: 'tr-1',
        runtimeMode: 'api', provider: flakyProvider, retryMaxAttempts: 3, retryBackoffMs: [7, 14, 28],
      });
      assert.equal(t1.status, 'failed');
      assert.equal(t1.retryAttempt, 1);
      assert.equal(t1.retryExhausted, false);
      assert.equal(t1.retryAfterMs, 7);

      await new Promise((r) => setTimeout(r, 25));
      const t2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'api-transient', sessionId: 'tr-2',
        runtimeMode: 'api', provider: flakyProvider, retryMaxAttempts: 3, retryBackoffMs: [7, 14, 28],
      });
      assert.equal(t2.status, 'completed');
      assert.deepEqual(t2.drainedInboxSeqs, [tPosted.inboxSeq]);

      // 429 rate-limit preserves retryAfterMs and skips non-429 retry policy
      await admin.upsertActor({
        id: 'api-429',
        kind: 'worker',
        name: 'Api429',
        parentId: 'root',
        status: 'idle',
        model: 'openai/gpt-5',
        workDir: dir,
        budgetCents: 10_000,
      });
      await admin.postInbox({
        targetActorId: 'api-429',
        senderId: 'root',
        kind: 'message',
        payload: { text: '429 test' },
      });
      const rlProvider: ModelProvider = {
        kind: 'openai',
        async generate() {
          throw new ProviderHttpError({ provider: 'openai', status: 429, body: 'rate_limit_exceeded', retryAfterMs: 12_345 });
        },
      };
      const rlRes = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'api-429', sessionId: 'rl-1',
        runtimeMode: 'api', provider: rlProvider, retryMaxAttempts: 3, retryBackoffMs: [5, 10, 20],
      });
      assert.equal(rlRes.status, 'failed');
      assert.equal(rlRes.retryAfterMs, 12_345);
      assert.equal(rlRes.retryAttempt, undefined);

      // Final sanity check: normal completion on step === maxSteps (no toolCalls) still completes normally
      await admin.upsertActor({
        id: 'api-exact-final',
        kind: 'worker',
        name: 'ApiExactFinal',
        parentId: 'root',
        status: 'idle',
        model: 'mock',
        workDir: dir,
        budgetCents: 10_000,
      });
      const exactMsg = await admin.postInbox({
        targetActorId: 'api-exact-final',
        senderId: 'root',
        kind: 'message',
        payload: { text: 'Finish on step 1' },
      });
      const exactRes = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'api-exact-final', sessionId: 'exact-1',
        maxSteps: 1,
        provider: new DeterministicMockProvider({ steps: [{ text: 'all done on step 1', toolCalls: [] }] }),
      });
      assert.equal(exactRes.status, 'completed');
      assert.deepEqual(exactRes.drainedInboxSeqs, [exactMsg.inboxSeq]);
      assert.equal(isNonRetryableInterruptReason('max_steps_reached'), true);
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('actor.kind === root hitting maxLoopSteps stays idle (never held), drains inbox, alerts user without ctx actor resume, and accepts follow-up Owner message', async () => {
    const dir = makeTmpDir('leaf-i3542-b4-root-maxsteps-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'Master',
        status: 'idle',
        model: 'mock',
        workDir: dir,
        budgetCents: 10_000,
      });
      const firstMsg = await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'issue_say', refId: 'I42',
        payload: { text: 'Run unbounded tool loop on root' },
      });

      let calls = 0;
      const loopingProvider: ModelProvider = {
        kind: 'mock',
        async generate() {
          calls += 1;
          return {
            text: `root tool step ${calls}`,
            stopReason: 'tool_calls', toolCalls: [{ callId: `rc-${calls}`, tool: 'bash', args: { command: 'echo root' } }],
            usage: { inputTokens: 100, outputTokens: 20, costCents: 1 },
          };
        },
      };

      const r1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'root',
        sessionId: 'root-max-1',
        maxSteps: 2,
        provider: loopingProvider,
        retryMaxAttempts: 3,
        retryBackoffMs: [5, 10, 20],
      });
      assert.equal(r1.status, 'interrupted');
      assert.equal(r1.reason, 'max_steps_reached');
      assert.equal(r1.stepsCompleted, 2);
      assert.deepEqual(r1.drainedInboxSeqs, [firstMsg.inboxSeq], 'root hitting maxSteps must drain pending inbox seqs');
      assert.equal(r1.retryAttempt, undefined);
      assert.equal(r1.retryAfterMs, undefined);

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const rootActor = ro.actors.get('root');
        assert.equal(rootActor?.status, 'idle', 'root MUST remain idle (never held) on maxSteps');
        assert.deepEqual(ro.inbox.peek('root'), [], 'root inbox must be drained so daemon does not immediately re-dispatch');
        assert.equal(ro.findCandidateActors(Date.now()).includes('root'), false);

        const userAlerts = ro.inbox.peek('user');
        assert.equal(userAlerts.length, 1, 'user must receive max_steps_reached alert');
        assert.equal(userAlerts[0]!.kind, 'alert');
        assert.equal(userAlerts[0]!.payload.event, 'turn.max_steps_reached');
        assert.equal(userAlerts[0]!.refId, 'I42');
        const alertText = String(userAlerts[0]!.payload.text ?? '');
        assert.equal(alertText.includes('ctx actor resume'), false, 'root alert to user must NOT suggest ctx actor resume');
        assert.equal(alertText.includes('ALERT:'), false, 'user alert must NOT expose raw ALERT: prefix');
        assert.equal(alertText.includes('maxSteps'), false, 'user alert must NOT expose raw maxSteps identifier');
        assert.match(alertText, /待命|下一条消息/);
      } finally {
        ro.close();
      }

      // Follow-up Owner message MUST be accepted cleanly by root
      const followUp = await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'message',
        payload: { text: 'Owner follow-up after maxSteps' },
      });
      const r2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'root',
        sessionId: 'root-max-2',
        maxSteps: 2,
        provider: new DeterministicMockProvider({ steps: [{ text: 'Root recovered and replied to Owner', toolCalls: [] }] }),
      });
      assert.equal(r2.status, 'completed');
      assert.equal(r2.finalReplyText, 'Root recovered and replied to Owner');
      assert.deepEqual(r2.drainedInboxSeqs, [followUp.inboxSeq]);
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('delegate resume-not-found fallback above compactAtTokens emits no weak 100% threshold hint and restores <compact-handoff> + <session-continuity-recovery>', async () => {
    const dir = makeTmpDir('leaf-i3542-b4-del-notfound-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    const settingsPath = path.join(dir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ compactAtTokens: 65_000 }), 'utf8');

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    const seenReqs: DelegateExecutionRequest[] = [];
    let callNum = 0;
    const fakeDelegate: DelegateExecutor = {
      async runDelegate(req) {
        callNum += 1;
        seenReqs.push({ ...req });
        if (callNum === 1) {
          // Turn 1: establishes post-compact session with 60k contextTokens (>= 90% of 65k compactAtTokens)
          return {
            exitCode: 0,
            text: 'POST_COMPACT_STEP_1_DONE',
            externalSessionId: 'del-expiring-sess',
            usage: { inputTokens: 60_000, outputTokens: 1_200, contextTokens: 60_000, costCents: 12 },
            endedByCtxPost: true,
          };
        }
        if (callNum === 2) {
          // Turn 2 attempt 1: resume fails with session-not-found
          return {
            exitCode: 1,
            text: '',
            stderr: 'Error: session del-expiring-sess not found',
          };
        }
        // Turn 2 attempt 2: fresh recovery session succeeds
        return {
          exitCode: 0,
          text: 'Recovered on fresh delegate session',
          externalSessionId: 'del-recovered-sess',
          usage: { inputTokens: 8_000, outputTokens: 500, contextTokens: 8_000, costCents: 4 },
          endedByCtxPost: true,
        };
      },
    };

    try {
      await admin.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle', budgetCents: 10_000 });
      await admin.upsertActor({
        id: 'w-del-nf',
        kind: 'worker',
        name: 'DelNotFound',
        parentId: 'root',
        status: 'idle',
        model: 'delegate:agy',
        workDir: dir,
        budgetCents: 10_000,
      });

      // Seed a compact handoff so recovery prompt must include both <compact-handoff> and <session-continuity-recovery>
      await admin.request({
        op: 'compact.commit',
        compact: {
          actorId: 'w-del-nf',
          notes: [{ content: 'Compact handoff anchor for session-not-found recovery' }],
          skipDream: true,
        },
      });

      await admin.postInbox({ targetActorId: 'w-del-nf', senderId: 'root', kind: 'message', payload: { text: 'Turn 1 heavy work' } });
      const r1 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'w-del-nf', sessionId: 'nf-1',
        settingsPath, delegateExecutor: fakeDelegate, requireSandboxedDelegate: true,
      });
      assert.equal(r1.status, 'completed');
      assert.equal(r1.externalSessionId, 'del-expiring-sess');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const prior = findPriorDelegateSession(ro, 'w-del-nf', 'agy');
        assert.equal(prior?.sessionId, 'del-expiring-sess');
        assert.equal(prior?.lastInputTokens, 60_000, 'findPriorDelegateSession must expose lastInputTokens directly');
      } finally {
        ro.close();
      }

      await admin.postInbox({ targetActorId: 'w-del-nf', senderId: 'root', kind: 'message', payload: { text: 'Turn 2 resume then recover' } });
      const r2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'w-del-nf', sessionId: 'nf-2',
        settingsPath, delegateExecutor: fakeDelegate, requireSandboxedDelegate: true,
      });
      assert.equal(r2.status, 'completed');
      assert.equal(r2.externalSessionId, 'del-recovered-sess');
      assert.equal(seenReqs.length, 3);

      // Attempt 1 (resuming 60k session with 65k cap -> 92% -> 90% compact_hint)
      assert.equal(seenReqs[1]!.externalSessionId, 'del-expiring-sess');
      assert.ok(seenReqs[1]!.prompt.includes('<sys kind="compact_hint" level="90%"'));

      // Attempt 2 (fresh session-not-found recovery) MUST have <compact-handoff> + <session-continuity-recovery> and NO <sys kind="compact_hint">
      assert.equal(seenReqs[2]!.externalSessionId, null);
      assert.ok(seenReqs[2]!.prompt.includes('<compact-handoff>\nCompact handoff anchor for session-not-found recovery\n</compact-handoff>'));
      assert.ok(seenReqs[2]!.prompt.includes('<session-continuity-recovery>'));
      assert.ok(seenReqs[2]!.prompt.includes('POST_COMPACT_STEP_1_DONE'));
      assert.equal(
        seenReqs[2]!.prompt.includes('<sys kind="compact_hint"'),
        false,
        'fresh recovery session must NOT receive stale <sys kind="compact_hint">',
      );
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('dream-* worker hitting maxLoopSteps transitions to closed, drains inbox, and alerts parent without ctx actor resume', async () => {
    const dir = makeTmpDir('leaf-i3542-b4-dream-maxsteps-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle', budgetCents: 10_000 });
      await admin.upsertActor({
        id: 'dream-compact-42',
        kind: 'worker',
        name: 'Dream42',
        parentId: 'root',
        status: 'idle',
        model: 'mock',
        workDir: dir,
        budgetCents: 10_000,
      });
      const dreamMsg = await admin.postInbox({
        targetActorId: 'dream-compact-42',
        senderId: 'root',
        kind: 'message',
        payload: { text: 'Consolidate dream memory' },
      });

      const loopingProvider: ModelProvider = {
        kind: 'mock',
        async generate() {
          return {
            text: 'dream looping',
            stopReason: 'tool_calls', toolCalls: [{ callId: 'dc-1', tool: 'bash', args: { command: 'echo dream' } }],
            usage: { inputTokens: 80, outputTokens: 15, costCents: 1 },
          };
        },
      };

      const res = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'dream-compact-42',
        sessionId: 'dream-max-1',
        maxSteps: 1,
        provider: loopingProvider,
      });
      assert.equal(res.status, 'interrupted');
      assert.equal(res.reason, 'max_steps_reached');
      assert.deepEqual(res.drainedInboxSeqs, [dreamMsg.inboxSeq], 'dream-* worker hitting maxSteps must drain inbox');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        assert.equal(ro.actors.get('dream-compact-42')?.status, 'closed');
        assert.deepEqual(ro.inbox.peek('dream-compact-42'), []);
        const rootAlerts = ro.inbox.peek('root');
        assert.equal(rootAlerts.length, 1);
        assert.equal(rootAlerts[0]!.payload.event, 'turn.max_steps_reached');
        const alertText = String(rootAlerts[0]!.payload.text ?? '');
        assert.equal(alertText.includes('ctx actor resume'), false, 'dream-* closed worker alert must NOT suggest ctx actor resume');
        assert.match(alertText, /closed/i);
      } finally {
        ro.close();
      }
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('80%/90% soft context-pressure never aborts unresumable turns or triggers cold turn_retry', () => {
  it('(a) agy delegate turn with NO captured resumeSid crossing 80% and 90% completes cleanly in 1 attempt with zero abort and zero turn_retry', async () => {
    const tmpDir = makeTmpDir('leaf-f12-nosid-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir });
    const kClient = new KernelClient(sockPath);

    let callCount = 0;
    let sawSignalAborted = false;

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });
      await kClient.request({
        op: 'issue.create',
        issue: { id: 'I3717', num: 3717, title: 'Finding 12 no-sid', status: 'doing', assigneeId: 'agent1' },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-sim-nosid',
          kind: 'worker',
          name: 'del-sim-nosid',
          parentId: 'agent1',
          issueId: 'I3717',
          status: 'idle',
          model: 'delegate:agy',
          workDir: tmpDir,
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-sim-nosid',
          senderId: 'agent1',
          kind: 'delegate',
          refId: 'I3717',
          payload: { text: 'run long task without resumeSid', issueId: 'I3717' },
        },
      });

      const delegateExecutor = {
        runDelegate: async (
          _req: DelegateExecutionRequest,
          onEvent?: (ev: unknown) => void,
          signal?: AbortSignal,
        ) => {
          callCount += 1;
          signal?.addEventListener('abort', () => {
            sawSignalAborted = true;
          });

          // Step 1 crosses 80% (83k / 100k) during a live tool call, with NO sessionId emitted
          onEvent?.({ type: 'tool_use', name: 'read_file', callId: 'c1', input: { path: 'a.ts' } });
          onEvent?.({
            type: 'usage',
            usage: { inputTokens: 3000, outputTokens: 100, cacheReadTokens: 80000, contextTokens: 83000, usageKind: 'step' },
          });
          await new Promise((r) => setTimeout(r, 25));
          onEvent?.({ type: 'tool_result', name: 'read_file', callId: 'c1', output: 'ok', isError: false });

          // Step 2 crosses 90% (94k / 100k) during a second tool call, still NO sessionId
          onEvent?.({ type: 'tool_use', name: 'write_file', callId: 'c2', input: { path: 'report.md' } });
          onEvent?.({
            type: 'usage',
            usage: { inputTokens: 4000, outputTokens: 200, cacheReadTokens: 90000, contextTokens: 94000, usageKind: 'step' },
          });
          await new Promise((r) => setTimeout(r, 25));
          onEvent?.({ type: 'tool_result', name: 'write_file', callId: 'c2', output: 'written', isError: false });

          if (signal?.aborted) {
            sawSignalAborted = true;
            const err = Object.assign(new Error('ABORTED'), { code: 'ABORTED' });
            throw err;
          }
          return {
            exitCode: 0,
            text: 'CLEAN_SINGLE_ATTEMPT_REPORT',
            stderr: '',
            durationMs: 60,
            usage: { inputTokens: 7000, outputTokens: 300, cacheReadTokens: 90000, contextTokens: 94000 },
          };
        },
      };

      const res = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'del-sim-nosid',
        sessionId: 'sf12-nosid-1',
        env: makeEnv(tmpDir),
        delegateExecutor,
        compactAtTokens: 100_000,
      });

      assert.equal(callCount, 1, 'must complete in exactly 1 attempt without aborting or resuming');
      assert.equal(sawSignalAborted, false, 'live turn without resumeSid must NEVER be aborted at 80%/90%');
      assert.equal(res.status, 'completed', `expected completed, got ${res.status} (${res.reason ?? ''})`);
      assert.equal(res.reason, undefined, 'must NOT be stamped with context_pressure_interrupt');
      assert.equal(res.retryAttempt, undefined, 'must have zero turn_retry');
      assert.equal(res.finalReplyText, 'CLEAN_SINGLE_ATTEMPT_REPORT');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const msg = ro.messages.listByActor('del-sim-nosid').find((m) => m.role === 'assistant');
        assert.ok(msg?.meta);
        assert.equal(msg.meta.turnRetry, undefined, 'assistant meta must have zero turnRetry');
        assert.equal(msg.meta.errorCode, undefined, 'assistant meta must have zero errorCode');
        assert.equal(msg.meta.contextTokens, 94000);
        const parentInbox = ro.inbox.sentSince('del-sim-nosid', 0).filter((m) => m.targetActorId === 'agent1');
        assert.equal(parentInbox.length, 1);
        assert.equal(parentInbox[0]?.payload.text, 'CLEAN_SINGLE_ATTEMPT_REPORT');
      } finally {
        ro.close();
      }
    } finally {
      clearEmittedCompactHints(`${dbPath}::del-sim-nosid`);
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('(a) 65% does NOT interrupt mid-turn and preserves natural between-turn compact_hint on the next turn', async () => {
    const tmpDir = makeTmpDir('leaf-d42-65-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = resolveIpcEndpoint({ dataDir: tmpDir, role: 'kernel' }).address;
    const settingsPath = path.join(tmpDir, 'settings.json');
    const mockBin = path.join(tmpDir, 'mock-agy-65.mjs');
    const logPath = path.join(tmpDir, 'calls.jsonl');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 100_000 }), 'utf8');

    fs.writeFileSync(
      mockBin,
      [
        '#!/usr/bin/env node',
        'import fs from "node:fs";',
        'import readline from "node:readline";',
        `const logPath = ${JSON.stringify(logPath)};`,
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.once("line", (line) => {',
        '  const parsed = JSON.parse(line);',
        '  fs.appendFileSync(logPath, JSON.stringify({ argv: process.argv.slice(2), content: parsed.message?.content ?? "" }) + "\\n");',
        '  console.log(JSON.stringify({ event: "init", conversation_id: "sid-65-1", init: { model: "gemini-4-neon" } }));',
        '  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-65-1", step_index: 1, state: "RUNNING", step_type: "tool", tool_name: "bash", call_id: "c1", input: { command: "echo hi" }, usage: { input_tokens: 2000, output_tokens: 30, cache_read_tokens: 66000 } } }));',
        '  setTimeout(() => {',
        '    console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-65-1", step_index: 1, state: "DONE", step_type: "tool", tool_name: "bash", call_id: "c1", output: "hi" } }));',
        '    console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-65-1", step_index: 2, state: "DONE", step_type: "agent_response", usage: { input_tokens: 3000, output_tokens: 50, cache_read_tokens: 67000 } } }));',
        '    console.log(JSON.stringify({ event: "result", result: { conversation_id: "sid-65-1", status: "SUCCESS", response: "DONE_65", usage: { input_tokens: 5000, output_tokens: 80, cache_read_tokens: 133000 } } }));',
        '  }, 40);',
        '});',
      ].join('\n'),
      { mode: 0o755 },
    );

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir });
    const kClient = new KernelClient(sockPath);
    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });

      const env = makeTestHarnessEnv(tmpDir, { LEAF_AGY_BIN: mockBin });
      const harnessRegistry = createHarnessDriverRegistry({ includeBuiltins: false });
      harnessRegistry.register(new AgyStreamJsonDriver({ bin: mockBin, defaultEnv: env }), { aliases: ['agy'] });

      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'input', payload: { text: 'turn 1 work' } },
      });
      const r1 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'agent1', sessionId: 's65-1',
        settingsPath, env, harnessRegistry, compactAtTokens: 100_000,
      });
      assert.equal(r1.status, 'completed');
      const callsAfterTurn1 = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(callsAfterTurn1.length, 1, '65% mid-turn must NOT interrupt or spawn a resume');

      // Turn 2 (natural turn gap): prior contextTokens=70k (70% >= 65%) -> natural between-turn 65% hint emitted!
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'input', payload: { text: 'turn 2 work' } },
      });
      const r2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'agent1', sessionId: 's65-2',
        settingsPath, env, harnessRegistry, compactAtTokens: 100_000,
      });
      assert.equal(r2.status, 'completed');
      const allCalls = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(allCalls.length, 2);
      assert.ok(allCalls[1].argv.includes('--resume'));
      assert.ok(allCalls[1].argv.includes('sid-65-1'));
      assert.ok(
        allCalls[1].content.includes('<sys kind="compact_hint" level="65%" used="70k" cap="100k"'),
        'natural between-turn 65% compact_hint must remain intact on Turn 2',
      );
    } finally {
      clearEmittedCompactHints(`${dbPath}::agent1`);
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('tool-less final answer step crossing 80%/90% does NOT abort, does NOT resume, and preserves original final reply', async () => {
    const tmpDir = makeTmpDir('leaf-d42-p1-finalstep-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = resolveIpcEndpoint({ dataDir: tmpDir, role: 'kernel' }).address;
    const settingsPath = path.join(tmpDir, 'settings.json');
    const mockBin = path.join(tmpDir, 'mock-agy-final80.mjs');
    const logPath = path.join(tmpDir, 'calls.jsonl');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 100_000 }), 'utf8');

    fs.writeFileSync(
      mockBin,
      [
        '#!/usr/bin/env node',
        'import fs from "node:fs";',
        'import readline from "node:readline";',
        `const logPath = ${JSON.stringify(logPath)};`,
        'const argv = process.argv.slice(2);',
        'const rl = readline.createInterface({ input: process.stdin });',
        'process.on("SIGTERM", () => {',
        '  fs.appendFileSync(logPath, JSON.stringify({ ev: "unexpected_sigterm" }) + "\\n");',
        '  process.exit(1);',
        '});',
        'rl.once("line", (line) => {',
        '  const parsed = JSON.parse(line);',
        '  fs.appendFileSync(logPath, JSON.stringify({ argv, content: parsed.message?.content ?? "" }) + "\\n");',
        '  console.log(JSON.stringify({ event: "init", conversation_id: "sid-final-80", init: { model: "gemini-4-neon" } }));',
        '  // Step 1: tool step at 50% (below 80%)',
        '  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-final-80", step_index: 1, state: "RUNNING", step_type: "tool", tool_name: "read_file", call_id: "c1", usage: { input_tokens: 2000, output_tokens: 40, cache_read_tokens: 48000 } } }));',
        '  setTimeout(() => {',
        '    console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-final-80", step_index: 1, state: "DONE", step_type: "tool", tool_name: "read_file", call_id: "c1", output: "big-tool-output" } }));',
        '    // Step 2: tool-less final answer step crosses 85% (and 92%) because of last tool output',
        '    console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-final-80", step_index: 2, state: "DONE", step_type: "agent_response", usage: { input_tokens: 3000, output_tokens: 90, cache_read_tokens: 89000 } } }));',
        '    setTimeout(() => {',
        '      console.log(JSON.stringify({ event: "result", result: { conversation_id: "sid-final-80", status: "SUCCESS", response: "REAL_FINAL_ANSWER_PRESERVED", usage: { input_tokens: 5000, output_tokens: 130, cache_read_tokens: 137000 } } }));',
        '      process.exit(0);',
        '    }, 30);',
        '  }, 30);',
        '});',
      ].join('\n'),
      { mode: 0o755 },
    );

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir });
    const kClient = new KernelClient(sockPath);
    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });

      const env = makeTestHarnessEnv(tmpDir, { LEAF_AGY_BIN: mockBin });
      const harnessRegistry = createHarnessDriverRegistry({ includeBuiltins: false });
      harnessRegistry.register(new AgyStreamJsonDriver({ bin: mockBin, defaultEnv: env }), { aliases: ['agy'] });

      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent1', senderId: 'user', kind: 'input', payload: { text: 'analyze and answer' } },
      });
      const res = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'agent1', sessionId: 'sp1a-1',
        settingsPath, env, harnessRegistry, compactAtTokens: 100_000,
      });

      assert.equal(res.status, 'completed');
      assert.equal(res.finalReplyText, 'REAL_FINAL_ANSWER_PRESERVED', 'original final answer must not be aborted or overwritten');
      const calls = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(calls.length, 1, 'tool-less final step crossing 80%/90% must NOT trigger SIGTERM or same-turn resume');
      assert.equal(calls[0].ev, undefined);
    } finally {
      clearEmittedCompactHints(`${dbPath}::agent1`);
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('segment ending with ctx post --end does NOT trigger same-turn resume even when crossing 80%/90% during tool call', async () => {
    const tmpDir = makeTmpDir('leaf-d42-p1-ctxend-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = resolveIpcEndpoint({ dataDir: tmpDir, role: 'kernel' }).address;
    const settingsPath = path.join(tmpDir, 'settings.json');
    const mockBin = path.join(tmpDir, 'mock-agy-ctxend.mjs');
    const logPath = path.join(tmpDir, 'calls.jsonl');
    const kernelIndexPath = path.resolve(import.meta.dirname, '../../kernel/src/index.ts');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 100_000 }), 'utf8');

    // Mock agy that starts a bash tool at 85% which commits a real `ctx post --to parent --end` marker
    // to the kernel inbox before tool DONE fires the step-boundary abort.
    fs.writeFileSync(
      mockBin,
      [
        '#!/usr/bin/env node',
        'import fs from "node:fs";',
        'import readline from "node:readline";',
        `import { KernelClient } from ${JSON.stringify(kernelIndexPath)};`,
        `const logPath = ${JSON.stringify(logPath)};`,
        `const sockPath = ${JSON.stringify(sockPath)};`,
        'const argv = process.argv.slice(2);',
        'const rl = readline.createInterface({ input: process.stdin });',
        'process.on("SIGTERM", () => {',
        '  console.log(JSON.stringify({ event: "result", result: { conversation_id: "sid-ctxend-1", status: "ERROR", finished_reason: "interrupted", usage: { input_tokens: 3000, output_tokens: 80, cache_read_tokens: 83000 } } }));',
        '  process.exit(1);',
        '});',
        'rl.once("line", async (line) => {',
        '  const parsed = JSON.parse(line);',
        '  fs.appendFileSync(logPath, JSON.stringify({ argv, content: parsed.message?.content ?? "" }) + "\\n");',
        '  console.log(JSON.stringify({ event: "init", conversation_id: "sid-ctxend-1", init: { model: "gemini-4-neon" } }));',
        '  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-ctxend-1", step_index: 1, state: "RUNNING", step_type: "tool", tool_name: "bash", call_id: "c-end", input: { command: "ctx post --to parent --end" }, usage: { input_tokens: 3000, output_tokens: 80, cache_read_tokens: 83000 } } }));',
        '  const kc = new KernelClient(sockPath);',
        '  await kc.connect();',
        '  await kc.request({ op: "inbox.post", message: { targetActorId: "agent1", senderId: "worker-end", kind: "message", payload: { text: "FINAL_VIA_CTX_POST_END", end: true } } });',
        '  await kc.close();',
        '  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "sid-ctxend-1", step_index: 1, state: "DONE", step_type: "tool", tool_name: "bash", call_id: "c-end", output: "posted" } }));',
        '  setInterval(() => {}, 1000);',
        '});',
      ].join('\n'),
      { mode: 0o755 },
    );

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir });
    const kClient = new KernelClient(sockPath);
    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'worker-end', kind: 'worker', name: 'WorkerEnd', parentId: 'agent1', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'worker-end', senderId: 'agent1', kind: 'input', payload: { text: 'finish and post --end' } },
      });

      const env = makeTestHarnessEnv(tmpDir, { LEAF_AGY_BIN: mockBin });
      const harnessRegistry = createHarnessDriverRegistry({ includeBuiltins: false });
      harnessRegistry.register(new AgyStreamJsonDriver({ bin: mockBin, defaultEnv: env }), { aliases: ['agy'] });

      const res = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'worker-end', sessionId: 'sp1b-1',
        settingsPath, env, harnessRegistry, compactAtTokens: 100_000,
      });

      assert.equal(res.status, 'completed', `expected clean completion after ctx post --end, got ${res.status} (${res.reason ?? ''})`);
      const calls = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(calls.length, 1, 'ctx post --end MUST NOT trigger same-turn --resume');

      const roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const sentToParent = roStore.inbox.sentSince('worker-end', 0).filter((m) => m.targetActorId === 'agent1');
        assert.equal(sentToParent.length, 1, 'must have exactly 1 post to parent (zero duplicate reply)');
        assert.equal(sentToParent[0]?.payload.text, 'FINAL_VIA_CTX_POST_END');
      } finally {
        roStore.close();
      }
    } finally {
      clearEmittedCompactHints(`${dbPath}::worker-end`);
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('disposes interrupt timers and drains stale tool keys', () => {
    let firedAfterDispose = 0;
    const ctrlPending = createStepBoundaryInterruptController(500, () => { firedAfterDispose += 1; });
    ctrlPending.onToolStart('k1');
    ctrlPending.requestInterrupt('late_reason');
    ctrlPending.dispose();
    ctrlPending.onToolEnd('k1');
    assert.equal(firedAfterDispose, 0, 'late onToolEnd after dispose() must not fire abort');
    assert.equal(ctrlPending.isPending(), false);

    let triggeredReason = '';
    const ctrlTriggered = createStepBoundaryInterruptController(500, (r) => { triggeredReason = r; });
    ctrlTriggered.requestInterrupt('user_input_interrupt');
    ctrlTriggered.dispose();
    assert.equal(triggeredReason, 'user_input_interrupt');
    assert.equal(ctrlTriggered.getReason(), 'user_input_interrupt', 'getReason() must remain intact after real trigger + dispose()');

    // 5) draining stale segmentToolKeys clears shared watchdog & stepInterrupt across segments
    const wd = createTurnWatchdog(DEFAULT_TURN_TIMEOUT_POLICY, () => {});
    let extFired = false;
    const extCtrl = createStepBoundaryInterruptController(12_000, () => { extFired = true; });
    const segKeys = createActiveToolKeyTracker();
    const k = segKeys.start('bash', 'hung-call-1');
    wd.onToolStart(k);
    extCtrl.onToolStart(k);
    assert.equal(wd.activeToolCount(), 1);
    for (const stale of segKeys.drainActive()) {
      wd.onToolEnd(stale);
      extCtrl.onToolEnd(stale);
    }
    assert.equal(wd.activeToolCount(), 0, 'stale tool keys must be cleared from shared watchdog');
    extCtrl.requestInterrupt('user_input_interrupt');
    assert.equal(extFired, true, 'external user interrupt in next segment must fire immediately without stale tool key delay');
    wd.dispose();
    extCtrl.dispose();

  });

  it('TurnStepCollector checkpoint/restore isolates segment attempts without mutating or wiping prior-segment steps', () => {
    const collector = createTurnStepCollector();
    collector.onToolStart('bash', 'echo seg1', 'call-1', 1000);
    collector.onToolEnd('bash', 'seg1', false, 'call-1', 1010, 0);
    collector.onThinking('seg1 thought', 1020);

    const cp = captureStepCollectorCheckpoint(collector);
    assert.equal(getStepCollectorStepsSince(collector, cp).length, 0);

    // Emit thinking and a reused callId in the new segment attempt
    collector.onThinking('seg2 discarded thought', 1030);
    collector.onToolStart('bash', 'echo seg2-bad', 'call-1', 1040);
    collector.onToolEnd('bash', 'bad', true, 'call-1', 1050, 1);

    const seg2Attempt1 = getStepCollectorStepsSince(collector, cp);
    assert.equal(seg2Attempt1.length, 2, 'checkpoint must prevent new thinking from merging into prior segment thinking');
    assert.equal(collector.getSteps()[1]?.text, 'seg1 thought', 'prior segment thinking must remain unmutated');
    assert.equal(collector.getSteps()[0]?.output, 'seg1', 'prior segment tool output must remain unmutated despite reused callId');

    // Resetting to checkpoint wipes only the discarded segment attempt
    resetStepCollector(collector, cp);
    assert.equal(getStepCollectorStepsSince(collector, cp).length, 0);
    assert.equal(collector.getSteps().length, 2);
    assert.equal(collector.getSteps()[0]?.callId, 'call-1');
    assert.equal(collector.getSteps()[0]?.output, 'seg1');
    assert.equal(collector.getSteps()[1]?.text, 'seg1 thought');

    // Subsequent retry attempt appends cleanly after preserved prior steps
    collector.onToolStart('read_file', 'file.ts', 'call-2', 1100);
    collector.onToolEnd('read_file', 'ok', false, 'call-2', 1110, 0);
    assert.equal(getStepCollectorStepsSince(collector, cp).length, 1);
    assert.deepEqual(
      collector.getSteps().filter((s) => s.kind === 'tool').map((s) => s.callId),
      ['call-1', 'call-2'],
    );
  });
});

describe('Live CLI compact hints', () => {
  for (const outcome of ['accepted', 'rejected', 'error'] as const) {
    it(`handles a steer settled after runTurnLoop commits and closes its store (${outcome})`, async () => {
      const k = await createTestKernel('leaf-steer-ack-', { idleSweepIntervalMs: 0 });
      const actorId = 'worker';
      const scopeKey = `${k.dbPath}::${actorId}`;
      const ack = Promise.withResolvers<{ ok: boolean }>();
      const prompts: string[] = [];
      const steers: string[] = [];
      const delegateExecutor: DelegateExecutor = {
        steerDelegate({ text }) {
          steers.push(text);
          return ack.promise;
        },
        async runDelegate(req, onEvent) {
          prompts.push(req.prompt);
          if (prompts.length === 1) {
            onEvent?.({ type: 'usage', usageKind: 'step', contextTokens: 70_000, usage: { inputTokens: 100, outputTokens: 10 } });
          }
          return {
            exitCode: 0, text: 'done', endedByCtxPost: true, externalSessionId: 'session',
            usage: { inputTokens: 100 * prompts.length, outputTokens: 10 * prompts.length, contextTokens: 70_000 },
          };
        },
      };
      const turn = async (sessionId: string) => {
        await k.client.postInbox({ targetActorId: actorId, senderId: 'root', kind: 'message', payload: { text: 'continue' } });
        const result = await runTurnLoop({
          dbPath: k.dbPath, socketPath: k.sockPath, tracesDir: k.tracesDir, sessionId, actorId,
          compactAtTokens: 100_000, delegateExecutor, requireSandboxedDelegate: true,
        });
        assert.equal(result.status, 'completed', result.reason);
      };
      try {
        await k.client.upsertActor({ id: 'root', kind: 'root', name: 'Root', status: 'idle' });
        await k.client.upsertActor({
          id: actorId, kind: 'worker', parentId: 'root', workDir: k.workDir, status: 'idle', name: 'Worker', model: 'delegate:codex',
        });
        await turn('one');
        assert.equal(steers.length, 1);
        assert.match(steers[0], /level="65%"/);
        const first = () => k.store.messages.get('msg:one:delegate1')?.meta;
        assert.equal(assertRecord(first()?.pendingCompactHint).level, 'hint_65');
        // Even an evicted worker can reload the committed reservation before
        // the original ACK arrives. It must still match the same input.
        clearEmittedCompactHints(scopeKey);
        restoreCompactHints(k.store, actorId, scopeKey, 'genesis');
        if (outcome === 'error') ack.reject(new Error('socket closed'));
        else ack.resolve({ ok: outcome === 'accepted' });
        await ack.promise.catch(() => {});
        if (outcome === 'accepted') {
          // A concurrent restore must not undo the ACK while the write is pending.
          restoreCompactHints(k.store, actorId, scopeKey, 'genesis');
          assert.equal(compactHintMetadata(scopeKey, 'genesis').compactHintLevel, 'hint_65');
          await waitFor(() => first()?.compactHintLevel === 'hint_65', 2_000, 'persisted late ACK');
          assert.equal(first()?.pendingCompactHint, undefined);
        }
        clearEmittedCompactHints(scopeKey);
        await turn('two');
        clearEmittedCompactHints(scopeKey);
        await turn('three');
        assert.equal(steers.length, 1);
        assert.deepEqual(prompts.map(p => p.match(/<sys kind="compact_hint" level="65%"/g)?.length ?? 0),
          [0, outcome === 'accepted' ? 0 : 1, 0]);
      } finally {
        clearEmittedCompactHints(scopeKey);
        await k.cleanup();
      }
    });
  }

  it('coalesces outstanding levels, fences old acknowledgements and defers a failed steer', async () => {
    const scopeKey = 'test::pressure';
    const compactBoundary = 'genesis';
    const opts = { scopeKey, compactBoundary, compactAtTokens: 100_000 };
    const attemptAbort = new AbortController();
    let ended = false;
    const guard = createHarnessContextGuard({
      ...opts, isCompactedInTurn: () => false, isEndedByCtxPost: () => ended,
    }).beginAttempt({ attemptAbort, initialResumeSessionId: 'live' });
    const messages: string[] = [];
    const pending = Promise.withResolvers<{ ok: boolean }>();
    const usage = (tokens: number, id?: string) => guard.onStepContextTokens(tokens, id, undefined, async ({ text }) => {
      messages.push(text);
      return messages.length === 1 ? pending.promise : { ok: false };
    });
    usage(120_000);
    usage(119_000);
    usage(80_000);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /level="90%" used="120k"/);
    assert.doesNotMatch(messages[0], /100%|hard_limit/);
    assert.equal(compactHintMetadata(scopeKey, compactBoundary).compactHintLevel, undefined);
    guard.resetHintCycle();
    pending.resolve({ ok: true });
    await new Promise(resolve => setImmediate(resolve));
    usage(66_000, 'm1');
    usage(64_000, 'm2');
    usage(66_000, 'm3');
    usage(0);
    usage(2_000, 'm3');
    usage(66_000, 'm4');
    assert.equal(messages.length, 2);
    assert.match(messages[1], /level="65%"/);
    ended = true;
    usage(92_000);
    guard.dispose();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(messages.length, 2);
    assert.equal(attemptAbort.signal.aborted, false);
    assert.equal(consumeOneShotCompactHint({ ...opts, currentTokens: 65_000, externalCli: true }).level, 'hint_65');
    assert.equal(consumeOneShotCompactHint({ ...opts, currentTokens: 65_000, externalCli: true }).level, 'none');
    assert.equal(consumeOneShotCompactHint({ ...opts, currentTokens: 120_000 }).level, 'auto_100');
    clearEmittedCompactHints(scopeKey);
  });

  for (const delegated of [false, true]) {
    it(`delivers hints via ${delegated ? 'execd RPC' : 'direct'} OAR Codex without restarting the tool loop`, async () => {
      const k = await createTestKernel('leaf-compact-steer-', { idleSweepIntervalMs: 0 });
      const socketPath = path.join(k.dir, 'execd.sock');
      const log = path.join(k.dir, 'steers.jsonl');
      const bin = path.join(k.dir, 'fake-codex.mjs');
      fs.writeFileSync(bin, `#!/usr/bin/env node
import readline from 'node:readline';
import fs from 'node:fs';
const send = value => console.log(JSON.stringify(value));
const log = value => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(value) + '\\n');
const threadId = 'thread-a', turnId = 'turn-a';
const event = (method, params) => send({ method, params: { threadId, turnId, ...params } });
let step = 0;
const usage = (n, id = turnId) => event('thread/tokenUsage/updated', {
  turnId: id, tokenUsage: { total: { inputTokens: 1000 + step, outputTokens: step }, last: { totalTokens: n }, modelContextWindow: 258400 }
});
function next() {
  const readings = [141000, 173000, 235518, 141000, 173000, 196000];
  if (step === readings.length) {
    event('item/agentMessage/delta', {delta: 'done'});
    event('turn/completed', {turn: {id: turnId, status:'completed'}});
    return;
  }
  if (step === 3) {
    const item = {type: 'contextCompaction', id: 'compact-1'};
    event('item/started', {item});
    event('item/completed', {item});
  }
  const item = {type:'commandExecution', id:'cmd-' + step, command:'echo test', cwd:process.cwd(), status:'inProgress'};
  event('item/started', {item});
  event('item/completed', {item:{...item, status:'completed', exitCode:0, aggregatedOutput:'test'}});
  const n = readings[step++];
  usage(n);
  usage(n);
}
readline.createInterface({input:process.stdin}).on('line', line => {
  const {method, id, params} = JSON.parse(line);
  const reply = result => send({id, result});
  if (method === 'initialize') reply({userAgent:'codex/0.179.0'});
  if (method === 'thread/start' || method === 'thread/resume') reply({thread:{id:threadId}, model:'gpt-5'});
  if (method === 'turn/start') {
    log({start:true});
    reply({turn:{id:turnId}});
    usage(235518, 'old-turn');
    event('turn/started', {turn:{id:turnId}});
    usage(235518, 'old-turn');
    setTimeout(next, 10);
  }
  if (method === 'turn/steer') {
    log({text:params.input[0].text, inputId:params.clientUserMessageId, expected:params.expectedTurnId});
    reply({turnId});
    setTimeout(next, 15);
  }
});
`, { mode: 0o755 });
      const env = makeTestHarnessEnv(k.dir, { LEAF_CODEX_BIN: bin, LEAF_DELEGATE_CODEX_BIN: bin });
      const daemon = delegated ? createTestExecdDaemon({ socketPath, env, sandboxMode: 'local', worktreeGc: false, log() {} }) : null;
      const executor = delegated ? createExecdClient({ socketPath }) : null;
      const actorId = delegated ? 'worker' : 'root';
      try {
        await daemon?.start();
        await k.client.upsertActor({ id: 'root', kind: 'root', workDir: k.workDir, status: 'idle', name: 'Root', model: 'codex/gpt-5' });
        if (delegated) await k.client.upsertActor({
          id: actorId, kind: 'worker', parentId: 'root', workDir: k.workDir, status: 'idle', name: 'Worker', model: 'delegate:codex/gpt-5',
        });
        await k.client.postInbox({ targetActorId: actorId, senderId: delegated ? 'root' : 'user', kind: 'message', payload: { text: 'go' } });
        const result = await runTurnLoop({
          dbPath: k.dbPath, socketPath: k.sockPath, tracesDir: k.tracesDir, sessionId: 'current', actorId, env,
          compactAtTokens: 400_000, timeoutMs: 5000,
          ...(executor ? { delegateExecutor: executor, requireSandboxedDelegate: true } : {}),
        });
        const records = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
        assert.equal(result.status, 'completed', JSON.stringify([result.reason, result.finalReplyText, records]));
        assert.equal(records.filter(r => r.start).length, 1);
        const steers = records.slice(1);
        assert.deepEqual(steers.map(r => /level="(\d+)%"/.exec(r.text)?.[1]), ['65','80','90','65','80','90']);
        assert.ok(steers.every(r => r.expected === 'turn-a'));
        assert.equal(new Set(steers.map(r => r.inputId)).size, 6);
        const row = k.store.messages.listByActor(actorId).find(m => m.kind === (delegated ? 'delegate' : 'assistant'));
        assert.equal(row?.meta.compactHintLevel, 'hint_90');
        assert.equal(row?.meta.pendingCompactHint, undefined);
        assert.equal(row?.meta.stepsCount, 6);
        assert.equal(row?.meta.inputTokens, 1006);
      } finally {
        await executor?.close();
        await daemon?.close();
        await k.cleanup();
      }
    });
  }
});
