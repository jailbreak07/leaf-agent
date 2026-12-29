import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createHarnessDriverRegistry, type RuntimeEventBody } from '../../harness/src/index.ts';
import type { PersistedWorldSnapshotMeta } from '../src/harness-turn-settlement.ts';
import { runTurnLoop, type RunnerLoopConfig } from '../src/runner-loop.ts';
import { PersistentWorkerLifecycleManager } from '../src/worker-lifecycle.ts';
import { createPersistentStubDriver } from './helpers/drivers.ts';
import { createTestKernel } from './helpers/kernel.ts';

async function setup(model: string) {
  const kernel = await createTestKernel('leaf-native-compact-', { idleSweepIntervalMs: 0 });
  const { client, dbPath, sockPath, tracesDir, workDir } = kernel;
  const delegated = model.startsWith('delegate:');
  const actorId = delegated ? 'del-test' : 'root';
  await client.upsertActor({ id: 'root', kind: 'root', name: 'Master', status: 'idle', workDir, model });
  if (delegated) {
    await client.upsertActor({ id: actorId, kind: 'worker', parentId: 'root', name: 'Worker', status: 'idle', workDir, model });
  }
  let turn = 0;
  const run = async (config: Partial<RunnerLoopConfig>) => {
    await client.postInbox({
      targetActorId: actorId, senderId: delegated ? 'root' : 'user', kind: 'message', payload: { text: `input-${++turn}` },
    });
    return runTurnLoop({
      dbPath, tracesDir, socketPath: sockPath, actorId, sessionId: `local-${turn}`, timeoutMs: 5000,
      env: { HOME: workDir, LEAF_STATE_DB: dbPath, LEAF_DATA_DIR: kernel.dir, LEAF_TRACES_DIR: tracesDir,
        LEAF_KERNEL_SOCK: sockPath, LEAF_KERNEL_SOCKET: sockPath },
      ...config,
    });
  };
  return { ...kernel, actorId, run };
}

it('a completed root compaction refreshes pins and full world once on the same live CLI, then resumes deltas', async () => {
  const { client, store, actorId, run, cleanup } = await setup('codex/test');
  const lifecycle = new PersistentWorkerLifecycleManager();
  const prompts: string[] = [];
  const completed = { type: 'compaction_updated', phase: 'completed', compactionId: 'op1' } as const;
  const stub = createPersistentStubDriver({
    id: 'oar-codex', continuationKey: 'codex', supportsPersistentSession: true,
    onPrompt({ emit, promptText, turnIndex, inputId }) {
      prompts.push(promptText);
      const frame = (events: RuntimeEventBody[], agentPath: string[] = []) => emit({
        kind: 'frame', seq: 1, sessionId: 'root', agentPath, receivedAt: Date.now(), frameType: 'oar/frame', native: {}, events,
      });
      frame([{ type: 'turn_started', inputId }, { type: 'session_opened', externalSessionId: 'same', resumed: turnIndex > 1 }]);
      if (turnIndex === 2) {
        frame([completed], ['child']);
        frame(['started', 'failed', 'aborted', 'unknown'].map(phase => ({ type: 'compaction_updated', phase } as RuntimeEventBody)));
      }
      if (turnIndex === 3 || turnIndex === 4) frame([completed]); // Replay the same operation during recovery.
      const contextTokens = turnIndex === 1 ? 8_000 : 2_000;
      frame([
        { type: 'usage_updated', usageKind: 'step', contextTokens, usage: { inputTokens: contextTokens, outputTokens: 5 } },
        { type: 'turn_ended', outcome: 'completed', finalText: 'ok' },
      ]);
    },
  });
  const harnessRegistry = createHarnessDriverRegistry({
    includeBuiltins: false, drivers: [{ driver: stub.driver, aliases: ['codex'] }],
  });
  const next = async () => {
    const result = await run({ harnessRegistry, harnessDriverId: stub.driver.id, workerLifecycle: lifecycle });
    assert.equal(result.status, 'completed', result.reason);
    assert.equal(result.externalSessionId, 'same');
    return prompts.at(-1)!;
  };
  try {
    for (let i = 0; i < 6; ++i) {
      await client.upsertActor({ id: `w${i}`, kind: 'worker', name: `Worker ${i}`, parentId: actorId, status: 'running' });
    }
    const fresh = await next();
    assert.ok(fresh.includes('<world>\n') && fresh.includes('id="w0"'));
    assert.doesNotMatch(await next(), /<leaf-system-context>|<world/);
    const readings = store.messages.listByActor(actorId).filter(m => m.kind === 'assistant').map(m => m.meta?.contextTokens);
    assert.deepEqual(readings, [8_000, 2_000]);
    assert.doesNotMatch(await next(), /<leaf-system-context>|<world/, 'a token drop or non-success must not refresh');
    const pending = store.messages.listByActor(actorId).at(-1)?.meta.worldSnapshot as PersistedWorldSnapshotMeta;
    assert.equal(pending?.digest, null);
    assert.equal(pending?.frame, undefined);
    await client.request({ op: 'note.create', note: {
      actorId, id: 'pin-new', topic: 'New rule', content: 'Added after compression', systemPin: true, scope: 'global',
    } });
    await client.request({ op: 'wait.register', wait: { actorId, waitKind: 'agent', targetId: 'w1', nextHint: 'watch one' } });
    const restored = await next();
    assert.ok(restored.startsWith('<leaf-system-context>\n'), 'reinject the full system block on resume');
    assert.match(restored, /<memory>\n[\s\S]*Added after compression[\s\S]*<\/memory>/);
    assert.match(restored, /<\/leaf-system-context>\n\n<world>\n[\s\S]*id="w0"[\s\S]*watch one[\s\S]*<\/world>[\s\S]*input-4/);
    assert.doesNotMatch(restored, /<session-continuity-recovery>|<compact-handoff>|input-3/);
    await client.request({ op: 'wait.register', wait: { actorId, waitKind: 'agent', targetId: 'w2', nextHint: 'watch two' } });
    const delta = await next();
    assert.match(delta, /^<world-delta [\s\S]*watch two/);
    assert.doesNotMatch(delta, /<leaf-system-context>|<memory>|id="w0"/);
    assert.doesNotMatch(await next(), /<leaf-system-context>|<world/);
    assert.equal(stub.openCount, 1);
    assert.equal(prompts.length, 6);
    assert.equal(store.messages.listByActor(actorId).some(m => m.kind === 'compact'), false);
  } finally {
    await lifecycle.shutdown();
    await cleanup();
  }
});

it('delegate stream and result-only completions survive cold resumes, including an empty world', async () => {
  const { run, cleanup } = await setup('delegate:codex/test');
  const prompts: string[] = [];
  try {
    for (let i = 0; i < 4; ++i) {
      const result = await run({
        requireSandboxedDelegate: true,
        delegateExecutor: {
          async runDelegate(req, onEvent) {
            prompts.push(req.prompt);
            assert.equal(req.externalSessionId, i === 0 ? null : 'delegate-sid');
            const end = { type: 'compaction_updated', phase: 'completed' };
            if (i === 0) onEvent?.(end);
            return { exitCode: 0, externalSessionId: 'delegate-sid', text: 'ok', events: i === 2 ? [end] : [] };
          },
        },
      });
      assert.equal(result.status, 'completed', result.reason);
    }
    assert.equal(prompts.length, 4);
    for (const i of [1, 3]) {
      assert.match(prompts[i]!, /^<leaf-system-context>[\s\S]*<\/leaf-system-context>\n\n<world \/>/);
      assert.doesNotMatch(prompts[i]!, /<session-continuity-recovery>/);
    }
    assert.doesNotMatch(prompts[2]!, /<leaf-system-context>|<world/);
  } finally {
    await cleanup();
  }
});

async function checkNativeRefresh(rejectRefresh: boolean) {
  const { client, actorId, run, cleanup } = await setup('delegate:codex/test');
  const prompts: string[] = [];
  const config: Partial<RunnerLoopConfig> = {
    compactAtTokens: 100_000,
    // The failed refresh is intentionally followed immediately by a new
    // natural turn. Disable retry backoff here so the test exercises the
    // recovery handoff instead of the scheduler's normal cooldown window.
    retryBackoffMs: [0, 0, 0],
    requireSandboxedDelegate: true,
    delegateExecutor: {
      async runDelegate(req, onEvent, signal) {
        prompts.push(req.prompt);
        if (prompts.length === 1) {
          onEvent?.({ type: 'session', sessionId: 'live' });
          onEvent?.({ type: 'tool_use', name: 'bash', callId: 'c1' });
          onEvent?.({ type: 'usage', usage: { usageKind: 'step', contextTokens: 82_000, inputTokens: 82_000 } });
          onEvent?.({ type: 'compaction_updated', phase: 'completed' });
          await client.request({ op: 'note.create', note: {
            actorId, id: 'during', topic: 'Live update', content: 'Pinned mid-turn', systemPin: true, scope: `actor:${actorId}`,
          } });
          onEvent?.({ type: 'tool_result', name: 'bash', callId: 'c1', output: 'ok' });
          assert.equal(signal?.aborted, false);
          return { exitCode: 0, externalSessionId: 'live', text: 'ok' };
        }
        assert.equal(req.externalSessionId, 'live');
        if (rejectRefresh && prompts.length === 2) return { exitCode: 1, externalSessionId: 'live', text: '' };
        return { exitCode: 0, externalSessionId: 'live', text: 'ok' };
      },
    },
  };
  try {
    const result = await run(config);
    assert.equal(result.status, 'completed');
    assert.equal(prompts.length, 1);
    const refresh = await run(config);
    assert.equal(refresh.status, rejectRefresh ? 'failed' : 'completed', refresh.reason);
    assert.equal(prompts.length, 2);
    assert.match(prompts[1]!, /<leaf-system-context>[\s\S]*Pinned mid-turn[\s\S]*<world \/>/);
    assert.doesNotMatch(prompts[1]!, /input-1|<session-continuity-recovery>|<sys kind="compact_hint"/);
    if (rejectRefresh) {
      assert.equal((await run(config)).status, 'completed');
      assert.match(prompts[2]!, /<leaf-system-context>[\s\S]*Pinned mid-turn[\s\S]*<world \/>/);
      assert.doesNotMatch(prompts[2]!, /input-1/);
    }
    assert.equal((await run(config)).status, 'completed');
    assert.doesNotMatch(prompts.at(-1)!, /<leaf-system-context>|<world/);
  } finally {
    await cleanup();
  }
}

it('the next natural turn after native compaction refreshes once without replaying the original task', () => checkNativeRefresh(false));
it('tool activity before compaction cannot confirm a failed refresh', () => checkNativeRefresh(true));

it('a refresh is still a resume, and a discarded mismatch cannot invalidate the new session', async () => {
  const { run, cleanup } = await setup('delegate:codex/test');
  const sessions: (string | null | undefined)[] = [];
  const prompts: string[] = [];
  const config: Partial<RunnerLoopConfig> = {
    requireSandboxedDelegate: true,
    delegateExecutor: {
      async runDelegate(req, onEvent) {
        sessions.push(req.externalSessionId);
        prompts.push(req.prompt);
        if (sessions.length <= 2) onEvent?.({ type: 'compaction_updated', phase: 'completed' });
        const externalSessionId = sessions.length === 1 ? 'old' : sessions.length === 2 ? 'unexpected' : 'new';
        return { exitCode: 0, externalSessionId, text: 'ok' };
      },
    },
  };
  try {
    for (let i = 0; i < 3; ++i) assert.equal((await run(config)).status, 'completed');
    assert.deepEqual(sessions, [null, 'old', null, 'new']);
    assert.match(prompts[1]!, /<leaf-system-context>/);
    assert.match(prompts[2]!, /<session-continuity-recovery>/);
    assert.doesNotMatch(prompts[3]!, /<leaf-system-context>|<world/);
  } finally {
    await cleanup();
  }
});

it('a failed refresh with no output leaves recovery pending for the same session', async () => {
  const { client, actorId, run, cleanup } = await setup('delegate:codex/test');
  const prompts: string[] = [];
  const config: Partial<RunnerLoopConfig> = {
    requireSandboxedDelegate: true,
    delegateExecutor: {
      async runDelegate(req, onEvent) {
        prompts.push(req.prompt);
        if (prompts.length === 1) onEvent?.({ type: 'compaction_updated', phase: 'completed' });
        if (prompts.length === 2) return { exitCode: 1, externalSessionId: 'sid', text: '', error: 'ECONNRESET' };
        return { exitCode: 0, externalSessionId: 'sid', text: 'ok' };
      },
    },
  };
  try {
    assert.equal((await run(config)).status, 'completed');
    assert.equal((await run(config)).status, 'failed');
    await client.request({ op: 'actor.resume', actorId });
    assert.equal((await run(config)).status, 'completed');
    assert.equal((await run(config)).status, 'completed');
    for (const prompt of prompts.slice(1, 3)) {
      assert.match(prompt, /<leaf-system-context>[\s\S]*<world \/>/);
      assert.doesNotMatch(prompt, /<session-continuity-recovery>/);
    }
    assert.doesNotMatch(prompts[3]!, /<leaf-system-context>|<world/);
  } finally {
    await cleanup();
  }
});
