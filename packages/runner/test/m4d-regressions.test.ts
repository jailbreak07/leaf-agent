import assert from 'node:assert/strict';
import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createSandboxDriver } from '../../execd/src/index.ts';
import { KernelClient, KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import {
  BoundaryClient,
  BUILTIN_TOOL_DECLARATIONS,
  createModelProvider,
  estimateCostCents,
  executeBuiltinTool,
  type ModelMessage,
  type ModelProvider,
  ReadOnlyLocalStore,
  resolveActorModel,
  ToolExecutorBridge,
} from '../src/index.ts';

const execFile = promisify(execFileCb);
const RUNNER_LOOP_PATH = fileURLToPath(new URL('../src/runner-loop.ts', import.meta.url));
const rmTmp = (dir: string) => fsp.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });

function startHttpServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe('Runner adversarial regressions (sandbox, billing, view hydration, waits, delegate adapter, symlink)', () => {
  it('writeScope: [] denies write and lightweight strict sandbox strips secret env vars', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-m4d-scope-'));
    const worktreeRoot = path.join(tmp, 'wt');

    try {
      await fsp.mkdir(worktreeRoot, { recursive: true });

      const strictSandbox = createSandboxDriver({
        mode: 'strict',
        env: { PATH: process.env.PATH, OPENAI_API_KEY: 'sk-should-be-stripped', LEAF_ROOT_TOKEN_SECRET: 'secret-val' },
      });
      const strictBash = await executeBuiltinTool(
        'bash',
        { command: 'printf "OK:%s:%s" "${OPENAI_API_KEY:-}" "${LEAF_ROOT_TOKEN_SECRET:-}"' },
        { worktreeRoot, writeScope: ['.'], sandbox: strictSandbox, actorId: 'w1' },
      );
      assert.equal(strictBash.isError, false);
      assert.match(strictBash.text, /OK::/);

      const localSandbox = createSandboxDriver({
        mode: 'local',
      });
      const roWrite = await executeBuiltinTool(
        'write',
        { path: 'ro.txt', content: 'SHOULD_FAIL' },
        { worktreeRoot, writeScope: [], sandbox: localSandbox, actorId: 'ro' },
      );
      assert.equal(roWrite.isError, true);
      assert.equal(fs.existsSync(path.join(worktreeRoot, 'ro.txt')), false);
    } finally {
      await rmTmp(tmp);
    }
  });

  it('real HTTP SSE providers bill non-zero costCents and respect budget_cents', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-m4d-cost-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sock = path.join(tmp, 'kernel.sock');

    // Unit check: unbiased rounding (no $0.01 floor on sub-cent calls), local loopback = 0, and env override
    assert.equal(estimateCostCents('openai', 'gpt-4o-mini', 10, 5), 0);
    assert.equal(estimateCostCents('openai', 'gpt-5', 2_000, 1_000), 2);
    assert.equal(estimateCostCents('openai', 'gpt-4o', 0, 0), 0);
    assert.equal(
      estimateCostCents('custom', 'qwen3:8b', 1_000_000, 1_000_000, {
        baseUrl: 'http://127.0.0.1:11434/v1',
      }),
      0,
    );
    assert.equal(
      estimateCostCents('anthropic', 'claude-sonnet-4', 1_000_000, 1_000_000),
      1800,
    );
    assert.equal(
      estimateCostCents('gemini', 'custom-model', 1_000_000, 0, {
        env: {
          LEAF_MODEL_PRICING_JSON: JSON.stringify({
            'custom-model': { inputPerMillionCents: 500, outputPerMillionCents: 1000 },
          }),
        },
      }),
      500,
    );

    const { server: sseServer, baseUrl } = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: 'local answer' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1000, completion_tokens: 500 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: sock, tracesDir });

    try {
      await kernel.start();
      const admin = new BoundaryClient(sock);
      await admin.connect();
      await admin.upsertActor({
        id: 'billed-agent',
        kind: 'worker',
        name: 'billed-agent',
        model: 'gpt-5',
        budgetCents: 2,
      });
      await admin.postInbox({
        targetActorId: 'billed-agent',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'turn 1' },
      });

      // Loopback HTTP SSE endpoint is treated as local-free ($0.00)
      const localProvider = createModelProvider({
        kind: 'custom',
        apiKey: 'ollama',
        baseUrl,
        retry: false,
      });
      const localRes = await localProvider.generate({
        model: 'qwen3:8b',
        system: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
      });
      assert.equal(localRes.usage.costCents, 0);
      assert.equal(localRes.usage.billingMode, 'local_free');

      // Remote paid provider bills non-zero costCents and enforces budget_cents
      const provider = createModelProvider({
        kind: 'openai',
        apiKey: 'test-key',
        baseUrl: 'https://api.openai.com/v1',
        retry: false,
        piAiRuntime: {
          normalizeContext: (ctx) => ctx,
          loadApi: async () => ({
            stream: () => {
              const msg = {
                content: [{ type: 'text', text: 'billed answer' }],
                usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 },
                stopReason: 'stop',
              };
              const iterable = {
                async *[Symbol.asyncIterator]() {
                  yield { type: 'text_delta', delta: 'billed answer' };
                },
                result: async () => msg,
              };
              return iterable;
            },
          }),
        },
      });

      const t1 = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sock,
        actorId: 'billed-agent',
        sessionId: 's1',
        provider,
        reserveCents: 2,
      });
      assert.equal(t1.status, 'completed');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      const after1 = ro.actors.get('billed-agent')!;
      assert.ok(after1.spentCents >= 1, `expected spentCents >= 1, got ${after1.spentCents}`);

      // Exhaust remaining budget on turn 2, then turn 3 must be blocked
      await admin.postInbox({
        targetActorId: 'billed-agent',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'turn 2' },
      });
      const t2 = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sock,
        actorId: 'billed-agent',
        sessionId: 's2',
        provider,
        reserveCents: 1,
      });
      assert.equal(t2.status, 'completed');

      await admin.postInbox({
        targetActorId: 'billed-agent',
        senderId: 'user',
        kind: 'user_message',
        payload: { text: 'turn 3 should block' },
      });
      const t3 = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sock,
        actorId: 'billed-agent',
        sessionId: 's3',
        provider,
        reserveCents: 1,
      });
      assert.equal(t3.status, 'blocked');

      ro.close();
      await admin.close();
    } finally {
      await kernel.close();
      db.close();
      await new Promise<void>((resolve) => sseServer.close(() => resolve()));
      await rmTmp(tmp);
    }
  });

  it('hydrates active view_entries across turns, never resurrects killed actor on BoundaryStale, and avoids toolN collisions', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-m4d-turn-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sock = path.join(tmp, 'kernel.sock');
    const wt = path.join(tmp, 'wt');

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: sock, tracesDir });

    try {
      await fsp.mkdir(wt, { recursive: true });
      await kernel.start();
      const kc = new KernelClient(sock);
      await kc.connect();

      // --- Cross-turn compact.commit view_entries hydration ---
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'ctx-agent', kind: 'worker', name: 'ctx-agent', status: 'idle' },
      });
      await kc.request({
        op: 'compact.commit',
        compact: {
          actorId: 'ctx-agent',
          notes: [{ id: 'note-handoff', content: 'Handoff checkpoint: ALPHA_BRAVO_99', sources: [] }],
        },
      });
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'ctx-agent',
          senderId: 'user',
          kind: 'user_message',
          payload: { text: 'What was the checkpoint?' },
        },
      });

      let seenMessages: ModelMessage[] = [];
      const captureProvider: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          seenMessages = [...req.messages];
          return {
            text: 'ALPHA_BRAVO_99',
            toolCalls: [],
            usage: { inputTokens: 10, outputTokens: 5, costCents: 1 },
            stopReason: 'stop',
          };
        },
      };

      const turnRes = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sock,
        actorId: 'ctx-agent',
        sessionId: 's-ctx-2',
        provider: captureProvider,
      });
      assert.equal(turnRes.status, 'completed');
      assert.ok(
        seenMessages.some((m) => m.content.includes('ALPHA_BRAVO_99')),
        `expected compact handoff in model messages, got ${JSON.stringify(seenMessages)}`,
      );

      // --- BoundaryStale must NOT resurrect killed actor ---
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'kill-agent', kind: 'worker', name: 'kill-agent', status: 'idle' },
      });
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'kill-agent',
          senderId: 'user',
          kind: 'user_message',
          payload: { text: 'work before kill' },
        },
      });

      const killMidTurnProvider: ModelProvider = {
        kind: 'mock',
        async generate() {
          await kc.request({
            op: 'actor.upsert',
            actor: { id: 'kill-agent', kind: 'worker', name: 'kill-agent', status: 'killed' },
          });
          return {
            text: 'should not resurrect',
            toolCalls: [],
            usage: { inputTokens: 5, outputTokens: 5, costCents: 1 },
            stopReason: 'stop',
          };
        },
      };

      const killRes = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sock,
        actorId: 'kill-agent',
        sessionId: 's-kill-1',
        provider: killMidTurnProvider,
      });
      assert.equal(killRes.status, 'interrupted');

      const ro = new ReadOnlyLocalStore({ dbPath, tracesDir });
      assert.equal(ro.actors.get('kill-agent')?.status, 'killed');

      // --- ToolExecutorBridge globally unique toolN IDs across actors ---
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'agent-a', kind: 'worker', name: 'agent-a', status: 'idle' },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'agent-b', kind: 'worker', name: 'agent-b', status: 'idle' },
      });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-a', senderId: 'user', kind: 'user_message', payload: { text: 'go a' } },
      });
      await kc.request({
        op: 'inbox.post',
        message: { targetActorId: 'agent-b', senderId: 'user', kind: 'user_message', payload: { text: 'go b' } },
      });

      const sandbox = createSandboxDriver({ mode: 'local' });
      const bridgeA = new ToolExecutorBridge({
        tracesDir,
        alwaysSpillToCas: true,
        runtime: { worktreeRoot: wt, writeScope: ['.'], sandbox, actorId: 'agent-a' },
      });
      const bridgeB = new ToolExecutorBridge({
        tracesDir,
        alwaysSpillToCas: true,
        runtime: { worktreeRoot: wt, writeScope: ['.'], sandbox, actorId: 'agent-b' },
      });

      const toolOnce = (label: string): ModelProvider => {
        let called = false;
        return {
          kind: 'mock',
          async generate() {
            if (!called) {
              called = true;
              return {
                text: 'calling bash',
                toolCalls: [{ callId: 'c1', tool: 'bash', args: { command: `printf ${label}` } }],
                usage: { inputTokens: 5, outputTokens: 5, costCents: 1 },
                stopReason: 'tool_calls',
              };
            }
            return {
              text: 'done',
              toolCalls: [],
              usage: { inputTokens: 5, outputTokens: 5, costCents: 1 },
              stopReason: 'stop',
            };
          },
        };
      };

      await Promise.all([
        runFixtureTurn({
          dbPath,
          tracesDir,
          socketPath: sock,
          actorId: 'agent-a',
          sessionId: 'ta',
          provider: toolOnce('AGENT_A_SECRET_OUTPUT'),
          toolExecutor: bridgeA,
        }),
        runFixtureTurn({
          dbPath,
          tracesDir,
          socketPath: sock,
          actorId: 'agent-b',
          sessionId: 'tb',
          provider: toolOnce('AGENT_B_CLOBBERED_OUTPUT'),
          toolExecutor: bridgeB,
        }),
      ]);

      const agentAToolId = ro.view.entries('agent-a', true).find((v) => v.entryKind === 'tool')!.entryId;
      const agentBToolId = ro.view.entries('agent-b', true).find((v) => v.entryKind === 'tool')!.entryId;
      assert.match(agentAToolId, /^tool\d+$/);
      assert.match(agentBToolId, /^tool\d+$/);
      assert.notEqual(agentAToolId, agentBToolId);
      assert.equal(ro.traces.readBody(agentAToolId).text, 'AGENT_A_SECRET_OUTPUT');
      assert.equal(ro.traces.readBody(agentBToolId).text, 'AGENT_B_CLOBBERED_OUTPUT');

      ro.close();
      await kc.close();
    } finally {
      await kernel.close();
      db.close();
      await rmTmp(tmp);
    }
  });

  it('post tool parses when/waits/next and runner-loop registers wait.register in kernel', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-m4d-post-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sock = path.join(tmp, 'kernel.sock');
    const wt = path.join(tmp, 'wt');

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: sock, tracesDir });

    try {
      await fsp.mkdir(wt, { recursive: true });
      const sandbox = createSandboxDriver({ mode: 'local' });

      const postDecl = BUILTIN_TOOL_DECLARATIONS.find((tool) => tool.name === 'post');
      assert.ok(postDecl, 'BUILTIN_TOOL_DECLARATIONS must declare post');
      const postProps = (postDecl.parameters as { properties?: Record<string, { description?: string }> }).properties ?? {};
      assert.deepEqual(
        Object.keys(postProps).sort(),
        ['body', 'end', 'issueId', 'key', 'kind', 'next', 'read', 'refId', 'replyTo', 'to', 'waits', 'when'],
      );
      assert.match(postProps.when?.description ?? '', /every 2h.*if \.\.\./);

      const before = Date.now();
      const postTimed = await executeBuiltinTool(
        'post',
        {
          to: 'agent-1',
          body: 'remind me in 30m',
          replyTo: 'inbox:agent-1:7',
          when: '30m',
          waits: 'issue:I42',
          next: 'verify I42',
          end: true,
        },
        { worktreeRoot: wt, writeScope: ['.'], sandbox, actorId: 'agent-1' },
      );
      assert.equal(postTimed.isError, false);
      assert.ok(postTimed.outboundInbox?.[0]?.deliverAt);
      assert.ok(postTimed.outboundInbox![0].deliverAt! >= before + 29 * 60_000);
      assert.equal((postTimed.outboundInbox?.[0]?.payload as Record<string, unknown>)?.replyTo, 'inbox:agent-1:7');
      assert.equal('waits' in postTimed, true);
      assert.equal(postTimed.waits?.[0]?.waitKind, 'issue');
      assert.equal(postTimed.waits?.[0]?.targetId, 'I42');
      assert.equal(postTimed.waits?.[0]?.nextHint, 'verify I42');
      assert.equal(postTimed.next, 'verify I42');

      const postPeriodic = await executeBuiltinTool(
        'post',
        {
          to: 'agent-1',
          body: 'periodic check',
          kind: 'issue_say',
          refId: 'I42',
          key: 'sched-key',
          replyTo: 'inbox:agent-1:8',
          when: 'every 2h',
        },
        { worktreeRoot: wt, writeScope: ['.'], sandbox, actorId: 'agent-1' },
      );
      assert.equal(postPeriodic.isError, false);
      assert.equal(postPeriodic.outboundInbox?.[0]?.kind, 'issue_say');
      assert.equal(postPeriodic.outboundInbox?.[0]?.refId, 'I42');
      assert.equal(postPeriodic.outboundInbox?.[0]?.dedupKey, 'sched-key');
      assert.equal((postPeriodic.outboundInbox?.[0]?.payload as Record<string, unknown>)?.replyTo, 'inbox:agent-1:8');
      assert.equal((postPeriodic.outboundInbox?.[0]?.payload as Record<string, unknown>)?.when, 'every 2h');

      // End-to-end with KernelServer + runTurnLoop
      await kernel.start();
      const kc = new KernelClient(sock);
      await kc.connect();
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'root', status: 'idle' },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'waiter-1', kind: 'worker', name: 'waiter-1', parentId: 'root', status: 'idle' },
      });
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'waiter-1',
          senderId: 'root',
          kind: 'message',
          payload: { text: 'schedule and wait' },
        },
      });

      const bridge = new ToolExecutorBridge({
        tracesDir,
        runtime: { worktreeRoot: wt, writeScope: ['.'], sandbox, actorId: 'waiter-1', parentId: 'root' },
      });

      const postWaitProvider: ModelProvider = {
        kind: 'mock',
        async generate() {
          return {
            text: 'scheduling follow-up',
            toolCalls: [
              {
                callId: 'c_post_wait',
                tool: 'post',
                args: {
                  to: 'parent',
                  body: 'delayed reminder',
                  when: '10m',
                  waits: 'issue:I42',
                  next: 'check I42',
                  end: true,
                },
              },
            ],
            usage: { inputTokens: 10, outputTokens: 5, costCents: 1 },
            stopReason: 'tool_calls',
          };
        },
      };

      const res = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sock,
        actorId: 'waiter-1',
        sessionId: 's-wait-1',
        provider: postWaitProvider,
        toolExecutor: bridge,
      });
      assert.equal(res.status, 'completed');

      const waitsRows = db.raw
        .prepare("SELECT actor_id, wait_kind, target_id, next_hint FROM actor_waits WHERE actor_id = 'waiter-1'")
        .all() as Array<{ actor_id: string; wait_kind: string; target_id: string; next_hint: string }>;
      assert.equal(waitsRows.length, 1);
      assert.equal(waitsRows[0].wait_kind, 'issue');
      assert.equal(waitsRows[0].target_id, 'I42');
      assert.equal(waitsRows[0].next_hint, 'check I42');

      const inboxRow = db.raw
        .prepare("SELECT deliver_at, created_at FROM inbox WHERE target_actor_id = 'root' AND sender_id = 'waiter-1'")
        .get() as { deliver_at: number; created_at: number };
      assert.ok(inboxRow.deliver_at >= inboxRow.created_at + 9 * 60_000);

      await kc.close();
    } finally {
      await kernel.close();
      db.close();
      await rmTmp(tmp);
    }
  });

  it('delegate:<cli> actors invoke real @leaf/execd DelegateAdapter instead of mock stub', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-m4d-del-'));
    const dbPath = path.join(tmp, 'state.db');
    const tracesDir = path.join(tmp, 'traces');
    const sock = path.join(tmp, 'kernel.sock');
    const binDir = path.join(tmp, 'bin');
    const marker = path.join(tmp, 'claude-ran.txt');
    const origPath = process.env.PATH ?? '';

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, { socketPath: sock, tracesDir });

    try {
      await fsp.mkdir(binDir, { recursive: true });
      await fsp.writeFile(path.join(binDir, 'package.json'), '{"type":"module"}\n', 'utf8');
      await fsp.writeFile(
        path.join(binDir, 'claude'),
        `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  console.log('2.1.76 (Claude Code)');
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(marker)}, 'RAN');
const sidArg = args.find((a) => a.startsWith('--session-id=') || a.startsWith('--resume='));
const sid = sidArg ? sidArg.slice(sidArg.indexOf('=') + 1) : 'claude-m4d-1';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    const sub = msg.request && msg.request.subtype;
    const response = sub === 'get_settings'
      ? { applied: {} }
      : sub === 'get_status'
        ? { sections: [{ title: 'Session', rows: [{ label: 'Session ID', value: sid }] }] }
        : { session_id: sid, model: 'claude-sonnet-4-6' };
    console.log(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: msg.request_id, response },
    }));
    return;
  }
  if (msg.type === 'user') {
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid }));
    console.log(JSON.stringify({
      type: 'assistant',
      message: { id: 'm1', content: [{ type: 'text', text: 'delegate-fixed-bug' }] },
    }));
    console.log(JSON.stringify({
      type: 'result',
      subtype: 'success',
      session_id: sid,
      result: 'delegate-fixed-bug',
      is_error: false,
    }));
  }
});
rl.on('close', () => process.exit(0));
`,
        { mode: 0o755 },
      );
      process.env.PATH = `${binDir}:${origPath}`;

      await kernel.start();
      const kc = new KernelClient(sock);
      await kc.connect();

      await kc.request({
        op: 'actor.upsert',
        actor: { id: 'root', kind: 'root', name: 'root', status: 'idle' },
      });
      await kc.request({
        op: 'issue.create',
        issue: { id: 'I4012', num: 4012, title: 'M4-D delegate adapter test', status: 'doing', assigneeId: 'root' },
      });
      await kc.request({
        op: 'actor.upsert',
        actor: {
          id: 'del-1',
          kind: 'worker',
          name: 'claude:del-1',
          parentId: 'root',
          model: 'delegate:claude',
          workDir: tmp,
          status: 'idle',
          issueId: 'I4012',
        },
      });
      await kc.request({
        op: 'inbox.post',
        message: {
          targetActorId: 'del-1',
          senderId: 'root',
          kind: 'delegate',
          refId: 'I4012',
          payload: { cli: 'claude', goal: 'fix bug', workDir: tmp },
        },
      });

      const summary = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath: sock,
        actorId: 'del-1',
        sessionId: 's-del-1',
        mockSteps: 1,
      });

      assert.equal(fs.existsSync(marker), true, 'expected delegate claude binary to be invoked');
      assert.equal(summary.status, 'completed');
      assert.match(summary.finalReplyText ?? '', /delegate-fixed-bug/);

      const parentMsgs = db.raw
        .prepare("SELECT payload FROM inbox WHERE target_actor_id = 'root' AND sender_id = 'del-1'")
        .all() as Array<{ payload: string }>;
      assert.equal(parentMsgs.length, 1);
      assert.match(parentMsgs[0].payload, /delegate-fixed-bug/);

      await kc.close();
    } finally {
      process.env.PATH = origPath;
      await kernel.close();
      db.close();
      await rmTmp(tmp);
    }
  });

  it('runner-loop.ts executes normally when invoked through a symlink', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-m4d-sym-'));
    const linkPath = path.join(tmp, 'runner-loop-link.ts');
    try {
      await fsp.symlink(RUNNER_LOOP_PATH, linkPath);
      await assert.rejects(
        () =>
          execFile(process.execPath, ['--conditions=@leaf/source', linkPath], {
            env: {
              PATH: process.env.PATH,
              ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
              ...(process.env.NODE_DISABLE_COMPILE_CACHE ? { NODE_DISABLE_COMPILE_CACHE: process.env.NODE_DISABLE_COMPILE_CACHE } : {}),
            },
            timeout: 20_000,
          }),
        (err: unknown) => {
          const e = err as { code?: number; stderr?: string };
          assert.equal(e.code, 2);
          assert.match(String(e.stderr ?? ''), /missing required env vars/);
          return true;
        },
      );
    } finally {
      await rmTmp(tmp);
    }
  });

  it('runWrite blocks dangling symlink and intermediate dangling symlink directory escapes', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-f1-2-write-'));
    const wt = path.join(tmp, 'wt');
    const outside = path.join(tmp, 'outside');
    const localSandbox = createSandboxDriver({ mode: 'local' });

    try {
      await fsp.mkdir(wt, { recursive: true });
      await fsp.mkdir(outside, { recursive: true });

      const outsideTarget = path.join(outside, 'outside-target.txt');
      await fsp.symlink(outsideTarget, path.join(wt, 'dangling-out.txt'));

      const res1 = await executeBuiltinTool(
        'write',
        { path: 'dangling-out.txt', content: 'ESCAPED' },
        { worktreeRoot: wt, writeScope: ['.'], sandbox: localSandbox, actorId: 'w-f1-2' },
      );
      assert.equal(res1.isError, true);
      assert.match(res1.text, /Write scope violation/);
      assert.equal(fs.existsSync(outsideTarget), false);

      const outsideDirTarget = path.join(outside, 'missing-dir', 'nested.txt');
      await fsp.symlink(path.join(outside, 'missing-dir'), path.join(wt, 'dangling-dir'));

      const res2 = await executeBuiltinTool(
        'write',
        { path: 'dangling-dir/nested.txt', content: 'ESCAPED' },
        { worktreeRoot: wt, writeScope: ['.'], sandbox: localSandbox, actorId: 'w-f1-2' },
      );
      assert.equal(res2.isError, true);
      assert.match(res2.text, /Write scope violation/);
      assert.equal(fs.existsSync(outsideDirTarget), false);
    } finally {
      await rmTmp(tmp);
    }
  });

  it('runRead enforces sandboxPolicy.denyRead and DEFAULT_DENY_READ with ~ expansion and realpath', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-f1-3-read-'));
    const wt = path.join(tmp, 'wt');
    const secretDir = path.join(tmp, 'secrets');
    const secretFile = path.join(secretDir, 'api.key');
    const allowedFile = path.join(wt, 'public.txt');
    const localSandbox = createSandboxDriver({ mode: 'local' });

    try {
      await fsp.mkdir(wt, { recursive: true });
      await fsp.mkdir(secretDir, { recursive: true });
      await fsp.writeFile(secretFile, 'TOP_SECRET_KEY\n', 'utf8');
      await fsp.writeFile(allowedFile, 'hello-public\n', 'utf8');
      await fsp.symlink(secretFile, path.join(wt, 'sneaky-link.txt'));
      await fsp.symlink(path.join(os.homedir(), '.ssh', 'id_rsa'), path.join(wt, 'ssh-link'));

      const ctx = {
        worktreeRoot: wt,
        writeScope: ['.'],
        sandbox: localSandbox,
        sandboxPolicy: { denyRead: [secretDir] },
        actorId: 'w-f1-3',
      };

      // 1. Direct read of denied directory file is blocked
      const r1 = await executeBuiltinTool('read', { path: secretFile }, ctx);
      assert.equal(r1.isError, true);
      assert.match(r1.text, /denyRead/);
      assert.doesNotMatch(r1.text, /TOP_SECRET_KEY/);

      // 2. Symlink inside worktree pointing to denied file is blocked
      const r2 = await executeBuiltinTool('read', { path: 'sneaky-link.txt' }, ctx);
      assert.equal(r2.isError, true);
      assert.match(r2.text, /denyRead/);
      assert.doesNotMatch(r2.text, /TOP_SECRET_KEY/);

      // 3. DEFAULT_DENY_READ (~/.ssh, ~/.aws, ~/.gnupg) blocked with ~ expansion and via symlink
      const r3 = await executeBuiltinTool('read', { path: '~/.ssh/id_rsa' }, ctx);
      assert.equal(r3.isError, true);
      assert.match(r3.text, /denyRead/);

      const r4 = await executeBuiltinTool('read', { path: 'ssh-link' }, ctx);
      assert.equal(r4.isError, true);
      assert.match(r4.text, /denyRead/);

      const r5 = await executeBuiltinTool(
        'read',
        { path: path.join(os.homedir(), '.aws', 'credentials') },
        ctx,
      );
      assert.equal(r5.isError, true);
      assert.match(r5.text, /denyRead/);

      // 4. Allowed file still reads normally
      const okRes = await executeBuiltinTool('read', { path: 'public.txt' }, ctx);
      assert.equal(okRes.isError, false);
      assert.equal(okRes.text.trim(), 'hello-public');
    } finally {
      await rmTmp(tmp);
    }
  });

  it('W7-2: runEdit rejects denyRead files (sandboxPolicy.denyRead and DEFAULT_DENY_READ) before reading or editing', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-w7-edit-deny-'));
    const wt = path.join(tmp, 'wt');
    const secretDir = path.join(wt, 'secrets');
    const secretFile = path.join(secretDir, 'api.key');
    const allowedFile = path.join(wt, 'editable.txt');
    const localSandbox = createSandboxDriver({ mode: 'local' });

    try {
      await fsp.mkdir(secretDir, { recursive: true });
      await fsp.writeFile(secretFile, 'TOP_SECRET_KEY\n', 'utf8');
      await fsp.writeFile(allowedFile, 'hello-before\n', 'utf8');
      await fsp.symlink(secretFile, path.join(wt, 'secret-link.txt'));

      const ctx = {
        worktreeRoot: wt,
        writeScope: ['.'],
        sandbox: localSandbox,
        sandboxPolicy: { denyRead: [secretDir] },
        actorId: 'w-w7-2',
      };

      // 1. Direct edit of a denyRead file inside writeScope is blocked before read/edit
      const e1 = await executeBuiltinTool(
        'edit',
        { path: 'secrets/api.key', oldText: 'TOP_SECRET_KEY', newText: 'OVERWRITTEN' },
        ctx,
      );
      assert.equal(e1.isError, true);
      assert.match(e1.text, /denyRead/);
      assert.doesNotMatch(e1.text, /TOP_SECRET_KEY/);
      assert.equal(await fsp.readFile(secretFile, 'utf8'), 'TOP_SECRET_KEY\n');

      // 2. Symlink inside writeScope pointing to a denyRead file is blocked
      const e2 = await executeBuiltinTool(
        'edit',
        { path: 'secret-link.txt', oldText: 'TOP_SECRET_KEY', newText: 'OVERWRITTEN' },
        ctx,
      );
      assert.equal(e2.isError, true);
      assert.match(e2.text, /denyRead/);
      assert.equal(await fsp.readFile(secretFile, 'utf8'), 'TOP_SECRET_KEY\n');

      // 3. DEFAULT_DENY_READ (~/.ssh/id_rsa) is rejected by denyRead
      const e3 = await executeBuiltinTool(
        'edit',
        { path: '~/.ssh/id_rsa', oldText: 'a', newText: 'b' },
        ctx,
      );
      assert.equal(e3.isError, true);
      assert.match(e3.text, /denyRead/);

      // 4. Allowed file inside writeScope still edits normally
      const okEdit = await executeBuiltinTool(
        'edit',
        { path: 'editable.txt', oldText: 'hello-before', newText: 'hello-after' },
        ctx,
      );
      assert.equal(okEdit.isError, false, `unexpected edit error: ${okEdit.text}`);
      assert.equal(await fsp.readFile(allowedFile, 'utf8'), 'hello-after\n');
    } finally {
      await rmTmp(tmp);
    }
  });

  it('resolveActorModel remaps legacy actor models via LEAF_MODEL_MAP_JSON/LEAF_DEFAULT_MODEL while preserving delegate:*', () => {
    const mapEnv = {
      LEAF_DEFAULT_MODEL: 'agy-cli/gemini-4-neon',
      LEAF_MODEL_MAP_JSON: JSON.stringify({
        'openai-codex/gpt-6-luna': 'agy-cli/gemini-4-neon',
        'magpie-agy/*': 'agy-cli/gemini-4-neon',
        'magpie-devin/devin/swe-2-1': 'devin/swe-2-1',
      }),
    };
    assert.equal(resolveActorModel('openai-codex/gpt-6-luna', mapEnv), 'agy-cli/gemini-4-neon');
    assert.equal(resolveActorModel('magpie-agy/agy-cli/gemini-4-neon', mapEnv), 'agy-cli/gemini-4-neon');
    assert.equal(resolveActorModel('magpie-devin/devin/swe-2-1', mapEnv), 'devin/swe-2-1');
    assert.equal(resolveActorModel(null, mapEnv), 'agy-cli/gemini-4-neon');
    assert.equal(resolveActorModel('delegate:codex', mapEnv), 'delegate:codex');
    assert.equal(resolveActorModel('anything-else', { LEAF_MODEL_MAP_JSON: JSON.stringify({ '*': 'agy-cli/gemini-4-neon' }) }), 'agy-cli/gemini-4-neon');
  });
});
