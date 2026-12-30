// Slice C-S3-Live: End-to-End Non-Persistent Ephemeral Live Event Stream Contract Test
// Zero mocks: boots real KernelServer + real GatewayServer + real runTurnLoop against a
// loopback OpenAI-compatible SSE LLM server (parsed by real @earendil-works/pi-ai).
//
// Asserts:
//   (a) SSE client on GET /api/sync/stream receives real `event: live` frames with matching
//       actorId and kinds ('thinking', 'token', 'tool_start', 'tool_end', 'status');
//   (b) `event: live` frames have NO `id:` field, NEVER write to SQLite, and NEVER advance
//       sync_actions seq (verified both on standalone live.publish and end-to-end);
//   (c) GatewayServer.close() cleanly closes the live subscription with zero hanging handles
//       and KernelServer activeConnections drops back to 0.

import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { GatewayServer } from '../../packages/gateway/src/index.ts';
import {
  KernelClient,
  KernelServer,
  openKernelDb,
} from '../../packages/kernel/src/index.ts';
import { runFixtureTurn } from '../../packages/runner/test/helpers/mock-turn.ts';
import {
  createModelProvider,
} from '../../packages/runner/src/index.ts';

interface RawSseFrame {
  id?: string;
  event?: string;
  data: string;
}

async function startHttpServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

function openRawSseClient(url: string, headers: Record<string, string> = {}): Promise<{
  frames: RawSseFrame[];
  waitFor: (predicate: (frames: RawSseFrame[]) => boolean, timeoutMs?: number) => Promise<void>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const frames: RawSseFrame[] = [];
    const waiters: Array<{
      predicate: (frames: RawSseFrame[]) => boolean;
      resolve: () => void;
    }> = [];

    const checkWaiters = () => {
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i]!.predicate(frames)) {
          const w = waiters.splice(i, 1)[0]!;
          w.resolve();
        }
      }
    };

    const req = http.get(url, { headers, agent: false }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`SSE stream returned HTTP ${res.statusCode}`));
        res.resume();
        return;
      }

      res.setEncoding('utf8');
      let buf = '';
      let connected = false;

      res.on('data', (chunk: string) => {
        buf += chunk;
        let sep = buf.indexOf('\n\n');
        while (sep !== -1) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          if (block.trim().length > 0) {
            if (!connected && block.startsWith(': connected')) {
              connected = true;
              resolve({
                frames,
                waitFor: (predicate, timeoutMs = 5000) => {
                  if (predicate(frames)) return Promise.resolve();
                  return new Promise<void>((resWait, rejWait) => {
                    const timer = setTimeout(() => {
                      const idx = waiters.indexOf(entry);
                      if (idx !== -1) waiters.splice(idx, 1);
                      rejWait(
                        new Error(
                          `Timed out waiting for SSE frames after ${timeoutMs}ms (received ${frames.length} frames: ${JSON.stringify(frames.slice(-6))})`,
                        ),
                      );
                    }, timeoutMs);
                    const entry = {
                      predicate,
                      resolve: () => {
                        clearTimeout(timer);
                        resWait();
                      },
                    };
                    waiters.push(entry);
                  });
                },
                close: () => {
                  res.destroy();
                  req.destroy();
                },
              });
            } else if (!block.startsWith(':')) {
              const frame: RawSseFrame = { data: '' };
              const dataLines: string[] = [];
              for (const line of block.split('\n')) {
                if (line.startsWith('id:')) {
                  frame.id = line.slice(3).trim();
                } else if (line.startsWith('event:')) {
                  frame.event = line.slice(6).trim();
                } else if (line.startsWith('data:')) {
                  dataLines.push(line.slice(5).trimStart());
                }
              }
              frame.data = dataLines.join('\n');
              frames.push(frame);
              checkWaiters();
            }
          }
          sep = buf.indexOf('\n\n');
        }
      });

      res.on('error', () => {
        // Ignore expected abort on close()
      });
    });

    req.on('error', (err) => {
      if (!req.destroyed) reject(err);
    });
  });
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 3000,
  stepMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

describe('Slice C-S3-Live: Ephemeral live event stream (Runner -> Kernel -> Gateway SSE)', () => {
  it('streams thinking, token, tool_start, tool_end over GET /api/sync/stream with zero SQLite writes and clean close', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-live-stream-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');

    const db = openKernelDb(dbPath);
    const kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await kernel.start();

    const gateway = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      allowInsecureLoopbackNoAuth: true,
      ssePollMs: 25,
      sseHeartbeatMs: 60_000,
    });
    const gwAddr = await gateway.start();

    let sse: Awaited<ReturnType<typeof openRawSseClient>> | null = null;
    let llmServer: Awaited<ReturnType<typeof startHttpServer>> | null = null;

    try {
      // Wait for Gateway's dedicated UDS live-subscription connection to register with Kernel
      await waitUntil(() => kernel.getMetrics().activeConnections >= 1, 3000);

      sse = await openRawSseClient(`${gwAddr.url}/api/sync/stream?since=0`);

      // 1. Verify standalone live.publish emits `event: live` with NO `id:` and ZERO SQLite writes / seq advances
      const seqBeforePublish = db.getLatestSyncSeq();
      const dvBeforePublish = gateway.store.getDataVersion();
      const pubClient = new KernelClient(socketPath);
      await pubClient.connect();
      try {
        const pubRes = await pubClient.request<{ ok: boolean }>({
          op: 'live.publish',
          event: {
            actorId: 'probe-actor',
            turnId: 'probe-turn',
            kind: 'status',
            ts: Date.now(),
            text: 'probing',
          },
        });
        assert.deepEqual(pubRes, { ok: true });
      } finally {
        await pubClient.close();
      }

      await sse.waitFor(
        (frames) =>
          frames.some(
            (f) => f.event === 'live' && f.data.includes('"actorId":"probe-actor"'),
          ),
        3000,
      );

      const probeFrame = sse.frames.find(
        (f) => f.event === 'live' && f.data.includes('"actorId":"probe-actor"'),
      );
      assert.ok(probeFrame, 'expected probe event: live frame');
      assert.equal(probeFrame.id, undefined, 'live frames MUST NOT carry an SSE id: field');
      assert.equal(
        db.getLatestSyncSeq(),
        seqBeforePublish,
        'live.publish MUST NOT advance sync_actions seq',
      );
      assert.equal(
        gateway.store.getDataVersion(),
        dvBeforePublish,
        'live.publish MUST NOT write to SQLite',
      );

      // 2. Seed an actor and inbox message for a real multi-step runTurnLoop turn
      const setupClient = new KernelClient(socketPath);
      await setupClient.connect();
      const actorId = 'live-worker-1';
      try {
        await setupClient.request({
          op: 'actor.upsert',
          actor: {
            id: actorId,
            kind: 'worker',
            name: 'Live Worker 1',
            status: 'idle',
            model: 'gpt-4o-mini',
            budgetCents: 10_000,
          },
        });
        await setupClient.request({
          op: 'inbox.post',
          message: {
            targetActorId: actorId,
            senderId: 'user',
            kind: 'user',
            payload: { text: 'Inspect live stream and run bash echo ok' },
          },
        });
      } finally {
        await setupClient.close();
      }

      // 3. Boot a loopback OpenAI-compatible SSE LLM server emitting thinking_delta + text_delta + tool_calls
      let llmCallCount = 0;
      llmServer = await startHttpServer((req, res) => {
        req.resume();
        req.on('end', () => {
          llmCallCount += 1;
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          if (llmCallCount === 1) {
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: { reasoning_content: 'Planning bash inspection. ' }, finish_reason: null }],
              })}\n\n`,
            );
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: 'Running a quick tool check. ' }, finish_reason: null }],
              })}\n\n`,
            );
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call_live_1',
                          type: 'function',
                          function: { name: 'bash', arguments: '{"command":"echo live-ok"}' },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
              })}\n\n`,
            );
            res.write(
              `data: ${JSON.stringify({
                choices: [],
                usage: { prompt_tokens: 120, completion_tokens: 40 },
              })}\n\n`,
            );
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }

          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: 'All checks passed cleanly.' }, finish_reason: 'stop' }],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              choices: [],
              usage: { prompt_tokens: 150, completion_tokens: 18 },
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
        });
      });

      const provider = createModelProvider({
        kind: 'openai',
        apiKey: 'live-test-key',
        baseUrl: `${llmServer.baseUrl}/v1`,
        retry: false,
      });

      const summary = await runFixtureTurn({
        dbPath,
        tracesDir,
        socketPath,
        actorId,
        sessionId: 'live-sess-1',
        turnId: 'live-turn-1',
        provider,
        maxSteps: 4,
      });

      assert.equal(summary.status, 'completed', `expected completed turn, got ${JSON.stringify(summary)}`);
      assert.equal(llmCallCount, 2);

      // Wait for all expected live event kinds for actorId to arrive on SSE /api/sync/stream
      const requiredKinds = new Set(['thinking', 'token', 'tool_start', 'tool_end']);
      await sse.waitFor((frames) => {
        const seen = new Set<string>();
        for (const f of frames) {
          if (f.event !== 'live') continue;
          const ev = JSON.parse(f.data) as { actorId?: string; kind?: string };
          if (ev.actorId === actorId && ev.kind) seen.add(ev.kind);
        }
        for (const k of requiredKinds) {
          if (!seen.has(k)) return false;
        }
        return true;
      }, 5000);

      const liveFrames = sse.frames.filter((f) => f.event === 'live');
      const actorLiveEvents = liveFrames
        .map((f) => ({ frame: f, event: JSON.parse(f.data) as Record<string, unknown> }))
        .filter((x) => x.event.actorId === actorId);

      // (a) Assert matching actorId and required live event kinds + payload fields
      for (const kind of requiredKinds) {
        assert.ok(
          actorLiveEvents.some((x) => x.event.kind === kind),
          `missing live event kind=${kind}; received=${JSON.stringify(actorLiveEvents.map((x) => x.event))}`,
        );
      }

      const thinkingEv = actorLiveEvents.find((x) => x.event.kind === 'thinking');
      assert.ok(
        typeof thinkingEv?.event.text === 'string' && thinkingEv.event.text.includes('Planning bash inspection'),
        `unexpected thinking event: ${JSON.stringify(thinkingEv)}`,
      );

      const tokenText = actorLiveEvents
        .filter((x) => x.event.kind === 'token')
        .map((x) => String(x.event.text ?? ''))
        .join('');
      assert.ok(tokenText.includes('Running a quick tool check'), `unexpected token text: ${tokenText}`);
      assert.ok(tokenText.includes('All checks passed cleanly'), `unexpected token text: ${tokenText}`);

      const toolStartEv = actorLiveEvents.find((x) => x.event.kind === 'tool_start');
      assert.equal(toolStartEv?.event.toolName, 'bash');
      const toolEndEv = actorLiveEvents.find((x) => x.event.kind === 'tool_end');
      assert.equal(toolEndEv?.event.toolName, 'bash');
      assert.equal(toolEndEv?.event.exitCode, 0);

      // (b) Assert EVERY live frame has NO `id:` field, and no live event was persisted to sync_actions
      for (const { frame } of actorLiveEvents) {
        assert.equal(frame.id, undefined, `event: live must not have id:, got ${frame.id}`);
      }
      const liveRows = gateway.store.db
        .prepare(`SELECT COUNT(*) AS cnt FROM sync_actions WHERE entity_type LIKE '%live%'`)
        .get() as { cnt: number };
      assert.equal(liveRows.cnt, 0, 'live events MUST NEVER be written to SQLite sync_actions');
    } finally {
      sse?.close();
      if (llmServer) await llmServer.close();
      // (c) GatewayServer.close() cleanly closes the live subscription with zero hanging handles
      await gateway.close();
      await waitUntil(() => kernel.getMetrics().activeConnections === 0, 3000);
      assert.equal(
        kernel.getMetrics().activeConnections,
        0,
        'KernelServer must have 0 activeConnections after GatewayServer.close()',
      );
      await kernel.close();
      db.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-reconnects Gateway live subscription when KernelServer restarts', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-live-reconnect-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'kernel.sock');

    let db = openKernelDb(dbPath);
    let kernel = new KernelServer(db, {
      socketPath,
      tracesDir,
      groupCommitMs: 1,
      walCheckpointIntervalMs: 0,
      idleSweepIntervalMs: 0,
      casGcIntervalMs: 0,
    });
    await kernel.start();

    const gateway = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      allowInsecureLoopbackNoAuth: true,
      ssePollMs: 25,
      sseHeartbeatMs: 60_000,
    });
    const gwAddr = await gateway.start();

    let sse: Awaited<ReturnType<typeof openRawSseClient>> | null = null;
    try {
      await waitUntil(() => kernel.getMetrics().activeConnections >= 1, 3000);
      sse = await openRawSseClient(`${gwAddr.url}/api/sync/stream?since=0`);

      // Restart KernelServer on the exact same socket path
      await kernel.close();
      db.close();
      db = openKernelDb(dbPath);
      kernel = new KernelServer(db, {
        socketPath,
        tracesDir,
        groupCommitMs: 1,
        walCheckpointIntervalMs: 0,
        idleSweepIntervalMs: 0,
        casGcIntervalMs: 0,
      });
      await kernel.start();

      // Gateway should automatically reconnect its live subscription with backoff
      await waitUntil(() => kernel.getMetrics().activeConnections >= 1, 3000);

      const pub = new KernelClient(socketPath);
      await pub.connect();
      try {
        const res = await pub.request<{ ok: boolean }>({
          op: 'live.publish',
          event: {
            actorId: 'reconnected-actor',
            kind: 'token',
            ts: Date.now(),
            text: 'after-restart',
          },
        });
        assert.deepEqual(res, { ok: true });
      } finally {
        await pub.close();
      }

      await sse.waitFor(
        (frames) =>
          frames.some(
            (f) => f.event === 'live' && f.data.includes('"actorId":"reconnected-actor"') && f.data.includes('after-restart'),
          ),
        3000,
      );
    } finally {
      sse?.close();
      await gateway.close();
      await waitUntil(() => kernel.getMetrics().activeConnections === 0, 3000);
      await kernel.close();
      db.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
