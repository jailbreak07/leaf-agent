import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createExecdClient } from '../../execd/src/index.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { evaluateConservationInvariants } from '../../kernel/src/protocol/handlers/diagnostics-invariants.ts';
import { extractPromptTokensFromTuple } from '../../store/src/index.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import {
  findPriorDelegateSession,
  isResumeSessionNotFoundFailure,
  ReadOnlyLocalStore,
  type DelegateExecutor,
} from '../src/index.ts';
import { isCumulativeSessionUsage } from '../src/usage-accounting.ts';
import { createTestExecdDaemon } from './helpers/execd.ts';

interface AcpLogEntry {
  pid: number;
  method: string;
  sessionId?: string | null;
  promptText?: string;
}

interface MockAcpUsageSpec {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens?: number;
  totalTokens: number;
  contextUsed?: number;
  contextSize?: number;
}

function writeMockAcpBinary(
  dir: string,
  name: string,
  opts: {
    provider: 'agy' | 'kimi';
    statePath: string;
    logPath: string;
    defaultModel: string;
  },
): string {
  const binPath = path.join(dir, name);
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const STATE_PATH = ${JSON.stringify(opts.statePath)};
const LOG_PATH = ${JSON.stringify(opts.logPath)};
const PROVIDER = ${JSON.stringify(opts.provider)};
const DEFAULT_MODEL = ${JSON.stringify(opts.defaultModel)};

const readState = () => JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
const writeState = (s) => fs.writeFileSync(STATE_PATH, JSON.stringify(s), 'utf8');
const log = (entry) => fs.appendFileSync(LOG_PATH, JSON.stringify({ pid: process.pid, ...entry }) + '\\n', 'utf8');
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');

if (process.argv.includes('--version') || process.argv.includes('-V')) {
  process.stdout.write(PROVIDER === 'agy' ? 'agy 1.5.20\\n' : 'kimi 0.42.0\\n');
  process.exit(0);
}

let activeSessionId = null;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    log({ method: 'initialize' });
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {}, resume: {} },
        },
      },
    });
    return;
  }
  if (msg.method === 'session/list') {
    const state = readState();
    log({ method: 'session/list' });
    const sessions = state.listEmpty ? [] : (state.sessions || []);
    send({ id: msg.id, result: { sessions } });
    return;
  }
  if (msg.method === 'session/new') {
    const state = readState();
    state.nextId = (state.nextId || 0) + 1;
    const sid = PROVIDER + '-acp-sess-' + state.nextId;
    activeSessionId = sid;
    const cwd = msg.params?.cwd || process.cwd();
    state.sessions = [...(state.sessions || []), { sessionId: sid, cwd }];
    writeState(state);
    log({ method: 'session/new', sessionId: sid });
    const result = PROVIDER === 'agy'
      ? {
          sessionId: sid,
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              type: 'select',
              currentValue: DEFAULT_MODEL,
              options: [{ value: DEFAULT_MODEL, name: DEFAULT_MODEL }],
            },
          ],
        }
      : { sessionId: sid, modes: { availableModes: [{ id: 'yolo', name: 'YOLO' }] } };
    send({ id: msg.id, result });
    return;
  }
  if (msg.method === 'session/resume' || msg.method === 'session/load') {
    const sid = msg.params?.sessionId;
    activeSessionId = sid;
    log({ method: msg.method, sessionId: sid });
    const result = PROVIDER === 'agy'
      ? {
          sessionId: sid,
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              type: 'select',
              currentValue: DEFAULT_MODEL,
              options: [{ value: DEFAULT_MODEL, name: DEFAULT_MODEL }],
            },
          ],
        }
      : { sessionId: sid, modes: { availableModes: [{ id: 'yolo', name: 'YOLO' }] } };
    send({ id: msg.id, result });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    const val = msg.params?.value || DEFAULT_MODEL;
    const configOptions = [
      { id: 'model', name: 'Model', type: 'select', currentValue: val, options: [{ value: val, name: val }] },
    ];
    send({ method: 'session/update', params: { sessionId: msg.params?.sessionId || activeSessionId, update: { sessionUpdate: 'config_option_update', configOptions } } });
    send({ id: msg.id, result: { configOptions } });
    return;
  }
  if (msg.method === 'session/set_mode') {
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    const state = readState();
    const sid = msg.params?.sessionId || activeSessionId;
    const blocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
    const promptText = blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\\n');
    const idx = state.promptIndex || 0;
    const usages = Array.isArray(state.usages) ? state.usages : [];
    const spec = usages[idx] || usages[usages.length - 1] || null;
    state.promptIndex = idx + 1;
    writeState(state);
    log({ method: 'session/prompt', sessionId: sid, promptText });
    if (spec && typeof spec.contextUsed === 'number') {
      send({
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'usage_update',
            used: spec.contextUsed,
            size: spec.contextSize ?? 200_000,
          },
        },
      });
    }
    send({
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'reply-' + (idx + 1) + ':' + sid },
        },
      },
    });
    const usage = spec
      ? {
          inputTokens: spec.inputTokens,
          outputTokens: spec.outputTokens,
          ...(spec.cachedReadTokens !== undefined ? { cachedReadTokens: spec.cachedReadTokens } : {}),
          totalTokens: spec.totalTokens,
        }
      : undefined;
    send({ id: msg.id, result: { stopReason: 'end_turn', ...(usage ? { usage } : {}) } });
    return;
  }
  send({ id: msg.id, result: {} });
});
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

function readAcpLog(logPath: string): AcpLogEntry[] {
  if (!fs.existsSync(logPath)) return [];
  const raw = fs.readFileSync(logPath, 'utf8').trim();
  if (!raw) return [];
  return raw.split('\n').map((line) => JSON.parse(line) as AcpLogEntry);
}

describe('ACP Antigravity usage accounting & stale session recovery', () => {
  it('counts exact per-turn ACP tokens across hot reuse (execd) and preserves subset cache semantics without double-counting', async () => {
    const tmp = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-acp-usage-hot-')));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const kernelSock = path.join(tmp, 'kernel.sock');
    const execdSock = path.join(tmp, 'execd.sock');
    const workDir = path.join(tmp, 'worktree');
    const homesRoot = path.join(tmp, 'homes');
    const statePath = path.join(tmp, 'acp-state.json');
    const logPath = path.join(tmp, 'acp-log.jsonl');
    await fsp.mkdir(tracesDir, { recursive: true });
    await fsp.mkdir(workDir, { recursive: true });
    await fsp.mkdir(homesRoot, { recursive: true });

    const usages: MockAcpUsageSpec[] = [
      { inputTokens: 700, cachedReadTokens: 300, outputTokens: 300, totalTokens: 1_000, contextUsed: 700, contextSize: 200_000 },
      { inputTokens: 950, cachedReadTokens: 500, outputTokens: 350, totalTokens: 1_300, contextUsed: 950, contextSize: 200_000 },
      { inputTokens: 1_200, cachedReadTokens: 700, outputTokens: 400, totalTokens: 1_600, contextUsed: 1_200, contextSize: 200_000 },
    ];
    fs.writeFileSync(statePath, JSON.stringify({ nextId: 0, listEmpty: false, sessions: [], promptIndex: 0, usages }), 'utf8');

    const mockAgy = writeMockAcpBinary(tmp, 'mock-agy-hot.mjs', {
      provider: 'agy',
      statePath,
      logPath,
      defaultModel: 'gemini-4-neon',
    });

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: kernelSock, tracesDir });
    await kernel.start();
    const kc = new KernelClient(kernelSock);
    await kc.connect();

    const execdEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: tmp,
      TMPDIR: tmp,
      LEAF_DELEGATE_AGY_BIN: mockAgy,
      LEAF_DELEGATE_HOMES_DIR: homesRoot,
    };
    const daemon = createTestExecdDaemon({
      socketPath: execdSock,
      sandboxMode: 'local',
      worktreeGc: false,
      env: execdEnv,
      log: () => {},
    });
    await daemon.start();
    const execdClient = createExecdClient({ socketPath: execdSock });

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'root', model: 'delegate:agy/gemini-4-neon', status: 'idle' },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-acp-hot',
          kind: 'worker',
          name: 'ACP Hot Worker',
          parentId: 'root',
          model: 'delegate:agy/gemini-4-neon',
          workDir,
          status: 'idle',
        },
      });

      const runTurn = async (idx: number) => {
        await kc.request({
          op: 'inbox.post',
          message: { targetActorId: 'w-acp-hot', senderId: 'user', kind: 'user_message', payload: { text: `turn ${idx}` } },
        });
        return runTurnLoop({
          dbPath,
          tracesDir,
          socketPath: kernelSock,
          actorId: 'w-acp-hot',
          sessionId: `hot-sess-${idx}`,
          turnId: `hot-turn-${idx}`,
          delegateExecutor: execdClient as unknown as DelegateExecutor,
          requireSandboxedDelegate: true,
          env: execdEnv,
        });
      };

      const r1 = await runTurn(1);
      const r2 = await runTurn(2);
      const r3 = await runTurn(3);
      assert.equal(r1.status, 'completed', r1.reason);
      assert.equal(r2.status, 'completed', r2.reason);
      assert.equal(r3.status, 'completed', r3.reason);

      const prompts = readAcpLog(logPath).filter((e) => e.method === 'session/prompt');
      assert.equal(prompts.length, 3);
      assert.equal(new Set(prompts.map((p) => p.pid)).size, 1, 'all 3 hot-reused turns must share one ACP process PID');
      assert.equal(new Set(prompts.map((p) => p.sessionId)).size, 1, 'all 3 hot-reused turns must share one native session ID');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('w-acp-hot').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 3);
        const totals = asst.map((m) => (m.meta?.usage as { totalTokens?: number } | undefined)?.totalTokens);
        const inputs = asst.map((m) => (m.meta?.usage as { inputTokens?: number } | undefined)?.inputTokens);
        const outputs = asst.map((m) => (m.meta?.usage as { outputTokens?: number } | undefined)?.outputTokens);
        const cached = asst.map((m) => (m.meta?.usage as { cacheReadTokens?: number } | undefined)?.cacheReadTokens);
        const includesCacheFlags = asst.map((m) => (m.meta?.usage as { inputTokensIncludesCache?: boolean } | undefined)?.inputTokensIncludesCache);
        const ctxTokens = asst.map((m) => (m.meta?.usage as { contextTokens?: number } | undefined)?.contextTokens);
        const hitRates = asst.map((m) => (m.meta?.usage as { cacheHitRate?: number } | undefined)?.cacheHitRate);

        assert.deepEqual(totals, [1_000, 1_300, 1_600]);
        assert.equal(totals.reduce((sum, n) => sum + (n ?? 0), 0), 3_900);
        assert.deepEqual(inputs, [700, 950, 1_200]);
        assert.deepEqual(outputs, [300, 350, 400]);
        assert.deepEqual(cached, [300, 500, 700]);
        assert.deepEqual(includesCacheFlags, [true, true, true]);
        assert.deepEqual(ctxTokens, [700, 950, 1_200]);
        assert.ok(Math.abs((hitRates[0] ?? 0) - 300 / 700) < 1e-6);
        assert.ok(Math.abs((hitRates[1] ?? 0) - 500 / 950) < 1e-6);
        assert.ok(Math.abs((hitRates[2] ?? 0) - 700 / 1_200) < 1e-6);

        for (const msg of asst) {
          assert.equal(msg.meta?.sessionCumulativeUsage, undefined, 'per-turn ACP usage must not write a cumulative watermark');
          const u = msg.meta?.usage as Record<string, unknown>;
          const extracted = extractPromptTokensFromTuple([
            u,
            msg.meta?.inputTokens,
            msg.meta?.uncachedInputTokens,
            msg.meta?.cacheReadTokens,
            msg.meta?.cacheWriteTokens,
            msg.meta?.outputTokens,
            msg.meta?.contextTokens,
            u.totalTokens,
            msg.meta?.inputTokensIncludesCache,
            msg.meta?.agySessionId,
            msg.meta?.runtimeMode,
            msg.meta?.continuationKey,
            msg.meta?.delegateProvider,
            msg.meta?.engine,
          ]);
          assert.equal(extracted.promptTokens, u.inputTokens);
          assert.equal(extracted.uncachedInputTokens, (u.inputTokens as number) - (u.cacheReadTokens as number));
          assert.equal(extracted.cacheReadTokens, u.cacheReadTokens);
          assert.equal(extracted.outputTokens, u.outputTokens);
        }
      } finally {
        ro.close();
      }
    } finally {
      await execdClient.close().catch(() => {});
      await daemon.close();
      await kc.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves equal per-turn usage and contextTokens across cold-process ACP resumes (direct path, no execd)', async () => {
    const tmp = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-acp-usage-cold-')));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const kernelSock = path.join(tmp, 'kernel.sock');
    const workDir = path.join(tmp, 'worktree');
    const settingsPath = path.join(tmp, 'settings.json');
    const statePath = path.join(tmp, 'acp-state.json');
    const logPath = path.join(tmp, 'acp-log.jsonl');
    await fsp.mkdir(tracesDir, { recursive: true });
    await fsp.mkdir(workDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: 'agy-cli' }), 'utf8');

    const equalUsage: MockAcpUsageSpec = {
      inputTokens: 700,
      cachedReadTokens: 400,
      outputTokens: 300,
      totalTokens: 1_000,
      contextUsed: 700,
      contextSize: 200_000,
    };
    fs.writeFileSync(
      statePath,
      JSON.stringify({ nextId: 0, listEmpty: false, sessions: [], promptIndex: 0, usages: [equalUsage, equalUsage, equalUsage] }),
      'utf8',
    );
    const mockAgy = writeMockAcpBinary(tmp, 'mock-agy-cold.mjs', {
      provider: 'agy',
      statePath,
      logPath,
      defaultModel: 'gemini-4-neon',
    });

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: kernelSock, tracesDir });
    await kernel.start();
    const kc = new KernelClient(kernelSock);
    await kc.connect();

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: tmp,
      TMPDIR: tmp,
      LEAF_AGY_BIN: mockAgy,
    };

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'root-acp-cold',
          kind: 'root',
          name: 'ACP Cold Root',
          model: 'agy/gemini-4-neon',
          workDir,
          status: 'idle',
        },
      });

      for (const idx of [1, 2, 3]) {
        await kc.request({
          op: 'inbox.post',
          message: { targetActorId: 'root-acp-cold', senderId: 'user', kind: 'user_message', payload: { text: `cold turn ${idx}` } },
        });
        const res = await runFixtureTurn({
          dbPath,
          tracesDir,
          socketPath: kernelSock,
          actorId: 'root-acp-cold',
          sessionId: `cold-sess-${idx}`,
          turnId: `cold-turn-${idx}`,
          settingsPath,
          env,
        });
        assert.equal(res.status, 'completed', res.reason);
      }

      const prompts = readAcpLog(logPath).filter((e) => e.method === 'session/prompt');
      assert.equal(prompts.length, 3);
      assert.equal(new Set(prompts.map((p) => p.pid)).size, 3, 'cold resumes must spawn a distinct ACP process per turn');
      assert.equal(new Set(prompts.map((p) => p.sessionId)).size, 1, 'all 3 cold turns must resume the same native session ID');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('root-acp-cold').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 3);
        for (const msg of asst) {
          const u = msg.meta?.usage as Record<string, unknown>;
          assert.equal(u.inputTokens, 700);
          assert.equal(u.outputTokens, 300);
          assert.equal(u.cacheReadTokens, 400);
          assert.equal(u.totalTokens, 1_000, 'equal cold-resumed turns must NOT zero out');
          assert.equal(u.contextTokens, 700, 'contextTokens must survive equal cold-resumed turns');
          assert.equal(u.inputTokensIncludesCache, true);
          assert.equal(msg.meta?.contextTokens, 700);
          assert.equal(msg.meta?.sessionCumulativeUsage, undefined);
        }
      } finally {
        ro.close();
      }
    } finally {
      await kc.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  for (const provider of ['agy', 'kimi'] as const) {
    it(`recovers stale unlisted ${provider} ACP sessions into a hydrated fresh session on the direct path`, async () => {
      const tmp = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), `leaf-acp-stale-direct-${provider}-`)));
      const dbPath = path.join(tmp, 'state.db');
      const tracesDir = path.join(tmp, 'traces');
      const kernelSock = path.join(tmp, 'kernel.sock');
      const workDir = path.join(tmp, 'worktree');
      const settingsPath = path.join(tmp, 'settings.json');
      const statePath = path.join(tmp, 'acp-state.json');
      const logPath = path.join(tmp, 'acp-log.jsonl');
      await fsp.mkdir(tracesDir, { recursive: true });
      await fsp.mkdir(workDir, { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify({ runtimeMode: provider === 'agy' ? 'agy-cli' : 'kimi' }), 'utf8');
      fs.writeFileSync(statePath, JSON.stringify({ nextId: 0, listEmpty: false, sessions: [], promptIndex: 0, usages: [] }), 'utf8');

      const mockBin = writeMockAcpBinary(tmp, `mock-${provider}-direct.mjs`, {
        provider,
        statePath,
        logPath,
        defaultModel: provider === 'agy' ? 'gemini-4-neon' : 'kimi-k2',
      });

      const db = openKernelDb(dbPath);
      const kernel = new KernelServer(db, { socketPath: kernelSock, tracesDir });
      await kernel.start();
      const kc = new KernelClient(kernelSock);
      await kc.connect();

      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: tmp,
        TMPDIR: tmp,
        ...(provider === 'agy' ? { LEAF_AGY_BIN: mockBin } : { LEAF_KIMI_BIN: mockBin }),
      };

      try {
        const actorId = `root-stale-${provider}`;
        await kc.request({
          op: 'actor.upsert',
          actor: {
            id: actorId,
            kind: 'root',
            name: `Stale Direct ${provider}`,
            model: provider === 'agy' ? 'agy/gemini-4-neon' : 'kimi/kimi-k2',
            workDir,
            status: 'idle',
          },
        });

        const runTurn = async (idx: number, text: string) => {
          await kc.request({
            op: 'inbox.post',
            message: { targetActorId: actorId, senderId: 'user', kind: 'user_message', payload: { text } },
          });
          return runFixtureTurn({
            dbPath,
            tracesDir,
            socketPath: kernelSock,
            actorId,
            sessionId: `direct-${provider}-${idx}`,
            turnId: `direct-turn-${provider}-${idx}`,
            settingsPath,
            env,
          });
        };

        // Turn 1: creates initial session `*-acp-sess-1`.
        const t1 = await runTurn(1, 'hello first turn');
        assert.equal(t1.status, 'completed', t1.reason);
        assert.equal(t1.externalSessionId, `${provider}-acp-sess-1`);

        // Simulate session disappearing from native CLI `session/list`.
        const stateBeforeT2 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        stateBeforeT2.listEmpty = true;
        fs.writeFileSync(statePath, JSON.stringify(stateBeforeT2), 'utf8');

        // Turn 2: `session/list` returns [] -> must NOT fail with unsupported_option:cwd;
        // must transparently invalidate old session ID and open a fresh session with Leaf hydration.
        const t2 = await runTurn(2, 'follow up after unlist');
        assert.equal(t2.status, 'completed', t2.reason);
        assert.equal(t2.externalSessionId, `${provider}-acp-sess-2`);
        assert.equal(t2.finalReplyText, `reply-2:${provider}-acp-sess-2`);

        // Restore listing for the new session; Turn 3 must resume `*-acp-sess-2` directly.
        const stateBeforeT3 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        stateBeforeT3.listEmpty = false;
        fs.writeFileSync(statePath, JSON.stringify(stateBeforeT3), 'utf8');

        const t3 = await runTurn(3, 'third turn on recovered session');
        assert.equal(t3.status, 'completed', t3.reason);
        assert.equal(t3.externalSessionId, `${provider}-acp-sess-2`);
        assert.equal(t3.finalReplyText, `reply-3:${provider}-acp-sess-2`);

        const entries = readAcpLog(logPath);
        const prompts = entries.filter((e) => e.method === 'session/prompt');
        assert.equal(prompts.length, 3);
        assert.equal(prompts[0]?.sessionId, `${provider}-acp-sess-1`);
        assert.equal(prompts[1]?.sessionId, `${provider}-acp-sess-2`);
        assert.equal(prompts[2]?.sessionId, `${provider}-acp-sess-2`);
        assert.ok(
          prompts[1]?.promptText?.includes('<leaf-system-context>') &&
            prompts[1]?.promptText?.includes('<session-continuity-recovery>'),
          `recovered fresh ${provider} prompt must include Leaf context hydration`,
        );
      } finally {
        await kc.close();
        await kernel.close();
        db.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it(`recovers stale unlisted ${provider} ACP sessions across execd daemon restart without INTERNAL_ERROR`, async () => {
      const tmp = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), `leaf-acp-stale-execd-${provider}-`)));
      const dbPath = path.join(tmp, 'state.db');
      const tracesDir = path.join(tmp, 'traces');
      const kernelSock = path.join(tmp, 'kernel.sock');
      const execdSock = path.join(tmp, 'execd.sock');
      const workDir = path.join(tmp, 'worktree');
      const homesRoot = path.join(tmp, 'homes');
      const statePath = path.join(tmp, 'acp-state.json');
      const logPath = path.join(tmp, 'acp-log.jsonl');
      await fsp.mkdir(tracesDir, { recursive: true });
      await fsp.mkdir(workDir, { recursive: true });
      await fsp.mkdir(homesRoot, { recursive: true });
      fs.writeFileSync(statePath, JSON.stringify({ nextId: 0, listEmpty: false, sessions: [], promptIndex: 0, usages: [] }), 'utf8');

      const mockBin = writeMockAcpBinary(tmp, `mock-${provider}-execd.mjs`, {
        provider,
        statePath,
        logPath,
        defaultModel: provider === 'agy' ? 'gemini-4-neon' : 'kimi-k2',
      });

      const db = openKernelDb(dbPath);
      const kernel = new KernelServer(db, { socketPath: kernelSock, tracesDir });
      await kernel.start();
      const kc = new KernelClient(kernelSock);
      await kc.connect();

      const execdEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: tmp,
        TMPDIR: tmp,
        LEAF_DELEGATE_HOMES_DIR: homesRoot,
        ...(provider === 'agy'
          ? { LEAF_DELEGATE_AGY_BIN: mockBin }
          : { LEAF_DELEGATE_KIMI_BIN: mockBin, LEAF_KIMI_BIN: mockBin }),
      };

      let daemon = createTestExecdDaemon({
        socketPath: execdSock,
        sandboxMode: 'local',
        worktreeGc: false,
        env: execdEnv,
        log: () => {},
      });
      await daemon.start();
      let execdClient = createExecdClient({ socketPath: execdSock });

      try {
        const actorId = `worker-stale-${provider}`;
        await kc.request({
          op: 'actor.upsert',
          actor: { id: 'root', kind: 'root', name: 'root', model: `delegate:${provider}`, status: 'idle' },
        });
        await kc.request({
          op: 'actor.upsert',
          actor: {
            id: actorId,
            kind: 'worker',
            name: `Stale Execd ${provider}`,
            parentId: 'root',
            model: provider === 'agy' ? 'delegate:agy/gemini-4-neon' : 'delegate:kimi',
            workDir,
            status: 'idle',
          },
        });

        const runTurn = async (idx: number, text: string) => {
          await kc.request({
            op: 'inbox.post',
            message: { targetActorId: actorId, senderId: 'user', kind: 'user_message', payload: { text } },
          });
          return runFixtureTurn({
            dbPath,
            tracesDir,
            socketPath: kernelSock,
            actorId,
            sessionId: `execd-${provider}-${idx}`,
            turnId: `execd-turn-${provider}-${idx}`,
            delegateExecutor: execdClient as unknown as DelegateExecutor,
            requireSandboxedDelegate: true,
            env: execdEnv,
          });
        };

        // Turn 1 establishes session `*-acp-sess-1`.
        const t1 = await runTurn(1, 'execd first turn');
        assert.equal(t1.status, 'completed', t1.reason);
        assert.equal(t1.externalSessionId, `${provider}-acp-sess-1`);

        // Restart execd (clearing retained warm pool) AND make `session/list` return [].
        await execdClient.close();
        await daemon.close();
        const stateBeforeT2 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        stateBeforeT2.listEmpty = true;
        fs.writeFileSync(statePath, JSON.stringify(stateBeforeT2), 'utf8');

        daemon = createTestExecdDaemon({
          socketPath: execdSock,
          sandboxMode: 'local',
          worktreeGc: false,
          env: execdEnv,
          log: () => {},
        });
        await daemon.start();
        execdClient = createExecdClient({ socketPath: execdSock });

        // Turn 2: execd returns structured `session_not_found`, Runner invalidates old session ID
        // and transparently falls back to a fresh session with context hydration.
        const t2 = await runTurn(2, 'execd follow up after restart and unlist');
        assert.equal(t2.status, 'completed', t2.reason);
        assert.equal(t2.externalSessionId, `${provider}-acp-sess-2`);
        assert.equal(t2.finalReplyText, `reply-2:${provider}-acp-sess-2`);

        // Restart execd again with `*-acp-sess-2` present in `session/list` -> Turn 3 resumes it cleanly.
        await execdClient.close();
        await daemon.close();
        const stateBeforeT3 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        stateBeforeT3.listEmpty = false;
        fs.writeFileSync(statePath, JSON.stringify(stateBeforeT3), 'utf8');

        daemon = createTestExecdDaemon({
          socketPath: execdSock,
          sandboxMode: 'local',
          worktreeGc: false,
          env: execdEnv,
          log: () => {},
        });
        await daemon.start();
        execdClient = createExecdClient({ socketPath: execdSock });

        const t3 = await runTurn(3, 'execd third turn after recovery');
        assert.equal(t3.status, 'completed', t3.reason);
        assert.equal(t3.externalSessionId, `${provider}-acp-sess-2`);
        assert.equal(t3.finalReplyText, `reply-3:${provider}-acp-sess-2`);

        const prompts = readAcpLog(logPath).filter((e) => e.method === 'session/prompt');
        assert.equal(prompts.length, 3);
        assert.equal(prompts[0]?.sessionId, `${provider}-acp-sess-1`);
        assert.equal(prompts[1]?.sessionId, `${provider}-acp-sess-2`);
        assert.equal(prompts[2]?.sessionId, `${provider}-acp-sess-2`);
        assert.ok(
          prompts[1]?.promptText?.includes('<leaf-system-context>') &&
            prompts[1]?.promptText?.includes('<session-continuity-recovery>'),
          `execd recovered fresh ${provider} prompt must include Leaf context hydration`,
        );
      } finally {
        await execdClient.close().catch(() => {});
        await daemon.close();
        await kc.close();
        await kernel.close();
        db.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  }

  it('recognizes structured unresumable session codes/reasons, treats turn_total as non-cumulative, and stops scanning past invalidated sessions', () => {
    assert.equal(
      isCumulativeSessionUsage({
        usage: { inputTokens: 700, outputTokens: 300, totalTokens: 1_000, usageKind: 'turn_total' },
        rawCli: 'delegate:agy',
        targetContinuationKey: 'agy',
      }),
      false,
    );
    assert.equal(
      isCumulativeSessionUsage({
        usage: { inputTokens: 700, outputTokens: 300, totalTokens: 1_000, usageKind: 'cumulative_session' },
        rawCli: 'delegate:agy',
        targetContinuationKey: 'agy',
      }),
      true,
    );

    assert.equal(isResumeSessionNotFoundFailure({ exitCode: 1, code: 'session_not_found' }), true);
    assert.equal(isResumeSessionNotFoundFailure({ exitCode: 1, code: 'session_resume_unavailable' }), true);
    assert.equal(isResumeSessionNotFoundFailure({ exitCode: 1, reason: 'not_listed' }), true);
    assert.equal(isResumeSessionNotFoundFailure({ exitCode: 1, reason: 'other_cwd' }), true);
    assert.equal(
      isResumeSessionNotFoundFailure({
        exitCode: 1,
        events: [{ type: 'error', code: 'session_not_found', message: 'unlisted' }],
      }),
      true,
    );
    assert.equal(
      isResumeSessionNotFoundFailure({
        exitCode: 1,
        error: 'cannot confirm the saved directory of session abc-123; this runtime resumes in its saved directory, so open a new session instead',
      }),
      true,
    );
    assert.equal(isResumeSessionNotFoundFailure({ exitCode: 0, code: 'session_not_found' }), false);

    // Verify scanPriorSession does not resurrect a dead session ID past a `sessionInvalidated: true` row.
    const fakeStore = {
      messages: {
        listByActor: () => [
          {
            id: 'm1',
            actorId: 'a1',
            role: 'assistant',
            kind: 'delegate',
            summary: 'ok',
            createdAt: 1000,
            meta: { externalSessionId: 'dead-sid-1', continuationKey: 'agy', delegateProvider: 'agy' },
          },
          {
            id: 'm2',
            actorId: 'a1',
            role: 'assistant',
            kind: 'delegate',
            summary: 'failed after invalidation',
            createdAt: 2000,
            meta: { failed: true, sessionInvalidated: true, continuationKey: 'agy', delegateProvider: 'agy' },
          },
        ],
      },
    } as unknown as ReadOnlyLocalStore;
    const prior = findPriorDelegateSession(fakeStore, 'a1', 'agy');
    assert.equal(prior.sessionId, null);
  });

  it('populates single-step ACP turn_total contextTokens when usage_update is absent and keeps telemetry_conservation ok', async () => {
    const tmp = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-acp-single-step-ctx-')));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const kernelSock = path.join(tmp, 'kernel.sock');
    const execdSock = path.join(tmp, 'execd.sock');
    const workDir = path.join(tmp, 'worktree');
    const homesRoot = path.join(tmp, 'homes');
    const statePath = path.join(tmp, 'acp-state.json');
    const logPath = path.join(tmp, 'acp-log.jsonl');
    await fsp.mkdir(tracesDir, { recursive: true });
    await fsp.mkdir(workDir, { recursive: true });
    await fsp.mkdir(homesRoot, { recursive: true });

    // Omit contextUsed so mock-agy emits only session/prompt response usage (no usage_update).
    const usages: MockAcpUsageSpec[] = [
      { inputTokens: 82_000, cachedReadTokens: 60_000, outputTokens: 320, totalTokens: 82_320 },
    ];
    fs.writeFileSync(statePath, JSON.stringify({ nextId: 0, listEmpty: false, sessions: [], promptIndex: 0, usages }), 'utf8');

    const mockAgy = writeMockAcpBinary(tmp, 'mock-agy-no-ctx-update.mjs', {
      provider: 'agy',
      statePath,
      logPath,
      defaultModel: 'gemini-4-neon',
    });

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: kernelSock, tracesDir });
    await kernel.start();
    const kc = new KernelClient(kernelSock);
    await kc.connect();

    const execdEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: tmp,
      TMPDIR: tmp,
      LEAF_DELEGATE_AGY_BIN: mockAgy,
      LEAF_AGY_BIN: mockAgy,
      LEAF_PERSISTENT_DELEGATE_HOMES_ROOT: homesRoot,
      LEAF_DISABLE_LOCAL_RUNTIME_ENV: '1',
    };
    const daemon = createTestExecdDaemon({
      socketPath: execdSock,
      env: execdEnv,
      sandboxMode: 'local',
      worktreeGc: false,
      log() {},
    });
    await daemon.start();
    const execdClient = createExecdClient({ socketPath: execdSock });

    try {
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'root', model: 'delegate:agy/gemini-4-neon', status: 'idle' },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-acp-single-step',
          kind: 'worker',
          parentId: 'root',
          name: 'ACP Single Step Worker',
          status: 'idle',
          model: 'delegate:agy/gemini-4-neon',
          workDir,
          budgetCents: 10_000,
        },
      });
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'w-acp-single-step',
          senderId: 'user',
          kind: 'user_message',
          payload: { text: 'single step without usage_update' },
        },
      });

      const res = await runTurnLoop({
        dbPath,
        tracesDir,
        socketPath: kernelSock,
        actorId: 'w-acp-single-step',
        sessionId: 'single-step-sess-1',
        turnId: 'single-step-turn-1',
        delegateExecutor: execdClient as unknown as DelegateExecutor,
        requireSandboxedDelegate: true,
        env: execdEnv,
      });
      assert.equal(res.status, 'completed', res.reason);

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      try {
        const asst = ro.messages.listByActor('w-acp-single-step').filter((m) => m.role === 'assistant');
        assert.equal(asst.length, 1);
        assert.equal(asst[0]!.meta?.inputTokens, 82_000);
        assert.equal(asst[0]!.meta?.contextTokens, 82_000);
        assert.equal((asst[0]!.meta?.usage as { contextTokens?: number } | undefined)?.contextTokens, 82_000);
      } finally {
        ro.close();
      }

      const inv = evaluateConservationInvariants(db.raw, { actorId: 'w-acp-single-step', actorKind: 'root' });
      const tel = inv.checks.find((c) => c.law === 'telemetry_conservation')!;
      assert.equal(tel.status, 'ok', `expected telemetry_conservation ok, got: ${tel.summary}`);
      assert.equal(tel.count, 0);
    } finally {
      await execdClient.close().catch(() => {});
      await daemon.close();
      await kc.close();
      await kernel.close();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
