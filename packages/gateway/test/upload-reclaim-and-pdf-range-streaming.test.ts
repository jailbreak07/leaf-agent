import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it, mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { KernelServer, openKernelDb } from '../../kernel/src/index.ts';
import type { RegisteredNodeState, TurnLeaseRecord } from '../../node/src/index.ts';
import { ImStateStore } from '../src/adapters/im-state-store.ts';
import { GatewayAuth } from '../src/auth.ts';
import { loadGatewayConfig } from '../src/config.ts';
import { computeDeliverableCap, inspectDeliverableMeta, readDeliverableFileView } from '../src/deliverables.ts';
import { openDeliverableRawStream } from '../src/deliverables/readers.ts';
import { DELIVERABLE_RAW_MAX_BYTES } from '../src/deliverables/types.ts';
import { GatewayNodeTurnDispatcher, type NodeTurnDispatchBridge } from '../../node/src/index.ts';
import { GatewayRoStore } from '../src/ro-store.ts';
import type { RouteContext } from '../src/routes/context.ts';
import {
  clearDeliverablePageState,
  resolveDeliverablePageStateEpoch,
  resolveDeliverablePageStatePath,
} from '../src/routes/deliverables-page.ts';
import { DELIVERABLE_PDF_INLINE_CSP } from '../src/routes/deliverables.ts';
import { handleSyncAndSse } from '../src/routes/sync-and-sse.ts';
import {
  getUploadsUsedBytes,
  invalidateUploadUsageCache,
  withUploadQuota,
} from '../src/routes/upload-quota.ts';
import {
  reclaimAttachmentsDir,
  resetAttachmentsCleanupCooldownForTests,
  scheduleAttachmentsCleanupIfDue,
} from '../src/routes/uploads.ts';
import { NodeTurnResultStoreDb } from '../../node/src/index.ts';
import { GatewayServer } from '../src/server.ts';
import { FakeSseResponse, fetchJson } from './helpers/http.ts';

function rawHttpGet(
  urlStr: string,
  opts: { method?: 'GET' | 'HEAD'; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method: opts.method ?? 'GET',
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function makeRouteCtx(store: GatewayRoStore, dbPath: string): RouteContext {
  const config = loadGatewayConfig({
    stateDbPath: dbPath,
    tracesDir: path.join(path.dirname(dbPath), 'traces'),
    socketPath: path.join(path.dirname(dbPath), 'kernel.sock'),
    host: '127.0.0.1',
    port: 0,
    ssePollMs: 25,
    sseHeartbeatMs: 60_000,
  });
  return {
    config,
    store,
    bridge: {} as RouteContext['bridge'],
    auth: new GatewayAuth(config),
    adapters: {} as RouteContext['adapters'],
    startedAt: Date.now(),
    settingsOverlay: new Map(),
    activeSseCloseFns: new Set(),
  };
}

describe('Gateway: F-05 upload orphan reclaim, F-06 PDF Range/If-Range, F-07 SSE active compaction/gap reset, F-01 epoch isolation', () => {
  it('F-05: reclaim() evicts aged .tmp staging files and half-written orphan uploads (missing .meta.json) before valid uploads while preserving fresh in-flight .tmp and non-upload files', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'i5214-upload-reclaim-'));
    t.after(async () => {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    });
    const uploadsDir = path.join(tmpDir, 'uploads');
    const filesDir = path.join(uploadsDir, 'files');
    const imagesDir = path.join(uploadsDir, 'images');
    fs.mkdirSync(filesDir, { recursive: true });
    fs.mkdirSync(imagesDir, { recursive: true });

    const extensions = new Set(['.pdf', '.png', '.txt']);
    const agedTime = new Date(Date.now() - 20 * 60_000); // 20 min old (> 10 min activeGraceMs)
    const recentValidTime = new Date(Date.now() - 15 * 60_000); // 15 min old (Tier 2 LRU)

    // 1. Aged .tmp staging files under root, files/, and images/
    const rootTmp = path.join(uploadsDir, '.tmp-crash-root');
    const fileTmp = path.join(filesDir, 'partial-upload.tmp');
    const imageTmp = path.join(imagesDir, '.tmp_stream_aborted');
    for (const p of [rootTmp, fileTmp, imageTmp]) {
      fs.writeFileSync(p, Buffer.alloc(1_000, 0xaa));
      fs.utimesSync(p, agedTime, agedTime);
    }

    // 2. Fresh in-flight .tmp file (mtime = now) — MUST NOT be deleted
    const freshTmp = path.join(filesDir, '.tmp-inflight-now');
    fs.writeFileSync(freshTmp, Buffer.alloc(500, 0xbb));

    // 3. Aged half-written FILE_ID orphan missing .meta.json + aged IMAGE_ID orphan .meta.json missing data file
    const orphanFileId = '11111111-1111-4111-8111-111111111111';
    const orphanFileData = path.join(filesDir, `${orphanFileId}.pdf`);
    fs.writeFileSync(orphanFileData, Buffer.alloc(2_000, 0xcc));
    fs.utimesSync(orphanFileData, agedTime, agedTime);

    const orphanImageId = 'a'.repeat(64);
    const orphanImageMeta = path.join(imagesDir, `${orphanImageId}.meta.json`);
    fs.writeFileSync(orphanImageMeta, JSON.stringify({ id: orphanImageId, mime: 'image/png', size: 1024 }));
    fs.utimesSync(orphanImageMeta, agedTime, agedTime);

    // 4. Non-upload file (63 'c's instead of 64 hex chars, guard) — MUST NOT be touched
    const nonUploadPath = path.join(filesDir, `im-${'c'.repeat(63)}.pdf`);
    fs.writeFileSync(nonUploadPath, Buffer.alloc(200, 0xdd));
    fs.utimesSync(nonUploadPath, agedTime, agedTime);

    // 5. Valid complete upload pair (15 min old, younger than 30d retention -> Tier 2 LRU)
    const validFileId = '22222222-2222-4222-8222-222222222222';
    const validData = path.join(filesDir, `${validFileId}.txt`);
    const validMeta = path.join(filesDir, `${validFileId}.meta.json`);
    fs.writeFileSync(validData, Buffer.alloc(1_500, 0xee));
    fs.writeFileSync(validMeta, JSON.stringify({ id: validFileId, name: 'keep.txt', mime: 'text/plain', size: 1500, ext: '.txt' }));
    fs.utimesSync(validData, recentValidTime, recentValidTime);
    fs.utimesSync(validMeta, recentValidTime, recentValidTime);

    invalidateUploadUsageCache(uploadsDir);
    const initialUsed = await getUploadsUsedBytes(uploadsDir);
    assert.ok(initialUsed >= 1_000 * 3 + 500 + 2_000 + 200 + 1_500);

    // Set quota so ALL 5 Tier 0 orphans (~5,060 bytes) must be reclaimed to admit a 2,000-byte upload WITHOUT evicting validFileId!
    const validAndProtectedBytes =
      500 + 200 + fs.statSync(validData).size + fs.statSync(validMeta).size;
    const quotaBytes = validAndProtectedBytes + 2_010;
    const newId = '33333333-3333-4333-8333-333333333333';
    const admitRes = await withUploadQuota(
      uploadsDir,
      quotaBytes,
      newId,
      extensions,
      async () => 2_000,
      async () => {
        fs.writeFileSync(path.join(filesDir, `${newId}.txt`), Buffer.alloc(2_000, 0x11));
        return 0;
      },
    );
    assert.equal(admitRes, null, 'admission must succeed once Tier 0 orphans and .tmp files are reclaimed');

    // Tier 0 orphans & aged .tmp files must be gone
    for (const removed of [rootTmp, fileTmp, imageTmp, orphanFileData, orphanImageMeta]) {
      assert.equal(fs.existsSync(removed), false, `expected orphan ${path.basename(removed)} to be reclaimed`);
    }
    // Fresh .tmp, non-upload file, and valid complete upload must all survive!
    assert.equal(fs.existsSync(freshTmp), true, 'fresh in-flight .tmp must be preserved');
    assert.equal(fs.existsSync(nonUploadPath), true, 'non-upload filename must be preserved');
    assert.equal(fs.existsSync(validData), true, 'Tier 0 orphans must evict before Tier 2 valid uploads');
    assert.equal(fs.existsSync(validMeta), true);
  });

  it('upload quota preserves a referenced file pair even after its LRU grace window', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'upload-reference-quota-'));
    t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }));
    const uploadsDir = path.join(tmpDir, 'uploads');
    const filesDir = path.join(uploadsDir, 'files');
    await fsp.mkdir(filesDir, { recursive: true });
    const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const data = path.join(filesDir, `${id}.pdf`);
    const meta = path.join(filesDir, `${id}.meta.json`);
    await fsp.writeFile(data, Buffer.alloc(800));
    await fsp.writeFile(meta, JSON.stringify({ id, createdAt: Date.now() - 2 * 60 * 60_000 }));
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    await fsp.utimes(data, old, old);
    await fsp.utimes(meta, old, old);
    const existingBytes = (await fsp.stat(data)).size + (await fsp.stat(meta)).size;

    let writes = 0;
    const result = await withUploadQuota(
      uploadsDir,
      existingBytes,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      new Set(['.pdf']),
      async () => 1,
      async () => {
        writes += 1;
        return 0;
      },
      { referenceVerifier: (candidate) => candidate === id },
    );
    assert.equal(result, existingBytes);
    assert.equal(writes, 0);
    assert.equal(fs.existsSync(data), true);
    assert.equal(fs.existsSync(meta), true);
  });

  it('F-06: PDF (<=16 MiB and >16 MiB) streams with Range/206 + inline disposition + zero sync readFileSync, and oversized binaries support strong ETag If-Range resumption', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'i5214-pdf-range-'));
    const workDir = path.join(tmpDir, 'work');
    const delivDir = path.join(workDir, 'deliverables', 'I5214');
    fs.mkdirSync(delivDir, { recursive: true });

    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'k.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');
    const sessionSecret = 'i5214-test-session-secret-0123456789abcdef';

    const kdb = openKernelDb(dbPath);
    const ksrv = new KernelServer(kdb, { socketPath });
    await ksrv.start();
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      settingsPath,
      sessionSecret,
      workFileRoots: [workDir],
    });
    const started = await gw.start();
    t.after(async () => {
      await gw.close();
      await ksrv.close();
      kdb.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    const indexHtml = path.join(delivDir, 'index.html');
    const smallPdf = path.join(delivDir, 'small.pdf');
    const hugePdf = path.join(delivDir, 'oversized.pdf');
    const hugeBin = path.join(delivDir, 'bundle.AppImage');

    fs.writeFileSync(indexHtml, '<!doctype html><html><body><embed src="small.pdf"><embed src="oversized.pdf"></body></html>', 'utf8');
    const smallPdfPayload = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8');
    fs.writeFileSync(smallPdf, smallPdfPayload);

    // Create >16 MiB sparse PDF and >16 MiB sparse binary
    const hugePdfSize = DELIVERABLE_RAW_MAX_BYTES + 65_536;
    for (const [p, header, trailer] of [
      [hugePdf, Buffer.from('%PDF-1.7\n%oversized-stream\n', 'utf8'), Buffer.from('\n%%EOF\n', 'utf8')],
      [hugeBin, Buffer.from('ELF-APPIMAGE-HEADER-0123456789', 'utf8'), Buffer.from('APPIMAGE-TAIL', 'utf8')],
    ] as const) {
      const fd = fs.openSync(p, 'w');
      try {
        fs.ftruncateSync(fd, hugePdfSize);
        fs.writeSync(fd, header, 0, header.length, 0);
        fs.writeSync(fd, trailer, 0, trailer.length, hugePdfSize - trailer.length);
      } finally {
        fs.closeSync(fd);
      }
    }
    await delay(60); // settle 50ms racy-stat window

    const workOpts = { roots: [workDir] };
    const cap = computeDeliverableCap(sessionSecret, indexHtml, 1);
    const encIndex = encodeURIComponent(indexHtml);

    // Zero synchronous heap-read guarantee for both small and >16 MiB PDFs
    const readFileSyncSpy = mock.method(fs, 'readFileSync');
    try {
      const viewSmall = readDeliverableFileView(smallPdf, 1, { ...workOpts, capSecret: sessionSecret });
      assert.equal(viewSmall.ok, true);
      const metaHuge = inspectDeliverableMeta(hugePdf, 'pdf', workOpts);
      assert.equal(metaHuge?.size, hugePdfSize);

      for (const [pdfUrl, expectedLen, expectedPrefix] of [
        [`${started.url}/api/deliverables/${encodeURIComponent(smallPdf)}/1/raw`, smallPdfPayload.length, '%PDF-1.7\n1 0 obj'],
        [`${started.url}/api/deliverables/${encIndex}/1/page/${cap}/small.pdf`, smallPdfPayload.length, '%PDF-1.7\n1 0 obj'],
        [`${started.url}/api/deliverables/${encodeURIComponent(hugePdf)}/1/raw`, hugePdfSize, '%PDF-1.7\n%oversi'],
        [`${started.url}/api/deliverables/${encIndex}/1/page/${cap}/oversized.pdf`, hugePdfSize, '%PDF-1.7\n%oversi'],
      ] as const) {
        const headRes = await rawHttpGet(pdfUrl, { method: 'HEAD' });
        assert.equal(headRes.status, 200);
        assert.equal(headRes.headers['accept-ranges'], 'bytes');
        assert.equal(headRes.headers['content-security-policy'], DELIVERABLE_PDF_INLINE_CSP);
        assert.equal(headRes.headers['x-content-type-options'], 'nosniff');
        assert.match(String(headRes.headers['content-disposition'] ?? ''), /^inline; filename=/);
        const pdfEtag = String(headRes.headers.etag ?? '');
        assert.match(pdfEtag, /^"stat-[0-9a-f]+-[0-9a-f]{32}"$/);

        // Byte-range 206 Partial Content + If-Range strong ETag match
        const rangeRes = await rawHttpGet(pdfUrl, {
          headers: { Range: 'bytes=0-15', 'If-Range': pdfEtag },
        });
        assert.equal(rangeRes.status, 206);
        assert.equal(rangeRes.headers['content-range'], `bytes 0-15/${expectedLen}`);
        assert.equal(rangeRes.headers['content-security-policy'], DELIVERABLE_PDF_INLINE_CSP);
        assert.equal(rangeRes.body.length, 16);
        assert.equal(rangeRes.body.toString('utf8'), expectedPrefix);
        assert.match(String(rangeRes.headers['content-disposition'] ?? ''), /^inline; filename=/);

        // Explicit ?download=1 switches disposition to attachment + strict sandbox CSP
        const dlHead = await rawHttpGet(`${pdfUrl}?download=1`, { method: 'HEAD' });
        assert.equal(dlHead.status, 200);
        assert.equal(dlHead.headers['content-security-policy'], 'sandbox');
        assert.match(String(dlHead.headers['content-disposition'] ?? ''), /^attachment; filename=/);
      }

      assert.equal(readFileSyncSpy.mock.callCount(), 0, 'PDF metadata and Range streaming must perform 0 fs.readFileSync calls');
    } finally {
      readFileSyncSpy.mock.restore();
    }

    // Oversized non-media binary (>16 MiB) issues strong ETag so If-Range resumption returns 206 instead of 200
    const streamProbe = openDeliverableRawStream(hugeBin, workOpts);
    assert.equal(streamProbe.ok, true);
    if (streamProbe.ok) {
      fs.closeSync(streamProbe.fd);
      assert.match(streamProbe.etag, /^"stat-[0-9a-f]+-[0-9a-f]{32}"$/);
    }

    for (const binUrl of [
      `${started.url}/api/deliverables/${encodeURIComponent(hugeBin)}/1/raw`,
      `${started.url}/api/deliverables/${encIndex}/1/page/${cap}/bundle.AppImage`,
    ]) {
      const headBin = await rawHttpGet(binUrl, { method: 'HEAD' });
      assert.equal(headBin.status, 200);
      assert.equal(headBin.headers['content-disposition'], 'attachment; filename="bundle.AppImage"');
      const binEtag = String(headBin.headers.etag ?? '');
      assert.match(binEtag, /^"stat-[0-9a-f]+-[0-9a-f]{32}"$/);

      const resumed = await rawHttpGet(binUrl, {
        headers: { Range: 'bytes=0-19', 'If-Range': binEtag },
      });
      assert.equal(resumed.status, 206, 'matching strong If-Range on >16 MiB binary must resume with 206');
      assert.equal(resumed.headers['content-range'], `bytes 0-19/${hugePdfSize}`);
      assert.equal(resumed.body.toString('utf8'), 'ELF-APPIMAGE-HEADER-');

      const staleIfRange = await rawHttpGet(binUrl, {
        headers: { Range: 'bytes=0-19', 'If-Range': '"stat-1-00000000000000000000000000000000"' },
      });
      assert.equal(staleIfRange.status, 200, 'mismatched If-Range must fall back to 200 full body');
      assert.equal(staleIfRange.body.length, hugePdfSize);
    }
  });

  it('F-07: active /api/sync/stream subscriber emits event: reset when RetentionGc compacts sync_actions or gap exceeds MAX_INCREMENTAL_SYNC_GAP', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'i5214-sse-reset-'));
    t.after(async () => {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    });
    const dbPath = path.join(tmpDir, 'state.db');
    const kdb = openKernelDb(dbPath);
    const now = Date.now();
    kdb.inTransaction(() => {
      for (let i = 1; i <= 600; i += 1) {
        kdb.appendSyncAction('overview_block', `ov-${i}`, 'upsert', { id: `ov-${i}` }, now + i);
      }
    });

    const store = new GatewayRoStore({ dbPath, tracesDir: path.join(tmpDir, 'traces') });
    const ctx = makeRouteCtx(store, dbPath);
    const prevGapEnv = process.env.LEAF_MAX_INCREMENTAL_SYNC_GAP;

    try {
      // 1. Active subscriber paused on backpressure after page 1 (cursor = 500), then RetentionGc compacts up to seq 550
      const req1 = new EventEmitter() as IncomingMessage;
      req1.headers = {};
      const res1 = new FakeSseResponse([1]); // backpressure after first batch (seq 1..500)

      await handleSyncAndSse({
        ctx,
        req: req1,
        res: res1 as unknown as ServerResponse,
        method: 'GET',
        url: new URL('http://127.0.0.1/api/sync/stream?since=0'),
        pathname: '/api/sync/stream',
      });
      assert.equal(res1.chunks.length, 2);

      // Simulate Kernel RetentionGc deleting rows <= 550 and advancing min_retained_sync_seq = 551
      kdb.inTransaction(() => {
        kdb.raw.prepare('DELETE FROM sync_actions WHERE seq <= 550').run();
        kdb.raw
          .prepare("INSERT OR REPLACE INTO kernel_meta(key, val, updated_at) VALUES ('min_retained_sync_seq', '551', ?)")
          .run(Date.now());
      });

      res1.emit('drain');
      await delay(40);
      const joined1 = res1.chunks.join('');
      assert.match(joined1, /event: reset\ndata: \{.*"reason":"sync_actions_compacted".*\}\n\n/);
      assert.doesNotMatch(joined1, /id: 551\n/, 'must never silently jump across compacted sync gap 501..550');
      assert.equal(res1.writableEnded, true);

      // 2. Live caught-up subscriber lags beyond LEAF_MAX_INCREMENTAL_SYNC_GAP while idle/throttled
      process.env.LEAF_MAX_INCREMENTAL_SYNC_GAP = '25';
      const req2 = new EventEmitter() as IncomingMessage;
      req2.headers = {};
      const res2 = new FakeSseResponse();

      await handleSyncAndSse({
        ctx,
        req: req2,
        res: res2 as unknown as ServerResponse,
        method: 'GET',
        url: new URL('http://127.0.0.1/api/sync/stream?since=600'),
        pathname: '/api/sync/stream',
      });
      assert.equal(res2.writableEnded, false);

      // Append 40 actions (> gap limit 25) in a single transaction so next sync poll observes gap 40 > 25
      kdb.inTransaction(() => {
        for (let i = 601; i <= 640; i += 1) {
          kdb.appendSyncAction('overview_block', `ov-${i}`, 'upsert', { id: `ov-${i}` }, now + i);
        }
      });

      await delay(90);
      const joined2 = res2.chunks.join('');
      assert.match(joined2, /event: reset\ndata: \{.*"reason":"sync_gap_too_large".*\}\n\n/);
      assert.equal(res2.writableEnded, true);
    } finally {
      if (prevGapEnv === undefined) delete process.env.LEAF_MAX_INCREMENTAL_SYNC_GAP;
      else process.env.LEAF_MAX_INCREMENTAL_SYNC_GAP = prevGapEnv;
      for (const closeFn of [...ctx.activeSseCloseFns]) closeFn();
      store.close();
      kdb.close();
    }
  });

  it('F-01 (deliverables-page): isolates page-state by db_epoch across workspace reset/import and supports clearDeliverablePageState', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'i5214-page-epoch-'));
    const workDir = path.join(tmpDir, 'work');
    const htmlPath = path.join(workDir, 'deliverables', 'I1', 'form.html');
    fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
    fs.writeFileSync(htmlPath, '<!doctype html><html><body>Form</body></html>', 'utf8');

    const dbPath = path.join(tmpDir, 'state.db');
    const tracesDir = path.join(tmpDir, 'traces');
    const socketPath = path.join(tmpDir, 'k.sock');
    const settingsPath = path.join(tmpDir, 'settings.json');

    const kdb = openKernelDb(dbPath);
    kdb.raw
      .prepare("INSERT OR REPLACE INTO kernel_meta(key, val, updated_at) VALUES ('db_epoch', 'epoch-workspace-a', ?)")
      .run(Date.now());
    const ksrv = new KernelServer(kdb, { socketPath });
    await ksrv.start();
    const gw = new GatewayServer({
      host: '127.0.0.1',
      port: 0,
      stateDbPath: dbPath,
      tracesDir,
      socketPath,
      settingsPath,
      workFileRoots: [workDir],
    });
    const started = await gw.start();
    t.after(async () => {
      await gw.close();
      await ksrv.close();
      kdb.close();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    const encHtml = encodeURIComponent(htmlPath);
    const csrfHeaders = { Origin: started.url, 'Content-Type': 'application/json' };

    const putA = await fetchJson(`${started.url}/api/deliverables/${encHtml}/1/page/state`, {
      method: 'PUT',
      headers: csrfHeaders,
      body: JSON.stringify({ part: 'fields', state: { secretField: 'old-workspace-value' } }),
    });
    assert.equal(putA.status, 200);

    const getA = await fetchJson(`${started.url}/api/deliverables/${encHtml}/1/page/state?part=fields`);
    assert.deepEqual(getA.body, { ok: true, state: { secretField: 'old-workspace-value' } });

    // Rotate kernel_meta.db_epoch (as resetHistory / restoreHistory does)
    kdb.raw
      .prepare("INSERT OR REPLACE INTO kernel_meta(key, val, updated_at) VALUES ('db_epoch', 'epoch-workspace-b', ?)")
      .run(Date.now());

    const getB = await fetchJson(`${started.url}/api/deliverables/${encHtml}/1/page/state?part=fields`);
    assert.deepEqual(
      getB.body,
      { ok: true, state: null },
      'new workspace db_epoch must never inherit form state from old workspace deliverable at same path',
    );

    // Distinct deterministic file paths per epoch + clearDeliverablePageState cleanup
    const roStore = new GatewayRoStore({ dbPath, tracesDir });
    try {
      assert.equal(resolveDeliverablePageStateEpoch(roStore), 'epoch-workspace-b');
    } finally {
      roStore.close();
    }
    assert.notEqual(
      resolveDeliverablePageStatePath(settingsPath, 'deliverables/I1/form.html', 'fields', 'epoch-workspace-a'),
      resolveDeliverablePageStatePath(settingsPath, 'deliverables/I1/form.html', 'fields', 'epoch-workspace-b'),
    );

    const stateDir = path.join(path.dirname(settingsPath), 'page-state');
    assert.ok(fs.readdirSync(stateDir).some((f) => f.endsWith('.json')));
    const removedCount = clearDeliverablePageState(settingsPath);
    assert.ok(removedCount >= 1);
    assert.deepEqual(fs.readdirSync(stateDir).filter((f) => f.endsWith('.json')), []);
  });

  it('F-01 (node-turn-dispatcher): onWorkspaceEpochChange & auto db_epoch/seq reconciliation reset syncCursor, cancel turns, and purge cross-epoch remoteSessions', async (t) => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'i5214-disp-epoch-'));
    t.after(async () => {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    const turnResultStore = new NodeTurnResultStoreDb(path.join(tmpDir, 'node-turn-results.db'));
    t.after(() => turnResultStore.close());

    // Seed persisted remote sessions (both issue-less root agent1 and worker issue I1) in plugin_kv
    turnResultStore.saveRemoteSession!({
      actorId: 'agent1',
      nodeId: 'node-remote-1',
      runtimeId: 'codex',
      driverSessionId: 'old-epoch-cli-session-root',
      supportsNativeResume: true,
      turns: [{ turnId: 'old-t1', prompt: 'old secret', outcome: 'ok', completedAt: 1_000 }],
      updatedAt: 1_000,
    });
    turnResultStore.saveRemoteSession!({
      actorId: 'agent1',
      issueId: 'I1',
      nodeId: 'node-remote-1',
      runtimeId: 'codex',
      driverSessionId: 'old-epoch-cli-session-i1',
      supportsNativeResume: true,
      turns: [{ turnId: 'old-t2', issueId: 'I1', prompt: 'old issue', outcome: 'ok', completedAt: 1_100 }],
      updatedAt: 1_100,
    });
    turnResultStore.set('old-t1', {
      turnId: 'old-t1',
      actorId: 'agent1',
      nodeId: 'node-remote-1',
      outcome: 'ok',
      completedAt: 1_000,
    });

    const dbPath = path.join(tmpDir, 'state.db');
    const kdb = openKernelDb(dbPath);
    t.after(() => kdb.close());
    kdb.raw
      .prepare("INSERT OR REPLACE INTO kernel_meta(key, val, updated_at) VALUES ('db_epoch', 'epoch-old', ?)")
      .run(Date.now());
    kdb.inTransaction(() => {
      for (let i = 1; i <= 50; i += 1) {
        kdb.appendSyncAction('actor', 'agent1', 'upsert', { id: 'agent1', status: 'idle' }, 1_000 + i);
      }
    });

    const roStore = new GatewayRoStore({ dbPath, tracesDir: path.join(tmpDir, 'traces') });
    t.after(() => roStore.close());

    const cancelledTurns: Array<{ nodeId: string; turnId: string; reason: string }> = [];
    const cleanedWorkspaces: Array<{ nodeId: string; actorId: string; reason: string }> = [];
    const activeLeases = new Map<string, TurnLeaseRecord>();
    const nodeState: RegisteredNodeState = {
      nodeId: 'node-remote-1',
      displayName: 'Remote 1',
      transportMode: 'remote-cas',
      connected: true,
      connectedAt: 1_000,
      lastSeenAt: 2_000,
      capabilities: [],
      runtimes: [{ agentType: 'codex', maxConcurrency: 2, activeTurns: 0 }],
    };

    const bridge: NodeTurnDispatchBridge = {
      connectedNodeIds: () => ['node-remote-1'],
      listNodes: () => [nodeState],
      getNode: (id) => (id === 'node-remote-1' ? nodeState : null),
      getTurnLease: (turnId) => activeLeases.get(turnId) ?? null,
      listActiveTurnLeases: () => [...activeLeases.values()],
      dispatchTurn: (nodeId, input) => {
        activeLeases.set(input.turnId, {
          turnId: input.turnId,
          nodeId,
          leaseEpoch: 1,
          state: 'connected',
          assignedAt: Date.now(),
          ackedAt: Date.now(),
          lastHeartbeatAt: Date.now(),
          graceExpiresAt: null,
          completedAt: null,
          outcome: null,
        });
        return { accepted: true, leaseEpoch: 1 };
      },
      cancelTurn: (nodeId, turnId, reason) => {
        cancelledTurns.push({ nodeId, turnId, reason });
        activeLeases.delete(turnId);
        return { cancelled: true };
      },
      cleanupWorkspace: (nodeId, req) => {
        cleanedWorkspaces.push({ nodeId, actorId: req.actorId, reason: req.reason });
        return true;
      },
    };

    let runnableCalls = 0;
    const dispatcher = new GatewayNodeTurnDispatcher({
      nodeBridge: bridge,
      store: roStore,
      turnResultStore,
      syncPollMs: 20,
      tickMs: 5_000,
      getNodeDispatchPolicy: () => ({ mode: 'active' }),
      listRunnable: () => {
        runnableCalls += 1;
        return [];
      },
      log: () => {},
    });

    dispatcher.start();
    t.after(async () => {
      await dispatcher.stop();
    });

    // Simulate an in-flight turn on epoch-old and advance syncCursor to 50
    (dispatcher as unknown as { dispatchedByActor: Map<string, unknown>; actorByTurnId: Map<string, string> })
      .dispatchedByActor.set('agent1', {
        turnId: 'turn-old-inflight',
        nodeId: 'node-remote-1',
        agentType: 'codex',
        dispatchedAt: 1_500,
        oldestInboxSeq: 1,
        nodeLastSeenAt: 2_000,
        ackedAt: 1_500,
        maxDurationMs: 60_000,
      });
    (dispatcher as unknown as { actorByTurnId: Map<string, string> }).actorByTurnId.set('turn-old-inflight', 'agent1');

    // Trigger explicit onWorkspaceEpochChange after workspace reset wipes sync_actions back to seq 0
    kdb.inTransaction(() => {
      kdb.raw.prepare('DELETE FROM sync_actions').run();
      kdb.raw.prepare("DELETE FROM sqlite_sequence WHERE name = 'sync_actions'").run();
      kdb.raw
        .prepare("INSERT OR REPLACE INTO kernel_meta(key, val, updated_at) VALUES ('db_epoch', 'epoch-new-1', ?)")
        .run(Date.now());
    });

    dispatcher.onWorkspaceEpochChange('epoch-new-1');

    assert.deepEqual(cancelledTurns, [
      { nodeId: 'node-remote-1', turnId: 'turn-old-inflight', reason: 'workspace_epoch_changed' },
    ]);
    assert.ok(
      cleanedWorkspaces.some((c) => c.actorId === 'agent1' && c.reason === 'workspace_epoch_changed'),
      'must send remote workspace cleanup for old epoch actors',
    );
    assert.equal(turnResultStore.getRemoteSession!('agent1'), null, 'root remote_session must be purged');
    assert.equal(turnResultStore.getRemoteSession!('agent1', 'I1'), null, 'issue remote_session must be purged');
    assert.equal((dispatcher as unknown as { syncCursor: number }).syncCursor, 0, 'syncCursor must reset to 0');

    // New low-seq sync_actions (seq = 1) in the new workspace must now wake the dispatcher immediately!
    const callsBeforeLowSeq = runnableCalls;
    kdb.inTransaction(() => {
      kdb.appendSyncAction('inbox', '1', 'upsert', { seq: 1, target_actor_id: 'agent1', read_urgency: 'now' }, 3_000);
    });
    await delay(80);
    assert.ok(
      runnableCalls > callsBeforeLowSeq,
      'low-seq sync_action (seq=1) after workspace reset must wake dispatcher via reset syncCursor',
    );
    assert.equal((dispatcher as unknown as { syncCursor: number }).syncCursor, 1);

    // Also verify automatic epoch switch detection when kernel_meta.db_epoch rotates WITHOUT explicit hook call!
    kdb.inTransaction(() => {
      for (let i = 2; i <= 20; i += 1) {
        kdb.appendSyncAction('actor', 'agent1', 'upsert', { id: 'agent1', status: 'idle' }, 3_000 + i);
      }
    });
    await delay(60);
    assert.equal((dispatcher as unknown as { syncCursor: number }).syncCursor, 20);

    const callsBeforeAutoEpoch = runnableCalls;
    kdb.inTransaction(() => {
      kdb.raw.prepare('DELETE FROM sync_actions').run();
      kdb.raw.prepare("DELETE FROM sqlite_sequence WHERE name = 'sync_actions'").run();
      kdb.raw
        .prepare("INSERT OR REPLACE INTO kernel_meta(key, val, updated_at) VALUES ('db_epoch', 'epoch-new-2', ?)")
        .run(Date.now());
      kdb.appendSyncAction('inbox', '1', 'upsert', { seq: 1, target_actor_id: 'agent1', read_urgency: 'now' }, 4_000);
    });
    await delay(90);
    assert.equal((dispatcher as unknown as { syncCursor: number }).syncCursor, 1);
    assert.ok(runnableCalls > callsBeforeAutoEpoch, 'auto-detected db_epoch rotation must replay seq=1 and wake');
  });

  it('reclaimAttachmentsDir safely sweeps aged staging files and verified unreferenced orphans while preserving active attachments, symlinks, and hardlinks', async (t) => {
    resetAttachmentsCleanupCooldownForTests();
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-att-gc-'));
    const outsideFile = path.join(tmpDir, 'outside.png');
    const attDir = path.join(tmpDir, 'attachments');
    await fsp.mkdir(attDir, { recursive: true });
    t.after(async () => {
      resetAttachmentsCleanupCooldownForTests();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    const nowMs = Date.now();
    const oldTempDate = new Date(nowMs - 30 * 60_000);
    const expiredDate = new Date(nowMs - 45 * 86_400_000);

    const agedTmp = path.join(attDir, 'upload-123.tmp');
    const agedDotTmp = path.join(attDir, '.tmp-abandoned');
    const agedPart = path.join(attDir, 'chunk-1.part');
    const freshTmp = path.join(attDir, 'active-write.tmp');
    const activeAttachment = path.join(attDir, 'referenced-issue-img.png');
    const orphanAttachment = path.join(attDir, 'orphan-expired-img.png');
    const freshAttachment = path.join(attDir, 'recent-img.png');
    const hardlinkTarget = path.join(tmpDir, 'shared-hardlink.png');
    const hardlinkedAtt = path.join(attDir, 'hardlinked-expired.png');
    const symlinkAtt = path.join(attDir, 'symlink-expired.tmp');

    await fsp.writeFile(outsideFile, 'outside-secret');
    await fsp.writeFile(agedTmp, 'stale-tmp');
    await fsp.writeFile(agedDotTmp, 'stale-dot-tmp');
    await fsp.writeFile(agedPart, 'stale-part');
    await fsp.writeFile(freshTmp, 'in-flight-tmp');
    await fsp.writeFile(activeAttachment, 'active-image-bytes');
    await fsp.writeFile(orphanAttachment, 'orphan-image-bytes');
    await fsp.writeFile(freshAttachment, 'recent-image-bytes');
    await fsp.writeFile(hardlinkTarget, 'hardlinked-bytes');
    await fsp.link(hardlinkTarget, hardlinkedAtt);
    await fsp.symlink(outsideFile, symlinkAtt);

    await fsp.utimes(agedTmp, oldTempDate, oldTempDate);
    await fsp.utimes(agedDotTmp, oldTempDate, oldTempDate);
    await fsp.utimes(agedPart, oldTempDate, oldTempDate);
    await fsp.utimes(activeAttachment, expiredDate, expiredDate);
    await fsp.utimes(orphanAttachment, expiredDate, expiredDate);
    await fsp.utimes(hardlinkedAtt, expiredDate, expiredDate);

    // 1. Without verifier (fail-closed): only aged staging files are removed; ALL regular attachments preserved
    const noVerifierRes = await reclaimAttachmentsDir(attDir, { nowMs });
    assert.equal(noVerifierRes.removedTempCount, 3);
    assert.equal(noVerifierRes.removedOrphanCount, 0);
    assert.equal(noVerifierRes.skippedWithoutVerifier, true);
    assert.equal(fs.existsSync(agedTmp), false);
    assert.equal(fs.existsSync(agedDotTmp), false);
    assert.equal(fs.existsSync(agedPart), false);
    assert.equal(fs.existsSync(freshTmp), true, 'fresh staging file must be preserved');
    assert.equal(fs.existsSync(activeAttachment), true, 'active attachment must be preserved');
    assert.equal(fs.existsSync(orphanAttachment), true, 'regular file must fail closed without verifier');
    assert.equal(fs.existsSync(outsideFile), true, 'symlink target outside attachmentsDir must never be touched');
    assert.equal(fs.existsSync(symlinkAtt), true, 'symlink entry must never be unlinked');

    // 2. Throwing verifier fails closed and deletes zero regular attachments
    const throwingRes = await reclaimAttachmentsDir(attDir, {
      nowMs,
      isReferenced: () => {
        throw new Error('db unavailable');
      },
    });
    assert.equal(throwingRes.removedOrphanCount, 0);
    assert.equal(fs.existsSync(orphanAttachment), true);

    // 3. Authoritative verifier removes ONLY unreferenced expired regular file, preserving active/recent/hardlinked
    const verifiedRes = await reclaimAttachmentsDir(attDir, {
      nowMs,
      isReferenced: (name) => name === 'referenced-issue-img.png',
    });
    assert.equal(verifiedRes.removedOrphanCount, 1);
    assert.equal(verifiedRes.skippedReferencedCount, 1);
    assert.equal(fs.existsSync(orphanAttachment), false, 'verified expired orphan must be reclaimed');
    assert.equal(fs.existsSync(activeAttachment), true, 'referenced active attachment must never be deleted');
    assert.equal(fs.existsSync(freshAttachment), true, 'non-expired attachment must be preserved');
    assert.equal(fs.existsSync(hardlinkedAtt), true, 'hardlinked attachment (nlink > 1) must be preserved');

    // 4. Periodic scheduler throttles duplicate triggers within cooldown interval
    assert.equal(
      scheduleAttachmentsCleanupIfDue(attDir, { LEAF_ATTACHMENT_GC_INTERVAL_MS: '60000' }, nowMs),
      true,
    );
    assert.equal(
      scheduleAttachmentsCleanupIfDue(attDir, { LEAF_ATTACHMENT_GC_INTERVAL_MS: '60000' }, nowMs + 1000),
      false,
    );
    await delay(25);
    assert.equal(
      scheduleAttachmentsCleanupIfDue(attDir, { LEAF_ATTACHMENT_GC_INTERVAL_MS: '60000' }, nowMs + 61_000),
      true,
    );
    await delay(25);
  });

  it('reclaimAttachmentsDir sweeps both portable and safe legacy DingTalk orphans after +31d while skipping dotfiles and reserved names', async (t) => {
    resetAttachmentsCleanupCooldownForTests();
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-att-gc-dt-'));
    const attDir = path.join(tmpDir, 'attachments');
    await fsp.mkdir(attDir, { recursive: true });
    t.after(async () => {
      resetAttachmentsCleanupCooldownForTests();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    });

    const createdAt = Date.now();
    const portableDingTalk = path.join(attDir, 'msgK2aB_cD_eF_a1b2c3d4_1_Screenshot_2026_1.png');
    const legacyDingTalkPic = path.join(attDir, 'msgK2aB+cD_eF==_1_image_1_ebf4f635.png');
    const legacyDingTalkSpaced = path.join(attDir, 'msgK2aB+cD_eF==_1_Screenshot 2026 (1)..png');
    const legacyReferenced = path.join(attDir, 'msgK2aB+cD_eF==_1_keep (1).png');
    const hiddenDotfile = path.join(attDir, '.hidden.png');
    const reservedName = path.join(attDir, 'CON.txt');

    for (const file of [
      portableDingTalk,
      legacyDingTalkPic,
      legacyDingTalkSpaced,
      legacyReferenced,
      hiddenDotfile,
      reservedName,
    ]) {
      await fsp.writeFile(file, 'payload');
      const stamp = new Date(createdAt);
      await fsp.utimes(file, stamp, stamp);
    }

    const res = await reclaimAttachmentsDir(attDir, {
      nowMs: createdAt + 31 * 86_400_000,
      isReferenced: (name) => name === path.basename(legacyReferenced),
    });

    assert.equal(res.removedOrphanCount, 3);
    assert.equal(res.skippedReferencedCount, 1);
    assert.equal(fs.existsSync(portableDingTalk), false);
    assert.equal(fs.existsSync(legacyDingTalkPic), false);
    assert.equal(fs.existsSync(legacyDingTalkSpaced), false);
    assert.equal(fs.existsSync(legacyReferenced), true);
    assert.equal(fs.existsSync(hiddenDotfile), true);
    assert.equal(fs.existsSync(reservedName), true);
  });
});
