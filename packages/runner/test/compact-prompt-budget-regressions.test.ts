import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { openKernelDb, startKernel } from '../../kernel/src/index.ts';
import { BoundaryClient } from '../src/boundary-client.ts';
import { collectHarnessTurnInboxBatch } from '../src/harness-turn-goal.ts';
import type { DelegateExecutionRequest } from '../src/harness-turn-helpers.ts';
import { finishToolCall, startToolCall } from '../src/pi-core/calls.ts';
import { buildAutoCompactHandoff, planCompaction } from '../src/pi-core/compact.ts';
import {
  freezeSessionHead,
  resolveOrFreezeSessionHead,
  sha256Hex,
  type ToolDeclaration,
} from '../src/pi-core/freeze.ts';
import { ContextWindowExceededError, estimateRequestTokens } from '../src/pi-core/key-pool.ts';
import type { ModelProvider, ModelRequest, ModelResponse } from '../src/pi-core/provider.ts';
import { buildSystemPrompt } from '../src/prompt-builder.ts';
import { hydrateTurnContext } from './helpers/mock-turn-context.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { type RunnerToolExecutor } from '../src/runner-loop.ts';
import { RuntimeRegistry } from '../src/runtime-registry.ts';
import { ReadOnlyLocalStore, type ActorRecord, type InboxRecord } from '../src/store-ro.ts';
import { buildWorldSnapshotWithDigest } from '../src/world-snapshot.ts';
import { makeRoleActor as makeActor } from './helpers/records.ts';


describe('Runner regressions (tool_result_note compact, replay budget, overflow digest)', () => {
  const tempDirs: string[] = [];

  function makeDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('tool_result_note keeps mid-turn Owner STOP alive across step-2 auto-compact even when tool tail is over budget and summarizer omits STOP', async () => {
    const dir = makeDir('leaf-r3-b0-midturn-');
    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();
    const ro = new ReadOnlyLocalStore({
      dbPath: kernel.config.stateDbPath,
      tracesDir: kernel.config.tracesDir,
    });

    try {
      await admin.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'Master',
        model: 'openai/gpt-5.4',
        budgetCents: 1000,
      });

      // Seed 8 open owner requests so <world> adds ~400+ tokens.
      await admin.request({ op: 'issue.create', issue: { id: 'I100', title: 'R3 B0 issue', assigneeId: 'root' } });
      for (let i = 1; i <= 8; i += 1) {
        await admin.postInbox({
          targetActorId: 'user',
          senderId: 'root',
          kind: 'issue_say',
          refId: 'I100',
          needsReply: true,
          payload: { text: `Open question #${i}: please confirm deployment window and rollback policy` },
        });
      }

      const initial = await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'message',
        payload: { text: 'Start long deployment tool call' },
      });

      let stopSeq = 0;
      let stopDrainedAfterStep1: number | null = null;
      const taskRequests: ModelRequest[] = [];
      let summarizerCalls = 0;

      const provider: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          // Summarizer calls use toolChoice: 'none'. Return a lossy summary that OMITS STOP!
          if (req.toolChoice === 'none') {
            summarizerCalls += 1;
            return {
              text: 'Compacted summary: deployment tool ran and returned logs. Continue normal deployment work.',
              stopReason: 'stop', toolCalls: [],
              usage: { inputTokens: 1200, outputTokens: 40, costCents: 1 },
            };
          }
          taskRequests.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });
          if (taskRequests.length === 1) {
            return {
              text: 'Executing big tool call',
              stopReason: 'tool_calls', toolCalls: [
                {
                  callId: 'c_big',
                  tool: 'bash',
                  // 10k-char arguments so extractRecentToolTurnTail drops the over-budget tool tail!
                  args: { command: `echo ${'A'.repeat(10_000)}` },
                },
              ],
              usage: { inputTokens: 500, outputTokens: 200, costCents: 1 },
            };
          }
          return {
            text: 'Received STOP and halted immediately.',
            stopReason: 'stop', toolCalls: [],
            usage: { inputTokens: 600, outputTokens: 20, costCents: 1 },
          };
        },
      };

      const toolExecutor = {
        executeCall: async (batch, spec) => {
          startToolCall(batch, spec, `tool_${spec.callId}`);
          // Enqueue Owner STOP while the tool is running.
          const posted = await admin.postInbox({
            targetActorId: 'root',
            senderId: 'user',
            kind: 'message',
            payload: { text: 'STOP IMMEDIATELY: abort deployment right now!', noInterrupt: true },
          });
          stopSeq = posted.inboxSeq;
          // ~20k output pushes step 2 above compactAtTokens=10800.
          const record = finishToolCall(batch, spec.callId, {
            text: `BIG_OUTPUT_START\n${'L'.repeat(20_000)}\nBIG_OUTPUT_END`,
            isError: false,
            exitCode: 0,
          });
          return { record, outboundInbox: [], endTurn: false };
        },
      } satisfies RunnerToolExecutor;

      // Wrap commitBoundary to verify STOP is NOT drained on step 1's commit (before step 2 task call)!
      const origCommit = admin.commitBoundary.bind(admin);
      let sawStep1Commit = false;
      admin.commitBoundary = async (payload) => {
        if (!sawStep1Commit && payload.messages && payload.messages.length > 0 && stopSeq > 0) {
          sawStep1Commit = true;
          stopDrainedAfterStep1 = (payload.drainInboxSeqs ?? []).includes(stopSeq) ? 1 : 0;
        }
        return origCommit(payload);
      };

      const summary = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'root',
        sessionId: 'sess-r3-b0-stop',
        provider,
        toolExecutor,
        existingStore: ro,
        existingClient: admin,
        midTurnInjectMode: 'tool_result_note',
        compactAtTokens: 10_800,
        contextWindowTokens: 32_000,
      });

      assert.equal(summary.status, 'completed', `Expected completed, got ${summary.status} (${summary.reason})`);
      assert.ok(stopSeq > initial.inboxSeq);
      assert.equal(stopDrainedAfterStep1, 0, 'STOP must NOT be drained at step 1 commit before a task call samples it');
      assert.ok(summarizerCalls >= 1, 'Expected step-2 auto-compact to invoke summarizer');
      assert.equal(taskRequests.length, 2, 'Expected both step-1 and post-compact step-2 task calls');
      const step2Combined = taskRequests[1]!.messages.map((m) => m.content).join('\n');
      assert.ok(
        step2Combined.includes('STOP IMMEDIATELY: abort deployment right now!'),
        'Post-compact step-2 task model call MUST receive Owner STOP verbatim despite lossy summarizer and dropped tool tail',
      );
      assert.deepEqual(
        [...summary.drainedInboxSeqs].sort((a, b) => a - b),
        [initial.inboxSeq, stopSeq],
        'STOP should be drained cleanly after step-2 task model actually sampled it',
      );
      assert.deepEqual(
        ro.inbox.peek('root', 10).filter((m) => m.readUrgency !== 'next' && m.kind !== 'delivery_hint'),
        [],
      );
    } finally {
      ro.close();
      await admin.close();
      await kernel.stop();
    }
  });

  it('fitting 15.3k-char input with old history succeeds on attempt 1 without exhausting context window or duplicating handoff text', async () => {
    const dir = makeDir('leaf-r3-p1-replay-budget-');
    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();
    const ro = new ReadOnlyLocalStore({
      dbPath: kernel.config.stateDbPath,
      tracesDir: kernel.config.tracesDir,
    });

    try {
      await admin.upsertActor({
        id: 'worker-fit',
        kind: 'worker',
        name: 'Fitting Input Worker',
        model: 'openai/gpt-5.4',
        budgetCents: 1000,
      });

      // Turn 1: seed substantial old history in active view (~16k chars).
      await admin.postInbox({
        targetActorId: 'worker-fit',
        senderId: 'user',
        kind: 'input',
        payload: { text: `Prior turn history: ${'H'.repeat(8_000)}` },
      });
      const turn1Provider: ModelProvider = {
        kind: 'mock',
        async generate() {
          return {
            text: `Prior assistant analysis: ${'R'.repeat(8_000)}`,
            stopReason: 'stop', toolCalls: [],
            usage: { inputTokens: 1000, outputTokens: 500, costCents: 1 },
          };
        },
      };
      const turn1 = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'worker-fit',
        sessionId: 'sess-fit-t1',
        provider: turn1Provider,
        contextWindowTokens: 32_000,
        existingStore: ro,
        existingClient: admin,
      });
      assert.equal(turn1.status, 'completed');

      // Turn 2: enqueue a 15.3k-char input (~3,825 tokens) that fits alone inside an 8,192-token window,
      // but old history + input exceeds 8,192 -> triggers auto-compact with fallback handoff!
      const uniqueMarker = 'VERBATIM_15K_TAIL_ANCHOR_98765';
      const fittingInput = `START_15K_${'Q'.repeat(15_250)}_${uniqueMarker}`;
      await admin.postInbox({
        targetActorId: 'worker-fit',
        senderId: 'user',
        kind: 'input',
        payload: { text: fittingInput },
      });

      const taskCalls: ModelRequest[] = [];
      const turn2Provider: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          if (req.toolChoice === 'none') {
            return { text: '', stopReason: 'stop', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0, costCents: 0 }, finishReason: 'stop' };
          }
          taskCalls.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });
          return {
            text: 'Handled full 15.3k fitting input verbatim.',
            stopReason: 'stop', toolCalls: [],
            usage: { inputTokens: 6000, outputTokens: 20, costCents: 1 },
          };
        },
      };

      const turn2 = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'worker-fit',
        sessionId: 'sess-fit-t2',
        provider: turn2Provider,
        contextWindowTokens: 8_192,
        existingStore: ro,
        existingClient: admin,
      });

      assert.equal(turn2.status, 'completed', `Expected completed on attempt 1, got ${turn2.status} (${turn2.reason})`);
      assert.equal(turn2.autoCompacted, true);
      assert.equal(taskCalls.length, 1, 'Task model MUST be called on attempt 1 (not zero provider calls)');
      const msgs = taskCalls[0]!.messages;
      const matches = msgs.filter(m => m.content.includes(uniqueMarker));
      assert.equal(matches.length, 1, 'Only the replayed claim contains the input tail');
      const lastMsg = matches[0]!;
      assert.ok(lastMsg.content.includes(uniqueMarker), 'Replayed claim must include verbatim 15.3k input tail');
      assert.ok(lastMsg.content.includes(fittingInput), 'Fitting 15.3k input must be delivered 100% verbatim');
      // Handoff note must NOT duplicate the 15.3k input text.
      assert.equal(
        msgs[0]!.content.includes(uniqueMarker),
        false,
        'Compacted handoff must exclude duplicate verbatim pending claim text',
      );
    } finally {
      ro.close();
      await admin.close();
      await kernel.stop();
    }
  });

  it('replacing a hidden overflow request (Q22 -> Q23) at unchanged count changes world snapshot digest', async () => {
    const dir = makeDir('leaf-r3-f13-overflow-');
    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();
    const ro = new ReadOnlyLocalStore({
      dbPath: kernel.config.stateDbPath,
      tracesDir: kernel.config.tracesDir,
    });

    try {
      await admin.upsertActor({ id: 'root', kind: 'root', name: 'Master', model: 'openai/gpt-5.4' });
      await admin.request({ op: 'issue.create', issue: { id: 'I200', title: 'Overflow issue', assigneeId: 'root' } });
      const seqs: number[] = [];
      for (let i = 1; i <= 22; i += 1) {
        const posted = await admin.postInbox({
          targetActorId: 'user',
          senderId: 'root',
          kind: 'issue_say',
          refId: 'I200',
          needsReply: true,
          payload: { text: `Question ${i}` },
        });
        seqs.push(posted.inboxSeq);
      }

      const actor = ro.actors.get('root')!;
      const snap1 = buildWorldSnapshotWithDigest(ro, actor, { maxOpenRequests: 20 });
      assert.ok(snap1.block?.includes('<open_owner_requests truncated="2">'));
      assert.ok(snap1.digest);

      // Replace hidden Q22 with Q23 at unchanged total count (22 open, 20 rendered, truncated="2")!
      await admin.request({
        op: 'issue.request.resolve',
        resolve: {
          issueId: 'I200',
          requestRef: 'Q22',
          reason: 'obsolete',
        },
      });
      await admin.postInbox({
        targetActorId: 'user',
        senderId: 'root',
        kind: 'issue_say',
        refId: 'I200',
        needsReply: true,
        payload: { text: 'Question 23 (replaces hidden Q22)' },
      });

      const snap2 = buildWorldSnapshotWithDigest(ro, actor, { maxOpenRequests: 20 });
      assert.equal(snap2.block, snap1.block, 'Rendered XML stays identical (first 20 rows + truncated="2")');
      assert.notEqual(
        snap2.digest,
        snap1.digest,
        'F13: Digest MUST change when hidden overflow request Q22 is replaced by Q23 so resume turns re-inject <world>',
      );
    } finally {
      ro.close();
      await admin.close();
      await kernel.stop();
    }
  });
});

describe('Runner regressions (fitting initial STOP batch + 8 live <world> questions budget)', () => {
  const tempDirs: string[] = [];

  function makeDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('LLM summarizer: fitting initial inbox batch [big, STOP] preserves standalone Owner STOP verbatim and reactive overflow also pins STOP', async () => {
    const dir = makeDir('leaf-r4-p0-llm-');
    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();
    const ro = new ReadOnlyLocalStore({
      dbPath: kernel.config.stateDbPath,
      tracesDir: kernel.config.tracesDir,
    });

    try {
      // Subcase A: Fitting initial batch (~8,050/8,192 tokens, above 85% auto_100 threshold) with empty history.
      await admin.upsertActor({
        id: 'worker-stop-fit',
        kind: 'worker',
        name: 'Stop Fit Worker',
        model: 'openai/gpt-5.4',
        budgetCents: 1000,
      });
      const sysPrompt = buildSystemPrompt({
        actor: ro.actors.get('worker-stop-fit')!,
        model: 'openai/gpt-5.4',
        store: ro,
      });
      const windowTokens = 8_192;
      const baseSysTokens = estimateRequestTokens({
        model: 'openai/gpt-5.4',
        system: sysPrompt,
        messages: [],
        tools: [],
      });
      // Target ~8,020 tokens total (> 85% auto_100 = 6,963, <= 8,192 window, leaving < 200 tokens headroom).
      const bigChars = Math.max(4_000, (windowTokens - baseSysTokens - 450) * 4);
      const m1 = await admin.postInbox({
        targetActorId: 'worker-stop-fit',
        senderId: 'user',
        kind: 'input',
        payload: { text: `Large initial context: ${'A'.repeat(bigChars)}` },
      });
      const m2 = await admin.postInbox({
        targetActorId: 'worker-stop-fit',
        senderId: 'user',
        kind: 'input',
        payload: { text: 'STOP IMMEDIATELY — do not run deployment!' },
      });

      const taskCallsA: ModelRequest[] = [];
      const providerA: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          if (req.toolChoice === 'none') {
            return {
              text: 'Lossy summary: user provided large initial context. Proceed with deployment.',
              stopReason: 'stop', toolCalls: [],
              usage: { inputTokens: 800, outputTokens: 30, costCents: 1 },
            };
          }
          taskCallsA.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });
          return {
            text: 'Halted per STOP.',
            stopReason: 'stop', toolCalls: [],
            usage: { inputTokens: 1000, outputTokens: 20, costCents: 1 },
          };
        },
      };

      const resA = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'worker-stop-fit',
        sessionId: 'sess-r4-p0-fit',
        provider: providerA,
        contextWindowTokens: windowTokens,
        existingStore: ro,
        existingClient: admin,
      });

      assert.equal(resA.status, 'completed', `Expected completed, got ${resA.status} (${resA.reason})`);
      assert.equal(taskCallsA.length, 1);
      const combinedA = taskCallsA[0]!.messages.map((m) => m.content).join('\n');
      assert.ok(
        combinedA.includes('STOP IMMEDIATELY — do not run deployment!'),
        'Task model MUST see standalone Owner STOP verbatim on fitting initial inbox batch',
      );
      assert.deepEqual([...resA.drainedInboxSeqs].sort((a, b) => a - b), [m1.inboxSeq, m2.inboxSeq]);

      // Subcase B: Reactive ContextWindowExceededError on initial [big, STOP] batch with lossy LLM summarizer.
      await admin.upsertActor({
        id: 'worker-stop-reactive',
        kind: 'worker',
        name: 'Stop Reactive Worker',
        model: 'openai/gpt-5.4',
        budgetCents: 1000,
      });
      await admin.postInbox({
        targetActorId: 'worker-stop-reactive',
        senderId: 'user',
        kind: 'input',
        payload: { text: `Huge reactive payload: ${'B'.repeat(windowTokens * 5)}` },
      });
      await admin.postInbox({
        targetActorId: 'worker-stop-reactive',
        senderId: 'user',
        kind: 'input',
        payload: { text: 'STOP RIGHT NOW — abort migration!' },
      });

      const taskCallsB: ModelRequest[] = [];
      let summarizerCalled = 0;
      const providerB: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          if (req.toolChoice === 'none') {
            summarizerCalled += 1;
            return {
              text: 'Lossy LLM summary that completely omits any stop instruction and continues migration.',
              stopReason: 'stop', toolCalls: [],
              usage: { inputTokens: 800, outputTokens: 30, costCents: 1 },
            };
          }
          taskCallsB.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });
          return {
            text: 'Aborted migration per STOP.',
            stopReason: 'stop', toolCalls: [],
            usage: { inputTokens: 900, outputTokens: 20, costCents: 1 },
          };
        },
      };

      const resB = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'worker-stop-reactive',
        sessionId: 'sess-r4-p0-reactive',
        provider: providerB,
        contextWindowTokens: windowTokens,
        existingStore: ro,
        existingClient: admin,
      });

      assert.equal(resB.status, 'completed', `Expected completed, got ${resB.status} (${resB.reason})`);
      assert.equal(resB.autoCompacted, true);
      assert.equal(taskCallsB.length, 1);
      const combinedB = taskCallsB[0]!.messages.map((m) => m.content).join('\n');
      assert.ok(
        combinedB.includes('STOP RIGHT NOW — abort migration!'),
        `Oversized initial batch MUST pin standalone Owner STOP verbatim despite lossy summarizer (summarizerCalled=${summarizerCalled})`,
      );
    } finally {
      ro.close();
      await admin.close();
      await kernel.stop();
    }
  });

  it('deterministic fallback: fitting initial batch [big1, STOP, big3] and planCompaction preserve middle Owner STOP verbatim', async () => {
    // Direct unit check on planCompaction / buildAutoCompactHandoff (compact.ts:529-560)
    const entries = [
      { id: 'in-1', kind: 'input', from: 'user', text: `Goal block: ${'G'.repeat(8_000)}`, active: true, isGoal: true },
      { id: 'in-2', kind: 'input', from: 'user', text: 'STOP EVERYTHING IMMEDIATELY!', active: true },
      { id: 'in-3', kind: 'input', from: 'user', text: `Trailing log dump: ${'T'.repeat(16_000)}`, active: true },
    ];
    const plan = planCompaction(entries, { maxTokens: 1_000 });
    assert.ok(
      plan.kept.some((k) => k.entryId === 'in-2'),
      'planCompaction MUST reserve middle Owner STOP directive before newer huge input exhausts budget',
    );
    const handoff = buildAutoCompactHandoff(entries, { maxSummaryTokens: 512 });
    assert.ok(
      handoff.handoffBody.includes('STOP EVERYTHING IMMEDIATELY!'),
      'buildAutoCompactHandoff MUST preserve middle Owner STOP verbatim',
    );

    // End-to-end runner loop check with zero-LLM fallback (summarizer returns empty)
    const dir = makeDir('leaf-r4-p0-det-');
    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();
    const ro = new ReadOnlyLocalStore({
      dbPath: kernel.config.stateDbPath,
      tracesDir: kernel.config.tracesDir,
    });

    try {
      await admin.upsertActor({
        id: 'worker-stop-det',
        kind: 'worker',
        name: 'Stop Det Worker',
        model: 'openai/gpt-5.4',
        budgetCents: 1000,
      });
      const sysPrompt = buildSystemPrompt({
        actor: ro.actors.get('worker-stop-det')!,
        model: 'openai/gpt-5.4',
        store: ro,
      });
      const windowTokens = 8_192;
      const baseSysTokens = estimateRequestTokens({
        model: 'openai/gpt-5.4',
        system: sysPrompt,
        messages: [],
        tools: [],
      });
      const halfChars = Math.max(2_000, Math.floor(((windowTokens - baseSysTokens - 500) * 4) / 2));
      const s1 = await admin.postInbox({
        targetActorId: 'worker-stop-det',
        senderId: 'user',
        kind: 'input',
        payload: { text: `Chunk 1: ${'X'.repeat(halfChars)}` },
      });
      const s2 = await admin.postInbox({
        targetActorId: 'worker-stop-det',
        senderId: 'user',
        kind: 'input',
        payload: { text: 'STOP NOW — cancel batch!' },
      });
      const s3 = await admin.postInbox({
        targetActorId: 'worker-stop-det',
        senderId: 'user',
        kind: 'input',
        payload: { text: `Chunk 3: ${'Y'.repeat(halfChars)}` },
      });

      const taskCalls: ModelRequest[] = [];
      const provider: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          if (req.toolChoice === 'none') {
            return { text: '', stopReason: 'stop', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0, costCents: 0 }, finishReason: 'stop' };
          }
          taskCalls.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });
          return {
            text: 'Cancelled batch per STOP.',
            stopReason: 'stop', toolCalls: [],
            usage: { inputTokens: 1000, outputTokens: 20, costCents: 1 },
          };
        },
      };

      const res = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'worker-stop-det',
        sessionId: 'sess-r4-p0-det',
        provider,
        contextWindowTokens: windowTokens,
        existingStore: ro,
        existingClient: admin,
      });

      assert.equal(res.status, 'completed', `Expected completed, got ${res.status} (${res.reason})`);
      assert.equal(taskCalls.length, 1);
      const combined = taskCalls[0]!.messages.map((m) => m.content).join('\n');
      assert.ok(
        combined.includes('STOP NOW — cancel batch!'),
        'Zero-LLM deterministic path MUST deliver middle Owner STOP verbatim',
      );
      assert.deepEqual([...res.drainedInboxSeqs].sort((a, b) => a - b), [s1.inboxSeq, s2.inboxSeq, s3.inboxSeq]);
    } finally {
      ro.close();
      await admin.close();
      await kernel.stop();
    }
  });

  it('8 live <world> questions are included in post-compact budget so fitting solo input + <world> stays <= 8,192 tokens', async () => {
    const dir = makeDir('leaf-r4-p1-world-budget-');
    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();
    const ro = new ReadOnlyLocalStore({
      dbPath: kernel.config.stateDbPath,
      tracesDir: kernel.config.tracesDir,
    });

    try {
      await admin.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'Master',
        model: 'openai/gpt-5.4',
        budgetCents: 1000,
      });

      // Turn 1: seed old activeView history (~14k chars) so Turn 2 triggers auto-compact.
      await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'input',
        payload: { text: `Prior turn history: ${'H'.repeat(7_000)}` },
      });
      const t1 = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'root',
        sessionId: 'sess-r4-p1-t1',
        provider: {
          kind: 'mock',
          async generate() {
            return {
              text: `Prior assistant analysis: ${'R'.repeat(7_000)}`,
              stopReason: 'stop', toolCalls: [],
              usage: { inputTokens: 1000, outputTokens: 400, costCents: 1 },
            };
          },
        },
        contextWindowTokens: 32_000,
        existingStore: ro,
        existingClient: admin,
      });
      assert.equal(t1.status, 'completed');

      // Seed 8 live open owner requests so <world> adds ~400+ tokens!
      await admin.request({ op: 'issue.create', issue: { id: 'I250', title: 'World budget issue', assigneeId: 'root' } });
      for (let i = 1; i <= 8; i += 1) {
        await admin.postInbox({
          targetActorId: 'user',
          senderId: 'root',
          kind: 'issue_say',
          refId: 'I250',
          needsReply: true,
          payload: {
            text: `Open question #${i}: confirm production cutover window, rollback threshold, and canary SLA`,
          },
        });
      }

      const windowTokens = 8_192;
      const sysPrompt = buildSystemPrompt({
        actor: ro.actors.get('root')!,
        model: 'openai/gpt-5.4',
        store: ro,
      });
      const baseSysTokens = estimateRequestTokens({
        model: 'openai/gpt-5.4',
        system: sysPrompt,
        messages: [],
        tools: [],
      });
      // Craft solo input so solo input + 8 <world> questions is ~7,850 tokens (fits <= 8,192,
      // leaving ~340 tokens for handoff — previously failed at ~8,258 > 8,192!).
      const inputTokensTarget = Math.max(1_000, windowTokens - baseSysTokens - 850);
      const uniqueMarker = 'WORLD_BUDGET_TAIL_MARKER_4422';
      await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'input',
        payload: { text: `SOLO_INPUT_${'W'.repeat(inputTokensTarget * 4)}_${uniqueMarker}` },
      });

      const taskCalls: Array<{ req: ModelRequest; tokens: number }> = [];
      const strictProvider: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          if (req.toolChoice === 'none') {
            return {
              text: 'Compacted summary of prior history: analyzed deployment plan and pending questions.',
              stopReason: 'stop', toolCalls: [],
              usage: { inputTokens: 1000, outputTokens: 40, costCents: 1 },
            };
          }
          const tokens = estimateRequestTokens({
            model: req.model,
            system: req.system,
            messages: req.messages,
            tools: req.tools,
          });
          if (tokens > windowTokens) {
            throw new ContextWindowExceededError({
              provider: 'mock',
              model: req.model,
              estimatedTokens: tokens,
              contextWindow: windowTokens,
            });
          }
          taskCalls.push({ req: { ...req, messages: req.messages.map((m) => ({ ...m })) }, tokens });
          return {
            text: 'Completed within 8,192 budget including 8 <world> questions.',
            stopReason: 'stop', toolCalls: [],
            usage: { inputTokens: tokens, outputTokens: 20, costCents: 1 },
          };
        },
      };

      const t2 = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'root',
        sessionId: 'sess-r4-p1-t2',
        provider: strictProvider,
        contextWindowTokens: windowTokens,
        existingStore: ro,
        existingClient: admin,
      });

      assert.equal(t2.status, 'completed', `Expected completed, got ${t2.status} (${t2.reason})`);
      assert.equal(t2.autoCompacted, true);
      assert.equal(taskCalls.length, 1, 'Strict <=8,192 provider MUST succeed on attempt 1');
      assert.ok(
        taskCalls[0]!.tokens <= windowTokens,
        `Actual sent prompt tokens (${taskCalls[0]!.tokens}) must be <= ${windowTokens}`,
      );
      const sentText = taskCalls[0]!.req.messages.map((m) => m.content).join('\n');
      assert.ok(sentText.includes(uniqueMarker), 'Fitting solo input must survive verbatim');
      assert.ok(sentText.includes('<world>'), 'Live <world> block must be present in sent prompt');
      assert.ok(sentText.includes('Q8'), 'Live <world> questions must be present in sent prompt');
    } finally {
      ro.close();
      await admin.close();
      await kernel.stop();
    }
  });
});
