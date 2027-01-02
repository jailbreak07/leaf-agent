import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { isRateLimitBackoffReason } from '../../cli/src/runner-daemon-helpers.ts';
import {
  AgyStreamJsonDriver,
  OarAcpDriver,
  OarClaudeDriver,
  OarCodexDriver,
  createHarnessDriverRegistry,
  createHarnessSession,
  classifyFailure,
  type DriverInstallation,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessOpenOptions,
  type HarnessSessionSpi,
  type ProcessSpawner,
  type ProcessSpawnRequest,
  type RawRecord,
} from '../../harness/src/index.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { buildAgyChildEnv, ensurePersistentActorHome } from '../src/harness-turn-env.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import {
  ContextWindowExceededError,
  createHostTurnExecutor,
  createModelProvider,
  createRunnerHarnessRegistry,
  DeterministicMockProvider,
  discoverConfiguredRuntimeAgentTypes,
  extractDelegateUsage,
  findPriorAgySession,
  findPriorDelegateSession,
  isContinuationCompatible,
  KeyPoolExhaustedError,
  loadConfiguredLocalRuntimes,
  normalizeApiHarnessModelName,
  normalizeRuntimeMode,
  PiAiModelProvider,
  ProviderHttpError,
  quarantineCollidingRuntimes,
  ReadOnlyLocalStore,
  resolveActorRuntimeMode,
  resolveApiProviderConfigFromEnv,
  resolveHeadlessOpenSecurity,
  resolveNativeHarnessTarget,
  resolvePoolRequireUniqueProxy,
  validateRuntimeIsolation,
  type DelegateExecutionRequest,
  type DelegateExecutor,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ParsedLocalRuntime,
  type PiAiRuntime,
  type PiApiName,
  type ToolDeclaration,
} from '../src/index.ts';
import { classifyError, StreamTruncatedError } from '../src/pi-core/classify.ts';
import { KeyPoolModelProvider, ProviderKeyPool } from '../src/pi-core/key-pool.ts';
import { DEFAULT_TTFT_TIMEOUT_MS, estimateCostCents } from '../src/pi-core/provider.ts';
import { createFakePiAiRuntime, createSequenceDriver } from './helpers/drivers.ts';
import { createKernelWithClient } from './helpers/kernel.ts';
import { makeTmpDir, withTmpDir } from './helpers/tmp.ts';

interface CapturedStreamCall {
  api: PiApiName;
  model: Record<string, unknown>;
  ctx: unknown;
  options: Record<string, unknown>;
}

function createStubNativeDriver(opts: {
  id: string;
  continuationKey: string;
  modelPrefix: string;
  supportsNativeSandbox: boolean;
  frameType: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    contextTokens?: number;
    usageKind?: 'step' | 'turn_total' | 'cumulative_session';
  };
  onOpen?: (openOpts: HarnessOpenOptions, turnPrompt: string) => void;
}): HarnessDriver {
  let seqCounter = 0;
  let sessionCounter = 0;
  const caps: HarnessCapabilities = {
    transport: 'in-process',
    supportsResume: true,
    supportsFork: false,
    supportsSteer: 'cancel_resend',
    supportsInteractiveApprovals: false,
    supportsUserQuestions: false,
    supportsArtifacts: false,
    supportsNativeSandbox: opts.supportsNativeSandbox,
    attribution: 'none',
    queue: { durable: false },
    refusedOptions: {},
  };
  return {
    id: opts.id,
    transport: 'in-process',
    continuationKey: opts.continuationKey,
    matchesModel: (model) => model.trim().toLowerCase().startsWith(`${opts.modelPrefix}/`),
    normalizeModel: (model) => model.trim().slice(opts.modelPrefix.length + 1),
    probe: async (): Promise<DriverInstallation> => ({ driverId: opts.id, transport: 'in-process', available: true }),
    capabilities: () => caps,
    open: async (openOpts): Promise<HarnessSessionSpi> => {
      const sid = openOpts.sessionId ?? `${opts.continuationKey}-sess-${++sessionCounter}`;
      const retained: RawRecord[] = [];
      const observers = new Set<(rec: RawRecord) => void>();
      const emit = (rec: RawRecord) => {
        retained.push(rec);
        for (const fn of [...observers]) fn(rec);
      };
      return {
        driverId: opts.id,
        externalSessionId: sid,
        capabilities: caps,
        setInteractionHandler: () => {},
        records: () => retained,
        subscribeRaw: (obs) => {
          observers.add(obs);
          return () => observers.delete(obs);
        },
        prompt: async (input) => {
          opts.onOpen?.(openOpts, input.text);
          emit({
            kind: 'frame',
            sessionId: sid,
            agentPath: [],
            seq: ++seqCounter,
            receivedAt: Date.now(),
            frameType: `${opts.continuationKey}/started`,
            native: { thread_id: sid },
            events: [{ type: 'session_opened', externalSessionId: sid, resumed: Boolean(openOpts.sessionId) }],
          });
          emit({
            kind: 'frame',
            sessionId: sid,
            agentPath: [],
            seq: ++seqCounter,
            receivedAt: Date.now(),
            frameType: opts.frameType,
            native: { usage: opts.usage },
            events: [
              {
                type: 'usage_updated',
                usage: opts.usage,
                ...(opts.usage.usageKind ? { usageKind: opts.usage.usageKind } : {}),
                ...(opts.usage.contextTokens !== undefined ? { contextTokens: opts.usage.contextTokens } : {}),
              },
              { type: 'turn_ended', outcome: 'completed', finalText: `${opts.id}:ok` },
            ],
          });
          return { ok: true, requestId: input.inputId };
        },
        queue: async (input) => ({ ok: false, code: 'unsupported', message: 'unsupported', requestId: input.inputId }),
        withdraw: async (inputId) => ({ ok: false, code: 'not_queued', message: 'not queued', requestId: inputId }),
        abort: async () => ({ ok: true, requestId: 'abort' }),
        setPermissionMode: async () => ({ ok: true, requestId: 'perm' }),
        dispose: async () => { observers.clear(); },
      };
    },
  };
}

async function createLogServer<T>(): Promise<{ port: number; items: T[]; close: () => Promise<void> }> {
  const items: T[] = [];
  const server = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (c) => { buf += c.toString('utf8'); });
    sock.on('end', () => {
      for (const line of buf.split('\n')) {
        if (line.trim()) items.push(JSON.parse(line) as T);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as net.AddressInfo;
  return {
    port: addr.port,
    items,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function createFakePiAiRuntimeWithUsage(usage?: {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}): { runtime: PiAiRuntime; calls: CapturedStreamCall[] } {
  const calls: CapturedStreamCall[] = [];
  const runtime: PiAiRuntime = {
    normalizeContext: (ctx) => ctx,
    loadApi: async (api) => ({
      stream: (model, ctx, options = {}) => {
        calls.push({ api, model, ctx, options });
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'text_delta', delta: 'ok' };
          },
          async result() {
            return {
              content: [{ type: 'text', text: 'ok' }],
              usage: {
                input: usage?.input ?? 1_000_000,
                output: usage?.output ?? 1_000_000,
                cacheRead: usage?.cacheRead ?? 0,
                cacheWrite: usage?.cacheWrite ?? 0,
              },
              stopReason: 'stop',
            };
          },
        };
      },
    }),
  };
  return { runtime, calls };
}

function baseReq(overrides: Partial<ModelRequest> & { model: string }): ModelRequest {
  return {
    system: 'You are a test actor.',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    ...overrides,
  };
}

describe('Multi-harness decoupling, continuationKey guard, isolation, and multi-pool loading', () => {
  it('generalizes ActorRuntimeMode with model-prefix addressing while remaining backward compatible', () => {
    assert.equal(normalizeRuntimeMode('api'), 'api');
    assert.equal(normalizeRuntimeMode('agy-cli'), 'agy-cli');
    assert.equal(normalizeRuntimeMode('codex-cli'), 'codex-cli');
    assert.equal(normalizeRuntimeMode('codex'), 'codex');
    assert.equal(normalizeRuntimeMode('claude-cli'), 'claude-cli');
    assert.equal(normalizeRuntimeMode('claude'), 'claude');
    assert.equal(normalizeRuntimeMode('harness'), 'harness');
    assert.equal(normalizeRuntimeMode('unsupported-cli'), undefined);

    assert.equal(resolveActorRuntimeMode({ id: 'w1', kind: 'worker', model: 'codex/gpt-6.3-astra' }, { env: {} }), 'codex-cli');
    assert.equal(resolveActorRuntimeMode({ id: 'w2', kind: 'worker', model: 'claude/claude-opus-4-6' }, { env: {} }), 'claude-cli');
    assert.equal(resolveActorRuntimeMode({ id: 'w3', kind: 'worker', model: 'agy/gemini-4-neon' }, { env: {} }), 'agy-cli');
    assert.equal(resolveActorRuntimeMode({ id: 'w4', kind: 'root', model: 'api:openai/gpt-6.3-astra' }, { settings: { rootRuntime: 'agy-cli' }, env: {} }), 'api');
    assert.equal(resolveActorRuntimeMode({ id: 'w5', kind: 'root', model: 'gemini-4-neon' }, { settings: { rootRuntime: 'codex-cli' }, env: {} }), 'codex-cli');
    assert.equal(resolveActorRuntimeMode({ id: 'w6', kind: 'worker', model: 'gemini-4-neon' }, { settings: { projectRuntime: 'codex-cli' }, env: {} }), 'api');

    assert.deepEqual(
      resolveNativeHarnessTarget({ runtimeMode: 'codex-cli', resolvedModelRaw: 'codex/gpt-6.3-astra' }),
      { rawCli: 'codex', engine: 'pool:codex', continuationKey: 'codex', runtimeMode: 'codex-cli' },
    );
    assert.deepEqual(
      resolveNativeHarnessTarget({ runtimeMode: 'claude-cli', resolvedModelRaw: 'claude/claude-opus-4-6' }),
      { rawCli: 'claude', engine: 'pool:claude', continuationKey: 'claude', runtimeMode: 'claude-cli' },
    );
  });

  it('isolates persistent actor HOME dirs per engine while preserving legacy agy-homes/', async () => {
    await withTmpDir('leaf-home-iso-', async (tmpDir) => {
      const dbPath = path.join(tmpDir, 'state.db');
      const seed = path.join(tmpDir, 'seed');
      fs.mkdirSync(seed, { recursive: true });
      fs.writeFileSync(path.join(seed, 'auth.json'), '{}');

      const agyHome = await ensurePersistentActorHome({ seedHomeDir: seed, slotId: 'slot-1', actorId: 'a1', dbPath, engine: 'agy' });
      const codexHome = await ensurePersistentActorHome({ seedHomeDir: seed, slotId: 'slot-1', actorId: 'a1', dbPath, engine: 'codex' });
      const claudeHome = await ensurePersistentActorHome({ seedHomeDir: seed, slotId: 'slot-1', actorId: 'a1', dbPath, engine: 'claude' });

      assert.ok(agyHome.includes(`${path.sep}agy-homes${path.sep}`), `expected legacy agy-homes/, got ${agyHome}`);
      assert.ok(codexHome.includes(`${path.sep}harness-homes${path.sep}codex${path.sep}`), `expected harness-homes/codex/, got ${codexHome}`);
      assert.ok(claudeHome.includes(`${path.sep}harness-homes${path.sep}claude${path.sep}`), `expected harness-homes/claude/, got ${claudeHome}`);
      assert.notEqual(agyHome, codexHome);
      assert.notEqual(codexHome, claudeHome);
    });
  });

  it('prevents cross-engine UUID resume poisoning, avoids OpenAI 2x token inflation, and keeps read_only off full_access on non-agy drivers', async () => {
    const env = await createKernelWithClient('leaf-i3532-e2e-', { groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const { dir: tmpDir, dbPath, tracesDir, sockPath, kClient } = env;

    const agyOpens: Array<{ opts: HarnessOpenOptions; prompt: string }> = [];
    const codexOpens: Array<{ opts: HarnessOpenOptions; prompt: string }> = [];
    const agyStub = createStubNativeDriver({
      id: 'agy-stream-json',
      continuationKey: 'agy',
      modelPrefix: 'agy',
      supportsNativeSandbox: false,
      frameType: 'agy/result',
      usage: { inputTokens: 1_000, outputTokens: 50, cacheReadTokens: 4_000, contextTokens: 5_000, usageKind: 'turn_total' },
      onOpen: (opts, prompt) => agyOpens.push({ opts, prompt }),
    });
    const codexStub = createStubNativeDriver({
      id: 'oar-codex',
      continuationKey: 'codex',
      modelPrefix: 'codex',
      supportsNativeSandbox: true,
      frameType: 'codex/turn.completed',
      usage: {
        inputTokens: 120_000,
        outputTokens: 600,
        cacheReadTokens: 110_000,
        contextTokens: 120_000,
        usageKind: 'turn_total',
      },
      onOpen: (opts, prompt) => codexOpens.push({ opts, prompt }),
    });
    const registry = createHarnessDriverRegistry({
      includeBuiltins: false,
      defaultDriverId: 'agy-stream-json',
      drivers: [
        { driver: agyStub, aliases: ['agy', 'agy-cli'] },
        { driver: codexStub, aliases: ['codex', 'codex-cli'] },
      ],
    });

    try {
      assert.deepEqual(resolveHeadlessOpenSecurity(codexStub, { sandboxMode: 'read_only' }), {
        sandboxMode: 'read_only',
        permissionMode: 'auto',
      });
      assert.deepEqual(resolveHeadlessOpenSecurity(agyStub, { sandboxMode: 'read_only' }), {
        sandboxMode: 'read_only',
        permissionMode: 'full_access',
      });

      assert.equal(isContinuationCompatible('agy', 'codex'), false);
      assert.equal(isContinuationCompatible('codex', 'codex'), true);
      assert.equal(isContinuationCompatible(null, 'codex'), false);
      assert.equal(isContinuationCompatible(null, 'agy'), true);

      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'coder-1', kind: 'worker', name: 'Coder', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir, budgetCents: 10_000 },
      });

      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'coder-1', senderId: 'user', kind: 'user', payload: { text: 'turn 1 on agy' } },
      });
      const r1 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'coder-1', sessionId: 's1',
        sandboxMode: 'read_only', harnessRegistry: registry, compactAtTokens: 180_000,
      });
      assert.equal(r1.status, 'completed');
      assert.equal(r1.externalSessionId, 'agy-sess-1');
      assert.equal(agyOpens[0]?.opts.sandboxMode, 'read_only');
      assert.equal(agyOpens[0]?.opts.permissionMode, 'full_access');

      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'coder-1', kind: 'worker', name: 'Coder', status: 'idle', model: 'codex/gpt-6.3-astra', workDir: tmpDir, budgetCents: 10_000 },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'coder-1', senderId: 'user', kind: 'user', payload: { text: 'turn 2 on codex' } },
      });
      const r2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'coder-1', sessionId: 's2',
        sandboxMode: 'read_only', harnessRegistry: registry, compactAtTokens: 180_000,
      });
      assert.equal(r2.status, 'completed');
      assert.equal(codexOpens.length, 1);
      assert.equal(codexOpens[0]?.opts.sessionId, undefined, 'MUST NOT pass agy UUID to codex resume');
      assert.equal(codexOpens[0]?.opts.model, 'gpt-6.3-astra', 'driver.normalizeModel must strip codex/ prefix');
      assert.equal(codexOpens[0]?.opts.sandboxMode, 'read_only');
      assert.equal(codexOpens[0]?.opts.permissionMode, 'auto', 'read_only on codex must NEVER map to full_access');
      assert.ok(codexOpens[0]?.prompt.includes('<session-continuity-recovery>'));

      const inspectStore = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asstMsgs = inspectStore.messages.listByActor('coder-1').filter((m) => m.role === 'assistant');
        const t2Meta = (asstMsgs[1]?.meta ?? {}) as Record<string, unknown>;
        assert.equal(t2Meta.contextTokens, 120_000);
        assert.equal(t2Meta.continuationKey, 'codex');
        assert.equal(t2Meta.engine, 'pool:codex');
        assert.equal(t2Meta.agySessionId, undefined);
      } finally {
        inspectStore.close();
      }

      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'coder-1', senderId: 'user', kind: 'user', payload: { text: 'turn 3 on codex' } },
      });
      const r3 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'coder-1', sessionId: 's3',
        harnessRegistry: registry, compactAtTokens: 180_000,
      });
      assert.equal(r3.status, 'completed');
      assert.equal(codexOpens[1]?.opts.sessionId, 'codex-sess-1');
      assert.equal(codexOpens[1]?.prompt.includes('<harness-context-threshold>'), false, '120k contextTokens must NOT fire 180k compact threshold');

      const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        assert.equal(findPriorAgySession(store, 'coder-1', 'codex')?.sessionId, 'codex-sess-1');
        assert.equal(findPriorAgySession(store, 'coder-1', 'agy')?.sessionId, null);
      } finally {
        store.close();
      }
    } finally {
      await env.cleanup();
    }
  });

  it('starts a fresh Codex session with every intervening API turn, then resumes that new session', async () => {
    const { dbPath, tracesDir, sockPath, workDir, kClient, store, cleanup } = await createKernelWithClient('leaf-i4985-');
    const actorId = 'api-roundtrip';
    const opens: Array<{ opts: HarnessOpenOptions; prompt: string }> = [];
    const driver = createSequenceDriver({
      id: 'oar-codex', continuationKey: 'codex', modelPrefix: 'codex',
      turns: [{ usage: { inputTokens: 100, outputTokens: 20 } }],
      onOpen: (opts, prompt) => opens.push({ opts, prompt }),
    });
    const harnessRegistry = createHarnessDriverRegistry({
      includeBuiltins: false, defaultDriverId: driver.id,
      drivers: [{ driver, aliases: ['codex', 'codex-cli'] }],
    });
    let apiCalls = 0;
    const provider: ModelProvider = {
      kind: 'openai',
      async generate() {
        const text = `API decision ${++apiCalls}`;
        // Deliver via the test kernel so zeroDeliveryGuard doesn't fold the reply.
        await kClient.request({
          op: 'inbox.post', message: { targetActorId: 'user', senderId: actorId, kind: 'message', payload: { text } },
        });
        return {
          text, toolCalls: [], stopReason: 'stop',
          usage: { inputTokens: 50, outputTokens: 10, costCents: 1 },
        };
      },
    };
    let turn = 0;
    const run = async (model: string, text: string) => {
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: actorId, kind: 'root', name: 'Root', status: 'idle', model, workDir, budgetCents: 5_000 },
      });
      await kClient.request({
        op: 'inbox.post', message: { targetActorId: actorId, senderId: 'user', kind: 'user_message', payload: { text } },
      });
      const result = await runFixtureTurn({
        dbPath, tracesDir, socketPath: sockPath, actorId, sessionId: `roundtrip-${++turn}`, harnessRegistry, provider,
      });
      assert.equal(result.status, 'completed');
    };
    try {
      const cli = 'codex/gpt-6.3-astra';
      await run(cli, 'original CLI request');
      assert.equal(findPriorAgySession(store, actorId, 'codex')?.sessionId, 'codex-sess-1');
      for (let i = 1; i <= 3; i++) await run('api:openai/gpt-6.3-astra', `API question ${i}`);
      assert.equal(apiCalls, 3);
      await run(cli, 'back to CLI');
      assert.equal(opens[1]!.opts.sessionId, undefined);
      const history = opens[1]!.prompt.split('<session-continuity-recovery>')[1]?.split('</session-continuity-recovery>')[0];
      assert.ok(history);
      assert.ok(history.includes('original CLI request'));
      for (let i = 1; i <= 3; i++) {
        assert.ok(history.includes(`API question ${i}`));
        assert.ok(history.includes(`API decision ${i}`));
      }
      const apiRows = store.messages.listByActor(actorId).filter(m => m.meta?.runtimeMode === 'api');
      assert.equal(apiRows.length, 3);
      await run(cli, 'continue on CLI');
      assert.equal(opens[2]!.opts.sessionId, 'codex-sess-2');
    } finally {
      await cleanup();
    }
  });

  it('both CLI lookups stop at API steps including those persisted before runtimeMode', () => {
    const cli = { externalSessionId: 'old-cli', continuationKey: 'codex', contextTokens: 1234 };
    for (const api of [{ runtimeMode: 'api' }, { sessionId: 'internal', prefixHash: 'frozen-prefix' }]) {
      const rows = [cli, api].map((meta, i) => ({
        id: String(i), role: 'assistant', kind: 'assistant', createdAt: i + 1, meta,
      }));
      const store = { messages: { listByActor: () => rows } } as unknown as ReadOnlyLocalStore;
      for (const lookup of [findPriorAgySession, findPriorDelegateSession]) {
        const prior = lookup(store, 'root', 'codex');
        assert.equal(prior?.sessionId, null);
        assert.equal(prior?.incompatibleContinuation, true);
        assert.equal(prior?.lastInputTokens, 0);
      }
    }
  });

  it('rejects a mismatched directory without scanning back to an older matching session', () => {
    const rows = ['/a', '/b'].map((workDir, index) => ({
      id: String(index), role: 'assistant', kind: 'assistant', createdAt: index + 1,
      meta: { workDir, externalSessionId: 'sid-' + index, continuationKey: 'agy' },
    }));
    const store = { messages: { listByActor: () => rows } } as unknown as ReadOnlyLocalStore;
    for (const lookup of [findPriorAgySession, findPriorDelegateSession]) {
      assert.equal(lookup(store, 'root', 'agy', '/a')?.sessionId, null);
      assert.equal(lookup(store, 'root', 'agy', null)?.sessionId, null);
      assert.equal(lookup(store, 'root', 'agy', '/b')?.sessionId, 'sid-1');
      assert.equal(lookup(store, 'root', 'agy')?.sessionId, 'sid-1');
    }
  });

  it('starts a fresh root CLI session after a workspace switch and resumes within each directory', async () => {
    const env = await createKernelWithClient('leaf-i4577-', { groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const { dir: tmpDir, dbPath, tracesDir, sockPath: socketPath, kClient: client } = env;
    const opens: Array<{ opts: HarnessOpenOptions; prompt: string }> = [];
    const driver = createStubNativeDriver({
      id: 'oar-codex', continuationKey: 'codex', modelPrefix: 'codex',
      supportsNativeSandbox: true, frameType: 'codex/turn.completed',
      usage: { inputTokens: 100, outputTokens: 5, usageKind: 'turn_total' },
      onOpen: (opts, prompt) => opens.push({ opts, prompt }),
    });
    const harnessRegistry = createHarnessDriverRegistry({
      includeBuiltins: false, defaultDriverId: driver.id, drivers: [{ driver, aliases: ['codex', 'codex-cli'] }],
    });
    try {
      for (const project of ['a', 'b']) {
        const workDir = path.join(tmpDir, project);
        fs.mkdirSync(workDir);
        await client.request({
          op: 'actor.upsert',
          actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle', model: 'codex/gpt-6', workDir, budgetCents: 10_000 },
        });
        for (const turn of [1, 2]) {
          const sessionId = project + turn;
          await client.request({
            op: 'inbox.post',
            message: { targetActorId: 'root', senderId: 'user', kind: 'user', payload: { text: sessionId } },
          });
          const result = await runTurnLoop({ dbPath, tracesDir, socketPath, actorId: 'root', sessionId, harnessRegistry });
          assert.equal(result.status, 'completed');
          const { opts, prompt } = opens.at(-1)!;
          assert.equal(opts.sessionId, turn === 1 ? undefined : result.externalSessionId);
          assert.equal(result.externalSessionId, project === 'a' ? 'codex-sess-1' : 'codex-sess-2');
          assert.equal(prompt.includes('<leaf-system-context>'), turn === 1);
          assert.doesNotMatch(prompt, /Execution runtime changed/);
          if (turn === 1) assert.ok(prompt.includes(`Working directory: ${workDir}`));
        }
      }
    } finally {
      await env.cleanup();
    }
  });

  it('enforces requireUniqueProxy per pool (OAuth default true, API key pool false) and loads all configured engine pools at host startup', async () => {
    assert.equal(resolvePoolRequireUniqueProxy('agy'), true);
    assert.equal(resolvePoolRequireUniqueProxy('codex'), true);
    assert.equal(resolvePoolRequireUniqueProxy('claude'), true);
    assert.equal(resolvePoolRequireUniqueProxy('openai'), false);
    assert.equal(resolvePoolRequireUniqueProxy('codex', { authType: 'api_key' }), false);
    assert.equal(resolvePoolRequireUniqueProxy('codex', { requireUniqueProxy: false }), false);
    assert.equal(resolvePoolRequireUniqueProxy('custom', { requireUniqueProxy: true }), true);

    await withTmpDir('leaf-multi-pool-', async (tmpDir) => {
      const mkSeed = (name: string) => {
        const p = path.join(tmpDir, name);
        fs.mkdirSync(p, { recursive: true });
        return p;
      };
      const collidingCodex: ParsedLocalRuntime[] = [
        { id: 'codex-1', agentType: 'codex', enabled: true, seedHomeDir: mkSeed('c1') },
        { id: 'codex-2', agentType: 'codex', enabled: true, seedHomeDir: mkSeed('c2') },
      ];
      assert.throws(() => validateRuntimeIsolation('codex', collidingCodex), /upstreamProxyUrl/);
      const quarantinedCodex = quarantineCollidingRuntimes('codex', collidingCodex, { env: {} });
      assert.equal(quarantinedCodex.accepted.length, 1);
      assert.equal(quarantinedCodex.quarantined.length, 1);

      const apiKeyPool: ParsedLocalRuntime[] = [
        { id: 'codex-api-1', agentType: 'codex', enabled: true, seedHomeDir: mkSeed('k1'), requireUniqueProxy: false },
        { id: 'codex-api-2', agentType: 'codex', enabled: true, seedHomeDir: mkSeed('k2'), requireUniqueProxy: false },
      ];
      assert.doesNotThrow(() => validateRuntimeIsolation('codex', apiKeyPool));
      assert.equal(quarantineCollidingRuntimes('codex', apiKeyPool, { env: {} }).accepted.length, 2);

      const poolsPath = path.join(tmpDir, 'slot-pools.json');
      fs.writeFileSync(
        poolsPath,
        JSON.stringify({
          pools: {
            agy: {
              slots: [{ id: 'agy-a', seedHomeDir: mkSeed('agy-a'), upstreamProxyUrl: 'http://127.0.0.1:19201' }],
            },
            codex: {
              requireUniqueProxy: true,
              slots: [
                { id: 'codex-a', seedHomeDir: mkSeed('codex-a'), upstreamProxyUrl: 'http://127.0.0.1:19202' },
                { id: 'codex-b', seedHomeDir: mkSeed('codex-b'), upstreamProxyUrl: 'http://127.0.0.1:19203' },
              ],
            },
            claude: {
              authType: 'api_key',
              slots: [
                { id: 'claude-1', seedHomeDir: mkSeed('claude-1') },
                { id: 'claude-2', seedHomeDir: mkSeed('claude-2') },
              ],
            },
          },
        }),
      );
      const env: NodeJS.ProcessEnv = { LEAF_SLOT_POOLS_FILE: poolsPath };
      assert.deepEqual(discoverConfiguredRuntimeAgentTypes(env), ['agy', 'claude', 'codex']);
      const loaded = loadConfiguredLocalRuntimes(env);
      assert.equal(loaded.accepted.length, 5);
      assert.equal(loaded.quarantined.length, 0);

      const dbPath = path.join(tmpDir, 'state.db');
      const kdb = openKernelDb(dbPath);
      kdb.close();
      const host = await createHostTurnExecutor({
        dbPath,
        tracesDir: path.join(tmpDir, 'traces'),
        socketPath: path.join(tmpDir, 'kernel.sock'),
        workerId: 'runner-multi',
        env,
      });
      try {
        assert.ok(host.runtimeRegistry);
        assert.equal(host.runtimeRegistry!.hasRuntimesFor('agy'), true);
        assert.equal(host.runtimeRegistry!.hasRuntimesFor('codex'), true);
        assert.equal(host.runtimeRegistry!.hasRuntimesFor('claude'), true);
        assert.equal(host.runtimeRegistry!.listProfiles('codex').length, 2);
        assert.equal(host.runtimeRegistry!.listProfiles('claude').length, 2);
      } finally {
        await host.close();
      }
    });
  });
});

describe('end-to-end policy.json multi-engine routing (codex/ and claude/)', () => {
  it('routes a single-line policy.json model change to OarCodexDriver and OarClaudeDriver with resume + cross-engine isolation', async () => {
    const tmpDir = makeTmpDir('leaf-i3532-p2-policy-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const policyPath = path.join(tmpDir, 'policy.json');
    const mockCodexBin = path.join(tmpDir, 'mock-codex.mjs');
    const mockClaudeBin = path.join(tmpDir, 'mock-claude.mjs');
    fs.mkdirSync(tracesDir, { recursive: true });

    const codexLog = await createLogServer<{
      argv: string[]; openMethod: string; openParams: Record<string, unknown>; prompt: string; codexHome?: string; roWriteErr?: string | null;
    }>();
    const claudeLog = await createLogServer<{
      argv: string[]; prompt: string; claudeConfigDir?: string; roWriteErr?: string | null;
    }>();

    // Persistent OAR codex app-server mock (JSON-RPC over stdio)
    fs.writeFileSync(
      mockCodexBin,
      `#!${process.execPath}
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let openMethod = null;
let openParams = null;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    write({ id: msg.id, result: { userAgent: "codex/0.172.0" } });
  } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
    openMethod = msg.method;
    openParams = msg.params;
    const tid = msg.params?.threadId || "codex-thr-101";
    write({ id: msg.id, result: { thread: { id: tid }, model: msg.params?.model || "gpt-6.3-astra" } });
  } else if (msg.method === "turn/start") {
    const text = msg.params?.input?.[0]?.text || "";
    let roWriteErr = null;
    try { fs.writeFileSync(path.join(process.cwd(), "escape.txt"), "nope"); } catch (e) { roWriteErr = e?.code ?? String(e); }
    let sent = false;
    const emitTurn = () => {
      if (sent) return;
      sent = true;
      write({ id: msg.id, result: { turn: { id: "turn-c-1" } } });
      write({ method: "turn/started", params: { threadId: msg.params.threadId, turn: { id: "turn-c-1" } } });
      const compact = { threadId: msg.params.threadId, turnId: "turn-c-1", item: { type: "contextCompaction", id: "op-1" } };
      write({ method: "item/started", params: compact });
      write({ method: "item/completed", params: compact });
      write({ method: "item/agentMessage/delta", params: { threadId: msg.params.threadId, turnId: "turn-c-1", delta: "codex-reply" } });
      write({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: msg.params.threadId,
          turnId: "turn-c-1",
          tokenUsage: {
            total: { inputTokens: 120000, cachedInputTokens: 110000, outputTokens: 400 },
            last: { totalTokens: 120000 },
            modelContextWindow: 200000,
          },
        },
      });
      write({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: "turn-c-1", status: "completed" } } });
    };
    const sock = net.connect(${codexLog.port}, "127.0.0.1", () => {
      sock.end(JSON.stringify({ argv: process.argv.slice(2), openMethod, openParams, prompt: text, codexHome: process.env.CODEX_HOME, roWriteErr }) + "\\n", emitTurn);
    });
    sock.on("error", emitTurn);
  }
});
`,
      { mode: 0o755 },
    );

    // Persistent OAR claude stream-json mock (control_request initialize/get_status/get_usage + user turns)
    fs.writeFileSync(
      mockClaudeBin,
      `#!${process.execPath}
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const sidArg = process.argv.find((a) => a.startsWith("--session-id=") || a.startsWith("--resume="));
const sessionId = sidArg ? sidArg.slice(sidArg.indexOf("=") + 1) : "claude-sid-202";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.type === "control_request") {
    const sub = msg.request?.subtype;
    if (sub === "initialize") {
      write({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { session_id: sessionId, model: "claude-opus-4-6" } } });
    } else if (sub === "get_status") {
      write({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { sections: [{ title: "Session", rows: [{ label: "Session ID", value: sessionId }] }] } } });
    } else if (sub === "get_usage") {
      write({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { session: { model_usage: {} } } } });
    }
  } else if (msg.type === "user") {
    const c = msg.message?.content;
    const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => b?.text ?? "").join("") : "";
    let roWriteErr = null;
    try { fs.writeFileSync(path.join(process.cwd(), "escape.txt"), "nope"); } catch (e) { roWriteErr = e?.code ?? String(e); }
    let sent = false;
    const emitTurn = () => {
      if (sent) return;
      sent = true;
      write({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto" } });
      write({
        type: "assistant",
        message: {
          id: "msg-cl-1",
          content: [{ type: "text", text: "claude-reply" }],
          usage: { input_tokens: 1500, cache_read_input_tokens: 6000, cache_creation_input_tokens: 500, output_tokens: 120 },
        },
      });
      write({
        type: "result",
        subtype: "success",
        session_id: sessionId,
        result: "claude-reply",
        is_error: false,
        total_cost_usd: 0.08,
        modelUsage: { "claude-opus-4-6": { contextWindow: 1000000 } },
        usage: { input_tokens: 1500, cache_read_input_tokens: 6000, cache_creation_input_tokens: 500, output_tokens: 120 },
      });
    };
    const sock = net.connect(${claudeLog.port}, "127.0.0.1", () => {
      sock.end(JSON.stringify({ argv: process.argv.slice(2), prompt: text, claudeConfigDir: process.env.CLAUDE_CONFIG_DIR, roWriteErr }) + "\\n", emitTurn);
    });
    sock.on("error", emitTurn);
  }
});
`,
      { mode: 0o755 },
    );

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);

    const registry = createRunnerHarnessRegistry({
      ...process.env,
      LEAF_MODE: 'local',
      LEAF_SANDBOX_MODE: 'local',
      LEAF_CODEX_BIN: mockCodexBin,
      LEAF_CLAUDE_BIN: mockClaudeBin,
    });

    try {
      await kClient.connect();
      const phases: string[] = [];
      kClient.onLive((ev) => {
        const op = ev.meta?.nativeCompaction as { phase: string } | undefined;
        if (op) phases.push(op.phase);
      });
      await kClient.request({ op: 'live.subscribe' });
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'proj-1',
          kind: 'root',
          name: 'MultiEngine Project',
          status: 'idle',
          model: '',
          workDir: tmpDir,
          budgetCents: 10_000,
        },
      });

      // 1. One-line policy.json -> codex/gpt-6.3-astra (routed to OarCodexDriver)
      fs.writeFileSync(policyPath, JSON.stringify({ schemaVersion: 1, defaultModel: 'codex/gpt-6.3-astra' }));
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-1', senderId: 'user', kind: 'user', payload: { text: 'hello codex' } },
      });
      const r1 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-1', sessionId: 's1',
        sandboxMode: 'read_only', policyFilePath: policyPath, harnessRegistry: registry,
      });
      assert.equal(r1.status, 'completed');
      assert.equal(r1.finalReplyText, 'codex-reply');
      assert.equal(r1.externalSessionId, 'codex-thr-101');

      // 2. Second turn on same policy.json -> resumes codex-thr-101 via `thread/resume`
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-1', senderId: 'user', kind: 'user', payload: { text: 'follow up codex' } },
      });
      const r2 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-1', sessionId: 's2',
        sandboxMode: 'read_only', policyFilePath: policyPath, harnessRegistry: registry,
      });
      assert.equal(r2.status, 'completed');
      assert.equal(r2.externalSessionId, 'codex-thr-101');

      // 3. One-line policy.json switch -> claude/claude-opus-4-6 (routed to OarClaudeDriver)
      fs.writeFileSync(policyPath, JSON.stringify({ schemaVersion: 1, defaultModel: 'claude/claude-opus-4-6' }));
      await new Promise((r) => setTimeout(r, 275));
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-1', senderId: 'user', kind: 'user', payload: { text: 'now switch to claude' } },
      });
      const r3 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-1', sessionId: 's3',
        sandboxMode: 'read_only', policyFilePath: policyPath, harnessRegistry: registry,
      });
      assert.equal(r3.status, 'completed');
      assert.equal(r3.finalReplyText, 'claude-reply');
      assert.ok(r3.externalSessionId && r3.externalSessionId !== 'codex-thr-101');

      // 4. Fourth turn on Claude policy.json -> resumes r3.externalSessionId
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'proj-1', senderId: 'user', kind: 'user', payload: { text: 'follow up claude' } },
      });
      const r4 = await runTurnLoop({
        dbPath, tracesDir, socketPath: sockPath, actorId: 'proj-1', sessionId: 's4',
        sandboxMode: 'read_only', policyFilePath: policyPath, harnessRegistry: registry,
      });
      assert.equal(r4.status, 'completed');
      assert.equal(r4.externalSessionId, r3.externalSessionId);

      const waitDeadline = Date.now() + 2_000;
      while (
        (phases.length < 6 || codexLog.items.length < 2 || claudeLog.items.length < 2) &&
        Date.now() < waitDeadline
      ) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.deepEqual(phases, ['started', 'completed', 'started', 'completed', 'completed', 'completed']);

      // Inspect captured persistent OAR CLI invocations
      assert.equal(codexLog.items.length, 2);
      assert.equal(codexLog.items[0]!.argv[0], 'app-server');
      assert.ok(codexLog.items[0]!.argv.includes('sandbox_mode="read-only"'));
      assert.equal(codexLog.items[0]!.openMethod, 'thread/start');
      assert.equal(codexLog.items[0]!.openParams.model, 'gpt-6.3-astra');
      assert.equal(codexLog.items[1]!.argv[0], 'app-server');
      assert.equal(codexLog.items[1]!.openMethod, 'thread/resume');
      assert.equal(codexLog.items[1]!.openParams.threadId, 'codex-thr-101');

      assert.equal(claudeLog.items.length, 2);
      assert.equal(claudeLog.items[0]!.argv.some((a) => a.startsWith('--resume')), false, 'MUST NOT pass codex thread_id to claude --resume');
      assert.equal(claudeLog.items[0]!.argv[claudeLog.items[0]!.argv.indexOf('--model') + 1], 'claude-opus-4-6');
      assert.equal(claudeLog.items[0]!.argv[claudeLog.items[0]!.argv.indexOf('--permission-mode') + 1], 'dontAsk');
      assert.ok(claudeLog.items[0]!.argv.includes('Bash(ctx post *)'));
      assert.ok(claudeLog.items[0]!.argv.includes('--disallowed-tools'));
      assert.ok(claudeLog.items[0]!.argv.includes('Edit') && claudeLog.items[0]!.argv.includes('Write') && claudeLog.items[0]!.argv.includes('NotebookEdit'));
      assert.equal(claudeLog.items[0]!.argv.includes('--dangerously-skip-permissions'), false);
      assert.ok(claudeLog.items[0]!.prompt.includes('<session-continuity-recovery>'));
      assert.ok(claudeLog.items[1]!.argv.includes(`--resume=${r3.externalSessionId}`));
      // Both OAR drivers reported native compaction on the prior turn. Check the actual CLI inputs.
      for (const { prompt } of [codexLog.items[1]!, claudeLog.items[1]!]) {
        assert.ok(prompt.includes('<leaf-system-context>') && prompt.includes('<memory>'));
        assert.ok(/<\/leaf-system-context>\n\n<world(?:>| \/>)/.test(prompt));
        assert.doesNotMatch(prompt, /<session-continuity-recovery>|<compact-handoff>/);
      }

      // Verify persisted metadata in SQLite store
      const store = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = store.messages.listByActor('proj-1').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 4);
        assert.deepEqual(asst.map((m) => m.meta?.contextWindowTokens), [200_000, 200_000, 1_000_000, 1_000_000]);
        assert.ok(asst.every((m) => m.meta?.sessionCompactSeq === 0));
        assert.equal((asst[0]!.meta as Record<string, unknown>).continuationKey, 'codex');
        assert.equal((asst[0]!.meta as Record<string, unknown>).engine, 'pool:codex');
        assert.equal((asst[0]!.meta as Record<string, unknown>).contextTokens, 120_000);
        assert.equal((asst[2]!.meta as Record<string, unknown>).continuationKey, 'claude');
        assert.equal((asst[2]!.meta as Record<string, unknown>).engine, 'pool:claude');
        assert.equal((asst[2]!.meta as Record<string, unknown>).contextTokens, 8_000);
      } finally {
        store.close();
      }
    } finally {
      await codexLog.close();
      await claudeLog.close();
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('createRunnerHarnessRegistry strips host secrets from defaultEnv, permits root LEAF_ROOT_TOKEN via options.env, and buildAgyChildEnv isolates CODEX_HOME/CLAUDE_CONFIG_DIR', async () => {
    const tmpDir = makeTmpDir('leaf-i3532-p03-sec-');
    const seedDir = path.join(tmpDir, 'seed');
    const mockCodexBin = path.join(tmpDir, 'env-codex.mjs');
    const mockClaudeBin = path.join(tmpDir, 'env-claude.mjs');
    fs.mkdirSync(seedDir, { recursive: true });
    try {
      fs.writeFileSync(
        mockCodexBin,
        `#!${process.execPath}
import crypto from "node:crypto";
import readline from "node:readline";
const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") write({ id: msg.id, result: { userAgent: "codex/0.172.0" } });
  else if (msg.method === "thread/start") write({ id: msg.id, result: { thread: { id: "cx-sec-1" } } });
  else if (msg.method === "turn/start") {
    const tokenHash = process.env.LEAF_ROOT_TOKEN
      ? crypto.createHash("sha256").update(process.env.LEAF_ROOT_TOKEN).digest("hex")
      : null;
    const report = { ...process.env, __LEAF_ROOT_TOKEN_SHA256: tokenHash };
    write({ id: msg.id, result: { turn: { id: "t-sec-1" } } });
    write({ method: "turn/started", params: { threadId: "cx-sec-1", turn: { id: "t-sec-1" } } });
    write({ method: "item/agentMessage/delta", params: { threadId: "cx-sec-1", turnId: "t-sec-1", delta: JSON.stringify(report) } });
    write({ method: "turn/completed", params: { threadId: "cx-sec-1", turn: { id: "t-sec-1", status: "completed" } } });
  }
});
`,
        { mode: 0o755 },
      );

      fs.writeFileSync(
        mockClaudeBin,
        `#!${process.execPath}
import readline from "node:readline";
const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    const out = JSON.stringify(process.env);
    write({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: out }] } });
    write({ type: "result", subtype: "success", result: out, is_error: false });
  }
});
`,
        { mode: 0o755 },
      );

      const hostEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '/usr/bin',
        HOME: '/host/home',
        CODEX_HOME: '/host/codex',
        CLAUDE_CONFIG_DIR: '/host/claude',
        LEAF_CODEX_BIN: mockCodexBin,
        LEAF_CLAUDE_BIN: mockClaudeBin,
        LEAF_ROOT_TOKEN_SECRET: 'super-root-secret',
        LEAF_ROOT_TOKEN: 'leaked-host-root-token',
        LEAF_EXECD_AUTH_TOKEN: 'execd-auth-secret',
        LEAF_FEISHU_APP_SECRET: 'feishu-secret',
        LEAF_OPENAI_KEYS: 'sk-host-openai',
      };

      const registry = createRunnerHarnessRegistry(hostEnv);
      const capturedEnvs: Record<string, NodeJS.ProcessEnv> = {};
      const makeAgySpawner = (): ProcessSpawner => ({
        kind: 'local',
        async spawn(req: ProcessSpawnRequest) {
          capturedEnvs.agy = { ...req.env };
          const ee = new EventEmitter();
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          let closed = false;
          const child = Object.assign(ee, { pid: 55001, stdin, stdout, stderr, exitCode: null as number | null, signalCode: null }) as unknown as ChildProcess;
          const finish = () => {
            if (closed) return;
            closed = true;
            (child as { exitCode: number | null }).exitCode = 0;
            stdout.end();
            stderr.end();
            ee.emit('exit', 0, null);
            ee.emit('close', 0, null);
          };
          setImmediate(finish);
          return { child, pid: 55001, effectiveCwd: req.cwd, async killTree() { finish(); }, async cleanup() { finish(); } };
        },
      });

      const fakeClient = { socketPath: path.join(tmpDir, 'k.sock') } as unknown as Parameters<typeof buildAgyChildEnv>[0]['client'];
      const fakeStore = { dbPath: path.join(tmpDir, 's.db') } as unknown as Parameters<typeof buildAgyChildEnv>[0]['store'];

      const workerEnv = await buildAgyChildEnv({
        baseEnv: hostEnv,
        actor: { id: 'worker-1', kind: 'worker', name: 'W', status: 'idle', model: '', workDir: tmpDir, budgetCents: 100 } as Parameters<typeof buildAgyChildEnv>[0]['actor'],
        client: fakeClient,
        store: fakeStore,
        tracesDir: tmpDir,
        cwd: tmpDir,
        turnId: 't-1',
        runtime: { id: 'slot-1', seedHomeDir: seedDir } as Parameters<typeof buildAgyChildEnv>[0]['runtime'],
        engine: 'codex',
      });
      // buildAgyChildEnv must unconditionally rewrite CODEX_HOME & CLAUDE_CONFIG_DIR under isolated HOME
      assert.ok(workerEnv.HOME && workerEnv.HOME !== '/host/home');
      assert.equal(workerEnv.CODEX_HOME, path.join(workerEnv.HOME, '.codex'));
      assert.equal(workerEnv.CLAUDE_CONFIG_DIR, path.join(workerEnv.HOME, '.claude'));

      // Verify agy-stream-json via spawner
      const agySpi = await registry.require('agy-stream-json').open({ cwd: tmpDir, env: workerEnv as Record<string, string>, spawner: makeAgySpawner() });
      await agySpi.prompt({ inputId: 'in-agy', text: 'ping' });
      await agySpi.dispose();

      // Verify codex & claude via real upstream @botiverse/oar fake CLIs
      for (const drvName of ['codex', 'claude'] as const) {
        const spi = await registry.require(drvName).open({ cwd: tmpDir, env: workerEnv as Record<string, string> });
        const sess = createHarnessSession(spi, { cwd: tmpDir });
        const done = new Promise<string>((resolve, reject) => {
          const t = setTimeout(() => reject(new Error(`${drvName} timed out`)), 5_000);
          t.unref?.();
          const unsub = sess.events((ev) => {
            if (ev.type === 'turn_ended') {
              clearTimeout(t);
              unsub();
              resolve(ev.finalText ?? '{}');
            }
          });
        });
        await sess.prompt({ inputId: `in-${drvName}`, text: 'ping' });
        capturedEnvs[drvName] = JSON.parse(await done) as NodeJS.ProcessEnv;
        await sess.dispose();
      }

      for (const drvName of ['agy', 'codex', 'claude'] as const) {
        const spawned = capturedEnvs[drvName]!;
        assert.equal(spawned.LEAF_ROOT_TOKEN_SECRET, undefined, `${drvName} must not receive LEAF_ROOT_TOKEN_SECRET`);
        assert.equal(spawned.LEAF_ROOT_TOKEN, undefined, `${drvName} worker must not receive LEAF_ROOT_TOKEN`);
        assert.equal(spawned.LEAF_EXECD_AUTH_TOKEN, undefined, `${drvName} must not receive LEAF_EXECD_AUTH_TOKEN`);
        assert.equal(spawned.LEAF_FEISHU_APP_SECRET, undefined, `${drvName} must not receive LEAF_FEISHU_APP_SECRET`);
        assert.equal(spawned.LEAF_OPENAI_KEYS, undefined, `${drvName} must not receive LEAF_OPENAI_KEYS`);
      }

      // Root actor receives minted LEAF_ROOT_TOKEN via options.env, while LEAF_ROOT_TOKEN_SECRET stays stripped
      const rootEnv = await buildAgyChildEnv({
        baseEnv: hostEnv,
        actor: { id: 'root', kind: 'root', name: 'Root', status: 'idle', model: '', workDir: tmpDir, budgetCents: 100 } as Parameters<typeof buildAgyChildEnv>[0]['actor'],
        client: fakeClient,
        store: fakeStore,
        tracesDir: tmpDir,
        cwd: tmpDir,
        turnId: 't-2',
        runtime: null,
        engine: 'codex',
      });
      assert.ok(rootEnv.LEAF_ROOT_TOKEN && rootEnv.LEAF_ROOT_TOKEN !== 'leaked-host-root-token');
      const rootSpi = await registry.require('codex').open({ cwd: tmpDir, env: rootEnv as Record<string, string> });
      const rootSess = createHarnessSession(rootSpi, { cwd: tmpDir });
      const rootDone = new Promise<string>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('root-codex timed out')), 5_000);
        t.unref?.();
        const unsub = rootSess.events((ev) => {
          if (ev.type === 'turn_ended') {
            clearTimeout(t);
            unsub();
            resolve(ev.finalText ?? '{}');
          }
        });
      });
      await rootSess.prompt({ inputId: 'in-root', text: 'ping' });
      const rootSpawned = JSON.parse(await rootDone) as Record<string, string | null | undefined>;
      await rootSess.dispose();
      const expectedHash = crypto.createHash('sha256').update(rootEnv.LEAF_ROOT_TOKEN!).digest('hex');
      assert.equal(rootSpawned.__LEAF_ROOT_TOKEN_SHA256, expectedHash, 'Root actor child process MUST receive minted LEAF_ROOT_TOKEN');
      assert.equal(rootSpawned.LEAF_ROOT_TOKEN_SECRET, undefined);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('pi-core gpt-6*, xhigh/max effort, and Responses background opt-in', () => {
  it('recognizes gpt-6* models (max_completion_tokens, reasoning=true, api: prefix) and applies gpt-6 pricing with overrides', async () => {
    const { runtime, calls } = createFakePiAiRuntimeWithUsage({ input: 1_000_000, output: 1_000_000 });
    const openaiChat = createModelProvider({
      kind: 'openai',
      apiKey: 'sk-test',
      apiMode: 'chat',
      env: {},
      retry: false,
      piAiRuntime: runtime,
    });

    const gpt6Models = ['gpt-6', 'gpt-6-mini', 'gpt-6.3-astra', 'openai/gpt-6.3-astra', 'api:openai/gpt-6.3-astra'];
    for (const model of gpt6Models) {
      await openaiChat.generate(baseReq({ model }));
    }
    // Non-gpt-6 controls: gpt-4o and gpt-60-preview must keep max_tokens and reasoning=false when effort is unset
    await openaiChat.generate(baseReq({ model: 'gpt-4o' }));
    await openaiChat.generate(baseReq({ model: 'gpt-60-preview' }));

    assert.equal(calls.length, gpt6Models.length + 2);
    for (let i = 0; i < gpt6Models.length; i += 1) {
      const call = calls[i]!;
      const compat = call.model.compat as Record<string, unknown>;
      assert.equal(call.api, 'openai-completions');
      assert.equal(
        compat.maxTokensField,
        'max_completion_tokens',
        `expected max_completion_tokens for ${gpt6Models[i]}`,
      );
      assert.equal(call.model.reasoning, true, `expected model.reasoning=true for ${gpt6Models[i]}`);
    }
    assert.equal(calls[3]!.model.id, 'openai/gpt-6.3-astra');
    assert.equal(calls[4]!.model.id, 'gpt-6.3-astra');
    assert.equal(calls[4]!.model.name, 'gpt-6.3-astra');

    // Control assertions
    assert.equal((calls[5]!.model.compat as Record<string, unknown>).maxTokensField, 'max_tokens');
    assert.equal(calls[5]!.model.reasoning, false);
    assert.equal((calls[6]!.model.compat as Record<string, unknown>).maxTokensField, 'max_tokens');
    assert.equal(calls[6]!.model.reasoning, false);

    // Explicit effort='off' still keeps model.reasoning=true for gpt-6.3-astra on Responses API
    const openaiResp = createModelProvider({
      kind: 'openai',
      apiKey: 'sk-test',
      apiMode: 'responses',
      env: {},
      retry: false,
      piAiRuntime: runtime,
    });
    const respRes = await openaiResp.generate(baseReq({ model: 'api:openai/gpt-6.3-astra', reasoningEffort: 'off' }));
    const lastCall = calls[calls.length - 1]!;
    assert.equal(lastCall.api, 'openai-responses');
    assert.equal(lastCall.model.id, 'gpt-6.3-astra');
    assert.equal(lastCall.model.reasoning, true);
    assert.equal(lastCall.options.reasoningEffort, undefined);

    // Pricing: gpt-6.3, gpt-6-mini, and gpt-6 hit distinct DEFAULT_PRICING entries (not fallback [250, 1000])
    assert.equal(estimateCostCents('openai', 'gpt-6.3-astra', 1_000_000, 1_000_000, { env: {} }), 1800);
    assert.equal(estimateCostCents('openai', 'api:openai/gpt-6.3-astra', 1_000_000, 1_000_000, { env: {} }), 1800);
    assert.equal(respRes.usage.costCents, 1800);
    assert.equal(estimateCostCents('openai', 'gpt-6-mini', 1_000_000, 1_000_000, { env: {} }), 270);
    assert.equal(estimateCostCents('openai', 'gpt-6', 1_000_000, 1_000_000, { env: {} }), 1500);
    assert.equal(
      estimateCostCents('openai', 'gpt-6.3-astra', 0, 0, { env: {}, cacheReadTokens: 1_000_000 }),
      30,
      'gpt-6.3 cacheRead rate must be 30 cents / 1M tokens (distinct from 125 fallback)',
    );

    // LEAF_MODEL_PRICING_JSON override still wins over DEFAULT_PRICING
    const envOverride = {
      LEAF_MODEL_PRICING_JSON: JSON.stringify({
        'gpt-6.3-astra': { inputPerMillionCents: 410, outputPerMillionCents: 2090, cacheReadPerMillionCents: 41 },
      }),
    };
    assert.equal(estimateCostCents('openai', 'gpt-6.3-astra', 1_000_000, 1_000_000, { env: envOverride }), 2500);
    assert.equal(estimateCostCents('openai', 'api:openai/gpt-6.3-astra', 1_000_000, 1_000_000, { env: envOverride }), 2500);

    // Explicit opts.pricing wins over LEAF_MODEL_PRICING_JSON
    assert.equal(
      estimateCostCents('openai', 'gpt-6.3-astra', 1_000_000, 1_000_000, {
        env: envOverride,
        pricing: { 'gpt-6.3-astra': { inputPerMillionCents: 500, outputPerMillionCents: 2500 } },
      }),
      3000,
    );
  });

  it('preserves xhigh and max reasoningEffort across OpenAI, Anthropic, and Google Gemini without regressing medium', async () => {
    // 1. OpenAI (chat completions + responses): preserves low/medium/high/xhigh, maps max -> xhigh
    {
      const { runtime, calls } = createFakePiAiRuntimeWithUsage();
      const chat = createModelProvider({
        kind: 'openai',
        apiKey: 'sk-test',
        apiMode: 'chat',
        env: {},
        retry: false,
        piAiRuntime: runtime,
      });
      const responses = createModelProvider({
        kind: 'openai',
        apiKey: 'sk-test',
        apiMode: 'responses',
        env: {},
        retry: false,
        piAiRuntime: runtime,
      });

      const cases: Array<[ModelRequest['reasoningEffort'], string]> = [
        ['low', 'low'],
        ['medium', 'medium'],
        ['high', 'high'],
        ['xhigh', 'xhigh'],
        ['max', 'xhigh'],
      ];
      for (const [input, expected] of cases) {
        await chat.generate(baseReq({ model: 'gpt-6.3-astra', reasoningEffort: input }));
        assert.equal(calls[calls.length - 1]!.options.reasoningEffort, expected);
        await responses.generate(baseReq({ model: 'gpt-6.3-astra', reasoningEffort: input }));
        assert.equal(calls[calls.length - 1]!.options.reasoningEffort, expected);
      }

      // Env fallback also preserves xhigh and maps max -> xhigh
      const envXhigh = createModelProvider({
        kind: 'openai',
        apiKey: 'sk-test',
        apiMode: 'responses',
        env: { LEAF_REASONING_EFFORT: 'xhigh' },
        retry: false,
        piAiRuntime: runtime,
      });
      await envXhigh.generate(baseReq({ model: 'gpt-6.3-astra' }));
      assert.equal(calls[calls.length - 1]!.options.reasoningEffort, 'xhigh');

      const envMax = createModelProvider({
        kind: 'openai',
        apiKey: 'sk-test',
        apiMode: 'responses',
        env: { LEAF_REASONING_EFFORT: 'MAX' },
        retry: false,
        piAiRuntime: runtime,
      });
      await envMax.generate(baseReq({ model: 'gpt-6.3-astra' }));
      assert.equal(calls[calls.length - 1]!.options.reasoningEffort, 'xhigh');
    }

    // 2. Anthropic: expanded budget map (low=2048, medium=8192, high=16384, xhigh=24576, max=32768) & maxTokens floor
    {
      const { runtime, calls } = createFakePiAiRuntimeWithUsage();
      const anthropic = createModelProvider({
        kind: 'anthropic',
        apiKey: 'sk-' + 'ant-test',
        env: {},
        retry: false,
        piAiRuntime: runtime,
      });

      const cases: Array<[ModelRequest['reasoningEffort'], number, number | undefined, number]> = [
        ['low', 2048, 100, 2048 + 4096],
        ['medium', 8192, 32, 8192 + 4096],
        ['high', 16384, 32, 16384 + 4096],
        ['xhigh', 24576, 32, 24576 + 4096],
        ['max', 32768, undefined, 32768 + 4096], // exceeds default 32768 baseMaxTokens
      ];
      for (const [effort, expectedBudget, reqMaxTokens, expectedMaxTokens] of cases) {
        await anthropic.generate(baseReq({ model: 'claude-sonnet-4-5', reasoningEffort: effort, maxTokens: reqMaxTokens }));
        const last = calls[calls.length - 1]!;
        assert.equal(last.options.thinkingEnabled, true);
        assert.equal(last.options.thinkingBudgetTokens, expectedBudget);
        assert.equal(last.options.maxTokens, expectedMaxTokens);
        assert.equal(last.model.maxTokens, expectedMaxTokens);
      }

      await anthropic.generate(baseReq({ model: 'claude-sonnet-4-5', reasoningEffort: 'off' }));
      assert.equal(calls[calls.length - 1]!.options.thinkingEnabled, false);
    }

    // 3. Google Gemini: level-based maps xhigh|max -> HIGH; budget-based uses expanded budget map
    {
      const { runtime, calls } = createFakePiAiRuntimeWithUsage();
      const gemini = createModelProvider({
        kind: 'gemini',
        apiKey: 'AI' + 'za-test',
        env: {},
        retry: false,
        piAiRuntime: runtime,
      });

      // Level-based (gemini-4-neon)
      const levelCases: Array<[ModelRequest['reasoningEffort'], string]> = [
        ['low', 'LOW'],
        ['medium', 'MEDIUM'],
        ['high', 'HIGH'],
        ['xhigh', 'HIGH'],
        ['max', 'HIGH'],
      ];
      for (const [effort, expectedLevel] of levelCases) {
        await gemini.generate(baseReq({ model: 'gemini-4-neon', reasoningEffort: effort }));
        assert.deepEqual(calls[calls.length - 1]!.options.thinking, { enabled: true, level: expectedLevel });
      }

      // Budget-based (gemini-2.5-pro): allows full 32768 on max
      const budgetCases: Array<[ModelRequest['reasoningEffort'], number]> = [
        ['low', 2048],
        ['medium', 8192],
        ['high', 16384],
        ['xhigh', 24576],
        ['max', 32768],
      ];
      for (const [effort, expectedBudget] of budgetCases) {
        await gemini.generate(baseReq({ model: 'gemini-2.5-pro', reasoningEffort: effort }));
        const last = calls[calls.length - 1]!;
        assert.deepEqual(last.options.thinking, { enabled: true, budgetTokens: expectedBudget });
        assert.ok(Number(last.options.maxTokens) >= expectedBudget + 4096);
      }

      // Budget-based (gemini-2.5-flash): clamps max thinkingBudget to 24576 upper bound
      const flashBudgetCases: Array<[ModelRequest['reasoningEffort'], number, number | undefined, number]> = [
        ['high', 16384, undefined, 32768],
        ['xhigh', 24576, 100, 24576 + 4096],
        ['max', 24576, 100, 24576 + 4096],
      ];
      for (const [effort, expectedBudget, reqMaxTokens, expectedMaxTokens] of flashBudgetCases) {
        await gemini.generate(baseReq({ model: 'gemini-2.5-flash', reasoningEffort: effort, maxTokens: reqMaxTokens }));
        const last = calls[calls.length - 1]!;
        assert.deepEqual(last.options.thinking, { enabled: true, budgetTokens: expectedBudget });
        assert.equal(last.options.maxTokens, expectedMaxTokens);
      }
    }
  });

  it('supports OpenAI Responses API background: true opt-in with precedence, onPayload composition, and zero leakage to other APIs', async () => {
    type OnPayloadFn = (
      payload: Record<string, unknown>,
      model: Record<string, unknown>,
    ) => Promise<Record<string, unknown> | undefined>;

    // 1. Default is false (onPayload omitted when caller does not supply one)
    {
      const { runtime, calls } = createFakePiAiRuntimeWithUsage();
      const provider = createModelProvider({
        kind: 'openai',
        apiKey: 'sk-test',
        apiMode: 'responses',
        env: {},
        retry: false,
        piAiRuntime: runtime,
      });
      await provider.generate(baseReq({ model: 'gpt-6.3-astra' }));
      assert.equal(calls[0]!.api, 'openai-responses');
      assert.equal(calls[0]!.options.onPayload, undefined, 'background must default to false without wiring onPayload');
    }

    // 2. Opt-in via req.background: true flips pi-ai default store: false -> store: true without mutating original;
    //    background: false preserves store: false
    {
      const { runtime, calls } = createFakePiAiRuntimeWithUsage();
      const provider = createModelProvider({
        kind: 'openai',
        apiKey: 'sk-test',
        apiMode: 'responses',
        env: {},
        retry: false,
        piAiRuntime: runtime,
      });
      await provider.generate(baseReq({ model: 'gpt-6.3-astra', background: true }));
      const onPayload = calls[0]!.options.onPayload as OnPayloadFn;
      assert.equal(typeof onPayload, 'function');
      const original = { model: 'gpt-6.3-astra', input: [{ role: 'user', content: 'hi' }], store: false };
      const patched = await onPayload(original, calls[0]!.model);
      assert.deepEqual(patched, { ...original, store: true, background: true });
      assert.equal('background' in original, false, 'must not mutate input payload in-place');
      assert.equal(original.store, false, 'must not mutate original store flag in-place');

      // background: false keeps store: false intact even when caller supplies onPayload
      let seenWithBackgroundFalse: Record<string, unknown> | undefined;
      await provider.generate(
        baseReq({
          model: 'gpt-6.3-astra',
          background: false,
          onPayload: (payload) => {
            seenWithBackgroundFalse = { ...payload };
            return undefined;
          },
        }),
      );
      const onPayloadDisabled = calls[1]!.options.onPayload as OnPayloadFn;
      const disabledInput = { model: 'gpt-6.3-astra', store: false };
      const disabledOut = await onPayloadDisabled(disabledInput, calls[1]!.model);
      assert.equal(seenWithBackgroundFalse?.store, false, 'background=false must preserve store: false');
      assert.equal(seenWithBackgroundFalse?.background, undefined);
      assert.equal(disabledOut, undefined);
    }

    // 3. Opt-in via config.background and config.openaiBackground (including custom/openai-compatible + real KeyPoolModelProvider)
    for (const cfg of [
      { kind: 'openai' as const, apiMode: 'responses' as const, background: true },
      { kind: 'openai' as const, apiMode: 'responses' as const, openaiBackground: true },
      { kind: 'custom' as const, apiMode: 'responses' as const, background: true },
      { kind: 'openai-compatible' as const, apiMode: 'responses' as const, openaiBackground: true },
    ]) {
      const { runtime, calls } = createFakePiAiRuntimeWithUsage();
      const provider = createModelProvider({
        ...cfg,
        apiKey: 'sk-test',
        env: {},
        retry: false,
        piAiRuntime: runtime,
      });
      await provider.generate(baseReq({ model: 'gpt-6.3-astra' }));
      const onPayload = calls[0]!.options.onPayload as OnPayloadFn;
      assert.equal(typeof onPayload, 'function');
      const patched = await onPayload({ model: 'gpt-6.3-astra', store: false }, calls[0]!.model);
      assert.deepEqual(patched, { model: 'gpt-6.3-astra', store: true, background: true });

      // req.background: false overrides config background=true
      await provider.generate(baseReq({ model: 'gpt-6.3-astra', background: false }));
      assert.equal(calls[1]!.options.onPayload, undefined, 'req.background=false must override config');
    }

    // Real KeyPoolModelProvider branch via keyPoolConfig forwards background: true and store: false -> true
    {
      const { runtime, calls } = createFakePiAiRuntimeWithUsage();
      const pooledProvider = createModelProvider({
        kind: 'openai',
        apiMode: 'responses',
        background: true,
        keyPoolConfig: {
          slots: [
            { id: 'slot-1', apiKey: 'sk-slot-1' },
            { id: 'slot-2', apiKey: 'sk-slot-2' },
          ],
        },
        env: {},
        retry: false,
        piAiRuntime: runtime,
      });
      assert.ok(pooledProvider instanceof KeyPoolModelProvider, 'expected real KeyPoolModelProvider instance');
      await pooledProvider.generate(baseReq({ model: 'gpt-6.3-astra' }));
      assert.equal(calls[0]!.api, 'openai-responses');
      assert.equal(calls[0]!.options.apiKey, 'sk-slot-1');
      const pooledOnPayload = calls[0]!.options.onPayload as OnPayloadFn;
      assert.equal(typeof pooledOnPayload, 'function');
      const pooledPatched = await pooledOnPayload({ model: 'gpt-6.3-astra', store: false }, calls[0]!.model);
      assert.deepEqual(pooledPatched, { model: 'gpt-6.3-astra', store: true, background: true });

      await pooledProvider.generate(baseReq({ model: 'gpt-6.3-astra', background: false }));
      assert.equal(calls[1]!.options.onPayload, undefined, 'req.background=false must override pooled config');
    }

    // config.background: false overrides config.openaiBackground: true
    {
      const { runtime, calls } = createFakePiAiRuntimeWithUsage();
      const provider = createModelProvider({
        kind: 'openai',
        apiKey: 'sk-test',
        apiMode: 'responses',
        background: false,
        openaiBackground: true,
        env: {},
        retry: false,
        piAiRuntime: runtime,
      });
      await provider.generate(baseReq({ model: 'gpt-6.3-astra' }));
      assert.equal(calls[0]!.options.onPayload, undefined, 'config.background=false must override config.openaiBackground=true');
    }

    // 4. Env fallback LEAF_OPENAI_RESPONSES_BACKGROUND ('1'/'true'/'yes' vs '0'/'false'/'no') and precedence
    for (const truthy of ['1', 'true', 'TRUE', 'yes', ' Yes ']) {
      const { runtime, calls } = createFakePiAiRuntimeWithUsage();
      const provider = createModelProvider({
        kind: 'openai',
        apiKey: 'sk-test',
        apiMode: 'responses',
        env: { LEAF_OPENAI_RESPONSES_BACKGROUND: truthy },
        retry: false,
        piAiRuntime: runtime,
      });
      await provider.generate(baseReq({ model: 'gpt-6.3-astra' }));
      const patched = await (calls[0]!.options.onPayload as OnPayloadFn)({ model: 'gpt-6.3-astra' }, calls[0]!.model);
      assert.equal(patched?.background, true, `expected env=${truthy} to enable background`);

      // req.background: false overrides env truthy
      await provider.generate(baseReq({ model: 'gpt-6.3-astra', background: false }));
      assert.equal(calls[1]!.options.onPayload, undefined, `req.background=false must override env=${truthy}`);
    }

    for (const falsy of ['0', 'false', 'FALSE', 'no', '', 'invalid']) {
      const { runtime, calls } = createFakePiAiRuntimeWithUsage();
      const provider = createModelProvider({
        kind: 'openai',
        apiKey: 'sk-test',
        apiMode: 'responses',
        env: { LEAF_OPENAI_RESPONSES_BACKGROUND: falsy },
        retry: false,
        piAiRuntime: runtime,
      });
      await provider.generate(baseReq({ model: 'gpt-6.3-astra' }));
      assert.equal(calls[0]!.options.onPayload, undefined, `expected env=${falsy} to keep background disabled`);
    }

    // config.background: false overrides env='1'; req.background: true overrides config.background: false
    {
      const { runtime, calls } = createFakePiAiRuntimeWithUsage();
      const provider = createModelProvider({
        kind: 'openai',
        apiKey: 'sk-test',
        apiMode: 'responses',
        background: false,
        env: { LEAF_OPENAI_RESPONSES_BACKGROUND: '1' },
        retry: false,
        piAiRuntime: runtime,
      });
      await provider.generate(baseReq({ model: 'gpt-6.3-astra' }));
      assert.equal(calls[0]!.options.onPayload, undefined, 'config.background=false must override env=1');

      await provider.generate(baseReq({ model: 'gpt-6.3-astra', background: true }));
      const patched = await (calls[1]!.options.onPayload as OnPayloadFn)({ model: 'gpt-6.3-astra' }, calls[1]!.model);
      assert.equal(patched?.background, true, 'req.background=true must override config.background=false');
    }

    // 5. Composition with caller req.onPayload (void return, in-place mutation + undefined return, and custom transformed return)
    {
      const { runtime, calls } = createFakePiAiRuntimeWithUsage();
      const provider = createModelProvider({
        kind: 'openai',
        apiKey: 'sk-test',
        apiMode: 'responses',
        background: true,
        env: {},
        retry: false,
        piAiRuntime: runtime,
      });

      const observed: Array<Record<string, unknown>> = [];
      await provider.generate(
        baseReq({
          model: 'gpt-6.3-astra',
          onPayload: (payload) => {
            observed.push({ ...payload });
            payload.metadata = { mutatedInPlace: true };
            return undefined;
          },
        }),
      );
      const rawInput = { model: 'gpt-6.3-astra', store: false };
      const outVoid = await (calls[0]!.options.onPayload as OnPayloadFn)(rawInput, calls[0]!.model);
      assert.deepEqual(observed[0], { model: 'gpt-6.3-astra', store: true, background: true });
      assert.deepEqual(
        outVoid,
        { model: 'gpt-6.3-astra', store: true, background: true, metadata: { mutatedInPlace: true } },
        'must return nextPayload preserving background: true, store: true, and caller in-place mutations',
      );
      assert.equal(rawInput.store, false, 'original input payload must remain unmutated');

      await provider.generate(
        baseReq({
          model: 'gpt-6.3-astra',
          onPayload: async (payload) => ({ ...payload, metadata: { trace: 'slice-b' } }),
        }),
      );
      const outTransformed = await (calls[1]!.options.onPayload as OnPayloadFn)({ model: 'gpt-6.3-astra', store: false }, calls[1]!.model);
      assert.deepEqual(outTransformed, {
        model: 'gpt-6.3-astra',
        store: true,
        background: true,
        metadata: { trace: 'slice-b' },
      });
    }

    // 6. Non-responses APIs MUST NOT inject background: true even when req.background=true & env='1'
    {
      const { runtime, calls } = createFakePiAiRuntimeWithUsage();
      const nonResponsesProviders = [
        new PiAiModelProvider({
          kind: 'openai',
          api: 'openai-completions',
          apiKey: 'sk-test',
          background: true,
          env: { LEAF_OPENAI_RESPONSES_BACKGROUND: '1' },
          retry: false,
          piAiRuntime: runtime,
        }),
        new PiAiModelProvider({
          kind: 'anthropic',
          api: 'anthropic-messages',
          apiKey: 'sk-' + 'ant-test',
          background: true,
          env: { LEAF_OPENAI_RESPONSES_BACKGROUND: '1' },
          retry: false,
          piAiRuntime: runtime,
        }),
        new PiAiModelProvider({
          kind: 'gemini',
          api: 'google-generative-ai',
          apiKey: 'AI' + 'za-test',
          background: true,
          env: { LEAF_OPENAI_RESPONSES_BACKGROUND: '1' },
          retry: false,
          piAiRuntime: runtime,
        }),
      ];

      for (const provider of nonResponsesProviders) {
        let seenByCaller: Record<string, unknown> | undefined;
        await provider.generate(
          baseReq({
            model: provider.kind === 'gemini' ? 'gemini-4-neon' : provider.kind === 'anthropic' ? 'claude-sonnet-4-5' : 'gpt-6.3-astra',
            background: true,
            onPayload: (payload) => {
              seenByCaller = payload;
            },
          }),
        );
        const last = calls[calls.length - 1]!;
        const fn = last.options.onPayload as OnPayloadFn;
        const result = await fn({ model: 'x' }, last.model);
        assert.equal(seenByCaller?.background, undefined, `${last.api} must not receive background: true`);
        assert.equal(result, undefined, `${last.api} must not return background-injected payload`);
      }

      // Without caller onPayload, openai-completions and anthropic-messages do not even wire onPayload
      await nonResponsesProviders[0]!.generate(baseReq({ model: 'gpt-6.3-astra', background: true }));
      assert.equal(calls[calls.length - 1]!.options.onPayload, undefined);
      await nonResponsesProviders[1]!.generate(baseReq({ model: 'claude-sonnet-4-5', background: true }));
      assert.equal(calls[calls.length - 1]!.options.onPayload, undefined);
    }
  });

  it('disables default 60s TTFT watchdog for Responses background: true while honoring explicit ttftTimeoutMs and LEAF_LLM_TTFT_TIMEOUT_MS', async () => {
    const createStallingRuntime = (delayBeforeFirstChunkMs: number): PiAiRuntime => ({
      normalizeContext: (ctx) => ctx,
      loadApi: async () => ({
        stream: (_model, _ctx, options = {}) => {
          const signal = options.signal as AbortSignal | undefined;
          return {
            async *[Symbol.asyncIterator]() {
              await new Promise<void>((resolve, reject) => {
                if (signal?.aborted) {
                  reject(signal.reason ?? new Error('aborted'));
                  return;
                }
                const timer = setTimeout(() => {
                  signal?.removeEventListener('abort', onAbort);
                  resolve();
                }, delayBeforeFirstChunkMs);
                const onAbort = () => {
                  clearTimeout(timer);
                  reject(signal?.reason ?? new Error('aborted'));
                };
                signal?.addEventListener('abort', onAbort, { once: true });
              });
              yield { type: 'text_delta', delta: 'ok' };
            },
            async result() {
              return {
                content: [{ type: 'text', text: 'ok' }],
                usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
                stopReason: 'stop',
              };
            },
          };
        },
      }),
    });

    // 1. Default ttftTimeoutMs: background=false arms DEFAULT_TTFT_TIMEOUT_MS (60s), background=true skips it
    {
      const scheduledDelays: number[] = [];
      const origSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
        if (typeof delay === 'number') scheduledDelays.push(delay);
        return origSetTimeout(fn, delay, ...args);
      }) as typeof setTimeout;
      try {
        const provider = createModelProvider({
          kind: 'openai',
          apiKey: 'sk-test',
          apiMode: 'responses',
          env: {},
          retry: false,
          piAiRuntime: createStallingRuntime(15),
        });

        await provider.generate(baseReq({ model: 'gpt-6.3-astra', background: false }));
        assert.ok(
          scheduledDelays.includes(DEFAULT_TTFT_TIMEOUT_MS),
          `expected default 60s TTFT watchdog for background=false, got delays=${JSON.stringify(scheduledDelays)}`,
        );

        scheduledDelays.length = 0;
        const bgRes = await provider.generate(baseReq({ model: 'gpt-6.3-astra', background: true }));
        assert.equal(bgRes.text, 'ok');
        assert.equal(
          scheduledDelays.includes(DEFAULT_TTFT_TIMEOUT_MS),
          false,
          `expected default 60s TTFT watchdog disabled for background=true, got delays=${JSON.stringify(scheduledDelays)}`,
        );
      } finally {
        globalThis.setTimeout = origSetTimeout;
      }
    }

    // 2. Explicit opts.ttftTimeoutMs still enforces stream_ttft_timeout even when background: true
    {
      const provider = createModelProvider({
        kind: 'openai',
        apiKey: 'sk-test',
        apiMode: 'responses',
        background: true,
        ttftTimeoutMs: 30,
        env: {},
        retry: false,
        piAiRuntime: createStallingRuntime(300),
      });
      await assert.rejects(
        () => provider.generate(baseReq({ model: 'gpt-6.3-astra' })),
        (err: unknown) => {
          assert.ok(err instanceof StreamTruncatedError, `expected StreamTruncatedError, got ${String(err)}`);
          assert.equal(err.reason, 'stream_ttft_timeout');
          return true;
        },
      );
    }

    // 3. Explicit LEAF_LLM_TTFT_TIMEOUT_MS env var still enforces stream_ttft_timeout even when background: true
    {
      const provider = createModelProvider({
        kind: 'openai',
        apiKey: 'sk-test',
        apiMode: 'responses',
        background: true,
        env: { LEAF_LLM_TTFT_TIMEOUT_MS: '30' },
        retry: false,
        piAiRuntime: createStallingRuntime(300),
      });
      await assert.rejects(
        () => provider.generate(baseReq({ model: 'gpt-6.3-astra' })),
        (err: unknown) => {
          assert.ok(err instanceof StreamTruncatedError, `expected StreamTruncatedError, got ${String(err)}`);
          assert.equal(err.reason, 'stream_ttft_timeout');
          return true;
        },
      );
    }
  });
});

describe('API provider routing and native driver isolation', () => {
  async function send(model: string, env: NodeJS.ProcessEnv, piAiRuntime: PiAiRuntime) {
    const resolved = resolveApiProviderConfigFromEnv({ model, env, piAiRuntime, retry: false });
    assert.ok(resolved.hasCredentials && resolved.upstreamModel);
    return createModelProvider(resolved.config).generate(baseReq({ model: resolved.upstreamModel }));
  }

  it('1. resolves generic Base URL + API Key across openai, anthropic, gemini, and custom/openai-compatible via piAiRuntime', async () => {
    assert.equal(normalizeApiHarnessModelName('api:openai/gpt-6.3-astra'), 'openai/gpt-6.3-astra');
    assert.equal(normalizeApiHarnessModelName('api:'), undefined);
    assert.equal(normalizeApiHarnessModelName('   '), undefined);
    const { runtime, calls } = createFakePiAiRuntime('pong');
    const env: NodeJS.ProcessEnv = {
      OPENAI_API_KEY: 'sk-openai-test',
      OPENAI_BASE_URL: 'https://openai-proxy.example.test/v1',
      LEAF_OPENAI_API_MODE: 'responses',
      ANTHROPIC_API_KEY: 'sk-anthropic-test',
      ANTHROPIC_BASE_URL: 'https://anthropic-proxy.example.test/v1',
      GEMINI_API_KEY: 'gem-key-test',
      GEMINI_BASE_URL: 'https://gemini-proxy.example.test/v1beta',
      LEAF_CUSTOM_GATEWAY_BASE_URL: 'https://custom-gw.example.test/v1',
      LEAF_CUSTOM_GATEWAY_API_KEY: 'sk-custom-gw',
      LEAF_CUSTOM_GATEWAY_API_MODE: 'responses',
    };

    const testCases: Array<{
      model: string;
      expectedApi: PiApiName;
      expectedModelId: string;
      expectedBaseUrl: string;
      expectedApiKey: string;
    }> = [
      {
        model: 'api:openai/gpt-6.3-astra',
        expectedApi: 'openai-responses',
        expectedModelId: 'gpt-6.3-astra',
        expectedBaseUrl: 'https://openai-proxy.example.test/v1',
        expectedApiKey: 'sk-openai-test',
      },
      {
        model: 'api:anthropic/claude-opus-4-6',
        expectedApi: 'anthropic-messages',
        expectedModelId: 'claude-opus-4-6',
        expectedBaseUrl: 'https://anthropic-proxy.example.test',
        expectedApiKey: 'sk-anthropic-test',
      },
      {
        model: 'api:gemini/gemini-4-neon',
        expectedApi: 'google-generative-ai',
        expectedModelId: 'gemini-4-neon',
        expectedBaseUrl: 'https://gemini-proxy.example.test/v1beta',
        expectedApiKey: 'gem-key-test',
      },
      {
        model: 'api:custom/my-model',
        expectedApi: 'openai-responses',
        expectedModelId: 'my-model',
        expectedBaseUrl: 'https://custom-gw.example.test/v1',
        expectedApiKey: 'sk-custom-gw',
      },
      {
        model: 'api:openai-compatible/org/my-model-v2',
        expectedApi: 'openai-responses',
        expectedModelId: 'org/my-model-v2',
        expectedBaseUrl: 'https://custom-gw.example.test/v1',
        expectedApiKey: 'sk-custom-gw',
      },
    ];

    for (const tc of testCases) assert.equal((await send(tc.model, env, runtime)).text, 'pong');

    assert.equal(calls.length, testCases.length);
    for (let i = 0; i < testCases.length; i += 1) {
      const call = calls[i]!;
      const tc = testCases[i]!;
      assert.equal(call.api, tc.expectedApi, `api mismatch for ${tc.model}`);
      assert.equal(call.model.id, tc.expectedModelId, `model.id mismatch for ${tc.model}`);
      assert.equal(call.model.baseUrl, tc.expectedBaseUrl, `baseUrl mismatch for ${tc.model}`);
      assert.equal(call.options.apiKey, tc.expectedApiKey, `apiKey mismatch for ${tc.model}`);
    }

    // Explicit providerConfig with custom headers + apiMode: 'responses'
    await createModelProvider({
      kind: 'custom', baseUrl: 'https://explicit-gw.example.test/v1', apiKey: 'test-explicit',
      apiMode: 'responses', headers: { 'X-Tenant-Id': 'tenant-42' }, retry: false, piAiRuntime: runtime,
    }).generate(baseReq({ model: 'my-model' }));
    const lastCall = calls[calls.length - 1]!;
    assert.equal(lastCall.api, 'openai-responses');
    assert.equal(lastCall.model.id, 'my-model');
    assert.equal(lastCall.model.baseUrl, 'https://explicit-gw.example.test/v1');
    assert.equal(lastCall.options.apiKey, 'test-explicit');
    assert.deepEqual(lastCall.options.headers, { 'X-Tenant-Id': 'tenant-42' });

    assert.equal(resolveApiProviderConfigFromEnv({ env: {} }).hasCredentials, false);
    assert.equal(resolveApiProviderConfigFromEnv({ env }).hasCredentials, true);
    assert.equal(resolveApiProviderConfigFromEnv({ env: { LEAF_MODEL_PROVIDER: 'mock' } }).hasCredentials, true);
    assert.equal(resolveApiProviderConfigFromEnv({ env: {
      LEAF_CUSTOM_GATEWAY_BASE_URL: 'https://gw.example/v1', LEAF_CUSTOM_GATEWAY_API_KEY: 'k',
    } }).hasCredentials, true);

    const tmpDir = makeTmpDir('leaf-p4b-keys-');
    try {
      const keysPath = path.join(tmpDir, 'keys.json');
      fs.writeFileSync(
        keysPath,
        JSON.stringify({ providers: { gemini: { slots: [{ id: 's1', apiKey: 'gem-pool-1' }] } } }),
        { mode: 0o600 },
      );
      const resolvedFromFile = resolveApiProviderConfigFromEnv({ env: { LEAF_PROVIDER_KEYS_FILE: keysPath } });
      assert.equal(resolvedFromFile.kind, 'gemini');
      assert.equal(resolvedFromFile.hasCredentials, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('4. classifies upstream errors via @leaf/harness classifyFailure (401 auth, 403 account_fatal, 429 rate_limited, 400 non-retryable)', async () => {
    const cases: Array<{
      name: string;
      err: Error;
      expectedKind: string;
      expectedRetryable: boolean;
      expectedStatus: number;
      expectedRetryAfterMs?: number;
    }> = [
      {
        name: 'HTTP 401 auth',
        err: new ProviderHttpError({ provider: 'openai', status: 401, body: 'Unauthorized: invalid key sk-' + 'secret1234567890abcdef' }),
        expectedKind: 'auth',
        expectedRetryable: false,
        expectedStatus: 401,
      },
      {
        name: 'HTTP 403 account fatal',
        err: new ProviderHttpError({ provider: 'anthropic', status: 403, body: 'Account suspended due to policy violation' }),
        expectedKind: 'account_fatal',
        expectedRetryable: false,
        expectedStatus: 403,
      },
      {
        name: 'HTTP 429 rate_limited',
        err: new ProviderHttpError({ provider: 'gemini', status: 429, body: 'Too many requests', retryAfterMs: 4500 }),
        expectedKind: 'rate_limited',
        expectedRetryable: true,
        expectedStatus: 429,
        expectedRetryAfterMs: 4500,
      },
      {
        name: 'HTTP 400 non-retryable',
        err: new ProviderHttpError({ provider: 'openai', status: 400, body: 'Invalid request parameter: temperature' }),
        expectedKind: 'unknown',
        expectedRetryable: false,
        expectedStatus: 400,
      },
    ];

    for (const tc of cases) {
      const failure = classifyFailure({ message: tc.err.message, httpStatus: tc.expectedStatus });
      assert.equal(failure.kind, tc.expectedKind, tc.name);
      assert.equal(failure.retryable, tc.expectedRetryable, tc.name);
      assert.equal(failure.httpStatus, tc.expectedStatus, tc.name);
      if (tc.expectedRetryAfterMs !== undefined) {
        assert.equal(classifyError(tc.err).retryAfterMs, tc.expectedRetryAfterMs, tc.name);
      }
      assert.equal(failure.message.includes('sk-' + 'secret1234567890abcdef'), false, 'must redact secret keys');
    }
  });

  it('keeps the bundled Pi driver and CLI defaults isolated from provider secrets', () => {
    const registry = createRunnerHarnessRegistry({
      PATH: process.env.PATH ?? '/usr/bin',
      OPENAI_API_KEY: 'sk-openai-registry-test',
      OPENAI_BASE_URL: 'https://openai.example.test/v1',
      LEAF_ROOT_TOKEN_SECRET: 'super-secret-root',
      LEAF_ROOT_TOKEN: 'leaked-root-token',
      LEAF_EXECD_AUTH_TOKEN: 'execd-secret-token',
      LEAF_FEISHU_APP_SECRET: 'feishu-secret',
    });

    assert.equal(registry.resolve()?.id, 'oar-agy');

    assert.equal(registry.get('oar-pi')?.id, 'oar-pi');

    assert.ok(registry.resolve({ model: 'codex/gpt-6.3-astra', env: {} }) instanceof OarCodexDriver);
    assert.ok(registry.resolve({ model: 'claude/claude-opus-4-6', env: {} }) instanceof OarClaudeDriver);
    assert.ok(registry.resolve('oar-codex') instanceof OarCodexDriver);
    assert.ok(registry.resolve('oar-claude') instanceof OarClaudeDriver);
    assert.ok(registry.resolve({ model: 'agy/gemini-4-neon', env: {} }) instanceof OarAcpDriver);
    assert.ok(registry.resolve({ model: 'gemini-4-neon', env: {} }) instanceof OarAcpDriver);
    assert.ok(registry.resolve({ model: 'agy-stream-json/gemini-4-neon', env: {} }) instanceof AgyStreamJsonDriver);
    assert.ok(registry.resolve({ env: { LEAF_HARNESS_DRIVER: 'agy-stream-json' } }) instanceof AgyStreamJsonDriver);

    const serialized = JSON.stringify(registry.get('oar-pi'));
    assert.doesNotMatch(serialized, /sk-openai-registry-test|super-secret-root|execd-secret-token|feishu-secret/);
  });

  it('7. prioritizes LEAF_MODEL_PROVIDER over model prefix, preserves vendor prefixes for custom gateways, and enables KeyPool failover without apiKey shadowing', async () => {
    const { runtime, calls } = createFakePiAiRuntime('gateway-ok');

    // LEAF_MODEL_PROVIDER=custom overrides api:openai/... prefix AND preserves openai/ vendor prefix
    const customEnv: NodeJS.ProcessEnv = {
      LEAF_MODEL_PROVIDER: 'custom',
      LEAF_CUSTOM_GATEWAY_BASE_URL: 'https://openrouter.example.test/v1',
      LEAF_CUSTOM_GATEWAY_API_KEY: 'sk-openrouter-key',
      OPENAI_API_KEY: 'sk-direct-openai-should-not-win',
    };
    const resolvedCustom = resolveApiProviderConfigFromEnv({
      model: 'api:openai/gpt-6.3-astra',
      env: customEnv,
      piAiRuntime: runtime,
      retry: false,
    });
    assert.equal(resolvedCustom.kind, 'custom');
    assert.equal(resolvedCustom.upstreamModel, 'openai/gpt-6.3-astra');
    assert.equal(resolvedCustom.hasCredentials, true);
    assert.equal('apiKey' in resolvedCustom.config ? resolvedCustom.config.apiKey : undefined, undefined);

    for (const [rawModel, expectedModelId] of [
      ['api:openai/gpt-6.3-astra', 'openai/gpt-6.3-astra'],
      ['api:anthropic/claude-opus-4-6', 'anthropic/claude-opus-4-6'],
      ['api:google/gemini-2.5-pro', 'google/gemini-2.5-pro'],
      ['api:custom/openai/gpt-6.3-astra', 'openai/gpt-6.3-astra'],
      ['api:openai-compatible/anthropic/claude-sonnet-4', 'anthropic/claude-sonnet-4'],
    ] as const) {
      assert.equal((await send(rawModel, customEnv, runtime)).text, 'gateway-ok');
      const call = calls[calls.length - 1]!;
      assert.equal(call.model.id, expectedModelId, `model.id mismatch for ${rawModel}`);
      assert.equal(call.model.baseUrl, 'https://openrouter.example.test/v1');
      assert.equal(call.options.apiKey, 'sk-openrouter-key');
    }

    // LEAF_MODEL_PROVIDER=mock overrides api:openai/... prefix even when OPENAI_API_KEY is set
    const mockResolved = resolveApiProviderConfigFromEnv({
      model: 'api:openai/gpt-6.3-astra',
      env: { LEAF_MODEL_PROVIDER: 'mock', OPENAI_API_KEY: 'sk-should-be-ignored' },
    });
    assert.equal(mockResolved.kind, 'mock');
    assert.equal(mockResolved.hasCredentials, true);
    // KeyPool failover must NOT be shadowed by single OPENAI_API_KEY when LEAF_OPENAI_KEYS is also present
    const usedKeys: string[] = [];
    const failoverRuntime: PiAiRuntime = {
      normalizeContext: (ctx) => ctx,
      loadApi: async () => ({
        stream: (_model, _ctx, options = {}) => {
          const key = String(options.apiKey ?? '');
          usedKeys.push(key);
          return {
            async *[Symbol.asyncIterator]() {
              if (key === 'sk-pool-primary') return;
              yield { type: 'text_delta', delta: `served-by:${key}` };
            },
            async result() {
              if (key === 'sk-pool-primary') {
                return { stopReason: 'error', errorMessage: 'HTTP 429: Too many requests' };
              }
              return {
                content: [{ type: 'text', text: `served-by:${key}` }],
                usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0 },
                stopReason: 'stop',
              };
            },
          };
        },
      }),
    };
    const poolEnv: NodeJS.ProcessEnv = {
      OPENAI_API_KEY: 'sk-single-fallback-must-not-shadow-pool',
      LEAF_OPENAI_KEYS: 'sk-pool-primary,sk-pool-backup',
    };
    const poolResolved = resolveApiProviderConfigFromEnv({ model: 'api:openai/gpt-6.3-astra', env: poolEnv });
    assert.equal('apiKey' in poolResolved.config ? poolResolved.config.apiKey : undefined, undefined);
    const result = await send('api:openai/gpt-6.3-astra', poolEnv, failoverRuntime);
    assert.equal(result.text, 'served-by:sk-pool-backup');
    assert.deepEqual(usedKeys, ['sk-pool-primary', 'sk-pool-backup']);

    // Explicit providerConfig.apiKey is still passed through directly
    const explicitResolved = resolveApiProviderConfigFromEnv({
      model: 'api:openai/gpt-6.3-astra',
      env: poolEnv,
      providerConfig: { kind: 'openai', apiKey: 'sk-explicit-direct' },
    });
    assert.equal('apiKey' in explicitResolved.config ? explicitResolved.config.apiKey : undefined, 'sk-explicit-direct');
  });

  it('8. retains key-pool routing in the host and isolates child environments', async () => {
    const tmpDir = makeTmpDir('leaf-p4b-reg-pool-');
    try {
      const keysPath = path.join(tmpDir, 'provider-keys.json');
      fs.writeFileSync(
        keysPath,
        JSON.stringify({
          providers: {
            openai: {
              slots: [
                { id: 'slot-1', apiKey: 'sk-file-slot-1', baseUrl: 'https://pool-gw.example.test/v1' },
                { id: 'slot-2', apiKey: 'sk-file-slot-2', baseUrl: 'https://pool-gw.example.test/v1' },
              ],
            },
          },
        }),
        { mode: 0o600 },
      );

      const hostEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '/usr/bin',
        LEAF_PROVIDER_KEYS_FILE: keysPath,
        LEAF_OPENAI_KEYS: 'sk-env-pool-1,sk-env-pool-2',
        LEAF_ANTHROPIC_KEYS: 'sk-' + 'ant-pool-1',
        LEAF_GEMINI_KEYS: 'gem-pool-1',
        LEAF_CUSTOM_KEYS: 'custom-pool-1',
        LEAF_ROOT_TOKEN_SECRET: 'host-root-secret',
        LEAF_ROOT_TOKEN: 'host-root-token',
        LEAF_EXECD_AUTH_TOKEN: 'host-execd-token',
        LEAF_FEISHU_APP_SECRET: 'host-feishu-secret',
        CUSTOM_DAEMON_PASSPHRASE: 'host-passphrase',
      };
      const registry = createRunnerHarnessRegistry(hostEnv);
      const seenKeys: string[] = [];
      const { runtime: baseRuntime } = createFakePiAiRuntime('ok');
      const trackingRuntime: PiAiRuntime = {
        normalizeContext: baseRuntime.normalizeContext,
        loadApi: async (api) => {
          const mod = await baseRuntime.loadApi(api);
          return {
            stream: (model, ctx, options = {}) => {
              seenKeys.push(String(options.apiKey ?? ''));
              return mod.stream(model, ctx, options);
            },
          };
        },
      };
      await send('api:openai/gpt-6.3-astra', hostEnv, trackingRuntime);
      assert.deepEqual(seenKeys, ['sk-file-slot-1']);

      for (const cliId of ['agy', 'codex', 'claude', 'oar-pi']) {
        const cliDriver = registry.resolve(cliId) as unknown as {
          opts?: { defaultEnv?: NodeJS.ProcessEnv };
          defaultEnv?: NodeJS.ProcessEnv;
        };
        const cliEnv = cliDriver.opts?.defaultEnv ?? cliDriver.defaultEnv ?? {};
        assert.equal(cliEnv.LEAF_PROVIDER_KEYS_FILE, undefined, `${cliId} must not receive LEAF_PROVIDER_KEYS_FILE`);
        assert.equal(cliEnv.LEAF_OPENAI_KEYS, undefined, `${cliId} must not receive LEAF_OPENAI_KEYS`);
        assert.equal(cliEnv.LEAF_ANTHROPIC_KEYS, undefined, `${cliId} must not receive LEAF_ANTHROPIC_KEYS`);
        assert.equal(cliEnv.LEAF_GEMINI_KEYS, undefined, `${cliId} must not receive LEAF_GEMINI_KEYS`);
        assert.equal(cliEnv.LEAF_CUSTOM_KEYS, undefined, `${cliId} must not receive LEAF_CUSTOM_KEYS`);
        assert.equal(cliEnv.LEAF_EXECD_AUTH_TOKEN, undefined, `${cliId} must not receive LEAF_EXECD_AUTH_TOKEN`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('9. classifies ContextWindowExceededError and KeyPoolExhaustedError (cooldown rate_limited vs permanently disabled auth)', async () => {
    const pool = new ProviderKeyPool({
      provider: 'openai', env: {}, now: () => 0,
      slots: [{ id: 'a', apiKey: 'test-a' }, { id: 'b', apiKey: 'test-b' }],
    });
    pool.markFailure('b', classifyError(new ProviderHttpError({ provider: 'openai', status: 429, body: 'busy', retryAfterMs: 120_000 })));
    const cases: Array<{
      name: string;
      err: Error;
      expectedKind: string;
      expectedRetryable: boolean;
      expectedRetryAfterMs?: number;
      expectResetsAtMs?: boolean;
      expectedCredential?: 'missing' | 'rejected';
    }> = [
      {
        name: 'ContextWindowExceededError -> context_length',
        err: new ContextWindowExceededError({
          provider: 'openai',
          model: 'gpt-6.3-astra',
          estimatedTokens: 250_000,
          contextWindow: 200_000,
        }),
        expectedKind: 'context_length',
        expectedRetryable: false,
      },
      {
        name: 'I4929 an already tried active slot bounds the wait even when another slot has a long cooldown',
        err: new KeyPoolExhaustedError({ provider: 'openai', slots: pool.snapshot().slots, retryAfterMs: 120_000 }),
        expectedKind: 'rate_limited',
        expectedRetryable: true,
        expectedRetryAfterMs: 1000,
        expectResetsAtMs: true,
      },
      {
        name: 'I4929 an empty pool needs credentials even with a stale retry hint',
        err: new KeyPoolExhaustedError({ provider: 'openai', slots: [], retryAfterMs: 120_000 }),
        expectedKind: 'auth',
        expectedRetryable: false,
        expectedCredential: 'missing',
      },
      {
        name: 'KeyPoolExhaustedError with cooldown -> rate_limited + retryAfterMs + resetsAtMs',
        err: new KeyPoolExhaustedError({
          provider: 'openai',
          retryAfterMs: 12_500,
          reason: 'all_slots_unavailable',
          slots: [
            {
              id: 'slot-1',
              index: 0,
              state: 'cooldown',
              keyFingerprint: '****1234',
              cooldownUntil: Date.now() + 12_500,
              cooldownRemainingMs: 12_500,
              consecutiveFailures: 1,
              creditRung: 0,
              totalRequests: 3,
              totalFailures: 1,
              lastFailureReason: 'rate',
            },
          ],
        }),
        expectedKind: 'rate_limited',
        expectedRetryable: true,
        expectedRetryAfterMs: 12_500,
        expectResetsAtMs: true,
      },
      {
        name: 'KeyPoolExhaustedError all slots permanently disabled -> auth (non-retryable)',
        err: new KeyPoolExhaustedError({
          provider: 'anthropic',
          reason: 'all_slots_unavailable',
          slots: [
            {
              id: 'slot-1',
              index: 0,
              state: 'disabled_auth',
              keyFingerprint: '****aaaa',
              cooldownUntil: 0,
              cooldownRemainingMs: 0,
              consecutiveFailures: 1,
              creditRung: 0,
              totalRequests: 1,
              totalFailures: 1,
              lastFailureReason: 'auth',
            },
            {
              id: 'slot-2',
              index: 1,
              state: 'disabled_revoked',
              keyFingerprint: '****bbbb',
              cooldownUntil: 0,
              cooldownRemainingMs: 0,
              consecutiveFailures: 1,
              creditRung: 0,
              totalRequests: 1,
              totalFailures: 1,
              lastFailureReason: 'revoked',
            },
          ],
        }),
        expectedKind: 'auth',
        expectedRetryable: false,
        expectedCredential: 'rejected',
      },
    ];

    for (const tc of cases) {
      const failure = classifyError(tc.err);
      assert.equal(failure.kind, tc.expectedKind === 'rate_limited' ? 'throttle' : tc.expectedKind, tc.name);
      assert.equal(failure.retryable, tc.expectedRetryable, tc.name);
      if (tc.expectedRetryAfterMs !== undefined) assert.equal(failure.retryAfterMs, tc.expectedRetryAfterMs, tc.name);
    }
  });

  it('merges provider headers and respects context-window overrides without a driver session', () => {
    const resolved = resolveApiProviderConfigFromEnv({
      env: { LEAF_CONTEXT_WINDOW: '64000' }, headers: { shared: 'default', global: 'one' },
      providerConfig: { kind: 'custom', baseUrl: 'https://example.test', apiKey: 'test',
        contextWindow: 96000, headers: { shared: 'custom', local: 'two' } },
    });
    assert.equal(resolved.contextWindow, 96000);
    assert.deepEqual('headers' in resolved.config && resolved.config.headers,
      { shared: 'custom', global: 'one', local: 'two' });
  });
});

describe('Multi-harness routing & sandbox security regressions', () => {
  it('preserves explicit sandboxMode in resolveHeadlessOpenSecurity and forwards delegate sandboxMode cleanly without worker readOnly clamping', async () => {
    const codexDriver = createSequenceDriver({
      id: 'oar-codex',
      continuationKey: 'codex',
      modelPrefix: 'codex',
      supportsNativeSandbox: true,
      turns: [{ usage: { inputTokens: 100, outputTokens: 10, contextTokens: 100, usageKind: 'turn_total' } }],
    });
    assert.deepEqual(
      resolveHeadlessOpenSecurity(codexDriver, { sandboxMode: 'read_only' }),
      { sandboxMode: 'read_only', permissionMode: 'auto' },
    );
    assert.deepEqual(
      resolveHeadlessOpenSecurity(codexDriver, { sandboxMode: 'workspace_write' }),
      { sandboxMode: 'workspace_write', permissionMode: 'auto' },
    );
    assert.deepEqual(
      resolveHeadlessOpenSecurity(codexDriver, { sandboxMode: 'full_access' }),
      { sandboxMode: 'full_access', permissionMode: 'full_access' },
    );

    const tmpDir = makeTmpDir('leaf-i3532-p1-1-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);

    const delegateCalls: DelegateExecutionRequest[] = [];
    const spyDelegateExec: DelegateExecutor = {
      async runDelegate(req) {
        delegateCalls.push(req);
        return { exitCode: 0, text: 'delegate-ok', externalSessionId: `del-${delegateCalls.length}` };
      },
    };
    const registry = createHarnessDriverRegistry({
      includeBuiltins: false,
      defaultDriverId: 'oar-codex',
      drivers: [{ driver: codexDriver, aliases: ['codex', 'codex-cli'] }],
    });

    try {
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-rw',
          kind: 'worker',
          name: 'RW Delegate',
          status: 'idle',
          model: 'delegate:codex/gpt-6.3-astra',
          workDir: tmpDir,
          budgetCents: 5_000,
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-rw', senderId: 'user', kind: 'user', payload: { text: 'audit repo' } },
      });
      const rDel = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'del-rw',
        sessionId: 's-del-rw',
        sandboxMode: 'full_access',
        delegateExecutor: spyDelegateExec,
      });
      assert.equal(rDel.status, 'completed');
      assert.equal(delegateCalls[0]?.sandboxMode, 'full_access');
      assert.equal(delegateCalls[0]?.writeScope, undefined);

      // Native codex worker runs directly through its native driver (no read-only delegate redirect)
      await kClient.request({
        op: 'actor.upsert',
        actor: {
          id: 'nat-rw',
          kind: 'worker',
          name: 'RW Native Codex',
          status: 'idle',
          model: 'codex/gpt-6.3-astra',
          workDir: tmpDir,
          budgetCents: 5_000,
        },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'nat-rw', senderId: 'user', kind: 'user', payload: { text: 'audit native' } },
      });
      const rNat = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'nat-rw',
        sessionId: 's-nat-rw',
        sandboxMode: 'workspace_write',
        harnessRegistry: registry,
        delegateExecutor: spyDelegateExec,
      });
      assert.equal(rNat.status, 'completed');
      assert.equal(delegateCalls.length, 1);
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('normalizes partial execd counters and keeps metadata when counters are absent', () => {
    const partial = extractDelegateUsage({ exitCode: 0, text: '', usage: { outputTokens: 4 } });
    assert.equal(partial?.inputTokens, 0);
    assert.equal(partial?.outputTokens, 4);
    assert.deepEqual(
      extractDelegateUsage({ exitCode: 0, text: '', usage: { usageKind: 'step' } }),
      { usageKind: 'step', inputTokens: 0, outputTokens: 0 },
    );
  });

  it('trusts authoritative contextTokens on resumed cumulative_session turns and preserves nested OpenAI cached_tokens in extractDelegateUsage', async () => {
    // extractDelegateUsage / parseUsagePreservingOptional with prompt_tokens_details & input_tokens_details
    const fromPromptDetails = extractDelegateUsage({
      exitCode: 0,
      text: 'ok',
      usage: {
        prompt_tokens: 80_000,
        completion_tokens: 300,
        prompt_tokens_details: { cached_tokens: 70_000 },
        completion_tokens_details: { reasoning_tokens: 100 },
      } as unknown as Record<string, unknown> as never,
    });
    assert.equal(fromPromptDetails?.contextTokens, 80_000);
    assert.equal(fromPromptDetails?.cacheReadTokens, 70_000);
    assert.equal(fromPromptDetails?.thinkingTokens, 100);

    const fromInputDetails = extractDelegateUsage({
      exitCode: 0,
      text: 'ok',
      events: [
        {
          type: 'usage',
          usage: {
            input_tokens: 120_000,
            output_tokens: 600,
            input_tokens_details: { cached_tokens: 110_000 },
          },
        },
      ],
    });
    assert.equal(fromInputDetails?.contextTokens, 120_000);
    assert.equal(fromInputDetails?.cacheReadTokens, 110_000);

    // Resumed turn with cumulative_session + authoritative contextTokens must NOT subtract priorCum
    const tmpDir = makeTmpDir('leaf-i3532-p1-2c-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);

    const cumDriver = createSequenceDriver({
      id: 'oar-codex',
      continuationKey: 'codex',
      modelPrefix: 'codex',
      supportsNativeSandbox: true,
      turns: [
        {
          usage: {
            inputTokens: 120_000,
            outputTokens: 500,
            cacheReadTokens: 110_000,
            contextTokens: 120_000,
            usageKind: 'cumulative_session',
          },
        },
        {
          usage: {
            inputTokens: 250_000,
            outputTokens: 900,
            cacheReadTokens: 220_000,
            contextTokens: 130_000,
            usageKind: 'cumulative_session',
          },
        },
      ],
    });
    const registry = createHarnessDriverRegistry({
      includeBuiltins: false,
      defaultDriverId: 'oar-codex',
      drivers: [{ driver: cumDriver, aliases: ['codex', 'codex-cli'] }],
    });

    try {
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'cum-a1', kind: 'worker', name: 'Cum', status: 'idle', model: 'codex/gpt-6.3-astra', workDir: tmpDir, budgetCents: 5_000 },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'cum-a1', senderId: 'user', kind: 'user', payload: { text: 'turn 1' } },
      });
      const r1 = await runTurnLoop({ dbPath, tracesDir, socketPath: sockPath, actorId: 'cum-a1', sessionId: 's1', harnessRegistry: registry });
      assert.equal(r1.status, 'completed');

      // Check extractMessageInputTokens did NOT 2x double-count subset cacheReadTokens (120k, not 230k)
      const ro1 = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const prior = findPriorAgySession(ro1, 'cum-a1', 'codex');
        assert.equal(prior?.lastInputTokens, 120_000);
        assert.equal(prior?.lastCumulativeInputTokens, 120_000);
      } finally {
        ro1.close();
      }

      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'cum-a1', senderId: 'user', kind: 'user', payload: { text: 'turn 2 resumed' } },
      });
      const r2 = await runTurnLoop({ dbPath, tracesDir, socketPath: sockPath, actorId: 'cum-a1', sessionId: 's2', harnessRegistry: registry });
      assert.equal(r2.status, 'completed');

      const ro2 = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const msgs = ro2.messages.listByActor('cum-a1').filter((m) => m.role === 'assistant');
        assert.equal(msgs[0]?.meta?.contextTokens, 120_000);
        assert.equal(msgs[1]?.meta?.contextTokens, 130_000, 'authoritative contextTokens on resumed cumulative_session must NOT subtract priorCum');
      } finally {
        ro2.close();
      }
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('generalizes isRateLimitBackoffReason, keeps resolveNativeHarnessTarget consistent under LEAF_HARNESS_DRIVER, and fails closed on mixed requireUniqueProxy', () => {
    // Rate-limit backoff classification
    assert.equal(isRateLimitBackoffReason('codex_cli_rate_limited_429'), true);
    assert.equal(isRateLimitBackoffReason('claude_cli_rate_limited_429'), true);
    assert.equal(isRateLimitBackoffReason('agy_cli_rate_limited_429'), true);
    assert.equal(isRateLimitBackoffReason('delegate_rate_limited_429:codex'), true);
    assert.equal(isRateLimitBackoffReason('rate_limited_429'), true);
    assert.equal(isRateLimitBackoffReason('codex_cli_exit_code:1'), false);

    // resolveNativeHarnessTarget driver/pool consistency under LEAF_HARNESS_DRIVER
    const codexStub = createSequenceDriver({
      id: 'oar-codex',
      continuationKey: 'codex',
      modelPrefix: 'codex',
      supportsNativeSandbox: true,
      turns: [{ usage: { inputTokens: 10, outputTokens: 5 } }],
    });
    const reg = createHarnessDriverRegistry({
      drivers: [{ driver: codexStub, aliases: ['codex', 'codex-cli'] }],
    });
    assert.deepEqual(
      resolveNativeHarnessTarget({
        runtimeMode: 'agy-cli',
        resolvedModelRaw: 'gpt-6.3-astra',
        harnessRegistry: reg,
        env: { LEAF_HARNESS_DRIVER: 'codex' },
      }),
      {
        rawCli: 'codex',
        engine: 'pool:codex',
        continuationKey: 'codex',
        runtimeMode: 'codex-cli',
        driverId: 'oar-codex',
      },
    );
    assert.deepEqual(
      resolveNativeHarnessTarget({
        runtimeMode: 'harness',
        env: { LEAF_HARNESS_DRIVER: 'claude' },
      }),
      {
        rawCli: 'claude',
        engine: 'pool:claude',
        continuationKey: 'claude',
        runtimeMode: 'claude-cli',
        driverId: 'claude',
      },
    );

    // Mixed per-slot requireUniqueProxy fail-closed
    const tmpDir = makeTmpDir('leaf-i3532-mixed-proxy-');
    try {
      const s1 = path.join(tmpDir, 's1');
      const s2 = path.join(tmpDir, 's2');
      fs.mkdirSync(s1, { recursive: true });
      fs.mkdirSync(s2, { recursive: true });

      const mixedExplicit: ParsedLocalRuntime[] = [
        { id: 'slot-1', agentType: 'codex', enabled: true, seedHomeDir: s1, requireUniqueProxy: false },
        { id: 'slot-2', agentType: 'codex', enabled: true, seedHomeDir: s2, requireUniqueProxy: true },
      ];
      assert.throws(() => validateRuntimeIsolation('codex', mixedExplicit), /upstreamProxyUrl/);
      assert.equal(quarantineCollidingRuntimes('codex', mixedExplicit, { env: {} }).quarantined.length, 1);

      const mixedWithOmittedOAuth: ParsedLocalRuntime[] = [
        { id: 'slot-1', agentType: 'codex', enabled: true, seedHomeDir: s1, requireUniqueProxy: false },
        { id: 'slot-2', agentType: 'codex', enabled: true, seedHomeDir: s2 },
      ];
      assert.throws(() => validateRuntimeIsolation('codex', mixedWithOmittedOAuth), /upstreamProxyUrl/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('routes policy.json defaultModel codex/... & api:openai/... properly and strips api: before provider.generate & PiAiModelProvider', async () => {
    const tmpDir = makeTmpDir('leaf-i3532-p1-5-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    const policyPath = path.join(tmpDir, 'policy.json');
    fs.mkdirSync(tracesDir, { recursive: true });

    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);

    const codexOpens: HarnessOpenOptions[] = [];
    const codexDriver = createSequenceDriver({
      id: 'oar-codex',
      continuationKey: 'codex',
      modelPrefix: 'codex',
      supportsNativeSandbox: true,
      turns: [{ usage: { inputTokens: 100, outputTokens: 20, contextTokens: 100, usageKind: 'turn_total' } }],
      onOpen: (o) => codexOpens.push(o),
    });
    const registry = createHarnessDriverRegistry({
      includeBuiltins: false,
      defaultDriverId: 'oar-codex',
      drivers: [{ driver: codexDriver, aliases: ['codex', 'codex-cli'] }],
    });

    const apiRequests: ModelRequest[] = [];
    const spyProvider: ModelProvider = {
      kind: 'openai',
      async generate(req) {
        apiRequests.push(req);
        return { text: 'api-ok', toolCalls: [], usage: { inputTokens: 50, outputTokens: 10, costCents: 1 }, stopReason: 'stop' };
      },
    };

    try {
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'p-actor', kind: 'root', name: 'Proj', status: 'idle', model: '', workDir: tmpDir, budgetCents: 5_000 },
      });

      // Case A: settings.json = api, policy.json defaultModel = codex/gpt-6.3-astra -> routes to codex-cli!
      fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'api', rootRuntime: 'api' }));
      fs.writeFileSync(policyPath, JSON.stringify({ schemaVersion: 1, defaultModel: 'codex/gpt-6.3-astra' }));
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'p-actor', senderId: 'user', kind: 'user', payload: { text: 'run codex via policy' } },
      });
      const rCodex = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'p-actor',
        sessionId: 's-pol-codex',
        settingsPath,
        policyFilePath: policyPath,
        harnessRegistry: registry,
        provider: spyProvider,
      });
      assert.equal(rCodex.status, 'completed');
      assert.equal(codexOpens.length, 1, 'policy.json defaultModel codex/... must route to codex-cli');
      assert.equal(codexOpens[0]?.model, 'gpt-6.3-astra');
      assert.equal(apiRequests.length, 0);

      // Case B: settings.json = agy-cli, policy.json defaultModel = api:openai/gpt-6.3-astra -> routes to API & strips `api:`!
      fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli', rootRuntime: 'agy-cli' }));
      const apiPolicyPath = path.join(tmpDir, 'policy-api.json');
      fs.writeFileSync(apiPolicyPath, JSON.stringify({ schemaVersion: 1, defaultModel: 'api:openai/gpt-6.3-astra' }));
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'p-actor', senderId: 'user', kind: 'user', payload: { text: 'run api via policy' } },
      });
      const rApi = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'p-actor',
        sessionId: 's-pol-api',
        settingsPath,
        policyFilePath: apiPolicyPath,
        harnessRegistry: registry,
        provider: spyProvider,
      });
      assert.equal(rApi.status, 'completed');
      assert.equal(apiRequests.length, 1, 'policy.json defaultModel api:... must route to API provider');
      assert.equal(apiRequests[0]?.model, 'gpt-6.3-astra', 'leading api:<provider>/ prefix must be stripped before provider.generate');

      // Case B2: policy.json modelMap mapping alias -> codex/gpt-6.3-astra also routes to codex-cli
      const mapPolicyPath = path.join(tmpDir, 'policy-map.json');
      fs.writeFileSync(mapPolicyPath, JSON.stringify({ schemaVersion: 1, modelMap: { fast: 'codex/gpt-6.3-astra' } }));
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'p-map', kind: 'worker', name: 'Mapped', status: 'idle', model: 'fast', workDir: tmpDir, budgetCents: 5_000 },
      });
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'p-map', senderId: 'user', kind: 'user', payload: { text: 'run mapped codex' } },
      });
      const rMap = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'p-map',
        sessionId: 's-pol-map',
        settingsPath,
        policyFilePath: mapPolicyPath,
        harnessRegistry: registry,
        provider: spyProvider,
      });
      assert.equal(rMap.status, 'completed');
      assert.equal(codexOpens.length, 2, 'policy.json modelMap codex/... must route to codex-cli');
      assert.equal(codexOpens[1]?.model, 'gpt-6.3-astra');

      // Case C: direct PiAiModelProvider.generate also strips api: prefix before upstream stream()
      const seenPiModels: Array<Record<string, unknown>> = [];
      const fakePiAi: PiAiRuntime = {
        normalizeContext: (c) => c,
        loadApi: async () => ({
          stream: (model) => {
            seenPiModels.push(model);
            return {
              async *[Symbol.asyncIterator]() {
                yield { type: 'text_delta', delta: 'ok' };
              },
              async result() {
                return { content: [{ type: 'text', text: 'ok' }], usage: { input: 10, output: 5 }, stopReason: 'stop' };
              },
            };
          },
        }),
      };
      const piProvider = createModelProvider({
        kind: 'openai',
        apiKey: 'test-key',
        retry: false,
        piAiRuntime: fakePiAi,
      }) as PiAiModelProvider;
      await piProvider.generate({
        model: 'api:openai/gpt-6.3-astra',
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      });
      assert.equal(seenPiModels[0]?.id, 'gpt-6.3-astra');
      assert.equal(seenPiModels[0]?.name, 'gpt-6.3-astra');

      // Custom provider strips matching api:custom/ prefix while preserving intentional vendor/model IDs
      const customPiProvider = createModelProvider({
        kind: 'custom',
        apiKey: 'test-key',
        baseUrl: 'https://openrouter.example.test/v1',
        retry: false,
        piAiRuntime: fakePiAi,
      }) as PiAiModelProvider;
      await customPiProvider.generate({
        model: 'api:custom/r100-model',
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      });
      await customPiProvider.generate({
        model: 'api:custom/anthropic/claude-3.5-sonnet',
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      });
      assert.equal(seenPiModels[1]?.id, 'r100-model');
      assert.equal(seenPiModels[2]?.id, 'anthropic/claude-3.5-sonnet');
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('legacy DB row without continuationKey resumes cleanly on agy and emits recovery banner on engine switch (native & delegate)', async () => {
    const tmpDir = makeTmpDir('leaf-i3532-p2-5-');
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const sockPath = path.join(tmpDir, 'kernel.sock');
    fs.mkdirSync(tracesDir, { recursive: true });
    const kdb = openKernelDb(dbPath);
    const server = new KernelServer(kdb, { socketPath: sockPath, groupCommitMs: 1, idleSweepIntervalMs: 0 });
    await server.start();
    const kClient = new KernelClient(sockPath);

    const agyOpens: Array<{ opts: HarnessOpenOptions; prompt: string }> = [];
    const codexOpens: Array<{ opts: HarnessOpenOptions; prompt: string }> = [];
    const agyDriver = createSequenceDriver({
      id: 'agy-stream-json',
      continuationKey: 'agy',
      modelPrefix: 'agy',
      supportsNativeSandbox: false,
      turns: [{ usage: { inputTokens: 100, outputTokens: 20, contextTokens: 100, usageKind: 'turn_total' } }],
      onOpen: (opts, prompt) => agyOpens.push({ opts, prompt }),
    });
    const codexDriver = createSequenceDriver({
      id: 'oar-codex',
      continuationKey: 'codex',
      modelPrefix: 'codex',
      supportsNativeSandbox: true,
      turns: [{ usage: { inputTokens: 100, outputTokens: 20, contextTokens: 100, usageKind: 'turn_total' } }],
      onOpen: (opts, prompt) => codexOpens.push({ opts, prompt }),
    });
    const registry = createHarnessDriverRegistry({
      includeBuiltins: false,
      defaultDriverId: 'agy-stream-json',
      drivers: [
        { driver: agyDriver, aliases: ['agy', 'agy-cli'] },
        { driver: codexDriver, aliases: ['codex', 'codex-cli'] },
      ],
    });

    try {
      await kClient.connect();
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'legacy-a1', kind: 'worker', name: 'Legacy', status: 'idle', model: 'agy/gemini-4-neon', workDir: tmpDir, budgetCents: 5_000 },
      });

      // Seed a legacy assistant DB row with ONLY conversationId (NO continuationKey, NO agySessionId, NO engine)
      // and empty summary so continuityHistory is empty -> proves switchedRuntime itself triggers the recovery banner!
      kdb.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, 'assistant', 'assistant', '', 10, 0, ?, ?)`,
      ).run('msg:legacy:1', 'legacy-a1', Date.now() - 10_000, JSON.stringify({ conversationId: 'legacy-agy-uuid-1' }));

      // 1) Continuing on agy MUST resume legacy-agy-uuid-1 cleanly
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'legacy-a1', senderId: 'user', kind: 'user', payload: { text: 'continue legacy on agy' } },
      });
      const rAgy = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'legacy-a1',
        sessionId: 's-leg-agy',
        harnessRegistry: registry,
      });
      assert.equal(rAgy.status, 'completed');
      assert.equal(agyOpens[0]?.opts.sessionId, 'legacy-agy-uuid-1', 'legacy row without continuationKey must resume cleanly on agy');

      // 2) Switching from legacy row (without summary) to codex MUST clear sessionId AND still emit switchedRuntime recovery banner!
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'legacy-a2', kind: 'worker', name: 'LegacySwitch', status: 'idle', model: 'codex/gpt-6.3-astra', workDir: tmpDir, budgetCents: 5_000 },
      });
      kdb.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, 'assistant', 'assistant', '', 10, 0, ?, ?)`,
      ).run('msg:legacy:2', 'legacy-a2', Date.now() - 10_000, JSON.stringify({ conversationId: 'legacy-agy-uuid-2' }));
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'legacy-a2', senderId: 'user', kind: 'user', payload: { text: 'switch legacy to codex' } },
      });
      const rSwitch = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'legacy-a2',
        sessionId: 's-leg-codex',
        harnessRegistry: registry,
      });
      assert.equal(rSwitch.status, 'completed');
      assert.equal(codexOpens[0]?.opts.sessionId, undefined, 'legacy row must NOT resume on codex');
      assert.ok(codexOpens[0]?.prompt.includes('<session-continuity-recovery>'), 'engine switch must emit recovery block even when sessionId was cleared');
      assert.ok(codexOpens[0]?.prompt.includes('Execution runtime changed'), 'switchedRuntime must be true on engine switch');

      // 3) Delegate cross-engine switch (delegate:agy -> delegate:codex) MUST also invoke buildDelegateResumeRecoveryPrompt!
      await kClient.request({
        op: 'actor.upsert',
        actor: { id: 'del-switch', kind: 'worker', name: 'DelSwitch', status: 'idle', model: 'delegate:codex/gpt-6.3-astra', workDir: tmpDir, budgetCents: 5_000 },
      });
      kdb.raw.prepare(
        `INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
         VALUES (?, ?, 'assistant', 'delegate', 'prior agy delegate summary', 10, 0, ?, ?)`,
      ).run(
        'msg:del:1',
        'del-switch',
        Date.now() - 10_000,
        JSON.stringify({ externalSessionId: 'del-sim-sess-1', delegateProvider: 'agy', continuationKey: 'agy' }),
      );
      await kClient.request({
        op: 'inbox.post',
        message: { targetActorId: 'del-switch', senderId: 'user', kind: 'user', payload: { text: 'continue on codex delegate' } },
      });
      const delegateReqs: DelegateExecutionRequest[] = [];
      const spyDel: DelegateExecutor = {
        async runDelegate(req) {
          delegateReqs.push(req);
          return { exitCode: 0, text: 'codex-del-ok', externalSessionId: 'del-model-sess-1' };
        },
      };
      const rDelSwitch = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: sockPath,
        actorId: 'del-switch',
        sessionId: 's-del-switch',
        delegateExecutor: spyDel,
      });
      assert.equal(rDelSwitch.status, 'completed');
      assert.equal(delegateReqs[0]?.externalSessionId, null);
      assert.ok(delegateReqs[0]?.prompt.includes('<session-continuity-recovery>'));
      assert.ok(delegateReqs[0]?.prompt.includes('Execution runtime switched'));
      assert.ok(delegateReqs[0]?.prompt.includes('prior agy delegate summary'));
    } finally {
      await kClient.close();
      await server.close();
      kdb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
