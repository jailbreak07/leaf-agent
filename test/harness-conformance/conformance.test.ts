import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AGY_STREAM_JSON_CAPABILITIES,
  AgyStreamJsonDriver,
  HARNESS_FAILURE_KINDS,
  MockHarnessDriver,
  UnsupportedOptionError,
  assertSupportedOpenOptions,
  classifyFailure,
  compareCancelReason,
  createHarnessDriverRegistry,
  createHarnessSession,
  createInitialFoldedState,
  createInitialSteerCancelState,
  createLocalProcessSpawner,
  higherCancelReason,
  isPermissionModeAllowed,
  isRetryableFailure,
  makeToolCallKey,
  redactSecrets,
  redactValue,
  reduceHarnessEvent,
  reduceSteerCancel,
  type CancelReason,
  type ControlOutcome,
  type HarnessCapabilities,
  type HarnessEvent,
  type HarnessFailureKind,
  type HarnessSessionKernel,
  type HarnessSessionSpi,
  type InteractionHandler,
  type ProcessSpawnRequest,
  type ProcessSpawner,
  type QueueInput,
  type RawRecord,
  type ResolvedPromptInput,
  type RuntimeEventBody,
  type SpawnedProcessHandle,
  type SteerInput,
} from '../../packages/harness/src/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../..');
const REPLAY_AGENT = path.join(TEST_DIR, 'replay-agent.mjs');
const GOLDEN_DIR = path.join(TEST_DIR, 'golden');

const EXPECTED_STREAM_CJK = '检查完成：工作区核心模块状态正常 🚀，多字节中文与表情切分回放验证通过。';

function goldenTrace(filename: string): string {
  return path.join(GOLDEN_DIR, filename);
}

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function waitForEvent(
  session: HarnessSessionKernel,
  predicate: (ev: HarnessEvent) => boolean,
  timeoutMs = 10_000,
): Promise<HarnessEvent> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let unsub: (() => void) | null = null;

    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (unsub) {
        unsub();
        unsub = null;
      }
      cb();
    };

    const timer = setTimeout(() => {
      finish(() => reject(new Error(`Timed out after ${timeoutMs}ms waiting for HarnessEvent`)));
    }, timeoutMs);
    timer.unref?.();

    unsub = session.events(
      (ev) => {
        if (!settled && predicate(ev)) {
          finish(() => resolve(ev));
        }
      },
      { afterSeq: 0 },
    );

    if (settled && unsub) {
      unsub();
      unsub = null;
    }
  });
}

function createSyntheticSpi(
  capOverrides: Partial<HarnessCapabilities> = {},
  opts: { readonly nativeSteer?: boolean; readonly rootSessionId?: string } = {},
) {
  const rootSessionId = opts.rootSessionId ?? 'sess-kernel-root';
  const capabilities: HarnessCapabilities = {
    transport: 'in-process',
    supportsResume: true,
    supportsFork: false,
    supportsSteer: opts.nativeSteer ? 'native' : 'cancel_resend',
    supportsInteractiveApprovals: true,
    supportsUserQuestions: true,
    supportsArtifacts: true,
    supportsLiveModelSwitch: true,
    supportsLiveEffortSwitch: true,
    supportsLivePermissionSwitch: true,
    attribution: 'nested',
    queue: { durable: false },
    refusedOptions: {},
    ...capOverrides,
  };

  let seq = 0;
  const records: RawRecord[] = [];
  const observers = new Set<(record: RawRecord) => void>();
  const prompts: ResolvedPromptInput[] = [];
  const steers: SteerInput[] = [];
  const queued: QueueInput[] = [];
  const aborts: CancelReason[] = [];
  let disposeCalls = 0;
  let interactionHandler: InteractionHandler | null = null;

  const emitRecord = (record: RawRecord) => {
    records.push(record);
    for (const obs of [...observers]) {
      obs(record);
    }
  };

  const emitFrame = (
    events: readonly RuntimeEventBody[],
    meta: {
      readonly sessionId?: string;
      readonly agentPath?: readonly string[];
      readonly native?: unknown;
      readonly frameType?: string;
      readonly receivedAt?: number;
    } = {},
  ): RawRecord => {
    seq += 1;
    const rec: RawRecord = {
      kind: 'frame',
      sessionId: meta.sessionId ?? rootSessionId,
      agentPath: meta.agentPath ?? [],
      seq,
      receivedAt: meta.receivedAt ?? 1_000 + seq * 10,
      frameType: meta.frameType ?? 'synthetic/frame',
      native: meta.native ?? { seq },
      events,
    };
    emitRecord(rec);
    return rec;
  };

  const spi: HarnessSessionSpi = {
    driverId: 'synthetic-conformance',
    externalSessionId: rootSessionId,
    capabilities,
    async prompt(input: ResolvedPromptInput): Promise<ControlOutcome> {
      prompts.push(input);
      emitFrame([{ type: 'turn_started', inputId: input.inputId }]);
      return { ok: true, requestId: input.inputId };
    },
    ...(opts.nativeSteer
      ? {
          async steer(input: SteerInput): Promise<ControlOutcome> {
            steers.push(input);
            return { ok: true, requestId: input.inputId };
          },
        }
      : {}),
    async queue(input: QueueInput): Promise<ControlOutcome> {
      queued.push(input);
      return { ok: true, requestId: input.inputId };
    },
    async abort(reason: CancelReason = 'stop'): Promise<ControlOutcome> {
      aborts.push(reason);
      return { ok: true, requestId: `abort-${aborts.length}` };
    },
    setInteractionHandler(handler: InteractionHandler | null): void {
      interactionHandler = handler;
    },
    subscribeRaw(observer, subOpts) {
      observers.add(observer);
      if (subOpts?.afterSeq !== undefined) {
        for (const rec of records) {
          if (rec.seq > subOpts.afterSeq) observer(rec);
        }
      }
      return () => {
        observers.delete(observer);
      };
    },
    records: () => records,
    async dispose(): Promise<void> {
      disposeCalls += 1;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 10);
      });
    },
  };

  return {
    spi,
    emitFrame,
    prompts,
    steers,
    queued,
    aborts,
    getDisposeCalls: () => disposeCalls,
    getInteractionHandler: () => interactionHandler,
  };
}

// ============================================================================
// Group 1 — Streaming & 2-byte UTF-8 CJK/Emoji Split Safety
// ============================================================================
describe('Group 1 — Streaming & 2-byte UTF-8 CJK/Emoji Split Safety', () => {
  it('reassembles 2-byte split UTF-8 CJK/emoji cleanly across AgyStreamJsonDriver and MockHarnessDriver', async () => {
    await withTempDir('leaf-conf-g1-', async (dir) => {
      // 1a. AgyStreamJsonDriver with --chunk-split-bytes 2
      const agyStatus = path.join(dir, 'agy-status.json');
      const agyDriver = new AgyStreamJsonDriver({
        bin: process.execPath,
        baseArgs: [
          REPLAY_AGENT,
          '--mode', 'stream-json',
          '--trace', goldenTrace('stream-json-basic-and-tools.jsonl'),
          '--workspace', dir,
          '--status-file', agyStatus,
          '--chunk-split-bytes', '2',
        ],
        contextWindow: 200_000,
      });
      const agySpi = await agyDriver.open({ cwd: dir });
      const agySession = createHarnessSession(agySpi, { cwd: dir });
      try {
        const agyDone = waitForEvent(agySession, (ev) => ev.type === 'turn_ended');
        const agyDeliver = await agySession.deliver({ inputId: 'g1-agy', text: 'Inspect workspace' });
        assert.equal(agyDeliver.landed, 'prompted');
        const agyEnd = await agyDone;
        assert.equal(agyEnd.type, 'turn_ended');
        assert.equal(agyEnd.outcome, 'completed');

        const agyFolded = agySession.foldedState().value;
        assert.equal(agyFolded.finalText, EXPECTED_STREAM_CJK);
        assert.equal(agyFolded.finalText.includes('\uFFFD'), false);
        assert.equal(agyFolded.thinkingText, 'Inspecting workspace layout before answering.');
        assert.equal(agySession.externalSessionId, 'sess-golden-stream-001');
        assert.equal(agySession.model().value, 'mock-model-v1');
      } finally {
        await agySession.dispose();
      }

      // 1b. MockHarnessDriver multi-chunk CJK/emoji stream
      const mockExpected = '并发流式输出验证：中文、Emoji 🧪🚀 与多段拼接无损。';
      const mockDriver = new MockHarnessDriver({
        scripts: [
          {
            thinking: '规划回复内容',
            chunks: ['并发流式输出验证：', '中文、Emoji 🧪🚀 ', '与多段拼接无损。'],
          },
        ],
      });
      const mockSpi = await mockDriver.open({ cwd: dir, model: 'mock/cjk' });
      const mockSession = createHarnessSession(mockSpi, { cwd: dir });
      try {
        const mockDone = waitForEvent(mockSession, (ev) => ev.type === 'turn_ended');
        const mockDeliver = await mockSession.deliver({ inputId: 'g1-mock', text: 'Stream CJK' });
        assert.equal(mockDeliver.landed, 'prompted');
        const mockEnd = await mockDone;
        assert.equal(mockEnd.type, 'turn_ended');
        assert.equal(mockEnd.outcome, 'completed');

        const mockFolded = mockSession.foldedState().value;
        assert.equal(mockFolded.finalText, mockExpected);
        assert.equal(mockFolded.finalText.includes('\uFFFD'), false);
        assert.equal(mockFolded.thinkingText, '规划回复内容');
      } finally {
        await mockSession.dispose();
      }
    });
  });
});

// ============================================================================
// Group 2 — Tool Lifecycle & (agentPath, callId) Isolation
// ============================================================================
describe('Group 2 — Tool Lifecycle & (agentPath, callId) Isolation', () => {
  it('verifies tool_started/tool_ended lifecycle across AgyStreamJsonDriver and MockHarnessDriver', async () => {
    await withTempDir('leaf-conf-g2-', async (dir) => {
      // 2a. AgyStreamJsonDriver: step_update tool + direct tool_use/tool_result
      const agyDriver = new AgyStreamJsonDriver({
        bin: process.execPath,
        baseArgs: [
          REPLAY_AGENT,
          '--mode', 'stream-json',
          '--trace', goldenTrace('stream-json-basic-and-tools.jsonl'),
          '--workspace', dir,
        ],
      });
      const agySession = createHarnessSession(await agyDriver.open({ cwd: dir }), { cwd: dir });
      try {
        const events: HarnessEvent[] = [];
        agySession.events((ev) => events.push(ev), { afterSeq: 0 });
        const done = waitForEvent(agySession, (ev) => ev.type === 'turn_ended');
        await agySession.deliver({ inputId: 'g2-agy', text: 'Run tools' });
        await done;

        const starts = events.filter((ev) => ev.type === 'tool_started');
        const ends = events.filter((ev) => ev.type === 'tool_ended');
        assert.deepEqual(
          starts.map((ev) => [ev.callId, ev.toolName]),
          [
            ['call-step-001', 'read_file'],
            ['call-direct-002', 'list_dir'],
          ],
        );
        assert.deepEqual(
          ends.map((ev) => [ev.callId, ev.toolName, ev.output?.isError]),
          [
            ['call-step-001', 'read_file', false],
            ['call-direct-002', 'list_dir', false],
          ],
        );
        assert.equal(agySession.foldedState().value.completedToolsCount, 2);
        assert.equal(Object.keys(agySession.foldedState().value.activeTools).length, 0);
      } finally {
        await agySession.dispose();
      }

      // 2b. MockHarnessDriver: success tool + failing tool (isError: true)
      const mockDriver = new MockHarnessDriver({
        scripts: [
          {
            toolCalls: [
              { callId: 'mc-1', toolName: 'read_file', input: { path: 'a.ts' }, output: 'ok', isError: false },
              { callId: 'mc-2', toolName: 'run_command', input: { cmd: 'false' }, output: 'exit 1', isError: true, writing: true },
            ],
            text: 'Tool lifecycle verified.',
          },
        ],
      });
      const mockSession = createHarnessSession(await mockDriver.open({ cwd: dir }), { cwd: dir });
      try {
        const events: HarnessEvent[] = [];
        mockSession.events((ev) => events.push(ev), { afterSeq: 0 });
        const done = waitForEvent(mockSession, (ev) => ev.type === 'turn_ended');
        await mockSession.deliver({ inputId: 'g2-mock', text: 'Run mock tools' });
        await done;

        const ends = events.filter((ev) => ev.type === 'tool_ended');
        assert.deepEqual(
          ends.map((ev) => [ev.callId, ev.output?.isError]),
          [
            ['mc-1', false],
            ['mc-2', true],
          ],
        );
        assert.equal(mockSession.foldedState().value.completedToolsCount, 2);
      } finally {
        await mockSession.dispose();
      }
    });
  });

  it('enforces strict (agentPath, callId) isolation and protects root session state from child-agent events', () => {
    const rootId = 'sess-root';
    let seq = 0;
    const ev = (
      body: RuntimeEventBody,
      agentPath: readonly string[] = [],
      sessionId = rootId,
    ): HarnessEvent => ({
      ...body,
      sessionId,
      agentPath,
      seq: ++seq,
      receivedAt: 10_000 + seq * 10,
    });

    const events: HarnessEvent[] = [
      ev({ type: 'turn_started', inputId: 'root-turn-1' }),
      ev({ type: 'config_updated', model: 'root-model', effort: 'high', mode: 'auto', agentInitiated: false }),
      ev({ type: 'tool_started', callId: 'shared-call', toolName: 'edit_file', writing: true }),
      // Child agent with identical callId must remain strictly isolated
      ev({ type: 'tool_started', callId: 'shared-call', toolName: 'grep_search' }, ['subagent-1']),
      ev({ type: 'tool_updated', callId: 'shared-call', progress: 'child-50%' }, ['subagent-1']),
      ev({ type: 'tool_updated', callId: 'shared-call', progress: 'root-75%' }, []),
      // Child text/config/turn_ended must NEVER mutate root session state
      ev({ type: 'text_delta', text: 'child output should not leak' }, ['subagent-1']),
      ev({ type: 'thinking_delta', text: 'child thought' }, ['subagent-1']),
      ev({ type: 'config_updated', model: 'child-model', agentInitiated: false }, ['subagent-1']),
      ev({ type: 'usage_updated', usage: { inputTokens: 50, outputTokens: 20, contextTokens: 50 } }, ['subagent-1']),
      ev({ type: 'tool_ended', callId: 'shared-call', toolName: 'grep_search' }, ['subagent-1']),
      ev({ type: 'turn_ended', outcome: 'completed', finalText: 'child done' }, ['subagent-1']),
      // Root usage and text
      ev({ type: 'usage_updated', usage: { inputTokens: 100, outputTokens: 30, contextTokens: 100 } }, []),
      ev({ type: 'text_delta', text: 'root answer' }, []),
    ];

    const midState = events.reduce(
      (acc, event) => reduceHarnessEvent(acc, event, rootId),
      createInitialFoldedState(rootId),
    );
    const rootKey = makeToolCallKey([], 'shared-call');
    const childKey = makeToolCallKey(['subagent-1'], 'shared-call');

    assert.notEqual(rootKey, childKey);
    // Child tool ended, root tool MUST still be active with root's own progress!
    assert.ok(midState.activeTools[rootKey], 'Root active tool must survive child tool_ended with same callId');
    assert.equal(midState.activeTools[rootKey].progress, 'root-75%');
    assert.equal(midState.activeTools[childKey], undefined);
    assert.equal(midState.completedToolsCount, 1);

    // Root session state protected from child events
    assert.equal(midState.lifecycle, 'running');
    assert.equal(midState.turnState, 'running');
    assert.equal(midState.model, 'root-model');
    assert.equal(midState.finalText, 'root answer');
    assert.equal(midState.thinkingText, '');

    // Usage separated: root excludes child, withChildren includes both
    assert.equal(midState.usage.root.inputTokens, 100);
    assert.equal(midState.usage.root.outputTokens, 30);
    assert.equal(midState.usage.withChildren.inputTokens, 150);
    assert.equal(midState.usage.withChildren.outputTokens, 50);
  });
});

// ============================================================================
// Group 3 — Wave 1.1 Warm-Cache contextTokens & Usage Accumulation
// ============================================================================
describe('Group 3 — Wave 1.1 Warm-Cache contextTokens & Usage Accumulation', () => {
  it('computes contextTokens = inputTokens + cacheReadTokens + cacheWriteTokens across AgyStreamJsonDriver and MockHarnessDriver', async () => {
    await withTempDir('leaf-conf-g3-', async (dir) => {
      // 3a. AgyStreamJsonDriver: 180 + 4096 + 128 = 4404, zero double counting across step_update + result
      const agyDriver = new AgyStreamJsonDriver({
        bin: process.execPath,
        baseArgs: [
          REPLAY_AGENT,
          '--mode', 'stream-json',
          '--trace', goldenTrace('stream-json-basic-and-tools.jsonl'),
          '--workspace', dir,
        ],
        contextWindow: 200_000,
      });
      const agySession = createHarnessSession(await agyDriver.open({ cwd: dir }), { cwd: dir });
      try {
        const done = waitForEvent(agySession, (ev) => ev.type === 'turn_ended');
        await agySession.deliver({ inputId: 'g3-agy', text: 'Check usage' });
        await done;

        const u = agySession.usage().value.root;
        assert.equal(u.inputTokens, 180);
        assert.equal(u.outputTokens, 64);
        assert.equal(u.thinkingTokens, 32);
        assert.equal(u.cacheReadTokens, 4096);
        assert.equal(u.cacheWriteTokens, 128);
        assert.equal(u.contextTokens, u.inputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0));
        assert.equal(u.contextTokens, 4404);
        assert.deepEqual(agySession.contextUsage().value, { used: 4404, window: 200_000 });
      } finally {
        await agySession.dispose();
      }

      // 3b. MockHarnessDriver multi-turn usage accumulation & warm-cache contextTokens
      const mockDriver = new MockHarnessDriver({
        scripts: [
          {
            text: 'Turn 1',
            usage: { inputTokens: 100, outputTokens: 20, thinkingTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 512 },
          },
          {
            text: 'Turn 2',
            usage: { inputTokens: 40, outputTokens: 30, thinkingTokens: 5, cacheReadTokens: 512, cacheWriteTokens: 64 },
          },
        ],
      });
      const mockSession = createHarnessSession(await mockDriver.open({ cwd: dir }), { cwd: dir });
      try {
        const done1 = waitForEvent(mockSession, (ev) => ev.type === 'turn_ended');
        await mockSession.deliver({ inputId: 'g3-m1', text: 'First' });
        await done1;
        assert.equal(mockSession.usage().value.root.contextTokens, 612); // 100 + 0 + 512

        const afterTurn1Seq = mockSession.status().seq;
        const done2 = waitForEvent(
          mockSession,
          (ev) => ev.type === 'turn_ended' && ev.seq > afterTurn1Seq,
        );
        await mockSession.deliver({ inputId: 'g3-m2', text: 'Second' });
        await done2;

        const acc = mockSession.usage().value.root;
        assert.equal(acc.inputTokens, 140);
        assert.equal(acc.outputTokens, 50);
        assert.equal(acc.thinkingTokens, 15);
        assert.equal(acc.cacheReadTokens, 512);
        assert.equal(acc.cacheWriteTokens, 576);
        assert.equal(acc.contextTokens, 616); // latest turn: 40 + 512 + 64
      } finally {
        await mockSession.dispose();
      }
    });
  });
});

// ============================================================================
// Group 4 — Cross-Process Resume
// ============================================================================
describe('Group 4 — Cross-Process Resume', () => {
  it('resumes AgyStreamJsonDriver across two processes via --resume', async () => {
    await withTempDir('leaf-conf-g4-', async (dir) => {
      // 4a. AgyStreamJsonDriver two-process --resume
      const agyStatus = path.join(dir, 'agy-resume-status.json');
      const capturedArgvs: string[][] = [];
      const baseSpawner = createLocalProcessSpawner({ defaultGraceMs: 1_500 });
      const spySpawner: ProcessSpawner = {
        kind: 'local',
        spawn(req: ProcessSpawnRequest): Promise<SpawnedProcessHandle> {
          capturedArgvs.push([...req.args]);
          return baseSpawner.spawn(req);
        },
      };

      const agyDriver = new AgyStreamJsonDriver({
        bin: process.execPath,
        baseArgs: [
          REPLAY_AGENT,
          '--mode', 'stream-json',
          '--trace', goldenTrace('stream-json-resume-and-cancel.jsonl'),
          '--status-file', agyStatus,
          '--workspace', dir,
        ],
        spawner: spySpawner,
        cancelGraceMs: 1_500,
      });

      const s1 = createHarnessSession(await agyDriver.open({ cwd: dir }), { cwd: dir });
      try {
        const done1 = waitForEvent(s1, (ev) => ev.type === 'turn_ended');
        await s1.deliver({ inputId: 'g4-agy-1', text: 'Establish session' });
        const end1 = await done1;
        assert.equal(end1.type, 'turn_ended');
        assert.equal(end1.outcome, 'completed');
        assert.equal(s1.externalSessionId, 'sess-golden-resume-001');
      } finally {
        await s1.dispose();
      }

      const s2 = createHarnessSession(
        await agyDriver.open({ cwd: dir, sessionId: 'sess-golden-resume-001' }),
        { cwd: dir },
      );
      try {
        const toolStarted = waitForEvent(s2, (ev) => ev.type === 'tool_started' && ev.callId === 'call-resume-001');
        const done2 = waitForEvent(s2, (ev) => ev.type === 'turn_ended');
        await s2.deliver({ inputId: 'g4-agy-2', text: 'Continue in resumed process' });
        await toolStarted;

        assert.equal(capturedArgvs.length, 2);
        const resumeIdx = capturedArgvs[1].indexOf('--resume');
        assert.ok(resumeIdx !== -1 && capturedArgvs[1][resumeIdx + 1] === 'sess-golden-resume-001');

        await s2.abort('stop');
        const end2 = await done2;
        assert.equal(end2.type, 'turn_ended');
        assert.equal(end2.outcome, 'cancelled');
        assert.equal(s2.foldedState().value.resumed, true);
      } finally {
        await s2.dispose();
      }
    });
  });
});

// ============================================================================
// Group 5 — Cancellation Priority (stop > close > steer) & Single-Cancel Invariant
// ============================================================================
describe('Group 5 — Cancellation Priority (stop > close > steer) & Single-Cancel Invariant', () => {
  it('cancels AgyStreamJsonDriver via SIGTERM mid-turn', async () => {
    await withTempDir('leaf-conf-g5-', async (dir) => {
      // 5a. AgyStreamJsonDriver mid-turn SIGTERM (segment 1 of stream-json-resume-and-cancel.jsonl)
      const agyStatus = path.join(dir, 'agy-cancel-status.json');
      const agyDriver = new AgyStreamJsonDriver({
        bin: process.execPath,
        baseArgs: [
          REPLAY_AGENT,
          '--mode', 'stream-json',
          '--trace', goldenTrace('stream-json-resume-and-cancel.jsonl'),
          '--segment', '1',
          '--status-file', agyStatus,
          '--workspace', dir,
        ],
        cancelGraceMs: 1_500,
      });
      const agySession = createHarnessSession(await agyDriver.open({ cwd: dir }), { cwd: dir });
      try {
        const toolStart = waitForEvent(agySession, (ev) => ev.type === 'tool_started' && ev.callId === 'call-resume-001');
        const done = waitForEvent(agySession, (ev) => ev.type === 'turn_ended');
        await agySession.deliver({ inputId: 'g5-agy', text: 'Long task' });
        await toolStart;

        const aborted = await agySession.abort('stop');
        assert.equal(aborted.ok, true);
        const end = await done;
        assert.equal(end.type, 'turn_ended');
        assert.equal(end.outcome, 'cancelled');

        const status = JSON.parse(await fs.readFile(agyStatus, 'utf8')) as { failure: unknown; matchedLabels: string[] };
        assert.equal(status.failure, null);
        assert.ok(status.matchedLabels.includes('turn2.sigterm:SIGTERM'));
      } finally {
        await agySession.dispose();
      }
    });
  });

  it('enforces stop > close > steer precedence and single-cancel invariant in steer-cancel reducer', () => {
    assert.ok(compareCancelReason('stop', 'close') > 0);
    assert.ok(compareCancelReason('close', 'steer') > 0);
    assert.equal(higherCancelReason('steer', 'close'), 'close');
    assert.equal(higherCancelReason('close', 'stop'), 'stop');
    assert.equal(higherCancelReason('stop', 'steer'), 'stop');

    let st = createInitialSteerCancelState();
    st = reduceSteerCancel(st, { type: 'turn_started', inputId: 'turn-1' }).state;

    // 1. Steer starts cancel_resend -> single dispatch_cancel('steer')
    const r1 = reduceSteerCancel(st, {
      type: 'request_steer',
      inputId: 'steer-1',
      text: 'redirect',
      mode: 'cancel_resend',
      nowMs: 1_000,
      graceMs: 500,
    });
    st = r1.state;
    assert.deepEqual(r1.effects, [{ type: 'dispatch_cancel', inputId: 'turn-1', reason: 'steer' }]);
    assert.equal(st.activeReason, 'steer');

    // 2. Escalate to close -> NO duplicate dispatch_cancel, staged steer dropped!
    const r2 = reduceSteerCancel(st, { type: 'request_cancel', reason: 'close', nowMs: 1_100, graceMs: 500 });
    st = r2.state;
    assert.deepEqual(r2.effects, [{ type: 'steer_dropped', inputId: 'steer-1', reason: 'close' }]);
    assert.equal(st.activeReason, 'close');
    assert.equal(st.pendingSteer, null);

    // 3. Steer arriving during close is strictly rejected
    const r3 = reduceSteerCancel(st, {
      type: 'request_steer',
      inputId: 'steer-2',
      text: 'late steer',
      mode: 'cancel_resend',
      nowMs: 1_150,
    });
    assert.equal(r3.effects.length, 1);
    assert.equal(r3.effects[0].type, 'reject_steer');

    // 4. Escalate to stop -> still NO duplicate dispatch_cancel
    const r4 = reduceSteerCancel(st, { type: 'request_cancel', reason: 'stop', nowMs: 1_200, graceMs: 500 });
    st = r4.state;
    assert.deepEqual(r4.effects, []);
    assert.equal(st.activeReason, 'stop');

    // 5. Reclaim timeout -> escalate_reclaim('stop')
    const r5 = reduceSteerCancel(st, { type: 'reclaim_timeout', nowMs: 2_000 });
    st = r5.state;
    assert.deepEqual(r5.effects, [{ type: 'escalate_reclaim', inputId: 'turn-1', reason: 'stop' }]);

    // 6. Settling after steer-only cancel authorizes pending steer dispatch_prompt
    let st2 = reduceSteerCancel(createInitialSteerCancelState(), { type: 'turn_started', inputId: 'turn-2' }).state;
    st2 = reduceSteerCancel(st2, {
      type: 'request_steer',
      inputId: 'steer-ok',
      text: 'proceed',
      mode: 'cancel_resend',
      nowMs: 3_000,
    }).state;
    const settled = reduceSteerCancel(st2, { type: 'turn_settled', inputId: 'turn-2' });
    assert.deepEqual(settled.effects, [{ type: 'dispatch_prompt', inputId: 'steer-ok', text: 'proceed' }]);
  });
});

// ============================================================================
// Group 6 — Unified 15-State Error Classification & Secret Redaction
// ============================================================================
describe('Group 6 — Unified 15-State Error Classification & Secret Redaction', () => {
  it('classifies stream-json-errors.jsonl scenarios (429 rate_limited, 403 account_fatal, session_not_found) via AgyStreamJsonDriver', async () => {
    await withTempDir('leaf-conf-g6-', async (dir) => {
      const runScenario = async (scenario: string) => {
        const driver = new AgyStreamJsonDriver({
          bin: process.execPath,
          baseArgs: [
            REPLAY_AGENT,
            '--mode', 'stream-json',
            '--trace', goldenTrace('stream-json-errors.jsonl'),
            '--scenario', scenario,
            '--workspace', dir,
          ],
        });
        const session = createHarnessSession(await driver.open({ cwd: dir }), { cwd: dir });
        try {
          const done = waitForEvent(session, (ev) => ev.type === 'turn_ended');
          await session.deliver({ inputId: `g6-${scenario}`, text: 'Trigger error' });
          const end = await done;
          assert.equal(end.type, 'turn_ended');
          assert.equal(end.outcome, 'failed');
          assert.ok(end.failure);
          return end.failure!;
        } finally {
          await session.dispose();
        }
      };

      const f429 = await runScenario('rate_limit_429');
      assert.equal(f429.kind, 'rate_limited');
      assert.equal(f429.retryable, true);
      assert.equal(f429.httpStatus, 429);
      assert.equal(f429.retryAfterMs, 30_000);

      const f403 = await runScenario('auth_403');
      assert.equal(f403.kind, 'account_fatal');
      assert.equal(f403.retryable, false);
      assert.equal(f403.httpStatus, 403);

      const fLost = await runScenario('session_not_found');
      assert.equal(fLost.kind, 'session_lost');
      assert.equal(fLost.retryable, false);
      assert.equal(fLost.needsHandoff, true);
    });
  });

  it('covers all 15 canonical HarnessFailureKind states and redacts credentials in strings & objects', () => {
    assert.equal(HARNESS_FAILURE_KINDS.length, 15);

    const samples: ReadonlyArray<readonly [HarnessFailureKind, unknown, boolean]> = [
      ['account_fatal', { httpStatus: 403, message: 'HTTP 403 account suspended' }, false],
      ['auth', { httpStatus: 401, message: 'Unauthorized: invalid api key' }, false],
      ['quota', { message: 'Daily usage limit reached; resets in 2h 30m' }, false],
      ['rate_limited', { httpStatus: 429, message: 'Too many requests, Retry-After: 15s' }, true],
      ['billing', { httpStatus: 402, message: 'Payment required: insufficient balance' }, false],
      ['overloaded', { httpStatus: 529, message: 'Service overloaded' }, true],
      ['model_unavailable', { httpStatus: 404, message: 'Unknown model foo-bar' }, false],
      ['context_length', { message: 'Maximum context length exceeded' }, false],
      ['session_poisoned', { message: 'Corrupted thought signature in session' }, false],
      ['session_lost', { rpcCode: -32002, message: 'Session not found' }, false],
      ['cwd_mismatch', { message: 'Working directory mismatch for session' }, false],
      ['provider', { httpStatus: 502, message: 'Bad gateway from upstream' }, true],
      ['runtime_exited', { exitCode: 137, message: 'Child process exited with code 137' }, false],
      ['cancelled', { aborted: true, message: 'Operation cancelled' }, false],
      ['unknown', { message: 'Unrecognized fault XYZ' }, false],
    ];

    const seenKinds = new Set<HarnessFailureKind>();
    for (const [expectedKind, input, expectedRetryable] of samples) {
      const classified = classifyFailure(input, 1_700_000_000_000);
      assert.equal(classified.kind, expectedKind);
      assert.equal(classified.retryable, expectedRetryable);
      assert.equal(isRetryableFailure(expectedKind), expectedRetryable);
      seenKinds.add(classified.kind);
    }
    assert.equal(seenKinds.size, HARNESS_FAILURE_KINDS.length);

    // Secret redaction on text, classified failure messages, and nested objects
    const jwt = 'eyJ' + 'hbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzNDUifQ.secretSignatureValue999';
    const leaky = [
      'Authorization: Bearer tok_synthetic_abcdef0123456789',
      'key=sk-proj-' + 'synthetic0123456789abcdef',
      'gkey=AIza' + 'SySyntheticKey0123456789abcdef',
      `jwt=${jwt}`,
      'proxy=https://alice:topsecret@proxy.example.invalid:8443/v1',
    ].join(' | ');

    const cleanStr = redactSecrets(leaky);
    assert.equal(cleanStr.includes('tok_synthetic_abcdef0123456789'), false);
    assert.equal(cleanStr.includes('sk-proj-' + 'synthetic'), false);
    assert.equal(cleanStr.includes('AI' + 'zaSySyntheticKey'), false);
    assert.equal(cleanStr.includes(jwt), false);
    assert.equal(cleanStr.includes('topsecret'), false);

    const classifiedLeaky = classifyFailure({ httpStatus: 401, message: leaky });
    assert.equal(classifiedLeaky.kind, 'auth');
    assert.equal(classifiedLeaky.message.includes('sk-proj-' + 'synthetic'), false);
    assert.equal(classifiedLeaky.message.includes('topsecret'), false);

    const cleanObj = redactValue({
      authorization: 'Bearer hidden-token-value',
      'x-api-key': 'raw-secret',
      nested: { password: 'pw', safe: 'visible', note: 'Bearer tok_nested_0123456789' },
    }) as Record<string, unknown>;
    assert.equal(cleanObj.authorization, '[REDACTED]');
    assert.equal(cleanObj['x-api-key'], '[REDACTED]');
    const nested = cleanObj.nested as Record<string, unknown>;
    assert.equal(nested.password, '[REDACTED]');
    assert.equal(nested.safe, 'visible');
    assert.equal(String(nested.note).includes('tok_nested_0123456789'), false);
  });
});

// ============================================================================
// Group 7 — Fail-Closed maxRuntimeMode & RefusedSessionOptions
// ============================================================================
describe('Group 7 — Fail-Closed maxRuntimeMode & RefusedSessionOptions', () => {
  it('enforces fail-closed maxRuntimeMode ceiling and UnsupportedOptionError on refused options', async () => {
    // 7a. maxRuntimeMode rank ordering
    assert.equal(isPermissionModeAllowed('supervised', 'accept_edits'), true);
    assert.equal(isPermissionModeAllowed('accept_edits', 'accept_edits'), true);
    assert.equal(isPermissionModeAllowed('auto', 'accept_edits'), false);
    assert.equal(isPermissionModeAllowed('full_access', 'auto'), false);

    // 7b. Fail-closed RefusedSessionOptions & maxRuntimeMode -> UnsupportedOptionError
    assert.throws(
      () =>
        assertSupportedOpenOptions('agy-stream-json', AGY_STREAM_JSON_CAPABILITIES, {
          cwd: REPO_ROOT,
          fork: true,
        }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'fork',
    );

    const agyDriver = new AgyStreamJsonDriver({ bin: process.execPath });
    await assert.rejects(
      () => agyDriver.open({ cwd: REPO_ROOT, outputSchema: { type: 'object' } }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'outputSchema',
    );
    await assert.rejects(
      () => agyDriver.open({ cwd: REPO_ROOT, permissionMode: 'full_access', maxRuntimeMode: 'supervised' }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'nativePermissions',
    );
  });
});

// ============================================================================
// Group 8 — HarnessSessionKernel Invariants
// ============================================================================
describe('Group 8 — HarnessSessionKernel Invariants', () => {
  it('enforces subscribe-before-replay monotonic seq, re-entrant observer isolation, retainedBytes elision, deliver(), and idempotent seal()', async () => {
    const fake = createSyntheticSpi({}, { nativeSteer: false });
    const kernel = createHarnessSession(fake.spi, {
      rootSessionId: 'sess-kernel-root',
      retainedBytes: 220,
    });

    // Emit initial records before subscribing
    fake.emitFrame([{ type: 'session_opened', externalSessionId: 'sess-kernel-root', resumed: false }], {
      native: { blob: 'A'.repeat(160) },
    });
    fake.emitFrame([{ type: 'text_delta', text: 'first-' }], {
      native: { blob: 'B'.repeat(160) },
    });

    // Subscribe with afterSeq: 0 -> replays prior records and receives live records with strictly monotonic seq
    const rawSeqs: number[] = [];
    const seenTexts: string[] = [];
    let reentrantTriggered = false;

    // Faulty observer throws; must NOT impact healthy sibling observers
    kernel.events(() => {
      throw new Error('intentional observer crash');
    });

    // Re-entrant observer synchronously emits a frame on first live event
    kernel.events((ev) => {
      if (ev.type === 'text_delta' && ev.text === 'second-' && !reentrantTriggered) {
        reentrantTriggered = true;
        fake.emitFrame([{ type: 'text_delta', text: 'reentrant-third' }], {
          native: { blob: 'C'.repeat(160) },
        });
      }
    });

    kernel.subscribeRaw((rec) => rawSeqs.push(rec.seq), { afterSeq: 0 });
    kernel.events(
      (ev) => {
        if (ev.type === 'text_delta') seenTexts.push(ev.text);
      },
      { afterSeq: 0 },
    );

    fake.emitFrame([{ type: 'text_delta', text: 'second-' }], {
      native: { blob: 'D'.repeat(160) },
    });

    assert.deepEqual(seenTexts, ['first-', 'second-', 'reentrant-third']);
    assert.ok(rawSeqs.length >= 4);
    for (let i = 1; i < rawSeqs.length; i += 1) {
      assert.ok(rawSeqs[i] > rawSeqs[i - 1], `seq must be strictly monotonic: ${rawSeqs.join(',')}`);
    }

    // Bounded retainedBytes elision: oldest frame record(s) elided while keeping events intact
    const retained = kernel.records();
    const elidedFrames = retained.filter((r) => r.kind === 'frame' && r.elided === true);
    assert.ok(elidedFrames.length >= 1, 'Expected oldest frame record(s) to be elided under retainedBytes limit');
    assert.equal(elidedFrames[0].kind === 'frame' ? elidedFrames[0].native : 'unexpected', null);

    // Finish initial implicit running state before testing deliver()
    fake.emitFrame([{ type: 'turn_ended', outcome: 'completed', finalText: 'done-0' }]);

    // deliver() when idle -> prompted
    const d1 = await kernel.deliver({ inputId: 'in-1', text: 'Turn 1', when: 'now' });
    assert.deepEqual(d1, { landed: 'prompted', inputId: 'in-1' });

    // deliver() while busy with when: 'after_turn' -> queued
    const d2 = await kernel.deliver({ inputId: 'in-2', text: 'Queued turn', when: 'after_turn' });
    assert.deepEqual(d2, { landed: 'queued', inputId: 'in-2' });
    assert.equal(fake.queued.length, 1);

    // deliver() while busy with when: 'interrupt' -> aborts active turn and auto-prompts once settled
    const interruptPromise = kernel.deliver({ inputId: 'in-3', text: 'Interrupt turn', when: 'interrupt' });
    // Flush microtasks so abort() is invoked before we emit turn_ended
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(fake.aborts.length, 1);
    assert.equal(fake.aborts[0], 'steer');
    fake.emitFrame([{ type: 'turn_ended', outcome: 'cancelled' }]);

    const d3 = await interruptPromise;
    assert.deepEqual(d3, { landed: 'interrupted_and_prompted', inputId: 'in-3' });
    assert.equal(fake.prompts.at(-1)?.inputId, 'in-3');

    fake.emitFrame([{ type: 'turn_ended', outcome: 'completed', finalText: 'done-3' }]);

    // Single-flight idempotent seal() across concurrent + repeated calls
    const [sumA, sumB] = await Promise.all([kernel.seal({ reason: 'done' }), kernel.seal({ reason: 'dup' })]);
    const sumC = await kernel.seal({ reason: 'after' });
    await kernel.dispose();

    assert.equal(fake.getDisposeCalls(), 1);
    assert.strictEqual(sumA, sumB);
    assert.strictEqual(sumB, sumC);
    assert.equal(kernel.isSealed, true);

    const postSeal = await kernel.deliver({ inputId: 'in-4', text: 'Too late' });
    assert.equal(postSeal.landed, 'rejected');
    assert.equal(postSeal.code, 'sealed');
  });
});

// ============================================================================
// Group 10 — HarnessDriverRegistry & LocalProcessSpawner Orphan-Tree Cleanup
// ============================================================================
describe('Group 10 — HarnessDriverRegistry & LocalProcessSpawner Orphan-Tree Cleanup', () => {
  it('resolves built-in and dynamically registered driver aliases in HarnessDriverRegistry', async () => {
    const customDriver = new MockHarnessDriver({ id: 'custom-driver', continuationKey: 'custom' });
    const registry = createHarnessDriverRegistry({
      drivers: [{ driver: customDriver, aliases: ['custom-alias'] }],
    });

    assert.equal(registry.require('agy').id, 'oar-agy');
    assert.equal(registry.require('agy-stream-json').id, 'agy-stream-json');
    assert.equal(registry.require('oar-codex').id, 'oar-codex');
    assert.equal(registry.require('codex').id, 'oar-codex');
    assert.equal(registry.require('codex-cli').id, 'oar-codex');
    assert.equal(registry.require('claude').id, 'oar-claude');
    assert.equal(registry.require('claude-code').id, 'oar-claude');
    assert.equal(registry.resolve('claude-oneshot'), undefined);
    assert.equal(registry.resolve('claude-stream-json'), undefined);
    assert.equal(registry.require('mock').id, 'mock');
    assert.equal(registry.require('custom-driver').id, 'custom-driver');
    assert.equal(registry.require('custom-alias').id, 'custom-driver');
    assert.equal(registry.resolve({ model: 'mock/test' })?.id, 'mock');
    assert.equal(registry.resolve({ env: { LEAF_TEST_FORCE_DRIVER: 'mock' } })?.id, 'mock');
    assert.equal(registry.resolve({ env: { LEAF_MODEL_PROVIDER: 'mock' } })?.id, 'oar-agy');
    assert.equal(registry.resolve({ model: 'agy-cli/default' })?.id, 'oar-agy');

    const registeredIds = new Set(registry.list().map((driver) => driver.id));
    assert.ok(registeredIds.has('oar-agy'));
    assert.ok(registeredIds.has('agy-stream-json'));
    assert.ok(registeredIds.has('oar-codex'));
    assert.ok(registeredIds.has('oar-claude'));
    assert.ok(!registeredIds.has('codex-exec'));
    assert.ok(!registeredIds.has('claude-stream-json'));
    assert.equal((await registry.require('mock').probe()).available, true);
    assert.equal((await registry.require('custom-driver').probe()).available, true);
  });

  it('cleans up detached process-group grandchildren on killTree() and natural leader exit without polling', async () => {
    const spawner = createLocalProcessSpawner({ defaultGraceMs: 250, orphanSweepGraceMs: 150 });

    const runTreeCase = async (mode: 'killTree' | 'naturalLeaderExit') => {
      const server = net.createServer();
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve());
      });
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const port = address.port;

      let gcSocket: net.Socket | null = null;
      const connected = new Promise<{ readonly pid: number; readonly closed: Promise<void> }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for grandchild socket')), 5_000);
        timer.unref?.();
        server.once('connection', (sock) => {
          gcSocket = sock;
          let buf = '';
          const closed = new Promise<void>((resClose) => {
            sock.once('close', () => resClose());
          });
          sock.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            const nl = buf.indexOf('\n');
            if (nl !== -1) {
              clearTimeout(timer);
              resolve({ pid: Number(buf.slice(0, nl).trim()), closed });
            }
          });
        });
      });

      const gcCode = [
        `const net = require('node:net');`,
        `const s = net.connect(${port}, '127.0.0.1', () => s.write(String(process.pid) + '\\n'));`,
        `setInterval(() => {}, 10_000);`,
      ].join(' ');
      const leaderCode =
        mode === 'killTree'
          ? [
              `const { spawn } = require('node:child_process');`,
              `spawn(process.execPath, ['-e', ${JSON.stringify(gcCode)}], { stdio: 'ignore' });`,
              `setInterval(() => {}, 10_000);`,
            ].join(' ')
          : [
              `const { spawn } = require('node:child_process');`,
              `spawn(process.execPath, ['-e', ${JSON.stringify(gcCode)}], { stdio: 'ignore' });`,
              `setTimeout(() => process.exit(0), 120);`,
            ].join(' ');

      const handle = await spawner.spawn({
        bin: process.execPath,
        args: ['-e', leaderCode],
        cwd: REPO_ROOT,
        env: process.env,
        stdio: 'stdin-ignore',
      });

      try {
        const gc = await connected;
        assert.ok(Number.isInteger(gc.pid) && gc.pid > 0);
        assert.notEqual(gc.pid, handle.pid);

        if (mode === 'killTree') {
          await handle.killTree(200);
        }

        // Grandchild holds socket open indefinitely; socket 'close' fires immediately when OS reaps grandchild.
        await Promise.race([
          gc.closed,
          new Promise<never>((_, reject) => {
            const t = setTimeout(() => reject(new Error(`Grandchild ${gc.pid} was not reaped (${mode})`)), 5_000);
            t.unref?.();
          }),
        ]);
      } finally {
        await handle.cleanup();
        gcSocket?.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    };

    await runTreeCase('killTree');
    await runTreeCase('naturalLeaderExit');
  });
});
