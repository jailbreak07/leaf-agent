import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { runnerChildEnv } from './runner-child-env.ts';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  resolveModelProviderFromEnv,
  resolveProviderForActorModel,
} from '../../cli/src/runner-daemon.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import {
  createModelProvider,
  DeterministicMockProvider,
  type DelegateExecutionRequest,
  type DelegateExecutor,
  type ToolExecutorBridge,
} from '../src/index.ts';

async function createKernelHarness(prefix: string) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(tmp, 'state.db');
  const tracesDir = path.join(tmp, 'traces');
  const sock = path.join(tmp, 'kernel.sock');
  const db = openKernelDb(dbPath);
  const kernel = new KernelServer(db, { socketPath: sock, tracesDir });
  await kernel.start();
  const kc = new KernelClient(sock);
  await kc.connect();
  await kc.request({
    op: 'actor.upsert',
    actor: { id: 'root', kind: 'root', name: 'root', model: 'google/gemini-2.5-pro', status: 'idle' },
  });
  await kc.request({
    op: 'issue.create',
    issue: { id: 'I6001', num: 6001, title: 'Wave 6 fix pack B test', status: 'doing', assigneeId: 'root' },
  });
  return {
    tmp, dbPath, tracesDir, sock, db, kernel, kc,
    async cleanup() {
      await kc.close();
      await kernel.close();
      db.close();
      await fsp.rm(tmp, { recursive: true, force: true });
    },
  };
}

describe('Runner & CLI Regressions (403 curl stderr, delegate suffix, OpenAI reasoning, provider keys, max steps, sandboxed delegate)', () => {
  it('stderr curl 403 does NOT halt engine, while delegate:agy/<model> forwards model suffix cleanly', async () => {
    const h = await createKernelHarness('leaf-w6-del-');
    try {
      await h.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-agy-m',
          kind: 'worker',
          name: 'agy-m',
          parentId: 'root',
          model: 'delegate:agy/gemini-4-neon',
          workDir: h.tmp,
          status: 'idle',
        },
      });
      await h.kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-agy-m', senderId: 'root', kind: 'delegate', refId: 'I6001', payload: { goal: 'test curl' } },
      });

      const received: DelegateExecutionRequest[] = [];
      const executor: DelegateExecutor = {
        async runDelegate(req) {
          received.push(req);
          return {
            exitCode: 1,
            text: '',
            stderr: 'curl: (22) The requested URL returned error: 403 Forbidden',
          };
        },
      };

      const summary = await runTurnLoop({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sock,
        actorId: 'w-agy-m',
        sessionId: 'sess-w6-1',
        delegateExecutor: executor,
      });

      assert.equal(summary.status, 'failed');
      assert.equal(summary.reason, 'delegate_exit_code:1');
      assert.equal(received[0]!.provider, 'agy');
      assert.equal(received[0]!.model, 'gemini-4-neon');

      const engStatus = await h.kc.request<{ state: string }>({ op: 'engine.status', engine: 'delegate:agy' });
      assert.notEqual(engStatus.state, 'halted_fatal', 'routine curl 403 stderr must NOT halt engine');
    } finally {
      await h.cleanup();
    }
  });

  it('standard OpenAI endpoint omits reasoning_effort by default, uses max_completion_tokens for o3/gpt-5, auto-loads LEAF_PROVIDER_KEYS_FILE for openai, and retries 1-slot transient 503', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-w6-p15-'));
    const bodies: Array<Record<string, unknown>> = [];
    let attempt = 0;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        attempt += 1;
        bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>);
        if (req.headers.authorization === 'Bearer slot-retry-key' && attempt === 3) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'temporary 503' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            id: 'c1',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 2 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      // 1. Standard openai gpt-4o: NO reasoning_effort, uses max_tokens
      const stdOpenAi = createModelProvider({ kind: 'openai', apiKey: 'k1', baseUrl, env: {}, retry: false });
      await stdOpenAi.generate({
        model: 'gpt-4o',
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      });
      assert.equal('reasoning_effort' in bodies[0]!, false);
      assert.ok('max_tokens' in bodies[0]!);

      // 2. OpenAI o3-mini on chat completions: uses max_completion_tokens
      await stdOpenAi.generate({
        model: 'o3-mini',
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      });
      assert.ok('max_completion_tokens' in bodies[1]!);

      // 3. LEAF_PROVIDER_KEYS_FILE auto-pool works for openai AND 1-slot pool retries transient 503
      const keysPath = path.join(tmp, 'keys.json');
      fs.writeFileSync(
        keysPath,
        JSON.stringify({
          providers: {
            openai: { slots: [{ id: 'oa-1', apiKey: 'slot-retry-key', baseUrl }] },
          },
        }),
        { mode: 0o600 },
      );
      const pooledOpenAi = createModelProvider({
        kind: 'openai',
        env: { LEAF_PROVIDER_KEYS_FILE: keysPath },
        retry: { maxRetries: 2, baseDelayMs: 5, maxDelayMs: 20 },
      });
      const res = await pooledOpenAi.generate({
        model: 'gpt-4o',
        system: 'sys',
        messages: [{ role: 'user', content: 'retry me' }],
        tools: [],
      });
      assert.equal(res.text, 'ok');
      assert.equal(attempt, 4, '1-slot key pool must retry transient 503 once and succeed');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('resolveModelProviderFromEnv detects LEAF_GEMINI_KEYS, LEAF_CUSTOM_GATEWAY_*, LEAF_PROVIDER_KEYS_FILE, and routes per-actor model prefix', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-w6-p17-'));
    try {
      const fromGeminiKeys = resolveModelProviderFromEnv({ LEAF_GEMINI_KEYS: 'k1,k2' });
      assert.equal(fromGeminiKeys.providerKind, 'gemini');
      assert.ok(fromGeminiKeys.provider);

      const fromCustomEnv = resolveModelProviderFromEnv({
        LEAF_CUSTOM_GATEWAY_API_KEY: 'gw-key',
        LEAF_CUSTOM_GATEWAY_BASE_URL: 'http://127.0.0.1:4000/v1',
      });
      assert.equal(fromCustomEnv.providerKind, 'custom');
      assert.equal(fromCustomEnv.provider?.kind, 'custom');

      const fromAlias = resolveModelProviderFromEnv({
        LEAF_MODEL_PROVIDER: 'openai-compatible',
        OPENAI_API_KEY: 'sk-compat',
        OPENAI_BASE_URL: 'http://127.0.0.1:4001/v1',
      });
      assert.equal(fromAlias.providerKind, 'custom');
      assert.equal(fromAlias.provider?.kind, 'custom');

      const keysPath = path.join(tmp, 'keys.json');
      fs.writeFileSync(
        keysPath,
        JSON.stringify({ providers: { anthropic: { slots: [{ id: 'a1', apiKey: 'sk-' + 'ant-1' }] } } }),
        { mode: 0o600 },
      );
      const fromKeysFile = resolveModelProviderFromEnv({ LEAF_PROVIDER_KEYS_FILE: keysPath });
      assert.equal(fromKeysFile.providerKind, 'anthropic');
      assert.ok(fromKeysFile.provider);

      const multiEnv = { OPENAI_API_KEY: 'sk-oa', ANTHROPIC_API_KEY: 'sk-ant' };
      const { provider: defaultProv } = resolveModelProviderFromEnv(multiEnv);
      assert.equal(defaultProv?.kind, 'openai');
      const cache = new Map([[defaultProv!.kind, defaultProv!]]);
      const anthProv = resolveProviderForActorModel('anthropic/claude-sonnet-4-5', defaultProv, cache, multiEnv);
      assert.equal(anthProv?.kind, 'anthropic');
      const oaProv = resolveProviderForActorModel('openai/gpt-5', defaultProv, cache, multiEnv);
      assert.equal(oaProv?.kind, 'openai');
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('runner-loop emits max_steps_reached without prematurely draining inbox, skips post-abort tools, and pool mode exits when actor is held', async () => {
    const h = await createKernelHarness('leaf-w6-p18-');
    try {
      // 1. maxSteps hit with toolCalls -> status: interrupted, reason: max_steps_reached, inbox NOT drained
      await h.kc.request({
        op: 'actor.upsert',
        actor: { id: 'a-max', kind: 'worker', name: 'a-max', parentId: 'root', model: 'mock', status: 'idle' },
      });
      await h.kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'a-max', senderId: 'root', kind: 'message', payload: { text: 'loop' } },
      });
      const maxRes = await runFixtureTurn({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sock,
        actorId: 'a-max',
        sessionId: 'sess-max',
        maxSteps: 1,
        provider: new DeterministicMockProvider({
          steps: [{ text: 'calling tool', toolCalls: [{ callId: 'c1', tool: 'read', args: { path: 'a.txt' } }] }],
        }),
      });
      assert.equal(maxRes.status, 'interrupted');
      assert.equal(maxRes.reason, 'max_steps_reached');
      assert.deepEqual(maxRes.drainedInboxSeqs, []);

      // 2. Post-abort tool short-circuit: tc2 MUST NOT invoke toolExecutor.executeCall after tc1 aborts
      await h.kc.request({
        op: 'actor.upsert',
        actor: { id: 'a-abort', kind: 'worker', name: 'a-abort', parentId: 'root', model: 'mock', status: 'idle' },
      });
      await h.kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'a-abort', senderId: 'root', kind: 'message', payload: { text: 'two tools' } },
      });
      const executedCalls: string[] = [];
      const fakeExecutor = {
        async executeCall(_batch: unknown, spec: { callId: string; tool: string }) {
          executedCalls.push(spec.callId);
          // Send kernel interrupt during tc1 so turnAbort fires before tc2
          await h.kc.request({ op: 'actor.interrupt', actorId: 'a-abort', reason: 'stop_now' });
          await new Promise((r) => setTimeout(r, 40));
          return {
            record: { id: 'tool-1', assistantId: 'a1', callId: spec.callId, tool: spec.tool, text: 'done', isError: false, meta: { outcome: 'ok' } },
            outboundInbox: [],
            endTurn: false,
          };
        },
      } as unknown as ToolExecutorBridge;
      await runFixtureTurn({
        dbPath: h.dbPath,
        tracesDir: h.tracesDir,
        socketPath: h.sock,
        actorId: 'a-abort',
        sessionId: 'sess-abort',
        maxSteps: 1,
        toolExecutor: fakeExecutor,
        provider: new DeterministicMockProvider({
          steps: [{
            text: 'running 2 tools',
            toolCalls: [
              { callId: 'tc1', tool: 'bash', args: { command: 'echo 1' } },
              { callId: 'tc2', tool: 'bash', args: { command: 'echo 2' } },
            ],
          }],
        }),
      });
      assert.deepEqual(executedCalls, ['tc1'], 'tc2 must NOT execute after turnAbort fired');

      // 3. Pool mode exits cleanly after poolIdleExitMs when actor is held with undrained inbox (no infinite spin)
      await h.kc.request({
        op: 'actor.upsert',
        actor: { id: 'a-held', kind: 'worker', name: 'a-held', parentId: 'root', model: 'mock', status: 'held' },
      });
      await h.kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'a-held', senderId: 'root', kind: 'message', payload: { text: 'held msg' } },
      });
      const runnerLoopPath = fileURLToPath(new URL('../src/runner-loop.ts', import.meta.url));
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(process.execPath, ['--conditions=@leaf/source', runnerLoopPath], {
          env: {
            ...runnerChildEnv(),
            LEAF_STATE_DB: h.dbPath,
            LEAF_TRACES_DIR: h.tracesDir,
            LEAF_KERNEL_SOCK: h.sock,
            LEAF_ACTOR_ID: 'a-held',
            LEAF_SESSION_ID: 'pool-held',
            LEAF_POOL_MAX_TURNS: '5',
            LEAF_POOL_IDLE_EXIT_MS: '120',
          },
          stdio: 'ignore',
        });
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('pool runner hung spinning on held actor'));
        }, 4000);
        child.on('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      assert.equal(exitCode, 0);
    } finally {
      await h.cleanup();
    }
  });

  it('runner-daemon.ts passes requireSandboxedDelegate=true in strict mode when LEAF_EXECD_SOCK is unset', async () => {
    const h = await createKernelHarness('leaf-w6-p04-');
    try {
      await h.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-del-strict',
          kind: 'worker',
          name: 'del-strict',
          parentId: 'root',
          model: 'delegate:agy',
          workDir: h.tmp,
          status: 'idle',
        },
      });
      await h.kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-del-strict', senderId: 'root', kind: 'delegate', refId: 'I6001', payload: { goal: 'must fail closed' } },
      });

      const daemonPath = fileURLToPath(new URL('../../cli/src/runner-daemon.ts', import.meta.url));
      const cleanEnv = runnerChildEnv();
      delete cleanEnv.LEAF_EXECD_SOCK;
      delete cleanEnv.LEAF_CONTAINER_ISOLATED;
      const lines: string[] = [];
      const child = spawn(process.execPath, ['--conditions=@leaf/source', daemonPath], {
        env: {
          ...cleanEnv,
          LEAF_STATE_DB: h.dbPath,
          LEAF_TRACES_DIR: h.tracesDir,
          LEAF_KERNEL_SOCK: h.sock,
          LEAF_RUNNER_ID: 'runner-p04-test',
          LEAF_MODE: 'server',
          LEAF_SANDBOX_MODE: 'strict',
          LEAF_RUNNER_AUTO_DISPATCH: '1',
          LEAF_RUNNER_POLL_MS: '20',
          LEAF_RUNNER_FALLBACK_DELAY_MS: '100',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const foundReason = await new Promise<string | null>((resolve) => {
        let buf = '';
        const timer = setTimeout(() => {
          child.kill('SIGTERM');
          resolve(null);
        }, 5000);
        child.stdout?.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          let nl = buf.indexOf('\n');
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line) {
              lines.push(line);
              try {
                const ev = JSON.parse(line) as { event?: string; reason?: string };
                if (ev.event === 'runner.turn' && typeof ev.reason === 'string' && ev.reason.includes('delegate_sandbox_required')) {
                  clearTimeout(timer);
                  child.kill('SIGTERM');
                  resolve(ev.reason);
                }
              } catch { /* ignore */ }
            }
            nl = buf.indexOf('\n');
          }
        });
      });

      await new Promise<void>((r) => child.once('exit', () => r()));
      assert.match(foundReason ?? '', /delegate_sandbox_required/, `expected fail-closed delegate_sandbox_required, got logs: ${lines.join(' | ')}`);
    } finally {
      await h.cleanup();
    }
  });

  it('runner-daemon.ts passes requireSandboxedDelegate=true in lightweight mode when LEAF_EXECD_SOCK is unset', async () => {
    const h = await createKernelHarness('leaf-w6-p04-lw-');
    try {
      await h.kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'w-del-lightweight',
          kind: 'worker',
          name: 'del-lightweight',
          parentId: 'root',
          model: 'delegate:agy',
          workDir: h.tmp,
          status: 'idle',
        },
      });
      await h.kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'w-del-lightweight', senderId: 'root', kind: 'delegate', refId: 'I6001', payload: { goal: 'must fail closed in lightweight' } },
      });

      const daemonPath = fileURLToPath(new URL('../../cli/src/runner-daemon.ts', import.meta.url));
      const cleanEnv = runnerChildEnv();
      delete cleanEnv.LEAF_EXECD_SOCK;
      delete cleanEnv.LEAF_CONTAINER_ISOLATED;
      const lines: string[] = [];
      const child = spawn(process.execPath, ['--conditions=@leaf/source', daemonPath], {
        env: {
          ...cleanEnv,
          LEAF_STATE_DB: h.dbPath,
          LEAF_TRACES_DIR: h.tracesDir,
          LEAF_KERNEL_SOCK: h.sock,
          LEAF_RUNNER_ID: 'runner-p04-lw-test',
          LEAF_MODE: 'server',
          LEAF_SANDBOX_MODE: 'lightweight',
          LEAF_RUNNER_AUTO_DISPATCH: '1',
          LEAF_RUNNER_POLL_MS: '20',
          LEAF_RUNNER_FALLBACK_DELAY_MS: '100',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const foundReason = await new Promise<string | null>((resolve) => {
        let buf = '';
        const timer = setTimeout(() => {
          child.kill('SIGTERM');
          resolve(null);
        }, 5000);
        child.stdout?.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          let nl = buf.indexOf('\n');
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line) {
              lines.push(line);
              try {
                const ev = JSON.parse(line) as { event?: string; reason?: string };
                if (ev.event === 'runner.turn' && typeof ev.reason === 'string' && ev.reason.includes('delegate_sandbox_required')) {
                  clearTimeout(timer);
                  child.kill('SIGTERM');
                  resolve(ev.reason);
                }
              } catch { /* ignore */ }
            }
            nl = buf.indexOf('\n');
          }
        });
      });

      await new Promise<void>((r) => child.once('exit', () => r()));
      assert.match(foundReason ?? '', /delegate_sandbox_required/, `expected fail-closed delegate_sandbox_required in lightweight mode, got logs: ${lines.join(' | ')}`);
    } finally {
      await h.cleanup();
    }
  });
});
