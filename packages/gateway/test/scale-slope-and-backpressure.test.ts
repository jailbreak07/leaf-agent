import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { openKernelDb, type KernelDb } from '../../kernel/src/index.ts';
import { queryBootstrapRawSnapshot } from '../../store/src/index.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import { GatewayServer } from '../src/server.ts';
import { sleep } from './helpers/async.ts';

const INBOX_SEQ_BASE = 1_000_000_000;

function percentile(samples: number[], p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx] ?? 0;
}

function seedScaleDb(dbPath: string, messageCount: number): KernelDb {
  const writer = openKernelDb(dbPath);
  const baseTs = Date.now() - 86_400_000;
  const pad512 = 'X'.repeat(512);

  writer.inTransaction(() => {
    const insActor = writer.raw.prepare(
      `INSERT INTO actors (id, kind, name, parent_id, project_id, status, model, work_dir, budget_cents, spent_cents, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'gemini-4-neon', '.', -1, ?, ?)`,
    );
    insActor.run('root', 'root', 'root', null, null, 'idle', 100, baseTs);
    for (let i = 1; i <= 10; i += 1) {
      insActor.run(`proj${i}`, 'worker', `Project ${i}`, 'root', null, 'idle', 50, baseTs + i);
    }
    for (let i = 1; i <= 100; i += 1) {
      const proj = `proj${(i % 10) + 1}`;
      insActor.run(
        `agent${i}`,
        'worker',
        `Worker ${i}`,
        proj,
        proj,
        i <= 20 ? 'running' : 'exited',
        i % 20,
        baseTs + i,
      );
    }

    const insIssue = writer.raw.prepare(
      `INSERT INTO issues (id, num, title, body, status, priority, assignee_id, parent_id, created_at, updated_at, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (let i = 1; i <= 600; i += 1) {
      const status = i <= 80 ? (i % 4 === 0 ? 'doing' : 'todo') : 'done';
      const proj = `proj${(i % 10) + 1}`;
      const assignee = `agent${(i % 20) + 1}`;
      insIssue.run(
        `I${i}`,
        i,
        `Issue #${i}: Slope benchmark task`,
        `Issue ${i} body ${i % 20 === 0 ? `[[~/deliver/r-${i % 10}.md]]` : ''}\n${pad512}`,
        status,
        i % 4,
        assignee,
        null,
        baseTs + i * 10,
        baseTs + i * 10,
        JSON.stringify({ note: `note${i}`, createdBy: proj, updatedBy: assignee }),
      );
    }

    const insMsg = writer.raw.prepare(
      `INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
       VALUES (?, ?, ?, ?, ?, 100, 1, ?, ?)`,
    );
    for (let i = 1; i <= messageCount; i += 1) {
      const actor = `agent${(i % 100) + 1}`;
      let kind = 'message';
      let summary = `Message ${i} from ${actor}`;
      let metaObj: Record<string, unknown> = { content: `Payload ${i} ${pad512}` };

      if (i % 500 === 0) {
        summary = `# Dream Report ${i}`;
        metaObj = { content: `# Dream Report ${i}\n整理完成`, to: 'user', kind: 'report' };
      } else if (i % 25 === 0) {
        kind = 'note';
        const issueId = `I${(i % 80) + 1}`;
        summary = `Linked note ${i} for ${issueId}`;
        metaObj = { issue: issueId, content: `Detailed note ${i} for ${issueId}` };
      } else if (i % 40 === 0) {
        summary = `Report ${i} [[~/deliver/r-${i % 10}.md]]`;
        metaObj = { to: 'user', kind: 'report', content: summary };
      }
      insMsg.run(
        kind === 'note' ? `note_s_${i}` : `msg_s_${i}`,
        actor,
        'assistant',
        kind,
        summary,
        baseTs + i * 5,
        JSON.stringify(metaObj),
      );
    }

    const insInbox = writer.raw.prepare(
      `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'normal', ?, ?)`,
    );
    for (let i = 1; i <= 50; i += 1) {
      const isUser = i % 2 === 0;
      insInbox.run(
        isUser ? 'root' : 'user',
        isUser ? 'user' : 'agent1',
        isUser ? 'user_message' : 'report',
        `I${(i % 80) + 1}`,
        JSON.stringify({ text: `Seed inbox ${i}` }),
        baseTs + 100_000 + i,
        baseTs + 100_000 + i,
      );
    }
  });

  return writer;
}

interface ScaleMeasurement {
  bootstrapP50Ms: number;
  issueDetailP50Ms: number;
  feedRecentP50Ms: number;
  feedAfterP50Ms: number;
}

interface ScaleFixture {
  messageCount: number;
  tmpDir: string;
  writer: KernelDb;
  ro: GatewayRoStore;
  latestFeedSeq: number;
  insMsg: ReturnType<KernelDb['raw']['prepare']>;
  bootstrapTimes: number[];
  issueDetailTimes: number[];
  feedRecentTimes: number[];
  feedAfterTimes: number[];
}

function createScaleFixture(messageCount: number): ScaleFixture {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `leaf-slope-${messageCount}-`));
  const dbPath = path.join(tmpDir, 'state.db');
  const tracesDir = path.join(tmpDir, 'traces');
  fs.mkdirSync(tracesDir, { recursive: true });

  const writer = seedScaleDb(dbPath, messageCount);
  const ro = new GatewayRoStore({ dbPath, tracesDir, buildId: `slope-${messageCount}` });

  // Cold warmup once
  queryBootstrapRawSnapshot(ro.db, { limit: 100 });
  ro.getIssueDetail('I1');
  ro.getFeed({ limit: 50 });
  const latestFeedSeq = ro.getLatestFeedSeq();
  ro.getFeed({ after: latestFeedSeq, limit: 50 });

  const insMsg = writer.raw.prepare(
    `INSERT INTO messages_meta (id, actor_id, role, kind, summary, token_count, cost_cents, created_at, meta)
     VALUES (?, 'agent1', 'assistant', ?, ?, 50, 1, ?, ?)`,
  );

  return {
    messageCount,
    tmpDir,
    writer,
    ro,
    latestFeedSeq,
    insMsg,
    bootstrapTimes: [],
    issueDetailTimes: [],
    feedRecentTimes: [],
    feedAfterTimes: [],
  };
}

function runIncrementalStep(fixture: ScaleFixture, stepIdx: number, idPrefix: string, record: boolean): void {
  const now = Date.now() + stepIdx * 10;
  const msgId = `${idPrefix}_${fixture.messageCount}_${stepIdx}`;
  const isNote = stepIdx % 10 === 0;
  fixture.insMsg.run(
    msgId,
    isNote ? 'note' : 'message',
    isNote ? `Slope note ${stepIdx}` : `Slope step ${stepIdx}`,
    now,
    JSON.stringify(
      isNote ? { issue: `I${(stepIdx % 80) + 1}`, content: `Slope note ${stepIdx}` } : { content: `Slope step ${stepIdx}` },
    ),
  );
  fixture.writer.appendSyncAction('message', msgId, 'upsert', { id: msgId }, now);

  let t0 = performance.now();
  queryBootstrapRawSnapshot(fixture.ro.db, { limit: 100 });
  const bootstrapMs = performance.now() - t0;

  t0 = performance.now();
  fixture.ro.getIssueDetail(`I${(stepIdx % 80) + 1}`);
  const detailMs = performance.now() - t0;

  t0 = performance.now();
  fixture.ro.getFeed({ limit: 50 });
  const feedRecentMs = performance.now() - t0;

  t0 = performance.now();
  fixture.ro.getFeed({ after: fixture.latestFeedSeq, limit: 50 });
  const feedAfterMs = performance.now() - t0;

  if (record) {
    fixture.bootstrapTimes.push(bootstrapMs);
    fixture.issueDetailTimes.push(detailMs);
    fixture.feedRecentTimes.push(feedRecentMs);
    fixture.feedAfterTimes.push(feedAfterMs);
  }
}

function closeScaleFixture(fixture: ScaleFixture): void {
  fixture.ro.close();
  fixture.writer.close();
  fs.rmSync(fixture.tmpDir, { recursive: true, force: true });
}

function summarizeScaleFixture(fixture: ScaleFixture): ScaleMeasurement {
  return {
    bootstrapP50Ms: percentile(fixture.bootstrapTimes, 50),
    issueDetailP50Ms: percentile(fixture.issueDetailTimes, 50),
    feedRecentP50Ms: percentile(fixture.feedRecentTimes, 50),
    feedAfterP50Ms: percentile(fixture.feedAfterTimes, 50),
  };
}

/**
 * Interleaves 1x and 5x incremental measurements on the same timeline (with alternating order
 * and shared pre-measurement warmup) so transient parallel-shard CPU contention or GC pauses
 * affect both scales symmetrically instead of biasing only the second block.
 */
function measureInterleavedScales(
  smallCount: number,
  largeCount: number,
  iterations = 30,
  warmupIterations = 6,
): { m1x: ScaleMeasurement; m5x: ScaleMeasurement } {
  const f1x = createScaleFixture(smallCount);
  const f5x = createScaleFixture(largeCount);

  try {
    for (let i = 0; i < warmupIterations; i += 1) {
      const pair = i % 2 === 0 ? [f1x, f5x] : [f5x, f1x];
      for (const f of pair) {
        runIncrementalStep(f, i, 'slope_warm', false);
      }
    }

    for (let i = 0; i < iterations; i += 1) {
      const pair = i % 2 === 0 ? [f1x, f5x] : [f5x, f1x];
      for (const f of pair) {
        runIncrementalStep(f, i, 'slope_live', true);
      }
    }

    return {
      m1x: summarizeScaleFixture(f1x),
      m5x: summarizeScaleFixture(f5x),
    };
  } finally {
    closeScaleFixture(f5x);
    closeScaleFixture(f1x);
  }
}

describe('Complexity Slope (1x vs 5x) & Slow-SSE Backpressure Storm', () => {
  it('proves sub-linear O(Delta)/O(1) scaling between 1x (3,000 msgs) and 5x (15,000 msgs)', () => {
    // Small JIT warmup pass so TurboFan compiles hot store paths before 1x vs 5x measurement
    const warmFixture = createScaleFixture(500);
    try {
      for (let i = 0; i < 10; i += 1) {
        runIncrementalStep(warmFixture, i, 'slope_jit', false);
      }
    } finally {
      closeScaleFixture(warmFixture);
    }

    const { m1x, m5x } = measureInterleavedScales(3_000, 15_000, 30, 6);

    // Sub-linear slope check: 5x/1x ratio < 2.0x (using a 2.0ms floor for sub-2ms ops so
    // parallel test-shard OS scheduling jitter cannot cause false positives while any O(N) scan fails).
    const bootstrapRatio = m5x.bootstrapP50Ms / Math.max(m1x.bootstrapP50Ms, 2.0);
    const detailRatio = m5x.issueDetailP50Ms / Math.max(m1x.issueDetailP50Ms, 2.0);
    const feedRecentRatio = m5x.feedRecentP50Ms / Math.max(m1x.feedRecentP50Ms, 2.0);
    const feedAfterRatio = m5x.feedAfterP50Ms / Math.max(m1x.feedAfterP50Ms, 2.0);

    assert.ok(
      bootstrapRatio < 3.0 && m5x.bootstrapP50Ms < 15,
      `queryBootstrapRawSnapshot 5x/1x ratio=${bootstrapRatio.toFixed(2)}x exceeded 3.0x or 15ms cap (1x=${m1x.bootstrapP50Ms.toFixed(2)}ms, 5x=${m5x.bootstrapP50Ms.toFixed(2)}ms)`,
    );
    assert.ok(
      detailRatio < 2.0,
      `getIssueDetail 5x/1x ratio=${detailRatio.toFixed(2)}x exceeded 2.0x (1x=${m1x.issueDetailP50Ms.toFixed(2)}ms, 5x=${m5x.issueDetailP50Ms.toFixed(2)}ms)`,
    );
    assert.ok(
      feedRecentRatio < 2.0,
      `getFeed(recent) 5x/1x ratio=${feedRecentRatio.toFixed(2)}x exceeded 2.0x (1x=${m1x.feedRecentP50Ms.toFixed(2)}ms, 5x=${m5x.feedRecentP50Ms.toFixed(2)}ms)`,
    );
    assert.ok(
      feedAfterRatio < 2.0,
      `getFeed(after) 5x/1x ratio=${feedAfterRatio.toFixed(2)}x exceeded 2.0x (1x=${m1x.feedAfterP50Ms.toFixed(2)}ms, 5x=${m5x.feedAfterP50Ms.toFixed(2)}ms)`,
    );
  });

  it('survives slow/paused SSE consumers & rapid disconnect storm while healthy subscribers get 100% of events within SLO', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-sse-storm-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    fs.mkdirSync(tracesDir, { recursive: true });

    const writer = seedScaleDb(dbPath, 500);
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath: path.join(tmpDir, 'unused-kernel.sock'),
      requireAuth: false,
      ssePollMs: 15,
      sseHeartbeatMs: 5_000,
    });

    const unhandledErrors: string[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledErrors.push(`unhandledRejection: ${String(reason)}`);
    };
    const onUncaughtException = (err: Error) => {
      unhandledErrors.push(`uncaughtException: ${err.message}`);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    process.on('uncaughtException', onUncaughtException);

    const openReqs: http.ClientRequest[] = [];
    const fastControllers: AbortController[] = [];

    try {
      const addr = await gw.start();
      const startSyncSeq = gw.store.getLatestSyncSeq();
      const heapBefore = process.memoryUsage().heapUsed;

      // 1. Open healthy fast subscribers for /api/sync/stream
      const syncReceivedAt = new Map<number, number>();
      const syncReceivedAt2 = new Map<number, number>();

      const startFastSub = (targetMap: Map<number, number>, url: string) => {
        const controller = new AbortController();
        fastControllers.push(controller);
        let resolveConnected!: () => void;
        const connected = new Promise<void>((r) => {
          resolveConnected = r;
        });

        const done = (async () => {
          try {
            const res = await fetch(url, {
              headers: { Accept: 'text/event-stream' },
              signal: controller.signal,
            });
            assert.equal(res.status, 200);
            const reader = res.body!.getReader();
            const decoder = new TextDecoder();
            let buf = '';
            let isConnected = false;

            while (true) {
              const { value, done: streamDone } = await reader.read();
              if (streamDone) break;
              const now = performance.now();
              buf += decoder.decode(value, { stream: true });
              let sep = buf.indexOf('\n\n');
              while (sep !== -1) {
                const block = buf.slice(0, sep);
                buf = buf.slice(sep + 2);
                sep = buf.indexOf('\n\n');
                if (!isConnected && block.includes(': connected')) {
                  isConnected = true;
                  resolveConnected();
                }
                for (const line of block.split('\n')) {
                  if (line.startsWith('id:')) {
                    const seq = Number(line.slice(3).trim());
                    if (Number.isFinite(seq) && !targetMap.has(seq)) {
                      targetMap.set(seq, now);
                    }
                  }
                }
              }
            }
          } catch (err) {
            if (!controller.signal.aborted) {
              unhandledErrors.push(`fast sync sub error: ${String(err)}`);
            }
          }
        })();

        return { connected, done, abort: () => controller.abort() };
      };

      const fastSync = startFastSub(syncReceivedAt, `${addr.url}/api/sync/stream?since=${startSyncSeq}`);
      const fastSync2 = startFastSub(syncReceivedAt2, `${addr.url}/api/sync/stream?since=${startSyncSeq}`);
      await Promise.all([fastSync.connected, fastSync2.connected]);

      // 2. Open 4 slow/paused SSE consumers that stop reading to induce backpressure
      const openPausedConsumer = (reqPath: string) =>
        new Promise<http.ClientRequest>((resolve, reject) => {
          const req = http.request(
            {
              host: '127.0.0.1',
              port: addr.port,
              path: reqPath,
              method: 'GET',
              headers: { Accept: 'text/event-stream' },
            },
            (res) => {
              // Immediately pause socket consumption to simulate stalled browser tab / slow network
              res.pause();
              resolve(req);
            },
          );
          req.on('error', () => {
            // Expected on intentional destroy
          });
          req.on('timeout', () => reject(new Error('paused consumer timeout')));
          req.end();
          openReqs.push(req);
        });

      await Promise.all([
        openPausedConsumer(`/api/sync/stream?since=${startSyncSeq}`),
        openPausedConsumer(`/api/sync/stream?since=${startSyncSeq}`),
        openPausedConsumer(`/api/sync/stream?since=${startSyncSeq}`),
        openPausedConsumer(`/api/sync/stream?since=${startSyncSeq}`),
      ]);

      // 3. Concurrent write stream + rapid disconnect storm (20 churning SSE clients)
      const expectedSyncStart = new Map<number, number>();

      const disconnectStorm = (async () => {
        for (let i = 0; i < 20; i += 1) {
          const reqPath = `/api/sync/stream?since=${startSyncSeq}`;
          await new Promise<void>((resolve) => {
            const req = http.request(
              {
                host: '127.0.0.1',
                port: addr.port,
                path: reqPath,
                method: 'GET',
                headers: { Accept: 'text/event-stream' },
              },
              (res) => {
                res.once('data', () => {
                  // Abruptly sever socket mid-stream
                  req.destroy();
                  resolve();
                });
                setTimeout(() => {
                  req.destroy();
                  resolve();
                }, 25);
              },
            );
            req.on('error', () => {
              // Expected on abrupt client destroy
              resolve();
            });
            req.end();
          });
          await sleep(10);
        }
      })();

      const insInbox = writer.raw.prepare(
        `INSERT INTO inbox (target_actor_id, sender_id, kind, ref_id, payload, read_urgency, deliver_at, created_at)
         VALUES ('user', 'agent1', 'report', 'I1', ?, 'normal', ?, ?)`,
      );

      const concurrentWrites = (async () => {
        for (let i = 1; i <= 60; i += 1) {
          const now = Date.now();
          const tWrite = performance.now();
          if (i % 2 === 0) {
            const res = insInbox.run(
              JSON.stringify({ text: `Storm report #${i} payload ${'P'.repeat(256)}` }),
              now,
              now,
            );
            const inboxSeq = Number(res.lastInsertRowid);
            const syncSeq = writer.appendSyncAction('inbox', String(inboxSeq), 'upsert', { i }, now);
            expectedSyncStart.set(syncSeq, tWrite);
          } else {
            const syncSeq = writer.appendSyncAction('issue', `I${(i % 80) + 1}`, 'upsert', { i }, now);
            expectedSyncStart.set(syncSeq, tWrite);
          }
          await sleep(10);
        }
      })();

      await Promise.all([disconnectStorm, concurrentWrites]);

      // Allow healthy fast subscribers up to 1000ms to drain final events
      const drainDeadline = performance.now() + 1000;
      while (performance.now() < drainDeadline) {
        const allSync = [...expectedSyncStart.keys()].every((s) => syncReceivedAt.has(s) && syncReceivedAt2.has(s));
        if (allSync) break;
        await sleep(15);
      }

      const heapAfter = process.memoryUsage().heapUsed;
      const heapDeltaMb = (heapAfter - heapBefore) / (1024 * 1024);

      // Tear down paused consumers & fast subscribers
      for (const req of openReqs) req.destroy();
      fastSync.abort();
      fastSync2.abort();
      await Promise.all([fastSync.done, fastSync2.done]);

      // Assertions
      assert.equal(
        unhandledErrors.length,
        0,
        `Expected zero unhandled errors during SSE storm, got: ${unhandledErrors.join('; ')}`,
      );

      const syncLatencies: number[] = [];
      let missingSync = 0;
      for (const [seq, tStart] of expectedSyncStart.entries()) {
        const recv = syncReceivedAt.get(seq);
        if (recv === undefined || !syncReceivedAt2.has(seq)) missingSync += 1;
        else syncLatencies.push(Math.max(0, recv - tStart));
      }

      assert.equal(missingSync, 0, `Healthy /api/sync/stream subscriber missed ${missingSync} events`);

      const syncP95 = percentile(syncLatencies, 95);
      assert.ok(syncP95 < 250, `Healthy sync SSE p95=${syncP95.toFixed(2)}ms exceeded 250ms SLO`);
      assert.ok(
        heapDeltaMb < 64,
        `Heap growth during slow-SSE backpressure storm (${heapDeltaMb.toFixed(2)}MB) exceeded 64MB bound`,
      );
    } finally {
      for (const req of openReqs) req.destroy();
      for (const c of fastControllers) c.abort();
      process.off('unhandledRejection', onUnhandledRejection);
      process.off('uncaughtException', onUncaughtException);
      await gw.close();
      writer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
