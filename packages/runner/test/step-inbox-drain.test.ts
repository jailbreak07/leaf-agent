import type { RunnerToolExecutor } from '../src/runner-loop.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import fsp from 'node:fs/promises';
import { createSandboxDriver } from '../../execd/src/index.ts';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
  startKernel,
  type BoundaryMessageInput,
  type BoundaryViewEntryInput,
} from '../../kernel/src/index.ts';
import { appendPendingInboxStepEntries, hydrateTurnContext } from './helpers/mock-turn-context.ts';
import { ToolExecutorBridge, type ModelResponse } from '../src/index.ts';
import { BoundaryClient } from '../src/boundary-client.ts';
import { finishToolCall, startToolCall } from '../src/pi-core/calls.ts';
import {
  sanitizeMessagesForAnthropic,
  validateAnthropicToolHistory,
} from '../src/pi-core/history-sanitizer.ts';
import type { ModelProvider, ModelRequest } from '../src/pi-core/provider.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import {
  DEFAULT_MID_TURN_INJECT_MODE,
  resolveMidTurnInjectMode,
} from '../src/step-inbox-drain.ts';
import { DEFAULT_SOON_WAKEUP_MS, ReadOnlyLocalStore } from '../src/store-ro.ts';
import {
  writeTraceBlobAtomic,
} from '../src/tools/executor-bridge.ts';

describe('Part 3: Configurable protocol-safe mid-turn step injection (step-inbox-drain)', () => {
  const tempDirs: string[] = [];

  function makeDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-step-inbox-drain-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('defaults to "off" and resolves explicit > settings.json > env > off precedence', () => {
    const dir = makeDir();
    const settingsPath = path.join(dir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ midTurnInjectMode: 'tool_result_note' }), 'utf8');

    assert.equal(DEFAULT_MID_TURN_INJECT_MODE, 'off');
    assert.equal(resolveMidTurnInjectMode({ env: {} }), 'off');
    assert.equal(
      resolveMidTurnInjectMode({ env: { LEAF_MID_TURN_INJECT_MODE: 'tool_result_note' } }),
      'tool_result_note',
    );
    assert.equal(
      resolveMidTurnInjectMode({ settingsPath, env: {} }),
      'tool_result_note',
    );
    assert.equal(
      resolveMidTurnInjectMode({ explicit: 'off', settingsPath, env: { LEAF_MID_TURN_INJECT_MODE: 'tool_result_note' } }),
      'off',
    );
  });

  it('a parent correction posted during generation reaches the next worker prompt after the soon window', async () => {
    const dir = makeDir();
    const config = { dbPath: path.join(dir, 'state.db'), tracesDir: path.join(dir, 'traces'), socketPath: path.join(dir, 'kernel.sock') };
    const kernel = await startKernel({ stateDbPath: config.dbPath, tracesDir: config.tracesDir, socketPath: config.socketPath, groupCommitMs: 1 });
    const admin = new BoundaryClient(config.socketPath);
    await admin.connect();
    const ro = new ReadOnlyLocalStore(config);
    try {
      await admin.upsertActor({ id: 'root', kind: 'root', name: 'Master' });
      const actorId = 'child';
      await admin.upsertActor({ id: actorId, kind: 'worker', name: actorId, parentId: 'root', model: 'openai/gpt-5.4', budgetCents: 500 });
      const post = (body: string, readUrgency: 'normal' | 'soon') =>
        admin.postInbox({ targetActorId: actorId, senderId: 'root', kind: 'message', payload: { body }, readUrgency });
      const first = await post('compare build options', 'normal');
      const correction = 'use local nodes only';
      let correctionSeq = 0;
      const inputs: string[] = [];
      const provider: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          inputs.push(req.messages.map(m => m.content).join('\n'));
          if (inputs.length === 1) correctionSeq = (await post(correction, 'soon')).inboxSeq;
          return { text: 'done', stopReason: 'stop', toolCalls: [], usage: { inputTokens: 30, outputTokens: 5, costCents: 1 } };
        },
      };
      const run = (sessionId: string) => runFixtureTurn({ ...config, actorId, sessionId, provider });
      assert.deepEqual((await run('first')).drainedInboxSeqs, [first.inboxSeq]);
      assert.equal(inputs[0]!.includes(correction), false);
      const queued = ro.inbox.peek(actorId).find(m => m.seq === correctionSeq);
      assert.ok(queued);
      const due = Math.max(queued.createdAt, queued.deliverAt) + DEFAULT_SOON_WAKEUP_MS;
      assert.equal(ro.findCandidateActors(due - 1).includes(actorId), false);
      assert.equal(ro.findCandidateActors(due).includes(actorId), true);
      assert.deepEqual((await run('second')).drainedInboxSeqs, [correctionSeq]);
      assert.ok(inputs[1]!.includes(correction));
      assert.equal(ro.findCandidateActors(due).includes(actorId), false);
    } finally {
      ro.close();
      await admin.close();
      await kernel.stop();
    }
  });

  it('mode "off" (default) performs zero mid-turn drain and leaves new user message for next turn', async () => {
    const dir = makeDir();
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
        budgetCents: 500,
      });
      const first = await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'message',
        payload: { text: 'Initial request' },
      });

      let midTurnSeq = 0;
      const capturedRequests: ModelRequest[] = [];
      let step = 0;
      const provider: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          capturedRequests.push({
            ...req,
            messages: req.messages.map((m) => ({ ...m })),
          });
          step += 1;
          if (step === 1) {
            return {
              text: 'Checking workspace',
              stopReason: 'tool_calls', toolCalls: [{ callId: 'c1', tool: 'bash', args: { command: 'echo ok' } }],
              usage: { inputTokens: 30, outputTokens: 10, costCents: 1 },
            };
          }
          return {
            text: 'Completed initial request',
            stopReason: 'stop', toolCalls: [],
            usage: { inputTokens: 45, outputTokens: 12, costCents: 1 },
          };
        },
      };

      const toolExecutor = {
        executeCall: async (batch, spec) => {
          startToolCall(batch, spec, `tool_${spec.callId}`);
          // Simulate a non-interrupting user follow-up arriving mid-turn while the tool is running!
          const posted = await admin.postInbox({
            targetActorId: 'root',
            senderId: 'user',
            kind: 'message',
            payload: { text: 'Mid-turn follow-up that must wait when off', noInterrupt: true },
          });
          midTurnSeq = posted.inboxSeq;
          const record = finishToolCall(batch, spec.callId, {
            text: 'bash output ok',
            isError: false,
            exitCode: 0,
          });
          return { record, outboundInbox: [], endTurn: false };
        },
      } satisfies RunnerToolExecutor;

      const summary = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'root',
        sessionId: 'sess-inject-off',
        provider,
        toolExecutor,
        // Explicitly omit midTurnInjectMode to verify safe default `'off'`.
      });

      assert.equal(summary.status, 'completed');
      assert.equal(summary.stepsCompleted, 2);
      assert.deepEqual(summary.drainedInboxSeqs, [first.inboxSeq]);
      assert.ok(midTurnSeq > first.inboxSeq);

      // Step 2 MUST NOT see the mid-turn message.
      const step2Messages = capturedRequests[1]!.messages;
      assert.equal(step2Messages.at(-1)?.role, 'tool');
      assert.equal(step2Messages.at(-1)?.content, 'bash output ok');
      assert.ok(
        !step2Messages.some((m) => m.content.includes('Mid-turn follow-up')),
        'mid-turn message must not be injected when mode is off',
      );

      // The mid-turn message MUST remain undrained for the next turn (ignore synthetic delivery_hint).
      const remaining = ro.inbox.peek('root', 10).filter((m) => m.kind !== 'delivery_hint');
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0]!.seq, midTurnSeq);
    } finally {
      ro.close();
      await admin.close();
      await kernel.stop();
    }
  });

  it('mode "tool_result_note" attaches <ch:owner> inside last tool_result, marks consumed, preserves strict alternation & frozen prefix', async () => {
    const dir = makeDir();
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
        budgetCents: 500,
      });
      const first = await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'message',
        payload: { text: 'Inspect deployment' },
      });

      let midTurnSeq = 0;
      const capturedRequests: ModelRequest[] = [];
      let step = 0;
      const provider: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          capturedRequests.push({
            ...req,
            messages: req.messages.map((m) => ({ ...m })),
          });
          step += 1;
          if (step === 1) {
            return {
              text: 'Running two checks',
              stopReason: 'tool_calls', toolCalls: [
                { callId: 'c1', tool: 'bash', args: { command: 'echo check1' } },
                { callId: 'c2', tool: 'bash', args: { command: 'echo check2' } },
              ],
              usage: { inputTokens: 35, outputTokens: 14, costCents: 1 },
            };
          }
          await admin.postInbox({
            targetActorId: 'user',
            senderId: 'root',
            kind: 'message',
            payload: { text: 'Acknowledged mid-turn update and finished deployment check.' },
          });
          return {
            text: 'Acknowledged mid-turn update and finished deployment check.',
            stopReason: 'stop', toolCalls: [],
            usage: { inputTokens: 60, outputTokens: 18, costCents: 1 },
          };
        },
      };

      const toolExecutor = {
        executeCall: async (batch, spec) => {
          startToolCall(batch, spec, `tool_${spec.callId}`);
          if (spec.callId === 'c1') {
            const posted = await admin.postInbox({
              targetActorId: 'root',
              senderId: 'user',
              kind: 'message',
              payload: { text: 'Also check latency p99 before replying' },
            });
            midTurnSeq = posted.inboxSeq;
          }
          const record = finishToolCall(batch, spec.callId, {
            text: `result:${spec.callId}`,
            isError: false,
            exitCode: 0,
          });
          return { record, outboundInbox: [], endTurn: false };
        },
      } satisfies RunnerToolExecutor;

      const summary = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'root',
        sessionId: 'sess-inject-note',
        provider,
        toolExecutor,
        midTurnInjectMode: 'tool_result_note',
      });

      assert.equal(summary.status, 'completed');
      assert.equal(summary.stepsCompleted, 2);
      assert.ok(midTurnSeq > first.inboxSeq);
      assert.deepEqual(
        [...summary.drainedInboxSeqs].sort((a, b) => a - b),
        [first.inboxSeq, midTurnSeq],
      );

      // 1. Frozen system prefix MUST NOT be mutated between step 1 and step 2.
      assert.equal(capturedRequests.length, 2);
      assert.equal(capturedRequests[1]!.system, capturedRequests[0]!.system);

      // 2. Step 2 message sequence preserves strict tool_result -> assistant alternation
      //    (no raw role:'user' appended after tool_result!).
      const step2Messages = capturedRequests[1]!.messages;
      // Empty workspaces have no world frame. Replay the entire observed prefix in either case.
      const prefix = capturedRequests[0]!.messages;
      assert.deepEqual(step2Messages.slice(0, prefix.length), prefix);
      const continuation = step2Messages.slice(prefix.length);
      assert.deepEqual(continuation.map(m => m.role), ['assistant', 'tool', 'tool']);
      assert.equal(continuation[1]!.content, 'result:c1', 'earlier tool result untouched');
      assert.match(continuation[2]!.content, /^result:c2\n\n<ch:owner id="inbox:root:\d+" ts="\d{2}-\d{2} \d{2}:\d{2}Z">\nAlso check latency p99 before replying\n<\/ch:owner>$/);

      // Validate strict Anthropic tool history alternation with zero violations.
      const anthropicMsgs = sanitizeMessagesForAnthropic(step2Messages);
      const validation = validateAnthropicToolHistory(anthropicMsgs);
      assert.equal(validation.ok, true, `unexpected alternation violations: ${validation.violations.join('; ')}`);

      // 3. Marked consumed in SQLite inbox (zero double-delivery on next turn!).
      assert.deepEqual(ro.inbox.peek('root', 10), []);
      const persistedMsg = ro.messages.get(`inbox:root:${midTurnSeq}`);
      assert.ok(persistedMsg, 'mid-turn user message durably persisted in messages_meta');
      assert.equal(persistedMsg.role, 'user');
      assert.equal(persistedMsg.summary, 'Also check latency p99 before replying');
      assert.equal(persistedMsg.meta.midTurnInjected, true);

      // Running another turn immediately sees an empty inbox (no double-delivery!).
      const nextTurnIdle = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'root',
        sessionId: 'sess-inject-note-next-idle',
      });
      assert.equal(nextTurnIdle.status, 'idle');
      assert.equal(nextTurnIdle.reason, 'inbox_empty');

      // 4. Subsequent turn hydration ALSO keeps strict alternation and zero duplicate user entry.
      await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'message',
        payload: { text: 'Turn 2 question' },
      });
      let turn2Req: ModelRequest | undefined;
      const turn2Provider: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          turn2Req = { ...req, messages: req.messages.map((m) => ({ ...m })) };
          return {
            text: 'Turn 2 answer',
            stopReason: 'stop', toolCalls: [],
            usage: { inputTokens: 50, outputTokens: 10, costCents: 1 },
          };
        },
      };
      const turn2Summary = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'root',
        sessionId: 'sess-inject-note-turn2',
        provider: turn2Provider,
      });
      assert.equal(turn2Summary.status, 'completed');
      assert.ok(turn2Req);
      assert.deepEqual(
        turn2Req.messages.filter(m => !m.apiWorld).map((m) => m.role),
        ['user', 'assistant', 'tool', 'tool', 'assistant', 'user'],
      );
      const turn2Validation = validateAnthropicToolHistory(sanitizeMessagesForAnthropic(turn2Req.messages));
      assert.equal(turn2Validation.ok, true, `turn 2 alternation violations: ${turn2Validation.violations.join('; ')}`);
    } finally {
      ro.close();
      await admin.close();
      await kernel.stop();
    }
  });

  it('opts in cleanly via Gateway settings.json without explicit RunnerLoopConfig override', async () => {
    const dir = makeDir();
    const settingsPath = path.join(dir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ midTurnInjectMode: 'tool_result_note' }), 'utf8');

    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();

    try {
      await admin.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'Master',
        model: 'openai/gpt-5.4',
        budgetCents: 500,
      });
      await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'message',
        payload: { text: 'Start task' },
      });

      let step2LastToolContent = '';
      let step = 0;
      const provider: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          step += 1;
          if (step === 1) {
            return {
              text: 'Working',
              stopReason: 'tool_calls', toolCalls: [{ callId: 's1', tool: 'bash', args: { command: 'true' } }],
              usage: { inputTokens: 20, outputTokens: 10, costCents: 1 },
            };
          }
          step2LastToolContent = req.messages.at(-1)?.content ?? '';
          return {
            text: 'Done',
            stopReason: 'stop', toolCalls: [],
            usage: { inputTokens: 30, outputTokens: 10, costCents: 1 },
          };
        },
      };

      const toolExecutor = {
        executeCall: async (batch, spec) => {
          startToolCall(batch, spec, `tool_${spec.callId}`);
          await admin.postInbox({
            targetActorId: 'root',
            senderId: 'im:feishu:owner',
            kind: 'message',
            payload: { text: 'Urgent note from settings.json opt-in' },
          });
          await admin.postInbox({
            targetActorId: 'root', senderId: 'user', kind: 'user_message',
            payload: { text: 'inspect screenshot', images: [`/api/images/${'a'.repeat(64)}`] },
          });
          await admin.postInbox({
            targetActorId: 'root', senderId: 'user', kind: 'message',
            payload: { text: 'remote only', requiredCapabilities: ['gpu-metal'] },
          });
          const record = finishToolCall(batch, spec.callId, {
            text: 'step1-ok',
            isError: false,
            exitCode: 0,
          });
          return { record, outboundInbox: [], endTurn: false };
        },
      } satisfies RunnerToolExecutor;

      const summary = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'root',
        sessionId: 'sess-settings-optin',
        settingsPath,
        provider,
        toolExecutor,
      });

      assert.equal(summary.status, 'completed');
      assert.doesNotMatch(step2LastToolContent, /remote only|inspect screenshot/);
      const inbox = new ReadOnlyLocalStore({ dbPath: kernel.config.stateDbPath, tracesDir: kernel.config.tracesDir });
      try {
        assert.ok(inbox.inbox.peek('root', 10).some(m => m.payload.text === 'inspect screenshot'));
      } finally {
        inbox.close();
      }
      const pending = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath, tracesDir: kernel.config.tracesDir, socketPath: kernel.config.socketPath,
        actorId: 'root', sessionId: 'sess-standby', provider,
      });
      assert.equal(pending.reason, 'node_capabilities_required');
      assert.deepEqual(pending.drainedInboxSeqs, []);
      assert.match(step2LastToolContent, /<ch:owner id="inbox:root:\d+" ts="\d{2}-\d{2} \d{2}:\d{2}Z">\nUrgent note from settings\.json opt-in\n<\/ch:owner>/);
    } finally {
      await admin.close();
      await kernel.stop();
    }
  });

  it('preserves <ch:owner> note across turns when tool output spills to CAS trace', async () => {
    const dir = makeDir();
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
        budgetCents: 500,
      });
      await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'message',
        payload: { text: 'Run verbose diagnostics' },
      });

      const spilledBody = `SPILLED_TRACE_HEADER\n${'diag-line\n'.repeat(200)}SPILLED_TRACE_FOOTER`;
      let midTurnSeq = 0;
      let step = 0;
      const turn1Provider: ModelProvider = {
        kind: 'mock',
        async generate() {
          step += 1;
          if (step === 1) {
            return {
              text: 'Collecting verbose logs',
              stopReason: 'tool_calls', toolCalls: [{ callId: 'c_spill', tool: 'bash', args: { command: 'cat large.log' } }],
              usage: { inputTokens: 25, outputTokens: 10, costCents: 1 },
            };
          }
          return {
            text: 'Processed logs and noted your mid-turn update.',
            stopReason: 'stop', toolCalls: [],
            usage: { inputTokens: 60, outputTokens: 12, costCents: 1 },
          };
        },
      };

      const toolExecutor = {
        executeCall: async (batch, spec) => {
          startToolCall(batch, spec, `tool_${spec.callId}`);
          const posted = await admin.postInbox({
            targetActorId: 'root',
            senderId: 'user',
            kind: 'message',
            payload: { text: 'Focus on timeout errors in the logs', issueId: 'I4200' },
          });
          midTurnSeq = posted.inboxSeq;

          const blob = writeTraceBlobAtomic(kernel.config.tracesDir, spilledBody);
          const traceId = 'tool_spill_1';
          const record = finishToolCall(batch, spec.callId, {
            text: '[truncated inline summary; full output spilled to tool_spill_1]',
            isError: false,
            exitCode: 0,
          });
          return {
            record,
            trace: {
              id: traceId,
              sha256: blob.sha256,
              bytes: blob.bytes,
              compressedBytes: blob.compressedBytes,
              codec: blob.codec,
              expiresAt: null,
              pinned: false,
            },
            outboundInbox: [],
            endTurn: false,
          };
        },
      } satisfies RunnerToolExecutor;

      const turn1Summary = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'root',
        sessionId: 'sess-spill-turn1',
        provider: turn1Provider,
        toolExecutor,
        midTurnInjectMode: 'tool_result_note',
      });
      assert.equal(turn1Summary.status, 'completed');
      assert.ok(midTurnSeq > 0);

      // Confirm CAS trace body itself has only the spilled tool output (no inline channel envelope)
      // while messages_meta carries both traceId and meta.midTurnUserUpdates.
      const rawTrace = ro.traces.readBody('tool_spill_1');
      assert.equal(rawTrace.text, spilledBody);
      assert.ok(!rawTrace.text.includes('<ch:owner'));
      assert.ok(!rawTrace.text.includes('<user-update'));
      const toolMsgMeta = ro.messages.get('tool_c_spill');
      assert.equal(toolMsgMeta?.traceId, 'tool_spill_1');
      assert.ok(Array.isArray(toolMsgMeta?.meta?.midTurnUserUpdates));

      // Turn 2 hydrates from the spilled CAS trace and must preserve the <ch:owner> note.
      await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'message',
        payload: { text: 'Did you remember my timeout focus note?' },
      });
      let turn2Req: ModelRequest | undefined;
      const turn2Provider: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          turn2Req = { ...req, messages: req.messages.map((m) => ({ ...m })) };
          return {
            text: 'Yes, timeout errors were noted.',
            stopReason: 'stop', toolCalls: [],
            usage: { inputTokens: 80, outputTokens: 10, costCents: 1 },
          };
        },
      };

      const turn2Summary = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'root',
        sessionId: 'sess-spill-turn2',
        provider: turn2Provider,
      });
      assert.equal(turn2Summary.status, 'completed');
      assert.ok(turn2Req);

      const hydratedTool = turn2Req.messages.find((m) => m.role === 'tool');
      assert.ok(hydratedTool, 'expected hydrated tool message in turn 2');
      assert.ok(
        !hydratedTool.content.includes('SPILLED_TRACE_HEADER'),
        'hydrated tool message must prefer persisted truncated summary over full spilled CAS body',
      );
      assert.match(
        hydratedTool.content,
        new RegExp(`^\\[truncated inline summary; full output spilled to tool_spill_1\\]\\n\\n<ch:owner id="inbox:root:${midTurnSeq}" ts="\\d{2}-\\d{2} \\d{2}:\\d{2}Z" issue="I4200">\\nFocus on timeout errors in the logs\\n</ch:owner>$`),
        'hydrated spilled tool result must stay byte-identical to Turn 1 summary with <ch:owner issue="..."> envelope preserved once',
      );

      const validation = validateAnthropicToolHistory(sanitizeMessagesForAnthropic(turn2Req.messages));
      assert.equal(validation.ok, true, `unexpected alternation violations: ${validation.violations.join('; ')}`);
    } finally {
      ro.close();
      await admin.close();
      await kernel.stop();
    }
  });
});

async function setupHarness(prefix: string) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  fs.mkdirSync(tracesDir, { recursive: true });
  const sockPath = path.join(tmpDir, 'kernel.sock');
  const db = openKernelDb(dbPath);
  const server = new KernelServer(db, { socketPath: sockPath, tracesDir, groupCommitMs: 2 });
  const client = new KernelClient(sockPath);
  await server.start();
  await client.connect();
  const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

  await client.request({
    op: 'actor.upsert',
    actor: {
      id: 'agent1',
      kind: 'root',
      name: 'Master',
      status: 'idle',
      model: 'mock/v1',
      workDir: tmpDir,
    },
  });

  const cleanup = async () => {
    store.close();
    client.close();
    await server.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return { tmpDir, dbPath, tracesDir, db, server, client, store, cleanup };
}

describe('mid-turn history.delete(inbox) must not be resurrected by in-flight boundary.commit', () => {
  it('suppresses deleted claimed inbox mirror in boundary.commit so next hydrateTurnContext omits deleted input', async () => {
    const env = await setupHarness('leaf-r71-p1-main-');
    try {
      const posted = (await env.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user_message',
          payload: { text: 'R71_TEST_INPUT' },
        },
      })) as { inboxSeq: number };

      const acq = (await env.client.request({
        op: 'turn.acquire',
        actorId: 'agent1',
        turnId: 'turn-r71-1',
      })) as { ok: boolean; leaseEpoch: number; claimedInboxSeqs?: number[] };
      assert.equal(acq.ok, true);
      assert.deepEqual(acq.claimedInboxSeqs, [posted.inboxSeq]);

      const peeked = env.store.inbox.getBySeqs('agent1', [posted.inboxSeq]);
      assert.equal(peeked.length, 1);

      const hydratedBefore = hydrateTurnContext({
        store: env.store,
        actorId: 'agent1',
        peekedInbox: peeked,
        readTraceBodies: {},
      });
      assert.equal(hydratedBefore.pendingInboxPersist.length, 1);
      assert.ok(
        hydratedBefore.modelMessages.some((m) => m.content.includes('R71_TEST_INPUT')),
        'initial turn context reads the claimed message',
      );

      // User deletes the delivered input while the assistant is still thinking
      const deleted = await env.client.request({
        op: 'history.delete',
        target: {
          kind: 'inbox',
          key: String(posted.inboxSeq),
          confirm: true,
          workspace: env.dbPath,
        },
      });
      assert.equal(deleted, true);

      // In-flight turn commits with the original lease, snapshot, and appendPendingInboxStepEntries
      const stepMessages: BoundaryMessageInput[] = [];
      const stepViewEntries: BoundaryViewEntryInput[] = [];
      const nextPos = appendPendingInboxStepEntries(
        hydratedBefore.pendingInboxPersist,
        stepMessages,
        stepViewEntries,
        hydratedBefore.snapshot.viewWatermarkPos + 1,
      );
      stepMessages.push({
        id: 'msg:r71:a1',
        role: 'assistant',
        kind: 'assistant',
        summary: 'ok',
        tokenCount: 1,
      });
      stepViewEntries.push({
        entryId: 'msg:r71:a1',
        entryKind: 'assistant',
        position: nextPos,
        active: true,
        tokenCount: 1,
      });

      const commitPayload = {
        actorId: 'agent1',
        turnId: 'turn-r71-1',
        leaseEpoch: acq.leaseEpoch,
        idempotencyKey: 'batch:r71:1',
        expectedSyncSeq: hydratedBefore.snapshot.actorVersion,
        expectedContextGeneration: hydratedBefore.snapshot.contextGeneration,
        expectedViewWatermark: hydratedBefore.snapshot.viewWatermarkPos,
        actorStatus: 'idle',
        turnAttemptSettlement: {
          status: 'completed' as const,
          hadProgress: true,
          stepsCompleted: 1,
        },
        messages: stepMessages,
        viewEntries: stepViewEntries,
        drainInboxSeqs: [posted.inboxSeq],
      };

      const committed = (await env.client.request({
        op: 'boundary.commit',
        boundary: commitPayload,
      })) as { drained: number; idempotent?: boolean };
      assert.equal(committed.drained, 0);

      // Deleted inbox mirror must NOT be resurrected in messages_meta or view_entries
      const mirrorId = `inbox:agent1:${posted.inboxSeq}`;
      const mirrorMsg = env.db.raw.prepare('SELECT id FROM messages_meta WHERE id = ?').get(mirrorId);
      assert.equal(mirrorMsg, undefined);
      const mirrorView = env.db.raw
        .prepare('SELECT entry_id FROM view_entries WHERE actor_id = ? AND entry_id = ?')
        .get('agent1', mirrorId);
      assert.equal(mirrorView, undefined);

      // Assistant reply is preserved normally
      const assistantMsg = env.db.raw.prepare('SELECT summary FROM messages_meta WHERE id = ?').get('msg:r71:a1') as
        | { summary: string }
        | undefined;
      assert.equal(assistantMsg?.summary, 'ok');

      // Idempotent retry returns cached result without resurrecting deleted input
      const replayed = (await env.client.request({
        op: 'boundary.commit',
        boundary: commitPayload,
      })) as { drained: number; idempotent?: boolean };
      assert.equal(replayed.idempotent, true);
      assert.equal(env.db.raw.prepare('SELECT id FROM messages_meta WHERE id = ?').get(mirrorId), undefined);

      // Next turn hydrateTurnContext must NOT contain the deleted input string
      const hydratedNext = hydrateTurnContext({
        store: env.store,
        actorId: 'agent1',
        peekedInbox: [],
        readTraceBodies: {},
      });
      assert.equal(hydratedNext.modelMessages.length, 1);
      assert.equal(hydratedNext.modelMessages[0]!.role, 'assistant');
      assert.equal(hydratedNext.modelMessages[0]!.content, 'ok');
      assert.equal(
        hydratedNext.modelMessages.some((m) => m.content.includes('R71_TEST_INPUT')),
        false,
      );
    } finally {
      await env.cleanup();
    }
  });

  it('suppresses only the deleted seq on a non-final step without drainInboxSeqs while keeping surviving seqs', async () => {
    const env = await setupHarness('leaf-r71-p1-partial-');
    try {
      const secretPost = (await env.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user_message',
          payload: { text: 'SECRET_TO_DELETE' },
        },
      })) as { inboxSeq: number };
      const keepPost = (await env.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user_message',
          payload: { text: 'KEEP_ME_SAFE' },
        },
      })) as { inboxSeq: number };

      const acq = (await env.client.request({
        op: 'turn.acquire',
        actorId: 'agent1',
        turnId: 'turn-r71-2',
      })) as { ok: boolean; leaseEpoch: number };
      assert.equal(acq.ok, true);

      const peeked = env.store.inbox.getBySeqs('agent1', [secretPost.inboxSeq, keepPost.inboxSeq]);
      const hydrated = hydrateTurnContext({
        store: env.store,
        actorId: 'agent1',
        peekedInbox: peeked,
        readTraceBodies: {},
      });

      // Delete only the first message before Step 1 commits (no drainInboxSeqs on intermediate step)
      const deleted = await env.client.request({
        op: 'history.delete',
        target: {
          kind: 'inbox',
          key: String(secretPost.inboxSeq),
          confirm: true,
          workspace: env.dbPath,
        },
      });
      assert.equal(deleted, true);

      const stepMessages: BoundaryMessageInput[] = [];
      const stepViewEntries: BoundaryViewEntryInput[] = [];
      const nextPos = appendPendingInboxStepEntries(
        hydrated.pendingInboxPersist,
        stepMessages,
        stepViewEntries,
        hydrated.snapshot.viewWatermarkPos + 1,
      );
      stepMessages.push({
        id: 'msg:r71:step1:a1',
        role: 'assistant',
        kind: 'assistant',
        summary: 'checking',
        tokenCount: 2,
      });
      stepViewEntries.push({
        entryId: 'msg:r71:step1:a1',
        entryKind: 'assistant',
        position: nextPos,
        active: true,
        tokenCount: 2,
      });

      await env.client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'agent1',
          turnId: 'turn-r71-2',
          leaseEpoch: acq.leaseEpoch,
          idempotencyKey: 'batch:r71-2:1',
          expectedSyncSeq: hydrated.snapshot.actorVersion,
          expectedContextGeneration: hydrated.snapshot.contextGeneration,
          expectedViewWatermark: hydrated.snapshot.viewWatermarkPos,
          actorStatus: 'running',
          messages: stepMessages,
          viewEntries: stepViewEntries,
        },
      });

      const hydratedNext = hydrateTurnContext({
        store: env.store,
        actorId: 'agent1',
        peekedInbox: [],
        readTraceBodies: {},
      });
      const joined = hydratedNext.modelMessages.map((m) => m.content).join('\n');
      assert.equal(joined.includes('SECRET_TO_DELETE'), false);
      assert.equal(joined.includes('KEEP_ME_SAFE'), true);
      assert.equal(joined.includes('checking'), true);
    } finally {
      await env.cleanup();
    }
  });

  it('redacts deleted mid-turn injected steering updates from tool summary and meta while preserving normal turns', async () => {
    const env = await setupHarness('leaf-r71-p1-midturn-');
    try {
      const normalPost = (await env.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user_message',
          payload: { text: 'NORMAL_INPUT' },
        },
      })) as { inboxSeq: number };
      const midDeleted = (await env.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user_message',
          payload: { text: 'MIDTURN_SECRET_VALUE' },
        },
      })) as { inboxSeq: number };
      const midKept = (await env.client.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'user_message',
          payload: { text: 'MIDTURN_KEPT_VALUE' },
        },
      })) as { inboxSeq: number };

      const acq = (await env.client.request({
        op: 'turn.acquire',
        actorId: 'agent1',
        turnId: 'turn-r71-3',
      })) as { ok: boolean; leaseEpoch: number };
      assert.equal(acq.ok, true);

      // Delete midDeleted before boundary.commit
      const deleted = await env.client.request({
        op: 'history.delete',
        target: {
          kind: 'inbox',
          key: String(midDeleted.inboxSeq),
          confirm: true,
          workspace: env.dbPath,
        },
      });
      assert.equal(deleted, true);

      const midDeletedId = `inbox:agent1:${midDeleted.inboxSeq}`;
      const midKeptId = `inbox:agent1:${midKept.inboxSeq}`;
      const normalId = `inbox:agent1:${normalPost.inboxSeq}`;

      const commitRes = (await env.client.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'agent1',
          turnId: 'turn-r71-3',
          leaseEpoch: acq.leaseEpoch,
          idempotencyKey: 'batch:r71-3:1',
          actorStatus: 'idle',
          turnAttemptSettlement: {
            status: 'completed',
            hadProgress: true,
            stepsCompleted: 1,
          },
          messages: [
            {
              id: normalId,
              role: 'user',
              kind: 'user',
              summary: 'NORMAL_INPUT',
              tokenCount: 4,
              meta: { inboxSeq: normalPost.inboxSeq, senderId: 'user', inboxKind: 'user_message' },
            },
            {
              id: 'msg:r71-3:t1',
              role: 'tool',
              kind: 'tool',
              summary: 'tool output\n\n<ch:owner>MIDTURN_SECRET_VALUE</ch:owner>\n<ch:owner>MIDTURN_KEPT_VALUE</ch:owner>',
              tokenCount: 20,
              meta: {
                callId: 'c1',
                midTurnUserUpdates: [
                  { id: midDeletedId, seq: midDeleted.inboxSeq, text: 'MIDTURN_SECRET_VALUE' },
                  { id: midKeptId, seq: midKept.inboxSeq, text: 'MIDTURN_KEPT_VALUE' },
                ],
              },
            },
            {
              id: midDeletedId,
              role: 'user',
              kind: 'user',
              summary: 'MIDTURN_SECRET_VALUE',
              tokenCount: 5,
              meta: { inboxSeq: midDeleted.inboxSeq, midTurnInjected: true, midTurnInjectedIntoToolId: 'msg:r71-3:t1' },
            },
            {
              id: midKeptId,
              role: 'user',
              kind: 'user',
              summary: 'MIDTURN_KEPT_VALUE',
              tokenCount: 5,
              meta: { inboxSeq: midKept.inboxSeq, midTurnInjected: true, midTurnInjectedIntoToolId: 'msg:r71-3:t1' },
            },
          ],
          viewEntries: [
            { entryId: normalId, entryKind: 'user', position: 1, active: true, tokenCount: 4 },
            { entryId: 'msg:r71-3:t1', entryKind: 'tool', position: 2, active: true, tokenCount: 20 },
          ],
          drainInboxSeqs: [normalPost.inboxSeq, midDeleted.inboxSeq, midKept.inboxSeq],
        },
      })) as { drained: number };

      assert.equal(commitRes.drained, 2);
      assert.equal(env.db.raw.prepare('SELECT id FROM messages_meta WHERE id = ?').get(midDeletedId), undefined);
      assert.ok(env.db.raw.prepare('SELECT id FROM messages_meta WHERE id = ?').get(normalId));
      assert.ok(env.db.raw.prepare('SELECT id FROM messages_meta WHERE id = ?').get(midKeptId));

      const toolRow = env.db.raw.prepare('SELECT summary, meta FROM messages_meta WHERE id = ?').get('msg:r71-3:t1') as {
        summary: string;
        meta: string;
      };
      assert.equal(toolRow.summary.includes('MIDTURN_SECRET_VALUE'), false);
      assert.equal(toolRow.summary.includes('[deleted]'), true);
      assert.equal(toolRow.summary.includes('MIDTURN_KEPT_VALUE'), true);
      const parsedMeta = JSON.parse(toolRow.meta) as { midTurnUserUpdates: Array<{ seq: number }> };
      assert.deepEqual(
        parsedMeta.midTurnUserUpdates.map((u) => u.seq),
        [midKept.inboxSeq],
      );
    } finally {
      await env.cleanup();
    }
  });
});

async function makeTempDir(prefix: string): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe('Runner step boundary & inbox drain integrity regressions', () => {
  it('runner-loop recovers cleanly from concurrent compact.commit during Step 1 without view_entries collision', async () => {
    const tmp = await makeTempDir('leaf-runner-f4-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sock = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: sock, tracesDir, groupCommitMs: 2 });

    try {
      await kernel.start();
      const kc = new KernelClient(sock);
      await kc.connect();

      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'actor-f4', kind: 'worker', name: 'actor-f4', status: 'idle' },
      });

      // Seed 3 active entries before turn starts (positions 1, 2, 3)
      for (let i = 1; i <= 3; i += 1) {
        await kc.request({
          op: 'note.create',
          note: { actorId: 'actor-f4', id: `prior-${i}`, content: `prior note ${i}` },
        });
      }

      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'actor-f4',
          senderId: 'user',
          kind: 'message',
          payload: { text: 'hello during concurrent compact' },
        },
      });

      let compactFired = false;
      const provider: ModelProvider = {
        kind: 'mock',
        async generate(): Promise<ModelResponse> {
          if (!compactFired) {
            compactFired = true;
            // Concurrent compaction shifts pos 3 -> pos 5, inserts notes at pos 3 (inactive) & pos 4 (active)
            await kc.request({
              op: 'compact.commit',
              compact: {
                actorId: 'actor-f4',
                watermarkPos: 2,
                notes: [
                  { id: 'mid-compact-1', content: 'part 1' },
                  { id: 'mid-compact-2', content: 'compact summary' },
                ],
              },
            });
          }
          return {
            text: 'final reply after compact',
            toolCalls: [],
            usage: { inputTokens: 10, outputTokens: 8, costCents: 1 },
            stopReason: 'stop',
          };
        },
      };

      const res = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sock,
        actorId: 'actor-f4',
        sessionId: 'sess-f4',
        provider,
      });

      assert.equal(res.status, 'completed');
      assert.equal(res.finalReplyText, 'final reply after compact');

      // Active view_entries must have strictly increasing positions with zero collisions,
      // and the new turn's user+assistant entries must appear AFTER compact summary & preserved prior-3.
      const rows = db.raw
        .prepare(
          `SELECT entry_id, entry_kind, position FROM view_entries WHERE actor_id = 'actor-f4' AND active = 1 ORDER BY position ASC, id ASC`,
        )
        .all() as Array<{ entry_id: string; entry_kind: string; position: number }>;

      assert.equal(rows.length, 4);
      assert.deepEqual(
        rows.map((r) => r.entry_kind),
        ['compact', 'note', 'user', 'assistant'],
      );
      for (let i = 1; i < rows.length; i += 1) {
        assert.ok(
          rows[i].position > rows[i - 1].position,
          `positions must be strictly increasing: ${JSON.stringify(rows)}`,
        );
      }

      await kc.close();
    } finally {
      await kernel.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('deferring drainInboxSeqs until final step preserves resumable inbox after Step 2 failure/crash', async () => {
    const tmp = await makeTempDir('leaf-runner-f6-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sock = path.join(tmp, 'kernel.sock');
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: sock, tracesDir, groupCommitMs: 2 });

    try {
      await kernel.start();
      const kc = new KernelClient(sock);
      await kc.connect();

      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'actor-f6', kind: 'worker', name: 'actor-f6', status: 'idle' },
      });

      const posted = await kc.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: {
          targetActorId: 'actor-f6',
          senderId: 'user',
          kind: 'message',
          payload: { text: 'run multi-step tool task' },
        },
      });

      // Run 1: Step 1 returns a tool call and commits; Step 2 throws (simulating crash before Step 2 commit)
      let run1Calls = 0;
      let initialPrefix: ModelRequest['messages'] = [];
      const crashingProvider: ModelProvider = {
        kind: 'mock',
        async generate(req): Promise<ModelResponse> {
          run1Calls += 1;
          if (run1Calls === 1) {
            initialPrefix = req.messages.map(m => ({ ...m }));
            return {
              text: 'calling echo tool',
              toolCalls: [{ callId: 'call-step1', tool: 'echo', args: { msg: 'hi' } }],
              usage: { inputTokens: 12, outputTokens: 6, costCents: 1 },
              stopReason: 'tool_calls',
            };
          }
          throw new Error('simulated Step 2 crash before commit');
        },
      };

      const run1 = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sock,
        actorId: 'actor-f6',
        sessionId: 'sess-f6-run1',
        provider: crashingProvider,
      });

      assert.equal(run1.status, 'failed');
      assert.equal(run1.stepsCompleted, 1);
      assert.deepEqual(run1.drainedInboxSeqs, [], 'Step 1 must NOT drain inbox before final step');

      // Verify in SQLite: inbox is STILL undrained (resumable!), while Step 1's messages are persisted
      const inboxRowAfterStep1 = db.raw
        .prepare('SELECT drained_at FROM inbox WHERE seq = ?')
        .get(posted.inboxSeq) as { drained_at: number | null };
      assert.equal(
        inboxRowAfterStep1.drained_at,
        null,
        'inbox row must remain undrained after intermediate Step 1 commit',
      );
      const actorAfterStep1 = db.raw
        .prepare("SELECT status FROM actors WHERE id = 'actor-f6'")
        .get() as { status: string };
      // turn.release transitions actors.status back to 'idle' (a7d20c8) while undrained inbox preserves crash recovery
      assert.equal(actorAfterStep1.status, 'idle');

      // Run 2 (crash recovery): resumes from persisted Step 1 view_entries without duplicating user msg or re-running tool
      const seenMessages: ModelRequest['messages'][] = [];
      const recoveryProvider: ModelProvider = {
        kind: 'mock',
        async generate(req: ModelRequest): Promise<ModelResponse> {
          seenMessages.push(req.messages.map((m) => ({ ...m })));
          return {
            text: 'recovered final answer',
            toolCalls: [],
            usage: { inputTokens: 20, outputTokens: 10, costCents: 1 },
            stopReason: 'stop',
          };
        },
      };

      // Resume through the kernel to clear actor backoff before the immediate retry.
      await kc.request({ op: 'actor.resume', actorId: 'actor-f6' });
      const run2 = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sock,
        actorId: 'actor-f6',
        sessionId: 'sess-f6-run2',
        provider: recoveryProvider,
      });

      assert.equal(run2.status, 'completed', run2.reason);
      assert.equal(run2.finalReplyText, 'recovered final answer');
      assert.deepEqual(run2.drainedInboxSeqs, [posted.inboxSeq]);

      // Verify recovery LLM saw [user, assistant(tool_call), tool(result)] with NO duplicate inbox user message,
      // followed only by the appended <interrupted-turn-recovery> banner (keeping frozen.system immutable).
      assert.equal(seenMessages.length, 1);
      const recovered = seenMessages[0];
      assert.deepEqual(recovered.slice(0, initialPrefix.length), initialPrefix);
      const continuation = recovered.slice(initialPrefix.length);
      assert.deepEqual(continuation.map(m => m.role), ['assistant', 'tool', 'user']);
      assert.equal(
        seenMessages[0].filter((m) => m.content.includes('run multi-step tool task')).length,
        1,
        'recovery must not duplicate original inbox user message',
      );
      assert.match(continuation[2]!.content, /<interrupted-turn-recovery>/);

      // Verify inbox is now drained and actor returned to idle
      const inboxRowAfterRun2 = db.raw
        .prepare('SELECT drained_at FROM inbox WHERE seq = ?')
        .get(posted.inboxSeq) as { drained_at: number | null };
      assert.ok(inboxRowAfterRun2.drained_at !== null);
      const actorAfterRun2 = db.raw
        .prepare("SELECT status FROM actors WHERE id = 'actor-f6'")
        .get() as { status: string };
      assert.equal(actorAfterRun2.status, 'idle');

      await kc.close();
    } finally {
      await kernel.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('runner-loop commits stepWaits atomically inside boundary.commit with zero separate wait.register IPC calls', async () => {
    const tmp = await makeTempDir('leaf-runner-f7-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sock = path.join(tmp, 'kernel.sock');
    const wt = path.join(tmp, 'wt');
    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: sock, tracesDir, groupCommitMs: 2 });

    try {
      await fsp.mkdir(wt, { recursive: true });
      await kernel.start();
      const kc = new KernelClient(sock);
      await kc.connect();

      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'root', status: 'idle' },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'waiter-f7', kind: 'worker', name: 'waiter-f7', parentId: 'root', status: 'idle' },
      });
      await kc.request({
        op: 'issue.create',
        issue: { id: 'I99', num: 99, title: 'Tracked issue for F7 wait' },
      });
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'waiter-f7',
          senderId: 'root',
          kind: 'message',
          payload: { text: 'register wait atomically' },
        },
      });

      const sandbox = createSandboxDriver({ mode: 'local' });
      const bridge = new ToolExecutorBridge({
        tracesDir,
        runtime: { worktreeRoot: wt, writeScope: ['.'], sandbox, actorId: 'waiter-f7', parentId: 'root' },
      });

      const provider: ModelProvider = {
        kind: 'mock',
        async generate(): Promise<ModelResponse> {
          return {
            text: 'waiting on issue I99',
            toolCalls: [
              {
                callId: 'c-wait-f7',
                tool: 'post',
                args: {
                  to: 'parent',
                  body: 'standing by for I99',
                  waits: 'issue:I99',
                  next: 'continue after I99',
                  end: true,
                },
              },
            ],
            usage: { inputTokens: 10, outputTokens: 6, costCents: 1 },
            stopReason: 'tool_calls',
          };
        },
      };

      const res = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sock,
        actorId: 'waiter-f7',
        sessionId: 'sess-f7',
        provider,
        toolExecutor: bridge,
      });

      assert.equal(res.status, 'completed');
      assert.equal(
        res.ipcSent['wait.register'],
        undefined,
        'F7: wait must be folded into boundary.commit with 0 separate wait.register IPC calls',
      );
      // 1 pre-tool main-step spend checkpoint + 1 atomic step boundary commit with wait folded in
      assert.equal(res.ipcSent['boundary.commit'], 2);

      const waitsRows = db.raw
        .prepare("SELECT wait_kind, target_id, next_hint, status FROM actor_waits WHERE actor_id = 'waiter-f7'")
        .all() as Array<{ wait_kind: string; target_id: string; next_hint: string; status: string }>;
      assert.equal(waitsRows.length, 1);
      assert.deepEqual(
        { ...waitsRows[0] },
        {
          wait_kind: 'issue',
          target_id: 'I99',
          next_hint: 'continue after I99',
          status: 'waiting',
        },
      );

      await kc.close();
    } finally {
      await kernel.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
