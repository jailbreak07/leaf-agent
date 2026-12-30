import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createExecdToolExecutor } from '../../execd/src/client.ts';
import { startKernel } from '../../kernel/src/index.ts';
import type { LiveEvent } from '../../kernel/src/protocol/types.ts';
import { resolveShortPosixSocketPath } from '../../platform/src/index.ts';
import { BoundaryClient } from '../src/boundary-client.ts';
import type { ModelProvider, ModelRequest } from '../src/pi-core/provider.ts';
import { runFixtureTurn } from './helpers/mock-turn.ts';
import {
  isExecdDisconnectError,
  isExecdDisconnectToolOutcome,
} from '../src/runner-loop.ts';
import { ReadOnlyLocalStore } from '../src/store-ro.ts';
import type { ToolExecutorBridge } from '../src/tools/executor-bridge.ts';

interface MockExecdServer {
  close(): Promise<void>;
  getConnections(): number;
  getRequests(): number;
}

function startMockExecdServer(
  socketPath: string,
  handler: (req: { id: string; method: string; params?: Record<string, unknown> }, sock: net.Socket, attempt: number) => void,
): Promise<MockExecdServer> {
  return new Promise((resolve, reject) => {
    const bindPath = resolveShortPosixSocketPath({
      canonical: path.resolve(socketPath),
      shortPrefix: 'e',
      tmpDir: process.env.TMPDIR?.trim() || undefined,
      reserveSiblingTemp: true,
    }).address;
    fs.mkdirSync(path.dirname(bindPath), { recursive: true });
    try {
      fs.unlinkSync(bindPath);
    } catch {
      // Ignore if socket does not exist yet
    }
    let connections = 0;
    let requests = 0;
    const sockets = new Set<net.Socket>();
    const server = net.createServer((sock) => {
      connections += 1;
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
      let buf = '';
      sock.setEncoding('utf8');
      sock.on('data', (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf('\n');
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) {
            requests += 1;
            const parsed = JSON.parse(line) as { id: string; method: string; params?: Record<string, unknown> };
            handler(parsed, sock, requests);
          }
          idx = buf.indexOf('\n');
        }
      });
    });
    server.once('error', reject);
    server.listen(bindPath, () => {
      resolve({
        getConnections: () => connections,
        getRequests: () => requests,
        async close() {
          for (const s of sockets) s.destroy();
          await new Promise<void>((res) => server.close(() => res()));
          try {
            fs.unlinkSync(bindPath);
          } catch {
            // Ignore cleanup race
          }
        },
      });
    });
  });
}

function makeTwoStepToolProvider(
  onStep2Messages?: (req: ModelRequest) => void,
  toolCall: { tool: string; args: Record<string, unknown> } = { tool: 'bash', args: { command: 'echo hello-execd' } },
): ModelProvider {
  let step = 0;
  return {
    kind: 'mock',
    async generate(req) {
      step += 1;
      if (step === 1) {
        return {
          text: 'Running tool check',
          toolCalls: [{ callId: 'call_1', tool: toolCall.tool, args: toolCall.args }],
          usage: { inputTokens: 40, outputTokens: 15, costCents: 1 },
          finishReason: 'tool_calls',
          stopReason: 'tool_calls',
        };
      }
      onStep2Messages?.(req);
      const lastTool = req.messages.filter((m) => m.role === 'tool').at(-1);
      return {
        text: `Final reply with output: ${lastTool?.content ?? '(none)'}`,
        toolCalls: [],
        usage: { inputTokens: 60, outputTokens: 20, costCents: 1 },
        finishReason: 'stop',
        stopReason: 'stop',
      };
    },
  };
}

describe('Runner execd disconnect auto-retry and never-completed failure guard', () => {
  const tempDirs: string[] = [];

  function makeDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-execd-retry-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('auto-retries once on transient ENOENT when execd socket returns during rolling restart', async () => {
    const dir = makeDir();
    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();

    const execdSock = path.join(dir, 'execd.sock');
    let mockExecd: MockExecdServer | undefined;

    try {
      await admin.upsertActor({
        id: 'root',
        kind: 'root',
        name: 'Master',
        model: 'openai/gpt-5.4',
        budgetCents: 500,
      });
      const { inboxSeq } = await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'message',
        payload: { text: 'Check service health' },
      });

      const execdExecutor = createExecdToolExecutor({
        socketPath: execdSock,
        tracesDir: kernel.config.tracesDir,
        worktreeRoot: dir,
        actorId: 'root',
      });

      // Bring execd socket online shortly after attempt 1 fails with ENOENT.
      const bootTimer = setTimeout(() => {
        void startMockExecdServer(execdSock, (req, sock) => {
          sock.write(
            `${JSON.stringify({
              id: req.id,
              ok: true,
              result: { text: 'execd-recovered-from-enoent', isError: false, exitCode: 0 },
            })}\n`,
          );
        }).then((srv) => {
          mockExecd = srv;
        });
      }, 60);

      let seenStep2ToolText = '';
      try {
        const summary = await runFixtureTurn({
          dbPath: kernel.config.stateDbPath,
          tracesDir: kernel.config.tracesDir,
          socketPath: kernel.config.socketPath,
          actorId: 'root',
          sessionId: 'sess-enoent-recover',
          provider: makeTwoStepToolProvider((req) => {
            seenStep2ToolText = req.messages.filter((m) => m.role === 'tool').at(-1)?.content ?? '';
          }),
          toolExecutor: execdExecutor as unknown as ToolExecutorBridge,
          execdReconnectBackoffMs: 250,
        });

        assert.equal(summary.status, 'completed');
        assert.equal(summary.stepsCompleted, 2);
        assert.deepEqual(summary.drainedInboxSeqs, [inboxSeq]);
        assert.equal(seenStep2ToolText, 'execd-recovered-from-enoent');
        assert.match(summary.finalReplyText ?? '', /execd-recovered-from-enoent/);
        assert.ok(mockExecd, 'mock execd server started');
        assert.equal(mockExecd.getRequests(), 1);
      } finally {
        clearTimeout(bootTimer);
        await execdExecutor.close();
      }
    } finally {
      await mockExecd?.close();
      await admin.close();
      await kernel.stop();
    }
  });

  it('auto-retries once on transient execd socket closed mid-call for idempotent read tool and succeeds when execd returns', async () => {
    const dir = makeDir();
    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();

    const execdSock = path.join(dir, 'execd.sock');
    const mockExecd = await startMockExecdServer(execdSock, (req, sock, attempt) => {
      if (attempt === 1) {
        // Simulate execd restarting mid-RPC: abrupt socket close!
        sock.destroy();
        return;
      }
      sock.write(
        `${JSON.stringify({
          id: req.id,
          ok: true,
          result: { text: 'execd-recovered-from-socket-closed', isError: false, exitCode: 0 },
        })}\n`,
      );
    });

    const execdExecutor = createExecdToolExecutor({
      socketPath: execdSock,
      tracesDir: kernel.config.tracesDir,
      worktreeRoot: dir,
      actorId: 'root',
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
        payload: { text: 'Read deploy status' },
      });

      const summary = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'root',
        sessionId: 'sess-closed-recover',
        provider: makeTwoStepToolProvider(undefined, { tool: 'read', args: { path: 'status.txt' } }),
        toolExecutor: execdExecutor as unknown as ToolExecutorBridge,
        execdReconnectBackoffMs: 80,
      });

      assert.equal(summary.status, 'completed');
      assert.equal(summary.stepsCompleted, 2);
      assert.equal(mockExecd.getConnections(), 2, 'should reconnect on retry for idempotent read');
      assert.equal(mockExecd.getRequests(), 2, 'should send original + 1 retry for idempotent read');
      assert.match(summary.finalReplyText ?? '', /execd-recovered-from-socket-closed/);
    } finally {
      await execdExecutor.close();
      await mockExecd.close();
      await admin.close();
      await kernel.stop();
    }
  });

  it('never auto-replays non-idempotent bash call on mid-RPC execd socket closed and preserves unknown outcome for reconciliation', async () => {
    const dir = makeDir();
    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();

    const execdSock = path.join(dir, 'execd.sock');
    const mockExecd = await startMockExecdServer(execdSock, (_req, sock) => {
      // Request was already received/dispatched by execd, then socket closes before reply.
      sock.destroy();
    });

    const execdExecutor = createExecdToolExecutor({
      socketPath: execdSock,
      tracesDir: kernel.config.tracesDir,
      worktreeRoot: dir,
      actorId: 'root',
    });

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
        payload: { text: 'Run non-idempotent side effect' },
      });

      let step2ToolContent = '';
      const summary = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'root',
        sessionId: 'sess-bash-unknown-no-replay',
        provider: makeTwoStepToolProvider((req) => {
          step2ToolContent = req.messages.filter((m) => m.role === 'tool').at(-1)?.content ?? '';
        }),
        toolExecutor: execdExecutor as unknown as ToolExecutorBridge,
        execdReconnectBackoffMs: 40,
      });

      assert.equal(summary.status, 'completed');
      assert.equal(summary.stepsCompleted, 2);
      assert.equal(mockExecd.getRequests(), 1, 'non-idempotent bash call MUST NOT be auto-replayed on unknown disconnect');
      assert.match(step2ToolContent, /Execution outcome unknown/i);
      const toolMsgs = ro.messages.listByActor('root').filter((m) => m.role === 'tool');
      assert.equal(toolMsgs.length, 1);
      assert.equal(toolMsgs[0]!.meta?.outcome, 'unknown');
      assert.equal(toolMsgs[0]!.meta?.execdDisconnected, true);
      assert.equal(toolMsgs[0]!.meta?.isError, true);
    } finally {
      ro.close();
      await execdExecutor.close();
      await mockExecd.close();
      await admin.close();
      await kernel.stop();
    }
  });

  it('multi-tool batch [bash_1(CLOSED mid-RPC), read_2(CONNECTION_FAILED)] commits bash_1 unknown evidence instead of unwinding/retrying turn', async () => {
    const dir = makeDir();
    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();

    const execdSock = path.join(dir, 'execd.sock');
    let serverRef: MockExecdServer | undefined;
    serverRef = await startMockExecdServer(execdSock, (_req, sock) => {
      // Simulate execd crashing mid-RPC on bash_1 and staying down so read_2 hits persistent CONNECTION_FAILED/ENOENT.
      sock.destroy();
      void serverRef?.close();
    });

    const execdExecutor = createExecdToolExecutor({
      socketPath: execdSock,
      tracesDir: kernel.config.tracesDir,
      worktreeRoot: dir,
      actorId: 'root',
    });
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
      const { inboxSeq } = await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'message',
        payload: { text: 'Run multi-tool step then inspect' },
      });

      let step = 0;
      let step2ToolMsgs: Array<{ toolName?: string; content: string }> = [];
      const multiToolProvider: ModelProvider = {
        kind: 'mock',
        async generate(req) {
          step += 1;
          if (step === 1) {
            return {
              text: 'Executing bash_1 then read_2',
              toolCalls: [
                { callId: 'call_bash_1', tool: 'bash', args: { command: 'echo side-effect' } },
                { callId: 'call_read_2', tool: 'read', args: { path: 'status.txt' } },
              ],
              usage: { inputTokens: 40, outputTokens: 15, costCents: 1 },
              stopReason: 'tool_calls',
            };
          }
          step2ToolMsgs = req.messages
            .filter((m) => m.role === 'tool')
            .map((m) => ({ toolName: m.toolName, content: m.content }));
          return {
            text: 'Reconciled bash_1 unknown and read_2 disconnect cleanly',
            toolCalls: [],
            usage: { inputTokens: 60, outputTokens: 20, costCents: 1 },
            stopReason: 'stop',
          };
        },
      };

      const summary = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'root',
        sessionId: 'sess-multi-tool-unknown-commit',
        provider: multiToolProvider,
        toolExecutor: execdExecutor as unknown as ToolExecutorBridge,
        execdReconnectBackoffMs: 30,
      });

      assert.equal(summary.status, 'completed', 'must commit bash_1 unknown evidence and continue to step 2 instead of unwinding');
      assert.equal(summary.stepsCompleted, 2);
      assert.deepEqual(summary.drainedInboxSeqs, [inboxSeq]);
      assert.equal(serverRef.getRequests(), 1, 'bash_1 must execute once and never be replayed');
      assert.equal(step2ToolMsgs.length, 2, 'step 2 must receive both bash_1 and read_2 tool results');
      assert.match(step2ToolMsgs[0]!.content, /Execution outcome unknown/i);

      const persistedTools = ro.messages.listByActor('root').filter((m) => m.role === 'tool');
      assert.equal(persistedTools.length, 2, 'commitBoundary must durably persist both tool results');
      const bashRec = persistedTools.find((m) => m.meta?.callId === 'call_bash_1')!;
      const readRec = persistedTools.find((m) => m.meta?.callId === 'call_read_2')!;
      assert.equal(bashRec.meta?.outcome, 'unknown');
      assert.equal(bashRec.meta?.execdDisconnected, true);
      assert.equal(bashRec.meta?.isError, true);
      assert.equal(readRec.meta?.isError, true);
      assert.equal(readRec.meta?.execdDisconnected, true);
      assert.equal(readRec.meta?.notDispatched, true);
    } finally {
      ro.close();
      await execdExecutor.close();
      await serverRef?.close();
      await admin.close();
      await kernel.stop();
    }
  });

  it('marks turn as failed (NEVER completed) on persistent ENOENT / socket closed and preserves undrained inbox', async () => {
    const dir = makeDir();
    const kernel = await startKernel({
      stateDbPath: path.join(dir, 'state.db'),
      tracesDir: path.join(dir, 'traces'),
      socketPath: path.join(dir, 'kernel.sock'),
      groupCommitMs: 2,
    });
    const admin = new BoundaryClient(kernel.config.socketPath);
    await admin.connect();

    // Subscribe to live events on a raw socket to verify clear failed status emission.
    const liveEvents: LiveEvent[] = [];
    const liveSub = net.createConnection(kernel.config.socketPath);
    await new Promise<void>((resolve) => liveSub.once('connect', resolve));
    liveSub.setEncoding('utf8');
    let liveBuf = '';
    liveSub.on('data', (chunk: string) => {
      liveBuf += chunk;
      let idx = liveBuf.indexOf('\n');
      while (idx !== -1) {
        const line = liveBuf.slice(0, idx).trim();
        liveBuf = liveBuf.slice(idx + 1);
        if (line) {
          try {
            const parsed = JSON.parse(line) as { push?: string; event?: LiveEvent };
            if (parsed.push === 'live' && parsed.event) liveEvents.push(parsed.event);
          } catch {
            // ignore
          }
        }
        idx = liveBuf.indexOf('\n');
      }
    });
    liveSub.write(`${JSON.stringify({ id: 'sub1', op: 'live.subscribe' })}\n`);
    await new Promise((r) => setTimeout(r, 30));

    // Case A: Persistent socket closed on both initial call and retry.
    const closingSock = path.join(dir, 'execd-always-closes.sock');
    const closingServer = await startMockExecdServer(closingSock, (_req, sock) => {
      sock.destroy();
    });
    const closingExecutor = createExecdToolExecutor({
      socketPath: closingSock,
      tracesDir: kernel.config.tracesDir,
      worktreeRoot: dir,
      actorId: 'root',
    });

    // Case B: Persistent ENOENT (socket never exists).
    const missingSock = path.join(dir, 'execd-missing.sock');
    const missingExecutor = createExecdToolExecutor({
      socketPath: missingSock,
      tracesDir: kernel.config.tracesDir,
      worktreeRoot: dir,
      actorId: 'root',
    });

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
      const { inboxSeq } = await admin.postInbox({
        targetActorId: 'root',
        senderId: 'user',
        kind: 'message',
        payload: { text: 'Must never be silently dropped' },
      });

      const summaryClosed = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'root',
        sessionId: 'sess-persistent-closed',
        provider: makeTwoStepToolProvider(undefined, { tool: 'read', args: { path: 'status.txt' } }),
        toolExecutor: closingExecutor as unknown as ToolExecutorBridge,
        execdReconnectBackoffMs: 50,
      });

      assert.equal(summaryClosed.status, 'failed');
      assert.notEqual(summaryClosed.status, 'completed');
      assert.match(summaryClosed.reason ?? '', /execd_disconnected/i);
      assert.match(summaryClosed.reason ?? '', /socket closed/i);
      assert.deepEqual(summaryClosed.drainedInboxSeqs, []);
      assert.equal(closingServer.getRequests(), 2, 'attempted initial call + exactly 1 retry');

      // User message must STILL be undrained in inbox!
      const stillPending = ro.inbox.peek('root', 10);
      assert.equal(stillPending.length, 1);
      assert.equal(stillPending[0]!.seq, inboxSeq);

      // Verify live events emitted reconnecting_execd AND failed with clear reason.
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(
        liveEvents.some((e) => e.kind === 'status' && e.text === 'reconnecting_execd'),
        'expected reconnecting_execd live status event',
      );
      assert.ok(
        liveEvents.some(
          (e) =>
            e.kind === 'status' &&
            e.text === 'failed' &&
            typeof e.meta?.reason === 'string' &&
            /execd_disconnected/i.test(e.meta.reason),
        ),
        'expected failed live status event with execd_disconnected reason',
      );

      // Case B: Persistent ENOENT also marks failed (never completed).
      // Resume through the kernel to clear actor backoff before the immediate retry.
      await admin.request({ op: 'actor.resume', actorId: 'root' });
      const summaryEnoent = await runFixtureTurn({
        dbPath: kernel.config.stateDbPath,
        tracesDir: kernel.config.tracesDir,
        socketPath: kernel.config.socketPath,
        actorId: 'root',
        sessionId: 'sess-persistent-enoent',
        provider: makeTwoStepToolProvider(),
        toolExecutor: missingExecutor as unknown as ToolExecutorBridge,
        execdReconnectBackoffMs: 40,
      });

      assert.equal(summaryEnoent.status, 'failed', summaryEnoent.reason);
      assert.notEqual(summaryEnoent.status, 'completed');
      assert.match(summaryEnoent.reason ?? '', /execd_disconnected/i);
      assert.match(summaryEnoent.reason ?? '', /enoent/i);
      assert.deepEqual(summaryEnoent.drainedInboxSeqs, []);
      assert.equal(ro.inbox.peek('root', 10).length, 1);
    } finally {
      ro.close();
      liveSub.destroy();
      await closingExecutor.close();
      await missingExecutor.close();
      await closingServer.close();
      await admin.close();
      await kernel.stop();
    }
  });

  it('does not misclassify normal tool ENOENT file errors as execd disconnect', () => {
    assert.equal(
      isExecdDisconnectToolOutcome({
        isError: true,
        text: 'ENOENT: no such file or directory, open "/tmp/missing.txt"',
        meta: {
          assistantId: 'a1',
          callId: 'c1',
          tool: 'read',
          outcome: 'error',
        },
      }),
      false,
    );
    assert.equal(
      isExecdDisconnectToolOutcome({
        isError: true,
        text: 'Execd socket closed',
        meta: {
          assistantId: 'a1',
          callId: 'c1',
          tool: 'bash',
          outcome: 'unknown',
          execdDisconnected: true,
        },
      }),
      true,
    );
    assert.equal(isExecdDisconnectError(new Error('connect ECONNREFUSED /run/leaf-execd/execd.sock')), true);
    assert.equal(isExecdDisconnectError(new Error('write EPIPE')), true);
    assert.equal(isExecdDisconnectError(new Error('read ECONNRESET')), true);
  });
});
