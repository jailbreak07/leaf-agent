import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_EVENT_LOOP_RESOLUTION_MS,
  DEFAULT_KEYED_LATENCY_MAX_KEYS,
  DEFAULT_KEYED_LATENCY_TOP_N,
  DEFAULT_SLOW_REQUEST_MS,
  DEFAULT_SLOW_RING_CAPACITY,
  EventLoopDelayTracker,
  ConnectionMetrics,
  KeyedLatencyTracker,
  LATENCY_BUCKET_BOUNDS_MS,
  LatencyHistogram,
  buildObservabilityPullSummary,
  getSharedEventLoopSamplerSubscriberCount,
  markEventLoopActive,
  resolveSlowThresholdMs,
} from '../src/index.ts';
import {
  RequestTimingCollector,
  SlowRequestRingBuffer,
  beginGatewayRequestObservability,
  classifyGatewayRoute,
  collectGatewayDiagnostics,
  formatDiagnosticsSummary,
  formatServerTiming,
  probeExecdDiagnostics,
  queryKernelDiagnostics,
  readLocalRunnerDiagnostics,
  recordResponseStage,
  resolveResponseCompression,
  sanitizeServerTimingToken,
  sanitizeSlowRequestPath,
  type SlowRequestEntry,
} from '../src/observability.ts';
import { makeTempDirSync as mkTempDir } from './helpers/tmp.ts';

describe('platform/observability', () => {
  it('correlates a keyed stream close with the next open and bounds the gap buckets', () => {
    const metrics = new ConnectionMetrics();
    metrics.open();
    metrics.close('server_drain', 'stream-a', 1_000);
    metrics.open();
    metrics.resume('stream-a', 2_500);
    metrics.close('client_abort', 'stream-a', 10_000);
    metrics.open();
    metrics.resume('stream-a', 16_000);
    const snapshot = metrics.snapshot();
    assert.equal(snapshot.active, 1);
    assert.equal(snapshot.totalDisconnects, 2);
    assert.equal(snapshot.reconnectGaps.silent_under_5s, 1);
    assert.equal(snapshot.reconnectGaps.visible_over_5s, 1);
    assert.equal(snapshot.reasons.server_drain, 1);
    assert.equal(snapshot.reasons.client_abort, 1);
  });

  it('formats W3C Server-Timing headers cleanly from stage records', () => {
    assert.equal(sanitizeServerTimingToken('queryMs'), 'query');
    assert.equal(sanitizeServerTimingToken('cacheMs'), 'cache');
    assert.equal(sanitizeServerTimingToken('compressMs'), 'compress');
    assert.equal(sanitizeServerTimingToken('my stage/1'), 'my_stage_1');

    const fromRecord = formatServerTiming(12.345, {
      cacheMs: 0.256,
      queryMs: 8.1,
      serializeMs: 1.444,
      compressMs: 2.05,
    });
    assert.equal(
      fromRecord,
      'cache;dur=0.26, query;dur=8.10, serialize;dur=1.44, compress;dur=2.05, total;dur=12.35',
    );
    assert.equal(formatServerTiming(-3), 'total;dur=0.00');
  });

  it('tracks stage timings via RequestTimingCollector and formats Server-Timing', () => {
    const backing: Record<string, number> = {};
    const collector = new RequestTimingCollector(backing);

    collector.record('queryMs', 3.456);
    collector.record('compressMs', 1.2);

    const snap = collector.snapshot();
    assert.equal(snap.queryMs, 3.46);
    assert.equal(snap.compressMs, 1.2);
    assert.equal(backing.queryMs, 3.46);

    const header = collector.formatHeader();
    assert.match(header, /query;dur=3\.46/);
    assert.match(header, /compress;dur=1\.20/);
    assert.match(header, /total;dur=\d+\.\d{2}/);
  });

  it('bounds SlowRequestRingBuffer to capacity and returns newest-first', () => {
    const ring = new SlowRequestRingBuffer(3);
    for (let i = 1; i <= 5; i += 1) {
      const entry: SlowRequestEntry = {
        event: 'gateway.slow_request',
        route: `/api/test/${i}`,
        path: `/api/test/${i}`,
        method: 'GET',
        status: 200,
        totalMs: i * 10,
        bytes: i * 100,
        compressed: 'none',
        ts: 1000 + i,
      };
      ring.push(entry);
    }
    const items = ring.list();
    assert.equal(items.length, 3);
    assert.deepEqual(
      items.map((e) => e.route),
      ['/api/test/5', '/api/test/4', '/api/test/3'],
    );
  });

  it('classifies routes, SSE skips, and response compression encodings', () => {
    assert.equal(resolveResponseCompression('br'), 'br');
    assert.equal(resolveResponseCompression('gzip'), 'gzip');
    assert.equal(resolveResponseCompression(['gzip', 'br']), 'br');
    assert.equal(resolveResponseCompression('identity'), 'none');
    assert.equal(resolveResponseCompression(undefined), 'none');

    assert.equal(classifyGatewayRoute('/api/sync/stream').skipSlowLog, true);
    assert.equal(classifyGatewayRoute('/api/feed/stream').skipSlowLog, undefined);
    assert.equal(classifyGatewayRoute('/api/events').skipSlowLog, true);
    assert.deepEqual(classifyGatewayRoute('/api/issues/I42/say'), {
      route: '/api/issues/:id/say',
      issueId: 'I42',
      isApi: true,
    });
    assert.equal(classifyGatewayRoute('/assets/app.js').isApi, false);
    assert.equal(classifyGatewayRoute('/api/deliverables/item-42').route, '/api/deliverables/:id');
    assert.equal(classifyGatewayRoute('/api/files/file-id-42').route, '/api/files/:id');
    assert.equal(DEFAULT_SLOW_RING_CAPACITY, 64);
  });

  it('sanitizes slow request paths and keeps unknown probes redacted in the ring buffer', () => {
    const deliverablePath = '/api/deliverables/%2Fhome%2Falice%2Fsecret%2Freport.html/1/raw';
    const deliverableInfo = classifyGatewayRoute(deliverablePath);
    assert.equal(sanitizeSlowRequestPath(deliverablePath, deliverableInfo), '/api/deliverables/:actor/:id/raw');

    const filePath = '/api/files/%2Fvar%2Fprivate%2Fnotes.txt';
    const fileInfo = classifyGatewayRoute(filePath);
    assert.equal(sanitizeSlowRequestPath(filePath, fileInfo), '/api/files/:id');

    const unknownPath = '/api/probe/' + 'tok' + '_sensitive_1234567890';
    assert.equal(sanitizeSlowRequestPath(unknownPath, classifyGatewayRoute(unknownPath), '_unknown'), '_unknown');
    assert.doesNotMatch(sanitizeSlowRequestPath(unknownPath, classifyGatewayRoute(unknownPath)), /sensitive/);
  });

  it('reports 0 wire bytes on HEAD requests and includes compress stage in Server-Timing', async () => {
    const storeKey = {};
    const slowEntries: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      const method = (req.method ?? 'GET').toUpperCase();
      const timings: Record<string, number> = {};
      const obs = beginGatewayRequestObservability(res, '/api/ping', method, timings);
      recordResponseStage(res, 'compressMs', 1.75);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': '512',
        'Content-Encoding': 'gzip',
      });
      res.end();
      obs.finalize({ storeKey, thresholdMs: -1, slowLog: (e) => slowEntries.push(e) });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const headers = await new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
        const req = http.request(`http://127.0.0.1:${port}/api/ping`, { method: 'HEAD' }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.headers));
        });
        req.on('error', reject);
        req.end();
      });
      assert.match(String(headers['server-timing'] ?? ''), /compress;dur=1\.75/);
      assert.equal(slowEntries.length, 1);
      assert.equal(slowEntries[0]!.method, 'HEAD');
      assert.equal(slowEntries[0]!.bytes, 0, 'HEAD must report 0 wire bytes, never Content-Length');
      assert.equal((slowEntries[0]!.stages as Record<string, number>).compressMs, 1.75);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('probes execd diagnostics honestly via RPC only and degrades gracefully when unconfigured/unavailable', async () => {
    const unconfigured = await probeExecdDiagnostics({ socketPath: null, env: {} });
    assert.equal(unconfigured.configured, false);
    assert.equal(unconfigured.available, false);
    assert.equal('admission' in unconfigured, false);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-obs-execd-'));
    const sockPath = path.join(dir, 'execd.sock');
    const server = net.createServer((socket) => {
      socket.on('data', (chunk) => {
        const req = JSON.parse(chunk.toString('utf8').trim()) as { id: string; method?: string };
        if (req.method === 'ping') {
          socket.write(
            `${JSON.stringify({
              id: req.id,
              ok: true,
              result: { ok: true, pid: 4321, uid: 1000, gid: 1000, uptimeMs: 12345 },
            })}\n`,
          );
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, () => resolve()));

    try {
      const live = await probeExecdDiagnostics({ socketPath: sockPath, timeoutMs: 1000, env: {} });
      assert.equal(live.configured, true);
      assert.equal(live.available, true);
      assert.equal(live.ping?.pid, 4321);
      assert.equal(live.ping?.uptimeMs, 12345);

      const summary = formatDiagnosticsSummary({
        ts: Date.now(),
        kernel: {
          available: true,
          socketPath: '/tmp/kernel.sock',
          latencyMs: 1.1,
          metrics: {
            requestsHandled: 10,
            activeConnections: 2,
            latestSyncSeq: 7,
            scheduler: { activeTurns: 1, draining: false, quarantinedActors: 0, providerCircuitOpen: false, haltedEngines: [] },
            groupCommit: { totalBatches: 3, totalOps: 9, avgBatchSize: 3 },
            walCheckpoint: { runs: 14, truncateRuns: 2 },
            nodes: { totalNodes: 2, onlineNodes: 1, drainingNodes: 1, activeWorktreeLeases: 3, waitingNodeLeases: 1 },
          },
          nodes: [{ nodeId: 'node-1', status: 'online' }],
          nodesSummary: { totalNodes: 2, onlineNodes: 1, drainingNodes: 1, activeWorktreeLeases: 3, waitingNodeLeases: 1 },
        },
        execd: live,
      });
      assert.match(summary, /kernel: OK/);
      assert.match(summary, /sqlite-write: batches=3 ops=9 avgBatch=3\.0 walRuns=14\/2/);
      assert.match(summary, /nodes: total=2 online=1 draining=1 leases\(active=3, waiting=1\)/);
      assert.match(summary, /execd: OK/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('queries kernel diagnostics via metrics + node.list (zero slot.* RPC)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-obs-kernel-'));
    const sockPath = path.join(dir, 'kernel.sock');
    const seenOps: string[] = [];
    const server = net.createServer((socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx = buf.indexOf('\n');
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) {
            const req = JSON.parse(line) as { id: string; op: string };
            seenOps.push(req.op);
            if (req.op === 'metrics') {
              socket.write(`${JSON.stringify({
                id: req.id,
                ok: true,
                data: {
                  requestsHandled: 5,
                  activeConnections: 1,
                  latestSyncSeq: 2,
                  nodes: { totalNodes: 1, onlineNodes: 1, drainingNodes: 0, activeWorktreeLeases: 1, waitingNodeLeases: 0 },
                },
              })}\n`);
            } else if (req.op === 'node.list') {
              socket.write(`${JSON.stringify({
                id: req.id,
                ok: true,
                data: {
                  nodes: [{ nodeId: 'node-alpha', os: 'linux', arch: 'x64', status: 'online' }],
                  summary: { totalNodes: 1, onlineNodes: 1, drainingNodes: 0, activeWorktreeLeases: 1, waitingNodeLeases: 0 },
                },
              })}\n`);
            }
          }
          idx = buf.indexOf('\n');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, () => resolve()));

    try {
      const diag = await queryKernelDiagnostics(sockPath, 1000);
      assert.equal(diag.available, true);
      assert.deepEqual(seenOps, ['metrics', 'node.list']);
      assert.equal(diag.nodes.length, 1);
      assert.equal(diag.nodes[0]!.nodeId, 'node-alpha');
      assert.deepEqual(diag.nodesSummary, {
        totalNodes: 1,
        onlineNodes: 1,
        drainingNodes: 0,
        activeWorktreeLeases: 1,
        waitingNodeLeases: 0,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prefers node.list summary over metrics.nodes (ignoring non-object/array metrics.nodes) and renders remote gateway runner.nodesSummary when kernel is unavailable', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-obs-nodes-'));
    const sockPath = path.join(dir, 'kernel.sock');
    const server = net.createServer((socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx = buf.indexOf('\n');
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) {
            const req = JSON.parse(line) as { id: string; op: string };
            if (req.op === 'metrics') {
              socket.write(`${JSON.stringify({
                id: req.id,
                ok: true,
                data: {
                  requestsHandled: 9,
                  nodes: { totalNodes: 1, onlineNodes: 0, drainingNodes: 0, activeWorktreeLeases: 0, waitingNodeLeases: 0 },
                },
              })}\n`);
            } else if (req.op === 'node.list') {
              socket.write(`${JSON.stringify({
                id: req.id,
                ok: true,
                data: {
                  nodes: [{ nodeId: 'node-fresh', status: 'online' }],
                  summary: { totalNodes: 3, onlineNodes: 2, drainingNodes: 1, activeWorktreeLeases: 4, waitingNodeLeases: 1 },
                },
              })}\n`);
            }
          }
          idx = buf.indexOf('\n');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, () => resolve()));

    try {
      const diag = await queryKernelDiagnostics(sockPath, 1000);
      assert.equal(diag.available, true);
      assert.deepEqual(diag.nodesSummary, {
        totalNodes: 3,
        onlineNodes: 2,
        drainingNodes: 1,
        activeWorktreeLeases: 4,
        waitingNodeLeases: 1,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }

    // Fallback ignores array-typed metrics.nodes when node.list has no summary
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-obs-arr-'));
    const sockPath2 = path.join(dir2, 'kernel.sock');
    const server2 = net.createServer((socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx = buf.indexOf('\n');
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) {
            const req = JSON.parse(line) as { id: string; op: string };
            if (req.op === 'metrics') {
              socket.write(`${JSON.stringify({ id: req.id, ok: true, data: { requestsHandled: 1, nodes: [] } })}\n`);
            } else if (req.op === 'node.list') {
              socket.write(`${JSON.stringify({ id: req.id, ok: true, data: { nodes: [] } })}\n`);
            }
          }
          idx = buf.indexOf('\n');
        }
      });
    });
    await new Promise<void>((resolve) => server2.listen(sockPath2, () => resolve()));
    try {
      const diagArr = await queryKernelDiagnostics(sockPath2, 1000);
      assert.equal(diagArr.available, true);
      assert.equal(diagArr.nodesSummary, null);
    } finally {
      await new Promise<void>((resolve) => server2.close(() => resolve()));
      fs.rmSync(dir2, { recursive: true, force: true });
    }

    // Remote ctx diag --gateway <url>: kernel.available is false, gateway.data.runner.nodesSummary is rendered
    const remoteFormatted = formatDiagnosticsSummary({
      ts: Date.now(),
      kernel: {
        available: false,
        socketPath: '/tmp/missing-kernel.sock',
        latencyMs: 0,
        metrics: null,
        nodes: [],
        nodesSummary: null,
        error: 'socket_not_found',
      },
      gateway: {
        available: true,
        url: 'http://remote:4100/api/diagnostics',
        latencyMs: 12.5,
        data: {
          ok: true,
          ts: Date.now(),
          gateway: {
            pid: 99,
            uptimeSec: 120,
            startedAt: Date.now() - 120_000,
            memory: { rssBytes: 10 * 1024 * 1024, heapUsedBytes: 5 * 1024 * 1024, heapTotalBytes: 8 * 1024 * 1024 },
            cache: { entries: 4, syncFrameEntries: 2, syncSubscribers: 1, feedSubscribers: 0 },
            slowRequestThresholdMs: 200,
            recentSlowRequests: [],
          },
          kernel: { available: true, latencyMs: 1, metrics: null },
          execd: { configured: false, available: false, socketPath: null },
          runner: {
            activeTurns: 2,
            activeTurnActors: ['a1', 'a2'],
            draining: false,
            quarantinedActors: 0,
            providerCircuitOpen: false,
            providerFailuresInWindow: 0,
            haltedEngines: [],
            nodes: [{ nodeId: 'remote-n1', status: 'online' }],
            nodesSummary: { totalNodes: 4, onlineNodes: 3, drainingNodes: 1, activeWorktreeLeases: 2, waitingNodeLeases: 1 },
            actors: { total: 2, running: 2, idle: 0, exited: 0 },
          },
        },
      },
      execd: { configured: false, available: false, socketPath: null, error: 'execd_socket_not_configured' },
    });
    assert.match(remoteFormatted, /kernel: UNAVAILABLE/);
    assert.match(remoteFormatted, /gateway: OK/);
    assert.match(remoteFormatted, /nodes: total=4 online=3 draining=1 leases\(active=2, waiting=1\)/);
  });

  it('formats sqlite-write walRuns from WalCheckpointStats.runs and truncateRuns', () => {
    const summary = formatDiagnosticsSummary({
      ts: Date.now(),
      kernel: {
        available: true,
        socketPath: '/tmp/kernel.sock',
        latencyMs: 0.8,
        metrics: {
          requestsHandled: 100,
          activeConnections: 1,
          latestSyncSeq: 42,
          scheduler: { activeTurns: 0, draining: false, quarantinedActors: 0, providerCircuitOpen: false, haltedEngines: [] },
          groupCommit: { totalBatches: 1739, totalOps: 1816, avgBatchSize: 1.044 },
          walCheckpoint: {
            runs: 812,
            lastBusy: 0,
            lastLogPages: 4,
            lastCheckpointedPages: 4,
            totalCheckpointedPages: 5120,
            lastWalBytes: 0,
            truncateRuns: 267,
            truncateSucceeded: 267,
            truncateBusy: 0,
            lastTruncateAt: Date.now(),
            errors: 0,
          },
        },
        nodes: [],
      },
      execd: { configured: false, available: false, socketPath: null },
    });
    assert.match(summary, /sqlite-write: batches=1739 ops=1816 avgBatch=1\.0 walRuns=812\/267/);

    const fallbackSummary = formatDiagnosticsSummary({
      ts: Date.now(),
      kernel: {
        available: true,
        socketPath: '/tmp/kernel.sock',
        latencyMs: 0.5,
        metrics: {
          requestsHandled: 1,
          activeConnections: 0,
          latestSyncSeq: 0,
        },
        nodes: [],
      },
      execd: { configured: false, available: false, socketPath: null },
    });
    assert.match(fallbackSummary, /sqlite-write: batches=0 ops=0 avgBatch=0\.0 walRuns=0\/0/);
  });

  it('places latency samples into exact 10/50/100/300/1000/5000ms buckets and interpolates deterministic percentiles', () => {
    assert.deepEqual([...LATENCY_BUCKET_BOUNDS_MS], [10, 50, 100, 300, 1000, 5000]);

    const empty = new LatencyHistogram().snapshot();
    assert.equal(empty.count, 0);
    assert.equal(empty.sumMs, 0);
    assert.equal(empty.meanMs, 0);
    assert.equal(empty.maxMs, 0);
    assert.equal(empty.p50, 0);
    assert.equal(empty.p95, 0);
    assert.equal(empty.p99, 0);
    assert.deepEqual(empty.buckets, {
      '<=10ms': 0,
      '<=50ms': 0,
      '<=100ms': 0,
      '<=300ms': 0,
      '<=1s': 0,
      '<=5s': 0,
      '>5s': 0,
    });

    const hist = new LatencyHistogram();
    hist.record(Number.NaN);
    hist.record(Number.POSITIVE_INFINITY);
    for (const v of [-5, 10, 10.01, 50, 50.01, 100, 100.01, 300, 300.01, 1000, 1000.01, 5000, 5000.01, 7500]) {
      hist.record(v);
    }

    const snap = hist.snapshot();
    assert.equal(snap.count, 14);
    assert.equal(snap.maxMs, 7500);
    assert.deepEqual(snap.buckets, {
      '<=10ms': 2,
      '<=50ms': 2,
      '<=100ms': 2,
      '<=300ms': 2,
      '<=1s': 2,
      '<=5s': 2,
      '>5s': 2,
    });
    assert.ok(snap.p50 <= snap.p95 && snap.p95 <= snap.p99 && snap.p99 <= snap.maxMs);
    assert.ok(snap.p50 > 100 && snap.p50 <= 300, `expected p50 in (100, 300], got ${snap.p50}`);
    assert.ok(snap.p95 > 5000 && snap.p95 <= 7500, `expected p95 in (5000, 7500], got ${snap.p95}`);
    assert.ok(snap.p99 > 5000 && snap.p99 <= 7500, `expected p99 in (5000, 7500], got ${snap.p99}`);
    assert.ok(snap.meanMs > 0 && Number.isFinite(snap.meanMs));

    const dist = new LatencyHistogram();
    for (let i = 0; i < 50; i += 1) dist.record(5);
    for (let i = 0; i < 45; i += 1) dist.record(30);
    for (let i = 0; i < 4; i += 1) dist.record(80);
    dist.record(6000);
    const dSnap = dist.snapshot();
    assert.equal(dSnap.p50, 5);
    assert.equal(dSnap.p95, 30);
    assert.equal(dSnap.p99, 80);
    assert.equal(dSnap.maxMs, 6000);

    const coarseBucketOutlier = new LatencyHistogram();
    for (let i = 0; i < 99; i += 1) coarseBucketOutlier.record(101);
    coarseBucketOutlier.record(299);
    const exact = coarseBucketOutlier.snapshot();
    assert.equal(exact.p50, 101);
    assert.equal(exact.p95, 101);
    assert.equal(exact.p99, 101);

    const fast = new LatencyHistogram();
    for (let i = 0; i < 20; i += 1) fast.record(2);
    const fSnap = fast.snapshot();
    assert.equal(fSnap.maxMs, 2);
    assert.ok(fSnap.p99 <= 2, `expected p99 <= maxMs (2), got ${fSnap.p99}`);

    fast.reset();
    assert.equal(fast.snapshot().count, 0);
  });

  it('preserves exact distribution and quantiles across repeated LatencyHistogram restore cycles (both exact state and legacy snapshots)', () => {
    const skewed = new LatencyHistogram();
    for (let i = 0; i < 85; i += 1) skewed.record(20);
    for (let i = 0; i < 34; i += 1) skewed.record(650);
    skewed.record(59_314.6);
    skewed.record(76_140.1);

    const baseline = skewed.snapshot();
    assert.equal(baseline.count, 121);
    assert.equal(baseline.p50, 20);
    assert.equal(baseline.p95, 650);
    assert.equal(baseline.p99, 59_314.6);
    assert.equal(baseline.maxMs, 76_140.1);

    // 1. Lossless exact-sample persistence across 5 restart cycles + subsequent samples
    let state = skewed.exportState();
    assert.equal(state.samples?.length, 121);
    let restored = new LatencyHistogram();
    for (let cycle = 0; cycle < 5; cycle += 1) {
      restored = new LatencyHistogram();
      restored.restore(state);
      const snap = restored.snapshot();
      assert.equal(snap.count, 121);
      assert.equal(snap.p50, 20);
      assert.equal(snap.p95, 650);
      assert.equal(snap.p99, 59_314.6);
      assert.equal(snap.maxMs, 76_140.1);
      state = restored.exportState();
    }
    // Recording 15 medium samples after restart must still keep P50 at 20ms (85 / 136 > 50%)
    for (let i = 0; i < 15; i += 1) restored.record(200);
    assert.equal(restored.snapshot().p50, 20);
    assert.equal(restored.snapshot().p95, 650);

    // 2. Legacy aggregate-only snapshot (no samples array) must also be 100% idempotent across restarts
    let legacySnap = baseline;
    for (let cycle = 0; cycle < 5; cycle += 1) {
      const legacy = new LatencyHistogram();
      legacy.restore(legacySnap);
      legacySnap = legacy.snapshot();
      assert.equal(legacySnap.count, 121);
      assert.equal(legacySnap.p50, 20);
      assert.equal(legacySnap.p95, 650);
      assert.equal(legacySnap.p99, 59_314.6);
      assert.equal(legacySnap.maxMs, 76_140.1);
      assert.deepEqual(legacySnap.buckets, baseline.buckets);
    }

    // 3. Edge sizes (n=1, 2, 3, 20, 86, 512, 600) remain idempotent across legacy snapshot -> restore
    for (const n of [1, 2, 3, 20, 86, 512, 600]) {
      const h = new LatencyHistogram();
      for (let i = 1; i <= n; i += 1) h.record(i * 10);
      const orig = h.snapshot();
      let cur = orig;
      for (let cycle = 0; cycle < 3; cycle += 1) {
        const next = new LatencyHistogram();
        next.restore(cur);
        cur = next.snapshot();
      }
      assert.equal(cur.p50, orig.p50, `n=${n} p50 drifted`);
      assert.equal(cur.p95, orig.p95, `n=${n} p95 drifted`);
      assert.equal(cur.p99, orig.p99, `n=${n} p99 drifted`);
      assert.equal(cur.maxMs, orig.maxMs, `n=${n} maxMs drifted`);
    }
  });

  it('retires recent event-loop samples without a reader or a reset of lifetime diagnostics', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const tracker = new EventLoopDelayTracker({ resolutionMs: 2 });
    tracker.start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      const first = tracker.snapshot();
      assert.ok(first.recent && first.recent.maxMs > 0);
      assert.deepEqual(tracker.snapshot().recent, first.recent, 'reads do not drain samples');
      t.mock.timers.tick(5_000);
      assert.ok(tracker.snapshot().recent, 'a sample survives the first window boundary');
      t.mock.timers.tick(5_000);
      assert.equal(tracker.snapshot().recent, null);
      assert.equal(tracker.snapshot().maxMs, first.maxMs);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.ok(tracker.snapshot().recent);
      tracker.reset();
      assert.equal(tracker.snapshot().recent, null);
      assert.equal(tracker.snapshot().maxMs, 0);
    } finally {
      tracker.stop();
    }
  });

  it('guards EventLoopDelayTracker rotation callback against stop() and restart races', async () => {
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const captured: Array<{ cb: () => void; handle: NodeJS.Timeout; closed: boolean; cleared: boolean }> = [];

    globalThis.setInterval = ((cb: () => void) => {
      const entry = {
        cb,
        closed: false,
        cleared: false,
        handle: null as unknown as NodeJS.Timeout,
      };
      entry.handle = {
        unref() { return entry.handle; },
        close() { entry.closed = true; return entry.handle; },
      } as unknown as NodeJS.Timeout;
      captured.push(entry);
      return entry.handle;
    }) as typeof setInterval;

    globalThis.clearInterval = ((handle?: NodeJS.Timeout) => {
      const match = captured.find((c) => c.handle === handle);
      if (match) match.cleared = true;
    }) as typeof clearInterval;

    const tracker = new EventLoopDelayTracker({ resolutionMs: 2 });
    try {
      // 1. Stale rotation callback firing after stop() must not throw TypeError on empty recent[].
      tracker.start();
      assert.equal(captured.length, 1);
      const first = captured[0]!;
      tracker.stop();
      assert.equal(first.cleared, true);
      assert.equal(first.closed, true);

      first.cleared = false;
      first.closed = false;
      assert.doesNotThrow(() => first.cb());
      assert.equal(tracker.enabled, false);
      assert.equal(tracker.snapshot().recent, null);
      assert.equal(first.cleared, true);
      assert.equal(first.closed, true);

      // 2. Stale callback from first start() firing after restart must not disturb the new session.
      tracker.start();
      assert.equal(captured.length, 2);
      const second = captured[1]!;
      await new Promise((resolve) => setTimeout(resolve, 25));
      const beforeStale = tracker.snapshot().recent;
      assert.ok(beforeStale && beforeStale.maxMs > 0);

      first.cleared = false;
      assert.doesNotThrow(() => first.cb());
      assert.equal(first.cleared, true);
      assert.equal(second.cleared, false);
      assert.ok(tracker.snapshot().recent, 'stale callback must not retire active session window');

      // Active callback still rotates normally (two ticks retire old window).
      assert.doesNotThrow(() => second.cb());
      assert.ok(tracker.snapshot().recent);
      assert.doesNotThrow(() => second.cb());
      assert.equal(tracker.snapshot().recent, null);
    } finally {
      tracker.stop();
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
    }
  });

  it('bounds distinct keys in KeyedLatencyTracker with _other overflow, sanitizes tracker options, and monitors EventLoopDelayTracker', async () => {
    const tracker = new KeyedLatencyTracker({ maxKeys: 3 });
    tracker.record('/api/fast', 4);
    tracker.record('/api/fast', 6);
    tracker.record('/api/medium', 45);
    tracker.record('/api/slow', 250);
    tracker.record('/api/overflow-1', 120);
    tracker.record('/api/overflow-2', 400);
    tracker.record('/api/overflow-3', 800);

    const snap = tracker.snapshot(3);
    assert.equal(snap.global.count, 7);
    assert.equal(snap.totalKeys, 4);
    assert.equal(snap.overflowCount, 3);
    assert.equal(snap.top.length, 3);
    assert.deepEqual(snap.top.map((e) => e.key), ['_other', '/api/slow', '/api/medium']);
    assert.equal(snap.top[0]!.count, 3);
    assert.equal(snap.top[0]!.maxMs, 800);
    assert.equal(tracker.snapshot(10).top[3]!.key, '/api/fast');

    const el = new EventLoopDelayTracker({ resolutionMs: 20 });
    const before = el.snapshot();
    assert.equal(before.enabled, false);
    assert.equal(before.resolutionMs, 20);
    for (const val of [before.p50Ms, before.p95Ms, before.p99Ms, before.maxMs, before.meanMs, before.exceeds]) {
      assert.equal(Number.isFinite(val), true);
      assert.equal(val, 0);
    }

    el.start();
    el.start();
    assert.equal(el.enabled, true);
    await new Promise((resolve) => setTimeout(resolve, 45));
    const during = el.snapshot();
    assert.equal(during.enabled, true);
    for (const val of [during.p50Ms, during.p95Ms, during.p99Ms, during.maxMs, during.meanMs, during.exceeds]) {
      assert.equal(Number.isFinite(val), true);
      assert.ok(val >= 0);
    }
    el.stop();
    el.stop();
    assert.equal(el.enabled, false);
    assert.equal(Number.isFinite(el.snapshot().p99Ms), true);

    assert.equal(DEFAULT_KEYED_LATENCY_TOP_N, 32);
    const elNan = new EventLoopDelayTracker({ resolutionMs: Number.NaN });
    assert.equal(elNan.resolutionMs, DEFAULT_EVENT_LOOP_RESOLUTION_MS);
    elNan.start();
    assert.equal(elNan.enabled, true);
    elNan.stop();
    assert.equal(new EventLoopDelayTracker({ resolutionMs: Number.POSITIVE_INFINITY }).resolutionMs, DEFAULT_EVENT_LOOP_RESOLUTION_MS);
    assert.equal(new EventLoopDelayTracker({ resolutionMs: -10 }).resolutionMs, 1);
    assert.equal(new EventLoopDelayTracker({ resolutionMs: 1e12 }).resolutionMs, 2_147_483_647);

    assert.equal(new KeyedLatencyTracker({ maxKeys: Number.NaN }).maxKeys, DEFAULT_KEYED_LATENCY_MAX_KEYS);
    assert.equal(new KeyedLatencyTracker({ maxKeys: Number.POSITIVE_INFINITY }).maxKeys, DEFAULT_KEYED_LATENCY_MAX_KEYS);
    assert.equal(new KeyedLatencyTracker({ maxKeys: 0 }).maxKeys, 1);

    const kt = new KeyedLatencyTracker();
    for (let i = 1; i <= 40; i += 1) kt.record(`/api/route-${String(i).padStart(2, '0')}`, i);
    assert.equal(kt.snapshot().top.length, 32);
    assert.equal(kt.snapshot(Number.NaN).top.length, 32);
    assert.equal(kt.snapshot(Number.POSITIVE_INFINITY).top.length, 32);
    assert.equal(kt.snapshot(0).top.length, 1);
  });

  it('builds <=30-line deterministic Pull summary with regression detection and guards malformed/newline inputs', () => {
    const mkTracker = (samples: Array<[string, number[]]>) => {
      const t = new KeyedLatencyTracker();
      for (const [k, vals] of samples) for (const v of vals) t.record(k, v);
      return t.snapshot(10);
    };

    const baselineDiag = {
      ok: true,
      ts: Date.UTC(2026, 11, 11, 0, 0, 0),
      gateway: {
        latency: mkTracker([
          ['/api/issues', [8, 9, 10, 12, 15]],
          ['/api/bootstrap', [5, 6, 7, 8, 9]],
          ['/api/agents', [3, 4, 5, 6, 7]],
          ['/api/feed', [4, 5, 6, 7, 8]],
          ['/api/notes', [2, 3, 4, 5, 6]],
          ['/api/timers', [2, 2, 3, 3, 4]],
        ]),
        eventLoopDelay: { enabled: true, resolutionMs: 20, p50Ms: 1, p95Ms: 4, p99Ms: 8, maxMs: 12, meanMs: 1.5, exceeds: 0 },
      },
      kernel: {
        available: true,
        metrics: {
          rpcLatency: mkTracker([
            ['issue.get', [2, 3, 4, 5, 6]],
            ['actor.list', [1, 2, 2, 3, 4]],
            ['boundary.commit', [8, 9, 10, 11, 12]],
          ]),
          eventLoopDelay: { enabled: true, resolutionMs: 20, p50Ms: 0.5, p95Ms: 2, p99Ms: 5, maxMs: 7, meanMs: 0.8, exceeds: 0 },
        },
      },
    };

    const currentDiag = {
      ok: true,
      ts: Date.UTC(2026, 11, 12, 0, 0, 0),
      gateway: {
        latency: mkTracker([
          ['/api/issues', [60, 80, 120, 220, 420]],
          ['/api/bootstrap', [5, 6, 7, 8, 9]],
          ['/api/agents', [30, 40, 55, 80, 95]],
          ['/api/feed', [4, 5, 6, 7, 8]],
          ['/api/notes', [2, 3, 4, 5, 6]],
          ['/api/timers', [2, 2, 3, 3, 4]],
        ]),
        eventLoopDelay: { enabled: true, resolutionMs: 20, p50Ms: 2, p95Ms: 14.5, p99Ms: 28.2, maxMs: 41, meanMs: 3.1, exceeds: 1 },
      },
      kernel: {
        available: true,
        metrics: {
          rpcLatency: mkTracker([
            ['issue.get', [2, 3, 4, 5, 6]],
            ['actor.list', [1, 2, 2, 3, 4]],
            ['boundary.commit', [40, 60, 90, 140, 250]],
          ]),
          eventLoopDelay: { enabled: true, resolutionMs: 20, p50Ms: 1, p95Ms: 6.2, p99Ms: 11.4, maxMs: 19, meanMs: 1.4, exceeds: 0 },
        },
      },
    };

    const summaryNoBaseline = buildObservabilityPullSummary(currentDiag);
    assert.ok(summaryNoBaseline.split('\n').length <= 30);
    assert.match(summaryNoBaseline, /gateway \/api\/\*:/);
    assert.match(summaryNoBaseline, /buckets\(<=10\/<=50\/<=100\/<=300\/<=1s\/<=5s\/>5s\):/);
    assert.match(summaryNoBaseline, /eventloop: p95=14\.5ms p99=28\.2ms max=41ms/);
    assert.match(summaryNoBaseline, /kernel rpc:/);
    assert.match(summaryNoBaseline, /eventloop: p95=6\.2ms p99=11\.4ms max=19ms/);
    assert.match(summaryNoBaseline, /top-5 slow routes\/ops:/);
    assert.match(summaryNoBaseline, /\[gw\] \/api\/issues/);
    assert.doesNotMatch(summaryNoBaseline, /top-5 regressions/);

    const summaryWithBaseline = buildObservabilityPullSummary(currentDiag, baselineDiag);
    assert.ok(summaryWithBaseline.split('\n').length <= 30);
    assert.match(summaryWithBaseline, /top-5 regressions \(vs baseline\):/);
    assert.match(summaryWithBaseline, /\[gw\] \/api\/issues[^\n]*\(\+\d+\.\d+%\)[^\n]*REGRESSION/);
    assert.match(summaryWithBaseline, /\[kernel\] boundary\.commit[^\n]*\(\+\d+\.\d+%\)[^\n]*REGRESSION/);
    assert.equal(buildObservabilityPullSummary(currentDiag, baselineDiag), summaryWithBaseline);

    const validBuckets = { '<=10ms': 2, '<=50ms': 1, '<=100ms': 0, '<=300ms': 0, '<=1s': 0, '<=5s': 0, '>5s': 0 };
    const outOfRangeSummary = buildObservabilityPullSummary(
      {
        ts: 1e20,
        gateway: {
          latency: {
            global: { count: 3, sumMs: 30, meanMs: 10, maxMs: 25, p50: 8, p95: 20, p99: 25, buckets: validBuckets },
            totalKeys: 1,
            overflowCount: 0,
            top: [null, 42, { key: '/api/missing-fields', count: 2, buckets: validBuckets }],
          },
          eventLoopDelay: { enabled: true, resolutionMs: 20, p50Ms: 1, p95Ms: 4, p99Ms: 9, maxMs: 12, meanMs: 2 },
        },
        kernel: {
          metrics: {
            rpcLatency: { global: { count: 2, buckets: validBuckets }, top: [null] },
            eventLoopDelay: { p95Ms: Number.NaN, p99Ms: 5, maxMs: 8, exceeds: 0 },
          },
        },
      },
      {
        ts: -1e20,
        gateway: {
          latency: {
            global: { count: 3, sumMs: 30, meanMs: 10, maxMs: 25, p50: 8, p95: 20, p99: 25, buckets: validBuckets },
            totalKeys: 1,
            overflowCount: 0,
            top: [null],
          },
        },
      },
    );
    assert.match(outOfRangeSummary, /Observability Pull Summary \(unknown\)/);
    assert.match(outOfRangeSummary, /eventloop: unavailable/);
    assert.match(outOfRangeSummary, /kernel rpc: unavailable/);
    assert.doesNotMatch(outOfRangeSummary, /undefined/);
    assert.doesNotMatch(outOfRangeSummary, /NaN/);
    assert.ok(outOfRangeSummary.split('\n').length <= 30);

    const newlineTop = Array.from({ length: 6 }, (_, i) => ({
      key: `/api/route-${i}\nINJECTED-LINE-A\r\nINJECTED-LINE-B\nINJECTED-LINE-C\n${'x'.repeat(100)}`,
      count: 5,
      sumMs: 500,
      meanMs: 100,
      maxMs: 200 + i * 10,
      p50: 80,
      p95: 150 + i * 10,
      p99: 190 + i * 10,
      buckets: validBuckets,
    }));
    const baselineNewlineTop = newlineTop.map((e) => ({ ...e, p95: 10, p99: 15, maxMs: 20 }));
    const nlSummary = buildObservabilityPullSummary(
      {
        ts: Date.UTC(2026, 11, 12, 0, 0, 0),
        gateway: {
          latency: {
            global: { count: 30, sumMs: 3000, meanMs: 100, maxMs: 250, p50: 80, p95: 200, p99: 240, buckets: validBuckets },
            totalKeys: 6,
            overflowCount: 0,
            top: newlineTop,
          },
          eventLoopDelay: { enabled: true, resolutionMs: 20, p50Ms: 1, p95Ms: 2, p99Ms: 3, maxMs: 5, meanMs: 1, exceeds: 0 },
        },
        kernel: {
          metrics: {
            rpcLatency: {
              global: { count: 30, sumMs: 3000, meanMs: 100, maxMs: 250, p50: 80, p95: 200, p99: 240, buckets: validBuckets },
              totalKeys: 6,
              overflowCount: 0,
              top: newlineTop,
            },
            eventLoopDelay: { enabled: true, resolutionMs: 20, p50Ms: 1, p95Ms: 2, p99Ms: 3, maxMs: 5, meanMs: 1, exceeds: 0 },
          },
        },
      },
      {
        ts: Date.UTC(2026, 11, 11, 0, 0, 0),
        gateway: {
          latency: {
            global: { count: 30, sumMs: 300, meanMs: 10, maxMs: 20, p50: 8, p95: 10, p99: 15, buckets: validBuckets },
            totalKeys: 6,
            overflowCount: 0,
            top: baselineNewlineTop,
          },
        },
      },
    );
    const nlLines = nlSummary.split('\n');
    assert.ok(nlLines.length <= 30, `expected <=30 lines with newline keys, got ${nlLines.length}`);
    assert.doesNotMatch(nlSummary, /\r/);
    assert.ok(nlLines.some((l) => l.includes('/api/route-5 INJECTED-LINE-A INJECTED-LINE-B')));
  });

  it('normalizes dynamic /api/* routes in classifyGatewayRoute and parses LEAF_GATEWAY_SLOW_REQ_MS safely', () => {
    const cases: Array<[string, string]> = [
      ['/api/notes/note-123', '/api/notes/:id'],
      ['/api/notes/folder/sub-456', '/api/notes/:id'],
      ['/api/notes', '/api/notes'],
      ['/api/memory/mem-abc', '/api/memory/mem-abc'],
      ['/api/memory/mem-abc/drop', '/api/memory/mem-abc/drop'],
      ['/api/timers/wait-99/cancel', '/api/timers/:id/cancel'],
      ['/api/timers', '/api/timers'],
      ['/api/usage/proj-alpha', '/api/usage/proj-alpha'],
      ['/api/replies/r-1/seen', '/api/replies/r-1/seen'],
      ['/api/files/f-1', '/api/files/:id'],
      ['/api/files/msg-1/0', '/api/files/msg-1/0'],
      ['/api/images/blob-1', '/api/images/:blob'],
      ['/api/webhooks/feishu', '/api/webhooks/:channel'],
      ['/api/issues/owner-rail', '/api/issues/owner-rail'],
      ['/api/agents/a1', '/api/agents/:id'],
      ['/api/agents/a1/rounds', '/api/agents/:id/rounds'],
      ['/api/agents/a1/interrupt', '/api/agents/:id/interrupt'],
      ['/api/agents/a1/stop', '/api/agents/:id/stop'],
      ['/api/actors/a1/resume', '/api/actors/:id/resume'],
      ['/api/deliverables/doc/1', '/api/deliverables/:actor/:id'],
      ['/api/deliverables/doc/1/page', '/api/deliverables/:actor/:id/page'],
      ['/api/deliverables/doc/1/raw', '/api/deliverables/:actor/:id/raw'],
      ['/api/deliverables/doc/1/page/reply', '/api/deliverables/:actor/:id/page/reply'],
      ['/api/deliverables/doc/1/page/state', '/api/deliverables/:actor/:id/page/state'],
      ['/api/deliverables/doc/1/page/cap/asset.js', '/api/deliverables/:actor/:id/page/:asset'],
    ];
    for (const [input, expected] of cases) {
      assert.equal(classifyGatewayRoute(input).route, expected);
    }

    assert.equal(resolveSlowThresholdMs(undefined, { LEAF_GATEWAY_SLOW_REQ_MS: '' }), DEFAULT_SLOW_REQUEST_MS);
    assert.equal(resolveSlowThresholdMs(undefined, { LEAF_GATEWAY_SLOW_REQ_MS: '   \t\n ' }), DEFAULT_SLOW_REQUEST_MS);
    assert.equal(resolveSlowThresholdMs(undefined, { LEAF_GATEWAY_SLOW_REQ_MS: '0' }), 0);
    assert.equal(resolveSlowThresholdMs(undefined, { LEAF_GATEWAY_SLOW_REQ_MS: ' 450 ' }), 450);
  });

  it('handles immediate EOF, split UTF-8 chunks, non-object JSON, and //./pipe/ paths in IPC diagnostics probes', async (t) => {
    const pipeRes = await probeExecdDiagnostics({ socketPath: '//./pipe/leaf-obs-nonexistent-pipe', timeoutMs: 300 });
    assert.equal(pipeRes.configured, true);
    assert.equal(pipeRes.available, false);
    assert.notEqual(pipeRes.error, 'socket_not_found', '//./pipe/ must be recognized as a Windows named pipe');

    await t.test('POSIX UDS EOF, split UTF-8 chunks, and non-object JSON handling', async (st) => {
      if (process.platform === 'win32') {
        st.skip('[PLATFORM_ONLY] POSIX Unix domain socket observability checks require POSIX');
        return;
      }
      const dir = mkTempDir('leaf-obs-ipc-');
      try {
        const eofSock = path.join(dir, 'eof.sock');
        const eofServer = net.createServer((socket) => {
          socket.resume();
          socket.end();
        });
        await new Promise<void>((resolve) => eofServer.listen(eofSock, resolve));
        try {
          const t0 = Date.now();
          const diag = await queryKernelDiagnostics(eofSock, 3_000);
          assert.equal(diag.available, false);
          assert.equal(diag.error, 'ipc_eof_before_response');
          assert.ok(Date.now() - t0 < 1_500, 'EOF must fail fast without waiting for timeout');
        } finally {
          await new Promise<void>((resolve) => eofServer.close(() => resolve()));
        }

        const nullSock = path.join(dir, 'null.sock');
        const nullServer = net.createServer((socket) => {
          socket.once('data', () => socket.end('null\n'));
        });
        await new Promise<void>((resolve) => nullServer.listen(nullSock, resolve));
        try {
          const kernelDiag = await queryKernelDiagnostics(nullSock, 1_000);
          assert.equal(kernelDiag.available, false);
          assert.equal(kernelDiag.error, 'invalid_json_object');

          const execdDiag = await probeExecdDiagnostics({ socketPath: nullSock, timeoutMs: 1_000 });
          assert.equal(execdDiag.available, false);
          assert.equal(execdDiag.error, 'invalid_json_object');
        } finally {
          await new Promise<void>((resolve) => nullServer.close(() => resolve()));
        }

        const utf8Sock = path.join(dir, 'utf8.sock');
        const payloadBuf = Buffer.from(
          `${JSON.stringify({ ok: true, data: { label: '你好世界🚀Leaf', requestsHandled: 7 } })}\n`,
          'utf8',
        );
        const splitAt = payloadBuf.indexOf(Buffer.from('你', 'utf8')) + 1;
        const utf8Server = net.createServer((socket) => {
          socket.once('data', () => {
            socket.write(payloadBuf.subarray(0, splitAt));
            setTimeout(() => socket.end(payloadBuf.subarray(splitAt)), 10);
          });
        });
        await new Promise<void>((resolve) => utf8Server.listen(utf8Sock, resolve));
        try {
          const diag = await queryKernelDiagnostics(utf8Sock, 1_000);
          assert.equal(diag.available, true);
          assert.equal(diag.metrics?.label, '你好世界🚀Leaf');
        } finally {
          await new Promise<void>((resolve) => utf8Server.close(() => resolve()));
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('forwards Execd ping memory, eventLoopDelay, activeBackgroundTasks, and activeSandboxCount and reads live Runner diagnostics', async () => {
    const dir = mkTempDir('leaf-obs-parity-');
    const runDir = path.join(dir, 'run');
    fs.mkdirSync(runDir, { recursive: true });
    const execdSock = path.join(runDir, 'execd.sock');
    const kernelSock = path.join(runDir, 'kernel.sock');

    // Write 1 live runner diagnostics sidecar + 1 stale dead PID sidecar (must be ignored fail-closed)
    fs.writeFileSync(
      path.join(runDir, 'runner-diag-live.json'),
      JSON.stringify({
        version: 1,
        runnerId: 'runner-1',
        pid: process.pid,
        updatedAt: Date.now(),
        memory: { rssBytes: 128 * 1024 * 1024, heapUsedBytes: 42 * 1024 * 1024, heapTotalBytes: 64 * 1024 * 1024 },
        eventLoopDelay: { enabled: true, resolutionMs: 20, p50Ms: 1.5, p95Ms: 4.2, p99Ms: 7.1, maxMs: 12.3, meanMs: 2.0, exceeds: 0, recent: { p95Ms: 4.0, maxMs: 9.0 } },
        activeWarmSessions: 3,
      }),
    );
    fs.writeFileSync(
      path.join(runDir, 'runner-diag-dead.json'),
      JSON.stringify({
        version: 1,
        runnerId: 'runner-dead',
        pid: 99999999,
        updatedAt: Date.now(),
        memory: { rssBytes: 1024, heapUsedBytes: 512 },
        eventLoopDelay: { enabled: true, resolutionMs: 20, p50Ms: 0, p95Ms: 99, p99Ms: 99, maxMs: 99, meanMs: 0, exceeds: 1, recent: null },
        activeWarmSessions: 99,
      }),
    );

    const execdServer = net.createServer((socket) => {
      socket.once('data', (chunk) => {
        const req = JSON.parse(chunk.toString('utf8').trim()) as { id: string; method?: string };
        if (req.method === 'ping') {
          socket.end(
            `${JSON.stringify({
              id: req.id,
              ok: true,
              result: {
                ok: true,
                pid: 4321,
                uid: 1000,
                gid: 1000,
                uptimeMs: 9876,
                memory: { rssBytes: 64 * 1024 * 1024, heapUsedBytes: 24 * 1024 * 1024, heapTotalBytes: 48 * 1024 * 1024 },
                eventLoopDelay: { enabled: true, resolutionMs: 20, p50Ms: 1.0, p95Ms: 3.5, p99Ms: 6.2, maxMs: 8.4, meanMs: 1.2, exceeds: 0, recent: { p95Ms: 3.1, maxMs: 5.0 } },
                activeBackgroundTasks: { active: 2, max: 32 },
                activeSandboxCount: 5,
              },
            })}\n`,
          );
        }
      });
    });

    await new Promise<void>((resolve) => execdServer.listen(execdSock, resolve));
    try {
      const runners = readLocalRunnerDiagnostics(dir);
      assert.equal(runners.length, 1);
      assert.equal(runners[0]!.runnerId, 'runner-1');
      assert.equal(runners[0]!.pid, process.pid);
      assert.equal(runners[0]!.activeWarmSessions, 3);

      const gwDiag = await collectGatewayDiagnostics({
        storeKey: {},
        startedAt: Date.now() - 5000,
        socketPath: kernelSock,
        cacheStats: { entries: 0, syncFrameEntries: 0, syncSubscribers: 0, feedSubscribers: 0 },
        env: { LEAF_DATA_DIR: dir, LEAF_EXECD_SOCK: execdSock },
      });

      assert.equal(gwDiag.execd.available, true);
      assert.equal(gwDiag.execd.ping?.memory?.rssBytes, 64 * 1024 * 1024);
      assert.equal(gwDiag.execd.ping?.memory?.heapUsedBytes, 24 * 1024 * 1024);
      assert.equal(gwDiag.execd.ping?.eventLoopDelay?.p95Ms, 3.5);
      assert.deepEqual(gwDiag.execd.ping?.activeBackgroundTasks, { active: 2, max: 32 });
      assert.equal(gwDiag.execd.ping?.activeSandboxCount, 5);

      assert.equal(gwDiag.runner.pid, process.pid);
      assert.equal(gwDiag.runner.memory?.rssBytes, 128 * 1024 * 1024);
      assert.equal(gwDiag.runner.memory?.heapUsedBytes, 42 * 1024 * 1024);
      assert.equal(gwDiag.runner.eventLoopDelay?.p95Ms, 4.2);
      assert.equal(gwDiag.runner.activeWarmSessions, 3);

      const summary = formatDiagnosticsSummary({
        ts: Date.now(),
        kernel: { available: false, socketPath: kernelSock, latencyMs: 1, metrics: null, nodes: [], error: 'socket_not_found' },
        gateway: { available: true, url: 'http://127.0.0.1:3140', latencyMs: 2, data: gwDiag },
        execd: gwDiag.execd,
      });
      assert.match(summary, /runner: pid=\d+ rss=128\.0MiB heap=42\.0MiB warmSessions=3 el\(p95=4\.2ms, max=12\.3ms\)/);
      assert.match(summary, /execd: OK .* rss=64\.0MiB heap=24\.0MiB bg=2\/32 sandboxes=5 el\(p95=3\.5ms, max=8\.4ms\)/);
    } finally {
      await new Promise<void>((resolve) => execdServer.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates default EventLoopDelayTracker instances onto one shared sampler and detects stalls when active', async () => {
    const baseline = getSharedEventLoopSamplerSubscriberCount();
    const t1 = new EventLoopDelayTracker({ lagThresholdMs: 30 });
    const t2 = new EventLoopDelayTracker({ lagThresholdMs: 30 });
    const t3 = new EventLoopDelayTracker({ lagThresholdMs: 30 });
    const explicit = new EventLoopDelayTracker({ resolutionMs: 10, lagThresholdMs: 30 });
    try {
      t1.start();
      t2.start();
      t3.start();
      explicit.start();
      assert.equal(getSharedEventLoopSamplerSubscriberCount(), baseline + 3);

      markEventLoopActive();
      await new Promise((r) => setTimeout(r, 35));
      const stallStart = performance.now();
      while (performance.now() - stallStart < 55) {
        // Intentional synchronous stall to verify shared high-res sampling accuracy.
      }
      await new Promise((r) => setTimeout(r, 45));

      for (const tracker of [t1, t2, t3]) {
        const snap = tracker.snapshot();
        assert.equal(snap.enabled, true);
        assert.equal(snap.resolutionMs, DEFAULT_EVENT_LOOP_RESOLUTION_MS);
        assert.ok(snap.maxMs >= 25, `expected shared tracker to capture stall, got maxMs=${snap.maxMs}`);
        assert.ok(snap.p50Ms <= snap.p95Ms && snap.p95Ms <= snap.p99Ms && snap.p99Ms <= snap.maxMs);
        assert.ok(snap.exceeds >= 1, `expected shared tracker exceeds >= 1, got ${snap.exceeds}`);
        assert.ok(snap.recent && snap.recent.maxMs >= 25);
      }

      t1.stop();
      assert.equal(getSharedEventLoopSamplerSubscriberCount(), baseline + 2);
      t2.stop();
      t3.stop();
      assert.equal(getSharedEventLoopSamplerSubscriberCount(), baseline);
    } finally {
      t1.stop();
      t2.stop();
      t3.stop();
      explicit.stop();
    }
  });
});
