import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { ApiHarnessDriver, type ApiHarnessOpenOptions, type ApiHarnessSessionSpi } from '../src/api-harness-driver.ts';
import { createRunnerHarnessRegistry } from '../src/harness-native-registry.ts';
import { BoundaryClient } from '../src/boundary-client.ts';
import { ContextWindowExceededError } from '../src/pi-core/key-pool.ts';
import {
  createModelProvider,
  PiAiModelProvider,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type PiAiRuntime,
  type StreamEvent,
} from '../src/pi-core/provider.ts';
import {
  buildSystemPrompt,
  clearSkillDiscoveryCache,
  DEFAULT_BUNDLED_SKILLS_DIR,
  discoverSkills,
  renderMemoryBodyForPrompt,
} from '../src/prompt-builder.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import { ReadOnlyLocalStore } from '../src/store-ro.ts';

function observeApiDriver() {
  const harnessRegistry = createRunnerHarnessRegistry({});
  const driver = harnessRegistry.get('api');
  assert.ok(driver instanceof ApiHarnessDriver);
  const open = driver.open.bind(driver);
  const sessions: ApiHarnessSessionSpi[] = [];
  const events: string[] = [];
  driver.open = async (options: ApiHarnessOpenOptions) => {
    const session = await open(options);
    sessions.push(session);
    session.subscribeRaw((record) => {
      if (record.kind === 'frame') for (const event of record.events) {
        events.push(event.type === 'turn_ended' ? event.outcome : event.type);
      }
    });
    return session;
  };
  return { harnessRegistry, events, verifyDisposed() {
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].retainedStats().retainedBytes, 0);
    assert.equal(sessions[0].historyStats().bytes, 0);
    assert.equal(driver.sessionCacheStats().sessions, 0);
  } };
}

async function bootKernelFixture(prefix: string) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  const socketPath = path.join(tmpDir, 'kernel.sock');
  const workDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(tracesDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  const db = openKernelDb(dbPath);
  const kernel = new KernelServer(db, { tracesDir, socketPath });
  await kernel.start();

  const client = new BoundaryClient(socketPath);
  await client.connect();
  const store = new ReadOnlyLocalStore({ dbPath, tracesDir });

  return {
    tmpDir,
    dbPath,
    tracesDir,
    socketPath,
    workDir,
    db,
    kernel,
    client,
    store,
    cleanup: async () => {
      store.close();
      await client.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('Prompt Assembly + Auto-Compact Loop + Gemini Thinking/Cache + Real Streaming', () => {
  for (const mode of ['abort', 'failure'] as const) {
    it(`API driver reports ${mode} and releases the session and budget`, async () => {
      const fx = await bootKernelFixture('leaf-api-driver-');
      try {
        const actorId = 'worker-api';
        await fx.client.upsertActor({ id: actorId, kind: 'worker', name: 'API', status: 'idle',
          model: 'mock', workDir: fx.workDir, budgetCents: 500 });
        await fx.client.postInbox({ targetActorId: actorId, senderId: 'user', kind: 'input', payload: { text: mode } });
        const observer = observeApiDriver();
        const controller = new AbortController();
        const summary = await runTurnLoop({
          dbPath: fx.dbPath, socketPath: fx.socketPath, tracesDir: fx.tracesDir, actorId, sessionId: mode,
          runtimeMode: 'api', harnessRegistry: observer.harnessRegistry, externalSignal: controller.signal,
          provider: { kind: 'mock', async generate(_request, signal) {
            if (mode === 'abort') {
              controller.abort('external_stop');
              signal?.throwIfAborted();
            }
            throw new Error('test provider failure');
          } },
        });
        assert.equal(summary.status, mode === 'abort' ? 'interrupted' : 'failed');
        assert.match(summary.reason ?? '', mode === 'abort' ? /external_stop/ : /test provider failure/);
        assert.equal(observer.events.at(-1), mode === 'abort' ? 'cancelled' : 'failed');
        assert.equal(summary.ipcSent['budget.release'], 1);
        observer.verifyDisposed();
      } finally { await fx.cleanup(); }
    });
  }

  it('assembles full systemPrompt (<memory>, <skills>, <workspace-protocol>, <channels>, actor/project topology) and preserves FrozenSessionHead across turns', async () => {
    clearSkillDiscoveryCache();
    const fx = await bootKernelFixture('leaf-w8a1-prompt-');
    const savedLeafSkillsDir = process.env.LEAF_SKILLS_DIR;
    delete process.env.LEAF_SKILLS_DIR;
    clearSkillDiscoveryCache();
    try {
      // Create workspace skill, config/core.yaml redlines, and config/pitfalls.md
      const skillDir = path.join(fx.workDir, 'skills', 'deploy-check');
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, 'SKILL.md'),
        [
          '---',
          'name: deploy-check',
          'description: Verify production cutover health before switching traffic.',
          '---',
          '# Deploy Check',
          'Run health checks before cutover.',
        ].join('\n'),
        'utf8',
      );
      fs.mkdirSync(path.join(fx.workDir, 'config'), { recursive: true });
      fs.writeFileSync(
        path.join(fx.workDir, 'config', 'core.yaml'),
        [
          'redlines:',
          '  - "Never deploy on Fridays without Owner sign-off."',
          '  - "Never rotate production secrets without backup."',
        ].join('\n'),
        'utf8',
      );
      fs.writeFileSync(
        path.join(fx.workDir, 'config', 'pitfalls.md'),
        [
          '# Workspace Pitfalls',
          '- Always verify SQLite WAL checkpoint after bulk writes.',
        ].join('\n'),
        'utf8',
      );

      // Seed actors (master/project/worker + sibling) and scoped memories in real KernelServer
      await fx.client.upsertActor({
        id: 'proj-alpha',
        kind: 'root',
        name: 'Project Alpha',
        status: 'idle',
        model: 'gemini-2.5-pro',
        workDir: fx.workDir,
        budgetCents: 10000,
      });
      await fx.client.upsertActor({
        id: 'worker-a1',
        kind: 'worker',
        name: 'Worker A1',
        parentId: 'proj-alpha',
        projectId: 'proj-alpha',
        status: 'idle',
        model: 'gemini-2.5-pro',
        workDir: fx.workDir,
        budgetCents: 10000,
      });
      await fx.client.upsertActor({
        id: 'worker-sibling',
        kind: 'worker',
        name: 'Sibling Reviewer',
        parentId: 'proj-alpha',
        projectId: 'proj-alpha',
        status: 'idle',
        model: 'gemini-2.5-pro',
        workDir: fx.workDir,
        budgetCents: 10000,
      });

      await fx.client.request({
        op: 'note.create',
        note: {
          id: 'mem-global-1',
          actorId: 'proj-alpha',
          systemPin: true,
          scope: 'global',
          topic: 'deployment-window',
          content: 'Production deployments require passing all 4 architecture ratchets.',
          sources: ['note1'],
        },
      });
      await fx.client.request({
        op: 'note.create',
        note: {
          id: 'mem-proj-1',
          actorId: 'proj-alpha',
          systemPin: true,
          scope: 'proj-alpha',
          topic: 'alpha-invariant',
          content: 'Project Alpha uses strict zero-IPC read path.',
          sources: ['tool42'],
        },
      });
      await fx.client.request({
        op: 'note.create',
        note: {
          id: 'mem-other-proj',
          actorId: 'proj-alpha',
          systemPin: true,
          scope: 'proj-unrelated',
          topic: 'secret-other',
          content: 'Should NOT leak into proj-alpha worker prompt.',
        },
      });

      await fx.client.postInbox({
        targetActorId: 'worker-a1',
        senderId: 'user',
        kind: 'input',
        payload: { text: 'Inspect system prompt and reply ok.' },
      });

      const capturedRequests: ModelRequest[] = [];
      const inspectingProvider: ModelProvider = {
        kind: 'mock',
        async generate(req: ModelRequest): Promise<ModelResponse> {
          capturedRequests.push(req);
          req.onEvent?.({ type: 'thinking_delta', text: 'Checking prompt blocks...' });
          req.onEvent?.({ type: 'text_delta', text: 'Prompt verified.' });
          req.onEvent?.({ type: 'done', stopReason: 'stop' });
          return {
            text: 'Prompt verified.',
            thinking: 'Checking prompt blocks...',
            toolCalls: [],
            usage: { inputTokens: 200, outputTokens: 20, costCents: 1 },
            stopReason: 'stop',
          };
        },
      };

      const streamedEvents: StreamEvent[] = [];
      const t1 = await runTurnLoop({
        dbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        actorId: 'worker-a1',
        sessionId: 'sess-w8-1',
        provider: inspectingProvider,
        existingStore: fx.store,
        existingClient: fx.client,
        onEvent: (ev) => streamedEvents.push(ev),
      });

      assert.equal(t1.status, 'completed');
      assert.equal(capturedRequests.length, 1);
      const sys = capturedRequests[0].system;

      // Not the old hardcoded one-liner
      assert.notEqual(sys.trim(), 'You are Worker A1 (worker-a1).');
      // Actor/role/project/workDir/parent/sibling metadata
      assert.ok(sys.includes('Worker A1 (worker-a1)'), 'must include actor name and id');
      assert.ok(sys.includes('Role: worker'), 'must include role');
      assert.ok(sys.includes(`Working directory: ${fx.workDir}`), 'must include work_dir');
      assert.equal(sys.includes('- Project:'), false, 'must omit retired topology.project header line');
      // Minimal system prompt intentionally omits Active siblings list
      assert.ok(!sys.includes('Active siblings:'), 'I3502 minimal prompt omits noisy Active siblings list');
      // Workers receive scope-filtered <memory> (matching global/project/worker scopes) and exclude unrelated scopes
      assert.ok(sys.includes('<memory>') && sys.includes('</memory>'), 'worker prompt must include scope-filtered <memory>');
      assert.ok(sys.includes('Production deployments require passing all 4 architecture ratchets.'));
      assert.ok(sys.includes('Project Alpha uses strict zero-IPC read path.'));
      assert.ok(!sys.includes('Should NOT leak into proj-alpha worker prompt.'), 'must scope-filter worker memories');
      // Workers receive WORKER_ALLOWED_SKILLS (`compact`, `issue`) + non-root-only workspace skills (`deploy-check`)
      assert.ok(sys.includes('<name>compact</name>'), 'worker prompt must expose bundled compact skill');
      assert.ok(sys.includes('<name>issue</name>'), 'worker prompt must expose bundled issue skill');
      assert.ok(sys.includes('<name>deploy-check</name>'), 'worker prompt must expose workspace custom skills');
      assert.equal(sys.includes('<name>discovery</name>'), false, 'worker prompt must omit root-only discovery skill');
      assert.equal(sys.includes('<name>skill-creator</name>'), false, 'worker prompt must omit root-only skill-creator skill');
      assert.equal(sys.includes('<name>artifacts</name>'), false, 'worker prompt must not expose deleted standalone artifacts skill');
      const projectSys = buildSystemPrompt({
        actor: {
          id: 'proj-alpha',
          kind: 'root',
          name: 'Project Alpha',
          parentId: null,
          projectId: 'proj-alpha',
          status: 'idle',
          model: 'gemini-2.5-pro',
          workDir: fx.workDir,
          budgetCents: 10000,
          spentCents: 0,
          updatedAt: Date.now(),
        },
        model: 'gemini-2.5-pro',
        store: fx.store,
      });
      assert.ok(projectSys.includes('<memory>') && projectSys.includes('</memory>'), 'coordinator prompt must include <memory> block');
      assert.ok(projectSys.includes('Production deployments require passing all 4 architecture ratchets.'));
      assert.ok(projectSys.includes('Project Alpha uses strict zero-IPC read path.'));
      assert.ok(!projectSys.includes('Should NOT leak into proj-alpha worker prompt.'), 'must scope-filter memories');
      assert.ok(projectSys.includes('<skills>') && projectSys.includes('</skills>'), 'project prompt must include <skills> block');
      assert.ok(projectSys.includes('<name>deploy-check</name>'), 'project prompt must discover SKILL.md frontmatter name');
      assert.ok(projectSys.includes('Verify production cutover health before switching traffic.'));
      // Carbon v11 worker prompt + shared workspace guide replace legacy <owner-redlines> / <pitfalls>
      assert.ok(sys.includes('# Leaf Agent · Worker'));
      assert.ok(sys.includes('## Workspace Context & Protocol'));
      assert.ok(sys.includes('**Channels (UTC `ts`)**'));
      assert.equal(sys.includes('<owner-redlines>'), false);
      assert.equal(sys.includes('<pitfalls>'), false);

      // Real streaming onEvent received live thinking_delta + text_delta
      assert.ok(streamedEvents.some((e) => e.type === 'thinking_delta' && e.text.includes('Checking prompt blocks')));
      assert.ok(streamedEvents.some((e) => e.type === 'text_delta' && e.text === 'Prompt verified.'));
      assert.ok((t1.streamEventsCount ?? 0) >= 3);

      // Turn 2: add an unpinned note + out-of-scope pinned note mid-session and verify FrozenSessionHead stays byte-identical
      await fx.client.request({
        op: 'note.create',
        note: {
          id: 'note-mid-session-unpinned',
          actorId: 'worker-a1',
          content: 'Regular unpinned note added mid-session; must not mutate frozen system head.',
        },
      });
      await fx.client.request({
        op: 'note.create',
        note: {
          id: 'mem-mid-session',
          actorId: 'proj-alpha',
          systemPin: true,
          scope: 'proj-unrelated',
          topic: 'late-addition',
          content: 'Out-of-scope pin added mid-session; must not mutate worker-a1 frozen system head.',
        },
      });
      await fx.client.postInbox({
        targetActorId: 'worker-a1',
        senderId: 'user',
        kind: 'input',
        payload: { text: 'Second turn check.' },
      });

      const t2 = await runTurnLoop({
        dbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        actorId: 'worker-a1',
        sessionId: 'sess-w8-2',
        provider: inspectingProvider,
        existingStore: fx.store,
        existingClient: fx.client,
      });

      assert.equal(t2.status, 'completed');
      assert.equal(t2.frozenPrefixHash, t1.frozenPrefixHash, 'FrozenSessionHead prefixHash must stay identical');
      assert.equal(t2.sessionId, t1.sessionId, 'sessionId must stay pinned across turns');
      assert.equal(capturedRequests[1].system, capturedRequests[0].system, 'system prompt must be byte-exact');
    } finally {
      if (savedLeafSkillsDir === undefined) delete process.env.LEAF_SKILLS_DIR;
      else process.env.LEAF_SKILLS_DIR = savedLeafSkillsDir;
      clearSkillDiscoveryCache();
      await fx.cleanup();
    }
  });

  it('a worker appends scoped unpins once across tool steps and turns with a reused caller session ID', async (t) => {
    const fx = await bootKernelFixture('leaf-pins-step-');
    t.after(fx.cleanup);
    const actorId = 'worker-pins';
    await fx.client.upsertActor({ id: 'root', kind: 'root', name: 'Root', budgetCents: -1 });
    await fx.client.upsertActor({
      id: actorId, kind: 'worker', name: 'Worker', parentId: 'root', model: 'mock', budgetCents: 1000,
    });
    const pin = await fx.client.request<{ id: string }>({
      op: 'note.create', note: { actorId: 'root', systemPin: true, scope: 'worker', content: 'First worker rule' },
    });
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      kind: 'mock',
      async generate(req) {
        requests.push(req);
        const usage = { inputTokens: 200, outputTokens: 20, costCents: 1 };
        if (requests.length === 1) {
          await fx.client.request({ op: 'note.unpin', actorId: 'root', noteId: pin.id });
          return {
            text: 'Checking', usage, stopReason: 'tool_calls',
            toolCalls: [{ callId: 'c1', tool: 'bash', args: { command: 'echo check' } }],
          };
        }
        return { text: 'Done', usage, stopReason: 'stop', toolCalls: [] };
      },
    };
    const turn = async (initialBatchSeq: number) => {
      await fx.client.postInbox({ targetActorId: actorId, senderId: 'user', kind: 'input', payload: { text: 'Check' } });
      const result = await runTurnLoop({
        dbPath: fx.dbPath, tracesDir: fx.tracesDir, socketPath: fx.socketPath, actorId, initialBatchSeq,
        existingStore: fx.store, existingClient: fx.client, provider, sessionId: 'same-id',
      });
      assert.equal(result.status, 'completed', result.reason);
      return result;
    };
    const first = await turn(0);
    assert.equal(requests.length, 2);
    assert.match(requests[0].system, /First worker rule/);
    assert.equal(requests[1].system, requests[0].system);
    assert.equal(requests[1].sessionId, requests[0].sessionId);
    const second = await turn(first.committedSeq);
    assert.ok(!requests[1].messages.some(m => m.content.includes('<memory-delta>')));
    assert.equal(requests[2].system, requests[0].system);
    assert.equal(second.sessionId, first.sessionId);
    assert.equal(second.frozenPrefixHash, first.frozenPrefixHash);
    const delta = requests[2].messages.at(-1)!;
    assert.equal(delta.role, 'user');
    assert.equal(delta.content, `<memory-delta>\n<unpinned id="${pin.id}" />\n</memory-delta>`);
    const third = await turn(second.committedSeq);
    assert.equal(third.sessionId, second.sessionId);
    assert.equal(third.frozenPrefixHash, second.frozenPrefixHash);
    assert.equal(requests[3].system, requests[0].system);
    assert.deepEqual(requests[3].messages.filter(m => m.apiMemory), [delta]);
  });

  it('emits 65% and 85% compact hints without mutating frozen system prompt, and auto-compacts via kernel compact.commit at >=90% without crashing', async () => {
    clearSkillDiscoveryCache();
    const prevLeafSkills = process.env.LEAF_SKILLS_DIR;
    const fx = await bootKernelFixture('leaf-w8a1-compact-');
    try {
      const emptySkills = path.join(fx.workDir, 'empty-skills');
      process.env.LEAF_SKILLS_DIR = emptySkills;
      await fx.client.upsertActor({
        id: 'worker-compact',
        kind: 'worker',
        name: 'Compact Worker',
        status: 'idle',
        model: 'gemini-2.5-pro',
        workDir: fx.workDir,
        budgetCents: 10000,
      });

      // Use a controlled context window (4000 tokens -> T100 = 3600, 65% = 2340, 80% = 2880, 90% = 3240, 100% = 3600).
      // Size the goal payload so Step 1 starts cleanly in the 65%-79% band (~2550 tokens = ~10200 chars).
      const sysLen = buildSystemPrompt({
        actor: { id: 'worker-compact', kind: 'worker', name: 'Compact Worker', parentId: null, projectId: null, status: 'idle', model: 'gemini-2.5-pro', workDir: fx.workDir, budgetCents: 10000, spentCents: 0, updatedAt: Date.now() },
        model: 'gemini-2.5-pro',
        store: fx.store,
      }).length;
      await fx.client.postInbox({
        targetActorId: 'worker-compact',
        senderId: 'user',
        kind: 'input',
        payload: { text: `Goal: finish migration safely. ${'A'.repeat(Math.max(0, 9800 - sysLen))}` },
      });

      const observedRequests: ModelRequest[] = [];
      let callCount = 0;
      const escalatingProvider: ModelProvider = {
        kind: 'mock',
        async generate(req: ModelRequest): Promise<ModelResponse> {
          callCount += 1;
          observedRequests.push({
            ...req,
            messages: req.messages.map((m) => ({ ...m })),
          });
          if (callCount === 1) {
            // Step 1: receives 65% hint; size payload relative to current prompt to land cleanly in 90%-99% band (3240..3599 tokens = 12960..14396 chars)
            const curChars = req.system.length + req.messages.reduce((acc, m) => acc + m.content.length, 0);
            return {
              text: `Step 1 working. ${'B'.repeat(Math.max(200, 13200 - curChars))}`,
              toolCalls: [{ callId: 'c1', tool: 'bash', args: { command: 'echo step1' } }],
              usage: { inputTokens: 2550, outputTokens: 750, costCents: 1 },
              stopReason: 'tool_calls',
            };
          }
          if (callCount === 2) {
            // Step 2: receives 90% hint; return tool call with payload to push >=100% T100 (3600) while staying <4000 so hot-cache summary runs
            return {
              text: `Step 2 working. ${'C'.repeat(1200)}`,
              toolCalls: [{ callId: 'c2', tool: 'bash', args: { command: 'echo step2' } }],
              usage: { inputTokens: 3400, outputTokens: 310, costCents: 1 },
              stopReason: 'tool_calls',
            };
          }
          // Step 3: post-auto-compact! If not compacted, this would exceed 4000 tokens
          const estTokens = Math.ceil(
            (req.system.length + req.messages.reduce((acc, m) => acc + m.content.length, 0)) / 4,
          );
          if (estTokens > 4000) {
            throw new ContextWindowExceededError({
              provider: 'gemini',
              model: req.model,
              estimatedTokens: estTokens,
              contextWindow: 4000,
            });
          }
          req.onEvent?.({ type: 'text_delta', text: 'Compacted and completed cleanly.' });
          return {
            text: 'Compacted and completed cleanly.',
            toolCalls: [],
            usage: { inputTokens: estTokens, outputTokens: 20, costCents: 1 },
            stopReason: 'stop',
          };
        },
      };

      const observer = observeApiDriver();
      const summary = await runTurnLoop({
        dbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        actorId: 'worker-compact',
        sessionId: 'sess-compact-1',
        provider: escalatingProvider, runtimeMode: 'api', harnessRegistry: observer.harnessRegistry,
        contextWindowTokens: 4000,
        maxSteps: 6,
        existingStore: fx.store,
        existingClient: fx.client,
      });

      assert.equal(summary.status, 'completed', `Expected completed turn, got: ${summary.status} (${summary.reason})`);
      observer.verifyDisposed();
      assert.equal(observer.events.filter(e => e === 'tool_ended').length, 2);
      assert.equal(observer.events.filter(e => e === 'usage_updated').length, summary.usage?.costCents);
      assert.equal(observer.events.at(-1), 'completed');
      assert.equal(summary.finalReplyText, 'Compacted and completed cleanly.');
      assert.equal(observedRequests[0].system.length, sysLen, 'payload sizing must match the real frozen system prompt');
      assert.deepEqual(summary.compactHintsEmitted, ['hint_65', 'hint_90']);
      assert.equal(summary.autoCompacted, true, 'must trigger auto-compaction at >=100% T100');
      assert.ok(summary.compactNoteId, 'must record kernel compactNoteId');
      assert.ok((summary.ipcSent['compact.commit'] ?? 0) >= 1, 'must call real kernel compact.commit');

      // Step 1 got 65% hint in messages (NOT in frozen system prompt)
      assert.ok(
        observedRequests[0].messages.some((m) => m.content.includes('<sys kind="compact_hint" level="65%"')),
        'Step 1 must receive 65% compact hint in user/harness turn',
      );
      assert.ok(!observedRequests[0].system.includes('<sys kind="compact_hint"'), 'Hints must NOT mutate system prompt');

      // Step 2 got 90% hint in messages while keeping identical system prompt
      assert.ok(
        observedRequests[1].messages.some((m) => m.content.includes('<sys kind="compact_hint" level="90%"')),
        'Step 2 must receive 90% compact hint in user/harness turn',
      );
      assert.equal(observedRequests[1].system, observedRequests[0].system, 'System prompt must stay frozen across hints');

      // Request 3 (index 2) is the hot-cache LLM compaction summary call reusing the frozen system prompt;
      // Request 4 (index 3) is Step 3 running on the fresh compacted handoff context + preserved tool turn tail.
      assert.equal(observedRequests.length, 4);
      assert.equal(observedRequests[2].toolChoice, 'none', 'Hot-cache compact summary call must disable tool calls');
      assert.equal(observedRequests[2].system, observedRequests[0].system, 'Hot-cache compact summary must reuse frozen system prompt');
      assert.ok(
        observedRequests[3].messages.some((m) => m.content.includes('Another language model started to solve this problem')),
        'Step 3 must run on the handoff note produced by buildHandoffNoteBody',
      );
      assert.ok(
        observedRequests[3].messages.some(
          (m) => m.role === 'assistant' && (m.toolCalls ?? []).some((tc) => tc.callId === 'c2'),
        ),
        'Step 3 must preserve the most recent assistant tool_call from step 2',
      );
      assert.ok(
        observedRequests[3].messages.some(
          (m) => m.role === 'tool' && m.toolCallId === 'c2' && m.content.includes('echo step2'),
        ),
        'Step 3 must preserve the most recent tool_result from step 2 so mid-turn compaction never wipes tool results',
      );
      assert.notEqual(observedRequests[3].sessionId, observedRequests[0].sessionId, 'Post-compact sessionId rotates cleanly');

      // Verify compact note is persisted in real SQLite view_entries
      const activeView = fx.store.view.entries('worker-compact', true);
      assert.ok(
        activeView.some((ve) => ve.entryKind === 'compact' && ve.entryId === summary.compactNoteId),
        'Kernel view_entries must contain the active compact note',
      );
    } finally {
      if (prevLeafSkills === undefined) delete process.env.LEAF_SKILLS_DIR;
      else process.env.LEAF_SKILLS_DIR = prevLeafSkills;
      clearSkillDiscoveryCache();
      await fx.cleanup();
    }
  });

  it('aligns Gemini thinking (level vs budgetTokens), disabled thinking, and onPayload cachedContent with pi-ai, and streams live deltas', async () => {
    const streamCalls: Array<{
      api: string;
      model: Record<string, unknown>;
      options: Record<string, unknown>;
    }> = [];

    const mockRuntime: PiAiRuntime = {
      normalizeContext: (ctx) => ctx,
      loadApi: async (api) => ({
        stream: (model, _ctx, opts = {}) => {
          streamCalls.push({ api, model, options: opts });
          const events = [
            { type: 'start' },
            { type: 'thinking_delta', delta: 'Reasoning step 1. ' },
            { type: 'text_delta', delta: 'Final answer.' },
          ];
          const iterable = {
            async *[Symbol.asyncIterator]() {
              for (const ev of events) yield ev;
            },
            async result() {
              return {
                content: [
                  { type: 'thinking', thinking: 'Reasoning step 1. ' },
                  { type: 'text', text: 'Final answer.' },
                ],
                usage: { input: 120, output: 30, cacheRead: 80, cacheWrite: 0 },
                stopReason: 'stop',
              };
            },
          };
          return iterable;
        },
      }),
    };

    const geminiProvider = new PiAiModelProvider({
      kind: 'gemini',
      api: 'google-generative-ai',
      apiKey: 'AI' + 'za-test-key',
      retry: false,
      piAiRuntime: mockRuntime,
    });

    const receivedEvents: StreamEvent[] = [];
    // Default reasoningEffort for Gemini 2.5 -> 'medium' (budgetTokens: 8192); cachedContent via onPayload (no dead fields)
    const res1 = await geminiProvider.generate({
      model: 'gemini-2.5-pro',
      sessionId: 'sess-cache-400k-1',
      cachedContent: 'cachedContents/abc123',
      system: 'System prompt',
      messages: [{ role: 'user', content: 'Hello Gemini' }],
      tools: [],
      stream: true,
      onEvent: (ev) => receivedEvents.push(ev),
    });

    assert.equal(res1.text, 'Final answer.');
    assert.equal(res1.thinking, 'Reasoning step 1. ');
    assert.equal(streamCalls.length, 1);
    assert.equal(streamCalls[0].api, 'google-generative-ai');
    assert.equal(streamCalls[0].model.reasoning, true);
    assert.equal(streamCalls[0].options.sessionId, 'sess-cache-400k-1');
    assert.equal(streamCalls[0].options.cachedContent, undefined, 'must not pass dead options.cachedContent');
    assert.equal(streamCalls[0].options.thinkingConfig, undefined, 'must not pass dead options.thinkingConfig');
    assert.deepEqual(streamCalls[0].options.thinking, { enabled: true, budgetTokens: 8192 });
    assert.equal(typeof streamCalls[0].options.onPayload, 'function', 'must inject cachedContent via onPayload');
    const patchedPayload = await (streamCalls[0].options.onPayload as (p: Record<string, unknown>, m: Record<string, unknown>) => Promise<Record<string, unknown>>)({ config: { temperature: 0.2 } }, streamCalls[0].model);
    assert.deepEqual(patchedPayload.config, { temperature: 0.2, cachedContent: 'cachedContents/abc123' });

    // Live stream events forwarded cleanly
    assert.ok(receivedEvents.some((e) => e.type === 'thinking_delta' && e.text === 'Reasoning step 1. '));
    assert.ok(receivedEvents.some((e) => e.type === 'text_delta' && e.text === 'Final answer.'));
    assert.ok(receivedEvents.some((e) => e.type === 'usage'));
    assert.ok(receivedEvents.some((e) => e.type === 'done' && e.stopReason === 'stop'));

    // Gemini 4 uses discrete thinking.level instead of budgetTokens
    await geminiProvider.generate({
      model: 'gemini-4-neon',
      sessionId: 'sess-cache-400k-2',
      system: 'System prompt',
      messages: [{ role: 'user', content: 'High effort' }],
      tools: [],
      reasoningEffort: 'high',
    });
    assert.equal(streamCalls[1].model.reasoning, true);
    assert.deepEqual(streamCalls[1].options.thinking, { enabled: true, level: 'HIGH' });
    assert.equal(streamCalls[1].options.thinkingConfig, undefined);

    // Explicit off on always-thinking gemini-2.5-pro clamps to minimum valid budget (128) instead of enabled:false (HTTP 400).
    await geminiProvider.generate({
      model: 'gemini-2.5-pro',
      sessionId: 'sess-cache-400k-3',
      system: 'System prompt',
      messages: [{ role: 'user', content: 'No thinking' }],
      tools: [],
      reasoningEffort: 'off',
    });
    assert.equal(streamCalls[2].model.reasoning, true, 'must keep model.reasoning=true for reasoning models even when effort=off');
    assert.deepEqual(streamCalls[2].options.thinking, { enabled: true, budgetTokens: 128 });
    assert.equal(streamCalls[2].options.thinkingConfig, undefined);

    // Explicit off on gemini-2.5-flash disables thinking cleanly ({ enabled: false })
    await geminiProvider.generate({
      model: 'gemini-2.5-flash',
      sessionId: 'sess-cache-400k-3b',
      system: 'System prompt',
      messages: [{ role: 'user', content: 'No thinking on flash' }],
      tools: [],
      reasoningEffort: 'off',
    });
    assert.deepEqual(streamCalls[3].options.thinking, { enabled: false });

    // Also verify createModelProvider({ kind: 'gemini', piAiRuntime }) wires the same path
    const created = createModelProvider({
      kind: 'gemini',
      apiKey: 'AI' + 'za-test-key-2',
      retry: false,
      piAiRuntime: mockRuntime,
    });
    await created.generate({
      model: 'gemini-2.5-flash',
      sessionId: 'sess-cache-400k-4',
      system: 'Sys',
      messages: [{ role: 'user', content: 'Low effort' }],
      tools: [],
      reasoningEffort: 'low',
    });
    assert.equal(streamCalls[4].options.sessionId, 'sess-cache-400k-4');
    assert.deepEqual(streamCalls[4].options.thinking, { enabled: true, budgetTokens: 2048 });
  });

  it('exercises REAL pi-ai google-generative-ai & anthropic-messages buildParams via onPayload for Gemini 4 level, thinking disabled, and cachedContent', async () => {
    const captureWirePayload = async (
      provider: PiAiModelProvider,
      req: Omit<ModelRequest, 'onPayload'>,
    ): Promise<Record<string, unknown>> => {
      let captured: Record<string, unknown> | undefined;
      await assert.rejects(
        () =>
          provider.generate({
            ...req,
            onPayload: (payload) => {
              captured = payload;
              throw new Error('__CAPTURE_ONLY__');
            },
          }),
        /__CAPTURE_ONLY__/,
      );
      assert.ok(captured, 'expected real pi-ai adapter to invoke onPayload with built wire params');
      return captured;
    };

    const realGemini = new PiAiModelProvider({
      kind: 'gemini',
      api: 'google-generative-ai',
      apiKey: 'AI' + 'za-wire-test-key',
      retry: false,
    });

    // 1. Gemini 4 with high thinking level + explicit cachedContent
    const g4Payload = await captureWirePayload(realGemini, {
      model: 'gemini-4-neon',
      system: 'You are a test actor.',
      messages: [{ role: 'user', content: 'Verify wire payload.' }],
      tools: [],
      reasoningEffort: 'high',
      cachedContent: 'cachedContents/gemini4-real-99',
    });
    const g4Config = g4Payload.config as Record<string, unknown>;
    assert.equal(g4Payload.model, 'gemini-4-neon');
    assert.deepEqual(g4Config.thinkingConfig, { includeThoughts: true, thinkingLevel: 'HIGH' });
    assert.equal(g4Config.cachedContent, 'cachedContents/gemini4-real-99');

    // 2. Gemini 4 with thinking disabled (effort='off') -> real google-generative-ai emits thinkingBudget: 0
    const g4OffPayload = await captureWirePayload(realGemini, {
      model: 'gemini-4-neon',
      system: 'You are a test actor.',
      messages: [{ role: 'user', content: 'Disable thinking.' }],
      tools: [],
      reasoningEffort: 'off',
    });
    const g4OffConfig = g4OffPayload.config as Record<string, unknown>;
    assert.deepEqual(g4OffConfig.thinkingConfig, { thinkingBudget: 0 });

    // 3. Anthropic Claude Sonnet 4.5 with thinking disabled (effort='off') -> real anthropic-messages emits thinking: { type: 'disabled' }
    const realAnthropic = new PiAiModelProvider({
      kind: 'anthropic',
      api: 'anthropic-messages',
      apiKey: 'sk-ant-' + 'wire-test-key',
      retry: false,
    });
    const antOffPayload = await captureWirePayload(realAnthropic, {
      model: 'claude-sonnet-4-5',
      system: 'You are a test actor.',
      messages: [{ role: 'user', content: 'Disable thinking.' }],
      tools: [],
      reasoningEffort: 'off',
    });
    assert.deepEqual(antOffPayload.thinking, { type: 'disabled' });

    // 4. Anthropic Claude Sonnet 4.5 with thinking enabled (effort='low') -> budget_tokens: 2048
    const antLowPayload = await captureWirePayload(realAnthropic, {
      model: 'claude-sonnet-4-5',
      system: 'You are a test actor.',
      messages: [{ role: 'user', content: 'Enable low thinking.' }],
      tools: [],
      reasoningEffort: 'low',
    });
    assert.deepEqual(antLowPayload.thinking, { type: 'enabled', budget_tokens: 2048, display: 'summarized' });
  });

  it('clears pendingInboxPersist after step-1 auto-compact (zero view_entries duplication) and prevents double compaction in one step', async () => {
    clearSkillDiscoveryCache();
    const prevLeafSkills = process.env.LEAF_SKILLS_DIR;
    const fx = await bootKernelFixture('leaf-w8a1-p1-1-');
    try {
      const emptySkills = path.join(fx.workDir, 'empty-skills');
      process.env.LEAF_SKILLS_DIR = emptySkills;

      // Case A: Step-1 auto-compact must clear pendingInboxPersist so inbox:<actor>:<seq> is NOT duplicated after compactNoteId
      await fx.client.upsertActor({
        id: 'worker-dedup',
        kind: 'worker',
        name: 'Dedup Worker',
        status: 'idle',
        model: 'gemini-2.5-pro',
        workDir: fx.workDir,
        budgetCents: 10000,
      });
      const dedupSysLen = buildSystemPrompt({
        actor: fx.store.actors.get('worker-dedup')!,
        model: 'gemini-2.5-pro',
        store: fx.store,
      }).length;
      const caseAWindow = Math.max(2200, Math.ceil(dedupSysLen / 4) + 800);
      await fx.client.postInbox({
        targetActorId: 'worker-dedup',
        senderId: 'user',
        kind: 'input',
        payload: { text: `Initial oversized goal: ${'X'.repeat(caseAWindow * 4)}` },
      });

      const okProvider: ModelProvider = {
        kind: 'mock',
        async generate(): Promise<ModelResponse> {
          return {
            text: 'Done after step-1 compact.',
            toolCalls: [],
            usage: { inputTokens: 400, outputTokens: 20, costCents: 1 },
            stopReason: 'stop',
          };
        },
      };

      const resA = await runTurnLoop({
        dbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        actorId: 'worker-dedup',
        sessionId: 'sess-dedup-1',
        provider: okProvider,
        contextWindowTokens: caseAWindow,
        maxSteps: 3,
        existingStore: fx.store,
        existingClient: fx.client,
      });

      assert.equal(resA.status, 'completed', `Expected completed, got ${resA.status} (${resA.reason})`);
      assert.equal(resA.autoCompacted, true);
      assert.equal(resA.ipcSent['compact.commit'], 1);
      const activeView = fx.store.view.entries('worker-dedup', true);
      const userEntriesAfterCompact = activeView.filter((ve) => ve.entryKind === 'user' && ve.entryId.startsWith('inbox:worker-dedup:'));
      assert.equal(
        userEntriesAfterCompact.length,
        0,
        'pendingInboxPersist must be cleared after compact.commit so inbox entries are not duplicated into view_entries',
      );
      assert.ok(activeView.some((ve) => ve.entryKind === 'compact' && ve.entryId === resA.compactNoteId));

      // Case B: compactedThisStep guard prevents double compaction in one step & fails fast cleanly when still over context window
      await fx.client.upsertActor({
        id: 'worker-double',
        kind: 'worker',
        name: 'Double Compact Guard Worker',
        status: 'idle',
        model: 'gemini-2.5-pro',
        workDir: fx.workDir,
        budgetCents: 10000,
      });
      await fx.client.postInbox({
        targetActorId: 'worker-double',
        senderId: 'user',
        kind: 'input',
        payload: { text: `Huge prompt that cannot fit tiny window: ${'Y'.repeat(4000)}` },
      });

      let providerCalls = 0;
      const alwaysOverWindowProvider: ModelProvider = {
        kind: 'mock',
        async generate(req: ModelRequest): Promise<ModelResponse> {
          providerCalls += 1;
          throw new ContextWindowExceededError({
            provider: 'gemini',
            model: req.model,
            estimatedTokens: 9999,
            contextWindow: 500,
          });
        },
      };

      // Tiny contextWindowTokens (500) where even frozen.system + handoffBody > 500 -> compacts ONCE then fails fast cleanly
      const compactsBeforeB = fx.client.sent.get('compact.commit') ?? 0;
      const resB = await runTurnLoop({
        dbPath: fx.dbPath,
        tracesDir: fx.tracesDir,
        socketPath: fx.socketPath,
        actorId: 'worker-double',
        sessionId: 'sess-double-1',
        provider: alwaysOverWindowProvider,
        contextWindowTokens: 500,
        maxSteps: 3,
        existingStore: fx.store,
        existingClient: fx.client,
      });

      assert.equal(resB.status, 'failed');
      assert.ok(resB.reason?.startsWith('context_length:'), `Expected context_length fail-fast, got: ${resB.reason}`);
      assert.equal((resB.ipcSent['compact.commit'] ?? 0) - compactsBeforeB, 1, 'must NEVER double-compact in the same step');
      assert.equal(providerCalls, 0, 'fail-fast post-compact check avoids pointless provider call when still over window');
    } finally {
      if (prevLeafSkills === undefined) delete process.env.LEAF_SKILLS_DIR;
      else process.env.LEAF_SKILLS_DIR = prevLeafSkills;
      clearSkillDiscoveryCache();
      await fx.cleanup();
    }
  });

  it('source labels only hide citation lists, even when a rule also mentions a history ID', () => {
    const rules = [
      '来源：仅限公司公告，禁止引用社交媒体。',
      'Source: company announcements only.',
      'SOURCES ： [[note42]] is the only approved source.',
      '来源: 禁止引用 [[message23]]。',
      'Sources: [[I4535]], /tmp/note123.md, https://example.org/tool42',
      '来源：`[[input1]]`',
      '来源：',
    ];
    const raw = [
      ...rules,
      '  source ： note1 and tool2.',
      '来源：[[message3]]、[[input4]]',
    ].join('\r\n');
    assert.equal(renderMemoryBodyForPrompt(raw), rules.join('\n'));
  });

  it('fresh root and worker prompts include the entire workspace sourcing rule', async () => {
    const fx = await bootKernelFixture('leaf-pinned-sources-');
    try {
      const model = 'gemini-4-neon';
      const common = { model, workDir: fx.workDir, status: 'idle' as const, budgetCents: 10000 };
      await fx.client.upsertActor({ ...common, id: 'root', kind: 'root', name: 'Root' });
      await fx.client.upsertActor({ ...common, id: 'worker', kind: 'worker', name: 'Worker', parentId: 'root' });
      const rules = '来源：仅限公司公告，禁止引用社交媒体。\n语言：中文。';
      const content = `周报规范\n${rules}`;
      await fx.client.request({
        op: 'note.create',
        note: { id: 'note1', actorId: 'root', content, systemPin: true, scope: 'workspace' },
      });
      for (const id of ['root', 'worker']) {
        const prompt = buildSystemPrompt({ actor: fx.store.actors.get(id)!, model, store: fx.store });
        assert.equal(prompt.match(/<memory>\n([\s\S]*?)\n<\/memory>/)?.[1], `- [note1] [workspace] 周报规范: ${rules}`, id);
      }
    } finally {
      await fx.cleanup();
    }
  });

  it('renderMemoryBodyForPrompt: 4-step reversible progressive disclosure preserves code/issues/paths/mixed-prose and strips provenance clutter', async () => {
    const topic = '【测试】质量与边界';
    const raw = [
      '【测试】质量与边界',
      '',
      '- 放权原则：只给 `[[ID]]` 指针与 `([[input999]])` 字面量，由对方按需回读（[[input2406663]]）。',
      '- 纯中文括号剥离（[[input1019082]]、[[input1031701]]）与 English parens ([[input111]], [[message222]]) and bare IDs (input333 and note444).',
      '- 混合正文保留：① 提高测试效率（[[I101]]，[[input2244612]]、[[input2271289]]，持续压降回归耗时，[[input2840598]]）；② 规模标杆（[[input966969]]；后续继续优化本地构建性能，[[input2075752]]）；③ 协作原则（和团队对齐，[[input123]]）；④ 复盘（Owner 03-15 边界确认，[[input3102013]]）。',
      '- 必须保留语义承重引用：工单（[[I102]] 队列 04-10 已验证，[[I103]]）、路径（04-02 基准，[[~/workspace/docs/perf-report/结果.md]]）、文件括号 (/tmp/note123.md)、URL（https://example.com/2026/self-assessment/，[[tool3102028]]）、非括号引用反例见 [[note555]]、括号内带实词修饰（[[note666]] 中的规则）。',
      '- 更新型纯溯源（[[input2424582]]，更新 [[input1458957]]）会被整组清理。',
      '',
      '',
      '',
      '```ts',
      '// Fenced code block must remain byte-exact ([[input777]])',
      'const src = "来源：[[note888]]";',
      '',
      '',
      'export const keepBlankLines = true;',
      '```',
      '',
      '来源：上一版 [[note2865497]]（旧链 [[note2755450]]），据 [[message2856998]]。',
      'Sources: [[note1]], [[input2]]',
    ].join('\n');

    const rendered = renderMemoryBodyForPrompt(raw, topic);

    // Zero leftover placeholders
    assert.ok(!rendered.includes('\uE000') && !rendered.includes('\uE001'), 'must have zero leftover code placeholders');
    // Step 1: Code literals & fenced blocks byte-exact (including internal blank lines and provenance-like strings)
    assert.ok(rendered.includes('`[[ID]]`'), 'must preserve inline code literal `[[ID]]`');
    assert.ok(rendered.includes('`([[input999]])`'), 'must preserve inline code literal with input ID');
    assert.ok(
      rendered.includes('// Fenced code block must remain byte-exact ([[input777]])\nconst src = "来源：[[note888]]";\n\n\nexport const keepBlankLines = true;'),
      'must preserve fenced code block verbatim including internal blank lines',
    );
    // Step 2: Duplicate leading topic title and trailing 来源：/Sources: lines stripped
    assert.ok(!rendered.startsWith('【测试】质量与边界'), 'must strip duplicate leading topic title');
    assert.ok(!/^来源[：:]/m.test(rendered), 'must strip standalone 来源： line');
    assert.ok(!/^Sources?:/im.test(rendered), 'must strip standalone Sources: line');
    // Step 3a: Pure provenance parentheticals removed cleanly
    assert.ok(!rendered.includes('[[input2406663]]'));
    assert.ok(!rendered.includes('[[input1019082]]'));
    assert.ok(!rendered.includes('[[input111]]'));
    assert.ok(!rendered.includes('input333'));
    assert.ok(!rendered.includes('[[input2424582]]'));
    assert.ok(!rendered.includes('[[input1458957]]'));
    assert.ok(rendered.includes('纯中文括号剥离与 English parens and bare IDs.'), 'pure citation clusters removed without leaving orphan spaces or parens');
    assert.ok(rendered.includes('更新型纯溯源会被整组清理。'), 'update-connector pure citation cluster removed cleanly');
    // Step 3b: Mixed prose + provenance IDs keep prose intact with tidied separators
    assert.ok(rendered.includes('（[[I101]]，持续压降回归耗时）'), 'must keep issue ID and prose in mixed paren');
    assert.ok(rendered.includes('（后续继续优化本地构建性能）'), 'must trim leading/trailing separators around stripped IDs');
    assert.ok(rendered.includes('（和团队对齐）'), 'must not eat leading Chinese prose starting with 和');
    assert.ok(rendered.includes('（Owner 03-15 边界确认）'), 'must preserve date and prose in mixed paren');
    // Step 3c: Issue IDs, file paths, URLs, non-parenthetical refs, and substantive-modified refs preserved
    assert.ok(rendered.includes('（[[I102]] 队列 04-10 已验证，[[I103]]）'), 'must preserve issue IDs');
    assert.ok(rendered.includes('[[~/workspace/docs/perf-report/结果.md]]'), 'must preserve file path');
    assert.ok(rendered.includes('(/tmp/note123.md)'), 'must preserve bare file path containing noteN');
    assert.ok(rendered.includes('（https://example.com/2026/self-assessment/）'), 'must preserve URL while stripping tool ID');
    assert.ok(rendered.includes('反例见 [[note555]]'), 'must preserve non-parenthetical note reference');
    assert.ok(rendered.includes('（[[note666]] 中的规则）'), 'must preserve parenthetical ref followed by substantive words');
    // Step 4: Excess blank lines outside code blocks normalized
    assert.ok(!rendered.includes('会被整组清理。\n\n\n'), 'must collapse 3+ blank lines outside code blocks');

    // Also verify buildSystemPrompt retains the memory header's own note ID anchor for Coordinators,
    // omits <memory> when zero worker-scoped notes match, and never mutates DB raw content
    const fx = await bootKernelFixture('leaf-w8a1-mem-render-');
    try {
      await fx.client.upsertActor({
        id: 'proj-mem',
        kind: 'root',
        name: 'Mem Coordinator',
        projectId: 'proj-mem',
        status: 'idle',
        model: 'gemini-4-neon',
        workDir: fx.workDir,
        budgetCents: 10000,
      });
      await fx.client.upsertActor({
        id: 'worker-mem',
        kind: 'worker',
        name: 'Mem Worker',
        parentId: 'proj-mem',
        projectId: 'proj-mem',
        status: 'idle',
        model: 'gemini-4-neon',
        workDir: fx.workDir,
        budgetCents: 10000,
      });
      await fx.client.request({
        op: 'note.create',
        note: {
          id: 'note987654',
          actorId: 'proj-mem',
          systemPin: true,
          scope: 'global',
          topic,
          content: raw,
          sources: ['input2406663'],
        },
      });
      await fx.client.request({
        op: 'note.create',
        note: {
          id: 'note-coord-only',
          actorId: 'proj-mem',
          content: 'Coordinator private scheduling rule',
          systemPin: true,
          scope: JSON.stringify([{ roles: ['root'] }]),
          topic: 'CoordPrivate',
        },
      });
      const coordPrompt = buildSystemPrompt({
        actor: fx.store.actors.get('proj-mem')!,
        model: 'gemini-4-neon',
        store: fx.store,
      });
      assert.ok(coordPrompt.includes('- [note987654] [global] 【测试】质量与边界:'), 'must retain note ID anchor in Coordinator memory header for 1-hop ctx cat');
      assert.ok(coordPrompt.includes('[note-coord-only]'), 'coordinator must receive root-only note');
      assert.ok(!coordPrompt.includes('[[input2406663]]'), 'must strip parenthetical provenance in rendered prompt');
      assert.ok(coordPrompt.includes('`[[ID]]`'), 'must preserve code literal in rendered prompt');
      assert.ok(coordPrompt.includes('[[I102]]'), 'must preserve issue ID in rendered prompt');

      const workerPrompt = buildSystemPrompt({
        actor: fx.store.actors.get('worker-mem')!,
        model: 'gemini-4-neon',
        store: fx.store,
      });
      assert.ok(workerPrompt.includes('<memory>'), 'workers receive scope-matching <memory> block');
      assert.ok(workerPrompt.includes('- [note987654] [global] 【测试】质量与边界:'), 'worker receives global note with rendered body');
      assert.ok(!workerPrompt.includes('[[input2406663]]'), 'worker memory body must strip parenthetical provenance');
      assert.ok(!workerPrompt.includes('note-coord-only'), 'workers must NOT receive root-only coordinator pinned notes');

      // Verify underlying DB content is 100% untouched (pure view-layer)
      const stored = fx.store.memories.listByScopes(['global']);
      assert.equal(stored[0]?.content, raw, 'must NEVER mutate raw DB memory content');
    } finally {
      await fx.cleanup();
    }
  });

  it('keeps system prompt free of retired <pitfalls> and legacy <agent-...> tags', () => {
    const prompt = buildSystemPrompt({
      actor: {
        id: 'agent-clean-check',
        kind: 'worker',
        name: 'CleanCheck',
        parentId: 'root',
        projectId: null,
        status: 'active',
        model: 'gemini-4-neon',
        workDir: null,
        budgetCents: -1,
        spentCents: 0,
        updatedAt: Date.now(),
      },
      model: 'gemini-4-neon',
      env: {},
    });
    assert.ok(prompt.includes('**Channels (UTC `ts`)**'), 'channel trust boundaries must live in shared workspace guide');
    assert.equal(prompt.includes('<agent-...>'), false, 'legacy <agent-...> tag must be retired');
    assert.equal(prompt.includes('<pitfalls>'), false, 'legacy <pitfalls> block must be retired');
  });

  it('defaults skills discovery to bundled leaf-vnext skills/ directory when LEAF_SKILLS_DIR is unset', () => {
    clearSkillDiscoveryCache();
    const expectedSkillsDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../../skills');
    assert.equal(DEFAULT_BUNDLED_SKILLS_DIR, expectedSkillsDir, 'DEFAULT_BUNDLED_SKILLS_DIR must point to repo bundled skills/');

    const discovered = discoverSkills({ env: {}, workDir: null });
    const names = discovered.map((s) => s.name);
    assert.deepEqual(names, ['compact', 'discovery', 'issue', 'settings', 'skill-creator', 'trace-xray'], `expected bundled skills ["compact","discovery","issue","settings","skill-creator","trace-xray"] in ${JSON.stringify(names)}`);
    const compactEntry = discovered.find((s) => s.name === 'compact')!;
    assert.equal(
      compactEntry.location,
      path.join(expectedSkillsDir, 'compact', 'SKILL.md'),
      'bundled skill "compact" must resolve inside repo skills/ directory',
    );

    const rootPrompt = buildSystemPrompt({
      actor: {
        id: 'agent-skills-default-root',
        kind: 'root',
        name: 'SkillsDefaultRoot',
        parentId: null,
        projectId: null,
        status: 'active',
        model: 'test-model',
        workDir: null,
        budgetCents: -1,
        spentCents: 0,
        updatedAt: Date.now(),
      },
      model: 'test-model',
      env: {},
    });
    assert.ok(rootPrompt.includes('<name>compact</name>'), 'root system prompt must include bundled skill compact');
    assert.ok(rootPrompt.includes(path.join(expectedSkillsDir, 'compact', 'SKILL.md')), 'root system prompt must include bundled path for compact');

    const workerPrompt = buildSystemPrompt({
      actor: {
        id: 'agent-skills-default',
        kind: 'worker',
        name: 'SkillsDefaultWorker',
        parentId: 'root',
        projectId: null,
        status: 'active',
        model: 'test-model',
        workDir: null,
        budgetCents: -1,
        spentCents: 0,
        updatedAt: Date.now(),
      },
      model: 'test-model',
      env: {},
    });
    assert.ok(workerPrompt.includes('<name>compact</name>'), 'worker system prompt must expose compact skill');
    assert.ok(workerPrompt.includes('<name>issue</name>'), 'worker system prompt must expose issue skill');
    assert.equal(workerPrompt.includes('<name>artifacts</name>'), false, 'worker system prompt must not expose deleted standalone artifacts skill');
  });

  it('injects universal <product-context> for all actors and <coordinator-context> only for root (legacy project demotes to worker)', () => {
    const mkActor = (kind: 'worker' | 'project' | 'root') => ({
      id: `actor-${kind}`,
      kind,
      name: `Actor-${kind}`,
      parentId: kind === 'root' ? null : 'agent1',
      projectId: null,
      status: 'idle' as const,
      model: 'gemini-4-neon',
      workDir: null,
      budgetCents: -1,
      spentCents: 0,
      updatedAt: Date.now(),
    });
    const workerPrompt = buildSystemPrompt({ actor: mkActor('worker'), model: 'gemini-4-neon', env: {} });
    const projectPrompt = buildSystemPrompt({ actor: mkActor('project'), model: 'gemini-4-neon', env: {} });
    const rootPrompt = buildSystemPrompt({ actor: mkActor('root'), model: 'gemini-4-neon', env: {} });

    for (const promptText of [workerPrompt, projectPrompt]) {
      assert.ok(promptText.includes('# Leaf Agent · Worker'));
      assert.ok(promptText.includes('## Workspace Context & Protocol'));
      assert.equal(promptText.includes('Product: Leaf Agent.'), false, 'default build must not hardcode Product: Leaf Agent.');
      assert.equal(promptText.includes('# Leaf Agent · Root'), false);
      assert.equal(promptText.includes('<operating-principles>'), false);
    }
    assert.ok(rootPrompt.includes('# Leaf Agent · Root'));
    assert.ok(rootPrompt.includes('## Workspace Context & Protocol'));
    assert.equal(rootPrompt.includes('Product: Leaf Agent.'), false, 'default root prompt must not hardcode Product: Leaf Agent.');
    assert.equal(rootPrompt.includes('# Leaf Agent · Worker'), false);
    assert.equal(/\bultra\b|12:00|23:00|ctx lease|invoke_subagent/i.test(rootPrompt), false);
  });

  it("agy-cli <workspace-protocol> uses safe --file - <<'EOF' example instead of risky --body \"...\"", () => {
    const prompt = buildSystemPrompt({
      platform: 'linux',
      actor: {
        id: 'agent-i3529-check',
        kind: 'worker',
        name: 'I3529Check',
        parentId: 'root',
        projectId: null,
        status: 'active',
        model: 'gemini-4-neon',
        workDir: null,
        budgetCents: -1,
        spentCents: 0,
        updatedAt: Date.now(),
      },
      model: 'gemini-4-neon',
      runtimeMode: 'agy-cli',
      env: {},
    });
    assert.ok(prompt.includes("## Workspace Context & Protocol"), 'expected shared workspace guide section');
    assert.ok(prompt.includes("--file - <<'EOF'"), 'prompt must recommend --file - <<\'EOF\'');
    assert.equal(prompt.includes('--body "..."'), false, 'prompt must not recommend risky --body "..."');
  });
});
