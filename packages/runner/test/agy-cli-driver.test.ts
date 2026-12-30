import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { scrubLiveLeafEnv } from '../../platform/src/index.ts';
import { isRateLimitBackoffReason } from '../../cli/src/runner-daemon-helpers.ts';
import { verifyRootToken } from '../../kernel/src/index.ts';
import {
  AgyStreamJsonDriver,
  buildAgyCliArgs as buildHarnessAgyCliArgs,
  createHarnessDriverRegistry,
  parseAgyStreamLine,
} from '../../harness/src/index.ts';
import { KernelClient, KernelServer, openKernelDb, type LiveEvent } from '../../kernel/src/index.ts';
import {
  buildAgyCliArgs,
  defaultAgyCliExecutor,
  formatAgyStreamJsonInput,
  normalizeAgyCliModel,
  resolveActorRuntimeMode,
  runAgyCliTurn,
  runDelegateTurn,
  type AgyCliExecRequest,
  type AgyCliProcessExecutor,
} from '../src/harness-turn-runner.ts';
import { resolveHandshakeExtraArgs } from '../src/harness-turn-executors.ts';
import { BoundaryClient, LiveEventPublisher, resolveTurnIssueId } from '../src/boundary-client.ts';
import { resolveHeadlessOpenSecurity } from '../src/harness-native-registry.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import { RuntimeCapacity } from '../src/runtime-capacity.ts';
import { forwardDelegateEventToLive } from '../src/harness-turn-helpers.ts';
import {
  classifySlotFailure,
  createActiveToolKeyTracker,
  createTurnWatchdog,
  syncSlotCredentialsToActorHome,
  withSlotCredentialLock,
} from '../src/index.ts';
import { reconcileKernelAccountFatal } from '../src/provider-error-classifier.ts';
import { ReadOnlyLocalStore } from '../src/store-ro.ts';
import { makeTmpDir as makeTempDir } from './helpers/tmp.ts';

const savedAmbientEnv = new Map<string, string | undefined>();
before(() => {
  const clean = scrubLiveLeafEnv(
    process.env,
    ['LEAF_TEST_FAST_SQLITE', 'LEAF_PI_AI_PATH'],
    ['FEISHU_', 'AGY_', 'CODEX_', 'CLAUDE_'],
  );
  for (const key of Object.keys(process.env)) {
    if (!(key in clean)) {
      savedAmbientEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  }
});
after(() => {
  for (const [key, val] of savedAmbientEnv) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  savedAmbientEnv.clear();
});

describe('Native agy CLI driver & runtime mode selection', () => {
  it('keeps stream-json-only handshake flags off the ACP route', () => {
    assert.deepEqual(resolveHandshakeExtraArgs('agy-stream-json', true), ['--disable-slash-commands']);
    assert.deepEqual(resolveHandshakeExtraArgs('agy-cli-executor', true), ['--disable-slash-commands']);
    assert.equal(resolveHandshakeExtraArgs('agy-cli-executor', false), undefined);
    assert.equal(resolveHandshakeExtraArgs('oar-agy', true), undefined);
    assert.equal(resolveHandshakeExtraArgs('oar-agy', false), undefined);
  });

  it('buildAgyCliArgs builds declarative headless stream-json stdin args and rejects --agent', () => {
    const args = buildAgyCliArgs({
      prompt: 'Check status',
      resumeSessionId: 'sess-agy-42',
      model: 'gemini-4-neon',
      effort: 'high',
    });
    assert.deepEqual(args, [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--resume', 'sess-agy-42',
      '--model', 'gemini-4-neon',
      '--effort', 'high',
      '--dangerously-skip-permissions',
    ]);
    const pinned = buildAgyCliArgs({ prompt: 'Check status', model: 'gemini-4-neon-high', effort: 'low' });
    assert.equal(pinned.includes('--effort'), false);
    const effortArgs = buildAgyCliArgs({
      prompt: 'Check status',
      resumeSessionId: 'sess-agy-42',
      model: 'gemini-4-carbon',
      effort: 'high',
    });
    assert.deepEqual(effortArgs, [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--resume', 'sess-agy-42',
      '--model', 'gemini-4-carbon',
      '--effort', 'high',
      '--dangerously-skip-permissions',
    ]);
    assert.equal(args.includes('-p'), false, 'prompt must not be passed in argv');
    assert.equal(args.some((a) => a.includes('Check status')), false, 'prompt text must never leak to argv/ps');
    assert.deepEqual(JSON.parse(formatAgyStreamJsonInput('Check status').trim()), {
      event: 'user',
      message: { role: 'user', content: 'Check status' },
    });

    assert.equal(normalizeAgyCliModel('agy-cli/gemini-4-neon'), 'gemini-4-neon');
    assert.equal(normalizeAgyCliModel('agy/claude-opus'), 'claude-opus');
    assert.equal(normalizeAgyCliModel('mock/leaf-agent'), undefined);
    assert.equal(normalizeAgyCliModel('delegate:agy'), undefined);

    assert.throws(
      () => buildAgyCliArgs({ prompt: 'hi', extraArgs: ['--agent', 'custom'] }),
      /Forbidden agy flag "--agent"/,
    );

    const security = resolveHeadlessOpenSecurity(new AgyStreamJsonDriver(), { sandboxMode: 'read_only', env: {} });
    assert.equal(security.sandboxMode, 'read_only');
    const roArgs = buildHarnessAgyCliArgs(security);
    assert.ok(
      roArgs.includes('--dangerously-skip-permissions'),
      'headless read_only agy must keep --dangerously-skip-permissions so read-only shell commands are not auto-denied',
    );
    assert.equal(roArgs.includes('read_only'), false, 'read_only must not be passed as raw --mode value');
  });

  it('parseAgyStreamLine parses Claude-Code-style & Antigravity NDJSON stream-json events via @leaf/harness', () => {
    // 1. system init session_id
    const initEvs = parseAgyStreamLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'agy-s-100' }), { nowMs: 10 }).events;
    assert.deepEqual(initEvs.map((e) => ({ type: e.type, sessionId: e.type === 'session_opened' ? e.externalSessionId : undefined })), [
      { type: 'session_opened', sessionId: 'agy-s-100' },
    ]);

    // 2. assistant message with thinking + tool_use + text + usage
    const asstEvs = parseAgyStreamLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'thinking', thinking: 'Checking repository layout...' },
            { type: 'tool_use', id: 'call_1', name: 'bash', input: { command: 'git status' } },
            { type: 'text', text: 'Working on it.' },
          ],
          usage: { input_tokens: 1200, output_tokens: 150, cache_read_input_tokens: 800 },
        },
      }),
      { nowMs: 20 },
    ).events;
    assert.deepEqual(asstEvs.map((e) => e.type), ['thinking_delta', 'tool_started', 'text_delta', 'usage_updated']);
    assert.equal(asstEvs[0]?.type === 'thinking_delta' && asstEvs[0].text, 'Checking repository layout...');
    assert.equal(asstEvs[1]?.type === 'tool_started' && asstEvs[1].toolName, 'bash');
    assert.equal(asstEvs[1]?.type === 'tool_started' && asstEvs[1].callId, 'call_1');
    assert.equal(asstEvs[3]?.type === 'usage_updated' && asstEvs[3].usage.cacheReadTokens, 800);

    // 3. user tool_result block
    const toolResEvs = parseAgyStreamLine(
      JSON.stringify({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'clean', is_error: false }],
        },
      }),
      { nowMs: 30 },
    ).events;
    assert.equal(toolResEvs.length, 1);
    assert.equal(toolResEvs[0]?.type, 'tool_ended');
    if (toolResEvs[0]?.type === 'tool_ended') {
      assert.equal(toolResEvs[0].callId, 'call_1');
      assert.equal(toolResEvs[0].output?.isError, false);
    }

    // 4. content_block_delta thinking & text
    const cbdThink = parseAgyStreamLine(
      JSON.stringify({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'step 2' } }),
      { nowMs: 40 },
    ).events;
    assert.equal(cbdThink[0]?.type, 'thinking_delta');
    const cbdText = parseAgyStreamLine(
      JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello ' } }),
      { nowMs: 41 },
    ).events;
    assert.equal(cbdText[0]?.type, 'text_delta');

    // 5. result with total_cost_usd + usage + session_id
    const resEvs = parseAgyStreamLine(
      JSON.stringify({
        type: 'result',
        session_id: 'agy-s-100',
        result: 'All tests passed.',
        total_cost_usd: 0.12,
        usage: { input_tokens: 2400, output_tokens: 300, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 },
      }),
      { nowMs: 50 },
    ).events;
    assert.ok(resEvs.some((e) => e.type === 'session_opened' && e.externalSessionId === 'agy-s-100'));
    const usageEv = resEvs.find((e) => e.type === 'usage_updated');
    assert.ok(usageEv && usageEv.type === 'usage_updated');
    assert.equal(usageEv.usage.inputTokens, 2400);
    assert.equal(usageEv.usage.outputTokens, 300);
    assert.equal(usageEv.usage.cacheReadTokens, 1000);
    assert.equal(usageEv.usage.cacheWriteTokens, 200);
    assert.equal(usageEv.usage.costCents, 12);
    const finalEv = resEvs.find((e) => e.type === 'turn_ended');
    assert.ok(finalEv && finalEv.type === 'turn_ended' && finalEv.finalText === 'All tests passed.');

    // 6. Antigravity step_update & result envelopes
    const suEvs = parseAgyStreamLine(
      JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-7', step_type: 'agent_response', text_delta: 'Delta!' } }),
      { nowMs: 60 },
    ).events;
    assert.deepEqual(suEvs.map((e) => e.type), ['session_opened', 'text_delta']);

    // 7. 403 account_fatal detection
    const fatalEvs = parseAgyStreamLine(
      JSON.stringify({ type: 'error', status: 403, message: 'HTTP 403 PERMISSION_DENIED: Terms of Service violation' }),
      { nowMs: 70 },
    ).events;
    assert.equal(fatalEvs[0]?.type, 'turn_ended');
    assert.equal(fatalEvs[0]?.type === 'turn_ended' ? fatalEvs[0].failure?.kind : undefined, 'account_fatal');
  });

  it('resolveActorRuntimeMode respects safe api default, role settings, scoped actor overrides, and delegate exclusion', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-rt-mode-'));
    try {
      const settingsPath = path.join(tmpDir, 'settings.json');
      const projectActor = { id: 'proj-alpha', kind: 'project' as const, model: 'gemini-4-neon' };
      const rootActor = { id: 'agent1', kind: 'root' as const, model: 'gemini-4-neon' };
      const workerActor = { id: 'w-1', kind: 'worker' as const, model: 'gemini-4-neon' };
      const delegateWorker = { id: 'w-del', kind: 'worker' as const, model: 'delegate:agy' };

      // Missing settings.json -> safe default 'api'
      assert.equal(resolveActorRuntimeMode(projectActor, { settingsPath, env: {} }), 'api');
      assert.equal(resolveActorRuntimeMode(rootActor, { settingsPath, env: {} }), 'api');

      // Enable projectRuntime only
      fs.writeFileSync(settingsPath, JSON.stringify({ projectRuntime: 'agy-cli', rootRuntime: 'api' }));
      assert.equal(resolveActorRuntimeMode(projectActor, { settingsPath, env: {} }), 'agy-cli');
      assert.equal(resolveActorRuntimeMode(rootActor, { settingsPath, env: {} }), 'api');
      assert.equal(resolveActorRuntimeMode(workerActor, { settingsPath, env: {} }), 'api');

      // Actor-level scoped override beats role setting
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({
          projectRuntime: 'api',
          rootRuntime: 'api',
          'runtimeMode::proj-alpha': 'agy-cli',
          actorRuntimes: { agent1: 'agy-cli' },
        }),
      );
      assert.equal(resolveActorRuntimeMode(projectActor, { settingsPath, env: {} }), 'agy-cli');
      assert.equal(resolveActorRuntimeMode(rootActor, { settingsPath, env: {} }), 'agy-cli');

      // Delegate models stay on delegate fast-path ('api' return)
      assert.equal(resolveActorRuntimeMode(delegateWorker, { settingsPath, env: { LEAF_TEST_FORCE_DRIVER: 'agy-cli' } }), 'api');

      // settings.json role defaults and LEAF_TEST_FORCE_DRIVER override
      fs.writeFileSync(settingsPath, JSON.stringify({ projectRuntime: 'agy-cli' }));
      assert.equal(resolveActorRuntimeMode(projectActor, { settingsPath, env: {} }), 'agy-cli');
      assert.equal(resolveActorRuntimeMode(rootActor, { settingsPath, env: {} }), 'api');
      fs.writeFileSync(settingsPath, JSON.stringify({ rootRuntime: 'agy-cli' }));
      assert.equal(resolveActorRuntimeMode(rootActor, { settingsPath, env: {} }), 'agy-cli');
      fs.writeFileSync(settingsPath, JSON.stringify({}));
      assert.equal(resolveActorRuntimeMode(rootActor, { settingsPath, env: { LEAF_TEST_FORCE_DRIVER: 'agy-cli' } }), 'agy-cli');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('runTurnLoop executes project turns via agy-cli with --resume continuity, live events, and usage capture', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-agy-cli-turn-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ rootRuntime: 'agy-cli', reasoningEffort: 'high' }));

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();

    const kClient = new KernelClient(sockPath);
    const liveEvents: LiveEvent[] = [];
    const seenExecs: AgyCliExecRequest[] = [];
    const env = { PATH: process.env.PATH, LEAF_MODE: 'local', HOME: path.join(tmpDir, 'host') };
    const fakeExecutor: AgyCliProcessExecutor = async (req) => {
      seenExecs.push(req);
      const turnNum = seenExecs.length;
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'user', senderId: 'proj-agy', kind: 'message', payload: { text: `Reply #${turnNum}` } },
      });
      req.onEvent({ type: 'session', sessionId: 'agy-conv-persist-001', ts: Date.now() });
      req.onEvent({ type: 'thinking', text: `Thinking on turn ${turnNum}`, ts: Date.now() });
      req.onEvent({ type: 'tool_start', toolName: 'bash', callId: `c-${turnNum}`, ts: Date.now() });
      req.onEvent({ type: 'tool_end', callId: `c-${turnNum}`, isError: false, ts: Date.now() });
      req.onEvent({ type: 'text_delta', text: `Reply #${turnNum}`, ts: Date.now() });
      req.onEvent({ type: 'assistant_text', text: `Internal worklog #${turnNum}`, ts: Date.now() });
      req.onEvent({
        type: 'result',
        sessionId: 'agy-conv-persist-001',
        text: `Reply #${turnNum}`,
        usage: { inputTokens: 500 * turnNum, outputTokens: 80 * turnNum, cacheReadTokens: 200, costCents: 3 },
        ts: Date.now(),
      });
      return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 25 };
    };

    try {
      await kClient.connect();
      kClient.onLive((ev) => liveEvents.push(ev));
      await kClient.request({ op: 'live.subscribe' });

      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'proj-agy',
          kind: 'root',
          name: 'Project AGY',
          status: 'idle',
          model: 'agy-cli/gemini-4-neon',
          workDir: tmpDir,
          budgetCents: 10_000,
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-agy', senderId: 'user', kind: 'user', payload: { text: 'First goal' } },
      });

      // Turn 1: fresh session -> includes <leaf-system-context>, NO --resume
      const t1 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'proj-agy',
        sessionId: 's-turn-1',
        settingsPath,
        env, agyCliExecutor: fakeExecutor,
      });
      assert.equal(t1.status, 'completed');
      assert.equal(t1.externalSessionId, 'agy-conv-persist-001');
      assert.equal(t1.finalReplyText, 'Reply #1');
      assert.equal(t1.usage?.inputTokens, 500);
      assert.equal(t1.usage?.outputTokens, 80);
      assert.equal(t1.drainedInboxSeqs.length, 1);

      assert.equal(seenExecs.length, 1);
      assert.ok(!seenExecs[0]!.args.includes('--resume'), 'first turn must not pass --resume');
      assert.ok(!seenExecs[0]!.args.includes('-p'), 'prompt must be sent over stdin, not -p argv');
      assert.ok(seenExecs[0]!.args.includes('--input-format'));
      assert.ok(seenExecs[0]!.args.includes('--output-format'));
      assert.ok(seenExecs[0]!.args.includes('stream-json'));
      assert.ok(seenExecs[0]!.args.includes('--model'));
      assert.ok(seenExecs[0]!.args.includes('gemini-4-neon'));
      const effortIndex = seenExecs[0]!.args.indexOf('--effort');
      assert.ok(effortIndex >= 0);
      assert.equal(seenExecs[0]!.args[effortIndex + 1], 'high');
      const p1Payload = JSON.parse(String(seenExecs[0]!.stdin ?? '').trim()) as { event: string; message: { role: string; content: string } };
      assert.equal(p1Payload.event, 'user');
      assert.equal(p1Payload.message.role, 'user');
      assert.match(p1Payload.message.content, /<leaf-system-context>/);
      assert.match(p1Payload.message.content, /First goal/);

      // Wait briefly for ephemeral live events to arrive over socket
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(liveEvents.some((e) => e.kind === 'thinking' && e.text?.includes('Thinking on turn 1')));
      assert.ok(liveEvents.some((e) => e.kind === 'tool_start' && e.toolName === 'bash'));
      assert.ok(liveEvents.some((e) => e.kind === 'tool_end' && e.toolName === 'bash'));
      assert.ok(
        liveEvents.some((e) => e.kind === 'token' && e.text?.includes('Reply #1')),
        'agy-cli non-provisional text_delta must stream live as token events',
      );
      assert.equal(
        liveEvents.some((e) => e.kind === 'token' && e.text?.includes('Internal worklog')),
        false,
        'agy-cli assistant_text must not leak as live token events',
      );

      // Turn 2: follow-up message -> MUST pass --resume agy-conv-persist-001 and omit duplicate system context
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-agy', senderId: 'user', kind: 'user', payload: { text: 'Second follow-up' } },
      });
      const t2 = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'proj-agy',
        sessionId: 's-turn-2',
        settingsPath,
        env, agyCliExecutor: fakeExecutor,
      });
      assert.equal(t2.status, 'completed');
      assert.equal(t2.externalSessionId, 'agy-conv-persist-001');
      assert.equal(t2.finalReplyText, 'Reply #2');
      assert.equal(seenExecs.length, 2);
      const profile = seenExecs[0]!.env.GEMINI_HOME!;
      assert.ok(profile.startsWith(path.join(fs.realpathSync(tmpDir), 'agy-homes') + path.sep));
      for (const call of seenExecs) {
        assert.equal(call.env.HOME, env.HOME);
        assert.equal(call.env.GEMINI_HOME, profile);
        assert.deepEqual(call.args.slice(0, 2), ['--gemini_dir', profile]);
      }
      assert.ok(fs.existsSync(path.join(profile, 'config', 'hooks.json')));
      assert.equal(fs.existsSync(env.HOME), false);
      const resumeIdx = seenExecs[1]!.args.indexOf('--resume');
      assert.ok(resumeIdx >= 0, 'second turn must pass --resume');
      assert.equal(seenExecs[1]!.args[resumeIdx + 1], 'agy-conv-persist-001');
      assert.ok(!seenExecs[1]!.args.includes('-p'));
      const p2Payload = JSON.parse(String(seenExecs[1]!.stdin ?? '').trim()) as { event: string; message: { role: string; content: string } };
      assert.equal(p2Payload.message.content.includes('<leaf-system-context>'), false, 'resumed turn must omit duplicate system context');
      assert.match(
        p2Payload.message.content,
        new RegExp(`^<ch:owner id="inbox:proj-agy:${t2.drainedInboxSeqs[0]}" ts="\\d{2}-\\d{2} \\d{2}:\\d{2}Z">\\nSecond follow-up\\n</ch:owner>$`),
      );

      // Verify persisted metadata in ReadOnlyLocalStore
      const roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const msgs = roStore.messages.listByActor('proj-agy');
        const asstMsgs = msgs.filter((m) => m.role === 'assistant');
        assert.equal(asstMsgs.length, 2);
        assert.match(asstMsgs[0]?.summary ?? '', /^\[outbound post to=user id=inbox:user:\d+\]\nReply #1$/);
        assert.match(asstMsgs[1]?.summary ?? '', /^\[outbound post to=user id=inbox:user:\d+\]\nReply #2$/);
        assert.equal(asstMsgs[1]?.meta.runtimeMode, 'agy-cli');
        assert.equal(asstMsgs[1]?.meta.agySessionId, 'agy-conv-persist-001');
        // Turn 2 cumulative inputTokens=1000 minus Turn 1 baseline=500 -> per-turn delta=500, watermark=1000
        assert.equal(asstMsgs[1]?.meta.inputTokens, 500);
        assert.equal((asstMsgs[1]?.meta.sessionCumulativeUsage as { inputTokens?: number } | undefined)?.inputTokens, 1000);
      } finally {
        roStore.close();
      }
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('wires local runtime proxy env, skips 429 persistence, and drops stale session on runtime switch', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-agy-cli-failover-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    const seed1 = path.join(tmpDir, 'seed-slot-1');
    const seed2 = path.join(tmpDir, 'seed-slot-2');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(path.join(seed1, '.gemini'), { recursive: true });
    fs.mkdirSync(path.join(seed2, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(seed1, '.gemini', 'auth.json'), '{"slot":1}');
    fs.writeFileSync(path.join(seed2, '.gemini', 'auth.json'), '{"slot":2}');
    fs.writeFileSync(settingsPath, JSON.stringify({ rootRuntime: 'agy-cli' }));
    const prevAccounts = process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON;
    const prevSeedHome = process.env.LEAF_DELEGATE_AGY_SEED_HOME;
    const prevProxy = process.env.LEAF_DELEGATE_AGY_UPSTREAM_PROXY_URL;
    delete process.env.LEAF_DELEGATE_AGY_SEED_HOME;
    delete process.env.LEAF_DELEGATE_AGY_UPSTREAM_PROXY_URL;
    process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON = JSON.stringify([
      { id: 'slot-primary', seedHomeDir: seed1, upstreamProxyUrl: 'http://127.0.0.1:19102' },
    ]);

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    const captured: AgyCliExecRequest[] = [];

    const failoverExecutor: AgyCliProcessExecutor = async (req) => {
      captured.push(req);
      if (captured.length === 1) {
        // Turn 1 succeeds on slot-primary, sends formal user reply, and saves session
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'user', senderId: 'proj-failover', kind: 'message', payload: { text: 'ok slot 1' } },
        });
        req.onEvent({ type: 'session', sessionId: 'sess-slot-1', ts: Date.now() });
        req.onEvent({ type: 'result', sessionId: 'sess-slot-1', text: 'ok slot 1', ts: Date.now() });
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 10 };
      }
      if (captured.length === 2) {
        // Turn 2 hits 429 quota exhaustion -> skip-persistence & preserve pending inbox
        return { exitCode: 1, signal: null, timedOut: false, aborted: false, stderr: 'HTTP 429 quota exhausted', durationMs: 10 };
      }
      // Turn 3 runs on updated host runtime (slot-backup, proxy 19103) -> MUST NOT reuse sess-slot-1!
      req.onEvent({ type: 'session', sessionId: 'sess-slot-2', ts: Date.now() });
      req.onEvent({ type: 'result', sessionId: 'sess-slot-2', text: 'ok slot 2', ts: Date.now() });
      return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 10 };
    };

    try {
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-failover', kind: 'root', name: 'Failover Project', status: 'idle', workDir: tmpDir, budgetCents: 10_000 },
      });

      // Turn 1: slot-primary
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-failover', senderId: 'user', kind: 'user', payload: { text: 'msg 1' } },
      });
      const r1 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-failover', sessionId: 'sf-1',
        settingsPath, agyCliExecutor: failoverExecutor,
      });
      assert.equal(r1.status, 'completed');
      assert.equal(captured[0]?.env.HTTPS_PROXY, 'http://127.0.0.1:19102');
      assert.ok(captured[0]?.env.HOME && fs.existsSync(path.join(captured[0].env.HOME, '.gemini', 'auth.json')));

      // Turn 2: slot-primary hits 429 -> pending inbox MUST NOT be drained
      // AND messages_meta / view_entries / traces MUST NOT be polluted by failed 429 retry rows.
      const msgsBefore429 = (kdb.raw.prepare(`SELECT COUNT(*) AS cnt FROM messages_meta WHERE actor_id = 'proj-failover'`).get() as { cnt: number }).cnt;
      const viewsBefore429 = (kdb.raw.prepare(`SELECT COUNT(*) AS cnt FROM view_entries WHERE actor_id = 'proj-failover'`).get() as { cnt: number }).cnt;
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-failover', senderId: 'user', kind: 'user', payload: { text: 'msg 2' } },
      });
      const r2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-failover', sessionId: 'sf-2',
        settingsPath, agyCliExecutor: failoverExecutor,
      });
      assert.equal(r2.status, 'failed');
      assert.equal(r2.reason, 'agy_cli_rate_limited_429');
      assert.equal(r2.drainedInboxSeqs.length, 0, '429 failure must preserve pending inbox seqs without draining');
      assert.equal(
        (kdb.raw.prepare(`SELECT COUNT(*) AS cnt FROM messages_meta WHERE actor_id = 'proj-failover'`).get() as { cnt: number }).cnt,
        msgsBefore429,
        '429 retry must not insert messages_meta rows',
      );
      assert.equal(
        (kdb.raw.prepare(`SELECT COUNT(*) AS cnt FROM view_entries WHERE actor_id = 'proj-failover'`).get() as { cnt: number }).cnt,
        viewsBefore429,
        '429 retry must not insert view_entries rows',
      );

      // Turn 3: host switches runtime to slot-backup (proxy 19103) -> fresh session (no cross-account --resume!)
      // and drains BOTH preserved msg 2 and new msg 3.
      // Clear atomic headerless-429 retry quarantine so the immediate retry turn can acquire without sleeping.
      await kClient.request({ op: 'actor.resume', actorId: 'proj-failover' });
      process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON = JSON.stringify([
        { id: 'slot-backup', seedHomeDir: seed2, upstreamProxyUrl: 'http://127.0.0.1:19103' },
      ]);
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-failover', senderId: 'user', kind: 'user', payload: { text: 'msg 3' } },
      });
      const r3 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-failover', sessionId: 'sf-3',
        settingsPath, agyCliExecutor: failoverExecutor,
      });
      assert.equal(r3.status, 'completed');
      assert.equal(r3.drainedInboxSeqs.length, 2, 'retry after 429 must deliver preserved msg 2 alongside msg 3');
      assert.equal(r3.externalSessionId, 'sess-slot-2');
      assert.equal(captured[2]?.env.HTTPS_PROXY, 'http://127.0.0.1:19103');
      assert.ok(!captured[2]?.args.includes('--resume'), 'must not pass slot-primary sessionId when switching to slot-backup');
    } finally {
      if (prevAccounts === undefined) delete process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON;
      else process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON = prevAccounts;
      if (prevSeedHome !== undefined) process.env.LEAF_DELEGATE_AGY_SEED_HOME = prevSeedHome;
      if (prevProxy !== undefined) process.env.LEAF_DELEGATE_AGY_UPSTREAM_PROXY_URL = prevProxy;
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('defaultAgyCliExecutor spawns a real mock agy CLI script, streams >140KB NDJSON prompt via stdin (no E2BIG / no argv leak)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-agy-spawn-'));
    const mockBin = path.join(tmpDir, 'mock-agy.mjs');
    const capturedPath = path.join(tmpDir, 'captured.json');
    fs.writeFileSync(
      mockBin,
      [
        '#!/usr/bin/env node',
        'import fs from "node:fs";',
        'const chunks = [];',
        'for await (const c of process.stdin) chunks.push(c);',
        'const raw = Buffer.concat(chunks).toString("utf8").trim();',
        'const parsed = JSON.parse(raw);',
        `fs.writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({ argv: process.argv.slice(2), event: parsed.event, role: parsed.message?.role, contentLen: parsed.message?.content?.length ?? 0 }));`,
        'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "spawn-sess-99" }));',
        'console.log(JSON.stringify({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "pondering" } }));',
        'console.log(JSON.stringify({ type: "result", session_id: "spawn-sess-99", result: "spawned ok", usage: { input_tokens: 42, output_tokens: 9 } }));',
      ].join('\n'),
      { mode: 0o755 },
    );

    // > 128KB Linux MAX_ARG_STRLEN: would fail with E2BIG if passed via -p argv!
    const hugePrompt = `SECRET_MARKER_${'X'.repeat(150_000)}_END`;
    const events: string[] = [];
    try {
      const outcome = await defaultAgyCliExecutor({
        bin: mockBin,
        args: buildAgyCliArgs({ prompt: hugePrompt }),
        stdin: formatAgyStreamJsonInput(hugePrompt),
        cwd: tmpDir,
        env: process.env,
        onEvent: (ev) => events.push(ev.type),
      });
      assert.equal(outcome.exitCode, 0);
      assert.ok(events.includes('session'));
      assert.ok(events.includes('thinking'));
      assert.ok(events.includes('usage'));
      assert.ok(events.includes('result'));
      const captured = JSON.parse(fs.readFileSync(capturedPath, 'utf8')) as {
        argv: string[]; event: string; role: string; contentLen: number;
      };
      assert.equal(captured.event, 'user');
      assert.equal(captured.role, 'user');
      assert.equal(captured.contentLen, hugePrompt.length);
      assert.equal(captured.argv.some((a) => a.includes('SECRET_MARKER')), false, 'prompt must never appear in argv');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('mints HMAC LEAF_ROOT_TOKEN only for root actors and strips LEAF_ROOT_TOKEN_SECRET', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-agy-root-tok-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ projectRuntime: 'agy-cli', rootRuntime: 'agy-cli' }));

    const secret = 'test-hmac-secret-agy-cli-root-01';
    const prevSecret = process.env.LEAF_ROOT_TOKEN_SECRET;
    const prevAllowed = process.env.LEAF_ROOT_ALLOWED_ACTORS;
    const prevToken = process.env.LEAF_ROOT_TOKEN;
    process.env.LEAF_ROOT_TOKEN_SECRET = secret;
    process.env.LEAF_ROOT_ALLOWED_ACTORS = 'root-ok,worker-even-if-listed';
    process.env.LEAF_ROOT_TOKEN = 'stale-inherited-token';

    const kdb = openKernelDb(dbPath);
    const actors = [
      { id: 'root-ok', kind: 'root', name: 'Master' },
      { id: 'worker-unlisted', kind: 'worker', name: 'UnlistedWorker' },
      { id: 'worker-even-if-listed', kind: 'worker', name: 'WorkerListed' },
    ];
    const server = new KernelServer(kdb, { socketPath: sockPath, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    await kClient.connect();

    const capturedEnv = new Map<string, NodeJS.ProcessEnv>();
    const fakeExecutor: AgyCliProcessExecutor = async (req) => {
      capturedEnv.set(req.env.LEAF_ACTOR_ID ?? 'unknown', { ...req.env });
      req.onEvent({ type: 'session', sessionId: `sess-${req.env.LEAF_ACTOR_ID}` });
      req.onEvent({ type: 'result', sessionId: `sess-${req.env.LEAF_ACTOR_ID}`, text: 'ok' });
      return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 5 };
    };

    try {
      for (const a of actors) {
        await kClient.request({
          op: 'actor.upsert',
          actor: { ...a, model: 'google-gemini-cli/gemini-4-neon', workDir: tmpDir, budgetCents: 500 },
        });
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: a.id, senderId: 'user', kind: 'user', payload: { text: 'ping' } },
        });
        const res = await runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: sockPath,
          actorId: a.id,
          sessionId: `s-${a.id}`,
          settingsPath,
          runtimeMode: 'agy-cli',
          agyCliExecutor: fakeExecutor,
        });
        assert.equal(res.status, 'completed');
      }

      // 1. Allowlisted root receives valid scoped HMAC tokens and NEVER see LEAF_ROOT_TOKEN_SECRET
      for (const allowedId of ['root-ok']) {
        const env = capturedEnv.get(allowedId);
        assert.ok(env, `expected captured env for ${allowedId}`);
        assert.equal(env.LEAF_ROOT_TOKEN_SECRET, undefined, 'must strip LEAF_ROOT_TOKEN_SECRET from child env');
        assert.ok(env.LEAF_ROOT_TOKEN && env.LEAF_ROOT_TOKEN !== 'stale-inherited-token');
        const verified = verifyRootToken(env.LEAF_ROOT_TOKEN, secret);
        assert.equal(verified.ok, true);
        if (verified.ok) assert.equal(verified.actorId, allowedId);
      }

      // 2. Unlisted worker and allowlisted worker strictly receive NO LEAF_ROOT_TOKEN and NO secret
      for (const deniedId of ['worker-unlisted', 'worker-even-if-listed']) {
        const env = capturedEnv.get(deniedId);
        assert.ok(env, `expected captured env for ${deniedId}`);
        assert.equal(env.LEAF_ROOT_TOKEN_SECRET, undefined);
        assert.equal(env.LEAF_ROOT_TOKEN, undefined, `must NOT mint LEAF_ROOT_TOKEN for ${deniedId}`);
      }
    } finally {
      if (prevSecret === undefined) delete process.env.LEAF_ROOT_TOKEN_SECRET;
      else process.env.LEAF_ROOT_TOKEN_SECRET = prevSecret;
      if (prevAllowed === undefined) delete process.env.LEAF_ROOT_ALLOWED_ACTORS;
      else process.env.LEAF_ROOT_ALLOWED_ACTORS = prevAllowed;
      if (prevToken === undefined) delete process.env.LEAF_ROOT_TOKEN;
      else process.env.LEAF_ROOT_TOKEN = prevToken;
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('parses real agy 1.5.25 init + step_type=tool frames into live tool_start/tool_end with arg summaries, and resets --resume after ctx compact', async () => {
    // 1. Real agy 1.5.25 NDJSON stream-json frames via @leaf/harness
    const initEvs = parseAgyStreamLine(
      JSON.stringify({ event: 'init', conversation_id: 'conv-1525', init: { model: 'gemini-4-neon' } }),
    ).events;
    assert.ok(initEvs.some((e) => e.type === 'session_opened' && e.externalSessionId === 'conv-1525'));

    const thinkDone = parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-1525',
          step_index: 1,
          state: 'DONE',
          step_type: 'agent_response',
          duration_seconds: 3.6,
          usage: { input_tokens: 2260, output_tokens: 96, thinking_tokens: 55, total_tokens: 2356 },
        },
      }),
    ).events;
    assert.ok(thinkDone.some((e) => e.type === 'usage_updated' && e.usage.thinkingTokens === 55));

    const toolActive = parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-1525',
          step_index: 2,
          state: 'ACTIVE',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: { name: 'run_command', parameters: { CommandLine: 'sleep 2 && ls -la' } },
        },
      }),
    ).events;
    const ts = toolActive.find((e) => e.type === 'tool_started');
    assert.ok(ts && ts.type === 'tool_started');
    assert.equal(ts.toolName, 'run_command');
    assert.equal(ts.callId, 'step:2');
    assert.deepEqual(ts.input?.raw, { CommandLine: 'sleep 2 && ls -la' });

    const toolDone = parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-1525',
          step_index: 2,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: { name: 'run_command', output: 'Command exited with code 0.\nhello.txt' },
        },
      }),
    ).events;
    const te = toolDone.find((e) => e.type === 'tool_ended');
    assert.ok(te && te.type === 'tool_ended');
    assert.equal(te.callId, 'step:2');
    assert.equal(te.output?.isError, false);

    // 2. End-to-end: live tool arg summary + compact boundary drops stale --resume and injects <compact-handoff> + clean agy-cli <workspace-protocol>
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-agy-compact-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ rootRuntime: 'agy-cli' }));

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, tracesDir });
    await server.start();
    const kClient = new KernelClient(sockPath);

    const liveReceived: Array<{ kind: string; toolName?: string; text?: string }> = [];
    const seenArgs: string[][] = [];
    const seenPrompts: string[] = [];
    let callN = 0;

    const fakeExec: AgyCliProcessExecutor = async (req) => {
      callN += 1;
      seenArgs.push([...req.args]);
      const parsedIn = JSON.parse(String(req.stdin ?? '{}').trim()) as { message?: { content?: string } };
      seenPrompts.push(parsedIn.message?.content ?? '');
      const sid = `agy-sess-${callN}`;
      req.onEvent({ type: 'session', sessionId: sid, ts: Date.now() });
      req.onEvent({
        type: 'tool_start',
        toolName: 'run_command',
        callId: 'step:2',
        input: { CommandLine: 'ls -la /tmp' },
        ts: Date.now(),
      });
      req.onEvent({
        type: 'tool_end',
        toolName: 'run_command',
        callId: 'step:2',
        output: 'hello.txt',
        isError: false,
        ts: Date.now(),
      });
      req.onEvent({ type: 'result', sessionId: sid, text: `done-${callN}`, ts: Date.now() });
      return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 5 };
    };

    try {
      await kClient.connect();
      kClient.onLive((ev) => {
        liveReceived.push({ kind: ev.kind, toolName: ev.toolName, text: ev.text });
      });
      await kClient.request({ op: 'live.subscribe' });
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-compact', kind: 'root', name: 'CompactProj', status: 'idle', workDir: tmpDir, budgetCents: 10_000 },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-compact', senderId: 'user', kind: 'user', payload: { text: 'turn 1' } },
      });
      const r1 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-compact', sessionId: 'sc-1',
        settingsPath, agyCliExecutor: fakeExec,
      });
      assert.equal(r1.status, 'completed');
      // Prompt 1 must NOT tell agy-cli actor to use the non-existent `post` tool
      const p1 = seenPrompts[0] ?? '';
      assert.ok(p1.includes('`ctx post --to'), 'agy-cli prompt should specify ctx post');
      // The shared guide documents CLI/Pi API shell ctx post and conditional native post tool capabilities.
      const postToolGuidance =
        'CLI/Pi API use `ctx post`; if a `post` tool is exposed, `when`/`issue_say`/`replyTo` are native (`--idempotency-key` via shell).';
      assert.ok(p1.includes(postToolGuidance));
      assert.ok(!p1.replace(postToolGuidance, '').includes('`post` tool'), 'only the conditional post tool guidance may mention the post tool');
      assert.ok(
        liveReceived.some((e) => e.kind === 'tool_start' && e.toolName === 'run_command' && e.text === 'ls -la /tmp'),
        'tool_start live event must carry CommandLine summary',
      );
      assert.ok(
        liveReceived.some((e) => e.kind === 'tool_end' && e.toolName === 'run_command' && e.text === 'hello.txt'),
        'tool_end live event must carry output excerpt',
      );

      // Perform compact.commit -> next turn MUST start fresh (NO --resume agy-sess-1) and inject <compact-handoff>
      await kClient.request({
        op: 'compact.commit',
        compact: {
          actorId: 'proj-compact',
          notes: [{ content: 'Handoff summary: keep working on task X.' }],
          idempotencyKey: 'cmp-agy-1',
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-compact', senderId: 'user', kind: 'user', payload: { text: 'turn 2 after compact' } },
      });
      const r2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-compact', sessionId: 'sc-2',
        settingsPath, agyCliExecutor: fakeExec,
      });
      assert.equal(r2.status, 'completed');
      assert.ok(!seenArgs[1]?.includes('--resume'), 'must NOT --resume pre-compact agy session');
      const p2 = seenPrompts[1] ?? '';
      assert.ok(p2.includes('<compact-handoff>') && p2.includes('Handoff summary: keep working on task X.'));
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves first-class issue provenance (kind=issue_say & ref_id=Ixxxx, plus CC tag) in agy-cli prompt', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-agy-issue-prov-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ rootRuntime: 'agy-cli' }));

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);
    await kClient.connect();

    const seenPrompts: string[] = [];
    const fakeExec: AgyCliProcessExecutor = async (req) => {
      const parsed = req.stdin ? (JSON.parse(req.stdin.trim()) as { message?: { content?: string } }) : {};
      seenPrompts.push(parsed.message?.content ?? '');
      req.onEvent({ type: 'session', sessionId: 'sess-prov-1' });
      req.onEvent({ type: 'result', sessionId: 'sess-prov-1', result: 'ok' });
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    try {
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-prov', kind: 'root', name: 'ProvProj', status: 'idle', model: 'gemini-4-neon', workDir: tmpDir },
      });
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'proj-prov',
          senderId: 'user',
          kind: 'issue_say',
          refId: 'I3505',
          payload: { issueId: 'I3505', text: '请确认交付物页签无未读红点' },
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'proj-prov',
          senderId: 'user',
          kind: 'issue_say',
          refId: 'I3506',
          payload: { issueId: 'I3506', text: '仅抄送同步进度', cc: true },
        },
      });

      const r = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-prov', sessionId: 'sp-1',
        settingsPath, agyCliExecutor: fakeExec,
      });
      assert.equal(r.status, 'completed');
      const prompt = seenPrompts[0] ?? '';
      assert.ok(prompt.includes(`id="inbox:proj-prov:${r.drainedInboxSeqs[0]}"`), 'prompt must expose readable persisted inbox ID');
      assert.ok(prompt.includes('<ch:owner ') && prompt.includes('issue="I3505"'), 'prompt must wrap owner issue_say in <ch:owner issue="I3505">');
      assert.ok(prompt.includes('请确认交付物页签无未读红点'));
      assert.ok(prompt.includes('<fyi ') && prompt.includes('issue="I3506"'), 'CC message must use <fyi issue="I3506">');
      assert.ok(prompt.includes('仅抄送同步进度'));
      assert.equal(prompt.includes('<harness-cue'), false, 'must emit zero <harness-cue> tails');
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolveTurnIssueId derives single issue scope from triggering inbox items and falls back to null on mixed/main/CC-only batches', () => {
    assert.equal(resolveTurnIssueId([{ kind: 'issue_say', refId: 'I3507', readUrgency: 'now', payload: { text: 'hi' } }]), 'I3507');
    assert.equal(resolveTurnIssueId([{ kind: 'issue.approved', refId: 'i3507', readUrgency: 'now', payload: {} }]), 'I3507');
    assert.equal(resolveTurnIssueId([
      { kind: 'issue_say', refId: 'I3507', readUrgency: 'now', payload: {} },
      { kind: 'issue.rejected', refId: 'I3507', readUrgency: 'now', payload: {} },
    ]), 'I3507');
    // Waking issue item + passive CC on another issue -> scoped to waking issue
    assert.equal(resolveTurnIssueId([
      { kind: 'issue_say', refId: 'I3507', readUrgency: 'now', payload: { text: 'reply' } },
      { kind: 'issue_say', refId: 'I3508', readUrgency: 'next', payload: { text: 'cc', cc: true } },
    ]), 'I3507');
    // Main chat + passive CC on an issue -> null (main chat)
    assert.equal(resolveTurnIssueId([
      { kind: 'input', refId: null, readUrgency: 'now', payload: { text: 'main chat' } },
      { kind: 'issue_say', refId: 'I3507', readUrgency: 'next', payload: { text: 'cc', cc: true } },
    ]), null);
    // Mixed main chat + waking issue -> null
    assert.equal(resolveTurnIssueId([
      { kind: 'input', refId: null, readUrgency: 'now', payload: { text: 'main' } },
      { kind: 'issue_say', refId: 'I3507', readUrgency: 'now', payload: { text: 'issue' } },
    ]), null);
    // Two distinct waking issues -> null
    assert.equal(resolveTurnIssueId([
      { kind: 'issue_say', refId: 'I3507', readUrgency: 'now', payload: {} },
      { kind: 'issue_say', refId: 'I3508', readUrgency: 'now', payload: {} },
    ]), null);
    // Passive CC only -> null
    assert.equal(resolveTurnIssueId([
      { kind: 'issue_say', refId: 'I3507', readUrgency: 'next', payload: { cc: true } },
    ]), null);
  });

  it('tags all live events (status, thinking, tool_start, tool_end, token) with meta.issueId for issue turns and null for main-chat turns', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-live-issue-scope-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath });
    const kClient = new KernelClient(sockPath);
    const liveEvents: LiveEvent[] = [];

    const fakeExec: AgyCliProcessExecutor = async (req) => {
      req.onEvent({ type: 'session', sessionId: 'sess-scope-1' });
      req.onEvent({ type: 'thinking', text: 'Inspecting issue context' });
      req.onEvent({ type: 'tool_start', toolName: 'bash', callId: 'c1', input: { command: 'ls' } });
      req.onEvent({ type: 'tool_end', toolName: 'bash', callId: 'c1', output: 'ok', isError: false });
      req.onEvent({ type: 'result', sessionId: 'sess-scope-1', result: 'done' });
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({ op: 'live.subscribe' });
      kClient.onLive((ev) => liveEvents.push(ev));
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'gemini-4-neon', workDir: tmpDir },
      });

      // 1. Issue turn (agy-cli mode) -> every emitted live event carries the bound meta.issueId
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'issue_say',
          refId: 'I3507',
          payload: { issueId: 'I3507', text: '处理 I3507' },
        },
      });
      const r1 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'agent1', sessionId: 'sc-1',
        settingsPath, agyCliExecutor: fakeExec,
      });
      assert.equal(r1.status, 'completed');
      await new Promise((r) => setTimeout(r, 40));

      const t1Events = liveEvents.filter((e) => e.turnId === r1.turnId);
      assert.ok(t1Events.some((e) => e.kind === 'status' && e.text === 'running'));
      assert.ok(t1Events.some((e) => e.kind === 'thinking'));
      assert.ok(t1Events.some((e) => e.kind === 'tool_start'));
      assert.ok(t1Events.some((e) => e.kind === 'tool_end'));
      assert.ok(t1Events.some((e) => e.kind === 'status' && e.text === 'completed'));
      for (const ev of t1Events) {
        assert.equal(ev.meta?.issueId, 'I3507', `expected issueId=I3507 on ${ev.kind} frame`);
      }

      // 2. Main-chat turn (api mock mode with token streaming) -> every emitted live event carries meta.issueId === null
      await kClient.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'agent1',
          senderId: 'user',
          kind: 'input',
          refId: null,
          payload: { text: '主对话提问' },
        },
      });
      const r2 = await runFixtureTurn({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'agent1', sessionId: 'sc-2',
        runtimeMode: 'api', mockSteps: 1,
      });
      assert.equal(r2.status, 'completed');
      await new Promise((r) => setTimeout(r, 40));

      const t2Events = liveEvents.filter((e) => e.turnId === r2.turnId);
      assert.ok(t2Events.some((e) => e.kind === 'status' && e.text === 'running'));
      assert.ok(t2Events.some((e) => e.kind === 'token'));
      assert.ok(t2Events.some((e) => e.kind === 'status' && e.text === 'completed'));
      for (const ev of t2Events) {
        assert.equal(ev.meta?.issueId, null, `expected issueId=null on main-chat ${ev.kind} frame`);
      }
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('mid-turn ctx compact strips old agySessionId on commit, starts fresh with <compact-handoff>, and wires compactAtTokens threshold notice', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-agy-compact-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 60_000 }), 'utf8');

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath });
    const kClient = new KernelClient(sockPath);

    const seenCalls: Array<{ args: readonly string[]; prompt: string }> = [];
    let turnNum = 0;

    const fakeExec: AgyCliProcessExecutor = async (req) => {
      turnNum += 1;
      const parsedStdin = req.stdin ? (JSON.parse(req.stdin.trim()) as { message?: { content?: string } }) : {};
      seenCalls.push({ args: [...req.args], prompt: parsedStdin.message?.content ?? '' });

      if (turnNum === 1) {
        // Turn 1: fresh session with low inputTokens (20k < 50k threshold)
        req.onEvent({ type: 'session', sessionId: 'sess-old-419k' });
        req.onEvent({ type: 'usage', usage: { inputTokens: 20_000, outputTokens: 1_000 } });
        req.onEvent({ type: 'result', sessionId: 'sess-old-419k', text: 'turn 1 done' });
      } else if (turnNum === 2) {
        // Turn 2: resumed session, hits threshold (45k input + 10k cacheRead = 55k >= 50k)
        req.onEvent({ type: 'session', sessionId: 'sess-old-419k' });
        req.onEvent({ type: 'usage', usage: { inputTokens: 45_000, outputTokens: 2_000, cacheReadTokens: 10_000 } });
        req.onEvent({ type: 'result', sessionId: 'sess-old-419k', text: 'turn 2 done' });
      } else if (turnNum === 3) {
        // Turn 3: resumed session receives <harness-context-threshold>, runs ctx compact mid-turn,
        // and then emits the OLD session id in its final result frame.
        req.onEvent({ type: 'session', sessionId: 'sess-old-419k' });
        await kClient.request({
          op: 'compact.commit',
          compact: {
            actorId: 'agent1',
            turnId: req.env.LEAF_TURN_ID,
            leaseEpoch: Number(req.env.LEAF_LEASE_EPOCH),
            notes: [{ content: 'Handoff summary after 55k compact' }],

          },
        });
        req.onEvent({ type: 'usage', usage: { inputTokens: 60_000, outputTokens: 3_000 } });
        req.onEvent({ type: 'result', sessionId: 'sess-old-419k', text: 'compacted mid-turn' });
      } else {
        // Turn 4: fresh post-compact session with brand new session ID
        req.onEvent({ type: 'session', sessionId: 'sess-fresh-001' });
        req.onEvent({ type: 'usage', usage: { inputTokens: 5_000, outputTokens: 500 } });
        req.onEvent({ type: 'result', sessionId: 'sess-fresh-001', text: 'fresh turn done' });
      }
      return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 10 };
    };

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'gemini-4-neon', workDir: tmpDir },
      });

      const postAndRun = async (idx: number, text: string) => {
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'agent1', senderId: 'user', kind: 'input', payload: { text } },
        });
        return await runTurnLoop({
          dbPath, tracesDir, socketPath: sockPath, actorId: 'agent1', sessionId: `cmp-${idx}`,
          settingsPath, agyCliExecutor: fakeExec,
        });
      };

      const r1 = await postAndRun(1, 'msg 1');
      assert.equal(r1.status, 'completed');
      assert.equal(seenCalls[0]!.args.includes('--resume'), false);
      assert.equal(seenCalls[0]!.prompt.includes('<sys kind="compact_hint"'), false);

      // Turn 2: resumed, prior inputTokens=20k (< 65% of 60k = 39k) -> NO compact hint
      const r2 = await postAndRun(2, 'msg 2');
      assert.equal(r2.status, 'completed');
      assert.ok(seenCalls[1]!.args.includes('--resume'));
      assert.ok(seenCalls[1]!.args.includes('sess-old-419k'));
      assert.equal(seenCalls[1]!.prompt.includes('<sys kind="compact_hint"'), false);

      // Turn 3: resumed, prior inputTokens+cacheRead=55k (>= 90% of 60k = 54k) -> ultra-strong 90% <sys kind="compact_hint"> injected; runs compact mid-turn
      const r3 = await postAndRun(3, 'msg 3');
      assert.equal(r3.status, 'completed');
      assert.ok(seenCalls[2]!.args.includes('--resume'));
      assert.ok(seenCalls[2]!.prompt.includes('<sys kind="compact_hint" level="90%" used="55k" cap="60k"'));
      assert.ok(seenCalls[2]!.prompt.includes('Finish your current atomic step without starting new work and run `ctx compact` now with full evidence fidelity'));
      assert.equal(seenCalls[2]!.prompt.includes('<harness-context-threshold>'), false);
      assert.equal(r3.finalReplyText, 'compacted mid-turn');
      assert.equal(r3.externalSessionId, undefined, 'compacted turn must not return invalidated old externalSessionId');

      // Verify persisted assistant row from Turn 3 omitted old session IDs and marked compactedInTurn
      const roStore = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const msgs = roStore.messages.listByActor('agent1');
        const t3Asst = msgs.find((m) => m.id === 'msg:cmp-3:a1');
        assert.ok(t3Asst, 'turn 3 assistant row should exist');
        assert.equal(t3Asst.meta?.compactedInTurn, true);
        assert.equal(t3Asst.meta?.agySessionId, undefined);
        assert.equal(t3Asst.meta?.externalSessionId, undefined);
        assert.equal(t3Asst.meta?.conversationId, undefined);
      } finally {
        roStore.close();
      }

      // Turn 4: MUST start a fresh session (no --resume), inject <compact-handoff>, and NOT inject compact hint
      const r4 = await postAndRun(4, 'msg 4');
      assert.equal(r4.status, 'completed');
      assert.equal(seenCalls[3]!.args.includes('--resume'), false, 'post-compact turn must NOT --resume old session');
      assert.ok(seenCalls[3]!.prompt.includes('<compact-handoff>'), 'post-compact turn must inject <compact-handoff>');
      assert.ok(seenCalls[3]!.prompt.includes('Handoff summary after 55k compact'));
      assert.equal(seenCalls[3]!.prompt.includes('<sys kind="compact_hint"'), false, 'fresh post-compact turn must not trigger compact hint');
      assert.equal(r4.externalSessionId, 'sess-fresh-001');
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('restores <compact-handoff> + recent post-compact history on runtime switch, isolates compactedInTurn view_entries, and tracks single-step contextTokens without cumulative pollution', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-agy-w11-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 300_000 }), 'utf8');

    const prevAccounts = process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON;
    const prevSeed = process.env.LEAF_DELEGATE_AGY_SEED_HOME;
    delete process.env.LEAF_DELEGATE_AGY_SEED_HOME;
    process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON = JSON.stringify([
      { id: 'slotA', seedHomeDir: tmpDir },
    ]);

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath });
    const kClient = new KernelClient(sockPath);

    const seenCalls: Array<{ args: readonly string[]; prompt: string }> = [];
    let turnNum = 0;

    const fakeExec: AgyCliProcessExecutor = async (req) => {
      turnNum += 1;
      const parsedStdin = req.stdin ? (JSON.parse(req.stdin.trim()) as { message?: { content?: string } }) : {};
      seenCalls.push({ args: [...req.args], prompt: parsedStdin.message?.content ?? '' });

      if (turnNum === 1) {
        // Turn 1: multi-step turn with step_update usage (12k -> 22k -> 35k) and cumulative result usage (397k in, 99k out)
        req.onEvent({ type: 'session', sessionId: 'sess-slotA-1' });
        req.onEvent({ type: 'usage', scope: 'step', usage: { inputTokens: 12_000, outputTokens: 500 } });
        req.onEvent({ type: 'usage', scope: 'step', usage: { inputTokens: 22_000, outputTokens: 800 } });
        req.onEvent({ type: 'usage', scope: 'step', usage: { inputTokens: 35_000, outputTokens: 900 } });
        req.onEvent({ type: 'usage', scope: 'result', usage: { inputTokens: 397_494, outputTokens: 99_548, totalTokens: 497_042 } });
        // Simulate formal `ctx post --to user` delivery so legitimate root turns do not trigger zeroDeliveryGuard folding
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'user', senderId: 'agent1', kind: 'message', payload: { text: 'Wave 1 verified.' } },
        });
        req.onEvent({ type: 'result', sessionId: 'sess-slotA-1', text: 'Completed wave1 verification cleanly' });
      } else if (turnNum === 2) {
        // Turn 2: resumed on same slotA (verifies NO false 300k threshold trigger from 397k cumulative sum)
        req.onEvent({ type: 'session', sessionId: 'sess-slotA-1' });
        req.onEvent({ type: 'usage', scope: 'step', usage: { inputTokens: 42_000, outputTokens: 400 } });
        req.onEvent({ type: 'usage', scope: 'result', usage: { inputTokens: 510_000, outputTokens: 112_000 } });
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'user', senderId: 'agent1', kind: 'message', payload: { text: 'Continuing on slotA.' } },
        });
        req.onEvent({ type: 'result', sessionId: 'sess-slotA-1', text: 'Second turn reply before slot switch' });
      } else if (turnNum === 3) {
        // Turn 3: forced onto slotB while slotA is busy -> must NOT --resume, must inject <compact-handoff> + <session-continuity-recovery>
        req.onEvent({ type: 'session', sessionId: 'sess-slotB-1' });
        req.onEvent({ type: 'usage', scope: 'step', usage: { inputTokens: 18_000, outputTokens: 300 } });
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'user', senderId: 'agent1', kind: 'message', payload: { text: 'Handled on slotB.' } },
        });
        req.onEvent({ type: 'result', sessionId: 'sess-slotB-1', text: 'Recovered seamlessly on slotB' });
      } else {
        // Turn 4: runs ctx compact mid-turn -> view_entries active list must NOT contain stale pre-compact rows after compact note
        req.onEvent({ type: 'session', sessionId: 'sess-slotB-1' });
        await kClient.request({
          op: 'compact.commit',
          compact: {
            actorId: 'agent1',
            turnId: req.env.LEAF_TURN_ID,
            leaseEpoch: Number(req.env.LEAF_LEASE_EPOCH),
            notes: [{ content: 'Post-turn-4 clean compact handoff' }],

          },
        });
        req.onEvent({ type: 'usage', scope: 'result', usage: { inputTokens: 900_000, outputTokens: 250_000 } });
        req.onEvent({ type: 'result', sessionId: 'sess-slotB-1', text: 'Compacted cleanly' });
      }
      return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 10 };
    };

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'gemini-4-neon', workDir: tmpDir },
      });
      // Seed an initial compact handoff before Turn 1
      await kClient.request({
        op: 'compact.commit',
        compact: {
          actorId: 'agent1',
          notes: [{ content: 'Initial Wave 1 handoff context' }],

        },
      });

      const postAndRun = async (idx: number, text: string) => {
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'agent1', senderId: 'user', kind: 'input', payload: { text } },
        });
        return await runTurnLoop({
          dbPath, tracesDir, socketPath: sockPath, actorId: 'agent1', sessionId: `w11-${idx}`,
          settingsPath, agyCliExecutor: fakeExec,
        });
      };

      const r1 = await postAndRun(1, 'Verify wave 1 live');
      assert.equal(r1.status, 'completed');

      // Check Turn 1 persisted metadata: raw usage intact, contextTokens = 35k (single step), view_entries token_count = small per-message estimate
      const ro1 = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const t1Msg = ro1.messages.listByActor('agent1').find((m) => m.id === 'msg:w11-1:a1');
        assert.ok(t1Msg);
        assert.equal(t1Msg.meta?.contextTokens, 35_000);
        assert.equal((t1Msg.meta?.usage as { inputTokens?: number })?.inputTokens, 397_494);
        assert.equal((t1Msg.meta?.usage as { outputTokens?: number })?.outputTokens, 99_548);
        assert.equal(t1Msg.meta?.zeroDeliveryGuard, undefined);
        assert.ok(t1Msg.tokenCount < 100, `expected per-message tokenCount < 100, got ${t1Msg.tokenCount}`);
        const ve1 = ro1.view.entries('agent1', true).find((e) => e.entryId === 'msg:w11-1:a1');
        assert.ok(ve1 && ve1.tokenCount < 100, `view_entries tokenCount must not store cumulative 99548, got ${ve1?.tokenCount}`);
      } finally {
        ro1.close();
      }

      // Turn 2: resumed on slotA; cumulative was 397k >= 300k, BUT single-step contextTokens was 35k < 300k -> NO false compact threshold notice!
      const r2 = await postAndRun(2, 'Continue on same slot');
      assert.equal(r2.status, 'completed');
      assert.ok(seenCalls[1]!.args.includes('--resume'));
      assert.equal(
        seenCalls[1]!.prompt.includes('<harness-context-threshold>'),
        false,
        'cumulative 397k inputTokens across steps must NOT falsely trigger 300k context threshold when single-step contextTokens=35k',
      );

      // Switch configured local runtime from slotA -> slotB so Turn 3 opens a fresh CLI session with continuity recovery
      process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON = JSON.stringify([
        { id: 'slotB', seedHomeDir: tmpDir },
      ]);

      const r3 = await postAndRun(3, 'Handle urgent follow-up after runtime switch');
      assert.equal(r3.status, 'completed');
      assert.equal(seenCalls[2]!.args.includes('--resume'), false, 'runtime switch must open fresh CLI session');
      assert.ok(seenCalls[2]!.prompt.includes('<compact-handoff>'), 'runtime switch must still inject latest <compact-handoff>');
      assert.ok(seenCalls[2]!.prompt.includes('Initial Wave 1 handoff context'));
      assert.ok(seenCalls[2]!.prompt.includes('<session-continuity-recovery>'), 'runtime switch must inject <session-continuity-recovery>');
      assert.ok(seenCalls[2]!.prompt.includes('Execution runtime changed'));
      assert.ok(seenCalls[2]!.prompt.includes('Completed wave1 verification cleanly'), 'runtime switch must restore post-compact conversation history');
      assert.ok(seenCalls[2]!.prompt.includes('id=msg:w11-1:a1'), 'continuity history must expose real message ID for turn 1 reply');
      assert.ok(seenCalls[2]!.prompt.includes('id=msg:w11-2:a1'), 'continuity history must expose real message ID for turn 2 reply');
      assert.ok(seenCalls[2]!.prompt.includes('Second turn reply before slot switch'));

      // Turn 4: runs ctx compact mid-turn -> active view_entries must ONLY contain the new compact note (no stale rows after it!)
      const r4 = await postAndRun(4, 'Run compact now');
      assert.equal(r4.status, 'completed');
      const ro4 = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const activeEntries = ro4.view.entries('agent1', true);
        assert.equal(activeEntries.length, 1, `expected only 1 active compact entry, got ${activeEntries.length}`);
        assert.equal(activeEntries[0]?.entryKind, 'compact');
        assert.ok(activeEntries[0]!.tokenCount < 100);
      } finally {
        ro4.close();
      }
    } finally {
      if (prevAccounts === undefined) delete process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON;
      else process.env.LEAF_DELEGATE_AGY_ACCOUNTS_JSON = prevAccounts;
      if (prevSeed !== undefined) process.env.LEAF_DELEGATE_AGY_SEED_HOME = prevSeed;
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('parses agy 1.5.25 cache_read_tokens into true single-step contextTokens and fires compactAtTokens accurately', async () => {
    // 1. Unit verification against captured agy 1.5.25 stream-json step_update & result frames
    const warmStepParsed = parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: '8542aa7b-bb39-4637-9b91-d2cc0c93ed45',
          step_index: 3,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: '\n',
          duration_seconds: 1.745,
          usage: { input_tokens: 2128, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 7357, total_tokens: 2130 },
        },
      }),
    );
    const warmUsage = warmStepParsed.events.find((e) => e.type === 'usage_updated');
    assert.ok(warmUsage && warmUsage.type === 'usage_updated');
    assert.equal(warmStepParsed.usageScope, 'step');
    assert.equal(warmUsage.usage.inputTokens, 2128);
    assert.equal(warmUsage.usage.cacheReadTokens, 7357);
    assert.equal(warmUsage.usage.contextTokens, 9485);

    const resParsed = parseAgyStreamLine(
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: '8542aa7b-bb39-4637-9b91-d2cc0c93ed45',
          status: 'SUCCESS',
          response: 'OK\n',
          duration_seconds: 4.928,
          num_turns: 1,
          usage: { input_tokens: 11534, output_tokens: 45, thinking_tokens: 0, cache_read_tokens: 7357, total_tokens: 11579 },
        },
      }),
    );
    const resUsage = resParsed.events.find((e) => e.type === 'usage_updated');
    assert.ok(resUsage && resUsage.type === 'usage_updated');
    assert.equal(resParsed.usageScope, 'result');
    assert.equal(resUsage.usage.inputTokens, 11534);
    assert.equal(resUsage.usage.cacheReadTokens, 7357);

    // 2. End-to-end turn loop parsing raw agy 1.5.25 NDJSON lines
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-agy-ctx-tokens-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', compactAtTokens: 300_000 }), 'utf8');

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    const seenPrompts: string[] = [];
    let turnNum = 0;
    const emitRawLines = (lines: unknown[], onEvent: AgyCliExecRequest['onEvent']) => {
      for (const line of lines) {
        const parsed = parseAgyStreamLine(JSON.stringify(line));
        for (const ev of parsed.events) {
          if (ev.type === 'session_opened') onEvent({ type: 'session', sessionId: ev.externalSessionId });
          else if (ev.type === 'usage_updated') onEvent({ type: 'usage', usage: ev.usage, scope: parsed.usageScope });
          else if (ev.type === 'turn_ended') onEvent({ type: 'result', text: ev.finalText });
        }
      }
    };

    const fakeExec: AgyCliProcessExecutor = async (req) => {
      turnNum += 1;
      const parsedStdin = req.stdin ? (JSON.parse(req.stdin.trim()) as { message?: { content?: string } }) : {};
      seenPrompts.push(parsedStdin.message?.content ?? '');

      if (turnNum === 1) {
        // Real captured Turn 1 shape: cold step 1 (9,406 in, 0 cache) -> warm step 3 (2,128 in, 7,357 cache = 9,485 ctx) -> cumulative result (11,534 in, 7,357 cache)
        emitRawLines(
          [
            { event: 'init', conversation_id: 'conv-1525-ctx', init: { model: 'Gemini 4 Carbon (Low)' } },
            {
              event: 'step_update',
              step_update: {
                conversation_id: 'conv-1525-ctx', step_index: 1, state: 'DONE', step_type: 'agent_response',
                usage: { input_tokens: 9406, output_tokens: 43, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 9449 },
              },
            },
            {
              event: 'step_update',
              step_update: {
                conversation_id: 'conv-1525-ctx', step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: '\n',
                usage: { input_tokens: 2128, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 7357, total_tokens: 2130 },
              },
            },
            {
              event: 'result',
              result: {
                conversation_id: 'conv-1525-ctx', status: 'SUCCESS', response: 'OK\n', num_turns: 1,
                usage: { input_tokens: 11534, output_tokens: 45, thinking_tokens: 0, cache_read_tokens: 7357, total_tokens: 11579 },
              },
            },
          ],
          req.onEvent,
        );
      } else if (turnNum === 2) {
        // Turn 2: resumed long session where uncached input_tokens is small (2,831) but cached prompt is 305,000 -> true window 307,831 >= 300,000!
        emitRawLines(
          [
            { event: 'init', conversation_id: 'conv-1525-ctx', init: { model: 'Gemini 4 Carbon (Low)' } },
            {
              event: 'step_update',
              step_update: {
                conversation_id: 'conv-1525-ctx', step_index: 10, state: 'DONE', step_type: 'agent_response', text_delta: '\n',
                usage: { input_tokens: 2831, output_tokens: 120, thinking_tokens: 40, cache_read_tokens: 305000, total_tokens: 2951 },
              },
            },
            {
              event: 'result',
              result: {
                conversation_id: 'conv-1525-ctx', status: 'SUCCESS', response: 'Heavy turn done\n', num_turns: 2,
                usage: { input_tokens: 579520, output_tokens: 4200, thinking_tokens: 800, cache_read_tokens: 1250000, total_tokens: 583720 },
              },
            },
          ],
          req.onEvent,
        );
      } else {
        // Turn 3: resumed after Turn 2 crossed 300K single-step window -> Native CLI emits no weak 100% compact hint
        emitRawLines(
          [
            { event: 'init', conversation_id: 'conv-1525-ctx', init: { model: 'Gemini 4 Carbon (Low)' } },
            {
              event: 'step_update',
              step_update: {
                conversation_id: 'conv-1525-ctx', step_index: 12, state: 'DONE', step_type: 'agent_response',
                usage: { input_tokens: 2255, output_tokens: 3, thinking_tokens: 0, cache_read_tokens: 307000, total_tokens: 2258 },
              },
            },
            {
              event: 'result',
              result: {
                conversation_id: 'conv-1525-ctx', status: 'SUCCESS', response: 'OK3\n', num_turns: 3,
                usage: { input_tokens: 581775, output_tokens: 4203, thinking_tokens: 800, cache_read_tokens: 1557000, total_tokens: 585978 },
              },
            },
          ],
          req.onEvent,
        );
      }
      return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 12 };
    };

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'agent1', kind: 'root', name: 'Master', status: 'idle', model: 'gemini-4-neon', workDir: tmpDir },
      });

      const runTurn = async (idx: number, text: string) => {
        await kClient.request({
          op: 'inbox.post',
          message: { targetActorId: 'agent1', senderId: 'user', kind: 'input', payload: { text } },
        });
        return await runTurnLoop({
          dbPath, tracesDir, socketPath: sockPath, actorId: 'agent1', sessionId: `ctx1525-${idx}`,
          settingsPath, agyCliExecutor: fakeExec,
        });
      };

      const r1 = await runTurn(1, 'turn 1');
      assert.equal(r1.status, 'completed');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const m1 = ro.messages.listByActor('agent1').find((m) => m.id === 'msg:ctx1525-1:a1');
        assert.ok(m1);
        assert.equal(m1.meta?.contextTokens, 9485, 'single-step contextTokens must equal input_tokens (2128) + cache_read_tokens (7357), not uncached-only 2128 or cumulative 11534');
        assert.equal(m1.meta?.inputTokens, 11534);
        assert.equal(m1.meta?.cacheReadTokens, 7357);
      } finally {
        ro.close();
      }

      // Turn 2: Turn 1 contextTokens was 9,485 < 300,000 -> NO compact notice yet
      const r2 = await runTurn(2, 'turn 2');
      assert.equal(r2.status, 'completed');
      assert.equal(seenPrompts[1]!.includes('<harness-context-threshold>'), false);

      const ro2 = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const m2 = ro2.messages.listByActor('agent1').find((m) => m.id === 'msg:ctx1525-2:a1');
        assert.ok(m2);
        assert.equal(m2.meta?.contextTokens, 307_831, 'single-step contextTokens must equal 2,831 + 305,000, not 2,831 uncached delta or 579,520 cumulative');
        // Turn 2 cumulative cacheReadTokens=1,250,000 minus Turn 1 baseline=7,357 -> per-turn delta=1,242,643, watermark=1,250,000
        assert.equal(m2.meta?.cacheReadTokens, 1_242_643);
        assert.equal((m2.meta?.sessionCumulativeUsage as { cacheReadTokens?: number } | undefined)?.cacheReadTokens, 1_250_000);
      } finally {
        ro2.close();
      }

      // A driver without steer gets its highest missed notice on the next natural resume.
      const r3 = await runTurn(3, 'turn 3');
      assert.equal(r3.status, 'completed');
      assert.ok(seenPrompts[2]!.includes('<sys kind="compact_hint" level="90%" used="308k" cap="300k"'));
      assert.doesNotMatch(seenPrompts[2]!, /hard_limit|level="100%"/);
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('executes native turns via @leaf/harness HarnessDriverRegistry (MockHarnessDriver & AgyStreamJsonDriver) preserving contextTokens & thinkingTokens', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-harness-native-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    const mockBin = path.join(tmpDir, 'mock-agy-harness.mjs');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');
    fs.writeFileSync(
      mockBin,
      [
        '#!/usr/bin/env node',
        'import readline from "node:readline";',
        'const rl = readline.createInterface({ input: process.stdin });',
        'for await (const line of rl) {',
        '  if (!line.trim()) continue;',
        '  console.log(JSON.stringify({ event: "init", conversation_id: "harness-agy-001", init: { model: "gemini-4-neon" } }));',
        '  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "harness-agy-001", step_index: 1, state: "DONE", step_type: "agent_response", usage: { input_tokens: 1500, output_tokens: 60, thinking_tokens: 42, cache_read_tokens: 6000, cache_write_tokens: 500 } } }));',
        '  console.log(JSON.stringify({ event: "result", result: { conversation_id: "harness-agy-001", status: "SUCCESS", response: "harness-driver-ok", usage: { input_tokens: 4000, output_tokens: 120, thinking_tokens: 42, cache_read_tokens: 6000, cache_write_tokens: 500 } } }));',
        '  break;',
        '}',
      ].join('\n'),
      { mode: 0o755 },
    );

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-harness', kind: 'root', name: 'HarnessProj', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-harness', senderId: 'user', kind: 'user', payload: { text: 'Run via AgyStreamJsonDriver' } },
      });

      const registry = createHarnessDriverRegistry({ agy: { bin: mockBin } });
      const r1 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-harness', sessionId: 'h-agy-1',
        settingsPath, harnessRegistry: registry, harnessDriverId: 'agy-stream-json',
      });
      assert.equal(r1.status, 'completed');
      assert.equal(r1.externalSessionId, 'harness-agy-001');
      assert.equal(r1.finalReplyText, 'harness-driver-ok');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const m1 = ro.messages.listByActor('proj-harness').find((m) => m.id === 'msg:h-agy-1:a1');
        assert.ok(m1);
        assert.equal(m1.meta?.contextTokens, 8000, 'single-step contextTokens must equal 1500 + 6000 + 500');
        assert.equal(m1.meta?.inputTokens, 4000);
        assert.equal(m1.meta?.outputTokens, 120);
        assert.equal(m1.meta?.thinkingTokens, 42);
        assert.equal(m1.meta?.cacheReadTokens, 6000);
        assert.equal(m1.meta?.cacheWriteTokens, 500);
      } finally {
        ro.close();
      }

      // Also verify MockHarnessDriver via harnessDriverId: 'mock'
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-harness', senderId: 'user', kind: 'user', payload: { text: 'Run via MockHarnessDriver' } },
      });
      const mockRegistry = createHarnessDriverRegistry({
        mock: { scripts: [{ text: 'mock-harness-reply', usage: { inputTokens: 100, outputTokens: 25, thinkingTokens: 10, cacheReadTokens: 200, cacheWriteTokens: 50, contextTokens: 350 } }] },
      });
      const r2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-harness', sessionId: 'h-mock-2',
        settingsPath, harnessRegistry: mockRegistry, harnessDriverId: 'mock',
      });
      assert.equal(r2.status, 'completed');
      assert.equal(r2.finalReplyText, 'mock-harness-reply');
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('shares CLI capacity between native and delegate turns with a dedicated root overflow slot', async t => {
    const tmp = makeTempDir('leaf-cli-capacity-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir);
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath, idleSweepIntervalMs: 0 });
    const client = new KernelClient(socketPath);
    t.after(async () => {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });
    await server.start();
    await client.connect();
    fs.writeFileSync(path.join(tmp, 'settings.json'), JSON.stringify({
      rootRuntime: 'agy-cli', cliMaxConcurrent: { 'cli-antigravity': 1, 'cli-codex': 1 },
    }));
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const calls: string[] = [];
    const run = (actorId: string, suffix = '') => runFixtureTurn({
      dbPath, tracesDir, socketPath, actorId, sessionId: 'session-' + actorId + suffix, env: { HOME: tmp },
      agyCliExecutor: async req => {
        started.resolve();
        await finish.promise;
        req.onEvent({ type: 'result', sessionId: 'native', result: 'ok' });
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      delegateExecutor: { async runDelegate(req) {
        calls.push(req.provider);
        return { exitCode: 0, text: 'ok', stderr: '' };
      } },
    });
    for (const [id, kind, model] of [['root', 'root', 'agy/gemini-4-neon'], ['same', 'worker', 'delegate:agy'], ['other', 'worker', 'delegate:oar-codex/gpt-5']]) {
      await client.request({ op: 'actor.upsert', actor: { id, kind, model, name: id, workDir: tmp, status: 'idle' } });
      await client.request({
        op: 'inbox.post', message: { targetActorId: id, senderId: 'user', kind: 'user', payload: { text: 'start' } },
      });
    }
    const root = run('root');
    try {
      await Promise.race([started.promise, root.then(r => assert.fail(r.reason ?? r.status))]);
      const same = await run('same');
      assert.equal(same.status, 'completed', same.reason);
      assert.equal(same.drainedInboxSeqs.length, 1);
      const other = await run('other');
      assert.equal(other.status, 'completed', other.reason);
      assert.equal(calls.length, 2);
    } finally {
      finish.resolve();
      await root;
    }
    await client.request({
      op: 'inbox.post', message: { targetActorId: 'same', senderId: 'user', kind: 'user', payload: { text: 'retry' } },
    });
    const retry = await run('same', '-retry');
    assert.equal(retry.status, 'completed', retry.reason);
    assert.equal(calls.length, 3);
  });

  for (const limit of [1, 2]) {
    it(`reserves one root turn when delegates fill the desktop CLI limit of ${limit}`, async t => {
      const tmp = makeTempDir('leaf-cli-root-');
      const dbPath = path.join(tmp, 'state.db');
      const tracesDir = path.join(tmp, 'traces');
      const socketPath = path.join(tmp, 'kernel.sock');
      fs.mkdirSync(tracesDir);
      fs.writeFileSync(path.join(tmp, 'settings.json'), JSON.stringify({
        rootRuntime: 'agy-cli', cliMaxConcurrent: { 'cli-antigravity': limit },
      }));
      const db = openKernelDb(dbPath);
      const server = new KernelServer(db, { socketPath, idleSweepIntervalMs: 0 });
      const client = new KernelClient(socketPath);
      t.after(async () => {
        await client.close();
        await server.close();
        db.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      });
      await server.start();
      await client.connect();
      const leases = RuntimeCapacity.forCli(path.join(tmp, 'settings.json'));
      const finish = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      let active = 0;
      const run = async (actorId: string, kind: 'root' | 'worker') => {
        const model = kind === 'root' ? 'agy/gemini-4-neon' : 'delegate:agy';
        await client.request({ op: 'actor.upsert', actor: { id: actorId, kind, model, name: actorId, workDir: tmp, status: 'idle' } });
        await client.request({
          op: 'inbox.post', message: { targetActorId: actorId, senderId: 'user', kind: 'user', payload: { text: 'start' } },
        });
        return runTurnLoop({
          dbPath, tracesDir, socketPath, actorId, sessionId: 'session-' + actorId, env: { HOME: tmp },
          delegateExecutor: { async runDelegate() {
            assert.notEqual(actorId, 'extra', 'a worker cannot take the root slot');
            if (++active === limit) started.resolve();
            await finish.promise;
            return { exitCode: 0, text: 'ok', stderr: '' };
          } },
          agyCliExecutor: async req => {
            assert.ok(leases.cliFull('cli-antigravity', limit + 1), 'root must hold a shared CLI lease');
            req.onEvent({ type: 'result', sessionId: 'native', result: 'ok' });
            return { exitCode: 0, stdout: '', stderr: '' };
          },
        });
      };
      const workers = Array.from({ length: limit }, (_, i) => run('worker-' + i, 'worker'));
      try {
        await Promise.race([started.promise, ...workers.map(p => p.then(r => assert.fail(r.reason ?? r.status)))]);
        const queued = await run('extra', 'worker');
        assert.equal(queued.status, 'busy');
        assert.equal(queued.reason, 'runtime_at_capacity');
        assert.deepEqual(queued.drainedInboxSeqs, []);
        const root = await run('agent1', 'root');
        assert.equal(root.status, 'completed', root.reason);
        assert.equal(root.drainedInboxSeqs.length, 1);
        assert.equal(leases.cliFull('cli-antigravity', limit + 1), false);
        assert.equal(leases.cliFull('cli-antigravity', limit), true);
      } finally {
        finish.resolve();
        await Promise.all(workers);
      }
    });
  }

  it('blocks queued native and delegated CLI turns after revocation, without draining input or launching', async t => {
    const tmp = makeTempDir('leaf-cli-revoked-');
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const socketPath = path.join(tmp, 'kernel.sock');
    fs.mkdirSync(tracesDir);
    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath, idleSweepIntervalMs: 0 });
    const client = new KernelClient(socketPath);
    t.after(async () => {
      await client.close();
      await server.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });
    await server.start();
    await client.connect();
    let launches = 0;
    const save = (codingCliIds: string[]) => fs.writeFileSync(path.join(tmp, 'settings.json'), JSON.stringify({
      rootRuntime: 'agy-cli', 'desktop.imports': { codingCliIds },
    }));
    const run = (actorId: string) => runTurnLoop({
      dbPath, tracesDir, socketPath, actorId, sessionId: 'session-' + actorId, env: { HOME: tmp },
      agyCliExecutor: async req => {
        launches++;
        req.onEvent({ type: 'result', sessionId: 'native', result: 'ok' });
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      delegateExecutor: { runDelegate: async () => { launches++; throw new Error('unexpected delegate'); } },
    });
    save(['cli-antigravity', 'cli-codex']);
    for (const [id, kind, model] of [['root', 'root', 'agy/gemini-4-neon'], ['w', 'worker', 'delegate:oar-codex/gpt-5']]) {
      await client.request({
        op: 'actor.upsert', actor: { id, kind, model, name: id, workDir: tmp, status: 'idle' },
      });
      await client.request({
        op: 'inbox.post', message: { targetActorId: id, senderId: 'user', kind: 'user', payload: { text: 'start' } },
      });
    }
    save(['cli-antigravity']);
    const denied = await run('w');
    assert.equal(denied.status, 'blocked', denied.reason);
    assert.match(denied.reason!, /cli_not_authorized.*cli-codex.*设置/);
    assert.deepEqual(denied.drainedInboxSeqs, []);
    save([]);
    const native = await run('root');
    assert.equal(native.status, 'blocked', native.reason);
    assert.match(native.reason!, /cli_not_authorized.*cli-antigravity/);
    assert.deepEqual(native.drainedInboxSeqs, []);
    assert.equal(launches, 0);
    assert.deepEqual(db.raw.prepare('SELECT status, failure_reason FROM turn_attempts ORDER BY actor_id').all()
      .map(row => [row.status, row.failure_reason]), [
      ['released', 'cli_not_authorized:agy'],
      ['released', 'cli_not_authorized:codex'],
    ]);
    save(['cli-antigravity']);
    const allowed = await run('root');
    assert.equal(allowed.status, 'completed', allowed.reason);
    assert.equal(launches, 1);
  });

  it('does not leak budget reservations when reserveBudget() throws or post-reserve setup fails', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-budget-leak-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-leak', kind: 'root', name: 'LeakProj', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-leak', senderId: 'user', kind: 'user', payload: { text: 'trigger reserveBudget error' } },
      });

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const actor = ro.actors.get('proj-leak')!;
        const peekedInbox = ro.inbox.peek('proj-leak');
        const env = { LEAF_DELEGATE_AGY_SEED_HOME: tmpDir };

        kdb.raw.prepare(`INSERT INTO messages_meta(id,actor_id,role,kind,cost_cents,created_at)
          VALUES ('charge', 'proj-leak', 'assistant', 'delegate', 10, ?)`).run(Date.now());
        const settingsPath = path.join(tmpDir, 'settings.json');
        fs.writeFileSync(settingsPath, JSON.stringify({ dailyBudgetCents: 10 }));
        // 1. reserveBudget throws -> releaseBudget must NOT be called
        const failingClient = new BoundaryClient(sockPath);
        let releaseBudgetCalls = 0;
        failingClient.reserveBudget = async () => { throw new Error('simulated_reserve_budget_ipc_error'); };
        failingClient.releaseBudget = async () => { releaseBudgetCalls += 1; return { ok: true, releasedCents: 0 }; };

        try {
          for (const delegate of [false, true]) {
            const run = delegate ? runDelegateTurn : runAgyCliTurn;
            const params = {
              peekedInbox, store: ro, client: failingClient, tracesDir, settingsPath, env,
              sessionId: 'leak-s1', turnId: 'leak-t1', reserveCents: 100, committedSeq: 0, sealedCalls: 0,
              readTraceBodies: {}, turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
              live: new LiveEventPublisher(failingClient, actor.id, 'leak-t1'),
            };
            // Non-subscription drivers must hit the workspace budget gate before reserving.
            const result = await run({
              ...params,
              actor: delegate ? { ...actor, kind: 'worker', model: 'delegate:mock' } : { ...actor, model: 'mock/v1' },
            });
            assert.equal(result.status, 'blocked');
            assert.equal(result.workspaceBudgetBlocked, true);
            assert.match(result.reason!, /每日 API 预算上限/);
            assert.deepEqual(result.drainedInboxSeqs, []);

            // Both agy paths use a subscription and still reach the per-actor reservation.
            await assert.rejects(
              () => run({ ...params, actor: delegate ? { ...actor, kind: 'worker', model: 'delegate:agy' } : actor }),
              /simulated_reserve_budget_ipc_error/,
            );
          }
        } finally {
          failingClient.close();
        }
        assert.equal(releaseBudgetCalls, 0, 'releaseBudget must not be called when reserveBudget never succeeded');

        // 2. Post-reserveBudget error (requireSandboxedDelegate failure) -> budget MUST be released
        const delegateActor = { ...actor, id: 'w-leak', kind: 'worker' as const, model: 'delegate:agy' };
        const postReserveClient = new BoundaryClient(sockPath);
        let releasedReservationId: string | null = null;
        postReserveClient.reserveBudget = async (reservationId) => ({ ok: true, reservationId, reservedCents: 1, remainingCents: null });
        postReserveClient.releaseBudget = async (id: string) => { releasedReservationId = id; return { ok: true, releasedCents: 1 }; };

        try {
          const failRes = await runDelegateTurn({
            actor: delegateActor, peekedInbox, store: ro, client: postReserveClient, tracesDir,
            sessionId: 'leak-s2', turnId: 'leak-t2', reserveCents: 100, committedSeq: 0, sealedCalls: 0,
            readTraceBodies: {}, turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
            env, requireSandboxedDelegate: true,
          });
          assert.equal(failRes.status, 'failed');
        } finally {
          postReserveClient.close();
        }
        assert.equal(releasedReservationId, 'leak-s2:delegate:1', 'budget reservation must be released');
      } finally {
        ro.close();
      }
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('recovers from session-not-found -32002 open error, skips provisional text_delta duplicates, and avoids hanging when unsandboxed delegate prompt returns ok:false', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-p1-5-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, idleSweepIntervalMs: 0 });
    const kClient = new KernelClient(sockPath);

    try {
      await server.start();
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'proj-open-rec', kind: 'root', name: 'OpenRec', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir },
      });
      // Seed prior assistant message with stale sessionId so next turn attempts resume
      await kClient.request({
        op: 'boundary.commit',
        boundary: {
          actorId: 'proj-open-rec',
          idempotencyKey: 'seed-open-rec',
          expectedSyncSeq: 1,
          actualCostCents: 0,
          actorStatus: 'idle',
          messages: [{ id: 'msg:seed:a1', role: 'assistant', kind: 'assistant', summary: 'prior', tokenCount: 5, meta: { agySessionId: 'stale-open-sid' } }],
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-open-rec', senderId: 'user', kind: 'user', payload: { text: 'continue please' } },
      });

      const openCalls: Array<string | undefined> = [];
      const recRegistry = createHarnessDriverRegistry({ includeBuiltins: false });
      recRegistry.register(
        {
          id: 'fake-resumable',
          transport: 'in-process',
          continuationKey: 'agy',
          probe: async () => ({ driverId: 'fake-resumable', transport: 'in-process', available: true }),
          capabilities: () => ({
            transport: 'in-process', supportsResume: true, supportsFork: false, supportsSteer: 'none',
            supportsInteractiveApprovals: false, supportsUserQuestions: false, supportsArtifacts: false,
            attribution: 'none', queue: { durable: false }, refusedOptions: {},
          }),
          async open(opts) {
            openCalls.push(opts.sessionId);
            if (opts.sessionId === 'stale-open-sid') {
              const err = new Error('Session not found: stale-open-sid') as Error & { rpcCode: number };
              err.rpcCode = -32002;
              throw err;
            }
            const observers = new Set<(rec: import('../../harness/src/index.ts').RawRecord) => void>();
            let seq = 0;
            return {
              driverId: 'fake-resumable',
              externalSessionId: 'fresh-open-sid',
              capabilities: {
                transport: 'in-process', supportsResume: true, supportsFork: false, supportsSteer: 'none',
                supportsInteractiveApprovals: false, supportsUserQuestions: false, supportsArtifacts: false,
                attribution: 'none', queue: { durable: false }, refusedOptions: {},
              },
              async prompt(input) {
                const emit = (events: import('../../harness/src/index.ts').RuntimeEventBody[]) => {
                  const r = { kind: 'frame' as const, sessionId: 'fresh-open-sid', agentPath: [], seq: ++seq, receivedAt: Date.now(), frameType: 'stub/session_update', native: null, events };
                  for (const o of observers) o(r);
                };
                queueMicrotask(() => {
                  // Provisional notice followed by downgraded text + real text must NOT duplicate notice!
                  emit([{ type: 'text_delta', text: '⚠ transient notice', provisional: true }]);
                  emit([{ type: 'text_delta', text: '⚠ transient notice' }, { type: 'text_delta', text: ' recovered-ok' }]);
                  emit([{ type: 'turn_ended', outcome: 'completed' }]);
                });
                return { ok: true, requestId: input.inputId };
              },
              async queue(input) { return { ok: false, code: 'unsupported', message: 'no', requestId: input.inputId }; },
              async abort() { return { ok: true, requestId: 'a' }; },
              setInteractionHandler() {},
              subscribeRaw(obs) { observers.add(obs); return () => observers.delete(obs); },
              records: () => [],
              async dispose() {},
            };
          },
        },
        { aliases: ['agy'] },
      );

      const r1 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-open-rec', sessionId: 'open-rec-1',
        settingsPath, harnessRegistry: recRegistry, harnessDriverId: 'fake-resumable',
      });
      assert.equal(r1.status, 'completed');
      assert.deepEqual(openCalls, ['stale-open-sid', undefined], 'must retry cleanly with fresh session after -32002 open error');
      assert.equal(r1.externalSessionId, 'fresh-open-sid');
      assert.equal(r1.finalReplyText, '⚠ transient notice recovered-ok', 'provisional text_delta must not be duplicated');

      // Also verify unsandboxed delegate fallback handles sess.prompt() -> { ok: false } without hanging
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'w-prompt-reject', kind: 'worker', name: 'RejectWorker', status: 'idle', model: 'delegate:rejectdrv', workDir: tmpDir },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-prompt-reject', senderId: 'user', kind: 'user', payload: { text: 'reject me' } },
      });
      const rejectReg = createHarnessDriverRegistry({ includeBuiltins: false });
      rejectReg.register({
        id: 'rejectdrv',
        transport: 'in-process',
        continuationKey: 'rejectdrv',
        probe: async () => ({ driverId: 'rejectdrv', transport: 'in-process', available: true }),
        capabilities: () => ({
          transport: 'in-process', supportsResume: false, supportsFork: false, supportsSteer: 'none',
          supportsInteractiveApprovals: false, supportsUserQuestions: false, supportsArtifacts: false,
          attribution: 'none', queue: { durable: false }, refusedOptions: {},
        }),
        async open() {
          return {
            driverId: 'rejectdrv',
            externalSessionId: null,
            capabilities: {
              transport: 'in-process', supportsResume: false, supportsFork: false, supportsSteer: 'none',
              supportsInteractiveApprovals: false, supportsUserQuestions: false, supportsArtifacts: false,
              attribution: 'none', queue: { durable: false }, refusedOptions: {},
            },
            async prompt(input) {
              return { ok: false, code: 'invalid', message: 'slash command withheld', requestId: input.inputId };
            },
            async queue(input) { return { ok: false, code: 'unsupported', message: 'no', requestId: input.inputId }; },
            async abort() { return { ok: true, requestId: 'a' }; },
            setInteractionHandler() {},
            subscribeRaw() { return () => {}; },
            records: () => [],
            async dispose() {},
          };
        },
      });
      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      const bClient = new BoundaryClient(sockPath);
      try {
        await bClient.connect();
        const acqRej = await bClient.acquireTurn('w-prompt-reject', 'rej-t1');
        const wActor = ro.actors.get('w-prompt-reject')!;
        const wInbox = ro.inbox.peek('w-prompt-reject');
        const delRes = await runDelegateTurn({
          actor: wActor, peekedInbox: wInbox, store: ro, client: bClient, tracesDir,
          sessionId: 'rej-s1', turnId: 'rej-t1', leaseEpoch: acqRej.ok ? acqRej.leaseEpoch : undefined, reserveCents: 100, committedSeq: 0, sealedCalls: 0,
          readTraceBodies: {}, turnAbort: new AbortController(), getInterrupted: () => ({ interrupted: false }),
          harnessRegistry: rejectReg,
        });
        assert.equal(delRes.status, 'failed');
        assert.ok(delRes.finalReplyText?.includes('slash command withheld'));
      } finally {
        bClient.close();
        ro.close();
      }
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('agy stability, error classification, streaming fixes, watchdog & default user-input interrupt', () => {
  it('classifies structured RPC errors with strict priority 30>20>10>0, 403 gate, and declarative rules', () => {
    // HTTP 400 with account-revoked text must NOT trigger account_fatal
    const c400 = classifySlotFailure({
      text: '{"error":{"code":400,"details":[{"reason":"ACCOUNT_REVOKED"}]}}',
    });
    assert.notEqual(c400.outcome, 'account_fatal');

    // HTTP 403 generic account revoked -> account_fatal
    const c403 = classifySlotFailure({
      text: '{"error":{"code":403,"message":"Account access revoked","details":[{"reason":"ACCOUNT_REVOKED"}]}}',
    });
    assert.equal(c403.outcome, 'account_fatal');
    assert.equal(c403.httpStatus, 403);

    // Declarative rule maps geo/region block (even with HTTP 403) -> proxy_error, NEVER account_fatal
    const customRules = [
      { priority: 30, outcome: 'account_fatal' as const, requireHttpStatus: 403, rpcReasons: ['POLICY_BLOCKED'] },
      { priority: 25, outcome: 'proxy_error' as const, rpcReasons: ['REGION_BLOCKED'] },
    ];
    const cGeo = classifySlotFailure({
      text: '{"error":{"code":403,"details":[{"reason":"REGION_BLOCKED"}]}}',
      rules: customRules,
    });
    assert.equal(cGeo.outcome, 'proxy_error');
    assert.equal(cGeo.errorCode, 'REGION_BLOCKED');

    // Flat top-level details[] + RetryInfo.retryDelay + human "resets in 2m 10s"
    const c429 = classifySlotFailure({
      text: '{"code":429,"details":[{"retryDelay":"45s"}]}',
    });
    assert.equal(c429.outcome, 'rate_limit');
    assert.equal(c429.retryAfterMs, 60_000); // 45s + 15s safety margin

    const cResets = classifySlotFailure({
      text: 'HTTP 429 quota exceeded, resets in 2m 10s',
    });
    assert.equal(cResets.outcome, 'rate_limit');
    assert.equal(cResets.retryAfterMs, 145_000); // 130s + 15s margin
  });

  it('syncs refreshed seed credentials into existing actor HOME via SHA-256 atomic rename under cross-process lock', async () => {
    const dir = makeTempDir('leaf-cred-sync-');
    try {
      const seedDir = path.join(dir, 'seed');
      const actorHome = path.join(dir, 'actor-home');
      const dbPath = path.join(dir, 'state.db');
      fs.mkdirSync(path.join(seedDir, '.config', 'provider'), { recursive: true });
      fs.mkdirSync(path.join(actorHome, '.config', 'provider'), { recursive: true });

      const relPath = path.join('.config', 'provider', 'token.json');
      fs.writeFileSync(path.join(seedDir, relPath), '{"token":"v1"}');
      fs.writeFileSync(path.join(actorHome, relPath), '{"token":"old"}');

      // Default (no credentialSyncPaths / env) is a strict no-op
      const resNoop = syncSlotCredentialsToActorHome(seedDir, actorHome, { env: {} });
      assert.equal(resNoop.updatedFiles.length, 0);
      assert.equal(fs.readFileSync(path.join(actorHome, relPath), 'utf8'), '{"token":"old"}');

      const res1 = await withSlotCredentialLock(dbPath, 'slot1', () =>
        syncSlotCredentialsToActorHome(seedDir, actorHome, { credentialSyncPaths: [relPath], env: {} }),
      );
      assert.equal(res1.updatedFiles.length, 1);
      assert.equal(fs.readFileSync(path.join(actorHome, relPath), 'utf8'), '{"token":"v1"}');

      // Second sync with identical SHA-256 is a zero-write no-op
      const res2 = syncSlotCredentialsToActorHome(seedDir, actorHome, { credentialSyncPaths: [relPath], env: {} });
      assert.equal(res2.updatedFiles.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses agy step_update thinking/tool/text_delta via @leaf/harness parseAgyStreamLine and forwards text_delta/tool_stdout to live', () => {
    const evInit = parseAgyStreamLine(JSON.stringify({ event: 'init', session_id: 's-123' })).events;
    assert.equal(evInit[0]?.type, 'session_opened');

    const evToolStart = parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command', call_id: 'c1', tool_info: { parameters: { CommandLine: 'ls -la' } } },
      }),
    ).events;
    assert.equal(evToolStart[0]?.type, 'tool_started');

    const evToolEnd = parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: { step_type: 'tool', state: 'DONE', tool_name: 'run_command', call_id: 'c1', tool_info: { output: 'ok' } },
      }),
    ).events;
    assert.equal(evToolEnd[0]?.type, 'tool_ended');

    const evThinking = parseAgyStreamLine(
      JSON.stringify({
        event: 'step_update',
        step_update: { step_type: 'thinking', text_delta: 'checking files' },
      }),
    ).events;
    assert.equal(evThinking[0]?.type, 'thinking_delta');

    // forwardDelegateEventToLive forwards text_delta and tool_stdout (Bug #4 fix)
    const deltas: Array<{ kind: string; text: string }> = [];
    const emitted: Array<Record<string, unknown>> = [];
    const mockLive = {
      emit: (e: Record<string, unknown>) => emitted.push(e),
      emitDelta: (kind: string, text: string) => deltas.push({ kind, text }),
    };
    forwardDelegateEventToLive({ type: 'text_delta', text: 'hello ', ts: 1 }, mockLive);
    forwardDelegateEventToLive({ type: 'tool_stdout', text: 'line1\n', ts: 2 }, mockLive);
    assert.deepEqual(deltas, [
      { kind: 'token', text: 'hello ' },
      { kind: 'tool_stdout', text: 'line1\n' },
    ]);

    // Claude-style assistant tool_use (with id) + user tool_result match cleanly
    const assistantEvs = parseAgyStreamLine(
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_123', name: 'Bash', input: { command: 'ls' } }] } }),
    ).events;
    const userResEvs = parseAgyStreamLine(
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_123', content: 'ok' }] } }),
    ).events;
    const tracker = createActiveToolKeyTracker();
    const active = new Set<string>();
    const hooks = {
      onStart: (n: string, id?: string) => active.add(tracker.start(n, id)),
      onEnd: (n?: string, id?: string) => { const k = tracker.end(n, id); if (k) active.delete(k); },
    };
    for (const ev of assistantEvs) forwardDelegateEventToLive(ev, undefined, undefined, undefined, hooks);
    assert.equal(active.size, 1);
    for (const ev of userResEvs) forwardDelegateEventToLive(ev, undefined, undefined, undefined, hooks);
    assert.equal(active.size, 0, 'Claude-style assistant tool_use + user tool_result must balance active tools to 0');

    // Two-way reconcileKernelAccountFatal promotes generic HTTP 403 revoked/disabled & declarative rules,
    // and downgrades proxy/geo errors
    const rules = [
      { priority: 30, outcome: 'account_fatal' as const, requireHttpStatus: 403, rpcReasons: ['CUSTOM_POLICY_BAN'] },
      { priority: 25, outcome: 'proxy_error' as const, rpcReasons: ['GEO_UNSUPPORTED'] },
    ];
    const promotedGeneric = reconcileKernelAccountFatal({
      existing: null, exitCode: 1, timedOut: false, text: '', stderr: 'HTTP 403 account has been disabled',
    });
    assert.equal(promotedGeneric?.httpStatus, 403);
    const promotedRule = reconcileKernelAccountFatal({
      existing: null, exitCode: 1, timedOut: false, text: '', stderr: 'HTTP 403 CUSTOM_POLICY_BAN', rules,
    });
    assert.equal(promotedRule?.errorCode, 'CUSTOM_POLICY_BAN');
    const downgradedGeo = reconcileKernelAccountFatal({
      existing: { reason: 'HTTP 403 GEO_UNSUPPORTED', errorCode: 'GEO_UNSUPPORTED', httpStatus: 403 },
      exitCode: 1, timedOut: false, text: '', stderr: 'HTTP 403 GEO_UNSUPPORTED', rules,
    });
    assert.equal(downgradedGeo, null);
  });

  it('classifies 429 rate-limit backoff reasons distinctly from actor failures (Bug #3)', () => {
    assert.equal(isRateLimitBackoffReason('rate_limited_429'), true);
    assert.equal(isRateLimitBackoffReason('agy_cli_rate_limited_429'), true);
    assert.equal(isRateLimitBackoffReason('delegate_rate_limited_429:agy'), true);
    assert.equal(isRateLimitBackoffReason('http_400_invalid_request'), false);
  });

  it('triggers dual-layer watchdog on idle no-output while respecting active-tool grace', async () => {
    const fired: string[] = [];
    const wd = createTurnWatchdog(
      { setupTimeoutMs: 500, idleNoOutputTimeoutMs: 120, activeToolGraceMs: 600, hardTurnTimeoutMs: 2_000, cancelGraceMs: 100 },
      (reason) => fired.push(reason),
      { checkIntervalMs: 25 },
    );
    try {
      // With an active tool, 220ms (> 120ms idle) must NOT time out
      wd.onToolStart('call-1');
      await new Promise((r) => setTimeout(r, 220));
      assert.equal(fired.length, 0);

      // Once tool ends, idle timeout (120ms) fires
      wd.onToolEnd('call-1');
      await new Promise((r) => setTimeout(r, 220));
      assert.equal(fired[0], 'turn_timeout:no_output');
    } finally {
      wd.dispose();
    }
  });

  it('default user-input interrupt waits for active tool step boundary, preserves --resume session, avoids slot cooldown, and immediately serves next message', async () => {
    const dir = makeTempDir('leaf-user-interrupt-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ rootRuntime: 'agy-cli' }));
    const env: NodeJS.ProcessEnv = {
      LEAF_MODE: 'server',
      LEAF_USER_INTERRUPT_STEP_GRACE_MS: '5000',
      LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([{ id: 'slot1', maxConcurrency: 2, weight: 50 }]),
    };

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, env });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'proj-int', kind: 'root', name: 'ProjInt', status: 'idle', model: 'google/gemini-2.5-pro', workDir: dir, budgetCents: 1000 },
      });
      await admin.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-int', senderId: 'user', kind: 'user', readUrgency: 'now', payload: { text: 'Start long task' } },
      });

      let abortedBeforeToolEnd = false;
      let abortedAfterToolEnd = false;
      let finishToolStep!: () => void;
      let toolStartedResolve!: () => void;
      const toolStarted = new Promise<void>((r) => { toolStartedResolve = r; });

      const executorTurn1: AgyCliProcessExecutor = async (req) => {
        req.onEvent({ type: 'session', sessionId: 'agy-sess-keep-42', ts: Date.now() });
        req.onEvent({ type: 'tool_start', toolName: 'run_command', callId: 'c-step-1', input: { CommandLine: 'npm test' }, ts: Date.now() });
        toolStartedResolve();

        await new Promise<void>((resolve) => {
          finishToolStep = () => {
            abortedBeforeToolEnd = Boolean(req.signal?.aborted);
            req.onEvent({ type: 'tool_end', toolName: 'run_command', callId: 'c-step-1', output: 'ok', isError: false, ts: Date.now() });
            resolve();
          };
          req.signal?.addEventListener('abort', () => {
            abortedAfterToolEnd = true;
            resolve();
          }, { once: true });
        });

        // Give abort handler microtask a tick after tool_end
        await new Promise((r) => setTimeout(r, 40));
        abortedAfterToolEnd = Boolean(req.signal?.aborted);
        return { exitCode: null, signal: 'SIGTERM', timedOut: false, aborted: abortedAfterToolEnd, stderr: '', durationMs: 80 };
      };

      const turn1Promise = runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-int', sessionId: 's1',
        runtimeMode: 'agy-cli', agyCliExecutor: executorTurn1,
      });

      await toolStarted;
      // Owner sends a new message while tool step is ACTIVE -> Kernel sends step_boundary interrupt!
      const secondMsg = await admin.request<{ inboxSeq: number }>({
        op: 'inbox.post',
        message: { targetActorId: 'proj-int', senderId: 'user', kind: 'user', readUrgency: 'now', payload: { text: 'Actually do B instead' } },
      });
      await new Promise((r) => setTimeout(r, 80));

      // Complete the active tool step -> controller MUST abort right at step boundary
      finishToolStep();
      const summary1 = await turn1Promise;

      assert.equal(abortedBeforeToolEnd, false, 'must NOT hard-abort mid-tool before step boundary');
      assert.equal(abortedAfterToolEnd, true, 'must abort cleanly right when active tool step ends');
      assert.equal(summary1.status, 'interrupted');
      assert.equal(summary1.reason, 'user_input_interrupt');
      assert.equal(summary1.externalSessionId, 'agy-sess-keep-42');

      // Engine MUST NOT be halted from a normal user interrupt
      const healthRow = db.raw
        .prepare("SELECT state FROM engine_health WHERE engine = 'pool:agy'")
        .get() as { state: string } | undefined;
      assert.notEqual(healthRow?.state, 'halted_fatal');

      // Immediate next turn picks up the undrained user message AND passes `--resume agy-sess-keep-42`!
      let capturedArgs: readonly string[] = [];
      let capturedStdin = '';
      const executorTurn2: AgyCliProcessExecutor = async (req) => {
        capturedArgs = req.args;
        capturedStdin = req.stdin ?? '';
        req.onEvent({ type: 'result', sessionId: 'agy-sess-keep-42', text: 'Switched to B!', ts: Date.now() });
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 20 };
      };
      const summary2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-int', sessionId: 's2',
        runtimeMode: 'agy-cli', agyCliExecutor: executorTurn2,
      });
      assert.equal(summary2.status, 'completed');
      assert.ok(summary2.drainedInboxSeqs.includes(secondMsg.inboxSeq));
      const resumeIdx = capturedArgs.indexOf('--resume');
      assert.notEqual(resumeIdx, -1, 'turn 2 must preserve --resume session after step-boundary user interrupt');
      assert.equal(capturedArgs[resumeIdx + 1], 'agy-sess-keep-42');
      assert.match(capturedStdin, /Actually do B instead/);
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('force-aborts hung active tool once step-boundary interrupt grace timeout expires (without slot cooldown)', async () => {
    const dir = makeTempDir('leaf-user-interrupt-grace-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ rootRuntime: 'agy-cli' }));
    const prevGrace = process.env.LEAF_USER_INTERRUPT_STEP_GRACE_MS;
    process.env.LEAF_USER_INTERRUPT_STEP_GRACE_MS = '120';
    const env: NodeJS.ProcessEnv = {
      LEAF_MODE: 'server',
      LEAF_USER_INTERRUPT_STEP_GRACE_MS: '120',
      LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([{ id: 'slot1', maxConcurrency: 2, weight: 50 }]),
    };

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, env });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'proj-grace', kind: 'root', name: 'ProjGrace', status: 'idle', model: 'google/gemini-2.5-pro', workDir: dir, budgetCents: 1000 },
      });
      await admin.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-grace', senderId: 'user', kind: 'user', readUrgency: 'now', payload: { text: 'Run stuck tool' } },
      });

      let toolStartedResolve!: () => void;
      const toolStarted = new Promise<void>((r) => { toolStartedResolve = r; });

      const executorHung: AgyCliProcessExecutor = async (req) => {
        req.onEvent({ type: 'session', sessionId: 'agy-sess-grace-99', ts: Date.now() });
        req.onEvent({ type: 'tool_start', toolName: 'run_command', callId: 'c-hung', input: { CommandLine: 'sleep 999' }, ts: Date.now() });
        toolStartedResolve();
        await new Promise<void>((resolve) => {
          req.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return { exitCode: null, signal: 'SIGTERM', timedOut: false, aborted: true, stderr: '', durationMs: 140 };
      };

      const turnPromise = runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-grace', sessionId: 'sg1',
        runtimeMode: 'agy-cli', agyCliExecutor: executorHung,
      });

      await toolStarted;
      const t0 = Date.now();
      await admin.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-grace', senderId: 'user', kind: 'user', readUrgency: 'now', payload: { text: 'Stop and answer now' } },
      });

      const summary = await turnPromise;
      const elapsed = Date.now() - t0;
      assert.equal(summary.status, 'interrupted');
      assert.equal(summary.reason, 'user_input_interrupt');
      assert.equal(summary.externalSessionId, 'agy-sess-grace-99');
      assert.ok(elapsed >= 100 && elapsed < 2_000, `expected grace timeout abort (~120ms), got ${elapsed}ms`);

      const healthRow = db.raw
        .prepare("SELECT state FROM engine_health WHERE engine = 'pool:agy'")
        .get() as { state: string } | undefined;
      assert.notEqual(healthRow?.state, 'halted_fatal');
    } finally {
      if (prevGrace === undefined) delete process.env.LEAF_USER_INTERRUPT_STEP_GRACE_MS;
      else process.env.LEAF_USER_INTERRUPT_STEP_GRACE_MS = prevGrace;
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('matches callId-less tool_start/tool_end pairs AND triggers step-boundary interrupt on Feishu im:* user_message without masking 403 account_fatal', async () => {
    const dir = makeTempDir('leaf-r1-regressions-');
    const dbPath = path.join(dir, 'state.db');
    const sockPath = path.join(dir, 'kernel.sock');
    const tracesDir = path.join(dir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ rootRuntime: 'agy-cli' }));
    const env: NodeJS.ProcessEnv = {
      LEAF_MODE: 'server',
      LEAF_USER_INTERRUPT_STEP_GRACE_MS: '5000',
      LEAF_DELEGATE_AGY_ACCOUNTS_JSON: JSON.stringify([{ id: 'slot1', maxConcurrency: 2, weight: 50 }]),
    };

    const db = openKernelDb(dbPath);
    const server = new KernelServer(db, { socketPath: sockPath, tracesDir, env });
    await server.start();
    const admin = new BoundaryClient(sockPath);
    await admin.connect();

    try {
      await admin.request({
        op: 'actor.upsert',
        actor: { id: 'proj-im', kind: 'root', name: 'ProjIm', status: 'idle', model: 'google/gemini-2.5-pro', workDir: dir, budgetCents: 1000 },
      });
      await admin.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-im', senderId: 'user', kind: 'user', readUrgency: 'now', payload: { text: 'Task 1' } },
      });

      let finishNoIdTool!: () => void;
      let startedResolve!: () => void;
      const started = new Promise<void>((r) => { startedResolve = r; });

      // Tool events intentionally omit callId to verify ActiveToolKeyTracker FIFO matching
      const execIm: AgyCliProcessExecutor = async (req) => {
        req.onEvent({ type: 'session', sessionId: 'sess-im-1', ts: Date.now() });
        req.onEvent({ type: 'tool_start', toolName: 'run_command', input: { CommandLine: 'echo hi' }, ts: Date.now() });
        startedResolve();
        await new Promise<void>((resolve) => {
          finishNoIdTool = () => {
            req.onEvent({ type: 'tool_end', toolName: 'run_command', output: 'hi', isError: false, ts: Date.now() });
            resolve();
          };
          req.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        await new Promise((r) => setTimeout(r, 30));
        return { exitCode: null, signal: 'SIGTERM', timedOut: false, aborted: Boolean(req.signal?.aborted), stderr: '', durationMs: 50 };
      };

      const turnP = runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-im', sessionId: 'sim1',
        runtimeMode: 'agy-cli', agyCliExecutor: execIm,
      });

      await started;
      // Post Feishu IM Owner message (senderId='im:feishu:ou_123', kind='user_message')
      await admin.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-im', senderId: 'im:feishu:ou_123', kind: 'user_message', readUrgency: 'now', payload: { text: 'Interrupt from Feishu' } },
      });
      await new Promise((r) => setTimeout(r, 60));
      finishNoIdTool();
      const s1 = await turnP;
      assert.equal(s1.status, 'interrupted');
      assert.equal(s1.reason, 'user_input_interrupt');

      // Now verify: if a 403 TOS occurs while a step_boundary interrupt is pending (not yet fired),
      // account_fatal is NOT masked as 'cancelled' and Kernel halts the slot!
      let startedFatalResolve!: () => void;
      const startedFatal = new Promise<void>((r) => { startedFatalResolve = r; });
      let triggerFatalExit!: () => void;
      const execFatal: AgyCliProcessExecutor = async (req) => {
        req.onEvent({ type: 'tool_start', toolName: 'run_command', callId: 'c-f', ts: Date.now() });
        startedFatalResolve();
        await new Promise<void>((resolve) => { triggerFatalExit = resolve; });
        req.onEvent({ type: 'account_fatal', statusCode: 403, code: 'ACCOUNT_REVOKED', message: 'HTTP 403 Account access revoked', ts: Date.now() });
        return { exitCode: 1, signal: null, timedOut: false, aborted: false, stderr: 'HTTP 403 Account access revoked', durationMs: 50 };
      };

      const fatalP = runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-im', sessionId: 'sim2',
        runtimeMode: 'agy-cli', agyCliExecutor: execFatal,
      });
      await startedFatal;
      await admin.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-im', senderId: 'user', kind: 'user', readUrgency: 'now', payload: { text: 'Another user msg during tool' } },
      });
      await new Promise((r) => setTimeout(r, 50));
      triggerFatalExit();
      const s2 = await fatalP;
      assert.equal(s2.status, 'failed');
      assert.match(s2.reason ?? '', /account_fatal/i);

      const healthAfterFatal = db.raw
        .prepare("SELECT state, error_code FROM engine_health WHERE engine = 'pool:agy'")
        .get() as { state: string; error_code: string } | undefined;
      assert.equal(healthAfterFatal?.state, 'halted_fatal');
      assert.equal(healthAfterFatal?.error_code, 'ACCOUNT_REVOKED');
    } finally {
      await admin.close().catch(() => {});
      await server.close();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
